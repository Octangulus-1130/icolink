/* eslint-disable max-lines -- 批次 6C 多选对比纯函数/HTTP/CLI 回归集中一份便于核对契约与上限。 */
/**
 * 批次 6C：结果并排对比增强（多选 2–4 运行矩阵 + 按任务/步骤对齐 + 产物清单 diff +
 * 同题族推荐 + CLI/UI 共用服务层）。
 *
 * 覆盖：
 * - ids 解析：去重、非法、少于 2 / 多于 4 的稳定错误码；
 * - 矩阵：状态/outcome/耗时/步骤/任务/失败分类白名单/质量 verdict/复核通过率
 *   （只认 independenceOk===true 的 PASS）/token 与费用三态/finding 统计/结论摘要；
 * - 脱敏与有界：prompt/输出正文/raw/绝对路径/密钥都不出现在响应里；
 * - 同题族推荐只给 id 与元数据（threadId / branchOf.runId / 同提示词 / 同模板版本）；
 * - 按 taskId/task.id 对齐；产物清单 diff 只有 paths + sha256（同/不同/仅一侧/未知）；
 * - 结论 diff 复用 diffLines 上限并标明 truncated；
 * - HTTP GET /api/runs/compare 鉴权/400/404/403/只读限流与旧两两对比兼容；
 * - CLI `icolink runs compare --ids ...` / `--matrix` 与旧 `<A> <B>` 用法。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  COMPARE_LIMITS,
  buildCompareMatrix,
  parseCompareIds,
  FAILURE_CLASSES,
} from '../src/run-compare-matrix.js';
import { startServer } from '../src/server.js';
import { translateErrorCode } from '../public/error-i18n.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'icolink.js');
const SECRET = 'sk-comparematrix-1234567890abcdef';
const ISO = '2026-12-27T10:00:00.000Z';

function tmpDir(t, prefix = 'icolink-cmpm-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function makeRun(id, overrides = {}) {
  return {
    id,
    projectId: 'prj_aaaaaaaa11111111',
    mode: 'lead',
    kind: 'run',
    state: 'COMPLETED',
    outcome: 'ok',
    prompt: `做一次任务 ${SECRET}`,
    note: '',
    cwd: '/ws/a',
    workspace: '/ws/a',
    harnessIds: ['workbuddy', 'dsh'],
    threadId: id,
    turn: 1,
    createdAt: ISO,
    startedAt: ISO,
    endedAt: '2026-12-27T10:01:00.000Z',
    steps: [
      {
        id: 's1',
        taskId: 't1',
        harnessId: 'workbuddy',
        role: 'maker',
        state: 'COMPLETED',
        attempt: 1,
        durationMs: 1000,
        output: `SECRET_OUTPUT ${SECRET} 正文`,
        artifacts: ['out/a.md'],
      },
      {
        id: 's2',
        taskId: 't2',
        harnessId: 'dsh',
        role: 'maker',
        state: 'COMPLETED',
        attempt: 1,
        durationMs: 3000,
        output: 'SECRET_OUTPUT2 正文',
      },
    ],
    graph: {
      tasks: [
        {
          id: 't1',
          title: '写报告',
          status: 'COMPLETED',
          assignedHarness: 'workbuddy',
          attempts: 1,
          artifacts: ['out/a.md'],
          reviews: [
            {
              revision: 0,
              status: 'PASS',
              independenceOk: true,
              reviewerHarnessId: 'dsh',
              at: ISO,
              summary: `SECRET_REVIEW ${SECRET}`,
              raw: `SECRET_RAW ${SECRET}`,
            },
          ],
        },
        {
          id: 't2',
          title: '复核数据',
          status: 'COMPLETED',
          assignedHarness: 'dsh',
          attempts: 1,
          artifacts: ['out/b.md'],
          reviews: [
            {
              revision: 0,
              status: 'REQUEST_CHANGES',
              independenceOk: true,
              reviewerHarnessId: 'workbuddy',
              at: ISO,
            },
            {
              revision: 1,
              status: 'PASS',
              independenceOk: false,
              reviewerHarnessId: 'workbuddy',
              at: ISO,
            },
          ],
        },
      ],
      nodeMap: {},
      ok: true,
    },
    failures: [],
    synthesis: { output: '第一行\n第二行\n第三行' },
    quality: { verdict: 'ok', summary: `SECRET_QUALITY ${SECRET}` },
    budget: {
      tokens: { value: 1000, source: 'measured', note: 'Harness 回报的 token 用量' },
      cost: { value: 0.02, source: 'measured', note: 'Harness 回报的费用' },
    },
    ...overrides,
  };
}

test('6C parseCompareIds：去重、非法、少于 2 / 多于 4 的稳定错误码', () => {
  const ok = parseCompareIds('run_aaaa1,run_bbbb2,run_aaaa1,run_cccc3');
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.ids, ['run_aaaa1', 'run_bbbb2', 'run_cccc3']);

  const two = parseCompareIds('run_aaaa1,run_bbbb2');
  assert.equal(two.ok, true);
  assert.deepEqual(two.ids, ['run_aaaa1', 'run_bbbb2']);

  const tooFewDup = parseCompareIds('run_aaaa1,run_aaaa1');
  assert.equal(tooFewDup.ok, false);
  assert.equal(tooFewDup.error.code, 'compare_ids_too_few');

  const tooFew = parseCompareIds('run_aaaa1');
  assert.equal(tooFew.ok, false);
  assert.equal(tooFew.error.code, 'compare_ids_too_few');

  const tooMany = parseCompareIds('run_aaaa1,run_bbbb2,run_cccc3,run_dddd4,run_eeee5');
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.error.code, 'compare_ids_too_many');

  for (const bad of ['', 'bad', 'run_aaaa1,not_a_run', 'run_aaaa1,,run_bbbb2', 'run_aaaa1,run_bbbb2,']) {
    const result = parseCompareIds(bad);
    assert.equal(result.ok, false, `${bad} 应判非法`);
    assert.ok(
      ['compare_ids_invalid', 'compare_ids_too_few'].includes(result.error.code),
      `${bad} -> ${result.error.code}`,
    );
  }

  const noParam = parseCompareIds(null);
  assert.equal(noParam.ok, false);
  assert.equal(noParam.error.code, 'compare_ids_invalid');

  for (const code of ['compare_ids_invalid', 'compare_ids_too_few', 'compare_ids_too_many']) {
    const en = translateErrorCode(code, '中文', 'en');
    assert.ok(en && !en.includes(code) && !en.includes('中文'), `${code} 需要英文文案`);
  }
});

test('6C buildCompareMatrix：2–4 条运行矩阵与三态/失败分类/复核通过率/finding 统计', () => {
  const a = makeRun('run_cmp00001');
  const b = makeRun('run_cmp00002', {
    id: 'run_cmp00002',
    state: 'FAILED',
    outcome: null,
    endedAt: '2026-12-27T10:03:00.000Z',
    steps: [
      {
        id: 's1',
        taskId: 't1',
        harnessId: 'dsh',
        role: 'maker',
        state: 'FAILED',
        attempt: 2,
        durationMs: 5000,
        failure: { kind: 'rate_limit', reason: '429', retryable: true },
        reason: 'rate_limit',
        error: `SECRET_ERROR ${SECRET}`,
      },
      {
        id: 's2',
        taskId: 't2',
        harnessId: 'workbuddy',
        role: 'maker',
        state: 'CANCELLED',
        attempt: 1,
        reason: 'cancelled_by_user',
      },
    ],
    failures: [
      {
        stepId: 's1',
        harnessId: 'dsh',
        state: 'FAILED',
        reason: 'rate_limit',
        error: `SECRET_ERROR ${SECRET}`,
      },
      {
        stepId: 's2',
        harnessId: 'workbuddy',
        state: 'CANCELLED',
        reason: 'cancelled_by_user',
        error: '',
      },
    ],
    quality: { verdict: 'defective' },
    budget: {
      tokens: { value: null, source: 'unknown', note: '该 CLI 没有回报 token 用量' },
      cost: { value: 0, source: 'measured', note: 'Harness 回报的 token 用量' },
    },
    synthesis: { output: '第一行\n第二行改了\n第三行\n新增一行' },
  });

  const result = buildCompareMatrix([a, b]);
  assert.deepEqual(result.ids, ['run_cmp00001', 'run_cmp00002']);
  assert.equal(result.runs.length, 2);
  assert.equal(COMPARE_LIMITS.maxRuns, 4);

  const left = result.runs[0];
  const right = result.runs[1];
  assert.equal(left.id, a.id);
  assert.equal(left.state, 'COMPLETED');
  assert.equal(left.outcome, 'ok');
  assert.equal(left.durationMs, 60_000);
  assert.equal(left.steps.total, 2);
  assert.equal(left.steps.completed, 2);
  assert.equal(left.tasks.total, 2);
  assert.equal(left.quality.verdict, 'ok');
  assert.equal(left.tokens.value, 1000);
  assert.equal(left.tokens.source, 'measured');
  assert.equal(left.cost.value, 0.02);
  assert.equal(left.cost.source, 'measured');

  // 复核通过率：只认 independenceOk===true；t2 最新独立复核是 REQUEST_CHANGES，后来的 PASS 非独立不算。
  assert.equal(left.reviews.total, 2);
  assert.equal(left.reviews.passed, 1);
  assert.equal(left.reviews.requestChanges, 1);
  assert.equal(left.reviews.rejected, 0);
  assert.equal(left.reviews.rate, 0.5);

  assert.equal(right.durationMs, 180_000);
  assert.equal(right.state, 'FAILED');
  assert.equal(right.outcome, null);
  assert.equal(right.quality.verdict, 'defective');
  // 三态：未知保持 null，旧 measured $0 + token 注记按 unknown 降级。
  assert.equal(right.tokens.value, null);
  assert.equal(right.tokens.source, 'unknown');
  assert.equal(right.cost.value, null);
  assert.equal(right.cost.source, 'unknown');

  // 失败分类只输出白名单 code 计数。
  assert.equal(right.failures.total, 2);
  assert.equal(right.failures.counts.rate_limit, 1);
  assert.equal(right.failures.counts.cancelled_by_user, 1);
  assert.equal(right.failures.counts.failed, 0);
  for (const key of Object.keys(right.failures.counts)) {
    assert.ok(FAILURE_CLASSES.includes(key), `失败分类必须是白名单 code：${key}`);
  }
  assert.equal(left.failures.total, 0);

  // finding 统计来自复核 findings 的有界投影（只有计数）。
  assert.equal(right.findings.total, 0);
  assert.ok(right.findings.counts && typeof right.findings.counts.open === 'number');

  // 结论摘要脱敏有界；正文和绝对路径不能出现。
  assert.ok(left.conclusion.summary.length <= 500);
  assert.equal(JSON.stringify(result).includes('SECRET_OUTPUT'), false);
  assert.equal(JSON.stringify(result).includes(SECRET), false);
  assert.equal(JSON.stringify(result).includes('SECRET_REVIEW'), false);
  assert.equal(JSON.stringify(result).includes('SECRET_RAW'), false);
  assert.equal(JSON.stringify(result).includes('C:\\\\Users'), false);
  assert.equal(JSON.stringify(result).includes('/ws/a'), false);

  // 结论 diff 行级差异复用 diffLines，带 truncated 标记。
  assert.ok(Array.isArray(result.conclusion.diffs));
  const diff = result.conclusion.diffs[0];
  assert.equal(diff.fromId, a.id);
  assert.equal(diff.toId, b.id);
  assert.equal(diff.equal, false);
  assert.equal(diff.truncated, false);
  assert.equal(diff.added, 2);
  assert.equal(diff.removed, 1);
  assert.ok(diff.lines.some((line) => line.op === '-' && line.text === '第二行'));
  assert.ok(diff.lines.some((line) => line.op === '+' && line.text === '第二行改了'));

  // 结论里的密钥与绝对路径同样脱敏，不因 diff 泄漏。
  const masked = buildCompareMatrix([
    makeRun('run_cmpmask1', {
      synthesis: { output: `结论 ${SECRET}\n路径 C:\\Users\\alice\\private\\secret.txt` },
    }),
    makeRun('run_cmpmask2', {
      id: 'run_cmpmask2',
      synthesis: { output: `结论 ${SECRET}\n路径 C:\\Users\\bob\\private\\other.txt` },
    }),
  ]);
  const maskedText = JSON.stringify(masked.conclusion);
  assert.equal(maskedText.includes(SECRET), false);
  assert.equal(maskedText.includes('C:\\\\Users'), false);
  assert.equal(maskedText.includes('alice'), false);
  assert.equal(maskedText.includes('bob'), false);
});

test('6C buildCompareMatrix：按 taskId 对齐、产物清单 diff（paths+sha256）与结论截断', () => {
  const dir = '/ws/project';
  const shaA = 'a'.repeat(64);
  const shaB = 'b'.repeat(64);
  const r1 = makeRun('run_al000001', {
    cwd: dir,
    workspace: dir,
    steps: [
      {
        id: 's1',
        taskId: 't1',
        harnessId: 'workbuddy',
        role: 'maker',
        state: 'COMPLETED',
        attempt: 1,
        durationMs: 1000,
      },
      {
        id: 's2',
        taskId: 't2',
        harnessId: 'dsh',
        role: 'maker',
        state: 'COMPLETED',
        attempt: 1,
        durationMs: 2000,
      },
    ],
    graph: {
      tasks: [
        {
          id: 't1',
          title: '写报告',
          status: 'COMPLETED',
          assignedHarness: 'workbuddy',
          attempts: 1,
          artifacts: ['out/a.md'],
          reviews: [{ revision: 0, status: 'PASS', independenceOk: true }],
        },
        {
          id: 't2',
          title: '复核数据',
          status: 'COMPLETED',
          assignedHarness: 'dsh',
          attempts: 1,
          artifacts: ['out/b.md'],
        },
      ],
      nodeMap: {},
      ok: true,
    },
    synthesis: { output: Array.from({ length: 600 }, (_, i) => `left-${i}`).join('\n') },
  });
  const r2 = makeRun('run_al000002', {
    cwd: dir,
    workspace: dir,
    state: 'FAILED',
    outcome: null,
    steps: [
      {
        id: 's1',
        taskId: 't1',
        harnessId: 'dsh',
        role: 'maker',
        state: 'FAILED',
        attempt: 3,
        durationMs: 3000,
        reason: 'timeout',
        failure: { kind: 'timeout' },
      },
      {
        id: 's3',
        taskId: 't3',
        harnessId: 'workbuddy',
        role: 'maker',
        state: 'COMPLETED',
        attempt: 1,
        durationMs: 500,
      },
    ],
    graph: {
      tasks: [
        {
          id: 't1',
          title: '写报告',
          status: 'FAILED',
          assignedHarness: 'dsh',
          attempts: 3,
          artifacts: ['out/a.md'],
          reviews: [{ revision: 2, status: 'REQUEST_CHANGES', independenceOk: true }],
        },
        {
          id: 't3',
          title: '仅第二条有的任务',
          status: 'COMPLETED',
          assignedHarness: 'workbuddy',
          attempts: 1,
          artifacts: ['out/c.md'],
        },
      ],
      nodeMap: {},
      ok: false,
    },
    synthesis: { output: Array.from({ length: 600 }, (_, i) => `right-${i}`).join('\n') },
  });

  const result = buildCompareMatrix([r1, r2], {
    artifactHashes: {
      run_al000001: { 'out/a.md': shaA, 'out/b.md': shaB },
      run_al000002: { 'out/a.md': shaB, 'out/c.md': shaA },
    },
  });

  assert.equal(result.alignment.rows.length, 3);
  const row1 = result.alignment.rows.find((row) => row.key === 't1');
  assert.ok(row1);
  assert.equal(row1.title, '写报告');
  const c1 = row1.cells[0];
  const c2 = row1.cells[1];
  assert.equal(c1.present, true);
  assert.equal(c1.harness, 'workbuddy');
  assert.equal(c1.state, 'COMPLETED');
  assert.equal(c1.attempt, 1);
  assert.equal(c1.durationMs, 1000);
  assert.equal(c1.review.status, 'PASS');
  assert.equal(c1.review.independenceOk, true);
  assert.deepEqual(c1.artifacts, [{ path: 'out/a.md', sha256: shaA }]);
  assert.equal(c2.present, true);
  assert.equal(c2.harness, 'dsh');
  assert.equal(c2.state, 'FAILED');
  assert.equal(c2.attempt, 3);
  assert.equal(c2.durationMs, 3000);
  assert.equal(c2.review.status, 'REQUEST_CHANGES');
  assert.deepEqual(c2.artifacts, [{ path: 'out/a.md', sha256: shaB }]);

  const row3 = result.alignment.rows.find((row) => row.key === 't3');
  assert.equal(row3.cells[0].present, false);
  assert.equal(row3.cells[1].present, true);
  assert.equal(row3.cells[0].artifacts.length, 0);

  // 产物清单 diff：同/不同/仅一侧/未知；只有 path + sha256，没有绝对路径/内容。
  const byPath = new Map(result.artifacts.items.map((item) => [item.path, item]));
  assert.equal(byPath.get('out/a.md').status, 'different');
  assert.equal(byPath.get('out/b.md').status, 'partial');
  assert.deepEqual(byPath.get('out/b.md').missingRunIds, ['run_al000002']);
  assert.equal(byPath.get('out/c.md').status, 'partial');
  assert.deepEqual(byPath.get('out/c.md').missingRunIds, ['run_al000001']);
  assert.deepEqual(
    byPath.get('out/a.md').runs.map((item) => item.sha256),
    [shaA, shaB],
  );
  assert.equal(byPath.get('out/b.md').runs[1].present, false);
  assert.equal(byPath.get('out/b.md').runs[1].sha256, null);
  assert.equal(result.artifacts.truncated, false);
  assert.equal(JSON.stringify(result.artifacts).includes(dir), false);
  assert.equal(JSON.stringify(result.artifacts).includes('SECRET'), false);

  // 结论 diff 超长截断
  const diff = result.conclusion.diffs[0];
  assert.equal(diff.truncated, true);
  assert.ok(diff.lines.length <= 400);
  assert.equal(result.conclusion.truncated, true);

  // 缺失 hash 时标 unknown，不编造空串比较。
  const unknown = buildCompareMatrix([r1, r2], {
    artifactHashes: { run_al000001: { 'out/a.md': shaA }, run_al000002: {} },
  });
  const unknownItem = unknown.artifacts.items.find((item) => item.path === 'out/a.md');
  assert.equal(unknownItem.status, 'unknown');
  assert.equal(unknownItem.runs[1].sha256, null);
});

test('6C buildCompareMatrix：同题族推荐只给 id 与元数据，不含正文', () => {
  const base = makeRun('run_fam00001', {
    threadId: 'thr_aaaaaaaa1111',
    prompt: `同一个问题 ${SECRET}`,
  });
  const other = makeRun('run_fam00002', {
    id: 'run_fam00002',
    threadId: 'thr_aaaaaaaa1111',
    prompt: `同一个问题 ${SECRET}`,
    createdAt: '2026-12-27T09:00:00.000Z',
  });
  const branchRoot = makeRun('run_fam00003', {
    id: 'run_fam00003',
    threadId: 'run_fam00003',
    prompt: '分支根任务',
  });
  const branchChild = makeRun('run_fam00004', {
    id: 'run_fam00004',
    prompt: '分支子任务',
    threadId: 'run_fam00004',
    branchOf: { runId: 'run_fam00003', at: ISO, changes: ['prompt'] },
  });
  const sameWorkflow = makeRun('run_fam00005', {
    id: 'run_fam00005',
    threadId: 'run_fam00005',
    prompt: '模板任务',
    workflowId: 'wf_abc12345',
    workflowName: '发布检查',
    workflowVersion: 2,
  });
  const sameWorkflowVersion = makeRun('run_fam00007', {
    id: 'run_fam00007',
    threadId: 'run_fam00007',
    prompt: '模板任务第二次',
    workflowId: 'wf_abc12345',
    workflowName: '发布检查',
    workflowVersion: 2,
  });
  const otherWorkflowVersion = makeRun('run_fam00006', {
    id: 'run_fam00006',
    threadId: 'run_fam00006',
    prompt: '另一个任务',
    workflowId: 'wf_abc12345',
    workflowName: '发布检查',
    workflowVersion: 3,
  });

  const result = buildCompareMatrix([base, branchRoot, sameWorkflow], {
    candidates: [
      base,
      other,
      branchRoot,
      branchChild,
      sameWorkflow,
      sameWorkflowVersion,
      otherWorkflowVersion,
    ],
  });

  const familyOf = (id) => result.families.find((item) => item.runId === id);
  const baseCandidates = familyOf(base.id).candidates;
  assert.ok(baseCandidates.some((item) => item.id === other.id && item.reasons.includes('thread')));
  assert.ok(baseCandidates.some((item) => item.id === other.id && item.reasons.includes('prompt')));
  assert.equal(
    baseCandidates.some((item) => item.id === base.id),
    false,
    '已选中的运行不应再推荐',
  );
  assert.equal(
    baseCandidates.some((item) => item.id === branchRoot.id),
    false,
    '仅工作台/目录相同不算同题族',
  );

  const rootCandidates = familyOf(branchRoot.id).candidates;
  assert.ok(rootCandidates.some((item) => item.id === branchChild.id && item.reasons.includes('branch')));
  assert.equal(
    rootCandidates.some((item) => item.id === branchRoot.id),
    false,
    '已选中的运行不应再推荐',
  );

  const workflowCandidates = familyOf(sameWorkflow.id).candidates;
  assert.ok(
    workflowCandidates.some(
      (item) => item.id === sameWorkflowVersion.id && item.reasons.includes('workflow'),
    ),
  );
  assert.equal(
    workflowCandidates.some((item) => item.id === otherWorkflowVersion.id),
    false,
    '同模板不同版本不算同题族',
  );

  const serialized = JSON.stringify(result.families);
  assert.equal(serialized.includes('SECRET'), false);
  assert.equal(serialized.includes('同一个问题'), false, '推荐只给 id 与元数据，不返回 prompt 正文');
  for (const item of baseCandidates) {
    assert.ok(item.id && typeof item.title === 'string');
    assert.equal('prompt' in item, false);
  }
});

test('6C buildCompareMatrix：有界——超多任务/产物/结论时截断标记', () => {
  const runs = [0, 1].map((idx) =>
    makeRun(`run_big0000${idx}`, {
      steps: Array.from({ length: 30 }, (_, i) => ({
        id: `s${i}`,
        taskId: `t${i}`,
        harnessId: 'workbuddy',
        state: 'COMPLETED',
        attempt: 1,
        durationMs: 100,
        output: 'x',
      })),
      graph: {
        tasks: Array.from({ length: 40 }, (_, i) => ({
          id: `t${i}`,
          title: `任务 ${i}`,
          status: 'COMPLETED',
          assignedHarness: 'workbuddy',
          attempts: 1,
          artifacts: Array.from({ length: 8 }, (_, j) => `out/${idx}-${i}-${j}.md`),
          reviews: [],
        })),
        nodeMap: {},
        ok: true,
      },
      synthesis: { output: '结论'.repeat(20_000) },
    }),
  );
  const result = buildCompareMatrix(runs, {
    artifactHashes: { [runs[0].id]: {}, [runs[1].id]: {} },
  });
  assert.ok(result.alignment.rows.length <= COMPARE_LIMITS.maxAlignRows);
  assert.equal(result.alignment.truncated, true);
  assert.ok(result.artifacts.items.length <= COMPARE_LIMITS.maxArtifacts);
  assert.equal(result.artifacts.truncated, true);
  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(result), 'utf8') < 400_000);
  for (const summary of result.runs) {
    assert.ok(summary.conclusion.summary.length <= 500, '结论摘要必须有界');
  }
});

// ── HTTP ─────────────────────────────────────────────────────────────

async function bootHttp(t, runs, { projects, artifacts, history, dir } = {}) {
  const workDir = dir || tmpDir(t);
  const byId = new Map(runs.map((run) => [run.id, run]));
  const token = 'compare-matrix-token';
  const core = {
    store: {
      get: (id) => byId.get(id) || null,
      readSanitized: (id) => byId.get(id) || null,
      list: () => runs,
      historyRuns: () => ({ runs: history || runs, degraded: false, reason: '' }),
      file: path.join(workDir, 'sessions.json'),
    },
    config: {
      settings: { workspaceRoots: [workDir], autoResume: false, historyRetentionRuns: 40 },
      listHarnessesAsync: async () => [],
      secretsSummary: () => ({}),
    },
    projects: projects || {
      get: (id) => (id === 'prj_aaaaaaaa11111111' ? { id, cwd: workDir, allowedRoots: [workDir] } : null),
      rootsFor: (_p, roots) => roots || [workDir],
      list: () => [{ id: 'prj_aaaaaaaa11111111' }],
    },
    artifacts: artifacts || { list: () => [] },
    audit: { status: () => ({ writable: true, lastError: '' }), prune: () => {} },
    bridge: { running: false },
  };
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  return {
    base: `http://127.0.0.1:${server.port}`,
    token,
    auth: { Authorization: `Bearer ${token}` },
    dir: workDir,
  };
}

test('6C HTTP：GET /api/runs/compare 鉴权/参数校验/404/403/矩阵/旧接口兼容', async (t) => {
  const dir = tmpDir(t);
  const sha = 'c'.repeat(64);
  const a = makeRun('run_http0001', { cwd: dir, workspace: dir, projectId: 'prj_aaaaaaaa11111111' });
  const b = makeRun('run_http0002', {
    id: 'run_http0002',
    cwd: dir,
    workspace: dir,
    projectId: 'prj_aaaaaaaa11111111',
    state: 'FAILED',
    outcome: null,
  });
  const c = makeRun('run_http0003', {
    id: 'run_http0003',
    cwd: dir,
    workspace: dir,
    projectId: 'prj_aaaaaaaa11111111',
  });
  const ctx = await bootHttp(t, [a, b, c], {
    dir,
    artifacts: {
      list: ({ runId }) => [
        {
          artifactId: 'art_aaaaaaaaaaaaaaaa',
          path: path.join(dir, 'out/a.md'),
          sha256: runId === a.id ? sha : 'd'.repeat(64),
          runId,
        },
      ],
    },
  });

  const anonymous = await fetch(`${ctx.base}/api/runs/compare?ids=${a.id},${b.id}`);
  assert.equal(anonymous.status, 401);

  for (const [query, code] of [
    ['', 'compare_ids_invalid'],
    ['?ids=', 'compare_ids_invalid'],
    ['?ids=bad', 'compare_ids_invalid'],
    [`?ids=${a.id},bad`, 'compare_ids_invalid'],
    [`?ids=${a.id}`, 'compare_ids_too_few'],
    [`?ids=${a.id},${a.id}`, 'compare_ids_too_few'],
    [`?ids=${a.id},${b.id},${c.id},run_xxxx4,run_xxxx5`, 'compare_ids_too_many'],
  ]) {
    const bad = await fetch(`${ctx.base}/api/runs/compare${query}`, { headers: ctx.auth });
    assert.equal(bad.status, 400, `${query} 应 400`);
    assert.equal((await bad.json()).code, code, `${query} 错误码`);
  }

  const missing = await fetch(`${ctx.base}/api/runs/compare?ids=${a.id},run_missing9`, { headers: ctx.auth });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, 'run_missing');

  const badProject = await fetch(`${ctx.base}/api/runs/compare?ids=${a.id},${b.id}&projectId=bad`, {
    headers: ctx.auth,
  });
  assert.equal(badProject.status, 400);
  assert.equal((await badProject.json()).code, 'project_id_invalid');

  const otherProject = makeRun('run_other001', {
    id: 'run_other001',
    cwd: dir,
    workspace: dir,
    projectId: 'prj_bbbbbbbb22222222',
  });
  const ctx2 = await bootHttp(t, [a, otherProject], { dir });
  const denied = await fetch(
    `${ctx2.base}/api/runs/compare?ids=${a.id},${otherProject.id}&projectId=prj_bbbbbbbb22222222`,
    { headers: ctx2.auth },
  );
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).code, 'project_scope_denied');

  const ok = await fetch(`${ctx.base}/api/runs/compare?ids=${a.id},${b.id},${c.id}`, { headers: ctx.auth });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.deepEqual(body.ids, [a.id, b.id, c.id]);
  assert.equal(body.runs.length, 3);
  assert.equal(body.alignment.rows.length, 2);
  assert.ok(Array.isArray(body.artifacts.items));
  assert.ok(Array.isArray(body.conclusion.diffs));
  assert.equal(body.conclusion.diffs.length, 2);
  assert.ok(Array.isArray(body.families));
  const serialized = JSON.stringify(body);
  assert.equal(serialized.includes('SECRET_OUTPUT'), false);
  assert.equal(serialized.includes(SECRET), false);
  assert.equal(serialized.includes(dir), false, '响应不能泄漏绝对路径');
  assert.ok(Buffer.byteLength(serialized, 'utf8') < 300_000);

  // 旧两两对比接口保持原有形状。
  const legacy = await fetch(`${ctx.base}/api/runs/${a.id}/compare/${b.id}`, { headers: ctx.auth });
  assert.equal(legacy.status, 200);
  const legacyBody = await legacy.json();
  assert.equal(legacyBody.left.id, a.id);
  assert.equal(legacyBody.right.id, b.id);
});

test('6C HTTP：GET /api/runs/compare 只读限流 429', async (t) => {
  const a = makeRun('run_rl000001');
  const b = makeRun('run_rl000002', { id: 'run_rl000002' });
  const ctx = await bootHttp(t, [a, b]);
  let limited = false;
  let lastStatus = 0;
  for (let i = 0; i < 130; i += 1) {
    const res = await fetch(`${ctx.base}/api/runs/compare?ids=${a.id},${b.id}`, { headers: ctx.auth });
    lastStatus = res.status;
    if (res.status === 429) {
      assert.equal((await res.json()).code, 'rate_limited');
      limited = true;
      break;
    }
  }
  assert.equal(limited, true, `应触发只读限流（最后状态 ${lastStatus}）`);
});

// ── CLI ──────────────────────────────────────────────────────────────

function runCli(home, args) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT,
    env: { ...process.env, ICOLINK_HOME: home, CONDUCTOR_HOME: home },
    encoding: 'utf8',
    timeout: 60_000,
  });
}

function seedCliRuns(home) {
  const now = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const base = {
    version: 1,
    runs: [
      {
        id: 'run_cli00001',
        prompt: `修复登录 ${SECRET}`,
        title: '修复登录',
        mode: 'lead',
        kind: 'run',
        cwd: home,
        workspace: home,
        harnessIds: ['workbuddy'],
        state: 'COMPLETED',
        outcome: 'ok',
        createdAt: now,
        updatedAt: now,
        endedAt: now,
        threadId: 'thr_cli00000001',
        steps: [
          {
            id: 'stp_1',
            taskId: 't1',
            harnessId: 'workbuddy',
            name: '实现',
            state: 'COMPLETED',
            output: '完成',
            artifacts: ['out/a.md'],
          },
        ],
        graph: {
          tasks: [
            {
              id: 't1',
              title: '实现登录',
              status: 'COMPLETED',
              assignedHarness: 'workbuddy',
              attempts: 1,
              artifacts: ['out/a.md'],
            },
          ],
          nodeMap: {},
          ok: true,
        },
        synthesis: { output: `最终结论 ${SECRET}` },
      },
      {
        id: 'run_cli00002',
        prompt: '修复登录',
        title: '修复登录 2',
        mode: 'lead',
        kind: 'run',
        cwd: home,
        workspace: home,
        harnessIds: ['dsh'],
        state: 'FAILED',
        outcome: null,
        createdAt: now,
        updatedAt: now,
        endedAt: now,
        threadId: 'thr_cli00000001',
        steps: [],
        synthesis: { output: '最终结论失败' },
      },
      {
        id: 'run_cli00003',
        prompt: '其他任务',
        title: '其他',
        mode: 'lead',
        kind: 'run',
        cwd: home,
        workspace: home,
        harnessIds: ['dsh'],
        state: 'COMPLETED',
        outcome: 'ok',
        createdAt: now,
        updatedAt: now,
        endedAt: now,
        steps: [],
      },
    ],
  };
  fs.writeFileSync(path.join(home, 'sessions.json'), JSON.stringify(base), 'utf8');
}

test('6C CLI：runs compare --ids 多选 JSON/人类可读与 --matrix；旧两两用法保持兼容', (t) => {
  const home = tmpDir(t, 'icolink-cli-cmpm-');
  seedCliRuns(home);

  const multi = runCli(home, [
    'runs',
    'compare',
    '--ids',
    'run_cli00001,run_cli00002,run_cli00003',
    '--json',
  ]);
  assert.equal(multi.status, 0, multi.stderr);
  const json = JSON.parse(multi.stdout);
  assert.deepEqual(json.ids, ['run_cli00001', 'run_cli00002', 'run_cli00003']);
  assert.equal(json.runs.length, 3);
  assert.equal(json.alignment.rows.length, 1);
  assert.equal(multi.stdout.includes(SECRET), false, 'JSON 输出不能含密钥');

  const family = runCli(home, ['runs', 'compare', '--ids', 'run_cli00001,run_cli00003', '--json']);
  assert.equal(family.status, 0, family.stderr);
  const familyJson = JSON.parse(family.stdout);
  assert.equal(
    familyJson.families
      .find((item) => item.runId === 'run_cli00001')
      .candidates.some((item) => item.id === 'run_cli00002'),
    true,
    '未选中的同话题/同提示词运行应作为同题族候选返回',
  );
  assert.equal(family.stdout.includes(SECRET), false);

  const human = runCli(home, ['runs', 'compare', '--ids', 'run_cli00001,run_cli00002', '--matrix']);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /run_cli00001/);
  assert.match(human.stdout, /run_cli00002/);
  assert.match(human.stdout, /未|未知/);
  assert.equal(human.stdout.includes(SECRET), false);

  const matrixPair = runCli(home, ['runs', 'compare', 'run_cli00001', 'run_cli00002', '--matrix', '--json']);
  assert.equal(matrixPair.status, 0, matrixPair.stderr);
  const matrixPairJson = JSON.parse(matrixPair.stdout);
  assert.deepEqual(matrixPairJson.ids, ['run_cli00001', 'run_cli00002']);

  // 旧用法输出旧 compareRuns 形状。
  const legacy = runCli(home, ['runs', 'compare', 'run_cli00001', 'run_cli00002', '--json']);
  assert.equal(legacy.status, 0, legacy.stderr);
  const legacyJson = JSON.parse(legacy.stdout);
  assert.equal(legacyJson.left.id, 'run_cli00001');
  assert.equal(legacyJson.right.id, 'run_cli00002');
  assert.equal(legacyJson.status.equal, false);

  for (const args of [
    ['runs', 'compare', '--ids', 'run_cli00001'],
    ['runs', 'compare', '--ids', 'run_cli00001,run_cli00001'],
    ['runs', 'compare', '--ids', 'run_cli00001,run_cli00002,run_cli00003,run_cli00004,run_cli00005'],
    ['runs', 'compare', '--ids', 'run_cli00001,bad'],
    ['runs', 'compare', '--ids', 'run_cli00001,run_missing9'],
  ]) {
    const bad = runCli(home, args);
    assert.notEqual(bad.status, 0, `${args.join(' ')} 应非 0`);
    assert.ok(bad.stderr.length > 0);
  }

  const help = runCli(home, ['help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--ids/);
  assert.match(help.stdout, /--matrix/);
});
