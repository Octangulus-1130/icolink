/**
 * P1-6（批次 3）：单文件 HTML 报告导出与 ZIP 黑板快照。
 * 覆盖：
 * - 单文件离线：内联 CSS、无脚本、无外部资源、带 CSP meta；
 * - 所有动态文本安全转义（标题/指令/步骤/复核/产物/引用/决定）且默认脱敏；
 * - 必需区块：摘要、各步结论、复核结果与未验证项、产物清单、引用来源、用户决定；
 * - HTTP 下载入口沿用令牌校验与下载安全头；
 * - 导出 ZIP 纳入脱敏、有界的黑板快照，且不破坏无黑板时的既有导出。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { renderRunHtmlReport } from '../src/report-html.js';
import { EXPORT_INCLUDES, buildProjectBundle, buildRunBundle, normalizeInclude } from '../src/export.js';
import { startServer } from '../src/server.js';

function tempDir(t, prefix = 'icolink-report-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function baseRun(overrides = {}) {
  return {
    id: 'run_report0001',
    kind: 'run',
    prompt: '整理一份报告',
    title: '整理一份报告',
    mode: 'lead',
    state: 'COMPLETED',
    outcome: 'ok',
    projectId: 'prj_aaaaaaaa11111111',
    cwd: 'D:\\work\\demo',
    harnessIds: ['a', 'b'],
    createdAt: '2026-12-24T00:00:00.000Z',
    endedAt: '2026-12-24T00:05:00.000Z',
    steps: [
      {
        id: 'stp_1',
        harnessId: 'a',
        name: '甲',
        role: 'member',
        state: 'COMPLETED',
        output: '步骤一的结论',
      },
      {
        id: 'stp_2',
        harnessId: 'b',
        name: '乙',
        role: 'reviewer',
        state: 'FAILED',
        output: '',
        failure: { kind: 'timeout', reason: '执行超时' },
      },
    ],
    synthesis: { id: 'stp_s', harnessId: 'a', name: '汇总', state: 'COMPLETED', output: '最终结论' },
    graph: {
      tasks: [
        {
          id: 't1',
          title: '任务一',
          assignedHarness: 'a',
          status: 'done',
          ok: true,
          reviews: [
            {
              status: 'approved',
              reviewerId: 'b',
              summary: '覆盖完整',
              issues: [],
              unverified: ['没有运行端到端测试'],
            },
          ],
        },
      ],
    },
    citations: { items: [{ marker: '[M1]', source: 'materials/M1', note: '合同第 2 页' }] },
    materials: [{ id: 'M1', name: '合同.pdf', path: 'contracts/合同.pdf', kind: 'document' }],
    sources: [{ harnessId: 'a', stepId: 'stp_1', label: '甲的结论' }],
    userDecision: { decision: 'modified', note: '请补上风险章节', at: '2026-12-24T06:00:00.000Z' },
    reworkRunId: null,
    ...overrides,
  };
}

test('P1-6 HTML 报告：单文件离线、内联 CSS、无脚本、必需区块齐全', () => {
  const html = renderRunHtmlReport({
    run: baseRun(),
    artifacts: [
      {
        artifactId: 'art_12345678',
        name: 'report.md',
        path: 'D:\\work\\demo\\report.md',
        size: 2048,
        mediaType: 'text/markdown',
        taskId: 't1',
        sha256: 'a'.repeat(64),
      },
    ],
    exportedAt: '2026-12-24T07:00:00.000Z',
  });
  assert.match(html, /^<!doctype html>/i);
  assert.match(html, /<html lang="zh-CN">/);
  assert.match(html, /<style>/);
  assert.match(html, /http-equiv="Content-Security-Policy"/);
  assert.match(html, /default-src 'none'/);
  assert.match(html, /style-src 'unsafe-inline'/);
  assert.equal(/<script\b/i.test(html), false, '报告不能包含脚本');
  assert.equal(/<link\b/i.test(html), false, '报告不能引用外部样式');
  assert.equal(/<img\b/i.test(html), false, '报告不能引入图片标签');
  assert.equal(/https?:\/\//i.test(html), false, '默认脱敏报告不应带外部链接');

  for (const heading of ['摘要', '各步结论', '复核结果与未验证项', '产物清单', '引用来源', '用户决定']) {
    assert.ok(html.includes(heading), `缺少区块：${heading}`);
  }
  assert.match(html, /最终结论/);
  assert.match(html, /步骤一的结论/);
  assert.match(html, /执行超时/);
  assert.match(html, /没有运行端到端测试/);
  assert.match(html, /report\.md/);
  assert.match(html, /合同第 2 页/);
  assert.match(html, /需修改/);
  assert.match(html, /请补上风险章节/);
  assert.match(html, /默认已脱敏/);
});

test('P1-6 HTML 报告：恶意文本全部转义、密钥与路径默认脱敏、超长有界', () => {
  const secret = 'sk-report-1234567890abcdefghijklmn';
  const run = baseRun({
    title: '<script>alert(1)</script>',
    prompt: `指令 ${secret} <img src=x onerror=alert(2)>`,
    graph: {
      tasks: [
        {
          id: 't1',
          title: '<svg onload=alert(3)>',
          assignedHarness: 'a',
          status: 'done',
          error: '" onmouseover="alert(4)',
          reviews: [
            {
              status: 'needs_revision',
              reviewerId: 'b',
              summary: '</td></tr><script>alert(5)</script>',
              issues: ['<b>问题</b>'],
              unverified: ['<iframe src="https://evil.example"></iframe>'],
            },
          ],
        },
      ],
    },
    steps: [
      {
        id: 'stp_1',
        harnessId: 'a',
        name: '<script>name</script>',
        role: 'member',
        state: 'COMPLETED',
        output: `${secret} ${'长'.repeat(40000)}`,
      },
    ],
    citations: { items: [{ marker: '[M1]', source: '<script>src</script>' }] },
  });
  const html = renderRunHtmlReport({
    run,
    artifacts: [
      {
        artifactId: 'art_x',
        name: '<script>art</script>.md',
        path: `D:\\secret\\${secret}\\x.md`,
        size: 10,
        mediaType: 'text/markdown',
      },
    ],
    exportedAt: '2026-12-24T07:00:00.000Z',
  });
  assert.equal(html.includes(secret), false, '密钥不能出现在报告里');
  assert.equal(html.includes('<script'), false);
  assert.equal(html.includes('<img'), false);
  assert.equal(html.includes('<svg'), false);
  assert.equal(html.includes('<iframe'), false);
  assert.equal(html.includes('<b>问题</b>'), false);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /alert\(4\)/);
  assert.ok(html.length < 160_000, `报告体积必须有界，当前 ${html.length}`);
  assert.match(html, /已截断|已脱敏/);
});

test('P1-6 HTML 报告：真实落盘形状的质量报告与模型评审字符串备注会展示', () => {
  const html = renderRunHtmlReport({
    run: baseRun({
      quality: {
        verdict: 'attention',
        summary: '发现一处说明不足',
        reasons: ['引用不全'],
        ruleChecks: {
          checks: [{ id: 'missing_citation', level: 'warn', taskId: 't1', detail: '缺少引用标记' }],
          errors: 0,
          warnings: 1,
        },
        modelReview: {
          verdict: 'needs_revision',
          score: 2,
          notes: '真实字符串备注：结论还可以更聚焦',
          contradictions: ['与材料第 2 页不一致'],
          actionable: '补充风险章节并标注来源',
        },
      },
    }),
    artifacts: [],
    exportedAt: '2026-12-24T07:00:00.000Z',
  });
  assert.match(html, /缺少引用标记/);
  assert.match(html, /真实字符串备注：结论还可以更聚焦/);
  assert.match(html, /补充风险章节并标注来源/);
  assert.match(html, /与材料第 2 页不一致/);
});

test('P1-6 HTML 报告：主目录前缀脱敏，运行目录内产物显示相对路径', () => {
  const home = os.homedir();
  const cwd = path.join(home, 'workspace', 'demo');
  const html = renderRunHtmlReport({
    run: baseRun({ cwd }),
    artifacts: [
      {
        artifactId: 'art_rel',
        name: 'a.md',
        path: path.join(cwd, 'out', 'a.md'),
        size: 10,
        mediaType: 'text/markdown',
      },
    ],
    exportedAt: '2026-12-24T07:00:00.000Z',
  });
  assert.equal(html.includes(home), false, '报告不应暴露用户主目录绝对前缀');
  assert.ok(html.includes('~'), '主目录应折叠为 ~');
  assert.match(html, /out[\\/]+a\.md/);
});

test('P1-6 HTML 报告 HTTP：沿用令牌与下载安全头', async (t) => {
  const dir = tempDir(t);
  const run = baseRun({ id: 'run_reporthtml1', cwd: dir });
  const token = 'report-token';
  const core = {
    store: {
      get: (id) => (id === run.id ? run : null),
      storage: { readRun: (id) => (id === run.id ? run : null) },
      list: () => [run],
      file: path.join(dir, 'sessions.json'),
    },
    artifacts: {
      list: () => [
        {
          artifactId: 'art_1',
          name: 'ok.md',
          path: path.join(dir, 'ok.md'),
          size: 12,
          mediaType: 'text/markdown',
        },
      ],
    },
    config: {
      settings: { workspaceRoots: [dir], sandbox: { mode: 'off' }, budget: {} },
      listHarnessesAsync: async () => [],
      secretsSummary: () => ({}),
      mergeHarnesses: () => [],
    },
    projects: { get: () => null, rootsFor: () => [dir], list: () => [] },
    orchestrator: { queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }) },
    audit: { status: () => ({ writable: true }), prune: () => {}, append: () => {} },
    bridge: { running: false },
  };
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;

  const denied = await fetch(`${base}/api/runs/${run.id}/report.html`);
  assert.equal(denied.status, 401);
  await denied.text();

  const response = await fetch(`${base}/api/runs/${run.id}/report.html`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /^text\/html; charset=utf-8/i);
  assert.match(
    response.headers.get('content-disposition') || '',
    /^attachment; filename="report-run_reporthtml1\.html"$/,
  );
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const csp = response.headers.get('content-security-policy') || '';
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /style-src 'unsafe-inline'/);
  const html = await response.text();
  assert.match(html, /<!doctype html>/i);
  assert.match(html, /整理一份报告/);
  assert.equal(html.includes('<script'), false);
});

test('P1-6 导出 ZIP：黑板快照脱敏、有界并写入 manifest，不存在时保持兼容', async () => {
  assert.ok(EXPORT_INCLUDES.includes('board'), '导出选项应包含 board');
  assert.ok(normalizeInclude(undefined).has('board'));
  const secret = 'sk-board-1234567890abcdefghijklmn';
  const run = baseRun({ id: 'run_boardexp01' });
  const artifacts = {
    list: () => [],
    stats: () => ({}),
  };
  const board = {
    runId: run.id,
    dir: 'C:\\Users\\someone\\.icolink\\board\\run_boardexp01',
    createdAt: '2026-12-24T00:00:00.000Z',
    prompt: `共享需求 ${secret} ${run.cwd}\\demo.txt`,
    text: `黑板总览 ${run.cwd}\\sub ${secret} ${'长'.repeat(20000)}`,
    entries: [
      {
        stepId: 'stp_1',
        harnessId: 'a',
        name: '甲',
        label: '成员',
        role: 'member',
        status: 'ok',
        excerpt: `片段 ${run.cwd}\\demo.ts ${secret} ${'字'.repeat(10000)}`,
      },
    ],
  };
  const bundle = await buildRunBundle({
    run,
    manager: artifacts,
    knowledge: [],
    include: ['board', 'json'],
    board,
    exportedAt: '2026-12-24T07:00:00.000Z',
  });
  const names = bundle.entries.map((entry) => entry.name);
  assert.ok(names.includes('board.json'), '包含黑板时应有 board.json');
  const boardEntry = bundle.entries.find((entry) => entry.name === 'board.json');
  const text = boardEntry.data.toString('utf8');
  assert.equal(text.includes(secret), false, '黑板快照必须脱敏');
  assert.ok(text.length < 30_000, `黑板快照必须有界，当前 ${text.length}`);
  assert.equal(text.includes('C:\\\\Users\\\\someone'), false, '快照不应带本机绝对路径');
  assert.equal(text.includes('D:'), false, '黑板文本里的工作目录绝对前缀也要移除');
  assert.match(text, /已截断|已脱敏/);
  const manifest = JSON.parse(
    bundle.entries.find((entry) => entry.name === 'manifest.json').data.toString('utf8'),
  );
  assert.equal(manifest.counts.board, 1);
  assert.equal(manifest.boardIncluded, true);
  assert.ok(manifest.includes.includes('board'));

  const noBoard = await buildRunBundle({
    run,
    manager: artifacts,
    knowledge: [],
    include: ['json'],
    exportedAt: '2026-12-24T07:00:00.000Z',
  });
  assert.equal(
    noBoard.entries.some((entry) => entry.name === 'board.json'),
    false,
    '没有黑板时不应凭空写 board.json',
  );

  const emptyBoard = await buildRunBundle({
    run,
    manager: artifacts,
    knowledge: [],
    include: ['board'],
    board: { runId: run.id, entries: [], text: '', prompt: '' },
    exportedAt: '2026-12-24T07:00:00.000Z',
  });
  const emptyBoardEntry = emptyBoard.entries.find((entry) => entry.name === 'board.json');
  assert.ok(emptyBoardEntry, '零条目的有效黑板快照也应写 board.json');
  const emptyManifest = JSON.parse(
    emptyBoard.entries.find((entry) => entry.name === 'manifest.json').data.toString('utf8'),
  );
  assert.equal(emptyManifest.counts.board, 0);
  assert.equal(emptyManifest.boardIncluded, true, '是否包含黑板不能靠条目数推断');
  assert.equal(emptyBoard.boardIncluded, true);

  const project = await buildProjectBundle({
    project: { id: 'prj_boardzero1', name: 'Empty Board' },
    runs: [run],
    manager: artifacts,
    include: ['board'],
    boardOf: () => ({ runId: run.id, entries: [], text: '', prompt: '' }),
    exportedAt: '2026-12-24T07:00:00.000Z',
  });
  const projectIndex = JSON.parse(
    project.entries.find((entry) => entry.name === 'index.json').data.toString('utf8'),
  );
  assert.equal(projectIndex[0].board, `runs/${run.id}/board.json`);
});
