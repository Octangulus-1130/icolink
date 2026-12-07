/* StreamRedactor 的安全边界。
 *
 * 它做两件事：把已知形态的凭据换成占位符，以及保证「脱敏」这件事本身
 * 不会变成内存放大器。第二件事以前没有测试，也没有上限：进到 PEM 块里
 * 之后 `push()` 直接把内容留在 buffer 里等 END，一段没有换行的数据就能
 * 无限增长 —— 而 runner 的 2 MB 上限统计的是脱敏之后的文本，看不见它。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { StreamRedactor } from '../src/util.js';

const BODY = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj';

function feed(redactor, text, chunkSize) {
  let out = '';
  for (let i = 0; i < text.length; i += chunkSize) {
    out += redactor.push(text.slice(i, i + chunkSize));
  }
  return out;
}

test('完整私钥只留一行占位符，正文一个字都不出去', () => {
  const redactor = new StreamRedactor();
  const pem = [
    '-----BEGIN RSA PRIVATE KEY-----',
    BODY,
    BODY,
    '-----END RSA PRIVATE KEY-----',
    '',
  ].join('\n');

  const out = redactor.push(pem) + redactor.flush();
  assert.match(out, /\[已隐藏:私钥\]/);
  assert.doesNotMatch(out, /MIIEvQ/);
  assert.equal(redactor.buffer, '', 'flush 之后不该留下任何内容');
  assert.equal(redactor.inPemBlock, false);
});

test('BEGIN 标记被拆到两个数据块也能识别', () => {
  const redactor = new StreamRedactor();
  const out = redactor.push('-----BEGIN RSA PRIV')
    + redactor.push(`ATE KEY-----\n${BODY}\n`);

  assert.match(out, /\[已隐藏:私钥\]/);
  assert.doesNotMatch(out, /MIIEvQ/);
  assert.equal(redactor.inPemBlock, true, '还没等到 END，应停在丢弃态');
});

test('END 标记被拆块时也能正确结束，后面的正常文本照常输出', () => {
  const redactor = new StreamRedactor();
  const out = redactor.push(`-----BEGIN PRIVATE KEY-----\n${BODY}\n`)
    + redactor.push('AAAA-----END PRIV')
    + redactor.push('ATE KEY-----\n后续正常输出\n');

  assert.doesNotMatch(out, /MIIEvQ/);
  assert.match(out, /后续正常输出/);
  assert.equal(redactor.inPemBlock, false);
});

test('连续两个私钥块各自隐藏，中间的空行不会把状态带偏', () => {
  const redactor = new StreamRedactor();
  const text = [
    '-----BEGIN PRIVATE KEY-----',
    BODY,
    '-----END PRIVATE KEY-----',
    '',
    '-----BEGIN PRIVATE KEY-----',
    BODY,
    '-----END PRIVATE KEY-----',
    '',
    '完成',
  ].join('\n');

  const out = redactor.push(text) + redactor.flush();
  assert.equal((out.match(/\[已隐藏:私钥\]/g) || []).length, 2);
  assert.doesNotMatch(out, /MIIEvQ/);
  assert.match(out, /完成/);
});

test('单行里 BEGIN 与 END 都齐全时不会卡在丢弃态', () => {
  const redactor = new StreamRedactor();
  const out = redactor.push('-----BEGIN PRIVATE KEY-----abc-----END PRIVATE KEY-----\n你好\n');
  assert.doesNotMatch(out, /abc/);
  assert.match(out, /你好/);
  assert.equal(redactor.inPemBlock, false);
});

test('SEC-011：只有 BEGIN、后续几 MB 无换行时缓冲区仍然有界', () => {
  const redactor = new StreamRedactor();
  let out = redactor.push('-----BEGIN PRIVATE KEY-----\n');

  const body = 'A'.repeat(4 * 1024 * 1024);
  for (let i = 0; i < body.length; i += 64 * 1024) {
    out += redactor.push(body.slice(i, i + 64 * 1024));
    // 每一块进来之后都必须立刻回到有界状态，而不是等 flush 才收。
    assert.ok(
      redactor.buffer.length <= 256,
      `缓冲区必须有界，实际 ${redactor.buffer.length}`,
    );
  }

  out += redactor.flush();
  assert.ok(out.length < 256, `除占位符外不该有输出，实际 ${out.length} 字`);
  assert.doesNotMatch(out, /AAAA/);
  assert.equal(redactor.buffer, '');
});

test('SEC-011：BEGIN 与正文在同一块、且完全没有换行时也不泄露', () => {
  const redactor = new StreamRedactor();
  const oneLine = `-----BEGIN PRIVATE KEY-----${BODY.repeat(20)}-----END PRIVATE KEY-----`;
  const out = redactor.push(oneLine);

  assert.match(out, /\[已隐藏:私钥\]/);
  assert.doesNotMatch(out, /MIIEvQ/, '整行私钥不能因为没换行就被当普通文本放行');
  // 同一块里闭合之后，后续输出照常。
  assert.match(redactor.push('后续正常输出\n'), /后续正常输出/);
});

test('SEC-011：BEGIN 后接无换行正文且没有 END，缓冲区仍然有界', () => {
  const redactor = new StreamRedactor();
  const out = redactor.push(`-----BEGIN PRIVATE KEY-----${'MIIEvQ'.repeat(200)}`);

  assert.match(out, /\[已隐藏:私钥\]/);
  assert.doesNotMatch(out, /MIIEvQ/);
  assert.ok(redactor.buffer.length <= 256, `缓冲区必须有界，实际 ${redactor.buffer.length}`);
  assert.equal(redactor.inPemBlock, true);
  assert.doesNotMatch(redactor.flush(), /MIIEvQ/);
});

test('SEC-011：BEGIN 标记正好卡在放行边界时，后续正文也不会漏', () => {
  const redactor = new StreamRedactor();
  let out = redactor.push(`${'x'.repeat(500)}-----BEGIN RSA PRIV`);
  out += redactor.push(`ATE KEY-----\n${BODY}\n-----END RSA PRIVATE KEY-----\n`);

  assert.doesNotMatch(out, /MIIEvQ/);
  assert.match(out, /\[已隐藏:私钥\]/);
  assert.match(out, /x{400}/, '标记之前的普通文本应当照常放行');
});

test('flush 时仍在丢弃态：不把残留尾巴当正文交出去', () => {
  const redactor = new StreamRedactor();
  const out = redactor.push(`-----BEGIN PRIVATE KEY-----\n${BODY}`);
  const rest = redactor.flush();
  assert.doesNotMatch(rest, /MIIEvQ/);
  assert.doesNotMatch(out, /MIIEvQ/);
  assert.equal(redactor.inPemBlock, false);
});

test('普通长文本不受影响：没有换行也会按尾部窗口放行', () => {
  const redactor = new StreamRedactor();
  const json = `{"text":"${'x'.repeat(20_000)}"}`;
  const out = feed(redactor, json, 4096) + redactor.flush();

  assert.ok(out.length >= json.length - 200, '绝大多数内容应当已经放行');
  assert.ok(redactor.buffer.length <= 128);
  assert.match(out, /"text":"x/);
});

test('普通文本里的常见密钥仍然被替换', () => {
  const redactor = new StreamRedactor();
  const out = redactor.push('key: sk-abcdefghijklmnopqrstuvwxyz012345\n');
  assert.match(out, /\[已隐藏:OpenAI 密钥\]/);
  assert.doesNotMatch(out, /sk-abcdef/);
});
