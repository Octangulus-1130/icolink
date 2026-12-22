/**
 * 第十一轮复审回归：
 * - 流式长行凭据赋值 chunk 1/7/10/50 不泄漏且有界；
 * - PEM leading-dash 标签、额外横线伪造 END、跨 style 相邻 END direct==stream；
 * - 空格分隔 CLI flag 值、#&| 标点、Unicode 空白/紧邻 [ scheme；
 * - URL 畸形百分号转义、server/client 同步校验。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  StreamRedactor,
  redact,
  isSensitiveUrlQueryName,
  redactUrlQuerySecrets as serverUrl,
} from '../src/util.js';
import { redactUrlQuerySecrets as clientUrl } from '../public/evidence-view.js';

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
    assert.equal(
      String(text).includes(secret),
      false,
      `${label} 泄漏 ${secret}: ${String(text).slice(0, 200)}`,
    );
  }
}

test('Latest16 流式长行凭据赋值 chunk 1/7/10/50 直接/流式一致，缓冲有界', () => {
  const secret = 'Z'.repeat(120);
  const bearer = 'Y'.repeat(120);
  const cases = [
    `password: ${secret}\nafter text\n`,
    `Authorization: Bearer ${bearer}\nafter auth\n`,
    `password: ${secret}`,
    `Authorization: Bearer ${bearer}`,
    `${'x'.repeat(300)} password: ${secret} tail=ok\n`,
    `token=[${'K'.repeat(150)}]\nafter bracket\n`,
  ];
  for (const text of cases) {
    const direct = redact(text);
    assertNoSecret(direct, [secret, bearer, 'K'.repeat(150)], 'long line direct');
    assert.match(direct, /\[已隐藏:凭据\]/);
    for (const size of [1, 7, 10, 50]) {
      const { out, maxBuffer } = feed(text, size);
      assertNoSecret(out, [secret, bearer, 'K'.repeat(150)], `long line chunk=${size}`);
      assert.equal(out, direct, `long line chunk=${size} 直接/流式不一致`);
      assert.ok(maxBuffer <= 1024, `long line chunk=${size} buffer=${maxBuffer} 越界`);
    }
  }

  const huge = `password: ${'Q'.repeat(20000)}\nafter huge\n`;
  const directHuge = redact(huge);
  assertNoSecret(directHuge, ['Q'.repeat(100)], 'huge direct');
  assert.equal(directHuge, 'password: [已隐藏:凭据]\nafter huge\n');
  for (const size of [50, 500, 4096]) {
    const started = performance.now();
    const { out, maxBuffer } = feed(huge, size);
    assertNoSecret(out, ['Q'.repeat(100)], `huge stream chunk=${size}`);
    assert.equal(out, directHuge, `huge stream chunk=${size} 直接/流式不一致`);
    assert.ok(maxBuffer <= 10000, `huge stream chunk=${size} buffer=${maxBuffer} 越界`);
    assert.ok(performance.now() - started < 2000, `huge stream chunk=${size} 性能退化`);
  }
});

test('Latest17 PEM 流式 leading-dash 标签 END 与 direct 一致 fail-closed', () => {
  const cases = [
    '-----BEGIN -FOO PRIVATE KEY-----\nBODY1\n-----END -FOO PRIVATE KEY-----\nSECRET_AFTER_END\n',
    '---- BEGIN -FOO PRIVATE KEY ----\nBODY1\n---- END -FOO PRIVATE KEY ----\nSECRET_AFTER_END\n',
    '-----BEGIN RSA PRIVATE KEY-----\nBODY1\n-----END -RSA PRIVATE KEY-----\nSECRET_AFTER_END\n',
    '---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----\nBODY1\n---- END -SSH2 ENCRYPTED PRIVATE KEY ----\nSECRET_AFTER_END\n',
  ];
  for (const [index, text] of cases.entries()) {
    const direct = redact(text);
    assertNoSecret(direct, ['BODY1', 'SECRET_AFTER_END'], `leading-dash direct #${index}`);
    assert.equal((direct.match(/\[已隐藏:私钥\]/g) || []).length, 1);
    for (const size of [1, 3, 7, 10, 50]) {
      const stream = feed(text, size).out;
      assertNoSecret(stream, ['BODY1', 'SECRET_AFTER_END'], `leading-dash #${index} chunk=${size}`);
      assert.equal(stream, direct, `leading-dash #${index} chunk=${size} 直接/流式不一致`);
    }
  }
});

test('Latest18 PEM 额外横线伪造 END 不释放 afterLEAK，style5/style4 跨 chunk 一致', () => {
  const cases = [
    [
      'style5-6-dashes',
      '-----BEGIN RSA PRIVATE KEY-----\nBODY\n-----END FOO------END RSA PRIVATE KEY-----\nafterLEAK\n',
    ],
    [
      'style5-10-dashes',
      '-----BEGIN RSA PRIVATE KEY-----\nBODY\n-----END FOO----------END RSA PRIVATE KEY-----\nafterLEAK\n',
    ],
    [
      'style4-5-dashes',
      '---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----\nBODY\n---- END FOO ----- END SSH2 ENCRYPTED PRIVATE KEY ----\nAFTERLEAK\n',
    ],
    [
      'style4-8-dashes',
      '---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----\nBODY\n---- END FOO -------- END SSH2 ENCRYPTED PRIVATE KEY ----\nAFTERLEAK\n',
    ],
    [
      'style5-extra-close-dash',
      '-----BEGIN RSA PRIVATE KEY-----\nBODY\n-----END RSA PRIVATE KEY------\nafterLEAK\n',
    ],
    [
      'style4-extra-close-dash',
      '---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----\nBODY\n---- END SSH2 ENCRYPTED PRIVATE KEY -----\nAFTERLEAK\n',
    ],
  ];
  for (const [name, text] of cases) {
    const direct = redact(text);
    assertNoSecret(direct, ['BODY', 'afterLEAK', 'AFTERLEAK'], `extra-dash direct ${name}`);
    assert.equal((direct.match(/\[已隐藏:私钥\]/g) || []).length, 1);
    for (const size of [1, 2, 3, 7, 10, 50]) {
      const stream = feed(text, size).out;
      assertNoSecret(stream, ['BODY', 'afterLEAK', 'AFTERLEAK'], `extra-dash ${name} chunk=${size}`);
      assert.equal(stream, direct, `extra-dash ${name} chunk=${size} 直接/流式不一致`);
    }
  }
});

test('Latest19 跨 style 相邻 END 流式不吞 after，direct==stream', () => {
  const cases = [
    [
      'style4-to-style5',
      '-----BEGIN RSA PRIVATE KEY-----\nBODY\n---- END FOO -----END RSA PRIVATE KEY-----\nafter\n',
    ],
    [
      'style5-to-style4',
      '-----BEGIN RSA PRIVATE KEY-----\nBODY\n-----END FOO---- END RSA PRIVATE KEY ----\nafter\n',
    ],
    [
      'ssh2-style5-to-style4',
      '-----BEGIN SSH2 ENCRYPTED PRIVATE KEY -----\nBODY\n-----END FOO---- END SSH2 ENCRYPTED PRIVATE KEY ----\nafter\n',
    ],
    [
      'legacy-style4-to-style5',
      '---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----\nBODY\n---- END FOO -----END SSH2 ENCRYPTED PRIVATE KEY-----\nafter\n',
    ],
  ];
  for (const [name, text] of cases) {
    const direct = redact(text);
    assertNoSecret(direct, ['BODY'], `cross-style direct ${name}`);
    assert.equal(direct.includes('after'), true, `cross-style direct ${name} 后文丢失: ${direct}`);
    assert.equal((direct.match(/\[已隐藏:私钥\]/g) || []).length, 1);
    for (const size of [1, 2, 3, 7, 10, 50]) {
      const stream = feed(text, size).out;
      assertNoSecret(stream, ['BODY'], `cross-style ${name} chunk=${size}`);
      assert.equal(stream.includes('after'), true, `cross-style ${name} chunk=${size} 后文丢失`);
      assert.equal(stream, direct, `cross-style ${name} chunk=${size} 直接/流式不一致`);
    }
  }
});

test('Latest20 空格分隔 CLI flag 方括号/紧邻 ;,/,#,&,| 整值隐藏并保留边界', () => {
  const cases = [
    ['--token abc;def', '--token [已隐藏:凭据]', ['abc', ';def']],
    ['--password abc,def', '--password [已隐藏:凭据]', ['abc', ',def']],
    ['--api-key abc;def', '--api-key [已隐藏:凭据]', ['abc', ';def']],
    ['--token [abc;def]', '--token [已隐藏:凭据]', ['abc', ';def]']],
    ['--token abc#def', '--token [已隐藏:凭据]', ['abc', '#def']],
    ['--token abc&def', '--token [已隐藏:凭据]', ['abc', '&def']],
    ['--token abc|def', '--token [已隐藏:凭据]', ['abc', '|def']],
    ['--token [已隐藏:凭据]LEAK', '--token [已隐藏:凭据]', ['LEAK']],
    ['--token [已隐藏:凭据]', '--token [已隐藏:凭据]', []],
    ['--token abc; def', '--token [已隐藏:凭据]; def', ['abc']],
    ['--token abc, def', '--token [已隐藏:凭据], def', ['abc']],
    ['--token abc# def', '--token [已隐藏:凭据]# def', ['abc']],
  ];
  for (const [input, expected, secrets] of cases) {
    const out = redact(input);
    assertNoSecret(out, secrets, input);
    assert.equal(out, expected, `${input} -> ${out}`);
  }
});

test('Latest21 URL 参数名畸形百分号转义 fail-closed，双端一致', () => {
  const urls = [
    'https://x.test/a?%74oken%ZZ=SECRET1&q=1',
    'https://x.test/a?token%ZZ=SECRET2&q=1',
    'https://x.test/a?foo%ZZ=SECRET3&q=1',
  ];
  for (const url of urls) {
    const server = serverUrl(url);
    const client = clientUrl(url);
    assert.equal(server, client, `malformed percent 双端不一致: ${url}`);
    assert.equal(server.includes('SECRET'), false, `malformed percent 泄漏: ${url}`);
    assert.equal(server.includes('q=1'), true, `malformed percent q 丢失: ${url}`);
    assert.equal(redact(url), server, `redact 不一致: ${url}`);
  }
  for (const name of ['%74oken%ZZ', 'token%ZZ', 'foo%ZZ']) {
    assert.equal(isSensitiveUrlQueryName(name), true, name);
  }
});

test('Latest22 Authorization scheme Unicode 空白/紧邻 [ 整值隐藏并保留正常字段', () => {
  const cases = [
    ['Authorization: Bearer\u00a0[SECRET]', 'Authorization: [已隐藏:凭据]', ['SECRET']],
    ['Authorization: Bearer\u000b[SECRET]', 'Authorization: [已隐藏:凭据]', ['SECRET']],
    ['Authorization: Bearer[SECRET]', 'Authorization: [已隐藏:凭据]', ['SECRET']],
    ['Authorization: Basic\u00a0[SECRET] next=1', 'Authorization: [已隐藏:凭据] next=1', ['SECRET']],
    [
      'Authorization: Bearer[SECRET]LEAK user=alice',
      'Authorization: [已隐藏:凭据] user=alice',
      ['SECRET', 'LEAK'],
    ],
    ['Authorization:\u00a0Bearer [SECRET]', 'Authorization:\u00a0[已隐藏:凭据]', ['SECRET']],
    ['token=Bearer\u00a0[SECRET] after', 'token=[已隐藏:凭据] after', ['SECRET']],
  ];
  for (const [input, expected, secrets] of cases) {
    const out = redact(input);
    assertNoSecret(out, secrets, input);
    assert.equal(out, expected, `${input} -> ${out}`);
  }
});

test('Latest23 赋值值 #/&/| 无空格整值隐藏，有空格边界与 URL 后文保持', () => {
  const cases = [
    ['token=abc#def', 'token=[已隐藏:凭据]', ['abc', '#def']],
    ['token=abc&def', 'token=[已隐藏:凭据]', ['abc', '&def']],
    ['token=abc|def', 'token=[已隐藏:凭据]', ['abc', '|def']],
    ['token=abc#def next=1', 'token=[已隐藏:凭据] next=1', ['abc', '#def']],
    ['token=abc# def', 'token=[已隐藏:凭据]# def', ['abc']],
    ['token=abc& def', 'token=[已隐藏:凭据]& def', ['abc']],
    ['token=abc| def', 'token=[已隐藏:凭据]| def', ['abc']],
    [
      'https://x.test/a?password=abc;def#frag',
      'https://x.test/a?password=[已隐藏:凭据]#frag',
      ['abc', ';def'],
    ],
    ['token: SECRET_B2, this should stay', 'token: [已隐藏:凭据], this should stay', ['SECRET_B2']],
  ];
  for (const [input, expected, secrets] of cases) {
    const out = redact(input);
    assertNoSecret(out, secrets, input);
    assert.equal(out, expected, `${input} -> ${out}`);
  }
});

test('Latest24 URL server/client 核心函数源码同步校验与双端一致性', () => {
  const server = fs.readFileSync(new URL('../src/redact-text.js', import.meta.url), 'utf8');
  const client = fs.readFileSync(new URL('../public/evidence-view.js', import.meta.url), 'utf8');
  const functions = [
    'splitNameParts',
    'nameParts',
    'decodeUrlComponent',
    'isSensitiveUrlQueryName',
    'urlValueEnd',
    'encodedEqualsLength',
    'findUrlQuerySeparator',
    'urlQuerySensitiveSpans',
    'redactUrlQuerySecrets',
    'partSensitive',
    'countBackslashesBefore',
    'isClosingQuoteRun',
    'quoteDelimiterAt',
    'findClosingQuoteIndex',
  ];
  function extractFunction(source, name) {
    const re = new RegExp(`(?:export\\s+)?function\\s+${name}\\s*\\(`);
    const match = re.exec(source);
    assert.ok(match, `缺少函数 ${name}`);
    let cursor = source.indexOf('{', match.index);
    const start = cursor;
    let depth = 0;
    while (cursor < source.length) {
      const ch = source[cursor];
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) break;
      }
      cursor += 1;
    }
    return source
      .slice(start, cursor + 1)
      .replace(/\bURL_REDACTED_CREDENTIAL\b/g, "'[已隐藏:凭据]'")
      .replace(/\s+/g, ' ');
  }
  for (const name of functions) {
    assert.equal(
      extractFunction(server, name),
      extractFunction(client, name),
      `URL 核心函数 ${name} 双端实现漂移`,
    );
  }
  for (const setName of ['URL_CREDENTIAL_WORDS', 'URL_CREDENTIAL_COMPACT']) {
    const extractSet = (source) => {
      const match = new RegExp(`const ${setName} = new Set\\(\\[([\\s\\S]*?)\\]\\);`).exec(source);
      assert.ok(match, `缺少集合 ${setName}`);
      return match[1]
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
    };
    assert.deepEqual(extractSet(server), extractSet(client), `集合 ${setName} 不一致`);
  }
  const breakRe = (source) => /const URL_QUERY_NAME_BREAK_RE = ([^;]+);/.exec(source)?.[1];
  assert.equal(breakRe(server), breakRe(client), 'URL_QUERY_NAME_BREAK_RE 不一致');
  const decodeRounds = (source) => /const URL_DECODE_MAX_ROUNDS = (\\d+);/.exec(source)?.[1];
  assert.equal(decodeRounds(server), decodeRounds(client), 'URL_DECODE_MAX_ROUNDS 不一致');

  let seed = 424242;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  const names = [
    'token',
    '%74oken',
    '%25252574oken',
    '%74oken%ZZ',
    'token%ZZ',
    'passphrase',
    'to%20ken',
    'to%0Bken',
    'q',
    'keyword',
  ];
  const values = ['SECRET_X', 'abc;def', '"a b"', '[已隐藏:凭据]', '[已隐藏:凭据]LEAK', 'a&b'];
  const leads = ['?', '&', '#', ';'];
  for (let i = 0; i < 2000; i += 1) {
    let url = 'https://x.test/a?q=1';
    for (let j = 0; j < 3; j += 1) {
      url += `${leads[Math.floor(rand() * leads.length)]}${names[Math.floor(rand() * names.length)]}=${values[Math.floor(rand() * values.length)]}`;
    }
    assert.equal(serverUrl(url), clientUrl(url), `sync fuzz #${i}: ${url}`);
  }
});
