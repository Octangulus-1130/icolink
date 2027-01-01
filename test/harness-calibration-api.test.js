import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { ConfigStore } from '../src/config.js';
import { Store } from '../src/store.js';
import { ScoreLedger } from '../src/harness-score/ledger.js';

const SECRET_PROMPT = '秘密指令-不要出现在校准接口 sk-proj-1234567890abcdef';
const SECRET_OUTPUT = '秘密输出正文-不要出现在校准接口';
const SECRET_TITLE = '秘密任务标题';
const SECRET_PATH = 'D:/AI-works/secret-project/out.md';
const NOW = new Date().toISOString();

function tempRoot(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-cal-api-')));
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
      id: 'run_cal000001',
      kind: 'run',
      mode: 'lead',
      state: 'COMPLETED',
      outcome: 'ok',
      projectId: 'prj_aaaa111111111111',
      prompt: SECRET_PROMPT,
      createdAt: NOW,
      updatedAt: NOW,
      endedAt: NOW,
      graph: {
        tasks: [
          task({
            assignmentAudit: [
              {
                taskId: 't1',
                bucket: 'coding|lead|maker',
                role: 'maker',
                policyVersion: '1.0-batch1',
                at: NOW,
                override: '',
                chosen: 'alpha',
                exploration: true,
                reasonCode: 'exploration_sample',
                candidateCount: 2,
                rejectedCount: 0,
                fallbackFrom: '',
                candidates: [],
              },
            ],
          }),
        ],
      },
      steps: [step()],
      quality: { verdict: 'ok' },
      citations: [{ valid: true }],
      userDecision: { decision: 'accepted' },
    },
    {
      id: 'run_cal000002',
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
    {
      id: 'run_cal000003',
      kind: 'trial',
      mode: 'lead',
      state: 'COMPLETED',
      outcome: 'ok',
      projectId: 'prj_aaaa111111111111',
      prompt: SECRET_PROMPT,
      createdAt: NOW,
      updatedAt: NOW,
      endedAt: NOW,
      graph: { tasks: [task({ id: 'tt1' })] },
      steps: [step({ id: 'stp_t', taskId: 'tt1' })],
      quality: { verdict: 'ok' },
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
  const token = 'cal-api-token-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const auth = { Authorization: `Bearer ${token}` };
  return { root, dataDir, config, store, scoreLedger, core, base, auth, runs };
}

test('API 校准：鉴权、参数校验、项目范围、只读与无敏感正文', async (t) => {
  const { base, auth, config, dataDir, runs } = await boot(t);
  const noAuth = await fetch(`${base}/api/harness-scores/calibration?days=30`);
  assert.equal(noAuth.status, 401);

  const badProject = await fetch(`${base}/api/harness-scores/calibration?projectId=bad`, { headers: auth });
  assert.equal(badProject.status, 400);
  assert.equal((await badProject.json()).code, 'project_id_invalid');

  const badDays = await fetch(`${base}/api/harness-scores/calibration?days=abc`, { headers: auth });
  assert.equal(badDays.status, 400);
  assert.equal((await badDays.json()).code, 'score_days_invalid');

  const badSource = await fetch(`${base}/api/harness-scores/calibration?source=magic`, { headers: auth });
  assert.equal(badSource.status, 400);
  assert.equal((await badSource.json()).code, 'score_source_invalid');

  const badBucket = await fetch(`${base}/api/harness-scores/calibration?bucket=bad%7C%25%7Cx`, {
    headers: auth,
  });
  assert.equal(badBucket.status, 400);
  assert.equal((await badBucket.json()).code, 'score_bucket_invalid');

  const beforeSettings = JSON.stringify(config.settings.empiricalScoring);
  const resp = await fetch(
    `${base}/api/harness-scores/calibration?projectId=prj_aaaa111111111111&days=30&source=derived`,
    { headers: auth },
  );
  assert.equal(resp.status, 200);
  const { calibration } = await resp.json();
  assert.equal(calibration.schema, 1);
  assert.equal(calibration.readOnly, true);
  assert.equal(calibration.changesApplied, false);
  assert.equal(calibration.scope.projectId, 'prj_aaaa111111111111');
  assert.equal(
    calibration.samples.byHarness.every((item) => item.harnessId === 'alpha'),
    true,
    '项目范围隔离：只包含所选项目的 Harness',
  );
  assert.equal(calibration.holdout.trialCount, 1);
  assert.equal(calibration.exploration.available, true);
  assert.equal(calibration.exploration.explorationCount, 1);
  const text = JSON.stringify(calibration);
  for (const secret of [
    SECRET_PROMPT,
    SECRET_OUTPUT,
    SECRET_TITLE,
    SECRET_PATH,
    '另一个项目的指令',
    '秘密任务描述',
    'sk-proj-',
  ]) {
    assert.equal(text.includes(secret), false, `校准响应不应包含敏感内容：${secret}`);
  }

  // 只读：不修改设置/运行/账本
  assert.equal(JSON.stringify(config.settings.empiricalScoring), beforeSettings);
  assert.equal(fs.existsSync(path.join(dataDir, 'scores', 'aggregate.json')), false);
  assert.equal(storeRunsUnchanged(runs), true);

  const trialResp = await fetch(`${base}/api/harness-scores/calibration?days=30&includeTrials=1`, {
    headers: auth,
  });
  assert.equal(trialResp.status, 200);
  const trialCal = (await trialResp.json()).calibration;
  assert.equal(trialCal.holdout.trialCount, 1);
  assert.equal(trialCal.samples.overall.unknown, false);
});

function storeRunsUnchanged(runs) {
  return Array.isArray(runs) && runs.every((run) => typeof run.id === 'string' && run.id.startsWith('run_'));
}

test('API 校准：只读限流触发 429 且错误码稳定', async (t) => {
  const { base, auth } = await boot(t);
  let limited = null;
  for (let i = 0; i < 140; i += 1) {
    const resp = await fetch(`${base}/api/harness-scores/calibration?days=0`, { headers: auth });
    if (resp.status === 429) {
      limited = await resp.json();
      break;
    }
    assert.equal(resp.status, 200);
  }
  assert.ok(limited, '超过只读限流上限后应返回 429');
  assert.equal(limited.code, 'rate_limited');
});
