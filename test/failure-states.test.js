/**
 * P0-2 / P0-2a：失败状态分类补 not_ready、output_filtered 与空输出区分。
 *
 * 分类必须是白名单重试：not_ready 与输出被过滤都不是瞬时故障，重试不会好；
 * 真正没有输出仍保持 empty_output（可重试），两者文案不能混。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { FAILURE_KIND, classifyFailure } from '../src/task-graph/errors.js';
import { explainFailure } from '../public/diagnostics.js';
import { setLocale } from '../public/i18n.js';

test('P0-2 not_ready 使用结构化 reason 时分类明确且不重试', () => {
  const info = classifyFailure({
    reason: 'not_ready',
    error: '这个 Harness 还没就绪（登录、凭据或模型配置缺一项），本次没有拿到真正的产出',
  });
  assert.equal(info.kind, FAILURE_KIND.NOT_READY);
  assert.equal(info.retryable, false);
  assert.match(info.reason, /就绪|登录|凭据/);
});

test('P0-2 not_ready 旧记录文本也能归类，不落 unknown', () => {
  const info = classifyFailure({
    error: '这个 Harness 还没就绪（登录、凭据或模型配置缺一项），本次没有拿到真正的产出',
  });
  assert.equal(info.kind, FAILURE_KIND.NOT_READY);
  assert.equal(info.retryable, false);
  const endpoint = classifyFailure({
    error: 'Custom model custom-local:xxx has no endpoint url configured',
  });
  assert.equal(endpoint.kind, FAILURE_KIND.NOT_READY);
});

test('P0-2 鉴权类经典报错仍归 auth，不被 not_ready 抢走', () => {
  const info = classifyFailure({ error: 'Your api key is invalid' });
  assert.equal(info.kind, 'auth');
  assert.equal(info.retryable, false);
});

test('P0-2 有输出但被过滤单独成类，与空输出区分', () => {
  const filtered = classifyFailure({
    reason: 'output_filtered',
    error: '回答被安全过滤丢弃（保持 fail-closed 安全取舍）',
  });
  assert.equal(filtered.kind, FAILURE_KIND.OUTPUT_FILTERED);
  assert.equal(filtered.retryable, false);
  assert.match(filtered.reason, /原始输出|过滤/);

  const empty = classifyFailure({ reason: 'empty_output', error: '没有输出。进程正常退出但一个字都没写。' });
  assert.equal(empty.kind, 'empty_output');
  assert.notEqual(empty.kind, filtered.kind);
  assert.equal(empty.retryable, true);
});

test('P0-2 错误文案里出现「展示过滤」也能归到 output_filtered', () => {
  const info = classifyFailure({
    error: '没有输出。进程只写了启动参数 / 工具输出等元数据，经展示过滤后没有可显示的正文。',
  });
  assert.equal(info.kind, FAILURE_KIND.OUTPUT_FILTERED);
  assert.equal(info.retryable, false);
});

test('P0-2 界面诊断：not_ready 与 output_filtered 有专门标题和下一步建议', () => {
  const previous = globalThis.document;
  globalThis.document = { documentElement: {} };
  try {
    setLocale('zh');
    const notReady = explainFailure({ kind: 'not_ready', reason: '这个 Harness 还没就绪' });
    assert.notEqual(notReady.title, '执行失败');
    assert.match(notReady.title, /就绪/);
    assert.match(notReady.help, /登录|凭据|模型/);

    const filtered = explainFailure({ kind: 'output_filtered', reason: '输出被展示过滤丢弃' });
    assert.notEqual(filtered.title, '执行失败');
    assert.match(filtered.title, /过滤/);
    assert.match(filtered.help, /原始输出/);

    const empty = explainFailure({ kind: 'empty_output' }, '没有输出');
    assert.notEqual(empty.title, filtered.title);
  } finally {
    setLocale('zh');
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});
