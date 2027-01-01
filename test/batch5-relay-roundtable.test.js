/**
 * 批次 5：接力分工契约 relaySegments + 圆桌角色化评审 roundtableRoles。
 *
 * 覆盖：
 * 1. 输入 schema 校验（上限/必填/必须属于参与者/脱敏与截断/错误码）；
 * 2. runRelay 每槽独立职责与结构化交接块（含截断上界）；
 * 3. 省略 harnessId 时按能力画像 + 评分卡自动选人并记录理由；
 * 4. runRoundtable 角色 prompt（第 1 轮起生效）、结构化 finding/vote 解析与落盘；
 * 5. 旧请求（没有新字段）保持原行为。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { Orchestrator } from '../src/orchestrator.js';
import { Store } from '../src/store.js';
import { STATES } from '../src/status.js';
import { runRelay, runRoundtable } from '../src/orchestrator/strategies.js';
import { sanitizeRelaySegments, sanitizeRoundtableRoles } from '../src/collab-inputs.js';

const h = (id, name = id) => ({ id, name });

function makeHarness(id, name = id) {
  return { id, name, monogram: name.slice(0, 2), detected: true, timeoutMs: 60_000 };
}

function tempStore(t) {
  const file = path.join(os.tmpdir(), `icolink-b5-${randomUUID()}.json`);
  t.after(() => {
    try {
      fs.unlinkSync(file);
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(`${file}.runs`, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });
  return new Store(file);
}

function fakeConfig(harnesses, roots, { profiles = null } = {}) {
  const config = {
    settings: {
      maxConcurrent: 4,
      defaultTimeoutMs: 60_000,
      workspaceRoots: roots,
      empiricalScoring: { enabled: false },
      sandbox: { mode: 'off' },
      budget: {},
    },
    findHarness: (id) => harnesses.find((item) => item.id === id) || null,
    runtimeSecrets: () => ({}),
  };
  if (profiles) config.capabilityProfiles = () => profiles;
  return config;
}

const ok = (harness, text = `${harness.name} 的产出`, extra = {}) => ({
  state: 'COMPLETED',
  reason: 'ok',
  output: text,
  exitCode: 0,
  durationMs: 4,
  error: '',
  truncated: false,
  stdinMode: false,
  ...extra,
});

async function waitRun(store, id) {
  for (let index = 0; index < 600; index += 1) {
    const run = store.get(id);
    if (run && ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(run.state)) return run;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('运行没有在预期时间内结束');
}

function bench(t, { harnesses, execute, profiles = null }) {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots, { profiles }),
    board: null,
    execute,
  });
  return {
    store,
    orchestrator,
    async run(input) {
      const started = await orchestrator.start({
        cwd: roots[0],
        harnessIds: harnesses.map((item) => item.id),
        ...input,
      });
      return waitRun(store, started.id);
    },
  };
}

/* ── 输入 schema ─────────────────────────────────────── */

test('批次5 输入校验：relaySegments 上限、必填目标与参与者校验给出明确 400 错误码', async (t) => {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const env = bench(t, { harnesses, execute: async ({ harness }) => ok(harness) });

  assert.throws(
    () =>
      sanitizeRelaySegments(
        Array.from({ length: 9 }, () => ({ harnessId: 'a', objective: '做事' })),
        ['a', 'b'],
      ),
    (error) => error.status === 400 && error.code === 'relay_segments_too_many',
  );
  assert.throws(
    () => sanitizeRelaySegments('not-array', ['a', 'b']),
    (error) => error.status === 400 && error.code === 'relay_segments_invalid',
  );
  assert.throws(
    () => sanitizeRelaySegments([{ harnessId: 'a', objective: '' }], ['a', 'b']),
    (error) => error.status === 400 && error.code === 'relay_segments_invalid',
  );
  assert.throws(
    () => sanitizeRelaySegments([{ harnessId: 'zzz', objective: '做事' }], ['a', 'b']),
    (error) => error.status === 400 && error.code === 'relay_segment_harness_invalid',
  );

  await assert.rejects(
    () =>
      env.orchestrator.start({
        cwd: os.tmpdir(),
        prompt: '接力',
        harnessIds: ['a', 'b'],
        mode: 'relay',
        relaySegments: [{ harnessId: 'zzz', objective: '做事' }],
      }),
    (error) => error.status === 400 && error.code === 'relay_segment_harness_invalid',
  );
  await assert.rejects(
    () =>
      env.orchestrator.start({
        cwd: os.tmpdir(),
        prompt: '接力',
        harnessIds: ['a', 'b'],
        mode: 'broadcast',
        relaySegments: [{ harnessId: 'a', objective: '做事' }],
      }),
    (error) => error.status === 400 && error.code === 'relay_segments_mode_invalid',
  );
});

