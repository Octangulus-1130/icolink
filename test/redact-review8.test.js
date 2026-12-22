/**
 * 第八轮复审回归：
 * - 伪/畸形 BEGIN/END 不提前退出，只有同名合法 END 恢复后文；
 * - 超 4KB 流式 flush 隐藏态遇安全词/标点仍 fail-closed；
 * - 缺横线/tab/4 横线/多空格/6 横线/BOM/无前导横线等变形 BEGIN 识别；
 * - direct 超长异常 BEGIN fail-closed 且流式一致、缓冲有界；
 * - 未闭合 PEM 裸 ----- 与安全词不释放正文；
 * - spaced PEM 前缀线性有界、480KB 大输入无二次退化；
 * - CLI/赋值占位符前缀与方括号起始值整块替换；
 * - URL 分号后缀、四次编码参数名双端一致。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { StreamRedactor, redact } from '../src/util.js';
import { isSensitiveUrlQueryName, redactUrlQuerySecrets as serverUrl } from '../src/redact-text.js';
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
    assert.equal(String(text).includes(secret), false, `${label} 泄漏 ${secret}: ${text}`);
  }
}

test('Latest1 伪/畸形 BEGIN/END 不提前退出，只有同名合法 END 恢复后文', () => {
  const fakeCases = [
    [
      'fake-end-certificate',
      '-----BEGIN RSA PRIVATE KEY-----\nSECRET1 -----END CERTIFICATE-----\nLEAK2\nafter\n',
      ['SECRET1', 'LEAK2', 'after'],
    ],
    [
      'fake-begin-public',
      '-----BEGIN RSA PRIVATE KEY-----\nSECRET1 -----BEGIN PUBLIC KEY-----\nLEAK2\nafter\n',
      ['SECRET1', 'LEAK2', 'after'],
    ],
    [
      'fake-begin-line',
      '-----BEGIN RSA PRIVATE KEY-----\nSECRET1\n-----BEGIN PUBLIC KEY-----\nLEAK2',
      ['SECRET1', 'LEAK2'],
    ],
  ];
  for (const [name, text, secrets] of fakeCases) {
    const direct = redact(text);
    assertNoSecret(direct, secrets, `direct ${name}`);
    assert.equal((direct.match(/\[已隐藏:私钥\]/g) || []).length, 1, name);
    for (const size of [1, 3, 7]) {
      const stream = feed(text, size).out;
      assertNoSecret(stream, secrets, `stream ${name} chunk=${size}`);
      assert.equal(stream, direct, `${name} chunk=${size} 直接/流式不一致`);
    }
  }

  const malformedEnds = [
    ['bare-dashes', '-----BEGIN RSA PRIVATE KEY-----\nBODY1SECRET\n-----\nBODY2SECRET\nafter'],
    [
      'four-dash-close',
      '-----BEGIN RSA PRIVATE KEY-----\nBODY1SECRET\n-----END RSA PRIVATE KEY----\nBODY2SECRET\nafter',
    ],
    ['end-no-label', '-----BEGIN RSA PRIVATE KEY-----\nBODY1SECRET\n-----END-----\nBODY2SECRET\nafter'],
    ['end-foo', '-----BEGIN RSA PRIVATE KEY-----\nBODY1SECRET\n-----END FOO-----\nBODY2SECRET\nafter'],
    [
      'end-prefix-truncated',
      '-----BEGIN RSA PRIVATE KEY-----\nBODY1SECRET\n-----END RSA PRIVATE KEY\nBODY2SECRET\nafter',
    ],
    [
      'end-tab',
      '-----BEGIN RSA PRIVATE KEY-----\nBODY1SECRET\n-----END\tRSA PRIVATE KEY-----\nBODY2SECRET\nafter',
    ],
    [
      'end-extra-space',
      '-----BEGIN RSA PRIVATE KEY-----\nBODY1SECRET\n-----END  RSA PRIVATE KEY-----\nBODY2SECRET\nafter',
    ],
    [
      'end-six-dashes',
      '-----BEGIN RSA PRIVATE KEY-----\nBODY1SECRET\n------END RSA PRIVATE KEY-----\nBODY2SECRET\nafter',
    ],
    [
      'lower-dashes-truncated',
      '-----BEGIN RSA PRIVATE KEY-----\nBODY1SECRET\n-----end PRIVATE KEY\nBODY2SECRET\nafter',
    ],
    ['comment-dash', '-----BEGIN RSA PRIVATE KEY-----\nBODY1SECRET\n-- -----\nBODY2SECRET\nafter'],
  ];
  for (const [name, text] of malformedEnds) {
    const direct = redact(text);
    assertNoSecret(direct, ['BODY1SECRET', 'BODY2SECRET', 'after'], `direct ${name}`);
    assert.equal((direct.match(/\[已隐藏:私钥\]/g) || []).length, 1, name);
    for (const size of [1, 3, 7]) {
      const stream = feed(text, size).out;
      assertNoSecret(stream, ['BODY1SECRET', 'BODY2SECRET', 'after'], `${name} chunk=${size}`);
      assert.equal(stream, direct, `${name} chunk=${size} 直接/流式不一致`);
    }
  }

  const fakeThenReal = [
    '-----BEGIN RSA PRIVATE KEY-----',
    'SECRET1',
    '-----END CERTIFICATE-----',
    'LEAK2',
    '-----BEGIN PUBLIC KEY-----',
    'LEAK3',
    '-----END RSA PRIVATE KEY-----',
    'after real end',
    '',
  ].join('\n');
  const directReal = redact(fakeThenReal);
  assertNoSecret(directReal, ['SECRET1', 'LEAK2', 'LEAK3', 'END CERTIFICATE'], 'fake then real');
  assert.equal(directReal.includes('after real end'), true, directReal);
  for (const size of [1, 3, 7]) {
    const stream = feed(fakeThenReal, size).out;
    assertNoSecret(stream, ['SECRET1', 'LEAK2', 'LEAK3'], `fake then real chunk=${size}`);
    assert.equal(stream.includes('after real end'), true);
    assert.equal(stream, directReal, `fake then real chunk=${size} 直接/流式不一致`);
  }
});

test('Latest2 超 4KB flush 隐藏态遇安全词/标点也 fail-closed，正常非 PEM flush 保留', () => {
  const body = 'A'.repeat(5000);
  const tails = [
    ' note SECRET_NOTE_LEAK',
    ',SECRET_COMMA_LEAK',
    ']SECRET_BRACKET_LEAK',
    '\nafter SECRET_NEWLINE_LEAK',
    ';SECRET_SEMI_LEAK',
  ];
  for (const tail of tails) {
    const text = `-----BEGIN RSA PRIVATE KEY-----\n${body}${tail}`;
    const direct = redact(text);
    assert.equal(direct, '[已隐藏:私钥]\n', `direct tail=${JSON.stringify(tail)}`);
    assertNoSecret(direct, ['SECRET'], `direct tail=${JSON.stringify(tail)}`);
    for (const size of [1, 7, 500]) {
      const { out, maxBuffer } = feed(text, size);
      assert.equal(out, direct, `tail=${JSON.stringify(tail)} chunk=${size}`);
      assertNoSecret(out, ['SECRET'], `stream tail=${JSON.stringify(tail)} chunk=${size}`);
      assert.ok(maxBuffer <= 256, `tail chunk=${size} buffer=${maxBuffer} 越界`);
    }
  }
  const redactor = new StreamRedactor();
  const plain = '普通文本 after note,;]} 正常 flush 不受影响';
  assert.equal(redactor.push(plain) + redactor.flush(), plain);
});

test('Latest3 变形/异常 BEGIN 分隔符直接与流式识别并隐藏正文', () => {
  const variants = [
    [
      'missing-trailing',
      'prefix -----BEGIN RSA PRIVATE KEY\nSECRET_BODY\n-----END RSA PRIVATE KEY-----\nafter\n',
    ],
    [
      'tab-after-begin',
      'prefix -----BEGIN\tRSA PRIVATE KEY-----\nSECRET_BODY\n-----END RSA PRIVATE KEY-----\nafter\n',
    ],
    ['double-space', '-----BEGIN  RSA PRIVATE KEY-----\nSECRET_BODY\n-----END RSA PRIVATE KEY-----\nafter\n'],
    ['four-dash-close', '-----BEGIN PRIVATE KEY----\nSECRET_BODY\n-----END PRIVATE KEY-----\nafter\n'],
    ['six-dash-open', '------BEGIN PRIVATE KEY-----\nSECRET_BODY\n-----END PRIVATE KEY-----\nafter\n'],
    ['lower-spaced', '---- begin private key ----\nSECRET_BODY\n---- end private key ----\nafter lower\n'],
    ['extra-space-before', '-----  BEGIN PRIVATE KEY-----\nSECRET_BODY\n-----END PRIVATE KEY-----\nafter\n'],
    ['bom-prefix', '\uFEFF-----BEGIN PRIVATE KEY-----\nSECRET_BODY\n-----END PRIVATE KEY-----\nafter\n'],
    ['no-leading-dashes', 'BEGIN RSA PRIVATE KEY-----\nSECRET_BODY\n-----END RSA PRIVATE KEY-----\nafter\n'],
    [
      'pgp-missing-dashes',
      '-----BEGIN PGP PRIVATE KEY BLOCK\nSECRET_BODY\n-----END PGP PRIVATE KEY BLOCK-----\nafter pgp\n',
    ],
  ];
  for (const [name, text] of variants) {
    const direct = redact(text);
    assertNoSecret(direct, ['SECRET_BODY'], `direct ${name}`);
    assert.equal(direct.includes('after'), true, `direct ${name} 后文丢失: ${direct}`);
    assert.equal((direct.match(/\[已隐藏:私钥\]/g) || []).length, 1, name);
    for (const size of [1, 3, 17, 50]) {
      const stream = feed(text, size).out;
      assertNoSecret(stream, ['SECRET_BODY'], `stream ${name} chunk=${size}`);
      assert.equal(stream.includes('after'), true, `stream ${name} 后文丢失`);
      assert.equal(stream, direct, `${name} chunk=${size} 直接/流式不一致`);
    }
  }
});

test('Latest4 direct 超长异常 BEGIN fail-closed 不泄，直接/流式一致且缓冲有界', () => {
  const cases = [
    [
      'malformed-long',
      `-----BEGIN ${'A'.repeat(5000)}-----\nLEAK_MALFORMED\n-----END ${'A'.repeat(5000)}-----\nafter\n`,
      true,
    ],
    [
      'long-no-private-label',
      `-----BEGIN ${'B'.repeat(6000)}-----\nLEAK_LONG_MALFORMED\n-----END ${'B'.repeat(6000)}-----\nafter long\n`,
      true,
    ],
    ['long-unclosed', `-----BEGIN ${'C'.repeat(6000)}\nLEAK_UNCLOSED_LONG\nafter unclosed\n`, false],
  ];
  for (const [name, text, closed] of cases) {
    const direct = redact(text);
    assertNoSecret(direct, ['LEAK', 'PRIVATE KEY'], `direct ${name}`);
    if (closed) assert.equal(direct.includes('after'), true, `direct ${name} 后文丢失`);
    else assert.equal(direct.includes('after'), false, `direct ${name} 未 fail-closed`);
    assert.equal((direct.match(/\[已隐藏:私钥\]/g) || []).length, 1, name);
    for (const size of [3, 50, 500]) {
      const { out, maxBuffer } = feed(text, size);
      assertNoSecret(out, ['LEAK'], `stream ${name} chunk=${size}`);
      assert.equal(out, direct, `${name} chunk=${size} 直接/流式不一致`);
      assert.ok(maxBuffer <= 6000, `${name} chunk=${size} buffer=${maxBuffer} 越界`);
    }
  }
});

test('Latest5 未闭合 PEM 裸 ----- 与安全词不释放正文，直接/流式一致', () => {
  const safeLeak = [
    '-----BEGIN RSA PRIVATE KEY-----',
    'after MIIEvQIBADANBgkqhkiG9w0BAQEFAASC',
    '-----BEGIN RSA PRIVATE KEY-----',
    'next SECRET_TOKEN_UNCATCHABLE',
    '-----BEGIN RSA PRIVATE KEY-----',
    'note: rawkeymaterialvalue',
    '-----BEGIN RSA PRIVATE KEY-----',
    'end rawkeymaterialvalue2',
  ].join('\n');
  const directSafe = redact(safeLeak);
  assertNoSecret(
    directSafe,
    [
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC',
      'SECRET_TOKEN_UNCATCHABLE',
      'rawkeymaterialvalue',
      'rawkeymaterialvalue2',
    ],
    'safe word leak direct',
  );
  for (const size of [1, 3, 17, 64]) {
    const stream = feed(safeLeak, size).out;
    assertNoSecret(
      stream,
      [
        'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC',
        'SECRET_TOKEN_UNCATCHABLE',
        'rawkeymaterialvalue',
        'rawkeymaterialvalue2',
      ],
      `safe word leak chunk=${size}`,
    );
    assert.equal(stream, directSafe, `safe word leak chunk=${size} 直接/流式不一致`);
  }

  const structural = [
    ['bare-dashes', '-----BEGIN RSA PRIVATE KEY----- BODY-----XYZ-----LEAK'],
    ['json-tail', '{"k":"-----BEGIN RSA PRIVATE KEY-----\\nSECRET_JSON_PEM\\n","note":"keep"}'],
    ['array-tail', '["-----BEGIN RSA PRIVATE KEY-----",\n"SECRET_ARRAY_PEM",\n"KEEP_ARRAY"]'],
  ];
  for (const [name, text] of structural) {
    const direct = redact(text);
    assertNoSecret(
      direct,
      ['BODY', 'XYZ', 'LEAK', 'SECRET_JSON_PEM', 'keep', 'SECRET_ARRAY_PEM', 'KEEP_ARRAY'],
      name,
    );
    assert.equal((direct.match(/\[已隐藏:私钥\]/g) || []).length, 1, name);
    for (const size of [1, 3, 17]) {
      const stream = feed(text, size).out;
      assert.equal(stream, direct, `${name} chunk=${size} 直接/流式不一致`);
    }
  }
});

test('Latest6 spaced PEM 前缀扫描线性有界，480KB 大输入不呈二次退化', () => {
  const makeSpaced = (count) => '---- begin a'.repeat(count);
  const timings = [];
  for (const count of [8000, 40000]) {
    const text = makeSpaced(count);
    assert.ok(text.length >= 90000);
    const started = performance.now();
    const out = redact(text);
    const elapsed = performance.now() - started;
    timings.push({ count, elapsed, length: text.length });
    assert.equal(out, text, `spaced prefix 不能误改，count=${count}`);
  }
  const [small, large] = timings;
  assert.ok(large.length >= 480000, '应覆盖 480KB 输入');
  assert.ok(large.elapsed < 1000, `480KB spaced 前缀耗时过长: ${Math.round(large.elapsed)}ms`);
  assert.ok(
    large.elapsed < Math.max(300, small.elapsed * 12),
    `spaced 前缀疑似二次退化: ${small.elapsed.toFixed(1)}ms -> ${large.elapsed.toFixed(1)}ms`,
  );
  const endText = '---- end a'.repeat(40000);
  const started = performance.now();
  assert.equal(redact(endText), endText);
  assert.ok(performance.now() - started < 1000, 'spaced END 前缀扫描退化');
});

test('Latest7 CLI/赋值占位符前缀与方括号起始值整值替换，合法占位符幂等', () => {
  const cases = [
    ['--token "[已隐藏:凭据]LEAK"', '--token "[已隐藏:凭据]"'],
    ['token="[已隐藏:凭据]LEAK"', 'token="[已隐藏:凭据]"'],
    ['"token": "[已隐藏:凭据]LEAK"', '"token": "[已隐藏:凭据]"'],
    ['--token=[已隐藏:凭据]LEAK', '--token=[已隐藏:凭据]'],
    ['--token [已隐藏:凭据]LEAK', '--token [已隐藏:凭据]'],
    ['--token [已隐藏:凭据', '--token [已隐藏:凭据]'],
    ['token=[已隐藏:凭据', 'token=[已隐藏:凭据]'],
    ['token=[SECRET_BRACKET]', 'token=[已隐藏:凭据]'],
    ['--token [SECRET_BRACKET2]', '--token [已隐藏:凭据]'],
    ['token=[已隐藏:凭据]', 'token=[已隐藏:凭据]'],
    ['--token "[已隐藏:凭据]"', '--token "[已隐藏:凭据]"'],
  ];
  for (const [input, expected] of cases) {
    const out = redact(input);
    assert.equal(out, expected, `${input} -> ${out}`);
    assert.equal(out.includes('LEAK'), false, input);
    assert.equal(out.includes('SECRET_BRACKET'), false, input);
  }
});

test('Latest8 URL 分号后缀/四次编码参数名双端一致，END 处理直接流式一致', () => {
  const cases = [
    ['https://x.test/a?token=abc;def&q=1', 'https://x.test/a?token=[已隐藏:凭据]&q=1', 'q=1'],
    ['https://x.test/a?password=abc;def#frag', 'https://x.test/a?password=[已隐藏:凭据]#frag', '#frag'],
    ['https://x.test/a?token=abc%3Bdef&q=1', 'https://x.test/a?token=[已隐藏:凭据]&q=1', 'q=1'],
    [
      'https://x.test/a?%25252574oken=SECRET4X&q=1',
      'https://x.test/a?%25252574oken=[已隐藏:凭据]&q=1',
      'q=1',
    ],
    [
      'https://x.test/a?ke%79=SECRET_KEY&api%2Dkey=SECRET_KEY2&q=1',
      'https://x.test/a?ke%79=[已隐藏:凭据]&api%2Dkey=[已隐藏:凭据]&q=1',
      'q=1',
    ],
  ];
  for (const [url, expected, keep] of cases) {
    const server = serverUrl(url);
    const client = clientUrl(url);
    assert.equal(server, client, `双端不一致: ${url}`);
    assert.equal(server, expected, `${url} -> ${server}`);
    assert.equal(server.includes('SECRET'), false, url);
    assert.equal(server.includes('abc'), false, url);
    assert.equal(server.includes(keep), true, url);
    assert.equal(redact(url), server, `redact 不一致: ${url}`);
  }
  for (const name of ['%25252574oken', 'ke%79', 'api%2Dkey']) {
    assert.equal(isSensitiveUrlQueryName(name), true, name);
  }
  assert.equal(isSensitiveUrlQueryName('%25252574'), false);

  const mixedEnd =
    '-----begin Rsa PRIVATE key-----\nMIXED_END_BODY\n-----end Rsa PRIVATE key-----\nafter mixed end\n';
  const direct = redact(mixedEnd);
  assertNoSecret(direct, ['MIXED_END_BODY'], 'mixed end direct');
  assert.equal(direct.includes('after mixed end'), true);
  for (const size of [1, 3, 7]) {
    assert.equal(feed(mixedEnd, size).out, direct, `mixed end chunk=${size}`);
  }
});

test('Latest9 BEGIN 与 PRIVATE KEY 跨行/CRLF/混合空白均可识别并保留合法 after', () => {
  const variants = [
    ['lf', '-----BEGIN\nPRIVATE KEY-----\nSECRET_MULTILINE\n-----END PRIVATE KEY-----\nafterB'],
    [
      'crlf',
      '-----BEGIN\r\nRSA PRIVATE KEY-----\r\nSECRET_CRLF\r\n-----END RSA PRIVATE KEY-----\r\nafterCRLF',
    ],
    [
      'lf-with-label',
      '-----BEGIN\nRSA PRIVATE KEY-----\nSECRET_MULTILINE2\n-----END RSA PRIVATE KEY-----\nafterB2',
    ],
    ['cr-in-label', '-----BEGIN RSA\rPRIVATE KEY-----\nSECRET_CR\n-----END RSA PRIVATE KEY-----\nafterCR'],
    ['nbsp', '-----BEGIN RSA\u00A0PRIVATE KEY-----\nSECRET_NBSP\n-----END RSA PRIVATE KEY-----\nafterNBSP'],
    ['vtab', '-----BEGIN RSA\u000BPRIVATE KEY-----\nSECRET_VTAB\n-----END RSA PRIVATE KEY-----\nafterVTAB'],
    [
      'mixed-spaces-newline',
      'prefix -----BEGIN RSA\n   PRIVATE KEY-----\nSECRET_MIXED\n-----END RSA PRIVATE KEY-----\nafterMIXED',
    ],
    [
      'multiline-pgp',
      '-----BEGIN\nPGP PRIVATE KEY BLOCK-----\nSECRET_PGP_LINES\n-----END PGP PRIVATE KEY BLOCK-----\nafterPGP',
    ],
  ];
  for (const [name, text] of variants) {
    const directOut = redact(text);
    assertNoSecret(directOut, ['SECRET'], `multiline direct ${name}`);
    assert.equal(directOut.includes('after'), true, `multiline direct ${name} 后文丢失: ${directOut}`);
    assert.equal((directOut.match(/\[已隐藏:私钥\]/g) || []).length, 1, name);
    for (const size of [1, 3, 7, 17, 50]) {
      const stream = feed(text, size).out;
      assertNoSecret(stream, ['SECRET'], `multiline stream ${name} chunk=${size}`);
      assert.equal(stream.includes('after'), true, `multiline stream ${name} 后文丢失`);
      assert.equal(stream, directOut, `multiline ${name} chunk=${size} 直接/流式不一致`);
    }
  }
});

test('Latest10 BEGIN 行内独立 BEGIN/END token 不放弃隐藏，仍按私钥块 fail-closed', () => {
  const variants = [
    [
      'endword-rsa',
      '-----BEGIN RSA END PRIVATE KEY-----\nSECRET_ENDWORD\n-----END RSA END PRIVATE KEY-----\nafter1',
    ],
    [
      'endword-min',
      '-----BEGIN END PRIVATE KEY-----\nSECRET_ENDWORD2\n-----END END PRIVATE KEY-----\nafter2',
    ],
    [
      'beginword',
      '-----BEGIN BEGIN PRIVATE KEY-----\nSECRET_BEGINWORD\n-----END BEGIN PRIVATE KEY-----\nafter3',
    ],
    [
      'hyphen-endword',
      '-----BEGIN foo-END RSA PRIVATE KEY-----\nSECRET_ENDWORD3\n-----END foo-END RSA PRIVATE KEY-----\nafter4',
    ],
    [
      'long-body-endword',
      `-----BEGIN END RSA PRIVATE KEY-----\n${'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n'.repeat(20)}-----END END RSA PRIVATE KEY-----\nafter5`,
    ],
  ];
  for (const [name, text] of variants) {
    const directOut = redact(text);
    assertNoSecret(directOut, ['SECRET_', 'MIIEvQ'], `begin-token direct ${name}`);
    assert.equal(directOut.includes('after'), true, `begin-token direct ${name} 后文丢失`);
    assert.equal((directOut.match(/\[已隐藏:私钥\]/g) || []).length, 1, name);
    for (const size of [1, 3, 7, 17, 50]) {
      const stream = feed(text, size).out;
      assertNoSecret(stream, ['SECRET_', 'MIIEvQ'], `begin-token stream ${name} chunk=${size}`);
      assert.equal(stream, directOut, `begin-token ${name} chunk=${size} 直接/流式不一致`);
    }
  }
});

test('Latest11 超长无横线标签 overflow-open 不被伪 END 释放，合法同名 END 后保留 after', () => {
  const label = 'A'.repeat(5000);
  const fakeThenLegal = `-----BEGIN ${label}\nSECRET_BODY_C\n-----END FOO-----\nLEAK_BODY_C\n-----END ${label}-----\nafterC\n`;
  const directLegal = redact(fakeThenLegal);
  assertNoSecret(directLegal, ['SECRET_BODY_C', 'LEAK_BODY_C'], 'overflow fake+legal direct');
  assert.equal(directLegal.includes('afterC'), true, directLegal);
  assert.equal((directLegal.match(/\[已隐藏:私钥\]/g) || []).length, 1);
  for (const size of [1, 3, 7, 17, 50, 500, 1000]) {
    const { out } = feed(fakeThenLegal, size);
    assertNoSecret(out, ['SECRET_BODY_C', 'LEAK_BODY_C'], `overflow fake+legal chunk=${size}`);
    assert.equal(out.includes('afterC'), true, `overflow fake+legal chunk=${size} 后文丢失`);
    assert.equal(out, directLegal, `overflow fake+legal chunk=${size} 直接/流式不一致`);
  }

  const fakeUnclosed = `-----BEGIN ${label}\nSECRET_BODY_U\n-----END ${'A'.repeat(4099)}-----\nLEAK_BODY_U\nafterU\n`;
  const directUnclosed = redact(fakeUnclosed);
  assertNoSecret(directUnclosed, ['SECRET_BODY_U', 'LEAK_BODY_U', 'afterU'], 'overflow fake unclosed');
  for (const size of [3, 50, 500, 1000]) {
    const { out } = feed(fakeUnclosed, size);
    assertNoSecret(out, ['SECRET_BODY_U', 'LEAK_BODY_U', 'afterU'], `overflow fake unclosed chunk=${size}`);
    assert.equal(out, directUnclosed, `overflow fake unclosed chunk=${size} 直接/流式不一致`);
  }

  const shortOverflow = `-----BEGIN ${'B'.repeat(4100)}\nSECRET_BODY_S\n-----END ${'B'.repeat(4100)}-----\nafterS\n`;
  const directShort = redact(shortOverflow);
  assertNoSecret(directShort, ['SECRET_BODY_S'], 'short overflow direct');
  assert.equal(directShort.includes('afterS'), true, directShort);
  for (const size of [500, 1000, 4096, 20000, shortOverflow.length]) {
    const { out, maxBuffer } = feed(shortOverflow, size);
    assertNoSecret(out, ['SECRET_BODY_S'], `short overflow chunk=${size}`);
    assert.equal(out, directShort, `short overflow chunk=${size} 直接/流式不一致`);
    assert.equal(out.includes('afterS'), true, `short overflow chunk=${size} 后文丢失`);
    assert.ok(maxBuffer <= 6000, `short overflow chunk=${size} buffer=${maxBuffer} 越界`);
  }
});

test('Latest12 流式伪 END 紧邻合法同名 END 保留 after，直接/流式完全一致', () => {
  const cases = [
    [
      'overlap-standard',
      '-----BEGIN RSA PRIVATE KEY-----\nBODY_OVERLAP\n-----END FOO-----END RSA PRIVATE KEY-----\nafter',
    ],
    [
      'overlap-legacy',
      '---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----\nBODY_LEGACY\n---- END FOO ---- END SSH2 ENCRYPTED PRIVATE KEY ----\nafterLegacy',
    ],
    [
      'double-end',
      '-----BEGIN RSA PRIVATE KEY-----\nBODY2\n-----END FOO-----\n-----END RSA PRIVATE KEY-----\nafter2',
    ],
    [
      'overlap-empty-label',
      '-----BEGIN RSA PRIVATE KEY-----\nBODY3\n-----END -----END RSA PRIVATE KEY-----\nafter3',
    ],
  ];
  for (const [name, text] of cases) {
    const directOut = redact(text);
    assertNoSecret(directOut, ['BODY_OVERLAP', 'BODY_LEGACY', 'BODY2', 'BODY3'], name);
    assert.equal(directOut.includes('after'), true, `${name} direct 后文丢失: ${directOut}`);
    assert.equal((directOut.match(/\[已隐藏:私钥\]/g) || []).length, 1, name);
    for (const size of [1, 2, 3, 4, 7, 50]) {
      const stream = feed(text, size).out;
      assertNoSecret(stream, ['BODY_OVERLAP', 'BODY_LEGACY', 'BODY2', 'BODY3'], `${name} chunk=${size}`);
      assert.equal(stream.includes('after'), true, `${name} chunk=${size} 后文丢失`);
      assert.equal(stream, directOut, `${name} chunk=${size} 直接/流式不一致`);
    }
  }
});

test('Latest13 Authorization Bearer/Basic 方括号值与占位符前缀整值隐藏，保留正常字段', () => {
  const cases = [
    ['Authorization: Bearer [已隐藏:凭据]LEAK', 'Authorization: [已隐藏:凭据]', ['LEAK']],
    ['Authorization: Bearer [已隐藏:凭据]LEAK next=1', 'Authorization: [已隐藏:凭据] next=1', ['LEAK']],
    ['Authorization: Basic [SECRET] next=1', 'Authorization: [已隐藏:凭据] next=1', ['SECRET']],
    ['Authorization: Bearer [SECRET, TWO] ok=1', 'Authorization: [已隐藏:凭据] ok=1', ['SECRET', 'TWO']],
    ['Authorization: Bearer "[已隐藏:凭据]LEAK"', 'Authorization: [已隐藏:凭据]', ['LEAK']],
    ['Authorization: Bearer [已隐藏:凭据', 'Authorization: [已隐藏:凭据]', []],
    ['Authorization: [已隐藏:凭据]', 'Authorization: [已隐藏:凭据]', []],
    [
      'Authorization: Bearer [SECRET] user=alice status=ok',
      'Authorization: [已隐藏:凭据] user=alice status=ok',
      ['SECRET'],
    ],
    ['token=Bearer [SECRET] after', 'token=[已隐藏:凭据] after', ['SECRET']],
    ['Proxy-Authorization: Basic [SECRET] next=1', 'Proxy-Authorization: [已隐藏:凭据] next=1', ['SECRET']],
    ['token: SECRET_B2, this should stay', 'token: [已隐藏:凭据], this should stay', ['SECRET_B2']],
    ['Authorization: Bearer SECRET_VAL; after', 'Authorization: [已隐藏:凭据]; after', ['SECRET_VAL']],
  ];
  for (const [input, expected, secrets] of cases) {
    const out = redact(input);
    assertNoSecret(out, secrets, input);
    assert.equal(out, expected, `${input} -> ${out}`);
  }
});

test('Latest14 URL 参数名有界收敛解码 3-8 层与超限均不绕过，双端一致', () => {
  for (let level = 3; level <= 8; level += 1) {
    const name = `%${'25'.repeat(level - 1)}74oken`;
    const url = `https://x.test/a?${name}=SECRET_LEVEL_${level}&q=1`;
    assert.equal(isSensitiveUrlQueryName(name), true, `level=${level}`);
    const server = serverUrl(url);
    assert.equal(server, clientUrl(url), `level=${level} 双端不一致`);
    assert.equal(server.includes('SECRET'), false, `level=${level} 泄漏`);
    assert.equal(server.includes('q=1'), true, `level=${level} q 丢失`);
    assert.equal(server.includes('[已隐藏:凭据]'), true);
    assert.equal(redact(url).includes('SECRET'), false, `level=${level} redact 泄漏`);
  }
  for (const level of [17, 20]) {
    const name = `%${'25'.repeat(level - 1)}74oken`;
    const url = `https://x.test/a?${name}=SECRET_DEEP_${level}&q=1`;
    const server = serverUrl(url);
    assert.equal(server, clientUrl(url), `level=${level} 双端不一致`);
    assert.equal(server.includes('SECRET_DEEP'), false, `level=${level} 超限绕过`);
    assert.equal(server.includes('[已隐藏:凭据]'), true);
  }
});

test('Latest15 赋值值无空格紧邻 ;/, 整值隐藏，有空格后文语义保持', () => {
  const cases = [
    ['token=abc;def', 'token=[已隐藏:凭据]', ['abc', ';def']],
    ['password=abc,def', 'password=[已隐藏:凭据]', ['abc', ',def']],
    ['token=[已隐藏:凭据];LEAK', 'token=[已隐藏:凭据]', ['LEAK']],
    ['token=abc;def next', 'token=[已隐藏:凭据] next', ['abc', ';def']],
    ['token=abc; def', 'token=[已隐藏:凭据]; def', ['abc']],
    ['token=abc, def', 'token=[已隐藏:凭据], def', ['abc']],
    ['--token=abc;def', '--token=[已隐藏:凭据]', ['abc', ';def']],
    ['Authorization: Bearer abc;def', 'Authorization: [已隐藏:凭据]', ['abc', ';def']],
    ['token: SECRET_B2, this should stay', 'token: [已隐藏:凭据], this should stay', ['SECRET_B2']],
  ];
  for (const [input, expected, secrets] of cases) {
    const out = redact(input);
    assertNoSecret(out, secrets, input);
    assert.equal(out, expected, `${input} -> ${out}`);
  }
});
