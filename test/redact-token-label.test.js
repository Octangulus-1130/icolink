/**
 * C5-4：通用脱敏不能把「Token 用量」这类正常标签/文案当成 HTTP Token 凭据误抹。
 * 同时确认真实凭据（Authorization: Token / Bearer / --token / URL query 等）仍被隐藏，
 * direct 与 StreamRedactor 多分片结果一致，预算对象经 redactValue 后标签保留。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { clearKnownSecrets, redact, StreamRedactor } from '../src/util.js';
import { redactBoundedText, redactValue } from '../src/redact-value.js';
import { RunBudget } from '../src/budget.js';
import { sanitizeReportText } from '../src/provenance-shape.js';

function streamRedact(text, chunkSize) {
  const redactor = new StreamRedactor();
  let out = '';
  for (let index = 0; index < text.length; index += chunkSize) {
    out += redactor.push(text.slice(index, index + chunkSize));
  }
  out += redactor.flush();
  return out;
}

test('C5-4 Token 标签误脱敏：中英文正常文案保持原文', () => {
  clearKnownSecrets();
  const labels = [
    'Token 用量',
    'token 用量 250 / 100 token',
    'Harness 回报的 token 用量',
    'Token 上限不可控',
    'Token 与费用',
    'Token 回报',
    'only token reported',
    'Token usage',
    'Token Usage: 10',
    '预算用尽：Token 用量 120 / 100 token',
  ];
  for (const label of labels) {
    assert.equal(redact(label), label, `不应误抹：${label}`);
    assert.equal(streamRedact(`${label}\n`, 1), `${label}\n`, `流式不应误抹：${label}`);
    assert.equal(streamRedact(label, 3), label, `流式不应误抹：${label}`);
    assert.equal(sanitizeReportText(label, 200), label, `报告清洗不应误抹：${label}`);
  }
});

test('C5-4 Token 标签误脱敏：真实凭据仍全部隐藏（不削弱安全）', () => {
  clearKnownSecrets();
  const cases = [
    ['Authorization: Token abc def ghi', ['abc', 'def', 'ghi']],
    ['Proxy-Authorization: Token abc def', ['abc123', 'abc', 'def']],
    ['-H "Authorization: Token SECRET_HEADER"', ['SECRET_HEADER']],
    ['--token SECRET_CLI', ['SECRET_CLI']],
    ['https://example.test/a?token=SECRET_QUERY&q=1', ['SECRET_QUERY']],
    ['Authorization: Bearer short', ['short']],
    ['Token [SECRET]', ['SECRET']],
    ['Token abc123', ['abc123']],
    ['Token sk-abcdefghijklmnopqrstuvwxyz', ['sk-abcdefghijklmnopqrstuvwxyz']],
    ['Token SECRETTOKEN1234567890', ['SECRETTOKEN1234567890']],
  ];
  for (const [input, secrets] of cases) {
    const direct = redact(input);
    for (const secret of secrets) {
      assert.equal(direct.includes(secret), false, `direct 泄漏 ${secret}: ${input} -> ${direct}`);
    }
    for (const size of [1, 3, 7, 50]) {
      const streamed = streamRedact(`${input}\n`, size);
      for (const secret of secrets) {
        assert.equal(
          streamed.includes(secret),
          false,
          `stream(${size}) 泄漏 ${secret}: ${input} -> ${streamed}`,
        );
      }
    }
  }
});

test('C5-4 Token 标签误脱敏：引号/方括号包住的值仍按凭据隐藏（fail-closed 不因中文失效）', () => {
  clearKnownSecrets();
  const cases = [
    'Token "机密abc123"',
    'Token [机密abc123]',
    "Token '机密abc123'",
    'Token 「机密abc123」',
    'Token “机密abc123”',
    'Token ‘机密abc123’',
    // 注意：`Token（…）`（全角括号紧贴、无空白）在裸 scheme 扫描里本来就不匹配
    // （所有 scheme 一致，含 Bearer），属于既有边界，不在本批范围。
  ];
  for (const input of cases) {
    const direct = redact(input);
    assert.equal(direct.includes('机密abc123'), false, `direct 泄漏: ${input} -> ${direct}`);
    for (const size of [1, 3, 7, 50]) {
      const streamed = streamRedact(`${input}\n`, size);
      assert.equal(streamed.includes('机密abc123'), false, `stream(${size}) 泄漏: ${input} -> ${streamed}`);
    }
  }
  // 修正不得误伤正常中文标签（含全角冒号/书名号包裹的说明文字）。
  for (const label of ['Token 用量：30', 'Token 用量', '《指南》说 Token 用量如下']) {
    assert.equal(redact(label), label, `不应误抹：${label}`);
  }
});

test('C5-4 Token 标签误脱敏：预算对象与有界文本保留标签，正常凭据仍隐藏', () => {
  clearKnownSecrets();
  const budget = new RunBudget({ policy: 'stop', limits: { maxTokens: 100 } });
  budget.addUsage({ tokens: 30, costUsd: null, source: 'measured', note: 'Harness 回报的 token 用量' });
  const safe = redactValue(budget.toJSON());
  const row = safe.usage.find((item) => item.key === 'maxTokens');
  assert.equal(row.label, 'Token 用量');
  assert.equal(row.note, 'Harness 回报的 token 用量');
  assert.equal(safe.tokens.note, 'Harness 回报的 token 用量');

  const bounded = redactBoundedText(`Token 用量 ${'长'.repeat(2000)}`, 20);
  assert.ok(bounded.startsWith('Token 用量'), `有界截断不应误抹标签：${bounded}`);
  const leaked = redactValue({ note: 'Token 用量 10；Authorization: Bearer SECRET_BEARER_123456' });
  assert.equal(leaked.note.includes('SECRET_BEARER_123456'), false);
  assert.ok(leaked.note.includes('Token 用量'));
});
