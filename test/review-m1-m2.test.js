/**
 * B-01/B-02 review M1/M2 regressions: task source artifact metadata and
 * cancellation while awaiting citation validation.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { Orchestrator } from '../src/orchestrator.js';
import { createSynthesisAttempt } from '../src/orchestrator/synthesis-attempt.js';
import { Store } from '../src/store.js';
import { publicRun } from '../src/store/public-shape.js';

const OK_STEP = {
  state: 'COMPLETED',
  reason: 'ok',
  output: 'ok',
  exitCode: 0,
  durationMs: 3,
  error: '',
  truncated: false,
  stdinMode: true,
};

function tempDir(t, prefix = 'icolink-review-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function tempStore(t) {
  const file = path.join(os.tmpdir(), `icolink-review-${randomUUID()}.json`);
  t.after(() => {
    try {
      fs.unlinkSync(file);
    } catch {
      /* may not have persisted */
    }
    try {
      fs.rmSync(`${file}.runs`, { recursive: true, force: true });
    } catch {
      /* may not exist */
    }
  });
  return new Store(file);
}

function harness(id, name) {
  return { id, name, monogram: id.slice(0, 1), detected: true, timeoutMs: 60_000 };
}

function fakeConfig(harnesses, roots, extra = {}) {
  return {
    settings: {
      maxConcurrent: 2,
      defaultTimeoutMs: 60_000,
      workspaceRoots: roots,
      citationPolicy: 'warn',
      ...extra,
    },
    findHarness: (id) => harnesses.find((item) => item.id === id) || null,
    runtimeSecrets: () => ({}),
    capabilityProfiles: () => ({}),
  };
}

async function waitRun(store, id, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = store.get(id);
    if (run && ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(run.state)) return run;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('run did not finish in time');
}

test('复审 M1：来源索引保留任务产物元数据，截断到 6 条时计数与 truncated 一致', async (t) => {
  const store = tempStore(t);
  const dir = tempDir(t);
  const harnesses = [harness('lead', '主管'), harness('a', '甲')];
  const files = Array.from({ length: 8 }, (_, index) => `产出${index + 1}.txt`);

  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, [dir]),
    board: null,
    execute: async ({ harness: current, prompt }) => {
      if (current.id === 'lead' && prompt.includes('汇总者')) {
        return { ...OK_STEP, output: '结论：见 [t1]' };
      }
      if (current.id === 'lead' && prompt.includes('拆解')) {
        return {
          ...OK_STEP,
          output: JSON.stringify({
            tasks: [{ id: 't1', description: '写文件', assignedHarness: 'a' }],
          }),
        };
      }
      for (const file of files) fs.writeFileSync(path.join(dir, file), `内容 ${file}`);
      return { ...OK_STEP, output: '写完了' };
    },
  });

  const started = await orchestrator.start({
    prompt: '整体任务',
    harnessIds: ['lead', 'a'],
    mode: 'lead',
    synthesize: true,
    cwd: dir,
  });
  const done = await waitRun(store, started.id);
  assert.equal(done.state, 'COMPLETED', done.note);

  const task = done.graph.tasks.find((item) => item.id === 't1');
  assert.ok(task, '任务图应有 t1');
  assert.equal(task.provenance.artifactCount, 8);
  assert.equal(task.provenance.artifacts.length, 8);
  assert.equal(task.provenance.artifactsTruncated, false);

  const source = (done.sources || []).find((item) => item.type === 'task' && item.id === 't1');
  assert.ok(source, '来源索引应包含 t1');
  assert.equal(source.artifacts.length, 6, '来源索引展示列表上限 6 条');
  assert.deepEqual(source.artifacts, files.slice(0, 6).sort());
  assert.equal(source.artifactCount, 8, '截断列表不能把来源误报成 6 个产物');
  assert.equal(source.artifactsTruncated, true);
  assert.equal(source.runId, done.id);

  const pub = publicRun(done);
  const pubSource = pub.sources.find((item) => item.type === 'task' && item.id === 't1');
  assert.equal(pubSource.artifactCount, 8);
  assert.equal(pubSource.artifactsTruncated, true);
  assert.equal(pubSource.artifacts.length, 6);

  const taskCite = (done.citations || []).find((item) => item.type === 'task' && item.id === 't1');
  assert.ok(taskCite);
  assert.equal(taskCite.valid, true, taskCite.reason);
});

