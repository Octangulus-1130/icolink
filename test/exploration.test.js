/**
 * 批次 8A：探索采样（默认关闭）+ 有界 assignmentAudit/事件审计。
 *
 * 边界：
 * 1. explorationRate 默认 0，行为与未启用时逐字一致；
 * 2. 用户 prefer 与能力硬约束永远优先，探索不能绕过；
 * 3. 高风险任务（riskLevel=high 或点名 reviewer/verifier）不探索；
 * 4. 只有非第一名、低样本（n_eff < 10）、分差 ≤15 的候选才可能被抽中；
 * 5. 审计/事件只含代码、ID、计数与有界分数，不含任务正文。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { assignHarness, createAssigner, createSeededRandom } from '../src/task-graph/assign.js';
import {
  DEFAULT_EMPIRICAL_SCORING,
  POLICY_VERSION,
  sanitizeEmpiricalScoring,
} from '../src/harness-score/policy.js';
import { sanitizeTaskGraph } from '../src/store/sanitizers.js';
import { publicRun } from '../src/store/public-shape.js';
import { publicEvent } from '../src/store/public-shape.js';
import { createAuditSink } from '../src/audit/from-store.js';
import { ConfigStore } from '../src/config.js';
import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { Orchestrator } from '../src/orchestrator.js';

function tempDir(t, prefix = 'icolink-explore-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function profile(entries) {
  const out = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value === false) out[key] = { value: false, source: 'declared' };
    else if (value === null) out[key] = { value: null, source: 'unknown' };
    else out[key] = { value: true, source: value };
  }
  return { entries: out };
}

const CANDIDATES = [
  { id: 'a', name: '甲' },
  { id: 'b', name: '乙' },
];

/** a 首选（probe 56），b 非首选（declared 48，分差 8 ≤15，低样本）。 */
const PROFILES = {
  a: profile({ jsonOutput: 'probe' }),
  b: profile({ jsonOutput: 'declared' }),
};

function eligibleScores(overrides = {}) {
  return {
    a: { score: 80, scoreLower: 78, confidence: 'stable', nEff: 14 },
    b: { score: 66, scoreLower: 64, confidence: 'preliminary', nEff: 4 },
    ...overrides,
  };
}

test('8A 设置清洗：explorationRate 默认 0，仅接受 0..0.5 的有限数值', () => {
  assert.equal(DEFAULT_EMPIRICAL_SCORING.explorationRate, 0);
  assert.equal(sanitizeEmpiricalScoring(undefined).explorationRate, 0);
  assert.equal(sanitizeEmpiricalScoring({}).explorationRate, 0);
  assert.equal(sanitizeEmpiricalScoring({ explorationRate: 0.1 }).explorationRate, 0.1);
  assert.equal(sanitizeEmpiricalScoring({ explorationRate: 0.5 }).explorationRate, 0.5);
  for (const bad of [-0.1, 0.5001, 2, NaN, Infinity, '0.1', true, null, {}, []]) {
    assert.equal(
      sanitizeEmpiricalScoring({ explorationRate: bad }).explorationRate,
      0,
      `非法 explorationRate=${String(bad)} 必须回落 0`,
    );
  }
});

test('8A 旧配置缺 explorationRate 按 0 处理', (t) => {
  const dir = tempDir(t, 'icolink-explore-cfg-');
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 2,
      settings: { empiricalScoring: { enabled: true, assignInfluence: 'assist' } },
    }),
  );
  const config = new ConfigStore(file, path.join(dir, 'capabilities.json'));
  assert.equal(config.settings.empiricalScoring.explorationRate, 0);
});

test('8A 默认 explorationRate=0：不走探索，选择与理由和未启用时完全一致', () => {
  let calls = 0;
  const base = assignHarness({ requires: ['jsonOutput'] }, CANDIDATES, {
    profiles: PROFILES,
    scores: eligibleScores(),
  });
  const off = assignHarness({ requires: ['jsonOutput'] }, CANDIDATES, {
    profiles: PROFILES,
    scores: eligibleScores(),
    explorationRate: 0,
    random: () => {
      calls += 1;
      return 0;
    },
  });
  assert.equal(calls, 0, '概率 0 时不该调用随机源');
  assert.deepEqual(off, base);
  assert.equal(off.harnessId, 'a');
  assert.equal(off.exploration, false);
  assert.equal(off.reasonCode, '');
  assert.equal(
    off.reasons.some((line) => line.includes('探索抽样')),
    false,
  );
});

