/**
 * 第五轮复审回归：
 * - 转义引号奇偶/嵌套 JSON 凭据值完整隐藏且保留后续字段；
 * - URL query 转义引号、编码等号/分隔符、双端一致；
 * - FOO=TOKEN=secret / config:token=secret 链式赋值与尾部数字凭据名；
 * - 流式 PEM 短 body 行隐藏完整、不泄后续块，未闭合流式 fail-closed 隐藏后文；
 * - 小写含空格路径末段完整隐藏且保留标点/后文。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  StreamRedactor,
  isSensitiveCredentialName,
  isSensitiveUrlQueryName,
  redact,
  redactUrlQuerySecrets as serverRedactUrl,
} from '../src/util.js';
import { redactValue } from '../src/redact-value.js';
import { sanitizeReportText, sanitizeReportValue } from '../src/provenance-shape.js';
import { buildProvenanceReport, renderProvenanceReport } from '../src/provenance-report.js';
import { formatRun } from '../src/mcp-tools.js';
import { Store } from '../src/store.js';
import { publicRun } from '../src/store/public-shape.js';
import { safeExternalUrl } from '../src/citations.js';
import { safeExternalLink, redactUrlQuerySecrets as clientRedactUrl } from '../public/evidence-view.js';

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-redact5-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function feed(text, size) {
  const redactor = new StreamRedactor();
  let out = '';
  for (let index = 0; index < text.length; index += size) {
    out += redactor.push(text.slice(index, index + size));
  }
  return out + redactor.flush();
}

function assertNoSecret(text, secrets, label = '') {
  for (const secret of secrets) {
    assert.equal(String(text).includes(secret), false, `${label} 泄漏 ${secret}: ${text}`);
  }
}

test('High1 转义引号奇偶与嵌套 JSON：凭据值完整隐藏且保留后续字段/各对外路径', (t) => {
  const inner = JSON.stringify({ token: 'abc"def_NESTED_SECRET', note: 'keep' });
  const nested1 = JSON.stringify(inner);
  const nested2 = JSON.stringify(nested1);
  const secrets = ['abc"def_NESTED_SECRET', 'def_NESTED_SECRET'];
  for (const [label, text] of [
    ['inner', inner],
    ['nested1', nested1],
    ['nested2', nested2],
  ]) {
    const out = redact(text);
    assertNoSecret(out, ['def_NESTED_SECRET'], label);
    assert.match(out, /\[已隐藏:凭据\]/, label);
    assert.equal(out.includes('keep'), true, `${label} 后续 note 字段被吞: ${out}`);
  }

  const rawCases = [
    [String.raw`token:"abc\"def" next`, ['abc', 'def'], 'next'],
    [String.raw`token:"abc\\" next`, ['abc'], 'next'],
    [String.raw`token:"abc\\\"def" next`, ['abc', 'def'], 'next'],
    [String.raw`--token=abc\"defghi`, ['abc', 'defghi']],
    [String.raw`--token=abc\\\"defghi`, ['abc', 'defghi']],
    [String.raw`--token=abc\\\\" tail`, ['abc'], 'tail'],
    [String.raw`token=abc\"defghi next`, ['abc', 'defghi'], 'next'],
    [`{"token":"abc\\"def","note":"keep"}`, ['abc', 'def'], 'keep'],
    [String.raw`{\"token\":\"abc\\\"def\",\"note\":\"keep\"}`, ['abc', 'def'], 'keep'],
  ];
  for (const [input, forbidden, keep] of rawCases) {
    const out = redact(input);
    assertNoSecret(out, forbidden, input);
    assert.match(out, /\[已隐藏:凭据\]/, `${input} -> ${out}`);
    if (keep) assert.equal(out.includes(keep), true, `${input} 后续字段被吞 -> ${out}`);
  }

  const value = redactValue({
    payload: nested1,
    direct: String.raw`token:"abc\"def_NESTED_SECRET"`,
    note: 'keep',
  });
  assertNoSecret(JSON.stringify(value), secrets, 'redactValue');
  assert.equal(JSON.stringify(value).includes('keep'), true);

  const root = tempDir(t);
  const rawRun = {
    id: 'run_quote001',
    prompt: nested1,
    mode: 'lead',
    state: 'COMPLETED',
    outcome: 'ok',
    cwd: root,
    harnessIds: ['a'],
    steps: [
      {
        id: 'step_quote',
        harnessId: 'a',
        name: 'a',
        state: 'COMPLETED',
        output: nested1,
        error: String.raw`--token=abc\"defghi`,
      },
    ],
    synthesis: { id: 'syn_quote', harnessId: 'a', state: 'COMPLETED', output: nested2 },
  };
  const pub = publicRun(rawRun);
  assertNoSecret(JSON.stringify(pub), secrets, 'publicRun');
  const report = buildProvenanceReport({ run: rawRun, exportedAt: '2026-12-08T03:00:00.000Z' });
  const markdown = renderProvenanceReport(report);
  assertNoSecret(JSON.stringify(report), secrets, '导出对象');
  assertNoSecret(markdown, secrets, '导出 Markdown');
  assert.equal(markdown.includes('keep'), true);
  const mcp = formatRun(rawRun);
  assertNoSecret(mcp, ['def_NESTED_SECRET', 'defghi'], 'MCP');
  assert.equal(mcp.includes('keep'), true);
  const cleanValue = sanitizeReportValue({ payload: nested1 });
  assertNoSecret(JSON.stringify(cleanValue), secrets, 'sanitizeReportValue');

  const store = new Store(path.join(root, 'sessions.json'));
  const run = store.createRun({ prompt: nested1, mode: 'broadcast', harnessIds: ['a'], cwd: root });
  const step = store.addStep(run.id, { harnessId: 'a', name: 'a' });
  store.updateStep(run.id, step.id, {
    state: 'COMPLETED',
    output: nested1,
    thinking: nested2,
    error: String.raw`--token=abc\"defghi`,
  });
  store.persist();
  const disk = fs.readFileSync(store.recordPath(run.id), 'utf8');
  assertNoSecret(disk, ['def_NESTED_SECRET', 'defghi'], '持久化');
  assert.equal(disk.includes('keep'), true);
});

test('Medium2/Medium4 URL query 转义引号、编码等号与尾部数字名称双端一致', () => {
  const cases = [
    [String.raw`https://x.test/a?token=\"abc\"&q=1`, ['abc'], 'token=[已隐藏:凭据]&q=1'],
    [String.raw`https://x.test/a?token="abc\"def"&q=1`, ['abc', 'def'], 'token=[已隐藏:凭据]&q=1'],
    [String.raw`https://x.test/a?token=abc\"def&q=1`, ['abc', 'def'], 'token=[已隐藏:凭据]&q=1'],
    [String.raw`https://x.test/a?token=\"abc\\\"def\"&q=1`, ['abc', 'def'], 'token=[已隐藏:凭据]&q=1'],
    ['https://x.test/a?token="abc\\"def"&q=1', ['abc', 'def'], 'token=[已隐藏:凭据]&q=1'],
    ['https://x.test/a?token%3DV7&q=1', ['V7'], 'token%3D[已隐藏:凭据]&q=1'],
    ['https://x.test/a?token%3dv7&q=1', ['v7'], 'token%3d[已隐藏:凭据]&q=1'],
    ['https://x.test/a?token%253DV7&q=1', ['V7'], 'token%253D[已隐藏:凭据]&q=1'],
    ['https://x.test/a?debug&token%3DV7&q=1', ['V7'], 'debug&token%3D[已隐藏:凭据]&q=1'],
    ['https://x.test/a?%74oken%3DV7&q=1', ['V7'], '%74oken%3D[已隐藏:凭据]&q=1'],
    ['https://x.test/a?accessToken2=abc&q=1', ['abc'], 'accessToken2=[已隐藏:凭据]&q=1'],
    ['https://x.test/a?API_KEY2=abc&q=1', ['abc'], 'API_KEY2=[已隐藏:凭据]&q=1'],
    ['https://x.test/a?token2=abc&q=1', ['abc'], 'token2=[已隐藏:凭据]&q=1'],
  ];
  for (const [url, forbidden, expectedPart] of cases) {
    const server = serverRedactUrl(url);
    const client = clientRedactUrl(url);
    assert.equal(server, client, `双端不一致：${url}`);
    assertNoSecret(server, forbidden, url);
    assert.equal(server.includes(expectedPart), true, `${url} -> ${server}`);
    assert.equal(redact(url), server, `redact 与 URL 脱敏不一致：${url}`);
    const safe = safeExternalUrl(url);
    assert.equal(safe, safeExternalLink(url), `外链双端不一致：${url}`);
    assertNoSecret(safe, forbidden, `safeExternal ${url}`);
  }

  for (const name of [
    'API_KEY2',
    'TOKEN2',
    'PASSWORD2',
    'accessToken2',
    'token2',
    'clientSecret2',
    'sessionId2',
  ]) {
    assert.equal(isSensitiveCredentialName(name), true, name);
    assert.equal(isSensitiveUrlQueryName(name), true, name);
  }
  for (const name of ['keyword2', 'author2', 'monkey2', 'design2']) {
    assert.equal(isSensitiveCredentialName(name), false, name);
    assert.equal(isSensitiveUrlQueryName(name), false, name);
  }
});

test('Medium3 链式赋值整值覆盖且不吞无害文本', () => {
  const cases = [
    ['FOO=TOKEN=secret', ['secret']],
    ['FOO=TOKEN=secret harmless text', ['secret'], 'harmless text'],
    ['config:token=secret', ['secret']],
    ['config:token=secret next', ['secret'], 'next'],
    ['a:b:apiKey2=secret2 harmless', ['secret2'], 'harmless'],
    ['FOO=API_KEY2=secret3', ['secret3']],
    ['FOO=token="abc def" keep', ['abc', 'def'], 'keep'],
  ];
  for (const [input, secrets, keep] of cases) {
    const out = redact(input);
    assertNoSecret(out, secrets, input);
    assert.match(out, /\[已隐藏:[^\]]+\]/, `${input} -> ${out}`);
    if (keep) assert.equal(out.includes(keep), true, `${input} 吞无害文本 -> ${out}`);
  }
  assert.equal(
    redact('keyword2=abc author2=xyz monkey2=1 design2=2'),
    'keyword2=abc author2=xyz monkey2=1 design2=2',
  );
});

test('Medium5 流式 PEM 短 body 行完整隐藏且不泄后续块', () => {
  const shortCases = [
    ['-----BEGIN PGP PRIVATE KEY BLOCK-----', 'Q7', '-----END PGP PRIVATE KEY BLOCK-----'],
    ['-----BEGIN OPENSSH PRIVATE KEY-----', 'Z9', '-----END OPENSSH PRIVATE KEY-----'],
    ['-----BEGIN RSA PRIVATE KEY-----', 'W3', '-----END RSA PRIVATE KEY-----'],
    ['-----BEGIN EC PRIVATE KEY-----', 'abc', '-----END EC PRIVATE KEY-----'],
  ];
  for (const [begin, body, end] of shortCases) {
    const text = ['before', begin, body, end, 'after normal', ''].join('\n');
    for (const size of [1, 2, 3, 5, 7, 13, 64]) {
      const out = feed(text, size);
      assertNoSecret(out, [body], `${begin} chunk=${size}`);
      assert.equal(out.includes('after normal'), true, `${begin} chunk=${size} 后文被吞: ${out}`);
      assert.match(out, /\[已隐藏:私钥\]/);
    }
  }
  const multi = [
    '-----BEGIN PGP PRIVATE KEY BLOCK-----',
    'Q7',
    '-----END PGP PRIVATE KEY BLOCK-----',
    '',
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    'SECOND_SHORT_BODY_999',
    '-----END OPENSSH PRIVATE KEY-----',
    'after both blocks',
    '',
  ].join('\n');
  for (const size of [1, 2, 5, 17, 128]) {
    const out = feed(multi, size);
    assertNoSecret(out, ['Q7', 'SECOND_SHORT_BODY_999'], `多块 chunk=${size}`);
    assert.equal(out.includes('after both blocks'), true, out);
    assert.equal((out.match(/\[已隐藏:私钥\]/g) || []).length, 2, out);
  }
});

test('Low 未闭合 PEM 流式 fail-closed 隐藏后文，正常非 PEM flush 不受影响', () => {
  const cases = [
    [
      '-----BEGIN OPENSSH PRIVATE KEY-----\nBODYLINE111\nafter normal no newline',
      'BODYLINE111',
      'after normal no newline',
    ],
    ['-----BEGIN OPENSSH PRIVATE KEY-----\nBODYLINE111\n正常输出后文', 'BODYLINE111', '正常输出后文'],
    ['-----BEGIN OPENSSH PRIVATE KEY-----\nBODYLINE111\nafter text, end.', 'BODYLINE111', 'after text, end.'],
    ['prefix -----BEGIN PGP PRIVATE KEY BLOCK-----abc suffix normal', 'abc', 'suffix normal'],
  ];
  for (const [input, body, tail] of cases) {
    const direct = redact(input);
    assertNoSecret(direct, [body, tail], '未闭合直接');
    for (const size of [1, 5, 64]) {
      const out = feed(input, size);
      assertNoSecret(out, [body, tail], `未闭合 chunk=${size}`);
      assert.equal(out.includes(tail), false, `未闭合 chunk=${size} 泄露后文 -> ${out}`);
      assert.equal(out, direct, `未闭合 chunk=${size} 直接/流式不一致`);
      assert.match(out, /\[已隐藏:私钥\]/);
    }
  }
  const redactor = new StreamRedactor();
  let out = redactor.push('-----BEGIN PGP PRIVATE KEY BLOCK-----\nBODYLINE222\n');
  out += redactor.push('tail text without newline');
  out += redactor.flush();
  assertNoSecret(out, ['BODYLINE222', 'tail text without newline']);
  assert.equal(out.includes('tail text without newline'), false, out);
  const normal = new StreamRedactor();
  const plain = '普通文本 flush 应当完整输出';
  assert.equal(normal.push(plain) + normal.flush(), plain);
});

test('Low 小写含空格路径末段完整隐藏并保留标点/后文', () => {
  const cases = [
    ['before /tmp/my folder after', 'before [已隐藏:路径] after'],
    ['before /tmp/my folder, next', 'before [已隐藏:路径], next'],
    ['before /tmp/my folder. Next', 'before [已隐藏:路径]. Next'],
    ['before /tmp/a after text', 'before [已隐藏:路径] after text'],
    ['before /tmp/a folder after text', 'before [已隐藏:路径] after text'],
    ['cwd:/home/alice/my docs next', 'cwd:[已隐藏:路径] next'],
    ['before C:\\my folder after', 'before [已隐藏:路径] after'],
    ['before C:\\my folder, next', 'before [已隐藏:路径], next'],
    ['before \\\\server\\share\\my folder next', 'before [已隐藏:路径] next'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(sanitizeReportText(input, 300), expected, input);
  }
  for (const relative of ['docs/ok.md', './local/file.txt', 'output/relative name.md']) {
    assert.equal(sanitizeReportText(relative, 300), relative, relative);
  }
  assert.equal(
    sanitizeReportText('visit https://example.test/a?q=1&x=2 now', 300),
    'visit https://example.test/a?q=1&x=2 now',
  );
});
