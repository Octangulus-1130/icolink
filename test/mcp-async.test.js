import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createQuota, runTool } from '../src/mcp-tools.js';
import { IdempotencyStore, fingerprintDispatch } from '../src/mcp-idempotency.js';
import { McpAuditLog, defaultMcpClient, sanitizeMcpClient } from '../src/mcp-permissions.js';

const textOf = (result) => result.content.map((item) => item.text).join('\n');

/**
 * 最小 core：只提供 runTool 用到的接口。
 *
 * 不用真的 createCore：那会起转换层、读真实配置、加载历史。这里要验证的是
 * 「工具层怎么调编排层」，用假的更快也更准。
 */
function makeCore(t, { harnesses = ['a', 'b'], finishImmediately = false } = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-mcp-async-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const map = new Map();
  const started = [];
  const cancelled = [];

  const core = {
    config: {
      settings: { workspaceRoots: [dir] },
      listHarnesses: () =>
        harnesses.map((id) => ({
          id,
          name: id.toUpperCase(),
          detected: true,
          version: '1.0.0',
          authStatus: 'ok',
        })),
    },
    projects: { get: () => null, rootsFor: () => [dir] },
    store: {
      storage: { maxRuns: 40 },
      get: (id) => map.get(id) || null,
      list: () => [...map.values()],
    },
    board: null,
    orchestrator: {
      start: async (input) => {
        started.push(input);
        const run = {
          id: `run_test${String(started.length).padStart(4, '0')}`,
          state: finishImmediately ? 'COMPLETED' : 'RUNNING',
          outcome: finishImmediately ? 'ok' : null,
          mode: input.mode || 'broadcast',
          prompt: input.prompt,
          cwd: input.cwd,
          projectId: input.projectId || '',
          steps: [],
          synthesis: null,
          events: [],
          seq: 0,
          note: '',
        };
        map.set(run.id, run);
        return run;
      },
      cancel: (id) => {
        const run = map.get(id);
        if (!run) throw Object.assign(new Error('找不到这次运行'), { code: 'run_missing' });
        cancelled.push(id);
        run.state = 'CANCELLED';
        run.note = '已请求停止';
        return run;
      },
    },
  };
  return { core, dir, map, started, cancelled };
}

function profile(overrides = {}) {
  const base = defaultMcpClient();
  return {
    ...base,
    id: 'work',
    implicit: false,
    // 这些用例测的是「有权限的具名客户端」怎么被工具层约束；
    // 内置 default 现在只读，单独有用例覆盖。
    requireConfirm: false,
    ...overrides,
    allow: { ...base.allow, ...(overrides.allow || {}) },
    actions: {
      read: true,
      dispatch: true,
      cancel: true,
      budget: true,
      ...(overrides.actions || {}),
    },
  };
}

test('A-402 内置 default 只读：没有显式客户端时 dispatch 直接拒绝', async (t) => {
  const { core, started } = makeCore(t);
  const result = await runTool(
    core,
    'icolink_dispatch',
    { confirm: true, prompt: '不该跑', harnesses: ['a'] },
    { profile: defaultMcpClient() },
  );
  assert.equal(result.isError, true);
  assert.match(textOf(result), /派发|权限/);
  assert.equal(started.length, 0, '只读身份不能启动运行');
});

test('A-401 dispatch 默认异步：立即返回 runId 与下一步，不阻塞到结束', async (t) => {
  const { core, started } = makeCore(t);
  const result = await runTool(
    core,
    'icolink_dispatch',
    { confirm: true, prompt: '写一份长报告', harnesses: ['a'] },
    {
      profile: profile(),
    },
  );
  const text = textOf(result);
  assert.equal(result.isError, undefined);
  assert.match(text, /已提交运行 run_test0001/);
  assert.match(text, /任务在后台继续执行/);
  assert.match(text, /icolink_get_events/);
  assert.match(text, /afterSeq: 0/);
  assert.equal(started.length, 1);
  assert.equal(text.includes('=== 汇总'), false, '异步返回不该带产出');
});