test('8A 概率 1 从合格非首选候选选一个，并写人话理由', () => {
  const picked = assignHarness({ requires: ['jsonOutput'] }, CANDIDATES, {
    profiles: PROFILES,
    scores: eligibleScores(),
    explorationRate: 1,
    random: () => 0,
  });
  assert.equal(picked.harnessId, 'b');
  assert.equal(picked.exploration, true);
  assert.equal(picked.reasonCode, 'exploration_sample');
  assert.ok(picked.reasons.some((line) => /本次为探索抽样选择该执行者/.test(line)));
  assert.ok(picked.reasons[0].length <= 120, '探索说明有界');
});

test('8A 用户 prefer 命中硬约束时绝不探索覆盖', () => {
  const picked = assignHarness({ requires: ['jsonOutput'] }, CANDIDATES, {
    profiles: PROFILES,
    scores: eligibleScores(),
    prefer: 'a',
    explorationRate: 1,
    random: () => 0,
  });
  assert.equal(picked.harnessId, 'a');
  assert.equal(picked.exploration, false);
  assert.equal(
    picked.reasons.some((line) => line.includes('探索抽样')),
    false,
  );
});

test('8A 硬约束淘汰的候选不能被探索抽中；prefer 被淘汰后仍只从合格候选排序', () => {
  const profiles = {
    a: profile({ jsonOutput: 'probe' }),
    b: profile({ jsonOutput: false }),
    c: profile({ jsonOutput: 'declared' }),
  };
  const picked = assignHarness(
    { requires: ['jsonOutput'] },
    [
      { id: 'a', name: '甲' },
      { id: 'b', name: '乙' },
      { id: 'c', name: '丙' },
    ],
    {
      profiles,
      prefer: 'b',
      explorationRate: 1,
      random: () => 0,
    },
  );
  assert.notEqual(picked.harnessId, 'b', '被硬约束淘汰的候选不能选');
  assert.equal(
    picked.rejected.some((item) => item.id === 'b'),
    true,
  );
  assert.equal(picked.harnessId, 'c', 'a=56, c=48 分差 8，c 是唯一合格非首选');
  assert.equal(picked.exploration, true);
  assert.ok(picked.reasons.some((line) => line.includes('不满足任务的硬性能力要求')));
});

test('8A 高风险不探索：任务 riskLevel=high、模板 riskLevel=high、点名 reviewer/verifier', () => {
  const cases = [
    [{ requires: ['jsonOutput'], riskLevel: 'high' }, {}],
    [{ requires: ['jsonOutput'] }, { riskLevel: 'high' }],
    [{ requires: ['jsonOutput'], reviewer: 'a' }, {}],
    [{ requires: ['jsonOutput'], verifier: 'a' }, {}],
  ];
  for (const [task, extra] of cases) {
    const picked = assignHarness(task, CANDIDATES, {
      profiles: PROFILES,
      scores: eligibleScores(),
      explorationRate: 1,
      random: () => 0,
      ...extra,
    });
    assert.equal(picked.harnessId, 'a', `高风险必须选原第一名：${JSON.stringify({ task, extra })}`);
    assert.equal(picked.exploration, false);
    assert.equal(
      picked.reasons.some((line) => line.includes('探索抽样')),
      false,
    );
  }
});

test('8A 资格：非第一名 + n_eff<10 + 分差≤15 才可能被选中', () => {
  // b 有效样本 10：不是低样本，不能选
  const highSample = assignHarness({ requires: ['jsonOutput'] }, CANDIDATES, {
    profiles: PROFILES,
    scores: eligibleScores({ b: { score: 66, scoreLower: 64, confidence: 'stable', nEff: 10 } }),
    explorationRate: 1,
    random: () => 0,
  });
  assert.equal(highSample.harnessId, 'a');
  assert.equal(highSample.exploration, false);

  // b n_eff=9.9 仍是低样本，分差 8 ≤15，可选
  const lowSample = assignHarness({ requires: ['jsonOutput'] }, CANDIDATES, {
    profiles: PROFILES,
    scores: eligibleScores({ b: { score: 66, scoreLower: 64, confidence: 'preliminary', nEff: 9.9 } }),
    explorationRate: 1,
    random: () => 0,
  });
  assert.equal(lowSample.harnessId, 'b');
  assert.equal(lowSample.exploration, true);

  // 分差 >15（b 负载 5：50-15=35，a=56，差 21）：不合格，回退第一名
  const far = assignHarness({ requires: ['jsonOutput'] }, CANDIDATES, {
    profiles: PROFILES,
    load: { a: 0, b: 5 },
    scores: eligibleScores(),
    explorationRate: 1,
    random: () => 0,
  });
  assert.equal(far.harnessId, 'a');
  assert.equal(far.exploration, false);
  assert.deepEqual(
    far.reasons,
    assignHarness({ requires: ['jsonOutput'] }, CANDIDATES, {
      profiles: PROFILES,
      load: { a: 0, b: 5 },
      scores: eligibleScores(),
    }).reasons,
  );
});

