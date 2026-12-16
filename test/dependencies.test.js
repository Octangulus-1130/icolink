/**
 * 等待依赖运行的单元测试（Batch 5）。
 *
 * 这段的四种结局以前只能靠跑两次真实运行来观察：正常结束、依赖失败、
 * 依赖记录消失、本次运行被提前收尾。用假 store 可以直接钉住。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { awaitDependencies } from '../src/orchestrator/dependencies.js';
import { STATES } from '../src/status.js';

function fakeStore({ self = { id: 'r1', state: STATES.RUNNING }, deps = {} } = {}) {
  const runs = new Map([['r1', self]]);
  for (const [id, run] of Object.entries(deps)) runs.set(id, run);
  const notes = [];
  const parts = [];
  return {
    notes,
    parts,
    get: (id) => runs.get(id) || null,
    peekRun: (id) => runs.get(id) || null,
    ensureRun: () => null,
    updateRun: (id, patch) => {
      if (patch.note) notes.push(patch.note);
      if (patch.noteParts) parts.push(...patch.noteParts);
      const current = runs.get(id);
      if (current) runs.set(id, { ...current, ...patch });
    },
    set: (id, run) => runs.set(id, run),
  };
}

test('依赖：立刻完成的依赖直接通过，并留下两条说明', async () => {
  const store = fakeStore({ deps: { d1: { id: 'd1', state: STATES.COMPLETED } } });
  await awaitDependencies({ runId: 'r1', dependsOn: [{ runId: 'd1' }], store });
  assert.match(store.notes[0], /等待 1 个依赖/);
  assert.match(store.notes.at(-1), /依赖运行已完成/);
  assert.equal(store.parts[0].code, 'dependencies_waiting');
  assert.deepEqual(store.parts[0].params, { count: 1, ids: ['d1'] });
});

test('依赖：依赖失败就抛 dependency_failed，不静默照跑', async () => {
  const store = fakeStore({ deps: { d1: { id: 'd1', state: STATES.FAILED } } });
  await assert.rejects(
    () => awaitDependencies({ runId: 'r1', dependsOn: [{ runId: 'd1' }], store }),
    (error) => error.code === 'dependency_failed',
  );
});

test('依赖：依赖记录不见了就抛 dependency_missing', async () => {
  const store = fakeStore();
  await assert.rejects(
    () => awaitDependencies({ runId: 'r1', dependsOn: [{ runId: 'gone' }], store }),
    (error) => error.code === 'dependency_missing',
  );
});

test('依赖：本次运行被提前收尾时停止等待', async () => {
  const store = fakeStore({
    self: { id: 'r1', state: STATES.CANCELLED },
    deps: { d1: { id: 'd1', state: STATES.RUNNING } },
  });
  await assert.rejects(
    () => awaitDependencies({ runId: 'r1', dependsOn: [{ runId: 'd1' }], store }),
    (error) => error.code === 'dependency_cancelled',
  );
});

test('依赖：轮询到依赖结束（先 RUNNING 后 COMPLETED）', async () => {
  const store = fakeStore({ deps: { d1: { id: 'd1', state: STATES.RUNNING } } });
  const pending = awaitDependencies({ runId: 'r1', dependsOn: [{ runId: 'd1' }], store });
  // 250ms 轮询一次：稍等之后把依赖置为完成，等待应自然结束。
  setTimeout(() => store.set('d1', { id: 'd1', state: STATES.COMPLETED }), 300);
  await pending;
  assert.match(store.notes.at(-1), /依赖运行已完成/);
});
