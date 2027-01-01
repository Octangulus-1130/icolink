import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { ConfigStore } from '../src/config.js';
import { Store } from '../src/store.js';
import { ScoreLedger } from '../src/harness-score/ledger.js';

const SECRET_PROMPT = '秘密指令-不要出现在评分接口 sk-proj-1234567890abcdef';
const SECRET_OUTPUT = '秘密输出正文-不要出现在评分接口';
const SECRET_TITLE = '秘密任务标题';
const SECRET_PATH = 'D:/AI-works/secret-project/out.md';
const NOW = new Date().toISOString();

function tempRoot(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-scores-api-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function task(overrides = {}) {
  return {
    id: 't1',
    title: SECRET_TITLE,
    description: '秘密任务描述',
    status: 'COMPLETED',
    assignedHarness: 'alpha',
    requires: ['coding'],
    attempts: 1,
    reviews: [{ status: 'PASS', independenceOk: true }],
    artifacts: ['out.md'],
    expectedOutput: ['out.md'],
    history: [],
    ...overrides,
  };
}

function step(overrides = {}) {
  return {
    id: 'stp_1',
    harnessId: 'alpha',
    taskId: 't1',
    role: 'maker',
    deliverable: true,
    state: 'COMPLETED',
    output: `${SECRET_OUTPUT} | ${SECRET_PATH}`,
    durationMs: 120,
    usage: { tokens: 10, costUsd: 0.02, tokensSource: 'measured', costSource: 'measured' },
    ...overrides,
  };
}

function seedRuns(dataDir) {
  const runs = [
    {
      id: 'run_api000001',
      kind: 'run',
      mode: 'lead',
      state: 'COMPLETED',
      outcome: 'ok',
      projectId: 'prj_aaaa111111111111',
      prompt: SECRET_PROMPT,
      createdAt: NOW,
      updatedAt: NOW,
      endedAt: NOW,
      graph: { tasks: [task()] },
      steps: [step()],
      quality: { verdict: 'ok' },
      citations: [{ valid: true }],
      userDecision: { decision: 'accepted' },
    },
    {
      id: 'run_api000002',
      kind: 'run',
      mode: 'broadcast',
      state: 'FAILED',
      outcome: null,
      projectId: 'prj_bbbb222222222222',
      prompt: '另一个项目的指令',
      createdAt: NOW,
      updatedAt: NOW,
      endedAt: NOW,
      graph: {
        tasks: [
          task({
            id: 't2',
            title: '另一个标题',
            assignedHarness: 'beta',
            requires: ['writing'],
            reviews: [],
          }),
        ],
      },
      steps: [
        step({ id: 'stp_2', harnessId: 'beta', taskId: 't2', state: 'FAILED', output: '', durationMs: 50 }),
      ],
    },
  ];
  fs.writeFileSync(path.join(dataDir, 'sessions.json'), JSON.stringify({ version: 1, runs }), 'utf8');
  return runs;
}

async function boot(t) {
  const root = tempRoot(t);
  const dataDir = path.join(root, '.icolink');
  fs.mkdirSync(dataDir, { recursive: true });
  const config = new ConfigStore(path.join(dataDir, 'config.json'), path.join(dataDir, 'capabilities.json'));
  config.updateSettings({ workspaceRoots: [root] });
  const runs = seedRuns(dataDir);
  const store = new Store(path.join(dataDir, 'sessions.json'));
  const scoreLedger = new ScoreLedger({ dataDir });
  const core = {
    config,
    store,
    scoreLedger,
    projects: { get: () => null, list: () => [] },
    audit: { status: () => ({ writable: true, lastError: '' }), prune: () => {}, append: () => {} },
    orchestrator: { start: async () => null, queueStats: () => ({ global: { active: 0 }, lanes: [] }) },
  };
  const token = 'scores-api-token-0123456789';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const auth = { Authorization: `Bearer ${token}` };
  const json = { ...auth, 'Content-Type': 'application/json' };
  return { root, dataDir, config, store, scoreLedger, core, base, auth, json, runs };
}

test('API 评分卡：鉴权、参数校验、项目隔离与无敏感正文', async (t) => {
  const { base, auth, json, dataDir, runs, scoreLedger } = await boot(t);
  const noAuth = await fetch(`${base}/api/harness-scores?days=30`);
  assert.equal(noAuth.status, 401);

  const badProject = await fetch(`${base}/api/harness-scores?projectId=bad`, { headers: auth });
  assert.equal(badProject.status, 400);
  assert.equal((await badProject.json()).code, 'project_id_invalid');

  const badDays = await fetch(`${base}/api/harness-scores?days=abc`, { headers: auth });
  assert.equal(badDays.status, 400);
  assert.equal((await badDays.json()).code, 'score_days_invalid');

  const badSource = await fetch(`${base}/api/harness-scores?source=magic`, { headers: auth });
  assert.equal(badSource.status, 400);
  assert.equal((await badSource.json()).code, 'score_source_invalid');

  const aggregateWithProject = await fetch(
    `${base}/api/harness-scores?projectId=prj_aaaa111111111111&source=aggregate`,
    { headers: auth },
  );
  assert.equal(aggregateWithProject.status, 400);
  assert.equal((await aggregateWithProject.json()).code, 'score_aggregate_project_unsupported');

  const scopedResp = await fetch(
    `${base}/api/harness-scores?projectId=prj_aaaa111111111111&days=30&source=derived`,
    { headers: auth },
  );
  assert.equal(scopedResp.status, 200);
  const scoped = await scopedResp.json();
  assert.equal(scoped.scores.scope.projectId, 'prj_aaaa111111111111');
  assert.deepEqual(
    scoped.scores.harnesses.map((item) => item.harnessId),
    ['alpha'],
    '只包含所选项目的 Harness',
  );
  assert.equal(scoped.scores.harnesses[0].score != null, true);
  assert.equal(scoped.scores.policy.assignInfluence, 'assist');
  const scopedText = JSON.stringify(scoped);
  for (const secret of [
    SECRET_PROMPT,
    SECRET_OUTPUT,
    SECRET_TITLE,
    SECRET_PATH,
    '另一个项目的指令',
    'sk-proj-',
  ]) {
    assert.equal(scopedText.includes(secret), false, `评分响应不应包含敏感内容：${secret}`);
  }

  // 默认 auto：聚合账本可用后读取账本
  const before = await (await fetch(`${base}/api/harness-scores?days=30`, { headers: auth })).json();
  assert.equal(before.scores.source.aggregate, 'derived');
  scoreLedger.rebuild(runs, {});
  const afterResp = await fetch(`${base}/api/harness-scores?days=30&source=aggregate`, { headers: auth });
  const after = await afterResp.json();
  assert.equal(after.scores.source.aggregate, 'disk');
  assert.equal(after.scores.harnesses.length, 2);
  const auto = await (await fetch(`${base}/api/harness-scores?days=30`, { headers: auth })).json();
  assert.equal(auto.scores.source.aggregate, 'disk');
  assert.equal(JSON.stringify(auto).includes(SECRET_OUTPUT), false);
  // 解释与 auto 卡片同源（读账本时分数一致，而不是退回派生得到空分）
  const autoExplain = await (
    await fetch(`${base}/api/harness-scores/alpha/explain?days=30`, { headers: auth })
  ).json();
  const autoAlpha = auto.scores.harnesses.find((item) => item.harnessId === 'alpha');
  assert.equal(autoExplain.explain.source.aggregate, 'disk');
  assert.equal(autoExplain.explain.score, autoAlpha.score);

  // 设置严格清洗：assignInfluence 只保留 assist/off（未知值回 assist，显式 off 保留）
  const patched = await fetch(`${base}/api/settings`, {
    method: 'PATCH',
    headers: json,
    body: JSON.stringify({
      empiricalScoring: {
        enabled: false,
        assignInfluence: 'auto',
        halfLifeDays: 10,
        thetaPrior: 6,
        excludeHarnesses: ['beta', '../evil'],
      },
    }),
  });
  assert.equal(patched.status, 200);
  const saved = await patched.json();
  assert.deepEqual(saved.settings.empiricalScoring, {
    enabled: false,
    assignInfluence: 'assist',
    halfLifeDays: 10,
    thetaPrior: 6,
    resetAt: '',
    excludeHarnesses: ['beta'],
    explorationRate: 0,
  });
  const offPatched = await fetch(`${base}/api/settings`, {
    method: 'PATCH',
    headers: json,
    body: JSON.stringify({
      empiricalScoring: { ...saved.settings.empiricalScoring, assignInfluence: 'off' },
    }),
  });
  assert.equal(offPatched.status, 200);
  assert.equal((await offPatched.json()).settings.empiricalScoring.assignInfluence, 'off');
  const disabled = await (await fetch(`${base}/api/harness-scores?days=30`, { headers: auth })).json();
  assert.equal(disabled.scores.disabled, true);
  assert.deepEqual(disabled.scores.harnesses, []);
  assert.ok(disabled.scores.notes.some((note) => note.includes('评分展示已关闭')));
  assert.equal(fs.existsSync(path.join(dataDir, 'scores', 'aggregate.json')), true);
});

test('API 解释：维度公式/先验与实证权重/样本摘要无正文、无被拒原因是空列表', async (t) => {
  const { base, auth, scoreLedger, runs } = await boot(t);
  scoreLedger.rebuild(runs, {});
  const resp = await fetch(
    `${base}/api/harness-scores/alpha/explain?days=30&source=derived&projectId=prj_aaaa111111111111`,
    { headers: auth },
  );
  assert.equal(resp.status, 200);
  const { explain } = await resp.json();
  assert.equal(explain.harnessId, 'alpha');
  assert.equal(explain.policyVersion, '1.0-batch1');
  assert.equal(explain.dimensions.length, 6);
  const reliability = explain.dimensions.find((dim) => dim.key === 'reliability');
  assert.ok(reliability.score != null);
  assert.ok(reliability.formula.length > 0);
  assert.equal(typeof reliability.priorWeight, 'number');
  assert.equal(typeof reliability.empiricalWeight, 'number');
  assert.ok(Math.abs(reliability.priorWeight + reliability.empiricalWeight - 1) < 1e-3);
  assert.equal(explain.dimensions.find((dim) => dim.key === 'review').weight, 0.16);
  assert.equal(explain.policy.assignInfluence, 'assist');
  assert.ok(explain.policy.formulas.shrinkage);
  assert.deepEqual(explain.rejectedReasons, []);
  assert.equal(explain.rejectedNote, 'assignment_audit_not_available');
  assert.ok(Array.isArray(explain.samples));
  assert.ok(explain.samples.length >= 1);
  for (const sample of explain.samples) {
    assert.deepEqual(Object.keys(sample).sort(), [
      'at',
      'bucketKey',
      'mode',
      'result',
      'role',
      'runId',
      'taskId',
      'taskType',
    ]);
  }
  assert.equal(explain.samples[0].runId, 'run_api000001');
  const text = JSON.stringify(explain);
  for (const secret of [SECRET_PROMPT, SECRET_OUTPUT, SECRET_TITLE, SECRET_PATH, '秘密任务描述']) {
    assert.equal(text.includes(secret), false, `解释响应不应包含敏感内容：${secret}`);
  }
  // 未知 Harness：返回空维度而非 0
  const missing = await (
    await fetch(`${base}/api/harness-scores/ghost/explain?days=30`, { headers: auth })
  ).json();
  assert.equal(missing.explain.score, null);
  assert.equal(
    missing.explain.dimensions.every((dim) => dim.score == null),
    true,
  );
  assert.equal(missing.explain.samples.length, 0);
  // 参数错误与畸形 harness id（__proto__ / constructor / ..）
  const bad = await fetch(`${base}/api/harness-scores/alpha/explain?days=bad`, { headers: auth });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).code, 'score_days_invalid');
  for (const evil of ['__proto__', 'constructor']) {
    const resp = await fetch(`${base}/api/harness-scores/${evil}/explain?days=30`, { headers: auth });
    assert.equal(resp.status, 400, evil);
    assert.equal((await resp.json()).code, 'score_harness_invalid');
  }
  // 路径穿越式 id 会被 URL 规范化或直接拒绝，绝不能返回评分数据
  const traversal = await fetch(`${base}/api/harness-scores/../explain?days=30`, { headers: auth });
  assert.ok([400, 404].includes(traversal.status));
});