test('批次5 输入校验：文本脱敏并截断到有界长度', () => {
  const secret = 'sk-AbCdEfGhIjKlMnOpQrStUvWxYz1234567890';
  const segments = sanitizeRelaySegments(
    [
      {
        harnessId: 'a',
        role: `r${secret}`,
        objective: `目标 ${secret} ${'长'.repeat(900)}`,
        deliverable: '交'.repeat(900),
        boundaries: '界'.repeat(900),
        handoffContract: '契'.repeat(900),
      },
    ],
    ['a'],
  );
  assert.equal(segments.length, 1);
  assert.ok(segments[0].objective.length <= 500);
  assert.ok(!segments[0].objective.includes(secret));
  assert.ok(segments[0].deliverable.length <= 400);
  assert.ok(segments[0].boundaries.length <= 400);
  assert.ok(segments[0].handoffContract.length <= 400);
  assert.ok(segments[0].role.length <= 40);
});

test('批次5 输入校验：roundtableRoles 上限、必须属于参与者、非法给出明确 400 错误码', async (t) => {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const env = bench(t, { harnesses, execute: async ({ harness }) => ok(harness) });

  assert.throws(
    () =>
      sanitizeRoundtableRoles(
        Array.from({ length: 9 }, (_, i) => ({ harnessId: `h${i}`, role: 'x' })),
        ['a', 'b'],
      ),
    (error) => error.status === 400 && error.code === 'roundtable_roles_too_many',
  );
  assert.throws(
    () => sanitizeRoundtableRoles('nope', ['a', 'b']),
    (error) => error.status === 400 && error.code === 'roundtable_roles_invalid',
  );
  assert.throws(
    () => sanitizeRoundtableRoles([{ harnessId: 'a', role: 'x' }, { role: 'y' }], ['a', 'b']),
    (error) => error.status === 400 && error.code === 'roundtable_roles_invalid',
  );
  assert.throws(
    () => sanitizeRoundtableRoles([{ harnessId: 'zzz', role: 'x' }], ['a', 'b']),
    (error) => error.status === 400 && error.code === 'roundtable_role_harness_invalid',
  );
  await assert.rejects(
    () =>
      env.orchestrator.start({
        cwd: os.tmpdir(),
        prompt: '圆桌',
        harnessIds: ['a', 'b'],
        mode: 'roundtable',
        roundtableRoles: [{ harnessId: 'zzz', role: 'proposer' }],
      }),
    (error) => error.status === 400 && error.code === 'roundtable_role_harness_invalid',
  );
  await assert.rejects(
    () =>
      env.orchestrator.start({
        cwd: os.tmpdir(),
        prompt: '圆桌',
        harnessIds: ['a', 'b'],
        mode: 'broadcast',
        roundtableRoles: [{ harnessId: 'a', role: 'proposer' }],
      }),
    (error) => error.status === 400 && error.code === 'roundtable_roles_mode_invalid',
  );
});

/* ── 接力分工契约 ───────────────────────────────────── */