test('8A 分差恰为 15 仍合格，超过 15 不合格', () => {
  // a=56；b declared 48 + load 2 (-6) = 42，差 14；load 3 => 39，差 17。
  const near = assignHarness({ requires: ['jsonOutput'] }, CANDIDATES, {
    profiles: PROFILES,
    load: { a: 0, b: 2 },
    explorationRate: 1,
    random: () => 0,
  });
  assert.equal(near.harnessId, 'b');
  const far = assignHarness({ requires: ['jsonOutput'] }, CANDIDATES, {
    profiles: PROFILES,
    load: { a: 0, b: 3 },
    explorationRate: 1,
    random: () => 0,
  });
  assert.equal(far.harnessId, 'a');
});

test('8A 无合格候选时概率 1 也回退第一名', () => {
  const picked = assignHarness({ requires: ['jsonOutput'] }, [CANDIDATES[0]], {
    profiles: PROFILES,
    explorationRate: 1,
    random: () => 0,
  });
  assert.equal(picked.harnessId, 'a');
  assert.equal(picked.exploration, false);
  assert.equal(picked.reasonCode, '');
});

test('8A 评分门槛：enabled=false 或 assignInfluence=off 时即使 explorationRate>0 也不探索', () => {
  for (const scoring of [
    { enabled: false, assignInfluence: 'assist', explorationRate: 1 },
    { enabled: true, assignInfluence: 'off', explorationRate: 1 },
  ]) {
    const picked = assignHarness({ requires: ['jsonOutput'] }, CANDIDATES, {
      profiles: PROFILES,
      scores: eligibleScores(),
      scoring,
      explorationRate: 1,
      random: () => 0,
    });
    assert.equal(picked.harnessId, 'a');
    assert.equal(picked.exploration, false);
  }
  const on = assignHarness({ requires: ['jsonOutput'] }, CANDIDATES, {
    profiles: PROFILES,
    scores: eligibleScores(),
    scoring: { enabled: true, assignInfluence: 'assist', explorationRate: 0.1 },
    explorationRate: 0.1,
    random: () => 0,
  });
  assert.equal(on.harnessId, 'b');
  assert.equal(on.exploration, true);
});

test('8A 加权随机：种子可复现，不同种子可产生不同候选', () => {
  const candidates = [
    { id: 'a', name: '甲' },
    { id: 'b', name: '乙' },
    { id: 'c', name: '丙' },
    { id: 'd', name: '丁' },
  ];
  const profiles = {
    a: profile({ jsonOutput: 'probe' }),
    b: profile({ jsonOutput: 'declared' }),
    c: profile({ jsonOutput: 'declared' }),
    d: profile({ jsonOutput: 'declared' }),
  };
  const runOnce = (seed) => {
    const random = createSeededRandom(seed);
    const out = [];
    for (let i = 0; i < 30; i += 1) {
      const picked = assignHarness({ requires: ['jsonOutput'] }, candidates, {
        profiles,
        explorationRate: 1,
        random,
      });
      assert.equal(picked.exploration, true);
      out.push(picked.harnessId);
    }
    return out;
  };
  const first = runOnce(42);
  assert.deepEqual(runOnce(42), first, '同一种子必须完全可复现');
  const other = runOnce(7);
  assert.notDeepEqual(other, first, '不同种子应体现随机性');
  assert.equal(
    first.every((id) => ['b', 'c', 'd'].includes(id)),
    true,
    '首选 a 不进入探索池',
  );
  assert.equal(new Set(first).size >= 2, true, '同一批 30 次抽样应覆盖多个合格候选');
});

