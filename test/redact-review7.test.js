/**
 * 补充复审第二轮回归：
 * - 未闭合/截断 PEM 的引号/JSON 数组/pretty JSON/prose-comment/智能引号等形态，直接与流式都隐藏正文并保留后文；
 * - StreamRedactor.flush 不输出纯字母 body 尾行；
 * - redactValue 按敏感键名整值脱敏（嵌套对象/数组/noteParts/publicRun/持久化）；
 * - URL query 超长凭据名与双端确定性 fuzz；
 * - 流式超长 BEGIN label、未闭合 BEGIN 线性性能；
 * - 非流式/流式未闭合 PEM 占位符输出形态一致。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { StreamRedactor, redact, isSensitiveCredentialName } from '../src/util.js';
import { redactValue } from '../src/redact-value.js';
import { sanitizeNoteParams, sanitizeNoteParts } from '../src/note-parts.js';
import { sanitizeStoredRun } from '../src/store/sanitizers.js';
import { publicRun } from '../src/store/public-shape.js';
import { sanitizeReportValue } from '../src/provenance-shape.js';
import { isSensitiveUrlQueryName, redactUrlQuerySecrets as serverUrl } from '../src/redact-text.js';
import { redactUrlQuerySecrets as clientUrl, safeExternalLink } from '../public/evidence-view.js';
import { safeExternalUrl } from '../src/citations.js';

function feed(text, size = 3) {
  const redactor = new StreamRedactor();
  let out = '';
  let maxBuffer = 0;
  for (let index = 0; index < text.length; index += size) {
    out += redactor.push(text.slice(index, index + size));
    maxBuffer = Math.max(maxBuffer, redactor.buffer.length);
  }
  return { out: out + redactor.flush(), redactor, maxBuffer };
}

function assertNoSecret(text, secrets, label = '') {
  for (const secret of secrets) {
    assert.equal(String(text).includes(secret), false, `${label} 泄漏 ${secret}: ${text}`);
  }
}

test('High1 未闭合 PEM 引号/数组/智能引号/comment 形态直接与流式都 fail-closed 隐藏后文', () => {
  const cases = [
    [
      'quote',
      '-----BEGIN RSA PRIVATE KEY-----\n"LEAK_QUOTE_BODY"\nafter quote normal',
      'LEAK_QUOTE_BODY',
      'after quote normal',
    ],
    [
      'array',
      '["-----BEGIN RSA PRIVATE KEY-----",\n"LEAK_ARRAY_BODY",\n"LEAK_ARRAY_TWO"\n]\nafter array normal',
      'LEAK_ARRAY_BODY',
      'after array normal',
    ],
    [
      'smart',
      '-----BEGIN RSA PRIVATE KEY-----\n“LEAK_SMART_BODY”\nafter smart normal',
      'LEAK_SMART_BODY',
      'after smart normal',
    ],
    [
      'prose',
      '-----BEGIN RSA PRIVATE KEY-----\nLEAK_PROSE # comment\nafter prose normal',
      'LEAK_PROSE',
      'after prose normal',
    ],
    [
      'multi-q',
      '-----BEGIN RSA PRIVATE KEY-----\n"LEAK_Q1"\n"LEAK_Q2"\nafter q normal',
      'LEAK_Q2',
      'after q normal',
    ],
    [
      'spaced',
      '-----BEGIN RSA PRIVATE KEY-----\nLEAK_BODY PART_3\nafter spaced normal',
      'PART_3',
      'after spaced normal',
    ],
    [
      'json',
      '{"k":"-----BEGIN RSA PRIVATE KEY-----\\nLEAK_JSON_BODY\\n","note":"keep"}',
      'LEAK_JSON_BODY',
      'keep',
    ],
  ];
  for (const [name, text, secret, tail] of cases) {
    const direct = redact(text);
    assertNoSecret(direct, [secret, tail], `direct ${name}`);
    assert.equal(direct.includes(tail), false, `direct ${name} 未保持 fail-closed: ${direct}`);
    for (const size of [1, 3, 17, 128]) {
      const stream = feed(text, size).out;
      assertNoSecret(stream, [secret, tail], `stream ${name} chunk=${size}`);
      assert.equal(stream.includes(tail), false, `stream ${name} chunk=${size} 未保持 fail-closed`);
      assert.equal(stream, direct, `${name} chunk=${size} 直接/流式输出不一致`);
    }
    assert.match(direct, /\[已隐藏:私钥\]/);
  }
});

test('High2 StreamRedactor.flush 不输出纯字母 PEM body 尾行，正常非 PEM 文本仍保留', () => {
  const tails = ['ABCDEFGHIJKLMNO', 'ABCDEFGHIJKLMNOPQRSTUVWX', 'PQRSTUVWXYZABCDEFGHIJKLM'];
  for (const tail of tails) {
    for (const size of [1, 2, 5]) {
      const text = `-----BEGIN RSA PRIVATE KEY-----\n${tail}`;
      const { out } = feed(text, size);
      assertNoSecret(out, [tail], `flush tail chunk=${size}`);
      assert.match(out, /\[已隐藏:私钥\]/);
    }
    const multiline = `-----BEGIN OPENSSH PRIVATE KEY-----\nBODYLINE123\n${tail}`;
    for (const size of [1, 3, 7]) {
      const { out } = feed(multiline, size);
      assertNoSecret(out, [tail, 'BODYLINE123'], `multiline tail chunk=${size}`);
    }
  }
  const r = new StreamRedactor();
  const normal = '普通文本 flush 应当完整输出';
  const out = r.push(normal) + r.flush();
  assert.equal(out, normal);
});

test('High3 redactValue/publicRun/noteParts/持久化读取按敏感键名整值脱敏', () => {
  const value = redactValue({
    token: 'secret-token',
    apiKey: 'secret-api-key',
    Authorization: 'Bearer secret-auth',
    'X-Api-Key': 'secret-x-api-key',
    accessToken2: { nested: 'secret-access' },
    nested: {
      password2: ['secret-array', 'secret-array-2'],
      clientSecret: 'secret-client',
      note: 'keep-note',
      headers: [{ 'Proxy-Authorization': 'Basic secret-proxy' }],
    },
    items: [{ token: 'secret-array-token', ok: 1 }],
  });
  const blob = JSON.stringify(value);
  for (const secret of [
    'secret-token',
    'secret-api-key',
    'secret-auth',
    'secret-x-api-key',
    'secret-access',
    'secret-array',
    'secret-client',
    'secret-proxy',
    'secret-array-token',
  ]) {
    assert.equal(blob.includes(secret), false, `redactValue 泄漏 ${secret}: ${blob}`);
  }
  assert.equal(blob.includes('keep-note'), true);
  assert.equal(value.items[0].ok, 1);

  const noteParams = sanitizeNoteParams({
    token: 'note-token-secret',
    nested: { apiKey: 'note-api-key-secret', list: [{ password: 'note-pass-secret' }] },
  });
  const noteBlob = JSON.stringify(noteParams);
  assertNoSecret(noteBlob, ['note-token-secret', 'note-api-key-secret', 'note-pass-secret'], 'noteParams');

  const parts = sanitizeNoteParts([
    {
      code: 'sample',
      params: { token: 'parts-token-secret', nested: { Authorization: 'Bearer parts-auth-secret' } },
    },
  ]);
  const pub = publicRun({
    id: 'run_parts0001',
    prompt: 'x',
    mode: 'lead',
    state: 'COMPLETED',
    cwd: '/tmp',
    noteParts: parts,
  });
  assertNoSecret(JSON.stringify(pub.noteParts), ['parts-token-secret', 'parts-auth-secret'], 'publicRun');

  const stored = sanitizeStoredRun({
    id: 'run_stored001',
    prompt: 'old',
    noteParts: [
      {
        code: 'legacy',
        params: { token: 'stored-token-secret', nested: { apiKey: 'stored-api-secret' } },
      },
    ],
  });
  assertNoSecret(
    JSON.stringify(stored.noteParts),
    ['stored-token-secret', 'stored-api-secret'],
    'sanitizeStoredRun',
  );
});

test('Medium4 URL query 超长凭据名/混合大小写双端一致，安全外链同步脱敏', () => {
  const names = [
    `${'A'.repeat(150)}_token`,
    `${'B'.repeat(120)}_ToKeN`,
    `${'C'.repeat(200)}_apiKey2`,
    `${'D'.repeat(260)}_PASSWORD`,
  ];
  for (const name of names) {
    const url = `https://x.test/a?${name}=SECRET_LONG&q=1`;
    const server = serverUrl(url);
    const client = clientUrl(url);
    assert.equal(server, client, `双端不一致 len=${name.length}`);
    assertNoSecret(server, ['SECRET_LONG'], `long name len=${name.length}`);
    assert.equal(server.includes('q=1'), true, '非敏感参数应保留');
    assert.equal(server.includes('[已隐藏:凭据]'), true);
  }
  for (const name of [`${'A'.repeat(150)}_token`, `${'B'.repeat(140)}_ToKeN`]) {
    const url = `https://x.test/a?${name}=SECRET_LINK&q=1`;
    assert.ok(url.length <= 300);
    const server = safeExternalUrl(url);
    const client = safeExternalLink(url);
    assert.equal(server, client, '外链双端不一致');
    assertNoSecret(server, ['SECRET_LINK'], 'safeExternal');
    assert.equal(server.includes('[已隐藏:凭据]'), true);
  }
});

test('Low URL query 5000 例确定性双端 fuzz 一致', () => {
  let seed = 123456789;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const names = [
    'token',
    'Token',
    'ToKeN',
    'accessToken',
    'refreshToken',
    'api_key',
    'API_KEY2',
    'sessionId',
    'cookie',
    'pwd',
    'keyword',
    'author',
    'monkey',
    'design',
    'debug',
    'q',
    'token2',
    'clientSecret',
    'pASSWORD',
    'auth',
    'jwt',
    'sig',
    'secret2',
    'x',
  ];
  const values = [
    'abc',
    'V7',
    'abc%20def',
    '"abc def"',
    '"abc\\"def"',
    '\\"abc\\"',
    'abc\\"def',
    'a=b',
    'a&b',
    'abc%3Ddef',
    '""',
    '[已隐藏:凭据]',
    'sec:ret',
    '%22quoted%22',
  ];
  const separators = ['?', '&', '#', ';', '%26', '%3F'];
  for (let i = 0; i < 5000; i += 1) {
    let url = 'https://x.test/a?debug&q=1';
    const count = 1 + Math.floor(rand() * 4);
    for (let j = 0; j < count; j += 1) {
      const sep = pick(separators);
      let name = pick(names);
      if (rand() < 0.1) name = encodeURIComponent(name);
      const eq = rand() < 0.15 ? '%3D' : rand() < 0.1 ? '%253D' : '=';
      url += `${sep}${name}${eq}${pick(values)}`;
    }
    assert.equal(serverUrl(url), clientUrl(url), `fuzz #${i}: ${url}`);
  }
});

test('Medium5 超长 BEGIN label 流式/非流式跨 chunk 正确隐藏且缓冲有界', () => {
  const labels = [
    `${'A'.repeat(120)} PRIVATE KEY`,
    `${'B'.repeat(200)} PRIVATE KEY`,
    `${'C'.repeat(1000)} PRIVATE KEY`,
  ];
  for (const label of labels) {
    const begin = `-----BEGIN ${label}-----`;
    const end = `-----END ${label}-----`;
    const text = `before\n${begin}\nLEAK_LONG_LABEL_BODY\n${end}\nafter long label\n`;
    const direct = redact(text);
    assertNoSecret(direct, ['LEAK_LONG_LABEL_BODY'], `direct label=${label.length}`);
    assert.equal(direct.includes('after long label'), true);
    assert.equal((direct.match(/\[已隐藏:私钥\]/g) || []).length, 1);
    for (const size of [1, 3, 50, 500]) {
      const redactor = new StreamRedactor();
      let out = '';
      let maxBuffer = 0;
      for (let index = 0; index < text.length; index += size) {
        out += redactor.push(text.slice(index, index + size));
        maxBuffer = Math.max(maxBuffer, redactor.buffer.length);
      }
      out += redactor.flush();
      assertNoSecret(out, ['LEAK_LONG_LABEL_BODY'], `stream label=${label.length} chunk=${size}`);
      assert.equal(out.includes('after long label'), true, `流失尾文 label=${label.length} chunk=${size}`);
      assert.equal((out.match(/\[已隐藏:私钥\]/g) || []).length, 1);
      assert.ok(maxBuffer <= label.length + 128, `buffer 越界 ${maxBuffer} label=${label.length}`);
    }
  }
});

test('Medium6 未闭合 BEGIN 扫描线性有界，大输入不呈二次退化', () => {
  const timings = [];
  for (const n of [2000, 4000, 8000]) {
    const blocks = '-----BEGIN PRIVATE KEY-----\n'.repeat(n);
    const started = performance.now();
    const out = redact(blocks);
    const elapsed = performance.now() - started;
    timings.push({ n, elapsed });
    assert.equal((out.match(/\[已隐藏:私钥\]/g) || []).length, 1);
  }
  const small = timings[0].elapsed;
  const large = timings[2].elapsed;
  assert.ok(large < 2000, `8000 块耗时过长: ${Math.round(large)}ms`);
  assert.ok(
    large < Math.max(250, small * 15),
    `疑似二次退化: ${Math.round(small)}ms -> ${Math.round(large)}ms`,
  );

  const unique = Array.from({ length: 2000 }, (_, index) => `-----BEGIN A${index} PRIVATE KEY-----\n`).join(
    '',
  );
  const started = performance.now();
  const out = redact(unique);
  assert.equal((out.match(/\[已隐藏:私钥\]/g) || []).length, 1);
  assert.ok(performance.now() - started < 2000, '唯一长标签 BEGIN 扫描退化');
});

test('High1b 未闭合 PEM 同行/弱首 token/空格正文 fail-closed，直接/流式一致', () => {
  const cases = [
    [
      'lower-space',
      '-----BEGIN RSA PRIVATE KEY-----\nabcdefgh ijklmnop\nnext line text\n',
      ['abcdefgh ijklmnop', 'next line text'],
      '',
    ],
    ['lower-space-single', '-----BEGIN RSA PRIVATE KEY-----\nabcdefgh ijklmnop', ['abcdefgh ijklmnop'], ''],
    ['lower-prose', '-----BEGIN RSA PRIVATE KEY-----\nsecretvalue hello\n', ['secretvalue'], ''],
    [
      'lower-multi-space',
      '-----BEGIN RSA PRIVATE KEY-----\nalpha beta gamma delta',
      ['alpha', 'beta', 'gamma', 'delta'],
      '',
    ],
    [
      'same-line-weak',
      'prefix -----BEGIN RSA PRIVATE KEY----- weakbody morebody suffix normal',
      ['weakbody', 'morebody', 'suffix normal'],
      '',
    ],
    [
      'mixed-case',
      '-----begin Rsa PRIVATE key-----\nMIIBMIXEDCASEBODY\n-----end Rsa PRIVATE key-----\nafter mixed\n',
      ['MIIBMIXEDCASEBODY'],
      'after mixed',
    ],
    [
      'mismatch-end',
      'before\n-----BEGIN PGP PRIVATE KEY BLOCK-----\nMISMATCHBODY999\n-----END OPENSSH PRIVATE KEY-----\nafter mismatch\n',
      ['MISMATCHBODY999', 'after mismatch'],
      '',
    ],
  ];
  for (const [name, text, secrets, keep] of cases) {
    const direct = redact(text);
    assertNoSecret(direct, secrets, `direct ${name}`);
    if (keep) assert.equal(direct.includes(keep), true, `direct ${name} 后文丢失: ${direct}`);
    else
      assert.equal(
        secrets.some((item) => direct.includes(item)),
        false,
        `direct ${name}`,
      );
    assert.match(direct, /\[已隐藏:私钥\]/, name);
    for (const size of [1, 3, 17, 128]) {
      const stream = feed(text, size).out;
      assertNoSecret(stream, secrets, `stream ${name} chunk=${size}`);
      if (keep) assert.equal(stream.includes(keep), true, `stream ${name} 后文丢失: ${stream}`);
      assert.equal(stream, direct, `${name} chunk=${size} 直接/流式不一致`);
    }
  }
});

test('High2b 超 4KB 空格/无换行 PEM 正文 flush 不泄，缓冲有界且 fail-closed', () => {
  const parts = [];
  for (let index = 0; index < 80; index += 1) {
    parts.push(
      String.fromCharCode(65 + (index % 26)).repeat(32) + String.fromCharCode(66 + (index % 24)).repeat(32),
    );
  }
  const spacedBody = parts.join(' ');
  assert.ok(spacedBody.length > 4096);
  const text = `-----BEGIN RSA PRIVATE KEY-----\n${spacedBody}`;
  const direct = redact(text);
  assertNoSecret(direct, [spacedBody.slice(-200)], 'direct spaced huge');
  assert.equal(direct, '[已隐藏:私钥]\n');
  for (const size of [1, 3, 50, 500]) {
    const { out, maxBuffer } = feed(text, size);
    assertNoSecret(out, [spacedBody.slice(-200), spacedBody.slice(-40)], `stream spaced chunk=${size}`);
    assert.equal(out, direct, `spaced chunk=${size} 不一致`);
    assert.ok(maxBuffer <= 256, `隐藏态缓冲区必须有界，实际 ${maxBuffer}`);
  }

  const tailText = `${text}\nafter huge body safe\n`;
  const directTail = redact(tailText);
  assertNoSecret(directTail, [spacedBody.slice(-200), 'after huge body safe'], 'direct spaced tail');
  assert.equal(directTail, '[已隐藏:私钥]\n');
  for (const size of [1, 3, 50, 500]) {
    const { out } = feed(tailText, size);
    assertNoSecret(out, [spacedBody.slice(-200), 'after huge body safe'], `stream spaced tail chunk=${size}`);
    assert.equal(out, directTail, `spaced tail chunk=${size} 不一致`);
    assert.equal(out.includes('after huge body safe'), false);
  }
});

test('High3b 超长/异常 BEGIN 标签 fail-closed 不泄，流式缓冲有界且保留后文', () => {
  const labels = [
    `${'A'.repeat(20000)} PRIVATE KEY`,
    `${'B'.repeat(16380)} PRIVATE KEY`,
    `${'C'.repeat(16384 - 12)} PRIVATE KEY`,
    `${'x-'.repeat(3000)}PRIVATE KEY`,
  ];
  for (const label of labels) {
    const text = `before\n-----BEGIN ${label}-----\nLEAK_HUGE_LABEL_BODY\n-----END ${label}-----\nafter huge label\n`;
    const direct = redact(text);
    assertNoSecret(direct, ['LEAK_HUGE_LABEL_BODY', 'PRIVATE KEY'], `direct label=${label.length}`);
    assert.equal(direct.includes('after huge label'), true, `direct label=${label.length} 后文丢失`);
    assert.equal((direct.match(/\[已隐藏:私钥\]/g) || []).length, 1);
    for (const size of [1, 50, 500]) {
      const { out, maxBuffer } = feed(text, size);
      assertNoSecret(out, ['LEAK_HUGE_LABEL_BODY'], `stream label=${label.length} chunk=${size}`);
      assert.equal(out.includes('after huge label'), true, `stream label=${label.length} 后文丢失`);
      assert.equal((out.match(/\[已隐藏:私钥\]/g) || []).length, 1);
      assert.equal(out, direct, `label=${label.length} chunk=${size} 直接/流式不一致`);
      assert.ok(maxBuffer <= 5000, `label=${label.length} chunk=${size} buffer=${maxBuffer} 越界`);
    }
  }
});

test('Medium4b 唯一标签叠加 END 线性扫描，8000 块阈值且相对 2000 无二次退化', () => {
  const quad = (count, width = 0) => {
    let text = '';
    for (let index = 0; index < count; index += 1) {
      const suffix = String(index).padStart(6, '0');
      const label =
        width > 0 ? `A${suffix}${'B'.repeat(Math.max(1, width - 7))} PRIVATE KEY` : `X${index}Z PRIVATE KEY`;
      text += `-----BEGIN ${label}-----\n`;
    }
    text += '-----END NOPE PRIVATE KEY-----\n';
    const started = performance.now();
    const out = redact(text);
    return { ms: performance.now() - started, out, count };
  };
  const timings = [2000, 8000].map((count) => quad(count));
  for (const result of timings) {
    assert.equal((result.out.match(/\[已隐藏:私钥\]/g) || []).length, 1);
    assert.equal(result.out.includes('NOPE PRIVATE KEY'), false, 'END 文本不应漏出');
  }
  const [small, large] = timings;
  assert.ok(large.ms < 1500, `8000 唯一标签块耗时过长: ${Math.round(large.ms)}ms`);
  assert.ok(
    large.ms < Math.max(300, small.ms * 12),
    `疑似二次退化: ${small.ms.toFixed(1)}ms -> ${large.ms.toFixed(1)}ms`,
  );

  const longSmall = quad(250, 4000);
  const longLarge = quad(1000, 4000);
  assert.equal((longLarge.out.match(/\[已隐藏:私钥\]/g) || []).length, 1);
  assert.ok(longLarge.ms < 1500, `1000 长标签块耗时过长: ${Math.round(longLarge.ms)}ms`);
  assert.ok(
    longLarge.ms < Math.max(400, longSmall.ms * 12),
    `长标签疑似二次退化: ${longSmall.ms.toFixed(1)}ms -> ${longLarge.ms.toFixed(1)}ms`,
  );

  const smallText = Array.from(
    { length: 300 },
    (_, index) => `-----BEGIN Q${index}Z PRIVATE KEY-----\n`,
  ).join('');
  const smallDirect = redact(smallText);
  for (const size of [50, 4096]) {
    assert.equal(feed(smallText, size).out, smallDirect, `唯一标签块流式 chunk=${size} 不一致`);
  }
});

test('Medium5b URL 占位符前缀/未闭合绕过修复，双端一致且合法占位符幂等', () => {
  const cases = [
    ['https://x.test/a?token=[已隐藏:凭据', 'https://x.test/a?token=[已隐藏:凭据]'],
    ['https://x.test/a?token=[已隐藏:凭据&q=1', 'https://x.test/a?token=[已隐藏:凭据]&q=1'],
    ['https://x.test/a?token=[已隐藏:凭据LEAK&q=1', 'https://x.test/a?token=[已隐藏:凭据]&q=1'],
    ['https://x.test/a?token=[已隐藏:凭据]LEAK&q=1', 'https://x.test/a?token=[已隐藏:凭据]&q=1'],
    [
      'https://x.test/a?token=[已隐藏:凭据]&password=[已隐藏:凭据]FAKE&q=1',
      'https://x.test/a?token=[已隐藏:凭据]&password=[已隐藏:凭据]&q=1',
    ],
    ['https://x.test/a?token=[已隐藏:凭据]&q=1', 'https://x.test/a?token=[已隐藏:凭据]&q=1'],
  ];
  for (const [url, expected] of cases) {
    const server = serverUrl(url);
    const client = clientUrl(url);
    assert.equal(server, client, `双端不一致: ${url}`);
    assert.equal(server, expected, `${url} -> ${server}`);
    assert.equal(server.includes('LEAK'), false, url);
    assert.equal(server.includes('FAKE'), false, url);
    assert.equal(redact(url), server, `redact 不一致: ${url}`);
  }
});

test('Medium6 passphrase/passcode 与独立 key 字段脱敏，指标上下文不误伤', () => {
  for (const name of [
    'passphrase',
    'passcode',
    'PASS_PHRASE',
    'newPassphrase',
    'passCode',
    'key',
    'Key',
    'api key',
    'to ken',
    'to\u200bken',
  ]) {
    assert.equal(isSensitiveCredentialName(name), true, name);
    assert.equal(isSensitiveUrlQueryName(name), true, name);
  }
  for (const name of ['keyword', 'author', 'monkey', 'design', 'pä rolle']) {
    assert.equal(isSensitiveCredentialName(name), false, name);
    assert.equal(isSensitiveUrlQueryName(name), false, name);
  }
  for (const name of ['passphrase', 'passcode', 'to%20ken', 'to%0Bken', '%2574oken']) {
    const url = `https://x.test/a?${name}=SECRET_NAME_VAL&q=1`;
    const server = serverUrl(url);
    assert.equal(server, clientUrl(url), name);
    assertNoSecret(server, ['SECRET_NAME_VAL'], name);
    assert.equal(server.includes('q=1'), true);
  }

  const textSecrets = [
    ['passphrase: SECRET_PASS_PHRASE', 'SECRET_PASS_PHRASE'],
    ['passcode=SECRET_PASS_CODE', 'SECRET_PASS_CODE'],
    ['key=SECRET_STANDALONE_KEY', 'SECRET_STANDALONE_KEY'],
    ['--passphrase SECRET_FLAG_PASS', 'SECRET_FLAG_PASS'],
    ['--passcode=SECRET_FLAG_CODE', 'SECRET_FLAG_CODE'],
  ];
  for (const [input, secret] of textSecrets) {
    const out = redact(input);
    assertNoSecret(out, [secret], input);
    assert.match(out, /\[已隐藏:凭据\]/, input);
  }

  const value = redactValue({
    key: 'SECRET_OBJ_KEY',
    Key: 'SECRET_OBJ_KEY2',
    passphrase: 'SECRET_OBJ_PASS_PHRASE',
    passcode: { nested: 'SECRET_OBJ_PASS_CODE' },
    nested: {
      passphrase2: ['SECRET_ARRAY_PASS'],
      key2: 'SECRET_KEY2',
      ok: 'keep-value',
    },
    budget: {
      usage: [
        { key: 'rounds', used: 2 },
        { key: 'maxOutputChars', used: 20 },
      ],
      breach: { key: 'maxRounds', used: 3, limit: 2 },
    },
    noteParts: [{ code: 'budget_stopped', params: { breach: { key: 'maxRounds', used: 3 } } }],
  });
  const blob = JSON.stringify(value);
  assertNoSecret(
    blob,
    ['SECRET_OBJ_KEY', 'SECRET_OBJ_PASS_PHRASE', 'SECRET_OBJ_PASS_CODE', 'SECRET_ARRAY_PASS', 'SECRET_KEY2'],
    'redactValue',
  );
  assert.equal(blob.includes('keep-value'), true);
  assert.equal(value.budget.usage[0].key, 'rounds');
  assert.equal(value.budget.usage[1].key, 'maxOutputChars');
  assert.equal(value.budget.breach.key, 'maxRounds');
  assert.equal(value.noteParts[0].params.breach.key, 'maxRounds');

  const noteParams = sanitizeNoteParams({
    breach: { key: 'maxRounds', used: 3, limit: 2 },
    passphrase: 'NOTE_PASSPHRASE_SECRET',
    passcode: 'NOTE_PASSCODE_SECRET',
    key: 'NOTE_KEY_SECRET',
    nested: { key: 'maxTokens', passphrase: 'NOTE_NESTED_PASS' },
  });
  const noteBlob = JSON.stringify(noteParams);
  assertNoSecret(
    noteBlob,
    ['NOTE_PASSPHRASE_SECRET', 'NOTE_PASSCODE_SECRET', 'NOTE_KEY_SECRET', 'NOTE_NESTED_PASS'],
    'noteParams',
  );
  assert.equal(noteParams.breach.key, 'maxRounds');
  assert.equal(noteParams.nested.key, 'maxTokens');

  const reportValue = sanitizeReportValue({
    key: 'REPORT_KEY_SECRET',
    passphrase: 'REPORT_PASS_SECRET',
    passcode: 'REPORT_CODE_SECRET',
    keep: 'report-keep',
  });
  assertNoSecret(
    JSON.stringify(reportValue),
    ['REPORT_KEY_SECRET', 'REPORT_PASS_SECRET', 'REPORT_CODE_SECRET'],
    'sanitizeReportValue',
  );
  assert.equal(JSON.stringify(reportValue).includes('report-keep'), true);

  const parts = sanitizeNoteParts([
    {
      code: 'sample',
      params: {
        key: 'PARTS_KEY_SECRET',
        passphrase: 'PARTS_PASS_SECRET',
        passcode: 'PARTS_CODE_SECRET',
        breach: { key: 'maxCostUsd', used: 1, limit: 2 },
      },
    },
  ]);
  const pub = publicRun({
    id: 'run_parts0002',
    prompt: 'x',
    mode: 'lead',
    state: 'COMPLETED',
    cwd: '/tmp',
    noteParts: parts,
  });
  const pubBlob = JSON.stringify(pub.noteParts);
  assertNoSecret(pubBlob, ['PARTS_KEY_SECRET', 'PARTS_PASS_SECRET', 'PARTS_CODE_SECRET'], 'publicRun');
  assert.equal(pubBlob.includes('maxCostUsd'), true);

  const stored = sanitizeStoredRun({
    id: 'run_stored002',
    prompt: 'old',
    noteParts: [
      {
        code: 'legacy',
        params: {
          key: 'STORED_KEY_SECRET',
          passphrase: 'STORED_PASS_SECRET',
          passcode: 'STORED_CODE_SECRET',
          breach: { key: 'maxRounds', used: 2, limit: 1 },
        },
      },
    ],
  });
  const storedBlob = JSON.stringify(stored.noteParts);
  assertNoSecret(
    storedBlob,
    ['STORED_KEY_SECRET', 'STORED_PASS_SECRET', 'STORED_CODE_SECRET'],
    'sanitizeStoredRun',
  );
  assert.equal(storedBlob.includes('maxRounds'), true);
});

test('Low URL query 5000 例确定性双端 fuzz 覆盖占位符前缀/空格/零宽/双重编码', () => {
  let seed = 987654321;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const names = [
    'token',
    'Token',
    'ToKeN',
    'to%20ken',
    'to%0Bken',
    'to%09ken',
    '%74oken',
    '%2574oken',
    'passphrase',
    'passcode',
    'api_key',
    'key',
    'token2',
  ];
  const values = [
    'abc',
    '[已隐藏:凭据',
    '[已隐藏:凭据]',
    '[已隐藏:凭据]LEAK',
    '[已隐藏:凭据LEAK',
    '[已隐藏:凭据XYZ&q=1',
    '"abc def"',
    'abc%20def',
    'a&b',
    '""',
  ];
  const separators = ['?', '&', '#', ';'];
  for (let i = 0; i < 5000; i += 1) {
    let url = 'https://x.test/a?debug&q=1';
    const count = 1 + Math.floor(rand() * 4);
    for (let j = 0; j < count; j += 1) {
      const sep = pick(separators);
      let name = pick(names);
      if (rand() < 0.1) name = encodeURIComponent(name);
      const eq = rand() < 0.15 ? '%3D' : rand() < 0.1 ? '%253D' : '=';
      url += `${sep}${name}${eq}${pick(values)}`;
    }
    const server = serverUrl(url);
    const client = clientUrl(url);
    assert.equal(server, client, `fuzz #${i}: ${url}`);
    assert.equal(server.includes('LEAK'), false, `fuzz LEAK #${i}: ${url} -> ${server}`);
  }
});
