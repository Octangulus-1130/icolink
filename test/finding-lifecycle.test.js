/**
 * C3 finding 生命周期 v1：跨版本派生、有界持久化/公开、人工决策与知识同步。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  FINDING_STATUSES,
  advanceFindings,
  applyFindingDecision,
  findingDescriptionHash,
  latestTaskFindings,
  projectRunFindings,
  sanitizeFindingDecisions,
} from '../src/task-graph/findings.js';
import { sanitizeReviewHistory, sanitizeReviewRecord } from '../src/task-graph/review.js';
import { normalizeGraph } from '../src/task-graph/schema.js';
import { runGraph } from '../src/task-graph/executor.js';
import { assessQuality } from '../src/task-graph/quality.js';
import { sanitizeQuality } from '../src/store/quality-shape.js';
import { sanitizeStoredRun } from '../src/store/sanitizers.js';
import { publicRun } from '../src/store/public-shape.js';
import { Orchestrator } from '../src/orchestrator.js';
import { Store } from '../src/store.js';

function issue(over = {}) {
  return {
    id: 'issue-001',
    explicitId: true,
    severity: 'high',
    category: 'review',
    description: '缺少输入校验',
    evidence: ['src/a.js:10'],
    suggestion: '补上校验',
    ...over,
  };
}

test('C3 生命周期：同一 issue id 跨轮修复 → fixed → PASS verified', () => {
  assert.ok(FINDING_STATUSES.includes('open'));
  assert.ok(FINDING_STATUSES.includes('verified'));
  assert.ok(FINDING_STATUSES.includes('waived'));
  assert.ok(FINDING_STATUSES.includes('accepted-risk'));
  assert.ok(FINDING_STATUSES.includes('needsHuman'));
  assert.ok(FINDING_STATUSES.includes('rejectedNeedHuman'));

  const first = advanceFindings([], [issue()], {
    revision: 0,
    reviewStatus: 'REQUEST_CHANGES',
    reviewerHarnessId: 'checker-a',
  });
  assert.equal(first.length, 1);
  assert.equal(first[0].id, 'issue-001');
  assert.equal(first[0].status, 'open');
  assert.equal(first[0].raisedByHarnessId, 'checker-a');
  assert.equal(first[0].firstRevision, 0);
  assert.equal(first[0].occurrences, 1);
  assert.equal(first[0].category, 'review');

  // REQUEST_CHANGES 后上一轮有、本轮无 → fixed（还未 verified）
  const second = advanceFindings(first, [], {
    revision: 1,
    reviewStatus: 'REQUEST_CHANGES',
    reviewerHarnessId: 'checker-a',
  });
  assert.equal(second[0].status, 'fixed');
  assert.ok(second.some((item) => item.id === 'issue-001'));

  // 后续 PASS 才 verified
  const third = advanceFindings(second, [], {
    revision: 2,
    reviewStatus: 'PASS',
    reviewerHarnessId: 'checker-a',
  });
  assert.equal(third.find((item) => item.id === 'issue-001').status, 'verified');
});

test('C3 生命周期：仍在 → open/reopened；修后再现 → reopened；不同 id 同描述不合并', () => {
  const first = advanceFindings([], [issue()], {
    revision: 0,
    reviewStatus: 'REQUEST_CHANGES',
    reviewerHarnessId: 'b',
  });
  const still = advanceFindings(first, [issue({ description: '缺少输入校验（仍然存在）' })], {
    revision: 1,
    reviewStatus: 'REQUEST_CHANGES',
    reviewerHarnessId: 'b',
  });
  assert.ok(['open', 'reopened'].includes(still[0].status));
  assert.equal(still[0].occurrences, 2);

  const fixed = advanceFindings(still, [], {
    revision: 2,
    reviewStatus: 'REQUEST_CHANGES',
    reviewerHarnessId: 'b',
  });
  assert.equal(fixed[0].status, 'fixed');
  const reopened = advanceFindings(fixed, [issue()], {
    revision: 3,
    reviewStatus: 'REQUEST_CHANGES',
    reviewerHarnessId: 'b',
  });
  assert.equal(reopened[0].status, 'reopened');

  // 不同显式 id 即使描述完全相同也不能误合并
  const a = advanceFindings([], [issue({ id: 'A', description: '缺少输入校验' })], {
    revision: 0,
    reviewStatus: 'REQUEST_CHANGES',
    reviewerHarnessId: 'b',
  });
  const b = advanceFindings(a, [issue({ id: 'B', description: '缺少输入校验' })], {
    revision: 1,
    reviewStatus: 'REQUEST_CHANGES',
    reviewerHarnessId: 'b',
  });
  assert.equal(b.length, 2, '不同 id 同描述不合并');
  assert.equal(b.find((item) => item.id === 'A').status, 'fixed');
  assert.equal(b.find((item) => item.id === 'B').status, 'open');
});

test('C3 生命周期：无显式 id 时按规范化描述 hash 保守匹配（空白/标点差异）', () => {
  const first = advanceFindings(
    [],
    [issue({ id: 'issue-001', explicitId: false, description: '缺少输入校验：A/B' })],
    { revision: 0, reviewStatus: 'REQUEST_CHANGES', reviewerHarnessId: 'b' },
  );
  const second = advanceFindings(
    first,
    [issue({ id: 'issue-001', explicitId: false, description: '缺少输入校验 A B' })],
    { revision: 1, reviewStatus: 'REQUEST_CHANGES', reviewerHarnessId: 'b' },
  );
  assert.equal(second.length, 1, '规范化后 hash 相同应视为同一条');
  assert.equal(second[0].id, first[0].id, '保留首次的 finding id');
  assert.equal(second[0].occurrences, 2);
  assert.equal(findingDescriptionHash('缺少输入校验：A/B'), findingDescriptionHash('  缺少输入校验 A B  '));
});

test('C3 生命周期：UNREVIEWED/PASS 不错误关闭未修复项；REJECT 与 needsHuman 标记', () => {
  const open = advanceFindings([], [issue()], {
    revision: 0,
    reviewStatus: 'REQUEST_CHANGES',
    reviewerHarnessId: 'b',
  });
  const unreviewed = advanceFindings(open, [], {
    revision: 1,
    reviewStatus: 'UNREVIEWED',
    reviewerHarnessId: 'b',
  });
  assert.equal(['fixed', 'verified'].includes(unreviewed[0].status), false, 'UNREVIEWED 不能关闭 finding');

  // PASS 仍列出问题：不能把未修复项关闭
  const passWithIssue = advanceFindings(open, [issue()], {
    revision: 1,
    reviewStatus: 'PASS',
    reviewerHarnessId: 'b',
  });
  assert.equal(['fixed', 'verified'].includes(passWithIssue[0].status), false);

  const rejected = advanceFindings(open, [issue()], {
    revision: 1,
    reviewStatus: 'REJECT',
    reviewerHarnessId: 'b',
  });
  assert.equal(rejected[0].status, 'rejectedNeedHuman');

  // 改满上限 needsHuman
  const exhausted = advanceFindings(open, [issue()], {
    revision: 1,
    reviewStatus: 'REQUEST_CHANGES',
    reviewerHarnessId: 'b',
    needsHuman: true,
  });
  assert.equal(exhausted[0].status, 'needsHuman');
  assert.equal(['fixed', 'verified'].includes(exhausted[0].status), false);
});

test('C3 生命周期：每版 ≤8 findings 有界且 sanitize/public 兼容旧记录', () => {
  const many = Array.from({ length: 12 }, (_, index) =>
    issue({ id: `issue-${index}`, description: `问题 ${index}` }),
  );
  const ledger = advanceFindings([], many, {
    revision: 0,
    reviewStatus: 'REQUEST_CHANGES',
    reviewerHarnessId: 'b',
  });
  assert.ok(ledger.length <= 8);

  const secret = 'sk-finding-secret-1234567890abcdef';
  const record = sanitizeReviewRecord({
    revision: 1,
    status: 'REQUEST_CHANGES',
    reviewerId: 'b',
    reviewerHarnessId: 'b',
    checkerRole: 'checker',
    findings: [
      {
        ...issue(),
        status: 'open',
        description: `问题 ${secret}`,
        suggestion: `建议 ${secret}`,
        evidence: [`证据 ${secret}`],
      },
    ],
  });
  assert.equal(record.checkerRole, 'checker');
  assert.equal(record.findings.length, 1);
  assert.equal(JSON.stringify(record).includes(secret), false, 'findings 文本同样脱敏');
  assert.match(record.findings[0].description, /已隐藏/);

  // 旧记录：没有 findings/checkerRole 字段也能读，不补造已修复
  const old = sanitizeReviewRecord({ revision: 0, status: 'REQUEST_CHANGES', issues: [issue()] });
  assert.equal(old.status, 'REQUEST_CHANGES');
  assert.equal(old.issues.length, 1);
  assert.equal(Array.isArray(old.findings), true);
  assert.equal(old.findings.length, 0, '旧记录 sanitize 不伪造生命周期 findings');

  const history = sanitizeReviewHistory(
    Array.from({ length: 8 }, () => ({
      revision: 1,
      status: 'REQUEST_CHANGES',
      findings: Array.from({ length: 8 }, (_, i) => ({
        ...issue({ id: `f${i}`, description: `${'长'.repeat(500)}-${i}` }),
        status: 'open',
      })),
      issues: Array.from({ length: 8 }, () => ({
        description: '长'.repeat(600),
        suggestion: '建'.repeat(600),
      })),
    })),
  );
  assert.ok(Buffer.byteLength(JSON.stringify(history), 'utf8') <= 24_000);
  assert.ok(history.at(-1).findings.length <= 8);

  const stored = sanitizeStoredRun({
    id: 'run_finding0001',
    state: 'FAILED',
    steps: [],
    graph: { tasks: [{ id: 't1', reviews: [record] }] },
    findingDecisions: [
      { taskId: 't1', findingId: 'issue-001', action: 'waive', at: '2026-12-31T00:00:00.000Z', note: 'x' },
    ],
  });
  assert.equal(stored.findingDecisions.length, 1);
  assert.equal(stored.findingDecisions[0].action, 'waived');
  const pub = publicRun(stored);
  assert.equal(pub.graph.tasks[0].reviews[0].findings[0].status, 'open');
  assert.equal(pub.findingDecisions[0].action, 'waived');
});

test('C3 执行器修订循环：review 记录带 checkerRole + findings，跨版本状态落到记录', async () => {
  const graph = normalizeGraph({
    tasks: [
      {
        id: 't1',
        description: '实现登录',
        reviewer: 'b',
        reviewPolicy: { maxRevisions: 1 },
      },
    ],
  });
  let round = 0;
  const result = await runGraph(graph, {
    execute: async () => ({ ok: true, output: '第一版' }),
    review: async () => {
      round += 1;
      if (round === 1) {
        return {
          status: 'REQUEST_CHANGES',
          independenceOk: true,
          reviewerHarnessId: 'b',
          reviewerId: 'b',
          issues: [{ id: 'issue-001', severity: 'high', description: '缺少校验', suggestion: '补上' }],
          criteria: [],
        };
      }
      return {
        status: 'PASS',
        independenceOk: true,
        reviewerHarnessId: 'b',
        reviewerId: 'b',
        issues: [],
        criteria: [{ name: '检查项', status: 'PASS', reason: 'ok' }],
      };
    },
  });
  const task = result.graph.get('t1');
  assert.equal(task.reviews.length, 2);
  assert.equal(task.reviews[0].checkerRole, 'checker');
  assert.equal(task.reviews[0].findings.length, 1);
  assert.equal(task.reviews[0].findings[0].status, 'open');
  assert.equal(task.reviews[0].findings[0].id, 'issue-001');
  assert.equal(task.reviews[1].status, 'PASS');
  assert.equal(task.reviews[1].findings[0].status, 'verified');
  assert.equal(task.status, 'COMPLETED');
});

test('C3 执行器：改满上限 finding 不关闭并标 needsHuman', async () => {
  const graph = normalizeGraph({
    tasks: [
      {
        id: 't1',
        description: '实现登录',
        reviewer: 'b',
        reviewPolicy: { maxRevisions: 1 },
      },
    ],
  });
  const result = await runGraph(graph, {
    execute: async () => ({ ok: true, output: '没改好' }),
    review: async () => ({
      status: 'REQUEST_CHANGES',
      independenceOk: true,
      reviewerHarnessId: 'b',
      reviewerId: 'b',
      issues: [{ id: 'issue-001', severity: 'high', description: '仍然缺少校验' }],
      criteria: [],
    }),
  });
  const task = result.graph.get('t1');
  assert.equal(task.needsHuman, true);
  const last = task.reviews.at(-1);
  assert.equal(last.findings[0].status, 'needsHuman');
  assert.equal(['fixed', 'verified'].includes(last.findings[0].status), false);
});

test('C3 人工决策：waive/accept-risk 不改写原 review，投影生效且非法状态明确', () => {
  const run = {
    id: 'run_finding0002',
    state: 'FAILED',
    steps: [],
    graph: {
      tasks: [
        {
          id: 't1',
          title: '任务',
          reviews: [
            {
              revision: 0,
              status: 'REQUEST_CHANGES',
              checkerRole: 'checker',
              reviewerHarnessId: 'b',
              findings: [
                {
                  ...issue(),
                  status: 'open',
                  raisedByHarnessId: 'b',
                  firstRevision: 0,
                  lastRevision: 0,
                  occurrences: 1,
                },
                {
                  ...issue({ id: 'issue-002', description: '固定问题' }),
                  status: 'fixed',
                  raisedByHarnessId: 'b',
                  firstRevision: 0,
                  lastRevision: 0,
                  occurrences: 1,
                },
              ],
              raw: 'RAW_SHOULD_NOT_LEAK',
              outputDigest: 'DIGEST_SHOULD_NOT_LEAK',
            },
          ],
        },
      ],
    },
  };
  const before = projectRunFindings(run);
  assert.equal(before.findings.length, 2);
  assert.equal(before.counts.open, 1);
  assert.equal(before.counts.fixed, 1);
  assert.equal(JSON.stringify(before).includes('RAW_SHOULD_NOT_LEAK'), false);
  assert.equal(JSON.stringify(before).includes('DIGEST_SHOULD_NOT_LEAK'), false);

  const waive = applyFindingDecision(run, {
    taskId: 't1',
    findingId: 'issue-001',
    action: 'waive',
    note: '已知限制，先豁免',
  });
  assert.equal(waive.ok, true);
  assert.equal(waive.decision.action, 'waived');
  run.findingDecisions = waive.decisions;
  const after = projectRunFindings(run);
  assert.equal(after.findings.find((item) => item.id === 'issue-001').status, 'waived');
  assert.equal(run.graph.tasks[0].reviews[0].findings[0].status, 'open', '原 review 记录不被改写');

  const risk = applyFindingDecision(run, {
    taskId: 't1',
    findingId: 'issue-001',
    action: 'accept-risk',
    note: '接受风险',
  });
  assert.equal(risk.ok, true);
  assert.equal(risk.decision.action, 'accepted-risk');

  const badAction = applyFindingDecision(run, { taskId: 't1', findingId: 'issue-001', action: 'hack' });
  assert.equal(badAction.ok, false);
  assert.equal(badAction.status, 400);
  assert.equal(badAction.code, 'finding_action_invalid');

  const missing = applyFindingDecision(run, { taskId: 't1', findingId: 'nope', action: 'waive' });
  assert.equal(missing.ok, false);
  assert.equal(missing.status, 404);
  assert.equal(missing.code, 'finding_missing');

  const closed = applyFindingDecision(run, { taskId: 't1', findingId: 'issue-002', action: 'waive' });
  assert.equal(closed.ok, false);
  assert.equal(closed.status, 409);
  assert.equal(closed.code, 'finding_not_open');

  const badRef = applyFindingDecision(run, { taskId: '', findingId: 'x', action: 'waive' });
  assert.equal(badRef.ok, false);
  assert.equal(badRef.status, 400);
  assert.equal(badRef.code, 'finding_ref_invalid');

  // 有界：最多 32 条决策，保留最新；备注脱敏限长
  const secret = 'sk-decision-secret-1234567890abcdef';
  const decisions = Array.from({ length: 40 }, (_, index) => ({
    taskId: 't1',
    findingId: `f-${index}`,
    action: 'waive',
    at: '2026-12-31T00:00:00.000Z',
    note: `备注 ${secret} ${'长'.repeat(300)}`,
  }));
  const bounded = sanitizeFindingDecisions(decisions);
  assert.equal(bounded.length, 32);
  assert.equal(JSON.stringify(bounded).includes(secret), false);
  assert.ok(bounded.every((item) => item.note.length <= 200));
});

test('C3 旧记录投影：旧 issues 兼容为 open finding，未知/缺字段不崩', () => {
  const oldRun = {
    id: 'run_finding0003',
    graph: {
      tasks: [
        {
          id: 'old',
          status: 'COMPLETED',
          reviews: [
            {
              revision: 0,
              status: 'REQUEST_CHANGES',
              issues: [{ id: 'issue-001', severity: 'high', description: '旧问题' }],
            },
          ],
        },
      ],
    },
  };
  const projected = projectRunFindings(oldRun);
  assert.equal(projected.findings.length, 1);
  assert.equal(projected.findings[0].id, 'issue-001');
  assert.equal(projected.findings[0].status, 'open');
  assert.equal(projected.findings[0].baseStatus, 'open');
  const latest = latestTaskFindings(oldRun.graph.tasks[0]);
  assert.equal(latest.length, 1);
  assert.equal(latest[0].description, '旧问题');
  assert.equal(projectRunFindings({ id: 'run_nograph01' }).findings.length, 0);
});

test('C3 verifier=rule-checks 显式标记质量规则检查（不伪装成 Harness）', () => {
  const graph = normalizeGraph({ tasks: [{ id: 't1', description: '做 A', status: 'COMPLETED' }] });
  const quality = assessQuality({ tasks: graph.tasks.map((task) => ({ ...task, output: '完成' })) });
  assert.equal(quality.verifier, 'rule-checks');
  assert.equal(quality.verifierHarnessId, undefined, '规则检查不是 Harness');
  const sanitized = sanitizeQuality(quality);
  assert.equal(sanitized.verifier, 'rule-checks');
  const other = sanitizeQuality({ verdict: 'ok', verifier: 'fake-harness' });
  assert.equal(other.verifier, 'rule-checks');
});

test('C3 知识同步：运行收尾把 review finding 写入 knowledge-handoff 的 review_finding 条目', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-find-kn-')));
  const file = path.join(os.tmpdir(), `icolink-find-kn-${randomUUID()}.json`);
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
    try {
      fs.unlinkSync(file);
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(`${file}.runs`, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });
  const store = new Store(file);
  const makeHarness = (id, name) => ({
    id,
    name,
    monogram: id.slice(0, 1),
    detected: true,
    timeoutMs: 30000,
  });
  const harnesses = [makeHarness('lead', '主管'), makeHarness('a', '甲'), makeHarness('r', '审')];
  const config = {
    settings: {
      maxConcurrent: 2,
      defaultTimeoutMs: 30000,
      workspaceRoots: [dir],
      citationPolicy: 'warn',
    },
    findHarness: (id) => harnesses.find((item) => item.id === id) || null,
    runtimeSecrets: () => ({}),
    capabilityProfiles: () => ({}),
  };
  const okStep = (harness, output) => ({
    state: 'COMPLETED',
    exitCode: 0,
    output,
    durationMs: 3,
    error: '',
    truncated: false,
    stdinMode: true,
    harnessId: harness.id,
    name: harness.name,
    monogram: harness.monogram,
  });
  let reviewRound = 0;
  const orchestrator = new Orchestrator({
    store,
    config,
    board: null,
    execute: async ({ harness, prompt }) => {
      if (harness.id === 'lead' && prompt.includes('拆解')) {
        return okStep(
          harness,
          JSON.stringify({
            tasks: [
              {
                id: 't1',
                description: '写一个文件',
                assignedHarness: 'a',
                reviewer: 'r',
                reviewPolicy: { maxRevisions: 1 },
              },
            ],
          }),
        );
      }
      if (prompt.includes('你是一名独立复核者')) {
        reviewRound += 1;
        if (reviewRound === 1) {
          return okStep(
            harness,
            '{"status":"REQUEST_CHANGES","issues":[{"id":"issue-001","severity":"high","description":"缺少错误处理"}],"criteria":[]}',
          );
        }
        return okStep(
          harness,
          '{"status":"PASS","issues":[],"criteria":[{"name":"检查项","status":"PASS"}]}',
        );
      }
      return okStep(harness, '写好了');
    },
  });
  const started = await orchestrator.start({
    prompt: '整体任务',
    harnessIds: ['lead', 'a', 'r'],
    mode: 'lead',
    synthesize: false,
    cwd: dir,
  });
  const deadline = Date.now() + 5000;
  let done = null;
  while (Date.now() < deadline) {
    const run = store.get(started.id);
    if (run && ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT'].includes(run.state)) {
      done = run;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(done, '运行应结束');
  const knowledge = orchestrator.knowledgeOf(started.id);
  assert.ok(knowledge, '应有知识记录');
  const entry = knowledge.entries.find((item) => item.kind === 'review_finding');
  assert.ok(entry, 'review finding 必须同步到知识交接');
  assert.match(entry.content, /缺少错误处理/);
  assert.equal(entry.sourceTask, 't1');
  assert.ok(
    entry.evidence.some((item) => item.kind === 'review' && item.ref.includes('issue-001')),
    '证据指向 review finding',
  );
});