test('A-401 wait:true 保留旧的阻塞行为，任务已结束时直接返回产出', async (t) => {
  const { core } = makeCore(t, { finishImmediately: true });
  const result = await runTool(
    core,
    'icolink_dispatch',
    { confirm: true, prompt: '短任务', harnesses: ['a'], wait: true },
    { profile: profile() },
  );
  const text = textOf(result);
  assert.match(text, /运行 run_test0001 · 状态 COMPLETED/);
  assert.match(text, /指令：短任务/);
});

test('A-401 幂等：同一个键 + 同一份内容只启动一次，第二次返回原 runId', async (t) => {
  const { core, started, dir } = makeCore(t);
  const store = new IdempotencyStore(path.join(dir, 'idem.json'));
  const args = { confirm: true, prompt: '写报告', harnesses: ['a'], idempotencyKey: 'task-0001' };

  const first = await runTool(core, 'icolink_dispatch', args, { profile: profile(), idempotency: store });
  const second = await runTool(core, 'icolink_dispatch', args, { profile: profile(), idempotency: store });

  assert.equal(started.length, 1, '第二次不能再启动一轮 CLI');
  assert.match(textOf(first), /已提交运行/);
  assert.match(textOf(second), /同一个幂等键/);
  assert.match(textOf(second), /run_test0001/);
});

test('A-401 幂等冲突：同一个键换了内容要报错，不能返回旧任务', async (t) => {
  const { core, started, dir } = makeCore(t);
  const store = new IdempotencyStore(path.join(dir, 'idem.json'));
  await runTool(
    core,
    'icolink_dispatch',
    { confirm: true, prompt: '写报告', harnesses: ['a'], idempotencyKey: 'task-0002' },
    { profile: profile(), idempotency: store },
  );

  const conflict = await runTool(
    core,
    'icolink_dispatch',
    { confirm: true, prompt: '另一个完全不同的任务', harnesses: ['a'], idempotencyKey: 'task-0002' },
    { profile: profile(), idempotency: store },
  );
  assert.equal(conflict.isError, true);
  assert.match(textOf(conflict), /内容不同/);
  assert.equal(started.length, 1);
});

test('A-401 幂等键格式不合法时直接拒绝，且不启动', async (t) => {
  const { core, started, dir } = makeCore(t);
  const store = new IdempotencyStore(path.join(dir, 'idem.json'));
  const result = await runTool(
    core,
    'icolink_dispatch',
    { confirm: true, prompt: 'x', harnesses: ['a'], idempotencyKey: 'short' },
    { profile: profile(), idempotency: store },
  );
  assert.equal(result.isError, true);
  assert.match(textOf(result), /幂等键格式/);
  assert.equal(started.length, 0);
});

test('A-401 幂等键对应的运行已被清理：明确报错，不假装成功也不重跑', async (t) => {
  const { core, started, dir } = makeCore(t);
  const store = new IdempotencyStore(path.join(dir, 'idem.json'));
  const args = { prompt: 'x', harnesses: ['a'] };
  store.remember('task-0003', 'run_gone', fingerprintDispatch(args));

  const result = await runTool(
    core,
    'icolink_dispatch',
    { confirm: true, ...args, idempotencyKey: 'task-0003' },
    {
      profile: profile(),
      idempotency: store,
    },
  );
  assert.equal(result.isError, true);
  assert.match(textOf(result), /已被清理/);
  assert.equal(started.length, 0);
});

test('A-401 事件游标：afterSeq 过滤、nextSeq 前进、hasMore 与 trimmed 如实上报', async (t) => {
  const { core } = makeCore(t);
  const run = await core.orchestrator.start({ prompt: 'x', harnesses: ['a'], cwd: os.tmpdir() });
  run.events = Array.from({ length: 8 }, (_, index) => ({
    seq: index + 1,
    at: '2026-12-09T00:00:00Z',
    kind: 'step',
    id: `s${index}`,
    state: 'COMPLETED',
  }));
  run.seq = 8;

  const first = JSON.parse(
    textOf(
      await runTool(
        core,
        'icolink_get_events',
        { runId: run.id, limit: 3 },
        {
          profile: profile(),
        },
      ),
    ),
  );
  assert.equal(first.events.length, 3);
  assert.equal(first.nextSeq, 3);
  assert.equal(first.hasMore, true);
  assert.equal(first.trimmed, false);

  const next = JSON.parse(
    textOf(
      await runTool(
        core,
        'icolink_get_events',
        {
          runId: run.id,
          afterSeq: first.nextSeq,
          limit: 10,
        },
        { profile: profile() },
      ),
    ),
  );
  assert.deepEqual(
    next.events.map((event) => event.seq),
    [4, 5, 6, 7, 8],
  );
  assert.equal(next.hasMore, false);
  assert.equal(next.nextSeq, 8);

  // 事件只留最近 200 条：游标比第一条还早，说明中间被裁掉了。
  run.events = run.events.slice(-2);
  const trimmed = JSON.parse(
    textOf(
      await runTool(
        core,
        'icolink_get_events',
        {
          runId: run.id,
          afterSeq: 1,
        },
        { profile: profile() },
      ),
    ),
  );
  assert.equal(trimmed.trimmed, true, '被裁掉的事件不能静默当成「没有新事件」');
  assert.deepEqual(
    trimmed.events.map((event) => event.seq),
    [7, 8],
  );
});

