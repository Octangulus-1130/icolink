/**
 * 阶段 4A：报告/导出/诊断的治理摘要（交接/finding/合并冲突/校准口径/模板版本）。
 * 覆盖脱敏（SECRET_* 与绝对路径）、有界、旧记录兼容与离线安全边界。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { renderRunHtmlReport } from '../src/report-html.js';
import { buildProjectBundle, buildRunBundle, renderReport } from '../src/export.js';
import { buildDiagnosticsBundle } from '../src/diagnostics.js';
import { startServer } from '../src/server.js';

const SECRET = 'sk-SECRET_injected_1234567890abcdefghijklmnop';
const SECRET_SENTINEL = 'SECRET_INJECT_ABC123';
const ABS_WIN = 'C:\\Users\\alice\\secret\\a.md';
const ABS_POSIX = '/home/bob/private/b.md';

function baseRun(overrides = {}) {
  return {
    id: 'run_gov0001',
    kind: 'run',
    prompt: '整理治理报告',
    title: '治理报告',
    mode: 'lead',
    state: 'COMPLETED',
    outcome: 'ok',
    projectId: 'prj_aaaaaaaa11111111',
    cwd: 'D:\\work\\demo',
    harnessIds: ['alpha', 'beta'],
    workflowId: 'wf_abcd1234',
    workflowName: '发布检查模板',
    workflowVersion: 3,
    workflowFingerprint: 'f'.repeat(64),
    createdAt: '2026-12-24T00:00:00.000Z',
    endedAt: '2026-12-24T00:05:00.000Z',
    steps: [
      {
        id: 'stp_1',
        harnessId: 'alpha',
        name: '甲',
        state: 'COMPLETED',
        output: '完成',
        durationMs: 1000,
        usage: { tokens: 120, tokensSource: 'measured', costSource: 'unknown', source: 'measured' },
      },
      {
        id: 'stp_2',
        harnessId: 'beta',
        name: '乙',
        state: 'COMPLETED',
        output: '完成',
        durationMs: 900,
        usage: { tokens: 80, tokensSource: 'measured', costSource: 'measured', costUsd: 0.01 },
      },
    ],
    graph: {
      tasks: [
        {
          id: 't1',
          title: `整理合同 ${SECRET_SENTINEL} ${ABS_WIN}`,
          assignedHarness: 'alpha',
          status: 'COMPLETED',
          assignmentAudit: [
            {
              taskId: 't1',
              bucket: 'review|lead|maker',
              role: 'maker',
              policyVersion: '1.0-batch1',
              at: '2026-12-24T00:01:00.000Z',
              chosen: 'alpha',
              exploration: true,
              reasonCode: 'exploration_sample',
              candidateCount: 2,
              rejectedCount: 0,
            },
            {
              taskId: 't1',
              bucket: 'review|lead|maker',
              role: 'maker',
              policyVersion: '1.0-batch1',
              at: '2026-12-24T00:02:00.000Z',
              chosen: 'alpha',
              exploration: false,
              reasonCode: '',
              candidateCount: 2,
              rejectedCount: 0,
            },
          ],
          reviews: [
            {
              status: 'REQUEST_CHANGES',
              revision: 1,
              reviewerId: 'beta',
              findings: [
                {
                  id: 'f-open',
                  severity: 'high',
                  category: 'review',
                  status: 'open',
                  description: `缺少引用 ${SECRET} ${ABS_POSIX}`,
                  suggestion: `补充来源 ${SECRET_SENTINEL}`,
                  firstRevision: 1,
                  lastRevision: 1,
                  occurrences: 1,
                  raisedByHarnessId: 'beta',
                },
              ],
            },
          ],
        },
        {
          id: 't2',
          title: '复核结构',
          assignedHarness: 'beta',
          status: 'COMPLETED',
          needsHuman: true,
          reviews: [
            {
              status: 'PASS',
              revision: 2,
              reviewerId: 'alpha',
              findings: [
                {
                  id: 'f-risk',
                  severity: 'medium',
                  category: 'review',
                  status: 'open',
                  description: '可接受风险描述',
                  firstRevision: 1,
                  lastRevision: 2,
                  occurrences: 1,
                  raisedByHarnessId: 'alpha',
                },
              ],
            },
          ],
        },
      ],
    },
    findingDecisions: [
      {
        taskId: 't2',
        findingId: 'f-risk',
        action: 'accept-risk',
        at: '2026-12-24T00:04:00.000Z',
        note: `用户接受风险 ${SECRET}`,
      },
    ],
    workspaceIsolation: 'task',
    mergeReport: {
      applied: [{ path: 'src/done.ts', taskId: 't1', op: 'modify', sha256: 'a'.repeat(64) }],
      conflicts: [
        {
          path: 'src/shared.ts',
          taskId: 't1',
          otherTaskId: 't2',
          reason: 'base_changed',
          resolved: false,
          baseSha256: 'b'.repeat(64),
          taskSha256: 'c'.repeat(64),
          currentSha256: 'd'.repeat(64),
        },
        {
          path: 'docs/ok.md',
          taskId: 't2',
          reason: 'source_missing',
          resolved: true,
          baseSha256: 'e'.repeat(64),
          taskSha256: '',
          currentSha256: 'f'.repeat(64),
        },
      ],
      decisions: [
        {
          path: 'docs/ok.md',
          taskId: 't2',
          action: 'keep-base',
          note: `保留基线 ${SECRET} ${ABS_WIN}`,
          at: '2026-12-24T00:03:00.000Z',
        },
      ],
      needsHuman: true,
    },
    ...overrides,
  };
}

function baseKnowledge() {
  return [
    {
      id: 'knowledge-001',
      kind: 'decision',
      type: 'decision',
      status: 'resolved',
      conflictState: 'none',
      verification: 'verified',
      stage: 'confirmed',
      content: `选择方案 A ${SECRET}`,
      sourceHarness: 'alpha',
      createdAt: '2026-12-24T00:01:00.000Z',
    },
    {
      id: 'knowledge-002',
      kind: 'claim',
      type: 'claim',
      status: 'open',
      conflictState: 'open',
      verification: 'disputed',
      conflictsWith: ['knowledge-001'],
      stage: 'draft',
      content: `主张 B <script>alert(1)</script> ${SECRET_SENTINEL} ${ABS_WIN}`,
      sourceHarness: 'beta',
      createdAt: '2026-12-24T00:02:00.000Z',
    },
  ];
}

function baseBoard(run) {
  return {
    runId: run.id,
    createdAt: '2026-12-24T00:00:00.000Z',
    prompt: `黑板提示 ${SECRET} ${ABS_WIN}`,
    text: `黑板总览 ${ABS_POSIX}`,
    entries: [
      {
        stepId: 'stp_1',
        harnessId: 'alpha',
        name: '甲',
        label: '成员',
        role: 'member',
        status: 'ok',
        excerpt: `片段内容 ${SECRET_SENTINEL} ${ABS_WIN}`,
      },
    ],
  };
}

function fakeManager() {
  return {
    list: () => [],
    stats: () => ({}),
    readArtifactBytes: async () => {
      throw new Error('no');
    },
  };
}

test('阶段4A HTML 报告：交接/交接冲突/finding/合并冲突/校准口径/模板版本齐全且脱敏有界', () => {
  const run = baseRun();
  const html = renderRunHtmlReport({
    run,
    artifacts: [],
    knowledge: baseKnowledge(),
    board: baseBoard(run),
    exportedAt: '2026-12-24T07:00:00.000Z',
  });
  assert.match(html, /^<!doctype html>/i);
  assert.equal(/<script\b/i.test(html), false, '报告不能包含脚本');
  assert.equal(/<link\b/i.test(html), false);
  assert.equal(/https?:\/\//i.test(html), false);

  for (const heading of ['交接', 'Finding 生命周期', '合并冲突', '校准', '模板']) {
    assert.ok(html.includes(heading), `报告应包含治理区块：${heading}`);
  }
  assert.match(html, /knowledge-002/);
  assert.match(html, /未决冲突/);
  assert.match(html, /base_changed/);
  assert.match(html, /src[\\/]shared\.ts/);
  assert.match(html, /keep-base/);
  assert.match(html, /f-open/);
  assert.match(html, /缺少引用/);
  assert.match(html, /accept-risk|accepted-risk/);
  assert.match(html, /发布检查模板/);
  assert.match(html, /v3|版本 3/);
  assert.match(html, /只读/);
  assert.match(html, /探索/);
  assert.match(html, /费用未知/);

  assert.equal(html.includes(SECRET), false, '不能泄露注入密钥');
  assert.equal(html.includes(SECRET_SENTINEL), false, '不能泄露 SECRET_* 哨兵');
  for (const abs of ['C:\\Users\\alice', 'alice\\secret', '/home/bob', 'bob/private', 'D:\\work\\demo']) {
    assert.equal(html.includes(abs), false, `不能泄露绝对路径片段：${abs}`);
  }
  assert.equal(html.includes('<script'), false);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('阶段4A HTML 报告：旧运行没有治理字段时兼容生成，不报错', () => {
  const oldRun = {
    id: 'run_old0001',
    prompt: '旧运行',
    title: '旧运行',
    mode: 'broadcast',
    state: 'COMPLETED',
    cwd: 'D:\\work\\old',
    harnessIds: ['alpha'],
    createdAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:01:00.000Z',
    steps: [],
    graph: { tasks: [] },
  };
  const html = renderRunHtmlReport({ run: oldRun, artifacts: [], exportedAt: '2026-12-24T07:00:00.000Z' });
  assert.match(html, /摘要/);
  assert.match(html, /交接/);
  assert.match(html, /Finding 生命周期/);
  assert.match(html, /只读/);
  assert.equal(html.includes('<script'), false);
});

test('阶段4A HTML 报告：超大治理输入也有界', () => {
  const run = baseRun();
  const knowledge = Array.from({ length: 200 }, (_, i) => ({
    id: `knowledge-${String(i + 1).padStart(3, '0')}`,
    kind: i % 2 ? 'claim' : 'decision',
    status: 'open',
    conflictState: i < 6 ? 'open' : 'none',
    conflictsWith: i < 6 ? ['knowledge-001'] : [],
    verification: i < 6 ? 'disputed' : 'pending',
    content: `条目 ${i} ${SECRET} ${ABS_WIN} ${'长'.repeat(4000)}`,
  }));
  const board = {
    runId: run.id,
    prompt: `黑板 ${SECRET} ${'字'.repeat(4000)}`,
    text: `总览 ${ABS_WIN} ${'文'.repeat(8000)}`,
    entries: Array.from({ length: 100 }, (_, i) => ({
      stepId: `s${i}`,
      harnessId: 'alpha',
      name: `成员${i}`,
      label: '成员',
      status: 'ok',
      excerpt: `片段 ${i} ${SECRET} ${ABS_WIN} ${'段'.repeat(2000)}`,
    })),
  };
  const html = renderRunHtmlReport({
    run,
    artifacts: [],
    knowledge,
    board,
    exportedAt: '2026-12-24T07:00:00.000Z',
  });
  assert.ok(html.length < 180_000, `HTML 体积应有界，当前 ${html.length}`);
  assert.equal(html.includes(SECRET), false);
  assert.equal(html.includes('C:\\Users\\alice'), false);
  const occurrences = (html.match(/knowledge-\d{3}/g) || []).length;
  assert.ok(occurrences < 80, `条目应有界，当前出现 ${occurrences} 次`);
});

test('阶段4A 导出：Markdown 与 summary.json 含治理摘要、模板版本、有界脱敏', async () => {
  const run = baseRun();
  const bundle = await buildRunBundle({
    run,
    manager: fakeManager(),
    knowledge: baseKnowledge(),
    board: baseBoard(run),
    include: ['report', 'json', 'knowledge', 'board'],
    exportedAt: '2026-12-24T07:00:00.000Z',
  });
  const report = bundle.entries.find((item) => item.name === 'report.md').data.toString('utf8');
  for (const needle of [
    '交接',
    'Finding',
    '合并冲突',
    '校准',
    '发布检查模板',
    'v3',
    'knowledge-002',
    'base_changed',
    'f-open',
  ]) {
    assert.ok(report.includes(needle), `report.md 应包含：${needle}`);
  }
  const summaryEntry = bundle.entries.find((item) => item.name === 'summary.json');
  assert.ok(summaryEntry, '导出包应包含有界白名单 summary.json');
  const summary = JSON.parse(summaryEntry.data.toString('utf8'));
  assert.equal(summary.template.workflowId, 'wf_abcd1234');
  assert.equal(summary.template.workflowVersion, 3);
  assert.equal(summary.handoff.knowledge.total, 2);
  assert.equal(summary.handoff.knowledge.byKind.claim, 1);
  assert.equal(summary.handoff.knowledge.byStatus.open, 1);
  assert.equal(summary.handoff.knowledge.byConflict.open, 1);
  assert.ok(summary.handoff.unresolvedConflicts.some((item) => item.id === 'knowledge-002'));
  assert.equal(summary.findings.counts.open, 1);
  assert.equal(summary.findings.counts['accepted-risk'], 1);
  assert.ok(summary.findings.items.some((item) => item.id === 'f-open' && item.taskTitle));
  assert.equal(summary.conflicts.workspaceIsolation, 'task');
  assert.equal(summary.conflicts.needsHuman, true);
  assert.ok(
    summary.conflicts.items.some((item) => item.path === 'src/shared.ts' && item.reason === 'base_changed'),
  );
  assert.ok(summary.conflicts.decisions.some((item) => item.action === 'keep-base'));
  assert.equal(summary.calibration.readOnly, true);

  const all = bundle.entries
    .filter((item) => item.name.endsWith('.json') || item.name.endsWith('.md'))
    .map((item) => item.data.toString('utf8'))
    .join('\n');
  assert.equal(all.includes(SECRET), false, '导出内容不能含注入密钥');
  assert.equal(all.includes(SECRET_SENTINEL), false, '导出内容不能含 SECRET_* 哨兵');
  const reportAndSummary = [report, summaryEntry.data.toString('utf8')].join('\n');
  for (const abs of ['C:\\Users\\alice', '/home/bob']) {
    assert.equal(reportAndSummary.includes(abs), false, `报告/summary 不能含绝对路径：${abs}`);
  }
  assert.ok(summaryEntry.data.length < 80_000, `summary.json 应有界，当前 ${summaryEntry.data.length}`);
  const manifest = JSON.parse(
    bundle.entries.find((item) => item.name === 'manifest.json').data.toString('utf8'),
  );
  assert.ok(manifest.counts.summary !== undefined || manifest.notes.some((note) => /summary/.test(note)));
});

test('阶段4A 导出：旧运行无治理字段正常生成；renderReport 直接调用也含治理区块', async () => {
  const oldRun = {
    id: 'run_old0002',
    title: '旧导出',
    mode: 'lead',
    state: 'COMPLETED',
    cwd: '/work',
    harnessIds: ['alpha'],
    prompt: '旧提示',
    steps: [],
    graph: { tasks: [] },
  };
  const md = renderReport({
    run: oldRun,
    artifacts: [],
    knowledge: [],
    exportedAt: '2026-12-24T07:00:00.000Z',
  });
  assert.match(md, /交接/);
  assert.match(md, /Finding/);
  assert.match(md, /校准/);
  const bundle = await buildRunBundle({
    run: oldRun,
    manager: fakeManager(),
    knowledge: [],
    include: ['report', 'json'],
    exportedAt: '2026-12-24T07:00:00.000Z',
  });
  const summary = JSON.parse(
    bundle.entries.find((item) => item.name === 'summary.json').data.toString('utf8'),
  );
  assert.equal(summary.findings.total, 0);
  assert.equal(summary.conflicts.items.length, 0);
  const project = await buildProjectBundle({
    project: { id: 'prj_old000001', name: '旧项目' },
    runs: [oldRun],
    manager: fakeManager(),
    include: ['report', 'json'],
    exportedAt: '2026-12-24T07:00:00.000Z',
  });
  assert.ok(project.entries.some((item) => item.name === `runs/${oldRun.id}/summary.json`));
});

test('阶段4A 诊断包：补充 finding/冲突/探索比例/费用未知覆盖计数摘要且不含正文/路径/密钥', () => {
  const run = baseRun({
    id: 'run_diag0001',
    state: 'FAILED',
    taskType: 'review',
    prompt: `请处理 ${SECRET} ${ABS_WIN}`,
    note: `失败 ${SECRET_SENTINEL} ${ABS_POSIX}`,
  });
  const core = {
    config: {
      settings: {
        workspaceRoots: ['C:/Users/alice/Project'],
        empiricalScoring: { enabled: true, assignInfluence: 'assist', explorationRate: 0.1 },
      },
      data: { settings: {}, secrets: {} },
      secretsSummary: () => ({}),
    },
    store: {
      file: path.join('C:/Users/alice', 'sessions.json'),
      get: (id) => (id === run.id ? run : null),
      list: () => [run],
      historyRuns: () => ({ runs: [run], degraded: false }),
    },
    audit: { dir: '', home: 'C:/Users/alice', roots: ['C:/Users/alice/Project'] },
  };
  const bundle = buildDiagnosticsBundle({
    core,
    appRuntime: { version: '2.5.0', packaged: false },
    now: new Date('2026-12-24T08:00:00.000Z'),
  });
  assert.ok(bundle.summary, '诊断包应有 count-only summary');
  assert.equal(bundle.summary.findings.counts.open, 1);
  assert.equal(bundle.summary.findings.counts['accepted-risk'], 1);
  assert.equal(bundle.summary.conflicts.total, 2);
  assert.equal(bundle.summary.conflicts.unresolved, 1);
  assert.equal(bundle.summary.conflicts.needsHuman, true);
  assert.equal(bundle.summary.exploration.totalAssignments, 2);
  assert.equal(bundle.summary.exploration.explorationCount, 1);
  assert.equal(bundle.summary.exploration.explorationRatio, 0.5);
  assert.equal(bundle.summary.exploration.configuredRate, 0.1);
  assert.equal(bundle.summary.cost.unknown, 1);
  assert.equal(bundle.summary.cost.observations, 2);
  assert.equal(bundle.summary.cost.unknownRate, 0.5);
  const text = JSON.stringify(bundle);
  assert.equal(text.includes(SECRET), false);
  assert.equal(text.includes(SECRET_SENTINEL), false);
  assert.equal(text.includes('alice'), false);
  assert.equal(text.includes('缺少引用'), false, '诊断包不应带 finding 描述正文');
  assert.equal(text.includes('base_changed'), false, '诊断包 summary 只给计数/代码，不写正文');
});

test('阶段4A HTTP：report.html 路由带入知识/黑板并保持脱敏与下载头', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-gov-route-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const run = baseRun({ id: 'run_route001', cwd: dir });
  const token = 'gov-report-token';
  const core = {
    store: {
      get: (id) => (id === run.id ? run : null),
      storage: { readRun: (id) => (id === run.id ? run : null) },
      list: () => [run],
      file: path.join(dir, 'sessions.json'),
    },
    artifacts: { list: () => [] },
    board: { snapshot: () => baseBoard(run) },
    orchestrator: {
      knowledgeOf: (id) => (id === run.id ? { entries: baseKnowledge() } : null),
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
    },
    config: {
      settings: { workspaceRoots: [dir], sandbox: { mode: 'off' }, budget: {} },
      listHarnessesAsync: async () => [],
      secretsSummary: () => ({}),
      mergeHarnesses: () => [],
    },
    projects: { get: () => null, rootsFor: () => [dir], list: () => [] },
    audit: { status: () => ({ writable: true }), prune: () => {}, append: () => {} },
    bridge: { running: false },
  };
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const response = await fetch(`http://127.0.0.1:${server.port}/api/runs/${run.id}/report.html`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(
    response.headers.get('content-disposition') || '',
    /attachment; filename="report-run_route001\.html"/,
  );
  assert.match(html, /交接/);
  assert.match(html, /knowledge-002/);
  assert.match(html, /未决冲突/);
  assert.equal(html.includes(SECRET), false);
  assert.equal(html.includes(SECRET_SENTINEL), false);
  assert.equal(html.includes('alice'), false);
  assert.equal(html.includes('<script'), false);
});
