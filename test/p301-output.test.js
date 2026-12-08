/* P-301 输出持久化的完整性（v1.3 验收报告留下的明确差异）。
 *
 * 以前：内存里单步留 2 MB，落盘却只留 6000 字符。于是「会话记录完整保存」
 * 只对结构成立——界面刷新、续跑、导出、统计全部读盘，看到的都是截断版。
 * 现在内存与磁盘共用 MAX_STEP_OUTPUT；总量仍由 64 MiB 与保留策略约束。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { MAX_STEP_OUTPUT, Store } from '../src/store.js';

function tempStore(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-p301-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sessions.json');
  return { dir, file, store: new Store(file) };
}

function makeRun(store) {
  const run = store.createRun({
    prompt: '写一份长报告', mode: 'broadcast', harnessIds: ['a'], cwd: os.tmpdir(),
  });
  const step = store.addStep(run.id, { harnessId: 'a', name: '甲' });
  return { runId: run.id, stepId: step.id };
}

test('P-301 长输出完整落盘：不再被截到 6000 字符', (t) => {
  const { file, store } = tempStore(t);
  const { runId, stepId } = makeRun(store);
  const long = '字'.repeat(50_000);
  store.appendOutput(runId, stepId, long);
  store.persist();

  const reloaded = new Store(file);
  const output = reloaded.get(runId).steps[0].output;
  assert.equal(output.length, 50_000, '盘上必须是完整正文，而不是 6000 字符的截断');
  assert.equal(output, long);
});

test('P-301 落盘上限与内存上限一致，超出时两边都停在 MAX_STEP_OUTPUT', (t) => {
  const { file, store } = tempStore(t);
  const { runId, stepId } = makeRun(store);

  // 分块写入，模拟流式输出：每块 1 MB，写三次 = 3 MB，超过 2 MB 上限。
  const chunk = 'x'.repeat(1024 * 1024);
  for (let i = 0; i < 3; i += 1) store.appendOutput(runId, stepId, chunk);

  const inMemory = store.get(runId).steps[0].output.length;
  assert.equal(inMemory, MAX_STEP_OUTPUT, '内存里按上限截断');

  store.persist();
  const reloaded = new Store(file);
  assert.equal(
    reloaded.get(runId).steps[0].output.length,
    MAX_STEP_OUTPUT,
    '盘上也按同一个上限截断，不能比内存更短',
  );
});

test('P-301 汇总输出同样完整落盘，且内存有上限', (t) => {
  const { file, store } = tempStore(t);
  const { runId } = makeRun(store);
  store.setSynthesis(runId, { harnessId: 'a', name: '甲', monogram: '甲' });

  const long = '结'.repeat(30_000);
  store.appendSynthesis(runId, long);
  store.persist();

  const reloaded = new Store(file);
  assert.equal(reloaded.get(runId).synthesis.output.length, 30_000, '汇总不该被截成 6000 字符');

  // 内存侧的上限：写超 2 MB 之后仍停在 MAX_STEP_OUTPUT。
  const big = 'y'.repeat(MAX_STEP_OUTPUT);
  store.appendSynthesis(runId, big);
  assert.equal(store.get(runId).synthesis.output.length, MAX_STEP_OUTPUT);
});

test('P-301 落盘上限是导出常量，界面/文档引用同一份', () => {
  assert.equal(typeof MAX_STEP_OUTPUT, 'number');
  assert.equal(MAX_STEP_OUTPUT, 2_000_000);
});
