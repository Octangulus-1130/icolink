/**
 * 第三轮复审回归（B 第二波）：
 * - PEM 多头部/配对 END/失配与缺失 END 恢复/跨 chunk 流式与单行 JSON 转义；
 * - 全局 redact 凭据名赋值/请求头整值脱敏与对外路径（API/导出/MCP/持久化/publicRun）；
 * - provenance 连字符头、路径含 =/&/引号/空格/参数尾部；
 * - URL query 精确参数名、引号/编码值、双端一致与 300/空白校验；
 * - Low：原型键、双重转义 JSON、小上限占位符、Markdown 行内 code span。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  StreamRedactor,
  isSensitiveCredentialName,
  redact,
  redactUrlQuerySecrets as serverRedactUrl,
} from '../src/util.js';
import { redactBoundedText } from '../src/redact-value.js';
import { sanitizeReportText, sanitizeReportValue } from '../src/provenance-shape.js';
import { buildProvenanceReport, renderProvenanceReport } from '../src/provenance-report.js';
import { safeExternalUrl } from '../src/citations.js';
import { redactUrlQuerySecrets as clientRedactUrl, safeExternalLink } from '../public/evidence-view.js';
import { publicRun } from '../src/store/public-shape.js';
import { sanitizeStoredRun, readSanitizedRun } from '../src/store/sanitizers.js';
import { Store } from '../src/store.js';
import { formatRun } from '../src/mcp-tools.js';
import { startServer } from '../src/server.js';

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-redact3-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function feed(redactor, text, size = 5, flush = true) {
  let out = '';
  for (let index = 0; index < text.length; index += size) {
    out += redactor.push(text.slice(index, index + size));
  }
  return flush ? out + redactor.flush() : out;
}

function assertNoSecrets(text, secrets, label = '') {
  for (const secret of secrets) {
    assert.equal(String(text).includes(secret), false, `${label} 泄漏 ${secret}: ${text}`);
  }
}

test('High1 多类 PEM 头与配对 END：直接/流式分片整块隐藏且后续输出恢复', () => {
  const body = 'MIIEPRIVATEBODYsecretline111';
  const cases = [
    ['PGP PRIVATE KEY BLOCK', '-----BEGIN PGP PRIVATE KEY BLOCK-----', '-----END PGP PRIVATE KEY BLOCK-----'],
    ['OPENSSH PRIVATE KEY', '-----BEGIN OPENSSH PRIVATE KEY-----', '-----END OPENSSH PRIVATE KEY-----'],
    [
      'SSH2 ENCRYPTED PRIVATE KEY',
      '-----BEGIN SSH2 ENCRYPTED PRIVATE KEY-----',
      '-----END SSH2 ENCRYPTED PRIVATE KEY-----',
    ],
    ['SSH2 spaced', '---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----', '---- END SSH2 ENCRYPTED PRIVATE KEY ----'],
    ['RSA', '-----BEGIN RSA PRIVATE KEY-----', '-----END RSA PRIVATE KEY-----'],
    ['EC', '-----BEGIN EC PRIVATE KEY-----', '-----END EC PRIVATE KEY-----'],
    ['DSA', '-----BEGIN DSA PRIVATE KEY-----', '-----END DSA PRIVATE KEY-----'],
    ['ENCRYPTED', '-----BEGIN ENCRYPTED PRIVATE KEY-----', '-----END ENCRYPTED PRIVATE KEY-----'],
  ];
  for (const [name, begin, end] of cases) {
    const pem = `prefix ${name}\n${begin}\n${body}\n${body}2\n${end}\nsuffix normal\n`;
    const direct = redact(pem);
    assert.equal(direct.includes(body), false, `${name} 直接脱敏泄漏正文`);
    assert.equal(direct.includes('suffix normal'), true, `${name} 后续输出被吞`);
    assert.match(direct, /\[已隐藏:私钥\]/, name);
    assert.equal((direct.match(/\[已隐藏:私钥\]/g) || []).length, 1, name);

    const redactor = new StreamRedactor();
    const stream = feed(redactor, pem, 3, false);
    assert.equal(redactor.inPemBlock, false, `${name} 配对结束后必须退出 PEM 态`);
    const full = stream + redactor.flush();
    assert.equal(full.includes(body), false, `${name} 流式泄漏正文`);
    assert.equal(full.includes('suffix normal'), true, `${name} 流式后续输出被吞`);
    assert.match(full, /\[已隐藏:私钥\]/, name);
    assert.equal((full.match(/\[已隐藏:私钥\]/g) || []).length, 1, name);
  }
});

test('High1 未配对 END fail-closed、多块与下一 BEGIN 重置、单行/JSON 转义不泄漏', () => {
  const mismatchBody = 'MISMATCHSECRETBODY111';
  const mismatch = [
    'before',
    '-----BEGIN PGP PRIVATE KEY BLOCK-----',
    mismatchBody,
    mismatchBody,
    '-----END OPENSSH PRIVATE KEY-----',
    'after normal output',
    '',
  ].join('\n');
  const mismatchDirect = redact(mismatch);
  const mismatchStream = feed(new StreamRedactor(), mismatch, 7);
  for (const out of [mismatchDirect, mismatchStream]) {
    assertNoSecrets(out, [mismatchBody, 'after normal output'], 'END 失配');
    assert.equal(out.includes('after normal output'), false, `失配 END 未保持隐藏: ${out}`);
    assert.match(out, /\[已隐藏:私钥\]/);
  }
  assert.equal(mismatchStream, mismatchDirect, 'END 失配直接/流式不一致');

  const missingBody = 'UNCLOSEDSECRETBODY222';
  const missing = [
    'before',
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    missingBody,
    '正常输出内容 here',
    '',
  ].join('\n');
  const missingDirect = redact(missing);
  const missingStream = feed(new StreamRedactor(), missing, 5);
  for (const out of [missingDirect, missingStream]) {
    assertNoSecrets(out, [missingBody, '正常输出内容 here'], '缺失 END');
    assert.equal(out.includes('正常输出内容 here'), false, `缺失 END 未保持隐藏: ${out}`);
    assert.match(out, /\[已隐藏:私钥\]/);
  }
  assert.equal(missingStream, missingDirect, '缺失 END 直接/流式不一致');

  const multi = [
    '-----BEGIN PGP PRIVATE KEY BLOCK-----',
    'FIRSTSECRETBODY333',
    '-----END PGP PRIVATE KEY BLOCK-----',
    '',
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    'SECONDSECRETBODY444',
    '-----END OPENSSH PRIVATE KEY-----',
    '',
    'done',
    '',
  ].join('\n');
  for (const out of [redact(multi), feed(new StreamRedactor(), multi, 6)]) {
    assertNoSecrets(out, ['FIRSTSECRETBODY333', 'SECONDSECRETBODY444'], '多块');
    assert.equal((out.match(/\[已隐藏:私钥\]/g) || []).length, 2, out);
    assert.equal(out.includes('done'), true, out);
  }

  const reset = [
    '-----BEGIN PGP PRIVATE KEY BLOCK-----',
    'RESETSECRETBODY555',
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    'RESETSECRETBODY666',
    '-----END OPENSSH PRIVATE KEY-----',
    'after reset output',
    '',
  ].join('\n');
  const resetDirect = redact(reset);
  const resetStream = feed(new StreamRedactor(), reset, 4);
  for (const out of [resetDirect, resetStream]) {
    assertNoSecrets(out, ['RESETSECRETBODY555', 'RESETSECRETBODY666'], '嵌套未配对');
    assert.equal(out.includes('after reset output'), false, out);
    assert.equal((out.match(/\[已隐藏:私钥\]/g) || []).length, 1, out);
  }
  assert.equal(resetStream, resetDirect, '嵌套未配对直接/流式不一致');

  const single = 'prefix -----BEGIN PGP PRIVATE KEY BLOCK-----MIIEsinglebody777 suffix normal';
  const singleDirect = redact(single);
  assertNoSecrets(singleDirect, ['MIIEsinglebody777', 'suffix normal'], '单行直接');
  assert.equal(singleDirect.includes('prefix '), true, singleDirect);
  const singleStream = feed(new StreamRedactor(), `${single}\n`, 4);
  assertNoSecrets(singleStream, ['MIIEsinglebody777', 'suffix normal'], '单行流式');
  assert.equal(singleStream, singleDirect, '单行未闭合直接/流式不一致');

  const jsonEscaped = '{"key":"-----BEGIN PRIVATE KEY-----\\nMIIEjsonsecretbody888\\n","note":"keep me"}';
  const jsonOut = redact(jsonEscaped);
  assertNoSecrets(jsonOut, ['MIIEjsonsecretbody888', 'keep me'], 'JSON 转义 PEM');
  assert.equal(jsonOut.includes('keep me'), false, jsonOut);
  assert.match(jsonOut, /\[已隐藏:私钥\]/);
});

test('High2 全局 redact 凭据名赋值与请求头整值脱敏，不影响普通文本/相对 URL', () => {
  const cases = [
    ['Authorization: Basic dXNlcjpwYXNz', ['dXNlcjpwYXNz', 'Basic']],
    ['authorization: bearer short', ['short']],
    ['Authorization: Bearer long-header-secret-value', ['long-header-secret-value']],
    ['Authorization: Token abc def ghi', ['abc', 'def', 'ghi']],
    ['Proxy-Authorization: Basic proxysecret', ['proxysecret']],
    ['X-Api-Key: api-key-secret', ['api-key-secret']],
    ['x-auth-token: auth-token-secret', ['auth-token-secret']],
    ['Set-Cookie: sid=set-cookie-secret; HttpOnly', ['set-cookie-secret']],
    ['Cookie: session=cookie-secret; theme=dark', ['cookie-secret']],
    ['OPENAI_API_KEY=openai-secret-value', ['openai-secret-value']],
    ['export OPENAI_API_KEY="abc def"', ['abc', 'def']],
    ['{"apiKey": "secret with spaces"}', ['secret with spaces']],
    ["'client_secret': 'client secret value'", ['client secret value']],
    ['apiKey: colon-secret-value', ['colon-secret-value']],
    ['apiKey=equals-secret-value', ['equals-secret-value']],
    ['-H "Authorization: Basic curlsecret" https://x.test/?q=1', ['curlsecret']],
    ['{\\"apiKey\\":\\"escaped secret value\\"}', ['escaped secret value']],
    ['\\"X-Api-Key\\":\\"escaped header secret\\"', ['escaped header secret']],
  ];
  for (const [input, secrets] of cases) {
    const out = redact(input);
    assertNoSecrets(out, secrets, input);
    assert.match(out, /\[已隐藏:(?:凭据|OpenAI 密钥|Bearer 令牌|JWT)\]/);
  }
  const curl = redact('-H "Authorization: Basic curlsecret" https://x.test/?q=1');
  assert.equal(curl.includes('curlsecret'), false);
  assert.match(curl, /https:\/\/x\.test\/\?q=1/, '授权头之后的 URL 不能吞');
  assert.equal(curl.includes('Authorization: [已隐藏:凭据]'), true, curl);

  const plainCases = [
    '这份报告的结论是：转换率提升了 12.5%。文件在 /data/report.md。',
    'keyword=abc author=xyz monkey=1 design=2',
    'docs/ok.md',
    './local/file.txt',
    'output/relative name.md',
    'https://example.test/path?q=1',
  ];
  for (const plain of plainCases) {
    assert.equal(redact(plain), plain, `普通文本/相对 URL 被误伤：${plain}`);
  }
  assert.equal(isSensitiveCredentialName('keyword'), false);
  assert.equal(isSensitiveCredentialName('author'), false);
  assert.equal(isSensitiveCredentialName('monkey'), false);
  assert.equal(isSensitiveCredentialName('design'), false);
  for (const header of [
    'Authorization',
    'Proxy-Authorization',
    'X-Api-Key',
    'X-Auth-Token',
    'Set-Cookie',
    'Cookie',
    'OPENAI_API_KEY',
    'apiKey',
  ]) {
    assert.equal(isSensitiveCredentialName(header), true, header);
  }
});

test('High3/Medium4 provenance 连字符头整值脱敏与路径 =/&/引号/空格/参数尾部不泄漏', () => {
  const headers = [
    ['X-Api-Key: hdrsecret1', 'hdrsecret1'],
    ['Proxy-Authorization: Basic hdrsecret2', 'hdrsecret2'],
    ['Set-Cookie: sid=hdrsecret3; HttpOnly', 'hdrsecret3'],
    ['X-Auth-Token: hdrsecret4', 'hdrsecret4'],
  ];
  const headerText = headers.map(([line]) => line).join('\n');
  const headerOut = sanitizeReportText(headerText, 500);
  for (const [, secret] of headers) assert.equal(headerOut.includes(secret), false, headerOut);
  assert.equal((headerOut.match(/\[已隐藏:凭据\]/g) || []).length, 4, headerOut);

  const nested = sanitizeReportValue({
    headers: {
      'X-Api-Key': 'objsecret1',
      'Proxy-Authorization': 'objsecret2',
      'X-Auth-Token': 'objsecret3',
    },
    'Set-Cookie': 'objsecret4',
    note: 'X-Api-Key: objsecret5',
  });
  const serialized = JSON.stringify(nested);
  assertNoSecrets(serialized, ['objsecret1', 'objsecret2', 'objsecret3', 'objsecret4', 'objsecret5']);

  const pathCases = [
    'before /tmp/My File=a&b.txt after',
    "before /tmp/O'Brien/file.txt after",
    'before "C:\\O\'Brien\\My File.txt" after',
    "before 'C:\\\\O\\'Brien\\\\My File.txt' after".replace(/\\\\/g, '\\'),
    'before C:\\Program Files (x86)\\My App\\a=b&c.txt after',
    'before \\\\server\\share\\My Folder\\a=b&c.txt after',
    'before file:/etc/passwd?x=1&y=2 after',
    'before file://host/share/a=b&c.txt after',
    'before /home/alice/My Documents/file.txt?token=abc after',
  ];
  const forbiddenPieces = [
    'My File',
    'My Folder',
    'My Documents',
    'Program Files',
    "O'Brien",
    'Brien',
    'passwd',
    'a=b',
    'c=d',
    'file.txt',
    'server',
  ];
  for (const pathText of pathCases) {
    const out = sanitizeReportText(pathText, 300);
    assert.match(out, /\[已隐藏:路径\]/, pathText);
    assert.equal(out.startsWith('before '), true, `${pathText} -> ${out}`);
    for (const piece of forbiddenPieces) {
      if (pathText.includes(piece)) assert.equal(out.includes(piece), false, `${pathText} -> ${out}`);
    }
  }
  for (const relative of [
    'docs/ok.md',
    './local/file.txt',
    'output/relative name.md',
    'relative/path=a&b.txt',
  ]) {
    assert.equal(sanitizeReportText(relative, 300), relative, `相对路径必须保留：${relative}`);
  }
  assert.equal(
    sanitizeReportText('visit https://example.test/a?q=1&x=2 now', 300),
    'visit https://example.test/a?q=1&x=2 now',
    'http(s) URL 不应被路径脱敏破坏',
  );
});

test('Medium5 URL query 精确参数名匹配、引号/编码值与双端限长/空白统一', () => {
  const cleanUrls = [
    'https://x.test/a?keyword=abc&author=alice&monkey=1&design=2',
    'https://x.test/a?q=hello%20world&page=2',
    'https://x.test/a?q=1#view=2',
  ];
  for (const url of cleanUrls) {
    assert.equal(serverRedactUrl(url), url, url);
    assert.equal(clientRedactUrl(url), url, url);
    assert.equal(redact(url), url, url);
    assert.equal(safeExternalUrl(url), safeExternalLink(url), url);
  }

  const sensitiveUrls = [
    'https://x.test/a?token=abc&q=1',
    'https://x.test/a?q=1&access_token=abc&state=ok',
    'https://x.test/a?api_key=abc&page=2',
    'https://x.test/a?apikey=abc&page=2',
    'https://x.test/a?secret=abc&page=2',
    'https://x.test/a?client_secret=abc&page=2',
    'https://x.test/a?auth=abc&page=2',
    'https://x.test/a?authorization=abc&page=2',
    'https://x.test/a?password=abc&page=2',
    'https://x.test/a?passwd=abc&page=2',
    'https://x.test/a?pwd=abc&page=2',
    'https://x.test/a?pass=abc&page=2',
    'https://x.test/a?jwt=abc&page=2',
    'https://x.test/a?session=abc&page=2',
    'https://x.test/a?sessionid=abc&page=2',
    'https://x.test/a?cookie=abc&page=2',
    'https://x.test/a?refresh_token=abc&page=2',
    'https://x.test/a?%74oken=abc&page=2',
    'https://x.test/a?token=abc%20def&page=2',
    'https://x.test/a?token="abc def"&page=2',
    'https://x.test/a?token=abc&page=2#auth=def',
  ];
  for (const url of sensitiveUrls) {
    const server = serverRedactUrl(url);
    const client = clientRedactUrl(url);
    assert.equal(server, client, `双端口径不一致：${url}`);
    assert.equal(server.includes('abc'), false, `${url} -> ${server}`);
    assert.equal(server.includes('def'), false, `${url} -> ${server}`);
    assert.match(server, /\[已隐藏:凭据\]/, url);
    assert.match(server, /(?:q=1|state=ok|page=2)/, `${url} 其余参数被吞 -> ${server}`);
  }
  assert.equal(
    serverRedactUrl('https://x.test/a?token="abc def"&page=2'),
    'https://x.test/a?token=[已隐藏:凭据]&page=2',
  );
  assert.equal(
    serverRedactUrl('https://x.test/a?keyword=abc&author=alice&monkey=1&design=2'),
    'https://x.test/a?keyword=abc&author=alice&monkey=1&design=2',
  );

  const safeUrls = [
    'https://user:pass@example.test/spec?token=abc&q=1',
    'https://example.test/a?q=1&access_token=abc#view=1',
    'http://example.test/a?api_key=abc&x=y',
    'https://example.test/a?keyword=keep&author=me&monkey=2&design=3',
  ];
  for (const url of safeUrls) {
    assert.equal(safeExternalUrl(url), safeExternalLink(url), url);
    assertNoSecrets(safeExternalUrl(url), ['abc'], url);
  }

  const spaced = 'https://example.test/a b';
  const longUrl = `https://example.test/${'a'.repeat(290)}?token=abc`;
  assert.equal(safeExternalUrl(spaced), '');
  assert.equal(safeExternalLink(spaced), '');
  assert.equal(safeExternalUrl(longUrl), '');
  assert.equal(safeExternalLink(longUrl), '');
  const atLimit = `https://example.test/${'a'.repeat(300 - 'https://example.test/'.length)}`;
  assert.equal(atLimit.length, 300);
  assert.equal(safeExternalUrl(atLimit), safeExternalLink(atLimit));
  assert.equal(safeExternalUrl(atLimit), atLimit);
});

test('Low 小上限保留占位符语义、原型键与双重转义 JSON 不污染', () => {
  assert.equal(sanitizeReportText('C:\\secret\\path\\file.txt', 6), '[已隐藏:路径]');
  assert.equal(redactBoundedText('sk-abcdefghijklmnopqrstuvwxyz', 12), '[已隐藏:OpenAI 密钥]');
  const smallHeader = sanitizeReportText('Authorization: Basic dXNlcjpwYXNz', 20);
  assert.equal(smallHeader.includes('dXNlcjpwYXNz'), false, smallHeader);
  assert.match(smallHeader, /\[已隐藏:凭据\]/, smallHeader);
  const boundary = redactBoundedText(`${'a'.repeat(95)} sk-abcdefghijklmnopqrstuvwxyz`, 100);
  assert.ok(boundary.length <= 100, String(boundary.length));
  assert.equal(boundary.includes('sk-abcdefghijklmnopqrstuvwxyz'), false);
  assert.match(boundary, /\[已隐藏:[^\]]+\]$/, boundary);

  const polluted = JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":"x","token":"nested-token","safe":"ok"}',
  );
  const cleaned = sanitizeReportValue(polluted);
  assert.equal({}.polluted, undefined, '原型不能被污染');
  assert.equal(Object.prototype.hasOwnProperty.call(cleaned, '__proto__'), false);
  assert.equal(cleaned.safe, 'ok');
  const report = buildProvenanceReport({
    run: {
      id: 'run_proto0001',
      prompt: '原型测试',
      mode: 'lead',
      state: 'FAILED',
      synthesis: { id: 'syn_1', state: 'FAILED', failure: polluted },
    },
    exportedAt: '2026-12-08T03:00:00.000Z',
  });
  const serialized = JSON.stringify(report);
  assert.equal({}.polluted, undefined);
  assert.equal(serialized.includes('polluted'), false);
  assert.equal(serialized.includes('nested-token'), false);

  const escaped = redact(String.raw`{\"apiKey\":\"escaped secret value\"}`);
  assertNoSecrets(escaped, ['escaped secret value']);
  assert.match(escaped, /\[已隐藏:凭据\]/);
  const cleanEscaped = sanitizeReportText('{\\"token\\":\\"double escaped secret\\"}', 300);
  assertNoSecrets(cleanEscaped, ['double escaped secret']);
});

test('Low Markdown 行内 code span 动态反引号与首尾反引号补空格，不再用无效反斜杠转义', () => {
  const md = renderProvenanceReport({
    overview: { title: '代码 span', runId: 'run_`id`', harnessIds: [] },
    verifiedConclusions: [
      {
        text: 'line [M1:1]',
        citations: [{ raw: 'a`b``', type: 'material', id: 'M1', from: 1, to: 1 }],
      },
    ],
    outputFiles: [
      {
        path: 'a|b`c.md',
        generator: 'generator',
        generatedAt: 'now',
        sha256: 'a'.repeat(64),
        currentState: 'present',
      },
    ],
    executionRecords: [],
    reviewRecords: [],
    unresolvedIssues: [],
  });
  assert.ok(md.includes('`` run_`id` ``'), md);
  assert.ok(md.includes('``` a`b`` ```'), md);
  const row = md.split('\n').find((line) => line.startsWith('| ') && line.includes('a\\|b`c.md'));
  assert.ok(row, md);
  assert.ok(row.includes('``a\\|b`c.md``'), row);
  assert.equal(md.includes('\\`'), false, '行内代码里不能出现无效的反斜杠反引号转义');
});

test('High2 对外路径：API/步骤输出/导出报告/MCP/持久化/旧记录/publicRun 全部脱敏', async (t) => {
  const headerSecret = 'header-output-secret-1';
  const apiKeySecret = 'api-key-output-secret-2';
  const cookieSecret = 'cookie-output-secret-3';
  const envSecret = 'env-output-secret-4';
  const flagSecret = 'flag-token-output-secret-5';
  const bearerSecret = 'bearer-equals-output-secret-6';
  const escapedFlagSecret = String.raw`abc\"def-escaped-output-secret-7`;
  const escapedJsonSecret = 'abc"def-nested-json-secret-8';
  const escapedJsonLine = JSON.stringify({ token: escapedJsonSecret, note: 'keep-json-note' });
  const base64Secret = 'b3V0cHV0QmFzZTY0U2VjcmV0MQ==';
  const cliFlagSecret = 'cli-space-output-secret-10';
  const secrets = [
    headerSecret,
    apiKeySecret,
    cookieSecret,
    envSecret,
    flagSecret,
    bearerSecret,
    escapedFlagSecret,
    'def-escaped-output-secret-7',
    escapedJsonSecret,
    'def-nested-json-secret-8',
    base64Secret,
    cliFlagSecret,
  ];
  const content = [
    `Authorization: Basic ${headerSecret}`,
    `X-Api-Key: ${apiKeySecret}`,
    `Set-Cookie: session=${cookieSecret}; HttpOnly`,
    `OPENAI_API_KEY=${envSecret}`,
    `--token=${flagSecret}`,
    `Authorization=Bearer ${bearerSecret}`,
    `--token=${escapedFlagSecret}`,
    escapedJsonLine,
    `Authorization=Bearer ${base64Secret}`,
    `--token ${cliFlagSecret}`,
  ].join('\n');
  const root = tempDir(t);
  const rawRun = {
    id: 'run_api00001',
    prompt: `任务 ${content}`,
    mode: 'lead',
    state: 'COMPLETED',
    outcome: 'ok',
    cwd: root,
    harnessIds: ['a'],
    note: `备注 ${content}`,
    createdAt: '2026-12-08T00:00:00.000Z',
    endedAt: '2026-12-08T00:05:00.000Z',
    steps: [
      {
        id: 'step_1',
        harnessId: 'a',
        name: 'a',
        state: 'FAILED',
        output: `步骤输出 ${content}`,
        thinking: `步骤思考 ${content}`,
        error: `步骤错误 ${content}`,
      },
    ],
    synthesis: {
      id: 'syn_1',
      harnessId: 'a',
      name: 'a',
      state: 'COMPLETED',
      output: `最终结论 ${content}`,
      thinking: `汇总思考 ${content}`,
    },
  };

  const pub = publicRun(rawRun);
  assertNoSecrets(JSON.stringify(pub), secrets, 'publicRun');
  assert.match(JSON.stringify(pub), /已隐藏/);

  const report = buildProvenanceReport({ run: rawRun, exportedAt: '2026-12-08T03:00:00.000Z' });
  const markdown = renderProvenanceReport(report);
  assertNoSecrets(JSON.stringify(report), secrets, '导出报告对象');
  assertNoSecrets(markdown, secrets, '导出报告 Markdown');
  assert.match(markdown, /\[已隐藏:凭据\]/);

  const mcp = formatRun(rawRun);
  assertNoSecrets(mcp, secrets, 'MCP formatRun');
  assert.match(mcp, /已隐藏/);

  const store = new Store(path.join(root, 'sessions.json'));
  const run = store.createRun({
    prompt: `持久化任务 ${content}`,
    mode: 'broadcast',
    harnessIds: ['a'],
    cwd: root,
  });
  const step = store.addStep(run.id, { harnessId: 'a', name: 'a' });
  store.updateStep(run.id, step.id, {
    state: 'FAILED',
    output: `持久化输出 ${content}`,
    thinking: `持久化思考 ${content}`,
    error: `持久化错误 ${content}`,
    reason: `持久化原因 ${content}`,
  });
  store.persist();
  const disk = fs.readFileSync(store.recordPath(run.id), 'utf8');
  assertNoSecrets(disk, secrets, '持久化磁盘记录');

  const oldRaw = {
    id: 'run_old00001',
    status: 'done',
    prompt: `旧记录任务 ${content}`,
    note: `旧记录备注 ${content}`,
    steps: [
      {
        id: 'step_old',
        status: 'ok',
        state: 'COMPLETED',
        output: `旧记录输出 ${content}`,
        thinking: `旧记录思考 ${content}`,
        error: `旧记录错误 ${content}`,
      },
    ],
    createdAt: '2026-12-07T00:00:00.000Z',
  };
  const oldSanitized = sanitizeStoredRun(oldRaw);
  assertNoSecrets(JSON.stringify(oldSanitized), secrets, '旧记录读取');
  const oldPub = publicRun(oldSanitized);
  assertNoSecrets(JSON.stringify(oldPub), secrets, '旧记录 publicRun');
  const readOld = readSanitizedRun(
    {
      get: () => null,
      storage: { readRun: () => ({ ...oldRaw, id: 'run_old00002' }) },
    },
    'run_old00002',
  );
  assertNoSecrets(JSON.stringify(readOld), secrets, 'readSanitizedRun 旧记录');

  const core = {
    store: {
      file: path.join(root, 'sessions.json'),
      get: () => null,
      storage: { readRun: (id) => (id === rawRun.id ? rawRun : null) },
      list: () => [],
    },
    projects: { get: () => null, rootsFor: () => [root], list: () => [] },
    artifacts: {
      list: () => [],
      indexRun: async () => ({ artifacts: [], skipped: [] }),
      stats: () => ({}),
    },
    orchestrator: { knowledgeOf: () => ({ entries: [] }), queueStats: () => ({}) },
    board: { snapshot: () => ({ entries: [] }) },
    config: {
      settings: { workspaceRoots: [root], allowFullAccess: false },
      listHarnessesAsync: async () => [],
      secretsSummary: () => ({ detected: [], missing: [] }),
    },
  };
  const token = 'redact3-token-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const auth = { Authorization: `Bearer ${token}` };
  const response = await fetch(`${base}/api/runs/${rawRun.id}`, { headers: auth });
  assert.equal(response.status, 200);
  const body = await response.json();
  assertNoSecrets(JSON.stringify(body), secrets, 'GET /api/runs/:id');
  assert.match(body.outputs.step_1, /已隐藏/);
  assertNoSecrets(body.synthesisOutput, secrets, 'API synthesisOutput');
  const provenance = await fetch(`${base}/api/runs/${rawRun.id}/provenance.json`, { headers: auth });
  assert.equal(provenance.status, 200);
  assertNoSecrets(await provenance.text(), secrets, 'GET /provenance.json');
});
