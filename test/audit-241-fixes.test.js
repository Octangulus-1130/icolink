/* eslint-disable max-lines -- v2.4.1 总审计修复回归测试集中一份，逐项覆盖 P1-01~P2-25。 */
/**
 * v2.4.1 总审计修复批次（P1-01 ~ P1-05 / P2-01 ~ P2-25）回归测试。
 * 覆盖后端项目归属、失败分类、本地化、笔记/沙箱结构化说明、对比负值与
 * 前端静态入口接线；浏览器行为入口见 e2e/ui.e2e.mjs。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startServer } from '../src/server.js';
import { ConfigStore } from '../src/config.js';
import {
  ProjectStore,
  DEFAULT_PROJECT_ID,
  inferProjectForCwd,
  projectOwnerForCwd,
  runMatchesProject,
} from '../src/projects.js';
import { KnowledgeStore } from '../src/knowledge-store.js';
import { filterAndPageRuns } from '../src/history-search.js';
import { Store } from '../src/store.js';
import { normalizeTemplate } from '../src/workflows/schema.js';
import { prepareWorkflowRun } from '../src/workflows/launch.js';
import { FAILURE_KIND, classifyFailure } from '../src/task-graph/errors.js';
import { executeHarness } from '../src/runner.js';
import { probeSandbox } from '../src/sandbox/probe.js';
import { resolveThreadRefs, THREAD_REF_LIMITS } from '../src/thread-refs.js';
import { explainFailure } from '../public/diagnostics.js';
import { setLocale, t } from '../public/i18n.js';
import { budgetRowLabel, budgetRowNote, budgetRowValue } from '../public/app/controllers/budget.js';
import { deltaText, moneyText, qualityCell } from '../public/app/controllers/compare.js';
import { projectIdForCwd } from '../public/project-scope.js';
import { createRunStreamController } from '../public/app/controllers/run-stream.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => fs.readFileSync(path.join(ROOT, relative), 'utf8');

function tempDir(t, prefix = 'icolink-audit241-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

async function bootCore(t, root) {
  const dataDir = path.join(root, '.icolink');
  fs.mkdirSync(dataDir, { recursive: true });
  const config = new ConfigStore(path.join(dataDir, 'config.json'), path.join(dataDir, 'capabilities.json'));
  config.updateSettings({ workspaceRoots: [root], sandbox: { mode: 'off' }, budget: { limits: {} } });
  config.findHarness = (id) =>
    id === 'dsh' ? { id: 'dsh', name: 'DSH', detected: true, streamFormat: 'plain' } : null;
  config.listHarnessesAsync = async () => [
    { id: 'dsh', name: 'DSH', detected: true, streamFormat: 'plain', authStatus: 'ready' },
  ];
  config.secretsSummary = () => ({});
  config.bridgeEndpoint = () => '';
  const projects = new ProjectStore(path.join(dataDir, 'projects.json'), { globalRoots: () => [root] });
  projects.ensureDefault();
  const alpha = path.join(root, 'alpha');
  const beta = path.join(root, 'beta');
  fs.mkdirSync(alpha);
  fs.mkdirSync(beta);
  const projectA = projects.create(
    { name: 'A', cwd: alpha, allowedRoots: [alpha] },
    { globalRoots: [root] },
  ).project;
  const projectB = projects.create(
    { name: 'B', cwd: beta, allowedRoots: [beta] },
    { globalRoots: [root] },
  ).project;
  const store = new Store(path.join(dataDir, 'sessions.json'));
  const started = [];
  const core = {
    config,
    projects,
    store,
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
  const token = 'audit241-token-0123456789';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  return {
    root,
    alpha,
    beta,
    config,
    projects,
    projectA,
    projectB,
    store,
    core,
    started,
    base,
    token,
    auth: { Authorization: `Bearer ${token}` },
    json: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  };
}

test('P1-01 项目归属：按 cwd 推断与旧运行回退匹配', (t) => {
  const root = tempDir(t);
  const alpha = path.join(root, 'alpha');
  const beta = path.join(root, 'beta');
  const alphaSub = path.join(alpha, 'docs');
  fs.mkdirSync(alphaSub, { recursive: true });
  fs.mkdirSync(beta);
  const projects = new ProjectStore(path.join(root, 'projects.json'), { globalRoots: () => [root] });
  projects.ensureDefault();
  const a = projects.create(
    { name: 'A', cwd: alpha, allowedRoots: [alpha] },
    { globalRoots: [root] },
  ).project;
  const b = projects.create({ name: 'B', cwd: beta, allowedRoots: [beta] }, { globalRoots: [root] }).project;

  assert.equal(inferProjectForCwd(projects, alpha, [root])?.id, a.id);
  assert.equal(inferProjectForCwd(projects, alphaSub, [root])?.id, a.id, '子目录也归到项目 A');
  assert.equal(inferProjectForCwd(projects, beta, [root])?.id, b.id);
  assert.equal(inferProjectForCwd(projects, root, [root])?.id, DEFAULT_PROJECT_ID, '未命中项目时归默认项目');

  const legacyA = { id: 'run_legacy01', projectId: '', cwd: alphaSub };
  const explicitB = { id: 'run_explicit1', projectId: b.id, cwd: alpha };
  assert.equal(runMatchesProject(projects, legacyA, a, [root]), true);
  assert.equal(runMatchesProject(projects, legacyA, b, [root]), false);
  assert.equal(runMatchesProject(projects, explicitB, a, [root]), false, '显式归属优先，不按 cwd 串项目');
  assert.equal(runMatchesProject(projects, explicitB, b, [root]), true);

  // 重叠根项目：最长根优先且唯一归属；默认项目不认领命名项目的旧运行
  const outer = projects.create(
    { name: 'Outer', cwd: root, allowedRoots: [root] },
    { globalRoots: [root] },
  ).project;
  const defaultProject = projects.get(DEFAULT_PROJECT_ID);
  assert.equal(projectOwnerForCwd(projects, alphaSub, [root])?.id, a.id);
  assert.equal(runMatchesProject(projects, legacyA, a, [root]), true);
  assert.equal(runMatchesProject(projects, legacyA, outer, [root]), false, '重叠根不能重复认领');
  assert.equal(
    runMatchesProject(projects, legacyA, defaultProject, [root]),
    false,
    '默认项目不能泄漏命名项目旧运行',
  );

  // 归档项目目录：新运行推断失败关闭，旧运行仍归归档项目（导出/历史可查）
  const gamma = path.join(root, 'gamma');
  fs.mkdirSync(gamma);
  const archived = projects.create(
    { name: 'G', cwd: gamma, allowedRoots: [gamma] },
    { globalRoots: [root] },
  ).project;
  projects.archive(archived.id, true);
  assert.equal(inferProjectForCwd(projects, gamma, [root]), null, '归档项目不应被新运行推断选中');
  const archivedOwner = projectOwnerForCwd(projects, gamma, [root]);
  assert.equal(archivedOwner?.id, archived.id);
  const legacyG = { id: 'run_legacyg1', projectId: '', cwd: gamma };
  assert.equal(runMatchesProject(projects, legacyG, archivedOwner, [root]), true);
  assert.equal(runMatchesProject(projects, legacyG, defaultProject, [root]), false);

  // 知识库旧记录同样按唯一归属匹配，默认项目不会拿到命名项目的旧知识
  const knowledge = new KnowledgeStore({ root: path.join(root, 'knowledge') });
  knowledge.saveRun(
    {
      runId: 'run_knowlegacy',
      projectId: '',
      workspace: alphaSub,
      title: '旧知识',
      createdAt: '2026-12-20T00:00:00.000Z',
    },
    {
      entries: [
        {
          id: 'knowledge-001',
          type: 'fact',
          content: '旧项目知识',
          createdAt: '2026-12-20T00:00:00.000Z',
          updatedAt: '2026-12-20T00:00:00.000Z',
        },
      ],
    },
  );
  const ownerOf = (workspace) => projectOwnerForCwd(projects, workspace, [root])?.id || '';
  assert.equal(knowledge.search({ projectId: a.id, projectOwnerOf: ownerOf }).entries.length, 1);
  assert.equal(knowledge.search({ projectId: defaultProject.id, projectOwnerOf: ownerOf }).entries.length, 0);
  assert.equal(knowledge.search({ projectId: outer.id, projectOwnerOf: ownerOf }).entries.length, 0);

  // 历史搜索的项目筛选也按同一唯一归属匹配旧运行
  const legacyRunRow = {
    id: 'run_legacy01',
    projectId: '',
    cwd: alphaSub,
    title: '旧运行',
    prompt: '旧运行',
    createdAt: '2026-12-20T00:00:00.000Z',
  };
  assert.equal(
    filterAndPageRuns([legacyRunRow], { projectId: a.id }, { projectOwnerOf: ownerOf }).items.length,
    1,
  );
  assert.equal(
    filterAndPageRuns([legacyRunRow], { projectId: defaultProject.id }, { projectOwnerOf: ownerOf }).items
      .length,
    0,
  );
  assert.equal(
    filterAndPageRuns([legacyRunRow], { projectId: outer.id }, { projectOwnerOf: ownerOf }).items.length,
    0,
  );

  // 前端 cwd → projectId 匹配（大小写/分隔符归一）
  const list = projects.list({ includeArchived: true });
  assert.equal(projectIdForCwd(list, alphaSub.replace(/\//g, '\\')), a.id);
  assert.equal(projectIdForCwd(list, beta), b.id);
  assert.equal(projectIdForCwd(list, path.join(path.dirname(root), 'elsewhere-icolink')), '');
  assert.match(
    read('public/app/controllers/run-stream.js'),
    /projectIdForCwd\(state\.projects, state\.cwd\)/,
  );
  assert.match(read('public/workflows/runtime.js'), /projectIdForCwd\(state\.projects, state\.cwd\)/);
});

test('P1-01 GUI 运行、工作流运行与项目导出/列表/任务归属一致', async (t) => {
  const root = tempDir(t);
  const ctx = await bootCore(t, root);

  const created = await fetch(`${ctx.base}/api/run`, {
    method: 'POST',
    headers: ctx.json,
    body: JSON.stringify({
      prompt: 'GUI 任务',
      harnessIds: ['dsh'],
      cwd: ctx.alpha,
      workspace: ctx.alpha,
      confirm: true,
    }),
  });
  assert.equal(created.status, 201);
  assert.equal(ctx.started.at(-1).projectId, ctx.projectA.id, '未显式传 projectId 时后端按 cwd 推断');

  const crossed = await fetch(`${ctx.base}/api/run`, {
    method: 'POST',
    headers: ctx.json,
    body: JSON.stringify({
      prompt: '跨项目',
      harnessIds: ['dsh'],
      cwd: ctx.alpha,
      projectId: ctx.projectB.id,
      confirm: true,
    }),
  });
  assert.equal(crossed.status, 403, '显式项目与 cwd 不匹配必须拒绝');
  assert.equal((await crossed.json()).code, 'cwd_forbidden');

  const gamma = path.join(root, 'gamma');
  fs.mkdirSync(gamma);
  const archivedProject = ctx.projects.create(
    { name: '已归档', cwd: gamma, allowedRoots: [gamma] },
    { globalRoots: [root] },
  ).project;
  ctx.projects.archive(archivedProject.id, true);
  const archivedRun = await fetch(`${ctx.base}/api/run`, {
    method: 'POST',
    headers: ctx.json,
    body: JSON.stringify({ prompt: '归档目录', harnessIds: ['dsh'], cwd: gamma, confirm: true }),
  });
  assert.equal(archivedRun.status, 409, '归档项目目录未显式传 projectId 也应拒绝新运行');
  assert.equal((await archivedRun.json()).code, 'project_archived');

  const template = normalizeTemplate({
    name: '归属模板',
    defaults: { harnesses: ['dsh'] },
    graph: { tasks: [{ id: 'a', kind: 'agent', title: '执行', description: 'do' }] },
  });
  const prepared = prepareWorkflowRun(ctx.core, template, { cwd: ctx.alpha });
  assert.equal(prepared.projectId, ctx.projectA.id, '工作流运行按 cwd 推断项目归属');
  assert.throws(
    () => prepareWorkflowRun(ctx.core, template, { cwd: ctx.alpha, projectId: ctx.projectB.id }),
    (error) => error.code === 'cwd_forbidden',
  );

  // 旧运行没有 projectId：按 cwd 回退出现在项目 A 的列表/任务/导出里
  const legacy = ctx.store.createRun({
    prompt: '旧运行',
    mode: 'broadcast',
    projectId: '',
    harnessIds: ['dsh'],
    cwd: path.join(ctx.alpha),
    synthesize: false,
    rounds: 1,
  });
  ctx.store.updateRun(legacy.id, {
    state: 'COMPLETED',
    outcome: 'ok',
    graph: {
      tasks: [
        {
          id: 'task-001',
          title: '旧任务',
          status: 'COMPLETED',
          assignedHarness: 'dsh',
          attempts: 1,
          artifacts: [],
        },
      ],
    },
  });
  const runsA = await (
    await fetch(`${ctx.base}/api/projects/${ctx.projectA.id}/runs`, { headers: ctx.auth })
  ).json();
  assert.ok(
    runsA.runs.some((run) => run.id === legacy.id),
    '项目 A 运行列表应包含同 cwd 旧运行',
  );
  const runsB = await (
    await fetch(`${ctx.base}/api/projects/${ctx.projectB.id}/runs`, { headers: ctx.auth })
  ).json();
  assert.equal(
    runsB.runs.some((run) => run.id === legacy.id),
    false,
  );
  const tasksA = await (
    await fetch(`${ctx.base}/api/projects/${ctx.projectA.id}/tasks`, { headers: ctx.auth })
  ).json();
  assert.ok(tasksA.tasks.some((task) => task.runId === legacy.id));

  const exported = await fetch(`${ctx.base}/api/projects/${ctx.projectA.id}/export`, {
    method: 'POST',
    headers: ctx.json,
    body: JSON.stringify({ include: ['json'], dir: ctx.alpha }),
  });
  assert.equal(
    exported.status,
    201,
    `有旧运行的项目不应再报 project_empty：${await exported.clone().text()}`,
  );
  const exportBody = await exported.json();
  assert.ok(exportBody.path && fs.existsSync(exportBody.path));
});

test(
  'P1-04 输出上限失败分类：结构化 reason 与真实 runner 链路都归为 output_limit',
  { timeout: 60_000 },
  async (t) => {
    for (const reason of ['output_limit_raw', 'output_limit_chars']) {
      const info = classifyFailure({ reason, error: 'OUTPUT_LIMIT_EXCEEDED' });
      assert.equal(info.kind, FAILURE_KIND.OUTPUT_LIMIT, reason);
      assert.equal(info.kind, 'output_limit');
      assert.equal(info.retryable, false, `${reason} 不应自动重试`);
      assert.match(info.reason, /输出超过上限/);
    }
    const dir = tempDir(t);
    const harnessFor = (script, extra = {}) => ({
      id: 'out-limit-test',
      name: 'Out Limit Test',
      monogram: 'OL',
      command: process.execPath,
      args: ['-e', script],
      promptMode: 'stdin',
      streamFormat: 'plain',
      timeoutMs: 30_000,
      ...extra,
    });
    const raw = await executeHarness({
      harness: harnessFor(
        'process.stdout.write("-----BEGIN PRIVATE KEY-----\\n");process.stdout.write("A".repeat(9 * 1024 * 1024));',
      ),
      prompt: 'hi',
      cwd: process.cwd(),
      envPassthrough: [],
    });
    assert.equal(raw.state, 'FAILED');
    assert.equal(raw.reason, 'output_limit_raw');
    const rawClass = classifyFailure({ reason: raw.reason, error: raw.error });
    assert.equal(rawClass.kind, 'output_limit');
    assert.equal(rawClass.retryable, false);

    const spillPath = path.join(dir, 'output-spills', 'run_hard-limit.txt');
    const hard = await executeHarness({
      harness: harnessFor('process.stdout.write("A".repeat(4200000));setTimeout(() => {}, 3000);'),
      prompt: 'hi',
      cwd: process.cwd(),
      envPassthrough: [],
      maxOutputChars: 1000,
      spillPath,
    });
    assert.equal(hard.reason, 'output_limit_chars');
    const hardClass = classifyFailure({ reason: hard.reason, error: hard.error });
    assert.equal(hardClass.kind, 'output_limit');
    assert.equal(hardClass.retryable, false);

    const diag = explainFailure({ kind: rawClass.kind, reason: rawClass.reason });
    assert.equal(diag.title, '输出超过上限');
    assert.match(diag.help, /2 MB|上限|截断/);
  },
);

test('P1-05 运行预算条按语言拼标签/数值/说明与三态后缀（英文不露中文）', () => {
  const previous = globalThis.document;
  globalThis.document = { documentElement: {} };
  try {
    const unknownTokens = {
      key: 'maxTokens',
      label: 'Token 用量',
      limit: null,
      used: null,
      source: 'unknown',
      note: '该 CLI 没有回报 token 用量',
      text: '未知',
    };
    setLocale('zh');
    assert.equal(budgetRowLabel(unknownTokens), 'Token 用量');
    assert.equal(budgetRowValue(unknownTokens), '未知');
    assert.equal(budgetRowNote(unknownTokens), '该 CLI 没有回报 token 用量');

    setLocale('en');
    assert.equal(budgetRowLabel(unknownTokens), 'Token usage');
    assert.equal(budgetRowValue(unknownTokens), 'Unknown');
    assert.equal(budgetRowNote(unknownTokens), 'This CLI did not report token usage');

    const cost = {
      key: 'maxCostUsd',
      label: '费用',
      limit: 1.5,
      used: 0.0123,
      source: 'estimated',
      note: '按单价估算，不是账单金额',
      text: 'n/a',
    };
    assert.equal(budgetRowLabel(cost), 'Cost');
    assert.equal(budgetRowValue(cost), '$0.0123 / $1.5000');
    assert.equal(budgetRowNote(cost, 'estimated'), 'Estimated from unit price, not an actual bill');
    const duration = {
      key: 'maxDurationMs',
      label: '总时长',
      limit: 60_000,
      used: 12_000,
      source: 'measured',
      note: '',
      text: 'x',
    };
    assert.equal(budgetRowValue(duration), '12s / 1m 00s');
    const output = {
      key: 'maxOutputChars',
      label: '输出总量',
      limit: 5000,
      used: 1234,
      source: 'measured',
      note: '',
      text: 'x',
    };
    assert.equal(budgetRowValue(output), '1,234 / 5,000 chars');
    const peak = {
      key: 'maxConcurrent',
      label: '并发任务',
      limit: null,
      used: 2,
      source: 'measured',
      note: '峰值并发',
      text: 'x',
    };
    assert.equal(budgetRowNote(peak), 'Peak concurrency');
  } finally {
    setLocale('zh');
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});

test('P2-18 对比负耗时/负费用/零/未知格式与质量列本地化', () => {
  const previous = globalThis.document;
  globalThis.document = { documentElement: {} };
  try {
    setLocale('zh');
    assert.equal(
      deltaText(-5000, (value) => `${value}ms`),
      '-5000ms',
    );
    assert.equal(
      deltaText(5000, (value) => `${value}ms`),
      '+5000ms',
    );
    assert.equal(
      deltaText(0, (value) => `${value}ms`),
      '0ms',
    );
    assert.equal(
      deltaText(null, (value) => `${value}ms`),
      '未知',
    );
    assert.equal(moneyText(-0.0123), '-$0.0123');
    assert.equal(deltaText(-0.0123, moneyText), '-$0.0123');
    assert.equal(deltaText(-0.0123, moneyText), deltaText(-0.0123, moneyText).replace('$-', '-$'));
    assert.equal(moneyText(0), '$0');
    assert.equal(qualityCell('ok'), '正常');
    assert.equal(qualityCell('defective'), '有问题');
    assert.equal(qualityCell('attention'), '需要留意');
    assert.equal(qualityCell(null), '未知');
    setLocale('en');
    assert.equal(qualityCell('ok'), 'Normal');
    assert.equal(qualityCell('defective'), 'problems found');
    assert.equal(deltaText(-0.0123, moneyText), '-$0.0123');
  } finally {
    setLocale('zh');
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});

test('P2-11 话题引用说明返回稳定 noteCode/params，P2-12 沙箱说明返回 noteEn', () => {
  const omitted = resolveThreadRefs({
    refs: [{ kind: 'knowledge', query: 'abc' }],
    run: { projectId: '', threadId: 'run_x' },
    knowledgeStore: null,
    prompt: 'x'.repeat(200),
    maxSectionChars: 1,
  });
  assert.equal(omitted.noteCode, 'refs_budget_omitted');
  assert.deepEqual(omitted.noteParams, { total: 1 });
  assert.match(omitted.note, /参考引用 1 条/);

  const indexOnly = resolveThreadRefs({
    refs: [{ kind: 'knowledge', query: 'abc' }],
    run: { projectId: '', threadId: 'run_x' },
    knowledgeStore: {
      search: () => ({ entries: [{ id: 'knowledge-001', type: 'fact', content: 'x', title: 't' }] }),
    },
    prompt: 'x',
    maxSectionChars: THREAD_REF_LIMITS.maxRefSectionChars,
  });
  assert.ok(
    indexOnly.noteCode === 'refs_budget_omitted' ||
      indexOnly.noteCode === 'refs_index_only' ||
      indexOnly.noteCode === '',
  );

  const win = probeSandbox({ platform: 'win32', pathValue: 'C:\\Windows', exists: () => false });
  assert.match(win.noteEn, /Win32 APIs|Windows/);
  assert.doesNotMatch(win.noteEn, /[\u4e00-\u9fff]/);
  assert.match(read('public/app/controllers/settings.js'), /info\.noteEn/);
  assert.match(read('src/server.js'), /noteEn: probe\.noteEn/);
});

test('P2-10 跨进程取消 202 后舞台停止按钮保持停止中，直到终态确认', async () => {
  const previousWindow = globalThis.window;
  const scheduled = [];
  globalThis.window = {
    setTimeout: (fn) => {
      scheduled.push(fn);
      return scheduled.length;
    },
    clearTimeout: () => {},
  };
  try {
    const state = {
      token: 'token',
      run: { id: 'run_cross001', state: 'RUNNING' },
      currentRunId: 'run_cross001',
      liveRunId: 'run_cross001',
      cancelPending: false,
      cancelPendingRuns: new Set(),
    };
    let applyCount = 0;
    let settleCount = 0;
    let syncCount = 0;
    let toastText = '';
    const controller = createRunStreamController({
      ui: {},
      state,
      TERMINAL: new Set(['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT']),
      composerController: {},
      channelsController: {},
      runViewController: {
        applyRun: () => {
          applyCount += 1;
        },
        settleRunUI: () => {
          settleCount += 1;
        },
        refreshHistory: async () => {},
      },
      request: async (url, options) => {
        if (url.endsWith('/cancel') && options?.method === 'POST') {
          return { run: { id: 'run_cross001', state: 'RUNNING' }, cancelRequested: true };
        }
        return { run: { id: 'run_cross001', state: 'CANCELLED' } };
      },
      notify: (message) => {
        toastText = String(message || '');
      },
      errorText: (error) => String(error?.message || error),
      askConfirm: async () => true,
      canSend: () => false,
      selectedHarnesses: () => [],
      rememberRun: () => {},
      renderHistory: () => {},
      autosizePrompt: () => {},
      setMode: () => {},
      normalizeModeId: (id) => id,
      showBoot: () => {},
      syncRunControls: () => {
        syncCount += 1;
      },
      adoptLiveRun: () => {},
      renderActiveRuns: () => {},
    });
    await controller.cancelRun('run_cross001');
    assert.equal(state.cancelPending, true, '202 后必须保持停止中');
    assert.equal(state.cancelPendingRuns.has('run_cross001'), true);
    assert.match(toastText, /等待它确认/);
    assert.ok(applyCount >= 1 && syncCount >= 1);

    // 首次轮询返回终态 CANCELLED：watchCancelResult 收尾并释放禁用
    assert.ok(scheduled.length >= 1);
    await scheduled[0]();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(settleCount, 1, '跨进程终态确认必须调用 settleRunUI 收尾');
    assert.equal(state.cancelPending, false);
    assert.equal(state.cancelPendingRuns.has('run_cross001'), false);
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test('P2-16/P2-17 取消原因与重跑按钮 label 有英文映射；action label 字面量都有 EN', () => {
  const previous = globalThis.document;
  globalThis.document = { documentElement: {} };
  try {
    setLocale('en');
    assert.equal(t('任务已被取消'), 'Task was cancelled');
    assert.equal(t('打开重跑失败步骤'), 'Open rerun failed steps');
  } finally {
    setLocale('zh');
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
  const enSource = read('public/i18n.js');
  const start = enSource.indexOf('const EN = {');
  const end = enSource.indexOf('\n};', start);
  const EN = new Function(`return ${enSource.slice(start + 'const EN = '.length, end + 2)}`)();
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) files.push(full);
    }
  };
  walk(path.join(ROOT, 'public', 'app'));
  const missing = [];
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    for (const match of source.matchAll(/\{\s*label:\s*'([^']*[\u4e00-\u9fff][^']*)'\s*\}/g)) {
      if (!Object.prototype.hasOwnProperty.call(EN, match[1]))
        missing.push(`${path.basename(file)}: ${match[1]}`);
    }
  }
  assert.deepEqual(missing, [], `action label 缺少英文映射：\n${missing.join('\n')}`);
});

test('P2-01~P2-09/P2-13/P2-19~P2-25 前端入口静态接线', () => {
  const html = read('public/index.html');
  for (const id of [
    'knowledge-stage',
    'knowledge-verification',
    'knowledge-from',
    'knowledge-to',
    'history-project',
    'history-from',
    'history-to',
    'project-budget-agents',
    'project-budget-output',
    'project-budget-concurrent',
    'synth-view',
    'synth-raw',
    'synth-download',
    'wf-import',
    'wf-export',
    'wf-copy',
    'wf-import-file',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 #${id}`);
  }
  const knowledge = read('public/app/controllers/knowledge.js');
  assert.match(knowledge, /\/knowledge`/);
  assert.match(knowledge, /action: 'confirm'/);
  assert.match(knowledge, /action: 'dispute'/);
  assert.match(knowledge, /action: 'verify'/);
  assert.match(knowledge, /action: 'edit'/);
  assert.match(knowledge, /threadId/);
  assert.match(knowledge, /knowledgeStage/);
  const sessionList = read('public/app/session-list.js');
  assert.match(sessionList, /params\.set\('projectId'/);
  assert.match(sessionList, /params\.set\('from'/);
  assert.match(sessionList, /matchLineText/);
  assert.match(sessionList, /h-match/);
  const thread = read('public/app/controllers/thread-context.js');
  assert.doesNotMatch(thread, /if \(!multi\)[\s\S]{0,120}box\.hidden = true/);
  assert.match(thread, /saveQueue/);
  assert.match(thread, /thread-ref-file-from/);
  assert.match(thread, /thread-ref-knowledge-verification/);
  assert.match(thread, /htmlFor = forkId/);
  assert.match(thread, /refs_index_only/);
  assert.match(thread, /await Promise\.resolve\(loadRun/);
  const channels = read('public/app/controllers/channels.js');
  assert.match(channels, /DROP_REASON_TEXT/);
  assert.match(channels, /t\(item\.error\)/);
  assert.match(channels, /bindSynthesisTools/);
  assert.match(channels, /if \(step\.rawTruncated === true\)/);
  const runView = read('public/app/controllers/run-view.js');
  assert.match(runView, /budgetRowValue/);
  assert.match(runView, /eventsPersistResult/);
  assert.match(runView, /\{label\} \{value\} \/ \{total\}（\{percent\}%）/);
  const runActions = read('public/app/controllers/run-actions.js');
  assert.match(runActions, /data\?\.persisted === true/);
  assert.match(runActions, /spill/);
  const app = read('public/app.js');
  assert.doesNotMatch(app, /timelineRunId|timelineRows/);
  assert.doesNotMatch(read('public/run-views.js'), /timelineRowsSignature/);
  assert.doesNotMatch(read('public/styles.css'), /\.run-timeline/);
  const settings = read('public/app/controllers/settings.js');
  assert.doesNotMatch(settings, /setTimeout\(\(\) => \{\s*refreshUpdateStatus/);
  assert.match(settings, /startUpdateWatch/);
  assert.match(settings, /if \(!ctx\.state\?\.token\) return;/);
  assert.match(read('public/app/session-list.js'), /data\.update/);
  const raw = read('public/raw-output.js');
  assert.match(raw, /reason === 'too_large'/);
  assert.match(raw, /原始输出文件超过大小上限/);
  assert.match(read('public/workflows/templates.js'), /\/api\/workflows\/import/);
  assert.match(read('public/workflows/templates.js'), /\/copy/);
  assert.match(read('public/workflows/templates.js'), /\/export/);
  assert.match(read('README.md'), /citationPolicy/);
  assert.match(read('README.md'), /qualityModelReview/);
  assert.match(read('README.md'), /auditRetentionDays/);
  assert.match(read('README.md'), /resourceLimits/);
});

test('P2-14 /api/error 英文表覆盖全部后端 HttpError 错误码（白名单测试）', () => {
  const source = read('public/error-i18n.js');
  const block = source.slice(
    source.indexOf('const EN = {'),
    source.indexOf('\n};', source.indexOf('const EN = {')),
  );
  const enKeys = new Set([...block.matchAll(/^\s{2}([a-z][a-z0-9_]*):/gm)].map((m) => m[1]));
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) files.push(full);
    }
  };
  walk(path.join(ROOT, 'src'));
  const codes = new Set();
  for (const file of files) {
    const s = fs.readFileSync(file, 'utf8');
    let idx = 0;
    while ((idx = s.indexOf('new HttpError(', idx)) !== -1) {
      let i = idx + 'new HttpError('.length;
      let depth = 1;
      let quote = null;
      const args = [];
      let cur = '';
      for (; i < s.length && depth > 0; i += 1) {
        const ch = s[i];
        if (quote) {
          cur += ch;
          if (ch === '\\') {
            cur += s[++i] || '';
            continue;
          }
          if (ch === quote) quote = null;
          continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
          quote = ch;
          cur += ch;
          continue;
        }
        if (ch === '(') {
          depth += 1;
          cur += ch;
          continue;
        }
        if (ch === ')') {
          depth -= 1;
          if (depth === 0) {
            args.push(cur);
            break;
          }
          cur += ch;
          continue;
        }
        if (ch === ',' && depth === 1) {
          args.push(cur);
          cur = '';
          continue;
        }
        cur += ch;
      }
      if (args.length >= 3) {
        const m = /['"]([a-z][a-z0-9_]+)['"]\s*$/.exec(args[2].trim());
        if (m) codes.add(m[1]);
      }
      idx += 14;
    }
  }
  assert.ok(codes.size > 100, `只提取到 ${codes.size} 个错误码，扫描器可能坏了`);
  // 明确允许不在 EN 表里的非用户可见内部码（当前无）
  const allow = new Set();
  const missing = [...codes].filter((code) => !enKeys.has(code) && !allow.has(code)).sort();
  assert.deepEqual(missing, [], `这些后端错误码缺少英文映射：\n${missing.join('\n')}`);
  for (const code of [
    'knowledge_scope_required',
    'knowledge_param_invalid',
    'events_persist_invalid',
    'materials_too_many',
    'thread_context_save_failed',
    'thread_running',
    'project_cwd_forbidden',
    'project_roots_required',
    'trial_missing',
    'run_not_trial',
    'export_dir_relative',
    'workflow_version_invalid',
    'workflow_history_missing',
  ]) {
    assert.equal(enKeys.has(code), true, `缺少 ${code}`);
  }
});