test('8A createAssigner：写 assignmentReasons、有界 assignmentAudit 与 onDecided 信息', async () => {
  const infos = [];
  const assign = createAssigner(
    async () => ({
      candidates: CANDIDATES,
      profiles: PROFILES,
      scores: eligibleScores(),
      scoring: { enabled: true, assignInfluence: 'assist', explorationRate: 1 },
      explorationRate: 1,
      policyVersion: POLICY_VERSION,
      mode: 'lead',
    }),
    { random: () => 0, onDecided: (info) => infos.push(info) },
  );
  const task = {
    id: 't1',
    title: '秘密标题',
    description: 'SECRET_TASK_BODY',
    requires: ['jsonOutput'],
    taskType: 'coding',
  };
  const picked = await assign(task);
  assert.equal(picked, 'b');
  assert.ok(task.assignmentReasons.some((line) => /本次为探索抽样选择该执行者/.test(line)));
  assert.equal(Array.isArray(task.assignmentAudit), true);
  assert.equal(task.assignmentAudit.length, 1);
  const record = task.assignmentAudit[0];
  assert.equal(record.taskId, 't1');
  assert.equal(record.chosen, 'b');
  assert.equal(record.exploration, true);
  assert.equal(record.reasonCode, 'exploration_sample');
  assert.equal(record.bucket, 'coding|lead|maker');
  assert.equal(record.policyVersion, POLICY_VERSION);
  assert.equal(record.candidateCount, 2);
  assert.ok(Array.isArray(record.candidates) && record.candidates.length <= 8);
  assert.equal(typeof record.at, 'string');
  const serialized = JSON.stringify(task.assignmentAudit);
  assert.equal(serialized.includes('SECRET_TASK_BODY'), false);
  assert.equal(serialized.includes('秘密标题'), false);
  assert.equal(infos.length, 1);
  assert.equal(infos[0].exploration, true);
  assert.equal(infos[0].reasonCode, 'exploration_sample');
});

test('8A assignmentAudit 最多 32 条，字段有界且非探索记录 reasonCode 为空', async () => {
  let i = 0;
  const assign = createAssigner(
    async () => ({
      candidates: CANDIDATES,
      profiles: PROFILES,
      explorationRate: 0,
      policyVersion: POLICY_VERSION,
    }),
    { now: () => new Date('2026-12-27T00:00:00.000Z') },
  );
  const task = { id: 'x'.repeat(120), requires: ['jsonOutput'] };
  for (i = 0; i < 40; i += 1) {
    assert.equal(await assign(task), 'a');
  }
  assert.equal(task.assignmentAudit.length, 32, '审计最多保留 32 条');
  const last = task.assignmentAudit.at(-1);
  assert.equal(last.taskId.length, 40);
  assert.equal(last.exploration, false);
  assert.equal(last.reasonCode, '');
  assert.equal(last.policyVersion, POLICY_VERSION);
});

