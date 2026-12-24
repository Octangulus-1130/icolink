/**
 * B-04：结构化溯源报告（provenance.md / provenance.json）与导出接线。
 *
 * 证明的是报告口径，而不是「能生成一个文件」：
 * - 已验证结论只收有效引用且未被质量/复核否决的结论行；
 * - 未决问题覆盖质量、任务、复核（含 UNREVIEWED）与结论行；
 * - 输出文件包含路径/生成者/时间/sha256/当前状态，且不泄漏绝对目录；
 * - 限制与未知项列出无效引用与未验证外部来源；
 * - 报告与 Markdown 不包含材料正文与凭据；
 * - 导出包与 HTTP 路由都能产出 provenance.md / provenance.json。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildProvenanceReport,
  describeProvenanceReport,
  renderProvenanceReport,
} from '../src/provenance-report.js';
import { buildRunBundle, buildZip, normalizeInclude } from '../src/export.js';
import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';

const SECRET = 'sk-abcdefghijklmnopqrstuvwx';
const MATERIAL_MARKER = 'FULL_MATERIAL_BODY_MARKER_9f1c';
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

function tempDir(t, prefix = 'icolink-prov-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function sampleGraph() {
  return {
    tasks: [
      {
        id: 't1',
        title: '整理需求',
        status: 'COMPLETED',
        assignedHarness: 'alpha',
        attempts: 2,
        artifacts: ['notes.md'],
        provenance: {
          runId: 'run_prov0001',
          projectId: 'prj_ab12cd34',
          harnessId: 'alpha',
          tracked: true,
          truncated: false,
          startedAt: '2026-12-08T00:01:00.000Z',
          endedAt: '2026-12-08T00:03:00.000Z',
          artifactCount: 1,
          artifactsTruncated: false,
          artifacts: [
            {
              path: 'notes.md',
              by: 'alpha',
              at: '2026-12-08T00:03:00.000Z',
              shared: false,
            },
          ],
        },
        reviews: [
          {
            revision: 1,
            status: 'REQUEST_CHANGES',
            executorId: 'alpha',
            reviewerId: 'beta',
            policy: 'different-harness',
            independenceOk: true,
            reasonCode: 'changes_requested',
            reason: '补充来源',
            summary: '需要修改',
            criteria: [],
            issues: [],
            unverified: [],
            approvedArtifacts: [],
            problems: [],
            at: '2026-12-08T00:02:00.000Z',
          },
          {
            revision: 2,
            status: 'PASS',
            executorId: 'alpha',
            reviewerId: 'beta',
            reviewerHarnessId: 'beta',
            policy: 'different-harness',
            independenceOk: true,
            reasonCode: 'review_passed',
            reason: '',
            summary: '复核通过',
            criteria: [
              { name: '正确性', status: 'PASS', reason: '符合要求' },
              { name: '覆盖度', status: 'UNVERIFIED', reason: '无法从摘要确认' },
            ],
            issues: [],
            unverified: ['未运行测试'],
            approvedArtifacts: ['notes.md'],
            problems: [],
            at: '2026-12-08T00:05:00.000Z',
          },
        ],
      },
      {
        id: 't2',
        title: '补充测试',
        status: 'FAILED',
        assignedHarness: 'alpha',
        attempts: 1,
        error: '命令失败',
        artifacts: ['missing.md'],
        provenance: {
          runId: 'run_prov0001',
          harnessId: 'alpha',
          tracked: true,
          artifacts: [
            {
              path: 'missing.md',
              by: 'alpha',
              at: '2026-12-08T00:08:00.000Z',
              shared: false,
            },
          ],
        },
        reviews: [],
      },
    ],
  };
}

function sampleRun(dir, overrides = {}) {
  return {
    id: 'run_prov0001',
    projectId: 'prj_ab12cd34',
    prompt: `整理需求 ${SECRET}`,
    mode: 'lead',
    state: 'COMPLETED',
    outcome: 'ok',
    cwd: dir,
    harnessIds: ['alpha', 'beta'],
    createdAt: '2026-12-08T00:00:00.000Z',
    endedAt: '2026-12-08T00:10:00.000Z',
    materials: [
      {
        id: 'M1',
        name: '需求.txt',
        status: 'text',
        path: '需求.txt',
        text: `${MATERIAL_MARKER}\n第二行约束\n第三行`,
        truncated: false,
        sha256: SHA_A,
        textSha256: SHA_A,
      },
    ],
    sources: [
      {
        type: 'task',
        id: 't1',
        harnessId: 'alpha',
        name: '整理',
        artifacts: ['notes.md'],
        artifactCount: 1,
        artifactsTruncated: false,
        runId: 'run_prov0001',
        status: 'COMPLETED',
      },
      {
        type: 'external',
        id: 'doc-1',
        title: '外部规范',
        url: 'https://example.test/spec',
      },
    ],
    citations: [
      {
        type: 'material',
        id: 'M1',
        raw: '[M1:1-2]',
        from: 1,
        to: 2,
        valid: true,
        status: 'valid',
        reason: '',
        excerpt: '第一行 第二行约束',
        sha256: SHA_A,
        textSha256: SHA_A,
        path: '需求.txt',
      },
      {
        type: 'task',
        id: 't1',
        raw: '[t1]',
        from: 0,
        to: 0,
        valid: true,
        status: 'valid',
        reason: '',
        excerpt: '',
        runId: 'run_prov0001',
      },
      {
        type: 'material',
        id: 'M9',
        raw: '[M9]',
        from: 1,
        to: 1,
        valid: false,
        status: 'invalid',
        reason: '没有这个材料编号',
        excerpt: '',
      },
      {
        type: 'external',
        id: 'doc-1',
        raw: '[external:doc-1]',
        from: 0,
        to: 0,
        valid: false,
        status: 'unverified',
        reason: '外部来源尚无可验证闭环',
        path: 'https://example.test/spec',
      },
    ],
    quality: {
      verdict: 'attention',
      summary: '有小问题',
      reasons: ['任务 t2 未完成'],
    },
    graph: sampleGraph(),
    steps: [
      {
        id: 'stp_0001',
        harnessId: 'alpha',
        name: '甲',
        state: 'COMPLETED',
        output: '完成',
        startedAt: '2026-12-08T00:01:00.000Z',
        endedAt: '2026-12-08T00:03:00.000Z',
        durationMs: 120000,
      },
    ],
    synthesis: {
      id: 'syn_0001',
      harnessId: 'beta',
      name: '乙',
      label: '汇总',
      attempt: 1,
      state: 'COMPLETED',
      output: [
        '- 已核验结论：需求要求二次验证 [M1:1-2] [t1]',
        '- 编造结论：引用不存在 [M9]',
        '- 外部参考 [external:doc-1]',
        '- 没有引用的普通结论',
        `- 含凭据输出 ${SECRET}`,
      ].join('\n'),
      startedAt: '2026-12-08T00:08:00.000Z',
      endedAt: '2026-12-08T00:09:00.000Z',
      durationMs: 60000,
    },
    artifacts: [
      {
        path: 'notes.md',
        taskId: 't1',
        harnessId: 'alpha',
        shared: false,
      },
      {
        path: 'missing.md',
        taskId: 't2',
        harnessId: 'alpha',
        shared: false,
      },
    ],
    ...overrides,
  };
}

function sampleArtifacts(dir) {
  const notes = path.join(dir, 'notes.md');
  fs.writeFileSync(notes, '# 结果\n');
  return [
    {
      artifactId: 'art_1111111111111111',
      scope: 'output',
      name: 'notes.md',
      path: notes,
      size: fs.statSync(notes).size,
      mediaType: 'text/markdown',
      sha256: SHA_B,
      taskId: 't1',
      sourceHarness: 'alpha',
      runId: 'run_prov0001',
      createdAt: '2026-12-08T00:03:00.000Z',
      updatedAt: '2026-12-08T00:03:00.000Z',
      versions: [],
    },
    {
      artifactId: 'art_2222222222222222',
      scope: 'output',
      name: 'missing.md',
      path: path.join(dir, 'missing.md'),
      size: 10,
      mediaType: 'text/markdown',
      sha256: SHA_A,
      taskId: 't2',
      sourceHarness: 'alpha',
      runId: 'run_prov0001',
      createdAt: '2026-12-08T00:08:00.000Z',
      updatedAt: '2026-12-08T00:08:00.000Z',
      versions: [],
    },
    {
      artifactId: 'art_3333333333333333',
      scope: 'input',
      name: '需求.txt',
      path: path.join(dir, '需求.txt'),
      size: 20,
      mediaType: 'text/plain',
      sha256: SHA_A,
      extractStatus: 'text',
      versions: [],
    },
  ];
}

test('B-04 溯源报告：已验证结论/未决问题/输出文件/执行与复核/限制完整且不泄漏材料正文', (t) => {
  const dir = tempDir(t);
  const run = sampleRun(dir);
  const artifacts = sampleArtifacts(dir);
  const report = buildProvenanceReport({
    run,
    artifacts,
    exportedAt: '2026-12-08T03:00:00.000Z',
  });

  assert.equal(report.schema, 1);
  assert.equal(report.kind, 'provenance');
  assert.equal(report.overview.runId, run.id);
  assert.equal(report.overview.quality.verdict, 'attention');
  assert.equal(report.finalConclusion.available, true);
  assert.equal(report.finalConclusion.source, 'synthesis');
  assert.match(report.finalConclusion.text, /已核验结论/);

  // 只有同时带有效引用的那一行进入已验证结论；含无效/外部引用的行进未决问题。
  assert.equal(report.verifiedConclusions.length, 1);
  const verified = report.verifiedConclusions[0];
  assert.match(verified.text, /已核验结论/);
  assert.deepEqual(
    verified.citations.map((item) => `${item.type}:${item.id}`),
    ['material:M1', 'task:t1'],
  );
  assert.equal(
    report.verifiedConclusions.some((item) => /编造结论|外部参考/.test(item.text)),
    false,
  );
  const unverifiedLines = report.unresolvedIssues.filter((item) => item.kind === 'conclusion_unverified');
  assert.equal(unverifiedLines.length, 2);
  assert.ok(unverifiedLines.some((item) => /M9/.test(item.reason)));
  assert.ok(unverifiedLines.some((item) => /external:doc-1|未验证的外部来源/.test(item.reason)));

  // 质量、任务失败、复核 UNREVIEWED/未确认项都进入未决问题。
  const kinds = new Set(report.unresolvedIssues.map((item) => item.kind));
  for (const kind of [
    'quality',
    'quality_reason',
    'task',
    'review',
    'review_criterion',
    'review_unverified',
    'conclusion_unverified',
  ]) {
    assert.ok(kinds.has(kind), `未决问题缺少 ${kind}`);
  }
  assert.ok(
    report.unresolvedIssues.some(
      (item) => item.kind === 'review' && item.taskId === 't2' && item.status === 'UNREVIEWED',
    ),
  );
  assert.ok(report.unresolvedIssues.some((item) => item.kind === 'task' && item.taskId === 't2'));

  // 输出文件：相对路径、生成者、时间、sha256 与当前状态。
  assert.equal(report.outputFiles.length, 2);
  const notes = report.outputFiles.find((item) => item.path === 'notes.md');
  assert.ok(notes);
  assert.equal(notes.taskId, 't1');
  assert.equal(notes.harnessId, 'alpha');
  assert.equal(notes.generator, 'alpha');
  assert.equal(notes.sha256, SHA_B);
  assert.equal(notes.generatedAt, '2026-12-08T00:03:00.000Z');
  assert.equal(notes.currentState, 'present');
  const missing = report.outputFiles.find((item) => item.path === 'missing.md');
  assert.ok(missing);
  assert.equal(missing.sha256, SHA_A);
  assert.equal(missing.currentState, 'missing');

  // 执行记录包含任务与汇总，字段明确。
  const t1Exec = report.executionRecords.find((item) => item.kind === 'task' && item.id === 't1');
  assert.ok(t1Exec);
  assert.equal(t1Exec.executor, 'alpha');
  assert.equal(t1Exec.attempts, 2);
  assert.equal(t1Exec.artifactCount, 1);
  assert.equal(t1Exec.reviewStatus, 'PASS');
  assert.equal(t1Exec.revisions, 2);
  const synthExec = report.executionRecords.find((item) => item.kind === 'synthesis');
  assert.ok(synthExec);
  assert.equal(synthExec.executor, '乙');

  // 复核记录：执行者/复核者/策略/修订/最终复核与独立性；无记录标 UNREVIEWED。
  const t1Review = report.reviewRecords.find((item) => item.taskId === 't1');
  assert.equal(t1Review.executor, 'alpha');
  assert.equal(t1Review.reviewer, 'beta');
  assert.equal(t1Review.policy, 'different-harness');
  assert.equal(t1Review.independenceOk, true);
  assert.equal(t1Review.revisionCount, 2);
  assert.deepEqual(t1Review.revisions, [1, 2]);
  assert.equal(t1Review.finalReview.status, 'PASS');
  assert.equal(t1Review.finalRevision, 2);
  const t2Review = report.reviewRecords.find((item) => item.taskId === 't2');
  assert.equal(t2Review.revisionCount, 0);
  assert.equal(t2Review.finalReview.status, 'UNREVIEWED');
  assert.equal(t2Review.finalReview.independenceOk, false);
  assert.equal(t2Review.policy, 'unknown');

  // 限制与未知：无效引用、未验证外部来源、截断与未知项。
  assert.equal(report.limits.invalidCitations.length, 2);
  assert.ok(report.limits.invalidCitations.some((item) => item.id === 'M9'));
  assert.ok(
    report.limits.invalidCitations.some(
      (item) => item.type === 'external' && item.id === 'doc-1' && item.status === 'unverified',
    ),
  );
  assert.equal(report.limits.unverifiedExternal.length, 1);
  assert.equal(report.limits.unverifiedExternal[0].url, 'https://example.test/spec');
  assert.equal(report.limits.unverifiedExternal[0].status, 'unverified');
  assert.ok(report.limits.unknowns.some((item) => /外部来源/.test(item)));
  assert.ok(report.limits.unknowns.some((item) => /引用不是有效状态/.test(item)));
  assert.ok(report.limits.unknowns.some((item) => /输出文件当前已不在磁盘/.test(item)));

  // 报告/JSON/Markdown 不得包含材料正文、凭据或绝对工作目录。
  const json = JSON.stringify(report);
  const markdown = renderProvenanceReport(report);
  for (const output of [json, markdown]) {
    assert.equal(output.includes(MATERIAL_MARKER), false, '不得包含材料正文');
    assert.equal(output.includes(SECRET), false, '不得包含凭据');
    assert.equal(output.includes(dir), false, '不得泄漏绝对工作目录');
  }
  assert.equal(json.includes('materialText'), false);
  assert.equal(markdown.includes('## 4. 输出文件'), true);
  assert.equal(markdown.includes('## 5. 执行与复核记录'), true);
  assert.match(describeProvenanceReport(report), /已验证结论 1 条/);
  assert.match(markdown, /UNREVIEWED/);
  assert.match(markdown, /different-harness/);
});

test('B-04 质量结论为 defective 或任务复核被否决时，结论不得进入已验证', (t) => {
  const dir = tempDir(t);
  const defective = buildProvenanceReport({
    run: sampleRun(dir, {
      quality: { verdict: 'defective', summary: '产物不可信', reasons: ['校验失败'] },
    }),
  });
  assert.equal(defective.verifiedConclusions.length, 0, 'defective 时不能声称已验证结论');
  assert.ok(
    defective.unresolvedIssues.some((item) => item.kind === 'quality' && item.status === 'defective'),
  );
  assert.ok(defective.unresolvedIssues.some((item) => item.kind === 'conclusion_unverified'));

  // t1 最终复核被 REJECT：即使 [t1] 引用记录有效，也不能算已验证结论。
  const base = sampleRun(dir);
  base.graph.tasks[0].reviews = [
    {
      revision: 1,
      status: 'REJECT',
      executorId: 'alpha',
      reviewerId: 'beta',
      policy: 'different-harness',
      independenceOk: true,
      reason: '结论编造',
      summary: '拒绝',
      criteria: [],
      issues: [
        {
          id: 'issue-1',
          severity: 'high',
          description: '来源不实',
          suggestion: '无法复核',
        },
      ],
      unverified: [],
      approvedArtifacts: [],
      problems: [],
    },
  ];
  const rejected = buildProvenanceReport({ run: base, artifacts: sampleArtifacts(dir) });
  assert.equal(rejected.verifiedConclusions.length, 0);
  const lineIssue = rejected.unresolvedIssues.find((item) => item.kind === 'conclusion_unverified');
  assert.ok(lineIssue);
  assert.match(lineIssue.reason, /复核未通过|M9|外部/);
  assert.ok(
    rejected.unresolvedIssues.some(
      (item) => item.kind === 'review' && item.status === 'REJECT' && item.taskId === 't1',
    ),
  );
  assert.ok(
    rejected.unresolvedIssues.some((item) => item.kind === 'review_issue' && /来源不实/.test(item.title)),
  );
});

test('B-04 旧记录/公开快照降级：不抛错、不编造已验证结论', () => {
  for (const run of [
    { id: 'run_old0001', state: 'COMPLETED', harnessIds: ['a'], prompt: '旧任务' },
    {
      id: 'run_old0002',
      state: 'FAILED',
      harnessIds: ['a'],
      prompt: '旧任务 2',
      citations: [{ id: 'M1', from: 1, to: 1, valid: true, excerpt: 'x' }],
    },
  ]) {
    const report = buildProvenanceReport({ run });
    assert.equal(report.kind, 'provenance');
    assert.equal(report.overview.runId, run.id);
    assert.equal(report.verifiedConclusions.length, 0);
    assert.equal(report.outputFiles.length, 0);
    assert.equal(report.finalConclusion.available, false);
    const markdown = renderProvenanceReport(report);
    assert.match(markdown, /没有记录到最终结论/);
    assert.ok(Array.isArray(report.limits.unknowns));
  }
});

test('B-04 导出：provenance.md / provenance.json 进入运行包与项目包', async (t) => {
  const dir = tempDir(t);
  const run = sampleRun(dir);
  const artifacts = sampleArtifacts(dir);
  const manager = {
    list: ({ scope } = {}) => artifacts.filter((item) => !scope || item.scope === scope),
    readArtifactBytes: async (artifactId) => {
      const item = artifacts.find((entry) => entry.artifactId === artifactId);
      if (!item || !fs.existsSync(item.path)) throw new Error('无法读取');
      return { artifact: item, buffer: fs.readFileSync(item.path) };
    },
  };
  assert.equal(normalizeInclude(undefined).has('provenance'), true);
  const bundle = await buildRunBundle({
    run,
    manager,
    include: ['provenance'],
    exportedAt: '2026-12-08T03:00:00.000Z',
  });
  const names = bundle.entries.map((entry) => entry.name);
  assert.ok(names.includes('provenance.md'));
  assert.ok(names.includes('provenance.json'));
  assert.equal(names.includes('report.md'), false, '只选溯源报告时不额外写普通报告');
  const md = bundle.entries.find((entry) => entry.name === 'provenance.md').data.toString('utf8');
  const json = JSON.parse(
    bundle.entries.find((entry) => entry.name === 'provenance.json').data.toString('utf8'),
  );
  assert.equal(json.kind, 'provenance');
  assert.equal(md.includes(MATERIAL_MARKER), false);
  assert.equal(md.includes(SECRET), false);
  assert.equal(JSON.stringify(json).includes(SECRET), false);
  assert.equal(md.includes(dir), false);

  const projectBundle = await buildRunBundle({
    run: { ...run, id: 'run_prov0001' },
    manager,
    include: ['provenance'],
  });
  assert.equal(projectBundle.manifest.includes.includes('provenance'), true);
  const zip = buildZip(bundle.entries);
  assert.ok(zip.length > 100);
});

test('B-04 HTTP 路由：POST /api/runs/:id/export 选择 provenance 可导出报告', async (t) => {
  const root = tempDir(t);
  const dataDir = path.join(root, '.icolink');
  const work = path.join(root, 'work');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, 'notes.md'), 'ok');
  const store = new Store(path.join(dataDir, 'sessions.json'));
  const artifacts = {
    list: ({ runId } = {}) =>
      runId === 'run_prov0001' || !runId
        ? [
            {
              artifactId: 'art_1111111111111111',
              scope: 'output',
              name: 'notes.md',
              path: path.join(work, 'notes.md'),
              size: 2,
              mediaType: 'text/markdown',
              sha256: SHA_B,
              taskId: 't1',
              sourceHarness: 'alpha',
              runId: 'run_prov0001',
              versions: [],
            },
          ]
        : [],
    indexRun: async () => ({ artifacts: [], skipped: [] }),
  };
  const core = {
    store,
    projects: { get: () => null, rootsFor: () => [root] },
    artifacts,
    orchestrator: { knowledgeOf: () => ({ entries: [] }) },
    board: { snapshot: () => ({ entries: [] }) },
    config: {
      settings: { workspaceRoots: [root, work], allowFullAccess: false },
      listHarnessesAsync: async () => [],
    },
  };
  const token = 'prov-token';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const run = store.createRun({
    prompt: '导出溯源报告',
    mode: 'lead',
    harnessIds: ['alpha'],
    cwd: work,
    permission: { mode: 'workspace' },
  });
  store.updateRun(run.id, {
    state: 'COMPLETED',
    outcome: 'ok',
    citations: [
      {
        type: 'material',
        id: 'M1',
        raw: '[M1:1]',
        from: 1,
        to: 1,
        valid: false,
        status: 'invalid',
        reason: '没有这个材料编号',
      },
    ],
    materials: [
      {
        id: 'M1',
        name: '需求.txt',
        status: 'text',
        path: '需求.txt',
        text: MATERIAL_MARKER,
        truncated: false,
      },
    ],
  });
  const mdResponse = await fetch(`http://127.0.0.1:${server.port}/api/runs/${run.id}/provenance.md`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(mdResponse.status, 200);
  assert.match(mdResponse.headers.get('content-type') || '', /text\/markdown/);
  const mdText = await mdResponse.text();
  assert.match(mdText, /# 可追溯报告/);
  assert.equal(mdText.includes(MATERIAL_MARKER), false);
  assert.equal(mdText.includes(work), false);

  const jsonResponse = await fetch(`http://127.0.0.1:${server.port}/api/runs/${run.id}/provenance.json`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(jsonResponse.status, 200);
  const direct = await jsonResponse.json();
  assert.equal(direct.kind, 'provenance');
  assert.equal(JSON.stringify(direct).includes(MATERIAL_MARKER), false);
  assert.equal(direct.limits.invalidCitations[0].id, 'M1');

  const response = await fetch(`http://127.0.0.1:${server.port}/api/runs/${run.id}/export`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ include: ['provenance'] }),
  });
  const raw = await response.text();
  assert.equal(response.status, 201, raw);
  const body = JSON.parse(raw);
  assert.equal(body.manifest.includes.includes('provenance'), true);
  assert.match(body.path, /\.zip$/);
  assert.ok(fs.existsSync(body.path));

  // 直接解出 ZIP 条目，确认报告文件真的在包里。
  const buffer = fs.readFileSync(body.path);
  const names = [];
  for (let at = 0; at <= buffer.length - 22; at += 1) {
    if (buffer.readUInt32LE(at) !== 0x06054b50) continue;
    const count = buffer.readUInt16LE(at + 10);
    let cursor = buffer.readUInt32LE(at + 16);
    for (let i = 0; i < count; i += 1) {
      const size = buffer.readUInt32LE(cursor + 24);
      const nameLen = buffer.readUInt16LE(cursor + 28);
      const extraLen = buffer.readUInt16LE(cursor + 30);
      const commentLen = buffer.readUInt16LE(cursor + 32);
      const name = buffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
      names.push({ name, size });
      cursor += 46 + nameLen + extraLen + commentLen;
    }
    break;
  }
  assert.ok(names.some((item) => item.name === 'provenance.md'));
  assert.ok(names.some((item) => item.name === 'provenance.json'));
});
