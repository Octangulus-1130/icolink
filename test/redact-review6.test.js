/**
 * 补充复审回归（迟返回 security 报告）：
 * - H2 Authorization/Bearer/Basic base64 值、冒号/等号 token、scheme 后引号 token；
 * - H3 流式 PEM 非裸 base64 body（引号/空格/注释/短行/pretty JSON 数组/转义换行 JSON）；
 * - M4 非流式未闭合 PEM 的 \u000a 转义与引号首行；
 * - M5 冒号赋值逗号/分号/无害后文边界；
 * - L4 超长凭据名、L5 URL 混合乱序大小写、L6 路径闭合标点/智能引号、L7 空格 CLI flag。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  StreamRedactor,
  redact,
  isSensitiveUrlQueryName,
  redactUrlQuerySecrets as serverRedactUrl,
} from '../src/util.js';
import { redactValue } from '../src/redact-value.js';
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

test('H2 Authorization/Bearer/Basic 含 = : padding 与引号 token 整值隐藏', () => {
  const cases = [
    ['Authorization=Bearer dGVzdHNlY3JldA==', ['dGVzdHNlY3JldA']],
    ['Authorization=Basic dXNlcjpwYXNzd29yZA==', ['dXNlcjpwYXNzd29yZA']],
    ['Authorization: Bearer dGVzdHNlY3JldA==', ['dGVzdHNlY3JldA']],
    ['X-Auth: Basic dXNlcjpwYXNzd29yZA==', ['dXNlcjpwYXNzd29yZA']],
    ['Authorization=Bearer abc:def', ['abc', 'def']],
    ['Authorization=Bearer "abcdefghij=="', ['abcdefghij']],
    ['Authorization: Bearer "abcdefghij==" tail', ['abcdefghij'], 'tail'],
    ['Authorization=Bearer abc== after', ['abc'], 'after'],
    ['Authorization=Bearer abc:def next', ['abc', 'def'], 'next'],
  ];
  for (const [input, secrets, keep] of cases) {
    const out = redact(input);
    assertNoSecret(out, secrets, input);
    assert.match(out, /\[已隐藏:凭据\]/, `${input} -> ${out}`);
    if (keep) assert.equal(out.includes(keep), true, `${input} 吞后文 -> ${out}`);
  }
  const nested = redactValue({ header: 'Authorization: Bearer dGVzdHNlY3JldA==' });
  assertNoSecret(JSON.stringify(nested), ['dGVzdHNlY3JldA'], 'redactValue');
});

test('H3 流式 PEM 非裸 base64 body：引号/空格/注释/短行/pretty JSON/转义行都不泄漏', () => {
  const cases = [
    [
      'array',
      '[\n  "-----BEGIN RSA PRIVATE KEY-----",\n  "MIIEowIBAAKCAQEA_LEAK_ARRAY_1",\n  "-----END RSA PRIVATE KEY-----"\n]\nafter array\n',
      'LEAK_ARRAY_1',
      'after array',
    ],
    [
      'quoted',
      '"-----BEGIN RSA PRIVATE KEY-----"\n"LEAK_QUOTED_BODY_2"\n"-----END RSA PRIVATE KEY-----"\nafter quoted\n',
      'LEAK_QUOTED_BODY_2',
      'after quoted',
    ],
    [
      'spaced',
      '-----BEGIN RSA PRIVATE KEY-----\nLEAK_BODY PART_3\n-----END RSA PRIVATE KEY-----\nafter spaced\n',
      'PART_3',
      'after spaced',
    ],
    [
      'short',
      '-----BEGIN RSA PRIVATE KEY-----\nABCD\n-----END RSA PRIVATE KEY-----\nafter short\n',
      'ABCD',
      'after short',
    ],
    [
      'comment',
      '-----BEGIN RSA PRIVATE KEY-----\nLEAK_COMMENT_5 # note\n-----END RSA PRIVATE KEY-----\nafter comment\n',
      'LEAK_COMMENT_5',
      'after comment',
    ],
    [
      'jsonquoted',
      '{"k":"-----BEGIN RSA PRIVATE KEY-----\\n\\"LEAK_JSON_QUOTED_9\\"\\n-----END RSA PRIVATE KEY-----"}\nafter jsonq\n',
      'LEAK_JSON_QUOTED_9',
      'after jsonq',
    ],
  ];
  for (const [name, text, secret, after] of cases) {
    for (const size of [1, 3, 17, 128]) {
      const out = feed(text, size);
      assertNoSecret(out, [secret], `${name} chunk=${size}`);
      assert.equal(out.includes(after), true, `${name} chunk=${size} 后文被吞: ${out}`);
      assert.match(out, /\[已隐藏:私钥\]/);
    }
    const direct = redact(text);
    assertNoSecret(direct, [secret], `direct ${name}`);
    assert.equal(direct.includes(after), true, direct);
  }
});

test('M4 非流式/流式未闭合 PEM 支持 \\u000a/\\u000A/\\u000d\\u000a 与引号首行', () => {
  const cases = [
    ['{"k":"-----BEGIN RSA PRIVATE KEY-----\\u000aLEAK_U_BODY"}', 'LEAK_U_BODY'],
    ['{"k":"-----BEGIN RSA PRIVATE KEY-----\\u000ALEAK_UPPER_BODY"}', 'LEAK_UPPER_BODY'],
    ['{"k":"-----BEGIN RSA PRIVATE KEY-----\\u000d\\u000aLEAK_CRLF_BODY"}', 'LEAK_CRLF_BODY'],
    ['{"k":"-----BEGIN RSA PRIVATE KEY----- \\"SECRETBODY_7\\"\\n}', 'SECRETBODY_7'],
  ];
  for (const [text, secret] of cases) {
    const direct = redact(text);
    assertNoSecret(direct, [secret], `direct ${secret}`);
    assert.match(direct, /\[已隐藏:私钥\]/);
    for (const size of [1, 3, 17, 128]) {
      const stream = feed(text, size);
      assertNoSecret(stream, [secret], `stream ${secret} chunk=${size}`);
      assert.match(stream, /\[已隐藏:私钥\]/);
    }
  }
});

test('M5 冒号赋值逗号/分号/无害后文边界', () => {
  const cases = [
    ['token: SECRET_B2, this should stay', ['SECRET_B2'], ', this should stay'],
    ['Authorization: Bearer SECRET_VAL; after', ['SECRET_VAL'], '; after'],
    ['The key: value pair should stay', ['value'], 'pair should stay'],
    ['token: value next', ['value'], 'next'],
  ];
  for (const [input, secrets, keep] of cases) {
    const out = redact(input);
    assertNoSecret(out, secrets, input);
    assert.match(out, /\[已隐藏:凭据\]/, `${input} -> ${out}`);
    assert.equal(out.includes(keep), true, `${input} 吞后文 -> ${out}`);
  }
});

test('L4/L7 超长凭据名与空格 CLI flag 支持', () => {
  const longCases = [
    [`${'A'.repeat(76)}_TOKEN=SECRET_LONG_82`, 'SECRET_LONG_82'],
    [`${'A'.repeat(100)}_PASSWORD=SECRET_LONG_102`, 'SECRET_LONG_102'],
    [`${'A'.repeat(200)}_API_KEY2=SECRET_LONG_BIG`, 'SECRET_LONG_BIG'],
  ];
  for (const [input, secret] of longCases) {
    const out = redact(input);
    assertNoSecret(out, [secret], '超长凭据名');
    assert.match(out, /\[已隐藏:凭据\]/);
  }
  const flagCases = [
    ['--token SECRET_C8', ['SECRET_C8']],
    ['--password SECRET_C7', ['SECRET_C7']],
    ['--api-key SECRET_KEY_9', ['SECRET_KEY_9']],
    ['--token "abc def" tail', ['abc', 'def'], 'tail'],
    ['--token SECRET_C8 --next=1', ['SECRET_C8'], '--next=1'],
    ['before --token SECRET_C8 after', ['SECRET_C8'], 'after'],
  ];
  for (const [input, secrets, keep] of flagCases) {
    const out = redact(input);
    assertNoSecret(out, secrets, input);
    assert.match(out, /\[已隐藏:凭据\]/, `${input} -> ${out}`);
    if (keep) assert.equal(out.includes(keep), true, `${input} -> ${out}`);
  }
  assert.equal(redact('--notasecret value'), '--notasecret value');
});

test('L5 URL query 混合乱序大小写规范化，双端一致且不误伤普通词', () => {
  const bases = ['token', 'password', 'apiKey', 'clientSecret', 'sessionId', 'accessToken'];
  const variants = new Set([
    'ToKeN',
    'tOKEN',
    'tOkEn',
    'pASSWORD',
    'SeCrEt',
    'ApIkEy',
    'ClIeNtSeCrEt',
    'SeSsIoNiD',
  ]);
  for (const base of bases) {
    variants.add(base);
    variants.add(base.toUpperCase());
    variants.add(base.toLowerCase());
    [...base].forEach((_, index) => {
      variants.add([...base].map((ch, at) => ((at + index) % 2 ? ch.toUpperCase() : ch)).join(''));
    });
  }
  for (const [index, name] of [...variants].entries()) {
    const value = `SECRET_MIX_${index}`;
    const url = `https://x.test/a?${name}=${value}&q=1`;
    assert.equal(isSensitiveUrlQueryName(name), true, name);
    const server = serverRedactUrl(url);
    const client = clientRedactUrl(url);
    assert.equal(server, client, `双端不一致：${name}`);
    assertNoSecret(server, [value], name);
    assert.equal(server.includes('q=1'), true, server);
    assert.equal(redact(url), server, name);
  }
  for (const clean of ['keyword', 'author', 'monkey', 'design', 'KeYwOrD', 'AuThOr']) {
    const url = `https://x.test/a?${clean}=ok&q=1`;
    assert.equal(isSensitiveUrlQueryName(clean), false, clean);
    assert.equal(serverRedactUrl(url), url, clean);
    assert.equal(clientRedactUrl(url), url, clean);
    assert.equal(redact(url), url, clean);
    assert.equal(safeExternalUrl(url), safeExternalLink(url), clean);
  }
});

test('L6 路径闭合 ]/智能引号/尾随 :? /JSON 转义引号保留且路径仍隐藏', () => {
  const cases = [
    ['[C:\\Users\\A\\f.txt] after', '[[已隐藏:路径]] after'],
    ['“C:\\Users\\Alice\\f.txt” after', '“[已隐藏:路径]” after'],
    ['/home/alice/f.txt:next', '[已隐藏:路径]:next'],
    ['/home/alice/f.txt?q=1 after', '[已隐藏:路径]?q=1 after'],
    ['{"k":"C:\\\\Users\\\\Alice\\\\f.txt"} after', '{"k":"[已隐藏:路径]"} after'],
    [String.raw`{\"k\":\"C:\\Users\\Alice\\f.txt\"} after`, String.raw`{\"k\":\"[已隐藏:路径]\"} after`],
    ['before file:///C:/Program Files/My App/secret.txt after', 'before file:[已隐藏:路径] after'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(sanitizeReportText(input, 300), expected, input);
  }
  assert.equal(sanitizeReportText('/home/alice/my documents after', 300), '[已隐藏:路径] after');
  assert.equal(sanitizeReportText('cwd:/home/alice/my documents after', 300), 'cwd:[已隐藏:路径] after');
});
