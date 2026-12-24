/**
 * 工作空间归属、会话归档/删除、用量解析与统计热力图。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Store, publicRun } from '../src/store.js';
import { RunBudget } from '../src/budget.js';
import { buildStats } from '../src/stats.js';
import { buildInvocation, modelPatchIndex } from '../src/runner.js';
import { createDshJsonParser, createStreamParser } from '../src/parsers.js';
import { PRESETS } from '../src/registry.js';

function tmpDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-ws-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function makeStore(dir) {
  return new Store(path.join(dir, 'sessions.json'), { maxRuns: 20 });
}

test('工作空间：显式空串归无归属，缺省回退 cwd，摘要与持久化都保留', (t) => {
  const dir = tmpDir(t);
  const store = makeStore(dir);
  const a = store.createRun({ prompt: 'A', mode: 'broadcast', cwd: dir, harnessIds: ['workbuddy'] });
  const unassigned = store.createRun({
    prompt: 'B',
    mode: 'broadcast',
    cwd: dir,
    workspace: '',
    harnessIds: ['workbuddy'],
  });
  const legacy = store.createRun({ prompt: 'C', mode: 'broadcast', cwd: dir, harnessIds: ['workbuddy'] });
  delete legacy.workspace;
  store.persist();

  const list = store.list(20);
  assert.equal(list.find((r) => r.id === a.id).workspace, dir);
  assert.equal(list.find((r) => r.id === unassigned.id).workspace, '');
  assert.equal(publicRun(store.get(a.id)).workspace, dir);
  assert.equal(publicRun(store.get(unassigned.id)).workspace, '');
  // 旧记录缺 workspace：公开形状回退到 cwd，而不是变成无归属。
  assert.equal(publicRun(legacy).workspace, dir);

  const reopened = makeStore(dir);
  assert.equal(reopened.get(unassigned.id).workspace, '');
  assert.equal(reopened.list(20).find((r) => r.id === unassigned.id).workspace, '');
});

test('会话归档：归档/取消归档覆盖整个话题，摘要带 archivedAt', (t) => {
  const dir = tmpDir(t);
  const store = makeStore(dir);
  const first = store.createRun({ prompt: '第一轮', mode: 'broadcast', cwd: dir, harnessIds: ['workbuddy'] });
  const second = store.createRun({
    prompt: '第二轮',
    mode: 'broadcast',
    cwd: dir,
    harnessIds: ['workbuddy'],
    threadId: first.id,
    turn: 2,
  });
  for (const id of [first.id, second.id]) store.updateRun(id, { state: 'COMPLETED' });

  const archived = store.setThreadArchived(second.id, true);
  assert.equal(archived.length, 2);
  assert.ok(store.get(first.id).archivedAt);
  assert.ok(store.get(second.id).archivedAt);
  const summary = store.list(20).find((r) => r.id === second.id);
  assert.ok(summary.archivedAt, '摘要行要带上归档标记，侧栏才能折叠');

  store.setThreadArchived(first.id, false);
  assert.equal(store.get(first.id).archivedAt, null);
  assert.equal(store.list(20).find((r) => r.id === second.id).archivedAt, null);
});

test('会话删除：删掉整个话题的磁盘与索引；运行中的话题拒绝删除', (t) => {
  const dir = tmpDir(t);
  const store = makeStore(dir);
  const first = store.createRun({ prompt: '第一轮', mode: 'broadcast', cwd: dir, harnessIds: ['workbuddy'] });
  const second = store.createRun({
    prompt: '第二轮',
    mode: 'broadcast',
    cwd: dir,
    harnessIds: ['workbuddy'],
    threadId: first.id,
    turn: 2,
  });
  const other = store.createRun({ prompt: '另一条', mode: 'broadcast', cwd: dir, harnessIds: ['workbuddy'] });
  store.updateRun(second.id, { state: 'COMPLETED' });
  store.updateRun(other.id, { state: 'COMPLETED' });

  // 话题里还有第一轮没结束：整体拒绝，一条都不能删。
  const busy = store.deleteThread(second.id);
  assert.equal(busy.busy.length, 1);
  assert.equal(store.get(first.id) !== null, true);

  store.updateRun(first.id, { state: 'COMPLETED' });
  const removed = store.deleteThread(second.id);
  assert.deepEqual(removed.removed.sort(), [first.id, second.id].sort());
  assert.equal(store.get(first.id), null);
  assert.equal(store.get(second.id), null);
  assert.equal(store.get(other.id) !== null, true, '别的会话不受影响');

  const files = fs.readdirSync(path.join(dir, 'runs'));
  assert.equal(
    files.some((name) => name.includes(first.id)),
    false,
  );
  assert.equal(
    files.some((name) => name.includes(second.id)),
    false,
  );
  assert.equal(
    files.some((name) => name.includes(other.id)),
    true,
  );
  const reopened = makeStore(dir);
  assert.equal(reopened.get(first.id), null);
  assert.equal(reopened.get(other.id) !== null, true);
  assert.equal(
    reopened.list(20).some((r) => r.id === second.id),
    false,
  );
});

test('用量：addUsage 累加实测值，null 的一份不把已有数据清零', () => {
  const budget = new RunBudget({ limits: {} });
  budget.addUsage({ tokens: 120, costUsd: 0.002, source: 'measured' });
  budget.addUsage({ tokens: 80, costUsd: null, source: 'measured' });
  budget.addUsage({ tokens: null, costUsd: null, source: 'unknown' });
  const snap = budget.toJSON();
  assert.equal(snap.tokens.value, 200);
  assert.equal(snap.tokens.source, 'measured');
  assert.equal(snap.cost.value, 0.002);
  assert.equal(snap.cost.source, 'measured');
  const rows = snap.usage.filter((row) => row.key === 'maxTokens');
  assert.equal(rows[0].used, 200);
  assert.equal(rows[0].text, '200');
});

test('DSH --json 解析：thinking/text 分流，step_end usage 累加，final 仅兜底', () => {
  const usage = [];
  const parser = createDshJsonParser({ onUsage: (u) => usage.push(u) });
  const lines = [
    JSON.stringify({ type: 'session', sessionId: 's1' }),
    JSON.stringify({ type: 'thinking', text: '先想一想' }),
    JSON.stringify({ type: 'text', text: '第一段回答' }),
    JSON.stringify({
      type: 'status',
      phase: 'step_end',
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, totalTokens: 150 },
    }),
    JSON.stringify({ type: 'text', text: '第二段回答' }),
    JSON.stringify({
      type: 'status',
      phase: 'step_end',
      usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 },
    }),
    JSON.stringify({ type: 'final', text: '重复的最终回答' }),
  ];
  const out = [];
  for (const line of lines) out.push(...parser.push(`${line}\n`));
  assert.deepEqual(out, [
    { stream: 'think', text: '先想一想' },
    { stream: 'out', text: '第一段回答\n' },
    { stream: 'out', text: '第二段回答\n' },
  ]);
  assert.equal(usage.at(-1).tokens, 210);
  assert.equal(usage.at(-1).costUsd, null);

  const fallback = createDshJsonParser();
  const onlyFinal = fallback.push(`${JSON.stringify({ type: 'final', text: '兜底' })}\n`);
  assert.deepEqual(onlyFinal, [{ stream: 'out', text: '兜底\n' }]);
  // JSON 模式下 stdout 的杂散文字不混进正文。
  assert.deepEqual(parser.push('warning: hi\n'), [{ stream: 'err', text: 'warning: hi\n' }]);
  // 启动参数错误等 error 事件以前被丢掉，界面只剩「退出码 1 / 没有输出」；现在按诊断透出。
  const errorEvent = parser.push(
    `${JSON.stringify({ type: 'error', message: "unknown option '--patch'" })}\n`,
  );
  assert.deepEqual(errorEvent, [{ stream: 'err', text: "unknown option '--patch'\n" }]);
  // 没有 message 字段时退回原始行，不丢诊断。
  const rawError = parser.push(`${JSON.stringify({ type: 'error' })}\n`);
  assert.equal(rawError.length, 1);
  assert.equal(rawError[0].stream, 'err');
  assert.match(rawError[0].text, /"type":"error"/);
});

test('DSH 预设计算 --patch 插入点：紧跟 profile（headless）之后、app 级选项之前', () => {
  const preset = PRESETS.find((item) => item.id === 'dsh');
  assert.equal(preset.modelPatch.after, 'headless');
  const spec = preset.modelPatch;
  // 用户的旧配置覆盖：headless --json {prompt}。--patch 若排在 --json 之后会被
  // headless 当成 unknown option（实机踩过）；必须插在 --json 前面。
  assert.equal(
    modelPatchIndex(['--expose-internals', 'C:/x/cli.js', 'headless', '--json', 'do task'], 4, spec),
    3,
  );
  // 带权限开关时同样排在它前面。
  assert.equal(modelPatchIndex(['headless', '--permission-mode', 'workspace-write', 'do task'], 3, spec), 1);
  // 没有其他选项时紧跟 headless。
  assert.equal(modelPatchIndex(['headless', 'do task'], 1, spec), 1);
  // 没有 headless 标记时退回 before 列表，再不行插在 prompt 前。
  assert.equal(modelPatchIndex(['run', '--json', 'do task'], 2, spec), 1);
  assert.equal(modelPatchIndex(['run', 'do task'], 1, spec), 1);
});

test('claude-json 解析：result 的 usage 与 total_cost_usd 上报', () => {
  const usage = [];
  const parser = createStreamParser('claude-json', { onUsage: (u) => usage.push(u) });
  parser.push(
    `${JSON.stringify({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'hi' }] } })}\n`,
  );
  parser.push(
    `${JSON.stringify({
      type: 'result',
      usage: { input_tokens: 200, output_tokens: 50, cache_read_input_tokens: 50 },
      total_cost_usd: 0.0123,
    })}\n`,
  );
  const last = usage.at(-1);
  assert.equal(last.tokens, 300);
  assert.equal(last.costUsd, 0.0123);
  assert.equal(last.source, 'measured');
});

test('DSH 预设声明 --json，用户覆盖 args 时启动仍自动补在 prompt 之前', () => {
  const preset = PRESETS.find((item) => item.id === 'dsh');
  assert.equal(preset.streamFormat, 'dsh-json');
  const merged = {
    ...preset,
    name: 'DeepSeek Harness',
    args: ['--expose-internals', '{entry}', 'headless', '{prompt}'],
  };
  const inv = buildInvocation(merged, 'do task');
  const at = inv.args.indexOf('--json');
  assert.ok(at > inv.args.indexOf('headless'));
  assert.ok(at < inv.args.indexOf('do task'), '--json 必须在任务文本之前');
  const presetInv = buildInvocation(preset, 'do task');
  assert.equal(presetInv.args.filter((a) => a === '--json').length, 1, '不能重复插入');
  // 指令本身恰好是 --json：仍要补上真正的开关，任务文本原样保留在最后。
  const promptFlag = buildInvocation(merged, '--json');
  assert.equal(promptFlag.args.filter((a) => a === '--json').length, 2);
  assert.equal(promptFlag.args.at(-1), '--json');
  assert.equal(promptFlag.args.at(-2), '--json');
});

test('统计：未知用量不再被 Number(null) 变成 0；无任务图用步骤折算任务；输出每日热力图', () => {
  const now = Date.parse('2026-12-08T04:00:00.000Z');
  const runs = [
    {
      id: 'run_s1',
      state: 'COMPLETED',
      outcome: 'ok',
      createdAt: '2026-12-07T04:00:00.000Z',
      startedAt: '2026-12-07T04:00:00.000Z',
      endedAt: '2026-12-07T04:01:00.000Z',
      graph: { tasks: [] },
      steps: [
        { id: 'a', harnessId: 'dsh', state: 'COMPLETED', durationMs: 100 },
        { id: 'b', harnessId: 'workbuddy', state: 'FAILED', durationMs: 300, reason: '超时' },
      ],
      budget: { tokens: { value: null, source: 'unknown' }, cost: { value: null, source: 'unknown' } },
    },
    {
      id: 'run_s2',
      state: 'COMPLETED',
      outcome: 'ok',
      createdAt: '2026-12-07T06:00:00.000Z',
      graph: { tasks: [] },
      steps: [{ id: 'c', harnessId: 'dsh', state: 'COMPLETED', durationMs: 100 }],
      budget: { tokens: { value: 500, source: 'measured' }, cost: { value: 0.01, source: 'measured' } },
    },
  ];
  const stats = buildStats(runs, { days: 30, now });
  assert.equal(stats.overall.tokens.known, true, '两条里有一条有实测值');
  assert.equal(stats.overall.tokens.value, 500);
  assert.equal(stats.overall.tasks.total, 3, '没有任务图时按交付步骤折算');
  assert.equal(stats.overall.tasks.completed, 2);
  assert.equal(stats.overall.tasks.failed, 1);
  assert.equal(stats.overall.tasks.successRate, 2 / 3);
  assert.equal(stats.overall.execution.timeouts, 1);
  const dsh = stats.byHarness.find((row) => row.harnessId === 'dsh');
  assert.equal(dsh.tasks.total, 2);
  assert.equal(dsh.tasks.successRate, 1);

  const unknownOnly = buildStats([{ ...runs[0], id: 'run_s3' }], { days: 30, now });
  assert.equal(unknownOnly.overall.tokens.known, false, 'null 是未知不是 0');
  assert.equal(unknownOnly.overall.cost.known, false);

  assert.ok(Array.isArray(stats.daily.cells));
  assert.equal(stats.daily.cells.length % 7 === 0 || stats.daily.cells.length > 7, true);
  const day = stats.daily.cells.find((cell) => cell.date === '2026-12-07');
  assert.equal(day.runs, 2);
  assert.equal(day.completed, 2);
  assert.equal(day.steps, 3);
  assert.equal(stats.daily.max, 2);
});

test('会话删除：只存在于磁盘/其它进程的在途轮次也会被检查并拒绝删除', (t) => {
  const dir = tmpDir(t);
  const store = makeStore(dir);
  const first = store.createRun({ prompt: '第一轮', mode: 'broadcast', cwd: dir, harnessIds: ['workbuddy'] });
  store.updateRun(first.id, { state: 'COMPLETED' });
  store.persist();

  // 模拟另一个进程在这之后创建了同一话题的第 2 轮，且正在运行：
  // 只写盘与索引，不进入当前 Store 的内存。
  const diskTurn = {
    id: 'run_disk0002',
    threadId: first.id,
    turn: 2,
    prompt: '第二轮（别的进程在跑）',
    mode: 'broadcast',
    cwd: dir,
    state: 'RUNNING',
    harnessIds: ['workbuddy'],
    createdAt: new Date().toISOString(),
    steps: [],
    events: [],
  };
  fs.writeFileSync(path.join(dir, 'runs', `${diskTurn.id}.json`), JSON.stringify(diskTurn));
  const indexFile = path.join(dir, 'sessions.json');
  const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  index.runs.push({
    id: diskTurn.id,
    threadId: first.id,
    turn: 2,
    state: 'RUNNING',
    createdAt: diskTurn.createdAt,
  });
  fs.writeFileSync(indexFile, JSON.stringify(index));

  const result = store.deleteThread(first.id);
  assert.deepEqual(result.busy, [diskTurn.id], '磁盘上的在途轮次必须让整次删除被拒绝');
  assert.deepEqual(result.removed, []);
  assert.equal(fs.existsSync(path.join(dir, 'runs', `${diskTurn.id}.json`)), true, '在途记录不能被删');
  assert.equal(fs.existsSync(path.join(dir, 'runs', `${first.id}.json`)), true, '同一话题的历史轮次也不能删');
  // 被拒绝的删除不能把别的进程的运行记录装进本进程缓存（否则界面会永远停在运行中）。
  assert.equal(store.get(diskTurn.id), null, 'busy 检查不应缓存磁盘上的在途轮次');
  assert.equal(
    store.list(50).some((item) => item.id === diskTurn.id),
    false,
  );
});

test('claude-json 用量：流式 message_start/delta 与完整 assistant 不重复计，空 result usage 不覆盖已有统计', () => {
  const usage = [];
  const parser = createStreamParser('claude-json', { onUsage: (u) => usage.push(u) });
  const push = (obj) => parser.push(`${JSON.stringify(obj)}\n`);
  push({
    type: 'stream_event',
    _messageId: 'm1',
    event: {
      type: 'message_start',
      message: { id: 'm1', usage: { input_tokens: 100, cache_read_input_tokens: 20 } },
    },
  });
  push({
    type: 'stream_event',
    _messageId: 'm1',
    event: { type: 'message_delta', usage: { output_tokens: 5 } },
  });
  push({
    type: 'assistant',
    message: {
      id: 'm1',
      usage: { input_tokens: 100, output_tokens: 5, cache_read_input_tokens: 20 },
      content: [{ type: 'text', text: 'hi' }],
    },
  });
  assert.equal(usage.at(-1).tokens, 125, '同一条消息的多种事件只算一次');
  push({ type: 'result', usage: {} });
  assert.equal(usage.at(-1).tokens, 125, 'result 的空 usage 不能把已累计的用量清零');
  push({ type: 'result', usage: { input_tokens: null, output_tokens: null }, modelUsage: {} });
  assert.equal(usage.at(-1).tokens, 125, 'null / 空 modelUsage 也不能把已有统计清零');
  push({ type: 'result', usage: { input_tokens: 50, output_tokens: 7 }, total_cost_usd: 0.01 });
  assert.equal(usage.at(-1).tokens, 57, 'result 给出完整汇总时以它为准');
  assert.equal(usage.at(-1).costUsd, 0.01);
});

test('统计热力图：显式 from 很旧时仍保留最近一年窗口并覆盖最近的运行', () => {
  const now = Date.parse('2026-12-08T04:00:00.000Z');
  const stats = buildStats(
    [
      {
        id: 'run_heat0001',
        state: 'COMPLETED',
        outcome: 'ok',
        createdAt: '2026-12-07T04:00:00.000Z',
        graph: { tasks: [] },
        steps: [],
        budget: {},
      },
    ],
    { from: '2020-01-01T00:00:00.000Z', now },
  );
  assert.ok(stats.daily.cells.length <= 371);
  assert.ok(stats.daily.cells.some((cell) => cell.date === '2026-12-07' && cell.runs === 1));
  assert.equal(stats.daily.cells.at(-1).date, '2026-12-08');
});