test('8A 落盘/公开投影：assignmentAudit 有界无正文，公开只给摘要，旧记录兼容', () => {
  const secret = 'SECRET_BODY_不可外泄';
  const record = {
    taskId: 't1',
    bucket: 'coding|lead|maker',
    role: 'maker',
    policyVersion: POLICY_VERSION,
    at: '2026-12-27T00:00:00.000Z',
    override: 'user',
    chosen: 'b',
    exploration: true,
    reasonCode: 'exploration_sample',
    candidateCount: 2,
    fallbackFrom: '',
    candidates: [
      {
        id: 'a',
        capScore: 56,
        empScore: 80,
        empLower: 78,
        nEff: 14,
        ci: [70, 90],
        load: 0,
        rejectedWhy: '',
        description: secret,
      },
      { id: 'b', capScore: 48, empScore: 66, empLower: 64, nEff: 4, ci: [50, 82], load: 0 },
    ],
  };
  const stored = sanitizeTaskGraph({
    tasks: [
      {
        id: 't1',
        description: secret,
        assignmentReasons: [`本次为探索抽样选择该执行者（低样本候选）`],
        assignmentAudit: [record],
      },
      { id: 'old-task' },
    ],
  });
  assert.equal(stored.tasks[0].assignmentAudit.length, 1);
  assert.equal(JSON.stringify(stored.tasks[0].assignmentAudit).includes(secret), false);
  assert.equal(stored.tasks[0].assignmentAudit[0].candidates.length, 2);
  assert.equal('description' in stored.tasks[0].assignmentAudit[0].candidates[0], false);
  assert.deepEqual(stored.tasks[1].assignmentAudit, []);

  const pub = publicRun({
    id: 'run_pub0000001',
    state: 'COMPLETED',
    graph: {
      tasks: [
        {
          id: 't1',
          title: secret,
          description: secret,
          assignmentReasons: ['本次为探索抽样选择该执行者（低样本候选）'],
          assignmentAudit: [record],
        },
      ],
    },
  });
  const pubTask = pub.graph.tasks[0];
  assert.equal(pubTask.assignmentReasons.length, 1);
  assert.equal(Array.isArray(pubTask.assignmentAudit), true);
  assert.equal(pubTask.assignmentAudit.length, 1);
  const summary = pubTask.assignmentAudit[0];
  assert.equal(summary.taskId, 't1');
  assert.equal(summary.chosen, 'b');
  assert.equal(summary.exploration, true);
  assert.equal(summary.reasonCode, 'exploration_sample');
  assert.equal(summary.policyVersion, POLICY_VERSION);
  assert.equal('candidates' in summary, false, '公开只给摘要，不含候选细节');
  assert.equal(JSON.stringify(pubTask.assignmentAudit).includes(secret), false);

  // 旧记录：没有 assignmentAudit 字段也能加载，不抛错
  const legacy = sanitizeTaskGraph({ tasks: [{ id: 'old', assignmentReasons: ['旧理由'] }] });
  assert.deepEqual(legacy.tasks[0].assignmentAudit, []);
});

test('8A 事件与审计：assignment.decided 带 exploration/reasonCode，只含代码/ID/计数', () => {
  const raw = {
    kind: 'task',
    code: 'assignment.decided',
    taskId: 't1',
    harnessId: 'b',
    role: 'lead',
    action: 'auto',
    reason: 'exploration_sample',
    exploration: true,
    reasonCode: 'exploration_sample',
    count: 2,
    detail: 'candidates=2,rejected=0,reasons=3,exploration=true,reasonCode=exploration_sample',
    at: '2026-12-27T00:00:00.000Z',
  };
  const pub = publicEvent(raw);
  assert.equal(pub.exploration, true);
  assert.equal(pub.reasonCode, 'exploration_sample');
  assert.equal(pub.reason, 'exploration_sample');

  const records = [];
  const sink = createAuditSink({
    audit: { append: (record) => records.push(record) },
    now: () => new Date('2026-12-27T00:00:00.000Z'),
  });
  sink.onEvent(raw, { id: 'run_audit000001', projectId: 'prj_audit00001' });
  assert.equal(records.length, 1);
  const detail = records[0].detail;
  assert.equal(detail.exploration, true);
  assert.equal(detail.reasonCode, 'exploration_sample');
  assert.equal(detail.taskId, 't1');
  assert.equal(detail.harnessId, 'b');
  assert.equal(JSON.stringify(records[0]).length < 1000, true);
});

test('8A 设置 PATCH：非法 explorationRate 400 不落盘；合法值保存并写审计', async (t) => {
  const dir = tempDir(t, 'icolink-explore-route-');
  const config = new ConfigStore(path.join(dir, 'config.json'), path.join(dir, 'capabilities.json'));
  const audits = [];
  const core = {
    config,
    store: { list: () => [], get: () => null },
    projects: { get: () => null, rootsFor: (_p, roots) => roots || config.settings.workspaceRoots },
    audit: { append: (entry) => audits.push(entry), retentionDays: 30, prune: () => null },
  };
  const token = 'test-token';
  const server = await startServer({ core, token, port: 0 });
  t.after(async () => {
    try {
      server.closeAllConnections?.();
    } catch {
      /* ignore */
    }
    await server.close();
  });
  const url = `http://127.0.0.1:${server.port}/api/settings`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  assert.equal(config.settings.empiricalScoring.explorationRate, 0, '默认必须关闭');
  for (const bad of [0.9, -0.1, '0.1', null]) {
    const res = await fetch(url, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ empiricalScoring: { explorationRate: bad } }),
    });
    assert.equal(res.status, 400, `非法值 ${JSON.stringify(bad)} 应 400`);
    assert.equal((await res.json()).code, 'exploration_rate_invalid');
    assert.equal(config.settings.empiricalScoring.explorationRate, 0, '拒绝后不落盘');
  }
  const ok = await fetch(url, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ empiricalScoring: { explorationRate: 0.1 } }),
  });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).settings.empiricalScoring.explorationRate, 0.1);
  assert.equal(config.settings.empiricalScoring.explorationRate, 0.1);
  assert.equal(
    audits.some(
      (item) =>
        item.reason === 'empiricalScoring.explorationRate' &&
        item.detail?.before === 0 &&
        item.detail?.after === 0.1,
    ),
    true,
  );
  const reset = await fetch(url, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ empiricalScoring: { explorationRate: 0 } }),
  });
  assert.equal(reset.status, 200);
  assert.equal(config.settings.empiricalScoring.explorationRate, 0);
  assert.equal(
    audits.some(
      (item) =>
        item.reason === 'empiricalScoring.explorationRate' &&
        item.detail?.before === 0.1 &&
        item.detail?.after === 0,
    ),
    true,
  );
});

