/* P2-2 话题上下文管理：查看注入/截断状态、锁定关键轮次与固定约束、从某轮分叉重答。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildThreadTranscript,
  collectThreadSettings,
  mergeThreadHistory,
  planThreadContext,
  sanitizeThreadLocks,
  sanitizeThreadPins,
  threadTurnNumbers,
  trimThreadTranscript,
} from '../src/thread.js';
import { Orchestrator } from '../src/orchestrator.js';
import { Store } from '../src/store.js';
import { startServer } from '../src/server.js';

function tempDir(t, prefix = 'icolink-thread-ctx-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function tempStore(t) {
  const dir = tempDir(t, 'icolink-thread-ctx-store-');
  return new Store(path.join(dir, 'sessions.json'));
}

const makeHarness = (id, name) => ({
  id,
  name,
  monogram: name.slice(0, 2),
  detected: true,
  timeoutMs: 60_000,
});

function fakeConfig(harnesses, roots) {
  return {
    settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: roots },
    findHarness: (id) => harnesses.find((item) => item.id === id) || null,
    runtimeSecrets: () => ({}),
  };
}

const okStep = (harness, output) => ({
  state: 'COMPLETED',
  reason: 'ok',
  output: output ?? `${harness.name} 的产出`,
  exitCode: 0,
  durationMs: 5,
  error: '',
  truncated: false,
  stdinMode: false,
});

async function waitRun(store, id) {
  for (let i = 0; i < 600; i += 1) {
    const run = store.get(id);
    if (run && ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(run.state)) return run;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('运行没有在预期时间内结束');
}

test('sanitizeThreadLocks / sanitizeThreadPins：去重、排序、脱敏与硬上限', () => {
  assert.deepEqual(sanitizeThreadLocks([3, '2', 3, 0, -1, 99999, 'x', 2]), [2, 3]);
  const many = sanitizeThreadLocks(Array.from({ length: 80 }, (_, i) => i + 1));
  assert.equal(many.length, 50);
  assert.equal(many[0], 1);
  const pins = sanitizeThreadPins(['  固定中文输出  ', '固定中文输出', '', 'a'.repeat(900), 42]);
  assert.equal(pins.length, 2);
  assert.equal(pins[0], '固定中文输出');
  assert.ok(pins[1].length <= 400);
  assert.deepEqual(sanitizeThreadPins(Array.from({ length: 20 }, (_, i) => `约束-${i}`)).length, 8);
  assert.deepEqual(sanitizeThreadLocks('bad'), []);
  assert.deepEqual(sanitizeThreadPins({}), []);
});

test('planThreadContext：锁定旧轮次与固定约束优先保留，子任务/省略状态清晰', () => {
  const runs = [
    { id: 'run_a', turn: 1, prompt: '第一轮关键约束', synthesis: { output: '第一轮结论：必须保留这个约定' } },
    { id: 'run_b', turn: 2, prompt: '第二轮长内容', synthesis: { output: '第二轮'.repeat(200) } },
    { id: 'run_c', turn: 3, prompt: '第三轮长内容', synthesis: { output: '第三轮'.repeat(200) } },
  ];
  const plan = planThreadContext(runs, {
    maxChars: 600,
    perTurn: 320,
    locks: [1],
    pins: ['固定约束：全部用中文回答'],
  });
  assert.equal(plan.locks[0], 1);
  assert.equal(plan.pins[0], '固定约束：全部用中文回答');
  assert.match(plan.text, /固定约束/);
  assert.match(plan.text, /全部用中文回答/);
  assert.match(plan.text, /第 1 轮/);
  assert.match(plan.text, /第一轮结论/);
  assert.match(plan.text, /已锁定/);
  assert.ok(plan.text.length <= 600, `历史长度应受限，实际 ${plan.text.length}`);
  const first = plan.turns.find((item) => item.turn === 1);
  assert.equal(first.locked, true);
  assert.equal(first.injected, true);
  assert.ok(
    plan.turns.some((item) => item.injected === false),
    '总预算不足时应明确标出被省略的轮次',
  );
  assert.ok(plan.omittedTurns >= 1);
  assert.match(plan.note, /锁定/);
  // 默认无锁定/无固定约束时保持既有行为与形状。
  const plain = planThreadContext(runs);
  assert.equal(plain.locks.length, 0);
  assert.equal(plain.pins.length, 0);
  assert.ok(plain.text.indexOf('第一轮关键约束') < plain.text.indexOf('第三轮长内容'));
});

test('buildThreadTranscript + trimThreadTranscript：保留固定约束前缀与锁定轮次，并计入截断说明', () => {
  const runs = [
    { id: 'run_a', turn: 1, prompt: '锁定轮', synthesis: { output: '锁定回答' } },
    { id: 'run_b', turn: 2, prompt: '中间轮', synthesis: { output: '中间回答'.repeat(30) } },
    { id: 'run_c', turn: 3, prompt: '最新轮', synthesis: { output: '最新回答'.repeat(80) } },
  ];
  const history = buildThreadTranscript(runs, {
    maxChars: 500,
    perTurn: 160,
    locks: [1],
    pins: ['约束：不要删除文件'],
  });
  assert.match(history, /约束：不要删除文件/);
  assert.match(history, /锁定轮/);
  const trimmed = trimThreadTranscript(history, 180);
  assert.ok(trimmed.length <= 180, `裁剪后不应超过上限，实际 ${trimmed.length}`);
  assert.match(trimmed, /约束：不要删除文件/);
  assert.match(trimmed, /锁定轮/);
  assert.match(trimmed, /更早的 \d+ 轮对话因长度限制已省略/);
  // 小到连固定约束和一轮都放不下时返回空串，由调用方标注未注入。
  assert.equal(trimThreadTranscript(history, 20), '');
});

test('collectThreadSettings：跨轮次合并锁定轮次与固定约束', () => {
  const merged = collectThreadSettings([
    { threadLocks: [1], threadPins: ['约束 A'] },
    { threadLocks: [2, 1], threadPins: ['约束 B', '约束 A'] },
  ]);
  assert.deepEqual(merged.locks, [1, 2]);
  assert.deepEqual(merged.pins, ['约束 A', '约束 B']);
});

test('Store：threadLocks/threadPins/threadBase/forkedFrom 落盘读回不丢', (t) => {
  const store = tempStore(t);
  const run = store.createRun({ prompt: '第一轮', mode: 'broadcast', cwd: os.tmpdir(), harnessIds: ['a'] });
  store.updateRun(run.id, {
    threadLocks: [1, 3],
    threadPins: ['固定约束'],
    threadBase: '### 第 1 轮 · 用户\n旧历史',
    forkedFrom: { threadId: 'run_origin1', runId: 'run_origin2', turn: 2, copiedTurns: 1 },
  });
  store.persist();
  const reloaded = new Store(store.file);
  const back = reloaded.get(run.id);
  assert.deepEqual(back.threadLocks, [1, 3]);
  assert.deepEqual(back.threadPins, ['固定约束']);
  assert.match(back.threadBase, /旧历史/);
  assert.equal(back.forkedFrom.threadId, 'run_origin1');
  assert.equal(back.forkedFrom.copiedTurns, 1);
  // 非法的分叉来源被清洗掉。
  const bad = store.createRun({
    prompt: '坏字段',
    mode: 'broadcast',
    cwd: os.tmpdir(),
    harnessIds: ['a'],
    forkedFrom: { threadId: '../etc', runId: 'x', turn: -5 },
  });
  assert.equal(bad.forkedFrom, null);
});

test('多轮协作：锁定轮次与固定约束进入下一轮指令；分叉保留原话题并复制此前历史', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const prompts = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    execute: async ({ harness, prompt, onChunk }) => {
      prompts.push(prompt);
      const turn = /本轮用户消息（第 (\d+) 轮）/.exec(prompt)?.[1] || '';
      const output = prompt.includes('第二轮追问')
        ? '第二轮长回答'.repeat(160)
        : prompt.includes('第三轮追问')
          ? `第三轮答复${turn}`
          : prompt.includes('改写的第二轮')
            ? '分叉后的第二轮答复'
            : prompt.includes('分叉后的第三轮')
              ? '分叉后的第三轮答复'
              : '第一轮关键结论';
      onChunk?.(output);
      return okStep(harness, output);
    },
  });
  const first = await orchestrator.start({
    prompt: '第一轮问题',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: roots[0],
  });
  await waitRun(store, first.id);
  const secondStarted = await orchestrator.continueThread(first.id, { prompt: '第二轮追问' });
  await waitRun(store, secondStarted.id);
  // 把第 1 轮锁定、固定约束写在最新一轮上。
  store.updateRun(secondStarted.id, { threadLocks: [1], threadPins: ['固定约束：保持中文'] });
  const beforeThird = prompts.length;
  const thirdStarted = await orchestrator.continueThread(secondStarted.id, { prompt: '第三轮追问' });
  await waitRun(store, thirdStarted.id);
  const thirdPrompt = prompts.slice(beforeThird).join('\n');
  assert.match(thirdPrompt, /固定约束：保持中文/);
  assert.match(thirdPrompt, /第 1 轮/);
  assert.match(thirdPrompt, /第一轮关键结论/);
  assert.match(thirdPrompt, /已锁定/);

  // 从第 2 轮分叉：新话题、新 id、复制第 1 轮历史、允许改写第 2 轮重发。
  const beforeFork = prompts.length;
  const forkRun = await orchestrator.forkThread(secondStarted.id, {
    turn: 2,
    prompt: '改写的第二轮',
  });
  assert.notEqual(forkRun.threadId, first.id, '分叉必须开新话题，不能改写原话题');
  assert.equal(forkRun.threadId, forkRun.id);
  assert.equal(forkRun.turn, 2);
  assert.equal(forkRun.prompt, '改写的第二轮');
  assert.equal(forkRun.forkedFrom.threadId, first.id);
  assert.equal(forkRun.forkedFrom.turn, 2);
  assert.equal(forkRun.forkedFrom.copiedTurns, 1);
  await waitRun(store, forkRun.id);
  const forkPrompt = prompts.slice(beforeFork).join('\n');
  assert.match(forkPrompt, /第一轮问题/);
  assert.match(forkPrompt, /第一轮关键结论/);
  assert.match(forkPrompt, /改写的第二轮/);
  assert.equal(forkPrompt.includes('第二轮追问'), false, '分叉不应把被替换轮次带进上下文');
  // 原话题保持不变。
  assert.deepEqual(
    store.runsOfThread(first.id).map((item) => item.turn),
    [1, 2, 3],
  );
  // 在分叉话题里继续追问：复制来的历史（threadBase）仍会保留。
  const beforeNext = prompts.length;
  const forkNext = await orchestrator.continueThread(forkRun.id, { prompt: '分叉后的第三轮' });
  assert.equal(forkNext.threadId, forkRun.id);
  assert.equal(forkNext.turn, 3);
  await waitRun(store, forkNext.id);
  const forkNextPrompt = prompts.slice(beforeNext).join('\n');
  assert.match(forkNextPrompt, /第一轮关键结论/);
  assert.match(forkNextPrompt, /分叉后的第二轮答复/);
  assert.match(forkNextPrompt, /分叉后的第三轮/);
  const originalRuns = store.runsOfThread(first.id);
  assert.equal(originalRuns.find((item) => item.turn === 2).prompt, '第二轮追问');
});

test('HTTP：/context 预览与保存锁定/约束，/fork 从指定轮分叉', async (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const first = store.createRun({
    prompt: '第一轮问题',
    mode: 'broadcast',
    cwd: dir,
    harnessIds: ['a'],
    threadId: 'run_thread01',
    turn: 1,
  });
  const step = store.addStep(first.id, { harnessId: 'a', name: '甲' });
  store.appendOutput(first.id, step.id, '第一轮回答');
  store.finishRun(first.id, 'COMPLETED', '', 'ok');
  const second = store.createRun({
    prompt: '第二轮问题',
    mode: 'broadcast',
    cwd: dir,
    harnessIds: ['a'],
    threadId: 'run_thread01',
    turn: 2,
    continuedFrom: first.id,
  });
  const step2 = store.addStep(second.id, { harnessId: 'a', name: '甲' });
  store.appendOutput(second.id, step2.id, '第二轮回答');
  store.finishRun(second.id, 'COMPLETED', '', 'ok');

  let forkCalls = [];
  const core = {
    store,
    config: { settings: { workspaceRoots: [dir] }, listHarnessesAsync: async () => [] },
    orchestrator: {
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
      forkThread: async (runId, input) => {
        forkCalls.push({ runId, input });
        const origin = store.get(runId);
        const created = store.createRun({
          prompt: input.prompt,
          mode: origin.mode,
          cwd: origin.cwd,
          harnessIds: origin.harnessIds,
          turn: input.turn,
          forkedFrom: {
            threadId: first.threadId,
            runId: origin.id,
            turn: input.turn,
            copiedTurns: input.turn - 1,
          },
        });
        store.finishRun(created.id, 'COMPLETED', '', 'ok');
        return store.get(created.id);
      },
    },
  };
  const token = 'thread-ctx-token-0123456789';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const auth = { Authorization: `Bearer ${token}` };
  const base = `http://127.0.0.1:${server.port}`;

  const preview = await fetch(`${base}/api/runs/${second.id}/context`, { headers: auth });
  assert.equal(preview.status, 200);
  const previewBody = await preview.json();
  assert.equal(previewBody.threadId, first.threadId);
  assert.equal(previewBody.context.turns.length, 2);
  assert.equal(previewBody.context.turns[0].injected, true);
  assert.deepEqual(previewBody.locks, []);
  assert.deepEqual(previewBody.pins, []);

  const saved = await fetch(`${base}/api/runs/${second.id}/context`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ locks: [1], pins: ['固定约束：不要删文件'] }),
  });
  assert.equal(saved.status, 200);
  const savedBody = await saved.json();
  assert.deepEqual(savedBody.locks, [1]);
  assert.deepEqual(savedBody.pins, ['固定约束：不要删文件']);
  assert.match(savedBody.context.text, /固定约束：不要删文件/);
  assert.match(savedBody.context.text, /已锁定/);
  assert.deepEqual(store.get(second.id).threadLocks, [1]);
  assert.deepEqual(store.get(second.id).threadPins, ['固定约束：不要删文件']);

  const badLock = await fetch(`${base}/api/runs/${second.id}/context`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ locks: [9], pins: [] }),
  });
  assert.equal(badLock.status, 400);
  assert.equal((await badLock.json()).code, 'thread_lock_turn_missing');

  const badBody = await fetch(`${base}/api/runs/${second.id}/context`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ locks: '1', pins: [] }),
  });
  assert.equal(badBody.status, 400);
  assert.equal((await badBody.json()).code, 'thread_context_invalid');

  const forkRes = await fetch(`${base}/api/runs/${second.id}/fork`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn: 2, prompt: '改写后重发' }),
  });
  assert.equal(forkRes.status, 201);
  const forkBody = await forkRes.json();
  assert.equal(forkBody.run.prompt, '改写后重发');
  assert.equal(forkBody.fork.threadId, first.threadId);
  assert.equal(forkCalls.length, 1);
  assert.equal(forkCalls[0].input.turn, 2);
  assert.equal(forkCalls[0].input.prompt, '改写后重发');

  const badFork = await fetch(`${base}/api/runs/${second.id}/fork`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ turn: 0 }),
  });
  assert.equal(badFork.status, 400);

  // 分叉话题：publicRun 暴露 forkedFrom；上下文预览包含继承的冻结历史轮次；可锁定基础轮次。
  const forked = store.createRun({
    prompt: '分叉轮问题',
    mode: 'broadcast',
    cwd: dir,
    harnessIds: ['a'],
    turn: 2,
    threadBase: buildThreadTranscript([first]),
    forkedFrom: { threadId: first.threadId, runId: second.id, turn: 2, copiedTurns: 1 },
  });
  store.finishRun(forked.id, 'COMPLETED', '', 'ok');
  const runRes = await fetch(`${base}/api/runs/${forked.id}`, { headers: auth });
  assert.equal(runRes.status, 200);
  const runBody = await runRes.json();
  assert.equal(runBody.run.forkedFrom.threadId, first.threadId);
  const forkCtx = await fetch(`${base}/api/runs/${forked.id}/context`, { headers: auth });
  const forkCtxBody = await forkCtx.json();
  assert.ok(forkCtxBody.context.turns.some((item) => item.turn === 1 && item.base === true));
  assert.equal(forkCtxBody.context.baseIncluded, true);
  assert.match(forkCtxBody.context.text, /第一轮回答/);
  const lockBase = await fetch(`${base}/api/runs/${forked.id}/context`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ locks: [1], pins: [] }),
  });
  assert.equal(lockBase.status, 200);
  assert.deepEqual((await lockBase.json()).locks, [1]);
});

test('mergeThreadHistory：无固定约束前缀时冻结历史仍排在当前轮次之前', () => {
  const frozen = buildThreadTranscript([
    { id: 'run_a', turn: 1, prompt: '旧问题', synthesis: { output: '旧回答' } },
  ]);
  const own = buildThreadTranscript([
    { id: 'run_b', turn: 2, prompt: '新问题', synthesis: { output: '新回答' } },
  ]);
  const merged = mergeThreadHistory(frozen, own);
  assert.ok(merged.indexOf('旧问题') < merged.indexOf('新问题'), '旧历史应在新轮次之前');
  assert.ok(merged.indexOf('旧回答') < merged.indexOf('新回答'));
  const withPins = mergeThreadHistory(frozen, `## 固定约束（用户锁定）\n- 必须中文\n\n${own}`);
  assert.ok(withPins.indexOf('固定约束') < withPins.indexOf('旧问题'));
  assert.ok(withPins.indexOf('旧问题') < withPins.indexOf('新问题'));
});

test('无固定约束的分叉继续追问：历史顺序正确，二次分叉保留继承历史且上下文可预览基础轮次', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('a', '甲')];
  const prompts = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    execute: async ({ harness, prompt, onChunk }) => {
      prompts.push(prompt);
      const output = prompt.includes('二次改写')
        ? '二次分叉回答'
        : prompt.includes('无约束改写')
          ? '分叉后第二轮回答'
          : '第一轮无约束结论';
      onChunk?.(output);
      return okStep(harness, output);
    },
  });
  const first = await orchestrator.start({
    prompt: '第一轮无约束问题',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: roots[0],
  });
  await waitRun(store, first.id);
  const second = await orchestrator.continueThread(first.id, { prompt: '第二轮问题' });
  await waitRun(store, second.id);

  const beforeFork = prompts.length;
  const forkRun = await orchestrator.forkThread(second.id, { turn: 2, prompt: '无约束改写' });
  assert.equal(forkRun.threadPins.length, 0);
  await waitRun(store, forkRun.id);
  const forkPrompt = prompts.slice(beforeFork).join('\n');
  assert.ok(forkPrompt.indexOf('第一轮无约束问题') < forkPrompt.indexOf('无约束改写'));

  const beforeNext = prompts.length;
  const nextRun = await orchestrator.continueThread(forkRun.id, { prompt: '分叉之后的追问' });
  await waitRun(store, nextRun.id);
  const nextPrompt = prompts.slice(beforeNext).join('\n');
  assert.ok(nextPrompt.indexOf('第一轮无约束结论') < nextPrompt.indexOf('无约束改写'));
  assert.ok(nextPrompt.indexOf('无约束改写') < nextPrompt.indexOf('分叉之后的追问'));

  // 二次分叉：从分叉话题的第 2 轮再分叉，必须继承冻结的第 1 轮历史。
  const beforeNested = prompts.length;
  const nested = await orchestrator.forkThread(forkRun.id, { turn: 2, prompt: '二次改写' });
  await waitRun(store, nested.id);
  const nestedPrompt = prompts.slice(beforeNested).join('\n');
  assert.match(nestedPrompt, /第一轮无约束结论/);
  assert.match(nestedPrompt, /二次改写/);
  assert.equal(nestedPrompt.includes('分叉后第二轮回答'), false, '不应把被替换的旧分叉轮次带进来');
  const nestedCtx = planThreadContext(store.runsOfThread(nested.id));
  assert.equal(nestedCtx.baseIncluded, true);
  assert.ok(nestedCtx.turns.some((item) => item.turn === 1 && item.base === true && item.injected));
  assert.ok(threadTurnNumbers(store.runsOfThread(nested.id)).includes(1));
});

test('磁盘旧轮次：内存缓存恢复后 context 保存与 fork 仍然真正落盘并可用', async (t) => {
  const store = tempStore(t);
  const dir = path.dirname(store.file);
  const root = os.tmpdir();
  const first = store.createRun({ prompt: '旧话题第一轮', mode: 'broadcast', cwd: root, harnessIds: ['a'] });
  const s1 = store.addStep(first.id, { harnessId: 'a', name: '甲' });
  store.appendOutput(first.id, s1.id, '旧话题第一轮回答');
  store.finishRun(first.id, 'COMPLETED', '', 'ok');
  const second = store.createRun({
    prompt: '旧话题第二轮',
    mode: 'broadcast',
    cwd: root,
    harnessIds: ['a'],
    threadId: first.id,
    turn: 2,
    continuedFrom: first.id,
  });
  const s2 = store.addStep(second.id, { harnessId: 'a', name: '甲' });
  store.appendOutput(second.id, s2.id, '旧话题第二轮回答');
  store.finishRun(second.id, 'COMPLETED', '', 'ok');
  store.persist();
  // 模拟重启/缓存淘汰：内存里一条都没有，只剩磁盘记录。
  store.runs.clear();
  const saved = store.setThreadContext(second.id, { locks: [1], pins: ['旧话题约束'] });
  assert.equal(saved.ok, true);
  assert.ok(saved.updated.includes(second.id));
  const reloaded = new Store(store.file);
  assert.deepEqual(reloaded.get(second.id).threadLocks, [1]);
  assert.deepEqual(reloaded.get(second.id).threadPins, ['旧话题约束']);

  store.runs.clear();
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig([makeHarness('a', '甲')], [root]),
    board: null,
    execute: async ({ harness, onChunk }) => {
      onChunk?.('磁盘分叉回答');
      return okStep(harness, '磁盘分叉回答');
    },
  });
  const forkRun = await orchestrator.forkThread(second.id, { turn: 2, prompt: '磁盘分叉改写' });
  assert.equal(forkRun.forkedFrom.threadId, first.id);
  assert.equal((await waitRun(store, forkRun.id)).state, 'COMPLETED');
  assert.equal(dir.length > 0, true);
});
