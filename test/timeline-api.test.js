/**
 * 批次 6A：协作时间线只读 API + 补充事件（只代码/ID/计数）。
 * 覆盖分页/有界/脱敏/参数校验/旧记录兼容，以及 assignment/review.finding 事件与审计映射。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { startServer } from '../src/server.js';
import { Store, publicEvent } from '../src/store.js';
import { createAuditSink } from '../src/audit/from-store.js';
import { buildTimeline, TIMELINE_LIMITS } from '../src/timeline.js';
import { createAssigner } from '../src/task-graph/assign.js';
import { runGraph } from '../src/task-graph/executor.js';
import { normalizeGraph } from '../src/task-graph/schema.js';
import { translateErrorCode } from '../public/error-i18n.js';

const ISO = '2026-12-27T00:00:00.000Z';
const SECRET = 'sk-timeline-secret-1234567890abcdef';

function tempStore(t) {
  const file = path.join(os.tmpdir(), `icolink-timeline-${randomUUID()}.json`);
  t.after(() => {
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
  return new Store(file);
}

function makeRun(over = {}) {
  const secretBody = `SECRET_BODY ${SECRET} 正文不得出现在时间线里`;
  return {
    id: 'run_tl000001',
    prompt: `SECRET PROMPT ${SECRET}`,
    mode: 'lead',
    state: 'RUNNING',
    outcome: null,
    projectId: '',
    cwd: 'C:\\Users\\alice\\private\\project',
    createdAt: ISO,
    updatedAt: ISO,
    startedAt: ISO,
    endedAt: null,
    steps: [
      {
        id: 'stp_1',
        harnessId: 'a',
        role: 'maker',
        taskId: 't1',
        state: 'COMPLETED',
        attempt: 1,
        round: 1,
        label: `实现登录 ${secretBody}`,
        startedAt: ISO,
        endedAt: '2026-12-27T00:01:00.000Z',
        durationMs: 60_000,
        output: secretBody,
        error: `C:\\Users\\alice\\secret.txt ${secretBody}`,
        context: {
          budgetChars: 4000,
          usedChars: 200,
          blocks: 1,
          budgetSource: 'default',
          actions: [],
          slice: {
            role: 'maker',
            budgetChars: 4000,
            usedChars: 200,
            hash: 'abcdef0123456789',
            included: [{ source: 'task', kind: 'task', refs: [], chars: 40, reason: 'required' }],
            omitted: [{ source: 'handoffBrief', reason: 'missing' }],
          },
        },
      },
      {
        id: 'stp_2',
        harnessId: 'b',
        role: 'maker',
        taskId: 't1',
        state: 'QUEUED',
        waitingOn: 'lane',
        attempt: 2,
        retryOf: 'stp_1',
        round: 1,
        label: '实现登录（重试）',
        startedAt: null,
        endedAt: null,
      },
      {
        id: 'stp_3',
        harnessId: 'c',
        role: 'checker',
        taskId: 't1',
        state: 'COMPLETED',
        attempt: 1,
        round: 1,
        label: '复核 实现登录',
        deliverable: false,
        startedAt: '2026-12-27T00:01:00.000Z',
        endedAt: '2026-12-27T00:02:00.000Z',
        durationMs: 60_000,
      },
      {
        id: 'stp_4',
        harnessId: 'd',
        role: 'synthesizer',
        taskId: '',
        state: 'COMPLETED',
        attempt: 1,
        round: 1,
        label: '汇总',
        startedAt: '2026-12-27T00:02:00.000Z',
        endedAt: '2026-12-27T00:03:00.000Z',
        durationMs: 60_000,
      },
    ],
    graph: {
      tasks: [
        {
          id: 't1',
          title: '实现登录',
          status: 'FAILED',
          needsHuman: true,
          assignedHarness: 'a',
          description: `SECRET DESCRIPTION ${secretBody}`,
          reviews: [
            {
              revision: 0,
              status: 'REQUEST_CHANGES',
              checkerRole: 'checker',
              reviewerHarnessId: 'c',
              independenceOk: true,
              at: '2026-12-27T00:01:30.000Z',
              issues: [{ id: 'issue-001', severity: 'high', description: `SECRET ISSUE ${secretBody}` }],
              findings: [
                {
                  id: 'issue-001',
                  severity: 'high',
                  category: 'review',
                  status: 'open',
                  description: `SECRET ISSUE ${secretBody}`,
                },
              ],
              summary: `SECRET SUMMARY ${secretBody}`,
              raw: `SECRET RAW ${secretBody}`,
              outputDigest: `SECRET DIGEST ${secretBody}`,
            },
            {
              revision: 1,
              status: 'PASS',
              checkerRole: 'checker',
              reviewerHarnessId: 'c',
              independenceOk: true,
              at: '2026-12-27T00:02:30.000Z',
              issues: [],
              findings: [
                {
                  id: 'issue-001',
                  severity: 'high',
                  category: 'review',
                  status: 'verified',
                  description: `SECRET ISSUE ${secretBody}`,
                },
              ],
            },
          ],
        },
      ],
      nodeMap: {},
      ok: false,
    },
    events: [
      {
        seq: 1,
        at: '2026-12-27T00:00:30.000Z',
        kind: 'task',
        code: 'assignment.decided',
        taskId: 't1',
        harnessId: 'a',
        role: 'lead',
        action: 'auto',
        reason: 'auto',
        count: 3,
      },
      {
        seq: 2,
        at: '2026-12-27T00:01:31.000Z',
        kind: 'finding',
        code: 'review.finding',
        taskId: 't1',
        findingId: 'issue-001',
        role: 'checker',
        status: 'open',
        fromStatus: '',
        severity: 'high',
        category: 'review',
        action: 'opened',
      },
    ],
    ...over,
  };
}

async function boot(t, run, { knowledge = null, coreExtra = {} } = {}) {
  const token = 'timeline-token-0123456789abcdef';
  const core = {
    store: { get: (id) => (id === run.id ? run : null) },
    config: {
      settings: { workspaceRoots: [] },
      listHarnessesAsync: async () => [],
    },
    orchestrator: { knowledgeOf: () => knowledge },
    ...coreExtra,
  };
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.port}`, token };
}

function getTimeline(ctx, runId = 'run_tl000001', query = '') {
  return fetch(`${ctx.base}/api/runs/${runId}/timeline${query}`, {
    headers: { Authorization: `Bearer ${ctx.token}` },
  });
}

test('时间线 API：派生角色/轮次/等待/重试/复核 verdict/finding 统计/当前阶段，且无正文/路径/密钥', async (t) => {
  const knowledge = {
    entries: [
      { id: 'k1', kind: 'review_finding', content: `SECRET KNOWLEDGE ${SECRET}`, status: 'open' },
      { id: 'k2', kind: 'decision', content: `SECRET DECISION ${SECRET}`, status: 'accepted' },
    ],
  };
  const ctx = await boot(t, makeRun(), { knowledge });
  const response = await getTimeline(ctx);
  assert.equal(response.status, 200);
  const body = await response.json();

  assert.equal(body.runId, 'run_tl000001');
  assert.equal(body.state, 'RUNNING');
  assert.ok(typeof body.phase === 'string' && body.phase.length > 0);
  assert.ok(typeof body.currentStage === 'string' && body.currentStage.length > 0);
  assert.ok(Array.isArray(body.entries) && body.entries.length >= 6);
  assert.ok(Array.isArray(body.roles));
  const roleKeys = body.roles.map((item) => item.role);
  for (const role of ['maker', 'checker', 'synthesizer']) {
    assert.ok(roleKeys.includes(role), `roles 应包含 ${role}`);
  }
  const entries = body.entries;
  assert.ok(entries.some((item) => item.action === 'step' && item.role === 'maker'));
  assert.ok(
    entries.some((item) => item.action === 'step' && item.waitingOn === 'lane'),
    '排队步骤要带 waitingOn',
  );
  assert.ok(
    entries.some((item) => item.action === 'step' && item.retry === true),
    '重试/换人可识别',
  );
  assert.ok(
    entries.some((item) => item.action === 'review' && item.status === 'REQUEST_CHANGES'),
    '复核 verdict 要进入时间线',
  );
  assert.ok(
    entries.some((item) => item.action === 'assignment'),
    'assignment.decided 事件要进入时间线',
  );
  assert.ok(
    entries.some((item) => item.action === 'finding'),
    'review.finding 事件要进入时间线',
  );
  assert.ok(entries.some((item) => item.role === 'synthesizer' && item.action === 'step'));

  assert.ok(body.findings);
  assert.equal(body.findings.counts.verified, 1);
  assert.ok(Array.isArray(body.findings.items));
  assert.equal(body.findings.items[0].description, undefined, 'finding 摘要不带描述正文');
  assert.ok(body.knowledge && body.knowledge.total === 2);
  assert.ok(Array.isArray(body.knowledge.kinds));
  assert.equal(JSON.stringify(body.knowledge).includes('SECRET KNOWLEDGE'), false);

  const serialized = JSON.stringify(body);
  for (const secret of [
    SECRET,
    'SECRET_BODY',
    'SECRET PROMPT',
    'SECRET DESCRIPTION',
    'SECRET ISSUE',
    'SECRET SUMMARY',
    'SECRET RAW',
    'SECRET DIGEST',
    'SECRET KNOWLEDGE',
    'alice',
    'C:\\\\Users',
  ]) {
    assert.equal(serialized.includes(secret), false, `时间线不得泄露：${secret}`);
  }
  assert.ok(Buffer.byteLength(serialized, 'utf8') < 128_000, '响应有界');
});

test('时间线 API：分页 limit/offset 有界，非法参数 400，未知运行 404，缺令牌 401', async (t) => {
  const ctx = await boot(t, makeRun());
  const first = await (await getTimeline(ctx, 'run_tl000001', '?limit=2&offset=0')).json();
  assert.equal(first.entries.length, 2);
  assert.equal(first.page.limit, 2);
  assert.equal(first.page.offset, 0);
  assert.equal(first.page.hasMore, true);
  assert.equal(first.page.nextOffset, 2);
  assert.ok(first.page.total >= 6);

  const second = await (await getTimeline(ctx, 'run_tl000001', '?limit=2&offset=2')).json();
  assert.equal(second.page.offset, 2);
  assert.equal(second.page.nextOffset, 4);
  assert.notEqual(second.entries[0].id, first.entries[0].id);

  const tail = await (await getTimeline(ctx, 'run_tl000001', '?limit=2&offset=999')).json();
  assert.deepEqual(tail.entries, []);
  assert.equal(tail.page.hasMore, false);
  assert.equal(tail.page.nextOffset, null);

  for (const query of ['?limit=0', '?limit=101', '?limit=abc', '?limit=1.5']) {
    const bad = await getTimeline(ctx, 'run_tl000001', query);
    assert.equal(bad.status, 400, `${query} 应返回 400`);
    assert.equal((await bad.json()).code, 'timeline_limit_invalid');
  }
  for (const query of ['?offset=-1', '?offset=abc', '?offset=1.5']) {
    const bad = await getTimeline(ctx, 'run_tl000001', query);
    assert.equal(bad.status, 400, `${query} 应返回 400`);
    assert.equal((await bad.json()).code, 'timeline_offset_invalid');
  }

  const missing = await getTimeline(ctx, 'run_missing999');
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, 'run_missing');

  const anon = await fetch(`${ctx.base}/api/runs/run_tl000001/timeline`);
  assert.equal(anon.status, 401);

  for (const code of ['timeline_limit_invalid', 'timeline_offset_invalid']) {
    const en = translateErrorCode(code, '中文', 'en');
    assert.ok(en && !en.includes('中文') && en !== `${code}.`, `${code} 需要英文文案`);
  }
});

test('时间线 API：项目范围校验与既有路由一致（400/403/404）', async (t) => {
  const run = makeRun({ projectId: '' });
  const ctx = await boot(t, run);
  const badId = await getTimeline(ctx, run.id, '?projectId=bad');
  assert.equal(badId.status, 400);
  assert.equal((await badId.json()).code, 'project_id_invalid');

  const other = await getTimeline(ctx, run.id, '?projectId=prj_other00001');
  assert.equal(other.status, 403);
  assert.equal((await other.json()).code, 'project_scope_denied');

  const scoped = makeRun({ id: 'run_tl000002', projectId: 'prj_missing0001' });
  const ctx2 = await boot(t, scoped, { coreExtra: { projects: { get: () => null } } });
  const missingProject = await getTimeline(ctx2, scoped.id);
  assert.equal(missingProject.status, 404);
  assert.equal((await missingProject.json()).code, 'project_missing');
});

test('时间线：旧记录/缺字段优雅退化；超长运行响应仍有界', () => {
  const old = buildTimeline({ id: 'run_old00001', state: 'COMPLETED', mode: 'broadcast' });
  assert.deepEqual(old.entries, []);
  assert.equal(old.currentStage, 'completed');
  assert.ok(old.findings && old.findings.counts);
  assert.ok(Array.isArray(old.roles));

  const waitHuman = buildTimeline({
    id: 'run_tl000003',
    state: 'RUNNING',
    graph: { tasks: [{ id: 't1', status: 'FAILED', needsHuman: true }] },
  });
  assert.equal(waitHuman.currentStage, 'waiting_human');

  const queued = buildTimeline({
    id: 'run_tl000004',
    state: 'RUNNING',
    steps: [{ id: 's1', role: 'maker', state: 'QUEUED', waitingOn: 'slot' }],
  });
  assert.equal(queued.currentStage, 'queued');
  assert.ok(queued.waitingOn && queued.waitingOn.kind === 'slot');

  const huge = buildTimeline({
    id: 'run_tl000005',
    state: 'RUNNING',
    steps: Array.from({ length: 320 }, (_, index) => ({
      id: `stp_${index}`,
      role: index % 2 ? 'maker' : 'checker',
      state: 'COMPLETED',
      startedAt: ISO,
      endedAt: ISO,
      attempt: 1,
    })),
    graph: {
      tasks: [
        {
          id: 't1',
          status: 'COMPLETED',
          reviews: [
            {
              revision: 0,
              status: 'REQUEST_CHANGES',
              findings: Array.from({ length: 8 }, (_, i) => ({
                id: `f${i}`,
                severity: 'high',
                category: 'review',
                status: 'open',
                description: '问题'.repeat(200),
              })),
            },
          ],
        },
      ],
    },
  });
  assert.ok(huge.entries.length <= TIMELINE_LIMITS.maxEntries);
  assert.equal(huge.truncated, true);
  assert.ok(huge.findings.items.length <= TIMELINE_LIMITS.maxFindingItems);
});

test('事件补齐：recordRunEvent > publicEvent 只投影代码/ID/计数；200 条窗口不变', (t) => {
  const store = tempStore(t);
  const run = store.createRun({ prompt: '事件测试', mode: 'broadcast', cwd: os.tmpdir(), harnessIds: ['a'] });
  store.recordRunEvent(run.id, {
    kind: 'task',
    code: 'assignment.decided',
    taskId: 't1',
    harnessId: 'a',
    role: 'lead',
    action: 'auto',
    reason: 'auto',
    count: 3,
    detail: 'candidates=3,rejected=0,reasons=2',
  });
  const raw = store.get(run.id).events.at(-1);
  assert.equal(raw.code, 'assignment.decided');
  assert.ok(raw.at, '事件要有时间');
  const pub = publicEvent(raw);
  assert.equal(pub.code, 'assignment.decided');
  assert.equal(pub.taskId, 't1');
  assert.equal(pub.harnessId, 'a');
  assert.equal(pub.count, 3);
  assert.equal(pub.action, 'auto');
  assert.equal(pub.reason, 'auto');
  assert.equal(pub.kind, 'task');

  for (let i = 0; i < 210; i += 1) {
    store.recordRunEvent(run.id, {
      kind: 'finding',
      code: 'review.finding',
      taskId: 't1',
      findingId: `f${i}`,
      status: 'open',
      fromStatus: '',
      role: 'checker',
    });
  }
  const events = store.get(run.id).events;
  assert.equal(events.length, 200, 'run.events 200 条窗口保持不变');
  assert.ok(events[0].seq < events[199].seq);
  assert.equal(publicEvent(events[199]).findingId, 'f209');
});

test('事件补齐：assignment.decided 带候选数与理由计数；review.finding 状态变化去重有界', async () => {
  const decided = [];
  const candidates = [
    { id: 'a', name: '甲' },
    { id: 'b', name: '乙' },
  ];
  const assign = createAssigner(async () => ({ candidates, profiles: {}, load: { a: 0, b: 1 } }), {
    onDecided: (info) => decided.push(info),
  });
  const task = { id: 't1', requires: [], assignedHarness: 'a' };
  assert.equal(await assign(task, { attempt: 0, revision: 0 }), 'a');
  assert.equal(decided.length, 1);
  assert.equal(decided[0].harnessId, 'a');
  assert.equal(decided[0].candidates.length, 2);
  assert.ok(Array.isArray(decided[0].reasons) && decided[0].reasons.length > 0);
  assert.equal(decided[0].rejected.length, 0);

  const graph = normalizeGraph({
    tasks: [{ id: 'w', description: '写文件', reviewer: 'r', reviewPolicy: { maxRevisions: 1 } }],
  });
  const events = [];
  let round = 0;
  await runGraph(graph, {
    execute: async () => ({ ok: true, output: '初稿' }),
    review: async () => {
      round += 1;
      if (round === 1) {
        return {
          status: 'REQUEST_CHANGES',
          independenceOk: true,
          issues: [{ id: 'i1', severity: 'high', description: '缺少错误处理', explicitId: true }],
        };
      }
      return { status: 'PASS', independenceOk: true, issues: [] };
    },
    onEvent: (event) => {
      if (event.type === 'review_finding') events.push(event);
    },
  });
  assert.ok(events.length >= 1, 'finding 状态变化要发出事件');
  const changes = events.flatMap((item) => item.changes || []);
  assert.ok(changes.some((item) => item.id === 'i1' && item.from === '' && item.to === 'open'));
  assert.ok(changes.some((item) => item.id === 'i1' && item.to === 'verified'));
  for (const event of events) {
    assert.equal(JSON.stringify(event).includes('缺少错误处理'), false, '事件不带 finding 描述正文');
    assert.ok((event.changes || []).length <= 8);
  }
});

test('事件补齐：审计映射 assignment.decided / review.finding（不含正文），人工决策不重复写审计', () => {
  const records = [];
  const sink = createAuditSink({
    audit: { append: (record) => records.push(record) },
    now: () => new Date(ISO),
  });
  const run = { id: 'run_tl000006', projectId: 'prj_audit00001' };
  sink.onEvent(
    {
      kind: 'task',
      code: 'assignment.decided',
      taskId: 't1',
      harnessId: 'a',
      action: 'auto',
      reason: 'auto',
      count: 3,
      detail: 'candidates=3,rejected=0,reasons=2',
      at: ISO,
    },
    run,
  );
  sink.onEvent(
    {
      kind: 'finding',
      code: 'review.finding',
      taskId: 't1',
      findingId: 'issue-001',
      role: 'checker',
      status: 'open',
      fromStatus: '',
      severity: 'high',
      category: 'review',
      origin: 'review',
      at: ISO,
    },
    run,
  );
  sink.onEvent(
    {
      kind: 'finding',
      code: 'review.finding',
      taskId: 't1',
      findingId: 'issue-001',
      role: 'user',
      status: 'waived',
      fromStatus: 'open',
      action: 'decision',
      origin: 'manual',
      at: ISO,
    },
    run,
  );
  const events = records.map((item) => item.event);
  assert.deepEqual(events, ['assignment.decided', 'review.finding']);
  assert.equal(records[0].detail.taskId, 't1');
  assert.equal(records[0].detail.harnessId, 'a');
  assert.equal(records[0].detail.candidates, 3);
  assert.equal(records[1].detail.findingId, 'issue-001');
  assert.equal(records[1].detail.status, 'open');
  assert.equal(JSON.stringify(records).includes('缺少错误处理'), false);
});