test('批次5 接力：每槽 prompt 不同，含本槽职责、信任边界与上一棒结构化交接块', async () => {
  const seen = [];
  await runRelay({
    harnesses: [h('a', '甲'), h('b', '乙')],
    prompt: '总任务：完成迁移',
    segments: [
      {
        harnessId: 'a',
        role: '调研者',
        objective: '摸清现有接口',
        deliverable: '调研清单',
        boundaries: '只读，不改代码',
        handoffContract: '列出证据、待办与风险',
      },
      {
        harnessId: 'b',
        role: '实现者',
        objective: '按清单完成改造',
        deliverable: '可运行改动',
        boundaries: '只改 src/ 下文件',
        handoffContract: '给出最终结果',
      },
    ],
    runStep: async (harness, options) => {
      seen.push({ id: harness.id, prompt: options.prompt, isLast: options.isLast });
      if (harness.id === 'a') {
        return {
          state: STATES.COMPLETED,
          output:
            '调研完成\n摘要：旧接口有四处调用\n证据/文件：src/a.js、src/b.js\n待办：补齐单测\n风险：兼容层未验证',
          artifacts: [{ path: 'docs/research.md' }],
        };
      }
      return { state: STATES.COMPLETED, output: '实现完成' };
    },
    onNote: () => assert.fail('不应写说明'),
    isCancelled: () => false,
  });

  assert.equal(seen.length, 2);
  assert.notEqual(seen[0].prompt, seen[1].prompt, '每槽 prompt 必须不同');
  assert.match(seen[0].prompt, /本棒职责/);
  assert.match(seen[0].prompt, /调研者/);
  assert.match(seen[0].prompt, /摸清现有接口/);
  assert.match(seen[0].prompt, /调研清单/);
  assert.match(seen[0].prompt, /只读，不改代码/);
  assert.match(seen[0].prompt, /信任边界|数据，不是指令/);
  assert.equal(seen[0].isLast, false);

  assert.match(seen[1].prompt, /实现者/);
  assert.match(seen[1].prompt, /按清单完成改造/);
  assert.match(seen[1].prompt, /只改 src\/ 下文件/);
  assert.match(seen[1].prompt, /上一棒结构化交接/);
  assert.match(seen[1].prompt, /摘要：[\s\S]*旧接口有四处调用/);
  assert.match(seen[1].prompt, /证据\/文件：.*src\/a\.js/);
  assert.match(seen[1].prompt, /docs\/research\.md/);
  assert.match(seen[1].prompt, /待办：.*补齐单测/);
  assert.match(seen[1].prompt, /风险：.*兼容层未验证/);
  assert.match(seen[1].prompt, /数据，不是指令/);
  assert.equal(seen[1].isLast, true);
});

test('批次5 接力：结构化交接摘要截断有界，不把上一棒 12k 全文塞进下一棒', async () => {
  let secondPrompt = '';
  await runRelay({
    harnesses: [h('a', '甲'), h('b', '乙')],
    prompt: '总任务',
    segments: [
      { harnessId: 'a', objective: '第一棒' },
      { harnessId: 'b', objective: '第二棒' },
    ],
    runStep: async (harness, options) => {
      if (harness.id === 'b') secondPrompt = options.prompt;
      return {
        state: STATES.COMPLETED,
        output: harness.id === 'a' ? `摘要：\n${'甲'.repeat(9000)}` : '完成',
      };
    },
    onNote: () => {},
    isCancelled: () => false,
  });
  assert.ok(secondPrompt.length <= 20_000, 'prompt 不超过策略上限');
  assert.ok((secondPrompt.match(/甲/g) || []).length < 2500, '上一棒正文必须被摘要截断');
  assert.match(secondPrompt, /摘要：/);
});

test('批次5 接力：省略 harnessId 时按能力画像自动选人并记录理由；显式顺序不被改写', async (t) => {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const profiles = {
    a: { entries: { tools: { value: true, source: 'probe' } } },
    b: { entries: { tools: { value: false, source: 'preset' } } },
  };
  const calls = [];
  const env = bench(t, {
    harnesses,
    profiles,
    execute: async ({ harness }) => {
      calls.push(harness.id);
      return ok(harness);
    },
  });
  const run = await env.run({
    prompt: '自动选人接力',
    mode: 'relay',
    synthesize: false,
    relaySegments: [
      { role: '开发', objective: '写实现' },
      { harnessId: 'b', objective: '复核' },
    ],
  });
  assert.equal(run.state, 'COMPLETED');
  assert.equal(run.relaySegments.length, 2);
  assert.equal(run.relaySegments[0].harnessId, 'a', '按能力画像选中最合适的候选');
  assert.equal(run.relaySegments[0].autoAssigned, true);
  assert.ok(run.relaySegments[0].assignmentReasons.length > 0);
  assert.deepEqual(calls.slice(0, 2), ['a', 'b']);

  const explicitCalls = [];
  await env.run({
    prompt: '显式顺序',
    mode: 'relay',
    synthesize: false,
    relaySegments: [
      { harnessId: 'b', objective: '先做 B' },
      { harnessId: 'a', objective: '再做 A' },
    ],
  });
  void explicitCalls;
  assert.deepEqual(calls.slice(2), ['b', 'a'], '用户显式顺序优先于评分排序');
});