test('A-401 取消：走到编排层，返回协作式停止的说明', async (t) => {
  const { core, cancelled } = makeCore(t);
  const run = await core.orchestrator.start({ prompt: 'x', harnesses: ['a'], cwd: os.tmpdir() });
  const result = await runTool(core, 'icolink_cancel', { runId: run.id }, { profile: profile() });
  assert.deepEqual(cancelled, [run.id]);
  assert.match(textOf(result), /已请求停止/);
  assert.match(textOf(result), /协作式/);
});

test('A-402 只读客户端在工具层被拦住，编排层一次都没被调用', async (t) => {
  const { core, started } = makeCore(t);
  const readOnly = profile({ actions: { read: true, dispatch: false, cancel: false, budget: false } });
  const result = await runTool(
    core,
    'icolink_dispatch',
    { confirm: true, prompt: 'x', harnesses: ['a'] },
    { profile: readOnly },
  );
  assert.equal(result.isError, true);
  assert.match(textOf(result), /没有「dispatch」权限/);
  assert.equal(started.length, 0);
});

test('A-402 项目白名单在工具层生效：越界的 dispatch 不会启动', async (t) => {
  const { core, started } = makeCore(t);
  const limited = profile({ allow: { projects: ['prj_abcdefgh'] } });
  const result = await runTool(
    core,
    'icolink_dispatch',
    { confirm: true, prompt: 'x', harnesses: ['a'] },
    { profile: limited },
  );
  assert.equal(result.isError, true);
  assert.match(textOf(result), /不能发起不属于任何项目的运行/);
  assert.equal(started.length, 0);
});

