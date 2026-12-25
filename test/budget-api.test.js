/**
 * P1-3 阶段 A1：HTTP 接口边界。
 *
 * - PATCH /api/settings 能保存/恢复 maxTokens 与 maxCostUsd；
 * - PATCH/GET /api/projects/:id 能保存项目默认预算；
 * - POST /api/budget/preflight 需要令牌，返回生效预算、不可控项、累计与历史参考；
 * - GET /api/budget/usage 按 projectId 返回周/月累计与剩余；
 * - GET /api/runs/:id 与 workspace 响应附带预算累计视图（不破坏旧字段）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { ConfigStore } from '../src/config.js';
import { ProjectStore } from '../src/projects.js';
import { ProjectUsageStore } from '../src/project-usage.js';
import { Store } from '../src/store.js';
import { WorkspaceStore } from '../src/workspace.js';

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-budget-api-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

async function boot(t) {
  const root = tempDir(t);
  const dataDir = path.join(root, '.icolink');
  fs.mkdirSync(dataDir, { recursive: true });
  const config = new ConfigStore(path.join(dataDir, 'config.json'), path.join(dataDir, 'capabilities.json'));
  config.updateSettings({ workspaceRoots: [root], budget: { limits: {} } });
  const projects = new ProjectStore(path.join(dataDir, 'projects.json'), { globalRoots: () => [root] });
  projects.ensureDefault();
  const store = new Store(path.join(dataDir, 'sessions.json'));
  const workspaces = new WorkspaceStore(path.join(dataDir, 'workspaces'));
  const projectUsage = new ProjectUsageStore(path.join(dataDir, 'project-usage.json'));
  const harnesses = {
    workbuddy: { id: 'workbuddy', name: 'WorkBuddy', detected: true, streamFormat: 'claude-json' },
    dsh: { id: 'dsh', name: 'DSH', detected: true, streamFormat: 'dsh-json' },
    gemini: { id: 'gemini', name: 'Gemini', detected: true, streamFormat: 'plain' },
  };
  const started = [];
  const core = {
    config,
    projects,
    store,
    workspaces,
    projectUsage,
    artifacts: { indexRun: async () => {}, list: () => [] },
    board: { snapshot: () => null },
    audit: { status: () => ({ writable: true, lastError: '' }), prune: () => {}, append: () => {} },
    orchestrator: {
      async start(input) {
        started.push(input);
        return store.createRun({
          prompt: input.prompt || '任务',
          mode: input.mode || 'broadcast',
          projectId: input.projectId || '',
          harnessIds: input.harnessIds || ['dsh'],
          cwd: input.cwd || root,
          synthesize: false,
          rounds: 1,
        });
      },
      knowledgeOf: () => null,
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
    },
  };
  // 给 ConfigStore 挂上 UI/路由需要的只读能力。
  core.config.findHarness = (id) => harnesses[id] || null;
  core.config.listHarnessesAsync = async () => Object.values(harnesses);
  const token = 'budget-api-token-0123456789';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const auth = { Authorization: `Bearer ${token}` };
  const json = { ...auth, 'Content-Type': 'application/json' };
  return { root, dataDir, config, projects, store, projectUsage, core, base, auth, json, started, token };
}

test('A1 API：设置页保存/恢复 maxTokens 与 maxCostUsd', async (t) => {
  const { base, json, auth, config } = await boot(t);
  const saved = await fetch(`${base}/api/settings`, {
    method: 'PATCH',
    headers: json,
    body: JSON.stringify({
      budget: {
        policy: 'ask',
        limits: { maxTokens: 50000, maxCostUsd: 0.75, maxRounds: 3 },
      },
    }),
  });
  assert.equal(saved.status, 200);
  const payload = await saved.json();
  assert.equal(payload.settings.budget.limits.maxTokens, 50000);
  assert.equal(payload.settings.budget.limits.maxCostUsd, 0.75);
  assert.equal(payload.settings.budget.policy, 'ask');
  assert.equal(config.settings.budget.limits.maxTokens, 50000);

  // 恢复：清空两项后必须回到 null（不限）。
  const cleared = await fetch(`${base}/api/settings`, {
    method: 'PATCH',
    headers: json,
    body: JSON.stringify({
      budget: { policy: 'stop', limits: { maxTokens: null, maxCostUsd: null } },
    }),
  });
  const clearedBody = await cleared.json();
  assert.equal(clearedBody.settings.budget.limits.maxTokens, null);
  assert.equal(clearedBody.settings.budget.limits.maxCostUsd, null);
  const stateRes = await fetch(`${base}/api/state`, { headers: auth });
  const state = await stateRes.json();
  assert.equal(state.settings.budget.limits.maxTokens, null);
});

test('A1 API：项目默认预算保存/读回，预检使用项目预算并展示不可控项、累计与不同口径', async (t) => {
  const { root, base, json, auth, store, projectUsage } = await boot(t);
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  const createdRes = await fetch(`${base}/api/projects`, {
    method: 'POST',
    headers: json,
    body: JSON.stringify({
      name: '带预算项目',
      cwd: work,
      allowedRoots: [work],
      budget: { policy: 'ask', limits: { maxTokens: 100000, maxCostUsd: 5 } },
    }),
  });
  assert.equal(createdRes.status, 201);
  const project = (await createdRes.json()).project;
  assert.equal(project.budget.limits.maxTokens, 100000);

  // 写入历史与累计，预检应看到边界与不可控提示结构。
  const now = Date.now();
  const run = store.createRun({
    prompt: '历史运行',
    mode: 'broadcast',
    projectId: project.id,
    harnessIds: ['dsh', 'gemini'],
    cwd: work,
    synthesize: false,
    rounds: 1,
  });
  store.updateRun(run.id, {
    state: 'COMPLETED',
    outcome: 'ok',
    startedAt: new Date(now - 50_000).toISOString(),
    endedAt: new Date(now - 10_000).toISOString(),
    budget: {
      policy: 'stop',
      limits: {},
      tokens: { value: 3000, source: 'measured', note: 'DSH 回报的 token 用量' },
      cost: { value: null, source: 'unknown', note: '没有费用数据' },
    },
  });
  projectUsage.recordRun({
    runId: run.id,
    projectId: project.id,
    at: now - 20_000,
    tokens: { value: 3000, source: 'measured' },
    cost: { value: null, source: 'unknown' },
    durationMs: 40_000,
    steps: 1,
  });

  const unauth = await fetch(`${base}/api/budget/preflight`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ harnessIds: ['dsh', 'gemini'] }),
  });
  assert.equal(unauth.status, 401);

  const preflightRes = await fetch(`${base}/api/budget/preflight`, {
    method: 'POST',
    headers: json,
    body: JSON.stringify({
      harnessIds: ['dsh', 'gemini'],
      projectId: project.id,
      cwd: work,
      mode: 'broadcast',
    }),
  });
  assert.equal(preflightRes.status, 200);
  const preflight = await preflightRes.json();
  assert.equal(preflight.budget.limits.maxTokens, 100000);
  assert.equal(preflight.budget.limits.maxCostUsd, 5);
  assert.equal(preflight.budget.policy, 'ask');
  assert.equal(preflight.budget.scope.projectId, project.id);
  assert.equal(preflight.budget.sources.maxTokens, 'project');
  assert.equal(preflight.usageSupport.length, 2);
  const dsh = preflight.usageSupport.find((item) => item.harnessId === 'dsh');
  const gemini = preflight.usageSupport.find((item) => item.harnessId === 'gemini');
  assert.equal(dsh.controllable.cost, false);
  assert.equal(gemini.controllable.tokens, false);
  assert.equal(preflight.usageSupportControllable.tokens, 'partial');
  assert.equal(preflight.usageSupportControllable.cost, 'none');
  assert.equal(preflight.usage.month.tokens.value, 3000);
  assert.equal(preflight.usage.month.cost.value, null);
  assert.equal(preflight.usage.month.cost.source, 'unknown');
  assert.equal(preflight.usage.remaining.month.maxTokens.remaining, 97000);
  assert.equal(preflight.usage.remaining.month.maxCostUsd.remaining, null, '费用不可得时剩余未知');
  assert.equal(preflight.history.sampleCount, 1);
  assert.equal(preflight.history.disclaimer, 'history_reference_only');
  assert.ok(preflight.history.durationMs.min <= preflight.history.durationMs.max);

  // 换到没有同项目/同 Harness 历史的范围：必须明确说明没有历史数据。
  const emptyRes = await fetch(`${base}/api/budget/preflight`, {
    method: 'POST',
    headers: json,
    body: JSON.stringify({ harnessIds: ['workbuddy'], cwd: root }),
  });
  const emptyBody = await emptyRes.json();
  assert.equal(emptyBody.history.sampleCount, 0);
  assert.equal(emptyBody.history.emptyReason, 'no_similar_runs');

  const usageRes = await fetch(`${base}/api/budget/usage?projectId=${encodeURIComponent(project.id)}`, {
    headers: auth,
  });
  assert.equal(usageRes.status, 200);
  const usage = await usageRes.json();
  assert.equal(usage.usage.week.runs, 1);
  assert.equal(usage.usage.month.tokens.value, 3000);
  assert.equal(usage.usage.remaining.week.maxTokens.remaining, 97000);
  assert.equal(usage.budget.limits.maxTokens, 100000);
});

test('A1 API：预检与累计接口边界（400/404/409）与 cwd 匹配项目', async (t) => {
  const { root, base, json, auth, projects, projectUsage } = await boot(t);
  const work = path.join(root, 'edge-work');
  fs.mkdirSync(work);
  const created = projects.create(
    {
      name: '边界项目',
      cwd: work,
      allowedRoots: [work],
      budget: { policy: 'stop', limits: { maxTokens: 500 } },
    },
    { globalRoots: [root] },
  );
  assert.equal(created.ok, true);
  const project = created.project;
  projectUsage.recordRun({
    runId: 'run_edge00001',
    projectId: project.id,
    at: Date.now(),
    tokens: { value: 120, source: 'measured' },
    cost: { value: null, source: 'unknown' },
    durationMs: 1000,
    steps: 1,
  });

  // GET usage 支持用 cwd 匹配同目录项目的默认预算与累计。
  const byCwd = await fetch(`${base}/api/budget/usage?cwd=${encodeURIComponent(work)}`, { headers: auth });
  assert.equal(byCwd.status, 200);
  const cwdBody = await byCwd.json();
  assert.equal(cwdBody.usage.projectId, project.id);
  assert.equal(cwdBody.usage.month.tokens.value, 120);
  assert.equal(cwdBody.budget.limits.maxTokens, 500);

  for (const [body, label] of [
    [{ projectId: 'bad id' }, 'projectId'],
    [{ harnessIds: 'dsh' }, 'harnessIds'],
    [{ cwd: 123 }, 'cwd'],
  ]) {
    const res = await fetch(`${base}/api/budget/preflight`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 400, label);
  }
  const badUsage = await fetch(`${base}/api/budget/usage?projectId=${encodeURIComponent('bad id')}`, {
    headers: auth,
  });
  assert.equal(badUsage.status, 400);
  const longCwd = await fetch(`${base}/api/budget/usage?cwd=${'x'.repeat(401)}`, { headers: auth });
  assert.equal(longCwd.status, 400);

  const missing = 'prj_missing001';
  const pre404 = await fetch(`${base}/api/budget/preflight`, {
    method: 'POST',
    headers: json,
    body: JSON.stringify({ projectId: missing }),
  });
  assert.equal(pre404.status, 404);
  const usage404 = await fetch(`${base}/api/budget/usage?projectId=${missing}`, { headers: auth });
  assert.equal(usage404.status, 404);

  projects.archive(project.id);
  const pre409 = await fetch(`${base}/api/budget/preflight`, {
    method: 'POST',
    headers: json,
    body: JSON.stringify({ projectId: project.id }),
  });
  assert.equal(pre409.status, 409);
  const usage409 = await fetch(`${base}/api/budget/usage?projectId=${project.id}`, { headers: auth });
  assert.equal(usage409.status, 409);
});

test('A1 API：运行读取与工作空间响应附带项目累计视图', async (t) => {
  const { root, base, auth, store, projectUsage } = await boot(t);
  const now = Date.now();
  const run = store.createRun({
    prompt: '带累计的运行',
    mode: 'broadcast',
    projectId: 'prj_default0000',
    harnessIds: ['dsh'],
    cwd: root,
    synthesize: false,
    rounds: 1,
  });
  store.updateRun(run.id, {
    state: 'COMPLETED',
    outcome: 'ok',
    startedAt: new Date(now - 20_000).toISOString(),
    endedAt: new Date(now - 10_000).toISOString(),
    budget: {
      policy: 'stop',
      limits: {},
      usage: [],
      tokens: { value: 100, source: 'measured', note: 'x' },
      cost: { value: null, source: 'unknown', note: '' },
    },
  });
  projectUsage.recordRun({
    runId: run.id,
    projectId: 'prj_default0000',
    at: now - 15_000,
    tokens: { value: 100, source: 'measured' },
    cost: { value: null, source: 'unknown' },
    durationMs: 10_000,
    steps: 1,
  });

  const runRes = await fetch(`${base}/api/runs/${run.id}`, { headers: auth });
  assert.equal(runRes.status, 200);
  const runBody = await runRes.json();
  assert.equal(runBody.budgetUsage.scope.projectId, 'prj_default0000');
  assert.equal(runBody.budgetUsage.month.tokens.value, 100);

  const wsRes = await fetch(`${base}/api/runs/${run.id}/workspace`, { headers: auth });
  assert.equal(wsRes.status, 200);
  const wsBody = await wsRes.json();
  assert.equal(wsBody.workspace.projectId, 'prj_default0000');
  assert.equal(wsBody.budgetUsage.month.tokens.value, 100);
});