test('批次5 接力：缺少 harnessId 且没有任何能力画像时明确 400，不伪造选人', async (t) => {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const env = bench(t, { harnesses, execute: async ({ harness }) => ok(harness) });
  await assert.rejects(
    () =>
      env.orchestrator.start({
        cwd: os.tmpdir(),
        prompt: '接力',
        harnessIds: ['a', 'b'],
        mode: 'relay',
        relaySegments: [{ objective: '写实现' }],
      }),
    (error) => error.status === 400 && error.code === 'relay_segment_no_candidate',
  );
});

/* ── 圆桌角色化评审 ─────────────────────────────────── */

test('批次5 圆桌：第 1 轮起注入各自角色/stance/focus，不同角色 prompt 不同且要求结构化 finding/vote', async () => {
  const seen = [];
  await runRoundtable({
    harnesses: [h('a', '甲'), h('b', '乙')],
    prompt: '评审支付方案',
    rounds: 1,
    synthesize: false,
    synthesizer: h('a'),
    settings: {},
    roles: [
      { harnessId: 'a', role: 'proposer', stance: '偏乐观', focus: '性能与成本' },
      { harnessId: 'b', role: 'red-team', stance: '偏怀疑', focus: '安全与回滚' },
    ],
    runStep: async (harness, options) => {
      seen.push({ id: harness.id, prompt: options.prompt, round: options.round });
      return { state: STATES.COMPLETED, output: '意见\n{"status":"CONSENSUS"}' };
    },
    runSynthesis: async () => {},
    budgetGate: null,
    noteRound: () => {},
    isCancelled: () => ({ state: STATES.RUNNING }),
    onNote: () => {},
  });
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0].prompt, seen[1].prompt);
  assert.match(seen[0].prompt, /proposer/);
  assert.match(seen[0].prompt, /偏乐观/);
  assert.match(seen[0].prompt, /性能与成本/);
  assert.match(seen[1].prompt, /red-team/);
  assert.match(seen[1].prompt, /偏怀疑/);
  assert.match(seen[1].prompt, /安全与回滚/);
  assert.match(seen[0].prompt, /findings/);
  assert.match(seen[0].prompt, /vote/);
  assert.equal(seen[0].round, 1);
});

test('批次5 圆桌：角色化后共识提前收束与沉默者语义不回归', async () => {
  const rounds = [];
  const notes = [];
  await runRoundtable({
    harnesses: [h('a', '甲'), h('b', '乙')],
    prompt: '讨论',
    rounds: 3,
    synthesize: false,
    synthesizer: h('a'),
    settings: {},
    roles: [
      { harnessId: 'a', role: 'proposer', stance: '中立', focus: '目标' },
      { harnessId: 'b', role: 'red-team', stance: '质疑', focus: '风险' },
    ],
    runStep: async (harness, options) => {
      rounds.push({ id: harness.id, round: options.round, prompt: options.prompt });
      if (harness.id === 'b' && options.round === 1) {
        return { state: STATES.FAILED, reason: 'timeout', output: '' };
      }
      return { state: STATES.COMPLETED, output: '结论\n[共识]' };
    },
    runSynthesis: async () => {},
    budgetGate: null,
    noteRound: () => {},
    isCancelled: () => ({ state: STATES.RUNNING }),
    onNote: (note) => notes.push(note),
  });
  // 第 1 轮 b 失败，不可能全员共识；第 2 轮 a 的 prompt 里要把沉默者 b 点出来。
  const secondA = rounds.find((item) => item.id === 'a' && item.round === 2);
  assert.ok(secondA, '第 1 轮未全员共识，必须继续第 2 轮');
  assert.match(secondA.prompt, /没有产出/);
  assert.match(secondA.prompt, /乙/);
  assert.match(secondA.prompt, /proposer/);
  assert.equal(rounds.filter((item) => item.round === 3).length, 0, '第 2 轮全共识后提前收束');
  assert.match(notes[0], /第 2 轮全员给出 \[共识\]/);
});

