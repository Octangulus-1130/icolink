/**
 * 第四轮复审回归：
 * - 流式 JSON 转义 PEM（\n 字面量、转义引号、嵌套 JSON）跨 chunk 隐藏且不吞后文；
 * - --flag=value / Authorization=Bearer VALUE 等凭据赋值整值覆盖；
 * - URL query 任意位置敏感参数、camelCase 归一化、双端一致；
 * - cwd:/path:/file: 前缀路径与 /tmp/a 后文边界。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  StreamRedactor,
  redact,
  isSensitiveUrlQueryName,
  redactUrlQuerySecrets as serverRedactUrl,
} from '../src/util.js';
import { redactBoundedText } from '../src/redact-value.js';
import { sanitizeReportText } from '../src/provenance-shape.js';
import { safeExternalUrl } from '../src/citations.js';
import { safeExternalLink, redactUrlQuerySecrets as clientRedactUrl } from '../public/evidence-view.js';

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

test('High1 流式 JSON 转义 PEM：PGP/OpenSSH/RSA、转义引号、嵌套 JSON 跨 chunk 不漏正文且保留后文', () => {
  const payloads = [
    [
      'PGP',
      `{"text":"before -----BEGIN PGP PRIVATE KEY BLOCK-----\\nBODYLEAK_PGP_123\\n-----END PGP PRIVATE KEY BLOCK----- after"}`,
      'BODYLEAK_PGP_123',
    ],
    [
      'OPENSSH',
      `{"text":"before -----BEGIN OPENSSH PRIVATE KEY-----\\nBODYLEAK_SSH_456\\n-----END OPENSSH PRIVATE KEY----- after"}`,
      'BODYLEAK_SSH_456',
    ],
    [
      'RSA quoted',
      `{"text":"before \\"-----BEGIN RSA PRIVATE KEY-----\\"\\nBODYLEAK_RSA_789\\n\\"-----END RSA PRIVATE KEY-----\\" after"}`,
      'BODYLEAK_RSA_789',
    ],
    [
      'pretty JSON',
      `{\n  "text": "before -----BEGIN PGP PRIVATE KEY BLOCK-----\\nBODYLEAK_PRETTY_321\\n-----END PGP PRIVATE KEY BLOCK----- after"\n}\n`,
      'BODYLEAK_PRETTY_321',
    ],
  ];
  for (const [name, payload, body] of payloads) {
    for (const size of [1, 2, 3, 5, 11, 64, 1024]) {
      const out = feed(payload, size);
      assertNoSecret(out, [body], `${name} chunk=${size}`);
      assert.equal(out.includes('after'), true, `${name} chunk=${size} 后文被吞: ${out}`);
      assert.match(out, /\[已隐藏:私钥\]/, `${name} chunk=${size}`);
    }
  }

  const pem = [
    '-----BEGIN PGP PRIVATE KEY BLOCK-----',
    'BODYLEAK_NESTED_654',
    '-----END PGP PRIVATE KEY BLOCK-----',
  ].join('\n');
  const nested = JSON.stringify(JSON.stringify({ text: `before ${pem} after` }));
  for (const size of [1, 2, 5, 13, 64]) {
    const out = feed(nested, size);
    assertNoSecret(out, ['BODYLEAK_NESTED_654'], `嵌套 JSON chunk=${size}`);
    assert.equal(out.includes('after'), true, `嵌套 JSON chunk=${size}: ${out}`);
    assert.match(out, /\[已隐藏:私钥\]/);
  }

  const unclosed = `{"key":"-----BEGIN OPENSSH PRIVATE KEY-----\\nBODYUNCLOSED_JSON_999\\n","note":"keep me"} after`;
  const unclosedDirect = redact(unclosed);
  assertNoSecret(unclosedDirect, ['BODYUNCLOSED_JSON_999', 'keep me', 'after'], '未闭合 JSON 直接');
  for (const size of [1, 3, 7, 64]) {
    const out = feed(unclosed, size);
    assertNoSecret(out, ['BODYUNCLOSED_JSON_999', 'keep me', 'after'], `未闭合 JSON chunk=${size}`);
    assert.equal(out, unclosedDirect, `未闭合 JSON chunk=${size} 直接/流式不一致`);
  }
});

test('High2 --flag=value / Authorization=Bearer VALUE 等赋值整值覆盖，不误伤普通文本/URL', () => {
  const cases = [
    ['--token=VALUE_FLAG_1', ['VALUE_FLAG_1']],
    ['--token=Bearer VALUE_FLAG_2', ['Bearer', 'VALUE_FLAG_2']],
    ['--api-key=VALUE_FLAG_3', ['VALUE_FLAG_3']],
    ['Authorization=Bearer VALUE_AUTH_4', ['VALUE_AUTH_4']],
    ['Authorization=Bearer VALUE_AUTH_5; next', ['VALUE_AUTH_5']],
    ['--token="abc def"', ['abc def']],
    ['--token=abc def', ['abc', 'def']],
    ['--token=abc --next=1', ['abc']],
    ['--token=abc https://example.test/?q=1', ['abc']],
    ['TOKEN=tokenValue [M1:1]', ['tokenValue']],
    ['OPENAI_API_KEY=abc def', ['abc', 'def']],
    ['x-api-key=abc def', ['abc', 'def']],
    ['Proxy-Authorization=Bearer PROXY_VALUE_6', ['PROXY_VALUE_6']],
    ['--token=\\"escaped flag value\\"', ['escaped flag value']],
  ];
  for (const [input, secrets] of cases) {
    const out = redact(input);
    assertNoSecret(out, secrets, input);
    assert.match(out, /\[已隐藏:[^\]]+\]/, `${input} -> ${out}`);
  }
  const flag = redact('--token=abc --next=1');
  assert.equal(flag.includes('--next=1'), true, flag);
  const url = redact('--token=abc https://example.test/?q=1');
  assert.match(url, /https:\/\/example\.test\/\?q=1/, url);
  const citation = redact('TOKEN=tokenValue [M1:1]');
  assert.equal(citation.includes('[M1:1]'), true, citation);
  const semicolon = redact('Authorization=Bearer VALUE_AUTH_5; next');
  assert.equal(semicolon.includes('; next'), true, semicolon);

  const multi = redact(
    'OPENAI_API_KEY=abc-value AWS_SECRET_ACCESS_KEY="def value" DB_PASSWORD=\'ghi value\'',
  );
  assertNoSecret(multi, ['abc-value', 'def value', 'ghi value'], '多赋值同一行');
  assert.equal(multi.includes('AWS_SECRET_ACCESS_KEY='), true, multi);
  assert.equal(multi.includes('DB_PASSWORD='), true, multi);

  const plain = [
    '这份报告的结论是：转换率提升了 12.5%。文件在 /data/report.md。',
    'keyword=abc author=xyz monkey=1 design=2',
    'docs/ok.md',
    './local/file.txt',
    'https://example.test/path?q=1',
  ];
  for (const text of plain) assert.equal(redact(text), text, `误伤普通文本/URL：${text}`);
  assert.equal(redactBoundedText('--token=abc-value tail', 80).includes('abc-value'), false);
});

test('Medium3 URL query 任意位置敏感参数与 camelCase 规范化，双端一致并保留非敏感参数', () => {
  const names = [
    'accessToken',
    'refreshToken',
    'apiKey',
    'clientSecret',
    'sessionId',
    'APIToken',
    'id_token',
  ];
  for (const name of names) assert.equal(isSensitiveUrlQueryName(name), true, name);
  for (const name of ['keyword', 'author', 'monkey', 'design']) {
    assert.equal(isSensitiveUrlQueryName(name), false, name);
  }

  const cases = [
    ['https://x.test/a?debug&token=VALUE1', ['VALUE1'], 'debug&token=[已隐藏:凭据]'],
    ['https://x.test/a?debug&token=VALUE1&q=1', ['VALUE1'], 'q=1'],
    ['https://x.test/a?debug&accessToken=VALUE2&q=1', ['VALUE2'], 'q=1'],
    ['https://x.test/a?refreshToken=VALUE3&q=1', ['VALUE3'], 'q=1'],
    ['https://x.test/a?apiKey=VALUE4&q=1', ['VALUE4'], 'q=1'],
    ['https://x.test/a?clientSecret=VALUE5&q=1', ['VALUE5'], 'q=1'],
    ['https://x.test/a?sessionId=VALUE6&q=1', ['VALUE6'], 'q=1'],
    ['https://x.test/a?APIToken=VALUE7&q=1', ['VALUE7'], 'q=1'],
    ['https://x.test/a?debug&%61ccessToken=VALUE8&q=1', ['VALUE8'], 'q=1'],
    ['https://x.test/a?debug&accessToken="VALUE9 space"&q=1', ['VALUE9', 'space'], 'q=1'],
    ['https://x.test/a?token=a&token=b&q=1', ['token=a', 'token=b'], 'q=1'],
    ['https://x.test/a?debug&token=VALUE%20encoded&q=1', ['VALUE', 'encoded'], 'q=1'],
  ];
  for (const [url, secrets, keep] of cases) {
    const server = serverRedactUrl(url);
    const client = clientRedactUrl(url);
    assert.equal(server, client, `双端不一致：${url}`);
    assertNoSecret(server, secrets, url);
    assert.match(server, /\[已隐藏:凭据\]/, url);
    assert.equal(server.includes(keep), true, `${url} 非敏感部分/分隔被吞 -> ${server}`);
    assert.equal(safeExternalUrl(url), safeExternalLink(url), url);
  }
  assert.equal(
    serverRedactUrl('https://x.test/a?debug&token=VALUE1&q=1'),
    'https://x.test/a?debug&token=[已隐藏:凭据]&q=1',
  );
  assert.equal(
    serverRedactUrl('https://x.test/a?debug&accessToken="VALUE9 space"&q=1'),
    'https://x.test/a?debug&accessToken=[已隐藏:凭据]&q=1',
  );
  const clean = 'https://x.test/a?debug&keyword=abc&author=me&monkey=2&design=3&q=1';
  assert.equal(serverRedactUrl(clean), clean);
  assert.equal(clientRedactUrl(clean), clean);
  assert.equal(redact(clean), clean);
});

test('Medium4 路径 key 前缀与边界：cwd:/home 隐藏，/tmp/a 后文/标点保留，相对路径与 URL 不变', () => {
  assert.equal(sanitizeReportText('cwd:/home/alice/My Documents', 300), 'cwd:[已隐藏:路径]');
  assert.equal(
    sanitizeReportText('before cwd:/home/alice/My Documents after', 300),
    'before cwd:[已隐藏:路径] after',
  );
  assert.equal(sanitizeReportText('before path:/tmp/a=b&c=d next', 300), 'before path:[已隐藏:路径] next');
  assert.equal(sanitizeReportText('before /tmp/a after text', 300), 'before [已隐藏:路径] after text');
  assert.equal(sanitizeReportText('before /tmp/a, next', 300), 'before [已隐藏:路径], next');
  assert.equal(sanitizeReportText('before /tmp/a. Next', 300), 'before [已隐藏:路径]. Next');
  assert.equal(sanitizeReportText('before (/tmp/a) ok', 300), 'before ([已隐藏:路径]) ok');
  assert.equal(sanitizeReportText('before file:/etc/passwd after', 300), 'before file:[已隐藏:路径] after');

  const pathCases = [
    ['before C:\\Program Files (x86)\\My App\\secret file.txt after', 'secret'],
    ["before C:\\Users\\O'Brien\\My File.txt after", "O'Brien"],
    ['before \\\\server\\share\\My Folder\\a=b&c.txt after', 'server'],
    ['before "C:\\Users\\Alice\\My Folder\\a=b&c.txt" after', 'Alice'],
    ["before 'C:\\\\Alice\\\\O\\'Brien\\\\My File.txt' after".replace(/\\\\/g, '\\'), 'Brien'],
    ['before file://host/share/My Folder/a=b&c.txt after', 'host/share'],
    ['before /tmp/My File=a&b.txt after', 'My File'],
    ["before /tmp/O'Brien/file.txt after", 'Brien'],
  ];
  for (const [input, piece] of pathCases) {
    const out = sanitizeReportText(input, 300);
    assert.match(out, /\[已隐藏:路径\]/, input);
    assert.equal(out.includes(piece), false, `${input} -> ${out}`);
    assert.equal(out.endsWith(' after'), true, `${input} 后文被吞 -> ${out}`);
  }
  for (const relative of [
    'docs/ok.md',
    './local/file.txt',
    'output/relative name.md',
    'relative/path=a&b.txt',
  ]) {
    assert.equal(sanitizeReportText(relative, 300), relative, `相对路径被误伤：${relative}`);
  }
  assert.equal(
    sanitizeReportText('visit https://example.test/a?q=1&x=2 now', 300),
    'visit https://example.test/a?q=1&x=2 now',
  );
});
