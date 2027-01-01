import test from 'node:test';
import assert from 'node:assert/strict';

import { ADAPTER_METHODS, createHarnessAdapter, normalizeHarnessResult } from '../src/harness-adapter.js';

test('B04：统一 HarnessAdapter 契约要求九项真实方法，缺一立即拒绝', () => {
  assert.deepEqual(ADAPTER_METHODS, [
    'detect',
    'capability',
    'auth',
    'prepare',
    'execute',
    'stream',
    'cancel',
    'resume',
    'normalizeResult',
  ]);
  const full = Object.fromEntries(ADAPTER_METHODS.map((key) => [key, () => {}]));
  assert.throws(() => createHarnessAdapter({ id: 'x', ...full, cancel: undefined }), /缺少方法：cancel/);
  const adapter = createHarnessAdapter({ id: 'x', ...full });
  assert.equal(adapter.id, 'x');
  assert.equal(Object.isFrozen(adapter), true);
});

test('B04：结果归一化保留 Harness 扩展信息，同时准确表达部分完成/取消/空输出', () => {
  const partial = normalizeHarnessResult(
    {
      state: 'COMPLETED',
      output: '只有前半段',
      truncated: true,
      providerPayload: { requestId: 'r1' },
      usage: { tokens: '12', costUsd: null, source: 'footer' },
      warnings: ['limit'],
    },
    { harnessId: 'codex' },
  );
  assert.equal(partial.state, 'COMPLETED');
  assert.equal(partial.completion, 'partial');
  assert.equal(partial.partial, true);
  assert.equal(partial.outputEmpty, false);
  assert.deepEqual(partial.providerPayload, { requestId: 'r1' });
  assert.equal(partial.usage.tokens, 12);
  assert.equal(partial.usage.costUsd, null);
  assert.deepEqual(partial.warnings, ['limit']);

  const cancelled = normalizeHarnessResult({ state: 'CANCELLED', output: '', exitCode: null });
  assert.equal(cancelled.completion, 'cancelled');
  assert.equal(cancelled.outputEmpty, true);
  assert.equal(cancelled.exitCode, null);

  const failed = normalizeHarnessResult({
    state: 'COMPLETED',
    output: '',
    outputLimit: { spillTruncated: true },
  });
  assert.equal(failed.completion, 'partial');

  // 空输出不伪装成完整成功；空字符串用量按未知处理，不能变成 0。
  const empty = normalizeHarnessResult({ state: 'COMPLETED', output: '   ' });
  assert.equal(empty.completion, 'empty');
  assert.equal(empty.partial, false);
  assert.equal(empty.outputEmpty, true);
  const unknownUsage = normalizeHarnessResult({
    state: 'COMPLETED',
    output: 'ok',
    usage: { tokens: '', costUsd: '  ', source: '' },
  });
  assert.equal(unknownUsage.usage.tokens, null);
  assert.equal(unknownUsage.usage.costUsd, null);
  assert.equal(unknownUsage.usage.source, 'unknown');
});

test('B04：adapter.execute 强制走结果归一化，不让自定义适配器把取消包装成成功', async () => {
  const adapter = createHarnessAdapter({
    id: 'fake',
    detect: async () => true,
    capability: async () => ({ evidence: 'proven' }),
    auth: async () => ({ status: 'ready' }),
    prepare: async (prompt) => ({ prompt }),
    execute: async () => ({ state: 'CANCELLED', output: '', exitCode: null }),
    stream: () => {},
    cancel: async () => true,
    resume: async () => ({ resumed: true }),
    normalizeResult: (raw) => ({ ...raw, retainedNote: 'kept' }),
  });
  const result = await adapter.execute();
  assert.equal(result.state, 'CANCELLED');
  assert.equal(result.completion, 'cancelled');
  assert.equal(result.retainedNote, 'kept');
});