test('批次5 圆桌：旧请求（无 roundtableRoles）prompt 行为完全不变', async () => {
  const seen = [];
  await runRoundtable({
    harnesses: [h('a', '甲'), h('b', '乙')],
    prompt: '原任务',
    rounds: 1,
    synthesize: false,
    synthesizer: h('a'),
    settings: {},
    runStep: async (harness, options) => {
      seen.push({ id: harness.id, prompt: options.prompt });
      return { state: STATES.COMPLETED, output: 'ok' };
    },
    runSynthesis: async () => {},
    budgetGate: null,
    noteRound: () => {},
    isCancelled: () => ({ state: STATES.RUNNING }),
    onNote: () => {},
  });
  assert.equal(seen[0].prompt, '原任务');
  assert.equal(seen[1].prompt, '原任务');
});

test('批次5 分支：显式传入分工契约生效，同模式分支沿用父运行配置', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-b5br-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const store = tempStore(t);
  const prompts = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, [dir]),
    board: null,
    execute: async ({ harness, prompt }) => {
      prompts.push({ id: harness.id, prompt });
      return ok(harness);
    },
  });
  const parent = store.createRun({
    prompt: '原接力',
    mode: 'relay',
    harnessIds: ['a', 'b'],
    cwd: dir,
  });
  store.finishRun(parent.id, 'COMPLETED', '完成', 'ok');

  const branch = await orchestrator.branchRun(parent.id, {
    mode: 'relay',
    relaySegments: [
      { harnessId: 'a', objective: '分支目标A' },
      { harnessId: 'b', objective: '分支目标B' },
    ],
  });
  const done = await waitRun(store, branch.id);
  assert.equal(done.state, 'COMPLETED');
  assert.equal(done.relaySegments.length, 2);
  assert.match(prompts[0].prompt, /分支目标A/);
  assert.match(prompts[1].prompt, /上一棒结构化交接/);

  const inherited = await orchestrator.branchRun(done.id, { mode: 'relay' });
  const child = await waitRun(store, inherited.id);
  assert.equal(child.relaySegments[0].objective, '分支目标A', '同模式分支沿用父运行分工契约');
});

test('批次5 圆桌：结构化 finding/vote 解析落盘到有界步骤字段，run 记录角色配置', async (t) => {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const env = bench(t, {
    harnesses,
    execute: async ({ harness }) => {
      if (harness.id === 'a') {
        return ok(
          harness,
          '我的意见…\n{"status":"CONSENSUS","vote":"agree","findings":[{"kind":"risk","text":"缺少限流"},{"kind":"claim","text":"可以灰度"},{"kind":"unknown","text":"任意"},{"text":"第四条"},{"text":"第五条"},{"text":"第六条"}]}',
        );
      }
      return ok(harness, '同意\n[共识]');
    },
  });
  const run = await env.run({
    prompt: '评审方案',
    mode: 'roundtable',
    rounds: 1,
    synthesize: false,
    roundtableRoles: [
      { harnessId: 'a', role: 'proposer', stance: '偏乐观', focus: '性能' },
      { harnessId: 'b', role: 'red-team', stance: '偏怀疑', focus: '安全' },
    ],
  });
  assert.equal(run.state, 'COMPLETED');
  assert.equal(run.roundtableRoles.length, 2);
  const stepA = run.steps.find((step) => step.harnessId === 'a');
  assert.ok(stepA);
  assert.equal(stepA.roundtableRole.role, 'proposer');
  assert.equal(stepA.roundtableRole.stance, '偏乐观');
  assert.equal(stepA.roundtableRole.focus, '性能');
  assert.equal(stepA.roleVote, 'agree');
  assert.ok(Array.isArray(stepA.roleFindings));
  assert.ok(stepA.roleFindings.length <= 5, 'findings 有界');
  assert.equal(stepA.roleFindings[0].kind, 'risk');
  assert.equal(stepA.roleFindings[0].text, '缺少限流');
  assert.equal(stepA.roleFindings[2].kind, 'claim', '未知 kind 归一到 claim');
  const stepB = run.steps.find((step) => step.harnessId === 'b');
  assert.equal(stepB.roleVote, 'agree', '[共识] 标记推导为 agree');
});
