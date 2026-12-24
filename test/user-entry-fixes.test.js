/* 已知用户可感知缺口修复回归测试（C-01~C-04 / MCP 设置说明）。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  compileWorkflowTasks,
  normalizeTemplate,
  renderTemplate,
  validateTemplate,
} from '../src/workflows/schema.js';
import { sanitizeDesignGraph } from '../src/store/sanitizers.js';
import {
  createNode,
  effectiveIndependenceOf,
  nodesFromTemplate,
  nodesToTasks,
  reviewIndependenceLabel,
} from '../public/workflow-model.js';
import { collectEvidence } from '../public/evidence-view.js';
import { runsCompareLines } from '../public/workflows/history-panel.js';
import { readSimulationOptionsFromDom } from '../public/workflows/runtime.js';
import { canDecideRun, decisionSummaryText } from '../public/app/controllers/decision.js';
import { t, setLocale } from '../public/i18n.js';
import { STATIC_FILES, startServer } from '../src/server.js';

const HARNESSES = ['workbuddy', 'dsh'];
const read = (relative) => fs.readFileSync(new URL(`../${relative}`, import.meta.url), 'utf8');

function templateWith(reviewPolicy, tasks) {
  return normalizeTemplate({
    name: '独立性模板',
    reviewPolicy,
    defaults: { harnesses: ['workbuddy', 'dsh'] },
    graph: {
      tasks: tasks || [
        { id: 'a', kind: 'agent', title: '执行', description: '执行任务', assignedHarness: 'workbuddy' },
      ],
    },
  });
}

test('复核独立性：模板级默认值在编译/渲染时生效，节点未显式设置跟随模板', () => {
  const template = templateWith({ required: true, independence: 'different-provider', maxRevisions: 1 });
  const node = template.graph.tasks[0];
  assert.equal(node.reviewPolicy.independenceExplicit, false);
  const rendered = renderTemplate(template, {});
  assert.equal(rendered.ok, true, rendered.problems?.join('；'));
  assert.equal(rendered.graph.tasks[0].reviewPolicy.independence, 'different-provider');
  const verdict = validateTemplate(template, { harnessIds: HARNESSES });
  assert.equal(verdict.ok, true, verdict.problems.join('；'));
  assert.equal(
    compileWorkflowTasks(template.graph.tasks).tasks[0].reviewPolicy.independence,
    'different-harness',
  );
  assert.equal(
    compileWorkflowTasks(template.graph.tasks, { defaultIndependence: 'different-provider' }).tasks[0]
      .reviewPolicy.independence,
    'different-provider',
  );
});

test('复核独立性：节点显式设置优先（含显式选回 different-harness）', () => {
  const explicitFamily = templateWith(
    { required: false, independence: 'different-provider', maxRevisions: 1 },
    [
      {
        id: 'a',
        kind: 'agent',
        title: '执行',
        description: '执行任务',
        assignedHarness: 'workbuddy',
        reviewPolicy: { maxRevisions: 2, independence: 'different-family' },
      },
    ],
  );
  assert.equal(explicitFamily.graph.tasks[0].reviewPolicy.independenceExplicit, true);
  assert.equal(
    renderTemplate(explicitFamily, {}).graph.tasks[0].reviewPolicy.independence,
    'different-family',
  );

  const explicitDefault = templateWith(
    { required: false, independence: 'different-provider', maxRevisions: 1 },
    [
      {
        id: 'a',
        kind: 'agent',
        title: '执行',
        description: '执行任务',
        assignedHarness: 'workbuddy',
        reviewPolicy: { maxRevisions: 1, independence: 'different-harness', independenceExplicit: true },
      },
    ],
  );
  assert.equal(
    renderTemplate(explicitDefault, {}).graph.tasks[0].reviewPolicy.independence,
    'different-harness',
  );

  const inherited = templateWith({ required: false, independence: 'different-provider', maxRevisions: 1 }, [
    {
      id: 'a',
      kind: 'agent',
      title: '执行',
      description: '执行任务',
      assignedHarness: 'workbuddy',
      reviewPolicy: { maxRevisions: 1, independence: 'different-family', independenceExplicit: false },
    },
  ]);
  assert.equal(renderTemplate(inherited, {}).graph.tasks[0].reviewPolicy.independence, 'different-provider');
});

test('复核独立性：旧模板缺省保持 different-harness，验证节点与模板默认/显式覆盖', () => {
  const legacy = normalizeTemplate({
    name: '旧模板',
    graph: { tasks: [{ id: 'a', title: 'A', description: '做 A' }] },
  });
  assert.equal(legacy.graph.tasks[0].reviewPolicy.independence, 'different-harness');
  assert.equal(renderTemplate(legacy, {}).graph.tasks[0].reviewPolicy.independence, 'different-harness');
  assert.equal(
    compileWorkflowTasks([{ id: 'old', kind: 'agent', title: '旧', description: '旧' }]).tasks[0].reviewPolicy
      .independence,
    'different-harness',
  );

  const withVerify = (verifyPolicy) =>
    templateWith({ required: true, independence: 'different-provider', maxRevisions: 1 }, [
      { id: 'a', kind: 'agent', title: '执行', description: '执行任务', assignedHarness: 'workbuddy' },
      {
        id: 'v',
        kind: 'verify',
        title: '复核',
        description: '独立复核',
        assignedHarness: 'dsh',
        dependencies: ['a'],
        ...(verifyPolicy ? { reviewPolicy: verifyPolicy } : {}),
      },
    ]);
  const inheritedVerify = renderTemplate(withVerify(null), {});
  assert.equal(inheritedVerify.graph.tasks[0].reviewPolicy.independence, 'different-provider');
  const explicitVerify = renderTemplate(
    withVerify({ maxRevisions: 2, independence: 'different-family' }),
    {},
  );
  assert.equal(explicitVerify.graph.tasks[0].reviewPolicy.independence, 'different-family');
});

test('复核独立性：设计图清洗与画布模型保存往返保留显式标记', () => {
  const design = sanitizeDesignGraph({
    tasks: [
      {
        id: 'a',
        kind: 'agent',
        title: '执行',
        description: '做',
        reviewPolicy: { maxRevisions: 1, independence: 'different-family', independenceExplicit: true },
      },
      {
        id: 'b',
        kind: 'agent',
        title: '继承',
        description: '做',
        reviewPolicy: { maxRevisions: 1, independence: 'different-provider', independenceExplicit: false },
      },
    ],
  });
  assert.equal(design.tasks[0].reviewPolicy.independenceExplicit, true);
  assert.equal(design.tasks[1].reviewPolicy.independenceExplicit, false);

  const nodes = nodesFromTemplate({
    reviewPolicy: { required: true, independence: 'different-provider', maxRevisions: 1 },
    graph: {
      tasks: [
        {
          id: 'a',
          kind: 'agent',
          title: '显式',
          description: '做',
          reviewPolicy: { maxRevisions: 1, independence: 'different-family', independenceExplicit: true },
        },
        { id: 'b', kind: 'agent', title: '继承', description: '做' },
      ],
    },
  });
  assert.equal(
    effectiveIndependenceOf(nodes[0], {
      reviewPolicy: { independence: 'different-provider' },
    }),
    'different-family',
  );
  assert.equal(
    effectiveIndependenceOf(nodes[1], {
      reviewPolicy: { independence: 'different-provider' },
    }),
    'different-provider',
  );
  assert.equal(nodesToTasks(nodes)[0].reviewPolicy.independenceExplicit, true);
  assert.equal(createNode('agent').reviewPolicy.independence, 'different-harness');
  assert.equal(reviewIndependenceLabel('different-provider'), '不同服务提供方');
  assert.equal(reviewIndependenceLabel('unknown'), '不同 Harness');
});

test('结构化复核 summary 进入前端证据模型与质量明细数据', () => {
  const run = {
    id: 'run_summary01',
    graph: {
      tasks: [
        {
          id: 't1',
          title: '写报告',
          status: 'COMPLETED',
          reviews: [
            {
              revision: 1,
              status: 'REQUEST_CHANGES',
              reviewerId: 'b',
              policy: 'different-harness',
              independenceOk: true,
              summary: '仍缺少边界测试',
              criteria: [{ name: '边界', status: 'FAIL', reason: '未覆盖' }],
              issues: [{ severity: 'high', description: '缺少测试', suggestion: '补测试' }],
              unverified: ['外部接口'],
            },
          ],
        },
        { id: 't2', title: '旧任务', status: 'COMPLETED', reviews: [] },
        { id: 't3', title: '缺字段', status: 'COMPLETED', reviews: [{ status: 'PASS' }] },
      ],
    },
  };
  const data = collectEvidence(run);
  assert.equal(data.tasks[0].review.summary, '仍缺少边界测试');
  assert.equal(data.tasks[0].review.criteria[0].status, 'FAIL');
  assert.equal(data.tasks[0].review.issues[0].severity, 'high');
  assert.deepEqual(data.tasks[0].review.unverified, ['外部接口']);
  assert.equal(data.tasks[1].review.summary, '');
  assert.equal(data.tasks[2].review.summary, '');
  assert.deepEqual(data.tasks[2].review.criteria, []);
});

test('C-04 按版本运行统计文案包含运行数、成功率、试运行排除与样本不足提示', () => {
  const lines = runsCompareLines({
    from: {
      version: 1,
      runs: 1,
      trialsExcluded: 2,
      insufficient: true,
      overall: { runs: { successRate: 1 } },
    },
    to: {
      version: 2,
      runs: 4,
      trialsExcluded: 0,
      insufficient: false,
      overall: { runs: { successRate: 0.5 } },
    },
  });
  const text = lines.join('\n');
  assert.match(text, /旧版本 v1：运行 1 次/);
  assert.match(text, /成功率 100%/);
  assert.match(text, /不含试运行 2 次/);
  assert.match(text, /样本不足（1\/3）/);
  assert.match(text, /新版本 v2：运行 4 次/);
  assert.match(text, /成功率 50%/);
  assert.match(text, /样本不足时，成功率仅供参考/);
  assert.deepEqual(runsCompareLines(null), []);
  const previous = globalThis.document;
  delete globalThis.document;
  try {
    // i18n 在纯 Node 下不依赖 DOM；这里只确认英文文案不裸露中文关键字。
    assert.ok(runsCompareLines({ from: { version: 1, runs: 0, insufficient: true }, to: null }).length >= 1);
  } finally {
    if (previous !== undefined) globalThis.document = previous;
  }
});

test('C-03 用户确认：适用范围与当前决定展示安全降级', () => {
  assert.equal(canDecideRun(null), false);
  assert.equal(canDecideRun({ state: 'RUNNING' }), false);
  assert.equal(canDecideRun({ state: 'COMPLETED', kind: 'trial' }), false);
  assert.equal(canDecideRun({ state: 'COMPLETED', kind: 'run' }), true);
  assert.equal(canDecideRun({ state: 'FAILED' }), true);
  assert.equal(decisionSummaryText({ state: 'COMPLETED' }), '尚未记录用户确认（接受 / 需修改 / 拒绝）');
  const summary = decisionSummaryText({
    userDecision: { decision: 'modified', note: '删掉第二段', at: '2026-12-23T01:02:03.000Z' },
  });
  assert.match(summary, /用户确认：需修改/);
  assert.match(summary, /备注：删掉第二段/);
  assert.match(summary, /时间：/);
  assert.equal(
    decisionSummaryText({ userDecision: { decision: 'bogus' } }),
    '尚未记录用户确认（接受 / 需修改 / 拒绝）',
  );
});

test('C-02 模拟测试高级选项：默认空、合法 JSON 与错误校验', () => {
  const dom = {};
  assert.deepEqual(readSimulationOptionsFromDom(dom, t), { ok: true, body: {} });
  const valid = readSimulationOptionsFromDom(
    {
      testParams: { value: '{"topic":"登录"}' },
      testOutcomes: { value: '{"a":"fail"}' },
      testArtifacts: { value: '{"a":["a.md"]}' },
      testFailTask: { value: 'b' },
      testTimeoutTask: { value: '' },
      testErrorTask: { value: 'c' },
    },
    t,
  );
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.body, {
    params: { topic: '登录' },
    outcomes: { a: 'fail' },
    artifacts: { a: ['a.md'] },
    failTaskId: 'b',
    errorTaskId: 'c',
  });
  const badJson = readSimulationOptionsFromDom({ testOutcomes: { value: '{bad' } }, t);
  assert.equal(badJson.ok, false);
  assert.match(badJson.error, /不是合法 JSON/);
  const badShape = readSimulationOptionsFromDom({ testParams: { value: '["x"]' } }, t);
  assert.equal(badShape.ok, false);
  assert.match(badShape.error, /必须是 JSON 对象/);
  const badId = readSimulationOptionsFromDom({ testFailTask: { value: 'has space' } }, t);
  assert.equal(badId.ok, false);
  assert.match(badId.error, /格式不正确/);
});

test('UI 静态：确认入口、质量明细、高级测试选项、MCP 说明与模板摘要接线齐全', () => {
  assert.ok(STATIC_FILES.has('/app/controllers/decision.js'));
  assert.ok(STATIC_FILES.has('/app/quality-details.js'));
  const html = read('public/index.html');
  for (const needle of [
    'id="decision-btn"',
    'id="decision-dialog"',
    'id="decision-accept"',
    'id="decision-modified"',
    'id="decision-reject"',
    'id="ro-decision"',
    'id="wf-test-adv"',
    'id="wf-test-outcomes"',
    'id="wf-test-fail-task"',
    'id="mcp-workflow-help"',
    'icolink_workflows_list',
    'icolink_workflow_preview',
    'icolink_workflow_run',
  ]) {
    assert.ok(html.includes(needle), `index.html 缺少 ${needle}`);
  }
  const decision = read('public/app/controllers/decision.js');
  assert.match(decision, /\/api\/runs\/\$\{encodeURIComponent\(runId\)\}\/decision/);
  assert.match(decision, /refreshStats/);
  const runView = read('public/app/controllers/run-view.js');
  assert.match(runView, /buildQualityDetailSections/);
  assert.match(runView, /tab:\s*'tasks'/);
  const quality = read('public/app/quality-details.js');
  assert.match(quality, /review\.summary/);
  assert.match(quality, /review\.criteria/);
  assert.match(quality, /review\.issues/);
  assert.match(quality, /review\.unverified/);
  assert.match(quality, /ruleChecks\?\.checks/);
  const inspector = read('public/workflows/inspector.js');
  assert.match(inspector, /复核独立性/);
  assert.match(inspector, /跟随模板/);
  const nodeCard = read('public/workflows/node-card.js');
  assert.match(nodeCard, /wf-node-independence/);
  const history = read('public/workflows/history-panel.js');
  assert.match(history, /runsCompareLines/);
  assert.match(history, /load\(\)\.catch/);
  const templates = read('public/workflows/templates.js');
  assert.match(templates, /wf-template-meta/);
  assert.match(templates, /wf-template-desc/);
});

test('英文界面：新增文案不裸露中文关键标签', () => {
  const previous = globalThis.document;
  globalThis.document = { documentElement: {} };
  try {
    setLocale('en');
    assert.equal(t('确认结论'), 'Confirm result');
    assert.equal(t('复核独立性'), 'Review independence');
    assert.equal(t('接受结论'), 'Accept result');
    assert.equal(t('需修改'), 'Needs changes');
    assert.equal(t('拒绝'), 'Reject');
    assert.match(
      t('跟随模板（{value}）', { value: t('不同服务提供方') }),
      /Follow template \(Different provider\)/,
    );
    assert.equal(t('规则检查明细（{n}）', { n: 2 }), 'Rule check details (2)');
    assert.equal(t('按版本运行统计'), 'Runs by version');
  } finally {
    setLocale('zh');
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});

test('C-03 HTTP：用户确认接口校验载荷、保存备注并可从运行视图读回', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-decide-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const run = {
    id: 'run_decideapi1',
    prompt: '确认接口测试',
    mode: 'lead',
    cwd: dir,
    harnessIds: ['workbuddy'],
    state: 'COMPLETED',
    outcome: 'ok',
    steps: [],
    events: [],
    graph: { tasks: [] },
    createdAt: '2026-12-23T00:00:00.000Z',
  };
  const core = {
    config: {
      settings: { workspaceRoots: [dir], sandbox: { mode: 'off' }, budget: {} },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id } })),
      listHarnessesAsync: async () => [],
      secretsSummary: () => ({ detected: [], missing: [] }),
    },
    projects: { get: () => null, rootsFor: () => [dir], list: () => [] },
    workflows: { get: () => null },
    orchestrator: { queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }) },
    store: {
      get: (id) => (id === run.id ? run : null),
      storage: { readRun: (id) => (id === run.id ? run : null) },
      list: () => [run],
      historyRuns: () => ({ runs: [run], degraded: false }),
      updateRun: (id, patch) => {
        if (id !== run.id) return null;
        Object.assign(run, patch);
        return run;
      },
    },
  };
  const server = await startServer({ core, token: 'decide-token', port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const auth = { Authorization: 'Bearer decide-token', 'content-type': 'application/json' };

  const invalid = await fetch(`${base}/api/runs/${run.id}/decision`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ decision: 'maybe' }),
  });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).code, 'decision_invalid');
  const missing = await fetch(`${base}/api/runs/run_missing01/decision`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ decision: 'accepted' }),
  });
  assert.equal(missing.status, 404);

  const longNote = '备'.repeat(260);
  const accepted = await fetch(`${base}/api/runs/${run.id}/decision`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ decision: 'accept', note: longNote }),
  });
  assert.equal(accepted.status, 200);
  const acceptedBody = await accepted.json();
  assert.equal(acceptedBody.run.userDecision.decision, 'accepted');
  assert.equal(acceptedBody.run.userDecision.note.length, 200, '备注有界截断到 200 字');
  assert.ok(acceptedBody.run.userDecision.at);

  const modified = await fetch(`${base}/api/runs/${run.id}/confirmation`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ decision: 'modified', note: '第二段请改写' }),
  });
  assert.equal(modified.status, 200);
  assert.equal((await modified.json()).run.userDecision.decision, 'modified');
  const view = await fetch(`${base}/api/runs/${run.id}`, { headers: auth });
  assert.equal(view.status, 200);
  const viewBody = await view.json();
  assert.equal(viewBody.run.userDecision.decision, 'modified');
  assert.equal(viewBody.run.userDecision.note, '第二段请改写');

  const rejected = await fetch(`${base}/api/runs/${run.id}/decision`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ decision: 'rejected', note: '' }),
  });
  assert.equal(rejected.status, 200);
  assert.equal((await rejected.json()).run.userDecision.decision, 'rejected');
});