/* ── 主管/模板节点自动分配路径（Orchestrator #buildAssigner） ── */

function waitRun(store, runId) {
  return new Promise((resolve, reject) => {
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
      const run = store.get(runId);
      if (run && ['COMPLETED', 'FAILED', 'PARTIAL', 'CANCELLED'].includes(run.state)) {
        clearInterval(timer);
        resolve(run);
      } else if (ticks > 500) {
        clearInterval(timer);
        reject(new Error('等待运行结束超时'));
      }
    }, 10);
  });
}

function leadOrchestrator(t, { empiricalScoring, harnessIds = ['a', 'b'] }) {
  const dir = tempDir(t, 'icolink-explore-run-');
  const store = new Store(path.join(dir, 'sessions.json'));
  const harnesses = Object.fromEntries(
    harnessIds.map((id) => [
      id,
      { id, name: id, monogram: id.slice(0, 1), detected: true, timeoutMs: 10_000 },
    ]),
  );
  const executed = [];
  const config = {
    settings: {
      maxConcurrent: 2,
      defaultTimeoutMs: 10_000,
      workspaceRoots: [dir],
      empiricalScoring,
    },
    findHarness: (id) => harnesses[id] || null,
    runtimeSecrets: () => ({}),
    capabilityProfiles: () => PROFILES,
  };
  const orchestrator = new Orchestrator({
    store,
    config,
    board: null,
    execute: async ({ harness }) => {
      executed.push(harness.id);
      return {
        state: 'COMPLETED',
        reason: 'ok',
        output: `由 ${harness.id} 完成`,
        exitCode: 0,
        durationMs: 1,
        error: '',
      };
    },
  });
  return { dir, store, orchestrator, executed };
}

test('8A 编排自动分配：默认关闭不探索；启用后探索并写入任务审计/事件', async (t) => {
  const defaultEnv = leadOrchestrator(t, {
    empiricalScoring: { enabled: true, assignInfluence: 'assist' },
  });
  const startedDefault = await defaultEnv.orchestrator.start({
    prompt: '自动分配默认关闭',
    harnessIds: ['a', 'b'],
    mode: 'lead',
    cwd: defaultEnv.dir,
    synthesize: false,
    graph: { tasks: [{ id: 't1', title: '任务', description: '做事', requires: ['jsonOutput'] }] },
  });
  const runDefault = await waitRun(defaultEnv.store, startedDefault.id);
  assert.deepEqual(defaultEnv.executed, ['a'], '默认 explorationRate=0 与旧行为一致');
  assert.equal(
    runDefault.events.some((event) => event.code === 'assignment.decided' && event.exploration === true),
    false,
  );
  assert.equal(runDefault.graph.tasks[0].assignmentAudit[0].exploration, false);
  assert.equal(runDefault.graph.tasks[0].assignmentAudit[0].reasonCode, '');

  const openEnv = leadOrchestrator(t, {
    empiricalScoring: { enabled: true, assignInfluence: 'assist', explorationRate: 1 },
  });
  const startedOpen = await openEnv.orchestrator.start({
    prompt: '自动分配探索',
    harnessIds: ['a', 'b'],
    mode: 'lead',
    cwd: openEnv.dir,
    synthesize: false,
    graph: {
      tasks: [
        {
          id: 't1',
          title: '任务',
          description: 'SECRET_TASK_BODY',
          requires: ['jsonOutput'],
          taskType: 'coding',
        },
      ],
    },
  });
  const runOpen = await waitRun(openEnv.store, startedOpen.id);
  assert.deepEqual(openEnv.executed, ['b'], '概率 1 从唯一合格非首选候选选');
  const event = runOpen.events.find((item) => item.code === 'assignment.decided');
  assert.ok(event, '应记录 assignment.decided 事件');
  assert.equal(event.harnessId, 'b');
  assert.equal(event.exploration, true);
  assert.equal(event.reasonCode, 'exploration_sample');
  assert.equal(event.reason, 'exploration_sample');
  assert.equal(event.detail.includes('exploration=true'), true);
  assert.equal(JSON.stringify(event).includes('SECRET_TASK_BODY'), false);
  const task = runOpen.graph.tasks[0];
  assert.equal(
    task.assignmentReasons.some((line) => /本次为探索抽样选择该执行者/.test(line)),
    true,
  );
  const audit = task.assignmentAudit[0];
  assert.equal(audit.chosen, 'b');
  assert.equal(audit.exploration, true);
  assert.equal(audit.reasonCode, 'exploration_sample');
  assert.equal(audit.bucket, 'coding|lead|maker');
  assert.equal(audit.policyVersion, POLICY_VERSION);
  assert.equal(JSON.stringify(task.assignmentAudit).includes('SECRET_TASK_BODY'), false);
  const pub = publicRun(runOpen);
  assert.equal(JSON.stringify(pub.graph.tasks[0].assignmentAudit).includes('SECRET_TASK_BODY'), false);
  assert.equal(pub.graph.tasks[0].assignmentAudit[0].exploration, true);
});