test('复审 M2：汇总在 await citationsFor 期间取消，不覆盖状态/备注/总结论', async (t) => {
  const store = tempStore(t);
  const run = store.createRun({
    prompt: '整体任务',
    mode: 'broadcast',
    harnessIds: ['lead'],
    cwd: process.cwd(),
  });
  store.updateRun(run.id, { state: 'RUNNING' });
  const synthesis = store.setSynthesis(run.id, {
    harnessId: 'lead',
    name: '主管',
    monogram: '主',
    attempt: 1,
  });
  assert.ok(synthesis);

  let releaseCitations;
  const gate = new Promise((resolve) => {
    releaseCitations = resolve;
  });
  let enteredResolve;
  const entered = new Promise((resolve) => {
    enteredResolve = resolve;
  });
  const boardMarks = [];
  const attempt = createSynthesisAttempt({
    store,
    board: {
      declare: () => {},
      markStatus: (runId, id, status) => boardMarks.push([runId, id, status]),
      append: () => {},
    },
    controllers: () => new Set(),
    acquireSlots: async () => () => {},
    execute: async () => ({ ...OK_STEP, output: '结论：编造 [M9]' }),
    effectiveHarness: (author) => author,
    envFor: () => ({}),
    secretsFor: () => ({}),
    verifyCrossProject: () => {},
    citationsFor: async () => {
      enteredResolve();
      await gate;
      return [{ type: 'material', id: 'M9', raw: '[M9]', valid: false, status: 'invalid', reason: '编造' }];
    },
    materials: () => [{ id: 'M1', text: '材料正文' }],
    sandboxPolicy: () => null,
    limitsPolicy: () => null,
    settings: { citationPolicy: 'warn', defaultTimeoutMs: 60_000 },
    cwdGuard: () => {},
  });

  const pending = attempt({
    runId: run.id,
    author: { id: 'lead', name: '主管', monogram: '主' },
    usable: [],
    task: '整体任务',
    attempt: 1,
    sources: [],
  });
  await entered;
  // 引用校验挂起期间用户取消。
  store.updateRun(run.id, {
    cancelled: true,
    state: 'CANCELLED',
    note: '已停止',
    reason: 'cancel_requested',
  });
  releaseCitations();
  const result = await pending;

  assert.equal(result.state, 'CANCELLED');
  const after = store.get(run.id);
  assert.equal(after.state, 'CANCELLED', '取消状态不得被汇总迟到结果覆盖');
  assert.equal(after.cancelled, true);
  assert.equal(after.note, '已停止', '取消备注不得被引用提示覆盖');
  assert.equal(after.citations, null, '取消后不应写入过期引用');
  assert.equal(after.synthesis.state, 'CANCELLED');
  assert.notEqual(after.synthesis.state, 'COMPLETED');
  assert.equal(boardMarks.at(-1)?.[2], 'cancelled');
  assert.equal(boardMarks.includes('ok'), false);
});

test('复审 M2 非取消终态：运行已超时结束时汇总不能记成用户取消', async (t) => {
  const store = tempStore(t);
  const run = store.createRun({
    prompt: '整体任务',
    mode: 'broadcast',
    harnessIds: ['lead'],
    cwd: process.cwd(),
  });
  store.updateRun(run.id, { state: 'RUNNING' });
  const synthesis = store.setSynthesis(run.id, {
    harnessId: 'lead',
    name: '主管',
    monogram: '主',
    attempt: 1,
  });
  assert.ok(synthesis);
  let releaseCitations;
  const gate = new Promise((resolve) => {
    releaseCitations = resolve;
  });
  let enteredResolve;
  const entered = new Promise((resolve) => {
    enteredResolve = resolve;
  });
  const boardMarks = [];
  const attempt = createSynthesisAttempt({
    store,
    board: {
      declare: () => {},
      markStatus: (runId, id, status) => boardMarks.push([runId, id, status]),
      append: () => {},
    },
    controllers: () => new Set(),
    acquireSlots: async () => () => {},
    execute: async () => ({ ...OK_STEP, output: '结论 [M1:1]' }),
    effectiveHarness: (author) => author,
    envFor: () => ({}),
    secretsFor: () => ({}),
    verifyCrossProject: () => {},
    citationsFor: async () => {
      enteredResolve();
      await gate;
      return [{ type: 'material', id: 'M1', raw: '[M1:1]', valid: true, status: 'valid' }];
    },
    materials: () => [{ id: 'M1', text: '材料正文' }],
    sandboxPolicy: () => null,
    limitsPolicy: () => null,
    settings: { citationPolicy: 'warn', defaultTimeoutMs: 60_000 },
    cwdGuard: () => {},
  });
  const pending = attempt({
    runId: run.id,
    author: { id: 'lead', name: '主管', monogram: '主' },
    usable: [],
    task: '整体任务',
    attempt: 1,
    sources: [],
  });
  await entered;
  // 引用校验挂起期间运行进入 TIMED_OUT（非用户取消）。
  store.updateRun(run.id, {
    state: 'TIMED_OUT',
    reason: 'timeout',
    note: '运行已超时',
    cancelled: false,
  });
  releaseCitations();
  const result = await pending;

  assert.equal(result.state, 'TIMED_OUT');
  assert.notEqual(result.reason, 'cancelled_by_user');
  const after = store.get(run.id);
  assert.equal(after.state, 'TIMED_OUT', '非取消终态不得被覆盖');
  assert.equal(after.cancelled, false);
  assert.equal(after.note, '运行已超时');
  assert.equal(after.citations, null, '终态后不应写入迟到引用');
  assert.equal(after.synthesis.state, 'TIMED_OUT');
  assert.notEqual(after.synthesis.reason, 'cancelled_by_user', '非取消终态不能记为用户取消');
  assert.notEqual(after.synthesis.error, '已取消');
  assert.equal(boardMarks.at(-1)?.[2], 'timed_out');
  assert.equal(boardMarks.includes('cancelled'), false);
});