test('A-402 工作区收窄在工具层生效：目录不在客户端范围时不启动', async (t) => {
  const { core, started } = makeCore(t);
  const other = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-mcp-other-')));
  t.after(() => fs.rmSync(other, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const narrowed = profile({ allow: { workspaceRoots: [other] } });

  const result = await runTool(
    core,
    'icolink_dispatch',
    { confirm: true, prompt: 'x', harnesses: ['a'] },
    { profile: narrowed },
  );
  assert.equal(result.isError, true);
  assert.match(textOf(result), /不允许在工作目录/);
  assert.equal(started.length, 0);
});

test('A-402 列表按权限过滤，审计记录每次调用且不含 prompt', async (t) => {
  const { core, dir } = makeCore(t);
  const audit = new McpAuditLog(path.join(dir, 'audit.json'));
  const limited = profile({ allow: { harnesses: ['a'] } });

  const listed = JSON.parse(
    textOf(
      await runTool(
        core,
        'icolink_list_harnesses',
        {},
        {
          profile: limited,
          audit,
        },
      ),
    ),
  );
  assert.deepEqual(
    listed.harnesses.map((item) => item.id),
    ['a'],
  );
  assert.equal(listed.filtered, true);

  await runTool(
    core,
    'icolink_dispatch',
    { confirm: true, prompt: '机密任务正文', harnesses: ['a'] },
    {
      profile: limited,
      audit,
    },
  );
  const recent = audit.recent({ calls: 10 });
  assert.equal(recent.calls.length, 2);
  assert.equal(recent.calls[1].tool, 'icolink_dispatch');
  assert.equal(recent.calls[1].ok, true);
  assert.equal(JSON.stringify(recent.calls).includes('机密任务正文'), false, '审计不能变成正文副本');
});

test('A-401 预算与超时透传给编排层，不是被静默丢掉', async (t) => {
  const { core, started } = makeCore(t);
  await runTool(
    core,
    'icolink_dispatch',
    {
      confirm: true,
      prompt: 'x',
      harnesses: ['a'],
      timeoutSec: 120,
      budget: { limits: { maxDurationMs: 600000 } },
    },
    { profile: profile() },
  );
  assert.equal(started[0].timeoutMs, 120_000);
  assert.equal(started[0].budget.limits.maxDurationMs, 600_000);
  assert.equal(started[0].budget.policy, 'stop', '没指定策略时按默认的 stop');
});

test('A-401 超时非法值不会变成无限等待：Infinity 回落到默认 5 分钟', async (t) => {
  const { core, started } = makeCore(t);
  await runTool(
    core,
    'icolink_dispatch',
    {
      confirm: true,
      // 故意的：1e400 在运行时是 Infinity，用来看非法超时会不会变成无限等待。
      prompt: 'x',
      harnesses: ['a'],
      // eslint-disable-next-line no-loss-of-precision
      timeoutSec: 1e400,
    },
    { profile: profile() },
  );
  // clampInt 对非有限值取 fallback：Infinity 不是「很大的上限」，是非法输入。
  assert.equal(started[0].timeoutMs, 300_000);
});

test('A-402 MCP 的预算只能更严：客户端不能把全局预算抬掉', async (t) => {
  const { core, started } = makeCore(t);
  core.config.settings.budget = { policy: 'stop', limits: { maxDurationMs: 300_000, maxRounds: 2 } };

  await runTool(
    core,
    'icolink_dispatch',
    {
      confirm: true,
      prompt: 'x',
      harnesses: ['a'],
      budget: { policy: 'continue', limits: { maxDurationMs: 86_400_000, maxRounds: 12 } },
    },
    { profile: profile() },
  );

  assert.equal(started[0].budget.limits.maxDurationMs, 300_000, '更大的时长被全局上限压回');
  assert.equal(started[0].budget.limits.maxRounds, 2);
  assert.equal(started[0].budget.policy, 'stop', 'policy 不能被改成更宽松');
});

test('A-402 高风险确认在工具层生效：dispatch 缺 confirm 不启动', async (t) => {
  const { core, started } = makeCore(t);
  const strict = profile({ requireConfirm: true });
  const denied = await runTool(
    core,
    'icolink_dispatch',
    { prompt: 'x', harnesses: ['a'] },
    { profile: strict },
  );
  assert.equal(denied.isError, true);
  assert.match(textOf(denied), /confirm: true/);
  assert.equal(started.length, 0);

  const allowed = await runTool(
    core,
    'icolink_dispatch',
    {
      prompt: 'x',
      harnesses: ['a'],
      confirm: true,
    },
    { profile: strict },
  );
  assert.equal(allowed.isError, undefined);
  assert.equal(started.length, 1);
});

test('A-402 配置里的 scope 清洗后再参与判断：非法项目 id 不会变成有效白名单', () => {
  const client = sanitizeMcpClient({ id: 'work', allow: { projects: ['prj_abcdefgh', '../../etc', ''] } });
  assert.deepEqual(client.allow.projects, ['prj_abcdefgh']);
});

test('A-401 幂等并发：上一次提交还在处理中时，第二个同键请求被告知稍后重试', async (t) => {
  const { core, started, dir } = makeCore(t);
  const store = new IdempotencyStore(path.join(dir, 'idem.json'));
  const args = { prompt: '写报告', harnesses: ['a'] };
  // 模拟「第一个请求正在 await start」：占位已存在，但还没有 runId。
  store.claim('task-0004', fingerprintDispatch(args));

  const second = await runTool(
    core,
    'icolink_dispatch',
    { confirm: true, ...args, idempotencyKey: 'task-0004' },
    {
      profile: profile(),
      idempotency: store,
    },
  );
  assert.equal(second.isError, true);
  assert.match(textOf(second), /还在处理中/);
  assert.equal(started.length, 0, '不能因为窗口期再启动一轮');

  // 失败回滚后同一个键可以重试。
  store.abort('task-0004');
  const retry = await runTool(
    core,
    'icolink_dispatch',
    { confirm: true, ...args, idempotencyKey: 'task-0004' },
    {
      profile: profile(),
      idempotency: store,
    },
  );
  assert.equal(retry.isError, undefined);
  assert.equal(started.length, 1);
});

test('A-402 工作区收窄对读取同样生效：别的目录的运行不能读', async (t) => {
  const { core } = makeCore(t);
  const run = await core.orchestrator.start({ prompt: '机密', harnesses: ['a'], cwd: os.tmpdir() });
  const other = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-mcp-ro-')));
  t.after(() => fs.rmSync(other, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const narrowed = profile({ allow: { workspaceRoots: [other] } });
  const result = await runTool(core, 'icolink_get_run', { runId: run.id }, { profile: narrowed });
  assert.equal(result.isError, true);
  assert.match(textOf(result), /不允许在工作目录/);
});

test('A-402 预算动作不返回正文：只有状态与上限', async (t) => {
  const { core, map } = makeCore(t);
  const run = await core.orchestrator.start({ prompt: '机密任务', harnesses: ['a'], cwd: os.tmpdir() });
  run.steps = [{ id: 's1', name: '甲', state: 'COMPLETED', output: '正文里的机密内容' }];
  run.budget = { limits: { maxDurationMs: 600000 }, paused: true };
  core.orchestrator.grantBudget = (id) => {
    const target = map.get(id);
    target.budget = { ...target.budget, paused: false };
    return { run: target };
  };

  const noRead = profile({ actions: { read: false, dispatch: false, cancel: false, budget: true } });
  const result = await runTool(
    core,
    'icolink_decide_budget',
    { runId: run.id, action: 'grant' },
    {
      profile: noRead,
    },
  );
  assert.equal(result.isError, undefined);
  const text = textOf(result);
  assert.match(text, /运行 run_test0001 · 状态/);
  assert.match(text, /预算上限/);
  assert.equal(text.includes('正文里的机密内容'), false, '没有 read 权限时不能借预算动作读正文');
});

test('A-401 事件初读也报 trimmed：现存事件从中间开始时不能假装从头读过', async (t) => {
  const { core } = makeCore(t);
  const run = await core.orchestrator.start({ prompt: 'x', harnesses: ['a'], cwd: os.tmpdir() });
  run.events = Array.from({ length: 3 }, (_, index) => ({
    seq: 11 + index,
    kind: 'step',
    id: `s${index}`,
    state: 'COMPLETED',
  }));
  run.seq = 13;

  const page = JSON.parse(
    textOf(
      await runTool(
        core,
        'icolink_get_events',
        { runId: run.id },
        {
          profile: profile(),
        },
      ),
    ),
  );
  assert.equal(page.trimmed, true, '1..10 已被裁掉');
  assert.equal(page.cursorAhead, false);
  assert.equal(page.nextSeq, 13);
});

test('A-401 参数校验失败不占用幂等键：改正后同一个键仍能提交', async (t) => {
  const { core, started, dir } = makeCore(t);
  const store = new IdempotencyStore(path.join(dir, 'idem.json'));

  const bad = await runTool(
    core,
    'icolink_dispatch',
    { confirm: true, prompt: 'x', harnesses: ['a'], projectId: 'prj_zzzzzzzz', idempotencyKey: 'task-0009' },
    { profile: profile(), idempotency: store },
  );
  assert.equal(bad.isError, true);
  assert.match(textOf(bad), /找不到这个项目/);

  const good = await runTool(
    core,
    'icolink_dispatch',
    { confirm: true, prompt: 'x', harnesses: ['a'], idempotencyKey: 'task-0009' },
    { profile: profile(), idempotency: store },
  );
  assert.equal(good.isError, undefined, '校验失败不能把键锁死');
  assert.equal(started.length, 1);
});

test('A-402 预算策略只能更保守：settings=ask 时客户端不能用 degrade 跳过授权', async (t) => {
  const { core, started } = makeCore(t);
  core.config.settings.budget = { policy: 'ask', limits: {} };

  await runTool(
    core,
    'icolink_dispatch',
    {
      confirm: true,
      prompt: 'x',
      harnesses: ['a'],
      budget: { policy: 'degrade', limits: { maxDurationMs: 600000 } },
    },
    { profile: profile() },
  );

  assert.equal(started[0].budget.policy, 'ask', 'degrade 比 ask 宽松，不能被采用');
});

test('A-401 跨进程幂等：另一进程 commit 之后，本进程不会再启动一次', async (t) => {
  const { core, started, dir } = makeCore(t);
  const file = path.join(dir, 'idem.json');
  const a = new IdempotencyStore(file);
  const b = new IdempotencyStore(file);

  // A 占位后，B 的提交被告知「处理中」——内存里没有、但锁在。
  assert.equal(a.claim('task-cross01', 'h').reserved, true);
  assert.equal(b.claim('task-cross01', 'h').pending, true);

  a.commit('task-cross01', 'run_cross', 'h');
  // B 的内存里没有这条记录，必须读盘才知道。
  assert.equal(b.lookup('task-cross01', 'h').replayed, true);

  const replay = await runTool(
    core,
    'icolink_dispatch',
    { confirm: true, prompt: 'x', harnesses: ['a'], idempotencyKey: 'task-cross01' },
    { profile: profile(), idempotency: b },
  );
  // 运行不在这个 fake store 里，所以会走「已被清理」；关键是没有再启动。
  assert.equal(replay.isError, true);
  assert.equal(started.length, 0);
});

test('A-401 配额：活跃运行达上限时拒绝，任务结束后恢复', async (t) => {
  const { core, started } = makeCore(t);
  const quota = createQuota(core);
  const limited = profile({ limits: { maxActiveRuns: 1, maxDispatchesPerMinute: 0 } });

  const first = await runTool(
    core,
    'icolink_dispatch',
    { confirm: true, prompt: 'a', harnesses: ['a'] },
    { profile: limited, quota },
  );
  assert.equal(first.isError, undefined);
  const second = await runTool(
    core,
    'icolink_dispatch',
    { confirm: true, prompt: 'b', harnesses: ['a'] },
    { profile: limited, quota },
  );
  assert.equal(second.isError, true);
  assert.match(textOf(second), /同时进行的运行已达上限 1/);
  assert.equal(started.length, 1);

  // 第一条结束后名额释放。
  core.store.get('run_test0001').state = 'COMPLETED';
  const third = await runTool(
    core,
    'icolink_dispatch',
    { confirm: true, prompt: 'c', harnesses: ['a'] },
    { profile: limited, quota },
  );
  assert.equal(third.isError, undefined);
});

test('A-401 配额：每分钟提交数超限时拒绝', async (t) => {
  const { core } = makeCore(t);
  const quota = createQuota(core);
  const limited = profile({ limits: { maxActiveRuns: 0, maxDispatchesPerMinute: 2 } });

  for (let index = 0; index < 2; index += 1) {
    const ok = await runTool(
      core,
      'icolink_dispatch',
      { confirm: true, prompt: `t${index}`, harnesses: ['a'] },
      {
        profile: limited,
        quota,
      },
    );
    assert.equal(ok.isError, undefined);
  }
  const blocked = await runTool(
    core,
    'icolink_dispatch',
    { confirm: true, prompt: 'third', harnesses: ['a'] },
    {
      profile: limited,
      quota,
    },
  );
  assert.equal(blocked.isError, true);
  assert.match(textOf(blocked), /最近一分钟提交次数已达上限 2/);
});

test('C01-2 幂等占位写不进磁盘：dispatch 拒绝启动，不跑半轮', async (t) => {
  const { core, started } = makeCore(t);
  const idempotency = {
    lookup: () => null,
    claim: () => ({ error: '磁盘已满' }),
    abort: () => {},
    commit: () => {},
  };
  const result = await runTool(
    core,
    'icolink_dispatch',
    { confirm: true, prompt: 'x', harnesses: ['a'], idempotencyKey: 'task-0005' },
    { profile: profile(), idempotency },
  );
  assert.equal(result.isError, true);
  assert.match(textOf(result), /无法记录幂等状态/);
  assert.equal(started.length, 0, '记不住就不能开始');
});

test('C01-2 提交记录写盘失败：运行照常返回，但明确标注幂等降级', async (t) => {
  const { core, started } = makeCore(t);
  const idempotency = {
    lookup: () => null,
    claim: () => ({ reserved: true }),
    abort: () => {},
    commit: () => ({ ok: false, error: '磁盘已满' }),
  };
  const result = await runTool(
    core,
    'icolink_dispatch',
    { confirm: true, prompt: 'x', harnesses: ['a'], idempotencyKey: 'task-0006' },
    { profile: profile(), idempotency },
  );
  assert.equal(result.isError, undefined);
  assert.match(textOf(result), /运行已启动，但幂等记录写入失败/);
  assert.equal(started.length, 1, '运行已经起来了，不能谎报失败让客户端重试');
});

test('A-401 幂等 + 配额：配额拒绝要撤销占位，名额释放后同一个键能再提交', async (t) => {
  const { core, dir, map, started } = makeCore(t);
  const idempotency = new IdempotencyStore(path.join(dir, 'idem.json'));
  const quota = createQuota(core);
  const limited = profile({ limits: { maxActiveRuns: 1, maxDispatchesPerMinute: 60 } });
  const ctx = { profile: limited, idempotency, quota };

  // 占满唯一的名额。
  const first = await runTool(
    core,
    'icolink_dispatch',
    { confirm: true, prompt: '先跑一个', harnesses: ['a'], idempotencyKey: 'quota-key-0000' },
    ctx,
  );
  assert.equal(first.isError, undefined, textOf(first));

  const args = { confirm: true, prompt: '同一份任务', harnesses: ['a'], idempotencyKey: 'quota-key-0001' };
  const rejected = await runTool(core, 'icolink_dispatch', args, ctx);
  assert.equal(rejected.isError, true);
  assert.match(textOf(rejected), /上限/);
  // 关键：配额拒绝意味着这一趟根本没启动，占位必须撤销。
  assert.equal(idempotency.lookup('quota-key-0001', fingerprintDispatch(args)), null);

  // 名额空出来：同一个键必须能重新提交，而不是「上一次还在处理中」。
  for (const run of map.values()) run.state = 'COMPLETED';
  const retried = await runTool(core, 'icolink_dispatch', args, ctx);
  assert.equal(retried.isError, undefined, textOf(retried));
  assert.equal(started.length, 2);
});

test('A-401 跨进程 replay：claim 说已提交但当次找不到运行，必须拒绝而不是再启动一条', async (t) => {
  const { core, started } = makeCore(t);
  // 另一个进程刚好在本进程 lookup 之后完成提交：此时只有 claim 看得到记录。
  const idempotency = {
    lookup: () => null,
    claim: () => ({ replayed: true, runId: 'run_other0001' }),
    abort: () => {},
    commit: () => ({ ok: true }),
  };
  const result = await runTool(
    core,
    'icolink_dispatch',
    { confirm: true, prompt: 'x', harnesses: ['a'], idempotencyKey: 'replay-key-0001' },
    { profile: profile(), idempotency },
  );
  assert.equal(result.isError, true, '找不到原运行就不能继续启动');
  assert.match(textOf(result), /已被清理/);
  assert.equal(started.length, 0);
});

test('A-401 跨进程 replay：原运行在磁盘上时按 replay 返回，不启动第二条', async (t) => {
  const { core, started } = makeCore(t);
  // 本进程内存没有，但磁盘接口能读到（另一个进程创建的运行）。
  core.store.storage.readRun = (id) =>
    id === 'run_other0002'
      ? {
          id,
          state: 'RUNNING',
          mode: 'broadcast',
          cwd: '/tmp',
          prompt: 'x',
          projectId: '',
        }
      : null;
  const idempotency = {
    lookup: () => null,
    claim: () => ({ replayed: true, runId: 'run_other0002' }),
    abort: () => {},
    commit: () => ({ ok: true }),
  };
  const result = await runTool(
    core,
    'icolink_dispatch',
    { confirm: true, prompt: 'x', harnesses: ['a'], idempotencyKey: 'replay-key-0002' },
    { profile: profile(), idempotency },
  );
  assert.equal(result.isError, undefined, textOf(result));
  assert.match(textOf(result), /同一个幂等键/);
  assert.equal(started.length, 0, 'replay 不能重复启动');
});