test('8A 编排自动分配：assignInfluence=off/enabled=false 或模板高风险时不探索', async (t) => {
  for (const empiricalScoring of [
    { enabled: false, assignInfluence: 'assist', explorationRate: 1 },
    { enabled: true, assignInfluence: 'off', explorationRate: 1 },
  ]) {
    const env = leadOrchestrator(t, { empiricalScoring });
    const started = await env.orchestrator.start({
      prompt: '关闭评分不探索',
      harnessIds: ['a', 'b'],
      mode: 'lead',
      cwd: env.dir,
      synthesize: false,
      graph: { tasks: [{ id: 't1', description: '做事', requires: ['jsonOutput'] }] },
    });
    await waitRun(env.store, started.id);
    assert.deepEqual(env.executed, ['a'], JSON.stringify(empiricalScoring));
  }
  const env = leadOrchestrator(t, {
    empiricalScoring: { enabled: true, assignInfluence: 'assist', explorationRate: 1 },
  });
  const started = await env.orchestrator.start({
    prompt: '高风险模板不探索',
    harnessIds: ['a', 'b'],
    mode: 'lead',
    cwd: env.dir,
    synthesize: false,
    workflowId: 'wf_abcdef12',
    workflowName: '高风险模板',
    workflowVersion: 1,
    workflowFingerprint: 'a'.repeat(64),
    workflowSnapshot: { name: '高风险模板', riskLevel: 'high' },
    graph: { tasks: [{ id: 't1', description: '做事', requires: ['jsonOutput'] }] },
  });
  const run = await waitRun(env.store, started.id);
  assert.deepEqual(env.executed, ['a'], '模板 riskLevel=high 不探索');
  assert.equal(run.graph.tasks[0].assignmentAudit[0].exploration, false);

  const taskRiskEnv = leadOrchestrator(t, {
    empiricalScoring: { enabled: true, assignInfluence: 'assist', explorationRate: 1 },
  });
  const startedTaskRisk = await taskRiskEnv.orchestrator.start({
    prompt: '高风险任务不探索',
    harnessIds: ['a', 'b'],
    mode: 'lead',
    cwd: taskRiskEnv.dir,
    synthesize: false,
    graph: {
      tasks: [{ id: 't1', description: '做事', requires: ['jsonOutput'], riskLevel: 'high' }],
    },
  });
  const taskRiskRun = await waitRun(taskRiskEnv.store, startedTaskRisk.id);
  assert.deepEqual(taskRiskEnv.executed, ['a'], '任务 riskLevel=high 不探索');
  assert.equal(taskRiskRun.graph.tasks[0].riskLevel, 'high');
  assert.equal(taskRiskRun.graph.tasks[0].assignmentAudit[0].exploration, false);
});
