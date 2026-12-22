/**
 * B 第二波收尾复审回归（H-1..H-5 / M-1..M-5 / L-2..L-3）：
 * - 凭据扫描/流式有界性能上界；
 * - 连接串流式尾切口、空用户名/超长字段 URI；
 * - XML/SET/编码 URL 长行对齐与多行续行流式保护；
 * - fail-closed 后同行后缀保留、普通 BEGIN 不误触 PEM；
 * - redactBoundedText 截断边界 token-like 前缀 fail-closed 与预置密钥形态。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { StreamRedactor, redact } from '../src/util.js';
import { redactBoundedText, redactValue } from '../src/redact-value.js';

function feed(text, size = 3) {
  const redactor = new StreamRedactor();
  let out = '';
  let maxBuffer = 0;
  let firstOutputAt = -1;
  for (let index = 0; index < text.length; index += size) {
    const piece = redactor.push(text.slice(index, index + size));
    if (piece && firstOutputAt === -1) firstOutputAt = index + size;
    out += piece;
    maxBuffer = Math.max(maxBuffer, redactor.buffer.length);
  }
  const tail = redactor.flush();
  if (tail && firstOutputAt === -1) firstOutputAt = text.length;
  return { out: out + tail, maxBuffer, firstOutputAt };
}

function assertNoSecret(text, secrets, label = '') {
  for (const secret of secrets) {
    assert.equal(
      String(text).includes(secret),
      false,
      `${label} 泄漏 ${secret}: ${String(text).slice(0, 220)}`,
    );
  }
}

function assertDirectEqualsStream(label, text, chunks = [1, 7, 50], maxBuffer = 12000) {
  const direct = redact(text);
  for (const size of chunks) {
    const { out, maxBuffer: peak } = feed(text, size);
    assert.equal(out, direct, `${label} chunk=${size} direct/stream 不一致`);
    assert.ok(peak <= maxBuffer, `${label} chunk=${size} buffer=${peak} 越界`);
  }
  return direct;
}

test('W2B-H1 凭据扫描/流式/有界文本性能上界（ab-/反斜杠/sk-/凭据密集行）', () => {
  const cases = [
    ['ab-64k', 'ab-'.repeat(21845)],
    ['backslash-64k', '\\'.repeat(65536)],
    ['sk-64k', 'sk-'.repeat(21845)],
    ['ab-210k', 'ab-'.repeat(70000)],
  ];
  for (const [label, text] of cases) {
    const directStart = performance.now();
    const direct = redact(text);
    const directMs = performance.now() - directStart;
    assert.ok(directMs < 2500, `${label} direct 耗时 ${directMs.toFixed(1)}ms`);
    const streamStart = performance.now();
    const { out } = feed(text, 1024);
    const streamMs = performance.now() - streamStart;
    assert.ok(streamMs < 2500, `${label} stream 耗时 ${streamMs.toFixed(1)}ms`);
    assert.equal(out.length > 0, true, label);
    assert.equal(direct.length >= 0, true, label);
  }
  const boundedStart = performance.now();
  redactBoundedText('ab-'.repeat(6667), 4000);
  const boundedMs = performance.now() - boundedStart;
  assert.ok(boundedMs < 500, `redactBoundedText 耗时 ${boundedMs.toFixed(1)}ms`);

  const denseLine = 'Authorization: Bearer SECRETTOKEN1234567890 abcdefghijklmnopqrstuvwxyz\n'.repeat(20);
  const denseStart = performance.now();
  const dense = feed(denseLine, 1024);
  assert.ok(performance.now() - denseStart < 1500, '凭据密集行流式耗时过长');
  assertNoSecret(dense.out, ['SECRETTOKEN1234567890'], 'dense line');
});

test('W2B-H2 流式尾切口连接串口令不泄漏（长行 pad 与多 chunk）', () => {
  const secret = 'CONNSECRET1234567890';
  const base = ` postgres://user:${secret}@host/db ${'z'.repeat(400)}`;
  for (const pad of [0, 111, 201, 380, 400, 500, 512, 520]) {
    const text = `${'a'.repeat(pad)}${base}`;
    const direct = assertDirectEqualsStream(`H2 pad=${pad}`, text, [1, 5, 7, 10, 50]);
    assertNoSecret(direct, [secret], `H2 pad=${pad} direct`);
  }
  const hugePad = `${'a'.repeat(16260)}${base}`;
  for (const size of [512, 1024, 4096]) {
    const { out } = feed(hugePad, size);
    assertNoSecret(out, [secret], `H2 hugePad chunk=${size}`);
  }
});

test('W2B-H3 连接 URI 空用户名/超长字段 direct/存储/流式均脱敏', () => {
  const cases = [
    ['redis-empty-user', 'redis://:supersecretredis@host', 'supersecretredis'],
    ['redis-short-pass', 'redis://:pass@host', 'pass'],
    ['long-username', `redis://${'u'.repeat(80)}:secretpass@host/path`, 'secretpass'],
    ['long-password', `redis://user:${'p'.repeat(200)}@host`, 'p'.repeat(20)],
    ['amqp-empty-user', 'amqp://:emptyuserpass@host:5672/vhost', 'emptyuserpass'],
  ];
  for (const [label, line, secret] of cases) {
    const direct = redact(line);
    assertNoSecret(direct, [secret], `${label} direct`);
    const stored = redactValue(line);
    assertNoSecret(stored, [secret], `${label} stored`);
    const bounded = redactBoundedText(line, 400);
    assertNoSecret(bounded, [secret], `${label} bounded`);
    for (const size of [1, 7, 50]) {
      const { out } = feed(`${line}\n`, size);
      assertNoSecret(out, [secret], `${label} chunk=${size}`);
      assert.equal(out, redact(`${line}\n`), `${label} chunk=${size} direct/stream`);
    }
  }
});

test('W2B-H5 流式尾切口覆盖 XML/SET/编码 URL query 长行对齐', () => {
  const variants = [
    [
      'xml',
      (pad) => `${'x'.repeat(pad)}<password>XMLSECRET123@</password>${'y'.repeat(60)}\n`,
      'XMLSECRET123@',
    ],
    ['set', (pad) => `${'x'.repeat(pad)} SET password 'SETSECRET1234567890' tail\n`, 'SETSECRET1234567890'],
    ['url', (pad) => `${'x'.repeat(pad)}?%74oken=URLSECRET1234567890&q=1\n`, 'URLSECRET1234567890'],
  ];
  for (const pad of [111, 201, 512, 1024, 4096]) {
    const chunks = pad <= 201 ? [1, 7, 50] : [7, 50, 512, 4096];
    for (const [label, build, secret] of variants) {
      const text = build(pad);
      const direct = assertDirectEqualsStream(`H5 ${label} pad=${pad}`, text, chunks);
      assertNoSecret(direct, [secret], `H5 ${label} pad=${pad} direct`);
      assert.equal(direct.includes('q=1') || label !== 'url', true, `H5 ${label} 后缀丢失`);
    }
  }
});

test('W2B-M1 多行 SET/XML 凭据续行流式持有到闭合/finalize，direct==stream', () => {
  const cases = [
    ['set', 'SET password "abc\nSECRET2"\n', 'SECRET2'],
    ['set-multi', "prefix\nSET api_key 'abc\nSECRET2\nSTILL'\nNEXT\n", 'SECRET2'],
    ['xml', '<password>abc\nSECRET2</password>\n', 'SECRET2'],
    ['xml-multi', 'pre\n<token>abc\nSECRET2\nSTILL</token>\nNEXT\n', 'SECRET2'],
    ['xml-unclosed', '<password>abc\nSECRET2', 'SECRET2'],
  ];
  for (const [label, text, secret] of cases) {
    const direct = assertDirectEqualsStream(`M1 ${label}`, text, [1, 5, 7, 10, 50]);
    assertNoSecret(direct, [secret], `M1 ${label} direct`);
  }
});

test('W2B-M4 长行 fail-closed 保留同行后缀并渐进输出，direct==stream', () => {
  const cases = [
    [`password: TOPSECRET123${'y'.repeat(20000)}\nEND\n`, 'END'],
    [`${'a'.repeat(300)}?token=${'T'.repeat(9000)}&q=1\nEND\n`, 'q=1'],
    ['token: "abc" '.repeat(4000), '[已隐藏:凭据]'],
    [`${'a'.repeat(2000)} --token=${'B'.repeat(5000)} --next=1\nEND\n`, '--next=1'],
    [`password: SECRET123 after ${'y'.repeat(5000)}\nEND\n`, 'END'],
    [`${'a'.repeat(2000)} "token": "${'Q'.repeat(5000)}" tail\nEND\n`, 'tail'],
    [`Bearer ${'A'.repeat(20000)}\nafter huge\n`, 'after huge'],
  ];
  for (const [index, [text, marker]] of cases.entries()) {
    const direct = assertDirectEqualsStream(`M4 case${index}`, text, [1, 7, 50, 512, 1024, 4096]);
    assert.equal(direct.includes(marker), true, `M4 case${index} 后缀丢失: ${marker}`);
    assert.equal(direct.includes('TOPSECRET123'), false, `M4 case${index} 泄漏凭据`);
    const { firstOutputAt, maxBuffer } = feed(text, 1024);
    assert.ok(firstOutputAt > 0 && firstOutputAt <= 2048, `M4 case${index} 首输出过晚: ${firstOutputAt}`);
    assert.ok(maxBuffer <= 9000, `M4 case${index} buffer=${maxBuffer} 越界`);
  }
  const directUrl = redact(cases[1][0]);
  assert.equal(directUrl.includes('&q=1'), true, 'M4 URL 后缀丢失');
  assert.equal(directUrl.includes('T'.repeat(20)), false, 'M4 URL 凭据泄漏');
});

test('W2B-M5 普通 BEGIN 文本不触发 PEM 过度隐藏，长日志 direct/stream 正常输出', () => {
  const cases = [
    `BEGIN TRANSACTION;\n${'SELECT 1;\n'.repeat(500)}`,
    `hello BEGIN world\n${'plain log line\n'.repeat(400)}`,
    `BEGIN\n${'SELECT 1;\n'.repeat(500)}`,
  ];
  for (const text of cases) {
    const direct = redact(text);
    assert.equal(direct.includes('[已隐藏:私钥]'), false, '普通 BEGIN 被误判为私钥');
    assert.equal(direct.length, text.length, '普通 BEGIN 文本长度不应被吞掉');
    const { firstOutputAt } = feed(text, 512);
    assert.ok(firstOutputAt > 0 && firstOutputAt <= 1024, `普通 BEGIN 首输出过晚: ${firstOutputAt}`);
    for (const size of [1, 7, 50, 512]) {
      assert.equal(feed(text, size).out, direct, `M5 chunk=${size} direct/stream 不一致`);
    }
  }
});

test('W2B-L2 redactBoundedText 截断边界 token-like 前缀 fail-closed', () => {
  const jwt = `eyJhbGciOiJIUzI1NiJ9.${'a'.repeat(3000)}.${'b'.repeat(3000)}`;
  const cases = [
    ['jwt-adjacent', `${'a'.repeat(3980)}${jwt}`, 'eyJhbGci'],
    ['jwt-delimited', `${'a'.repeat(3900)} ${jwt}`, 'eyJhbGci'],
    ['sk-prefix', `${'a'.repeat(3990)}sk-proj-${'k'.repeat(5000)}`, 'sk-proj-'],
    ['github-prefix', `${'a'.repeat(3990)} github_pat_${'A'.repeat(5000)}`, 'github_pat_'],
    ['bearer-prefix', `${'a'.repeat(3990)} Bearer ${'S'.repeat(5000)}`, 'Bearer SSS'],
    ['connection-prefix', `${'a'.repeat(3990)} redis://user:${'p'.repeat(5000)}@host`, 'redis://user:ppp'],
  ];
  for (const [label, text, secret] of cases) {
    const out = redactBoundedText(text, 4000);
    assertNoSecret(out, [secret], label);
    assert.ok(out.length <= 4000, `${label} 长度越界 ${out.length}`);
    assert.match(out, /\[已隐藏:[^\]]+\]$/, `${label} 应以占位符收尾: ${out.slice(-30)}`);
  }
  assert.equal(redactBoundedText('sk-abcdefghijklmnopqrstuvwxyz', 12), '[已隐藏:OpenAI 密钥]');
});

test('W2B-L3 预置密钥形态 github_pat_/glpat-/npm_/短裸 Bearer 覆盖', () => {
  const cases = [
    ['github_pat', `github_pat_${'A'.repeat(30)}`, 'A'.repeat(12)],
    ['github_pat-inline', `token github_pat_${'A'.repeat(30)} tail`, 'A'.repeat(12)],
    ['glpat', `glpat-${'B'.repeat(25)}`, 'B'.repeat(12)],
    ['npm', `npm_${'C'.repeat(36)}`, 'C'.repeat(12)],
    ['bearer-short', 'Bearer short', 'short'],
    ['bearer-short-tab', 'Bearer\tshort', 'short'],
    ['authorization-short', 'Authorization: Bearer short', 'short'],
  ];
  for (const [label, line, secret] of cases) {
    const direct = assertDirectEqualsStream(`L3 ${label}`, `${line}\n`, [1, 7, 50]);
    assertNoSecret(direct, [secret], `L3 ${label} direct`);
    assert.match(direct, /\[已隐藏:[^\]]+\]/, `L3 ${label} 缺少占位符: ${direct}`);
  }
});
