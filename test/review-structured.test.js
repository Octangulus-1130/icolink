/**
 * A-02 结构化复核结果：criteria / issues(id/evidence) / summary / unverified，
 * 修订前后的可追溯记录，以及旧 JSON 复核结果的兼容性。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  REVIEW_STATUS,
  buildReviewPrompt,
  deriveReviewCriteria,
  formatReviewFeedback,
  parseReview,
  sanitizeReviewRecord,
} from '../src/task-graph/review.js';
import { normalizeGraph } from '../src/task-graph/schema.js';
import { runGraph } from '../src/task-graph/executor.js';
import { sanitizeTaskGraph } from '../src/store/sanitizers.js';

test('A-02 检查项从任务要求/预期产出/实际交付物派生', () => {
  const criteria = deriveReviewCriteria(
    {
      title: '实现登录',
      description: '实现登录接口并覆盖失败分支',
      expectedOutput: ['src/login.js', '失败分支测试'],
    },
    { artifacts: ['src/login.js'] },
  );
  assert.ok(criteria.some((item) => item.name === '任务要求已覆盖'));
  assert.ok(criteria.some((item) => item.name === '产出：src/login.js'));
  assert.ok(criteria.some((item) => item.name === '产出：失败分支测试'));
  const deliverable = criteria.find((item) => item.name === '交付物与声明一致');
  assert.match(deliverable.check, /src\/login\.js/);
  assert.ok(criteria.every((item) => item.check && item.name));

  const prompt = buildReviewPrompt(
    {
      title: '实现登录',
      description: '实现登录接口',
      expectedOutput: ['src/login.js'],
    },
    { output: '已完成登录接口', artifacts: ['src/login.js'] },
  );
  assert.match(prompt, /## 检查项/);
  assert.match(prompt, /任务要求已覆盖/);
  assert.match(prompt, /产出：src\/login\.js/);
  assert.match(prompt, /UNVERIFIED/);
  assert.match(prompt, /"criteria"/);
  assert.match(prompt, /"summary"/);
  assert.match(prompt, /"unverified"/);
  assert.match(prompt, /"evidence"/);
});

test('A-02 旧 JSON 兼容：只有 status + issues 时仍按原规则判定', () => {
  assert.equal(parseReview('{"status":"PASS","issues":[]}').status, REVIEW_STATUS.PASS);
  assert.equal(parseReview('{"status":"REQUEST_CHANGES","issues":[]}').status, REVIEW_STATUS.REQUEST_CHANGES);
  assert.equal(parseReview('{"status":"REJECT","issues":[]}').status, REVIEW_STATUS.REJECT);
  const legacy = parseReview(
    JSON.stringify({
      status: 'REQUEST_CHANGES',
      issues: [{ severity: 'high', description: '缺少校验', suggestion: '补上' }],
    }),
  );
  assert.equal(legacy.ok, true);
  assert.equal(legacy.issues[0].id, 'issue-001', '旧问题自动补稳定编号');
  assert.deepEqual(legacy.issues[0].evidence, []);
  assert.deepEqual(legacy.criteria, []);
  assert.deepEqual(legacy.unverified, []);
  assert.equal(legacy.summary, '');
});

test('A-02 解析：非法 JSON / 非法结论仍是 UNREVIEWED，绝不当成 PASS', () => {
  for (const raw of ['', '我觉得还行', '{"status":"LOOKS_GOOD"}', '{"status":"PASS",']) {
    const result = parseReview(raw);
    assert.equal(result.ok, false);
    assert.equal(result.status, REVIEW_STATUS.UNREVIEWED);
    assert.deepEqual(result.criteria, []);
    assert.deepEqual(result.unverified, []);
    assert.ok(result.problems.length);
  }
});

test('A-02 解析：完整结构化字段被保留并按上限截断', () => {
  const result = parseReview(
    JSON.stringify({
      status: 'REQUEST_CHANGES',
      criteria: [
        { name: '功能完整', status: 'PASS', reason: '符合要求' },
        { name: '边界条件', status: 'FAIL', reason: '未处理空输入' },
        { name: '外部依赖', status: 'UNVERIFIED', reason: '材料未提供' },
      ],
      issues: [
        {
          id: 'issue-001',
          severity: 'high',
          description: '空输入会导致异常',
          evidence: ['src/a.js:12', '测试日志'],
          suggestion: '增加校验',
        },
      ],
      summary: '还需处理一个阻塞问题',
      unverified: ['第三方接口超时行为'],
      approvedArtifacts: ['src/a.js'],
    }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.status, REVIEW_STATUS.REQUEST_CHANGES);
  assert.equal(result.criteria.length, 3);
  assert.equal(result.criteria[1].status, 'FAIL');
  assert.equal(result.criteria[2].status, 'UNVERIFIED');
  assert.equal(result.issues[0].id, 'issue-001');
  assert.equal(result.issues[0].severity, 'high');
  assert.deepEqual(result.issues[0].evidence, ['src/a.js:12', '测试日志']);
  assert.equal(result.summary, '还需处理一个阻塞问题');
  assert.deepEqual(result.unverified, ['第三方接口超时行为']);
  assert.deepEqual(result.approvedArtifacts, ['src/a.js']);
});

test('A-02 结论护栏：criteria FAIL / UNVERIFIED / unverified / high 都不能被 PASS 覆盖', () => {
  const cases = [
    {
      name: 'criteria FAIL',
      payload: {
        status: 'PASS',
        criteria: [
          { name: '功能', status: 'PASS', reason: 'ok' },
          { name: '边界', status: 'FAIL', reason: '未覆盖空输入' },
        ],
      },
    },
    {
      name: 'criteria UNVERIFIED',
      payload: {
        status: 'PASS',
        criteria: [{ name: '边界', status: 'UNVERIFIED', reason: '无法确认' }],
      },
    },
    {
      name: 'criteria 缺状态',
      payload: {
        status: 'PASS',
        criteria: [{ name: '边界', reason: '没有写明状态' }],
      },
    },
    {
      name: 'criteria 为空',
      payload: { status: 'PASS', criteria: [] },
    },
    {
      name: 'unverified 非空',
      payload: { status: 'PASS', criteria: [{ name: '全部', status: 'PASS' }], unverified: ['没核对'] },
    },
    {
      name: 'high issue',
      payload: {
        status: 'PASS',
        issues: [{ severity: 'high', description: '严重缺陷' }],
      },
    },
  ];
  for (const item of cases) {
    const result = parseReview(JSON.stringify(item.payload));
    assert.equal(result.ok, true, item.name);
    assert.equal(result.status, REVIEW_STATUS.REQUEST_CHANGES, `${item.name} 不能被 PASS 覆盖`);
    assert.ok(result.problems.length, `${item.name} 要说明为什么降级`);
  }

  const allPass = parseReview(
    JSON.stringify({
      status: 'PASS',
      criteria: [{ name: '全部要求', status: 'PASS', reason: '逐条核对通过' }],
      issues: [],
      unverified: [],
    }),
  );
  assert.equal(allPass.status, REVIEW_STATUS.PASS);
  assert.deepEqual(allPass.problems, []);
});

test('A-02 修订反馈：criteria / unverified / issue id 与证据都反馈给执行者', () => {
  const feedback = formatReviewFeedback({
    criteria: [
      { name: '功能完整', status: 'PASS', reason: 'ok' },
      { name: '边界条件', status: 'FAIL', reason: '未处理空输入' },
    ],
    unverified: ['外部接口行为'],
    issues: [
      {
        id: 'issue-001',
        severity: 'high',
        description: '空输入会导致异常',
        evidence: ['src/a.js:12'],
        suggestion: '增加校验',
      },
    ],
    summary: '还需一版',
  });
  assert.match(feedback, /边界条件/);
  assert.match(feedback, /未处理空输入/);
  assert.match(feedback, /外部接口行为/);
  assert.match(feedback, /issue-001/);
  assert.match(feedback, /\[high\]/);
  assert.match(feedback, /src\/a\.js:12/);
  assert.match(feedback, /增加校验/);
  assert.match(feedback, /还需一版/);
  assert.doesNotMatch(feedback, /\[PASS\] 功能完整/);
  assert.match(formatReviewFeedback({}), /没有给出具体问题/);
});

test('A-02 修订循环：每版复核记录可追溯，上一轮结构化意见带入下一版', async () => {
  const prompts = [];
  const graph = normalizeGraph({
    tasks: [{ id: 'a', description: '实现登录', reviewer: 'r', reviewPolicy: { maxRevisions: 1 } }],
  });
  let round = 0;
  const result = await runGraph(graph, {
    execute: async (task, ctx) => {
      prompts.push(ctx.previousReview || '(首次)');
      return { ok: true, output: `第 ${round + 1} 版` };
    },
    review: async () => {
      round += 1;
      if (round === 1) {
        return {
          ...parseReview(
            JSON.stringify({
              status: 'REQUEST_CHANGES',
              criteria: [
                { name: '功能完整', status: 'PASS', reason: '有登录接口' },
                { name: '边界条件', status: 'FAIL', reason: '未处理空输入' },
              ],
              issues: [
                {
                  id: 'issue-001',
                  severity: 'high',
                  description: '空输入会抛异常',
                  evidence: ['src/login.js:20'],
                  suggestion: '增加空值校验',
                },
              ],
              summary: '需要补边界处理',
              unverified: ['锁定策略'],
            }),
          ),
          independenceOk: true,
        };
      }
      return {
        ...parseReview(
          JSON.stringify({
            status: 'PASS',
            criteria: [
              { name: '功能完整', status: 'PASS', reason: '有登录接口' },
              { name: '边界条件', status: 'PASS', reason: '已处理空输入' },
            ],
            issues: [],
            summary: '问题已解决',
            unverified: [],
          }),
        ),
        independenceOk: true,
      };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /边界条件/, '上一轮 FAIL 的检查项不能丢');
  assert.match(prompts[1], /空输入会抛异常/);
  assert.match(prompts[1], /issue-001/);
  assert.match(prompts[1], /src\/login\.js:20/);
  assert.match(prompts[1], /锁定策略/, '未验证事项也要带上');

  const task = result.graph.get('a');
  assert.equal(task.status, 'COMPLETED');
  assert.equal(task.reviews.length, 2, '修改前后各留一条复核记录');
  assert.equal(task.reviews[0].revision, 0);
  assert.equal(task.reviews[0].status, 'REQUEST_CHANGES');
  assert.equal(task.reviews[0].criteria[1].status, 'FAIL');
  assert.equal(task.reviews[0].issues[0].id, 'issue-001');
  assert.equal(task.reviews[0].summary, '需要补边界处理');
  assert.deepEqual(task.reviews[0].unverified, ['锁定策略']);
  assert.equal(task.reviews[1].revision, 1);
  assert.equal(task.reviews[1].status, 'PASS');
  assert.equal(task.reviews[1].issues.length, 0, '第二轮已无 issue-001，可比较问题是否解决');
  assert.equal(task.reviews[1].criteria[1].status, 'PASS');

  // 落盘后再读，历史复核记录仍可追溯。
  const saved = sanitizeTaskGraph(result.graph.snapshot());
  assert.equal(saved.tasks[0].reviews.length, 2);
  assert.equal(saved.tasks[0].reviews[0].criteria[1].status, 'FAIL');
  assert.equal(saved.tasks[0].reviews[1].criteria[1].status, 'PASS');
});

test('A-02 修订循环：上一轮 REQUEST_CHANGES 不能被下一轮 UNREVIEWED 当成通过', async () => {
  const graph = normalizeGraph({
    tasks: [{ id: 'a', description: '实现登录', reviewer: 'r', reviewPolicy: { maxRevisions: 2 } }],
  });
  let round = 0;
  const result = await runGraph(graph, {
    execute: async () => ({ ok: true, output: `第 ${round + 1} 版` }),
    review: async () => {
      round += 1;
      return round === 1
        ? parseReview(
            JSON.stringify({
              status: 'REQUEST_CHANGES',
              criteria: [{ name: '边界条件', status: 'FAIL', reason: '未处理空输入' }],
            }),
          )
        : parseReview('不是 JSON');
    },
  });
  const task = result.graph.get('a');
  assert.equal(task.status, 'FAILED');
  assert.equal(task.needsHuman, true);
  assert.equal(task.reviews.length, 2);
  assert.equal(task.reviews[1].status, 'UNREVIEWED');
  assert.equal(result.ok, false);
});

test('M-1 修订反馈使用 parse 级 verdict：9+ 条 issues、9+ criteria、超 300/200 字仍进入下一轮', async () => {
  const prompts = [];
  const graph = normalizeGraph({
    tasks: [{ id: 'a', description: '实现登录', reviewer: 'r', reviewPolicy: { maxRevisions: 1 } }],
  });
  let round = 0;
  const longDescription = `长描述-${'甲'.repeat(450)}-DESC-END`;
  const issues = Array.from({ length: 12 }, (_, index) => ({
    id: `issue-${String(index + 1).padStart(3, '0')}`,
    severity: 'medium',
    description: index === 0 ? longDescription : `问题 ${index + 1}`,
    evidence: [`证据一-${index + 1}`, `证据二-${index + 1}`, `证据三-${index + 1}`],
    suggestion: `建议-${'乙'.repeat(350)}-SUGGEST-END`,
  }));
  const criteria = Array.from({ length: 10 }, (_, index) => ({
    name: index === 9 ? '第十项检查' : `检查项 ${index + 1}`,
    status: index === 9 ? 'FAIL' : 'PASS',
    reason: index === 9 ? `原因-${'丙'.repeat(350)}-CRITERIA-END` : '通过',
  }));
  const result = await runGraph(graph, {
    execute: async (task, ctx) => {
      prompts.push(ctx.previousReview || '(首次)');
      return { ok: true, output: `第 ${round + 1} 版` };
    },
    review: async () => {
      round += 1;
      if (round === 1) {
        return {
          ...parseReview(JSON.stringify({ status: 'REQUEST_CHANGES', criteria, issues })),
          independenceOk: true,
        };
      }
      return {
        ...parseReview(
          JSON.stringify({
            status: 'PASS',
            criteria: [{ name: '全部要求', status: 'PASS', reason: 'ok' }],
            issues: [],
            unverified: [],
          }),
        ),
        independenceOk: true,
      };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /长描述-甲/, '长描述保留开头');
  assert.match(prompts[1], /原 \d+ 字/, '超长字段带截断计数提示');
  assert.match(prompts[1], /issue-012/, '第 12 条 issue 不能丢');
  assert.match(prompts[1], /第十项检查/, '第 10 条 criteria 不能丢');
  assert.match(prompts[1], /证据一-1/);
  assert.match(prompts[1], /证据二-1/, '每条问题保留前两条证据');
  assert.match(prompts[1], /另 1 条证据/, '第 3 条证据以计数提示出现');
  assert.match(prompts[1], /建议-乙/, '超长建议按条截断后仍出现');
  assert.match(prompts[1], /原因-丙/, '超长 criteria 原因按条截断后仍出现');

  const record = result.graph.get('a').reviews[0];
  assert.equal(record.issues.length, 8, '落盘记录仍按 REVIEW_LIMITS 截断');
  assert.ok(record.issues[0].description.length <= 300);
  assert.ok(record.issues[0].evidence.length <= 2);
  assert.equal(record.criteria.length, 8);

  // 超过 parse 上限的条目不是单次总砍：前 20 条都出现，剩余给计数提示，总量有界。
  const many = formatReviewFeedback({
    issues: Array.from({ length: 25 }, (_, index) => ({
      id: `issue-${String(index + 1).padStart(3, '0')}`,
      severity: 'medium',
      description: `描述 ${index + 1} ${'长'.repeat(400)}`,
      evidence: [`e1-${index + 1}`, `e2-${index + 1}`, `e3-${index + 1}`],
      suggestion: `建议 ${index + 1}`,
    })),
    criteria: Array.from({ length: 25 }, (_, index) => ({
      name: `检查 ${index + 1}`,
      status: 'FAIL',
      reason: `原因 ${index + 1}`,
    })),
  });
  assert.match(many, /issue-009/);
  assert.match(many, /issue-020/);
  assert.match(many, /检查 20/);
  assert.match(many, /另有 5 条问题未列出/);
  assert.match(many, /另有 5 条未通过检查项未列出/);
  assert.ok(many.length <= 20000, '反馈总量有界，避免 DoS');
});

test('L-1 独立性一致性：PASS 缺 independenceOk / 显式 false / 回调抛错分别明确失败', async () => {
  const run = async (review) => {
    const graph = normalizeGraph({
      tasks: [{ id: 'a', description: '做 A', reviewer: 'r', reviewPolicy: { maxRevisions: 0 } }],
    });
    return runGraph(graph, {
      execute: async () => ({ ok: true, output: '成果' }),
      review,
    });
  };

  const missing = await run(() => ({ status: 'PASS', issues: [] }));
  assert.equal(missing.ok, false);
  assert.equal(missing.graph.get('a').status, 'FAILED');
  assert.equal(missing.graph.get('a').reviews[0].status, 'UNREVIEWED');
  assert.equal(missing.graph.get('a').reviews[0].independenceOk, false);
  assert.equal(missing.graph.get('a').reviews[0].reasonCode, 'independence_missing');
  assert.match(missing.graph.get('a').reviews[0].reason, /independenceOk/);

  const refused = await run(() => ({ status: 'PASS', issues: [], independenceOk: false }));
  assert.equal(refused.graph.get('a').reviews[0].status, 'UNREVIEWED');
  assert.equal(refused.graph.get('a').reviews[0].reasonCode, 'independence_failed');

  const thrown = await run(() => {
    throw new Error('复核进程炸了');
  });
  assert.equal(thrown.graph.get('a').reviews[0].status, 'UNREVIEWED');
  assert.equal(thrown.graph.get('a').reviews[0].reasonCode, 'review_error');
  assert.match(thrown.graph.get('a').reviews[0].reason, /复核进程炸了/);
  assert.notEqual(
    thrown.graph.get('a').reviews[0].reasonCode,
    missing.graph.get('a').reviews[0].reasonCode,
    '回调错误与独立性失败必须可区分',
  );
});

test('F3 最坏输入反馈：20 issues + 20 criteria + summary 全部出现且总长不超限', () => {
  const worst = {
    issues: Array.from({ length: 20 }, (_, index) => ({
      id: `ISSUE-${String(index + 1).padStart(3, '0')}-${'I'.repeat(80)}`,
      severity: `high-${'S'.repeat(30)}`,
      description: `描述-${index + 1}-${'甲'.repeat(600)}`,
      evidence: [`证据一-${'乙'.repeat(400)}`, `证据二-${'丙'.repeat(400)}`, `证据三-${'丁'.repeat(400)}`],
      suggestion: `建议-${index + 1}-${'戊'.repeat(400)}`,
    })),
    criteria: Array.from({ length: 20 }, (_, index) => ({
      name: `检查-${index + 1}-${'己'.repeat(200)}`,
      status: 'FAIL',
      reason: `原因-${'庚'.repeat(600)}`,
    })),
    unverified: Array.from({ length: 10 }, () => `未验证-${'辛'.repeat(400)}`),
    summary: `SUMMARY-MARK-${'壬'.repeat(600)}`,
  };
  const started = Date.now();
  const feedback = formatReviewFeedback(worst);
  assert.ok(Date.now() - started < 500, '最坏输入也不能退化成长时间 DoS');
  assert.match(feedback, /ISSUE-020/, '第 20 条 issue 不能被总预算砍掉');
  assert.match(feedback, /检查-20/, '第 20 条 criteria 不能被总预算砍掉');
  assert.match(feedback, /复核摘要：SUMMARY-MARK-/);
  assert.match(feedback, /原 \d+ 字/, '长文本带截断计数提示');
  assert.match(feedback, /另 1 条证据/);
  assert.ok(feedback.length <= 18000, `反馈总长 ${feedback.length} 必须 ≤ 18000`);
  assert.equal(feedback.includes('复核反馈过长，已截断'), false, '预算应按条分配而不是最后总砍');
});

test('A-02 持久化：结构化 fields 限长后仍保留可比较的核心信息', () => {
  const record = sanitizeReviewRecord({
    revision: 0,
    status: 'REQUEST_CHANGES',
    issues: [
      {
        id: 'issue-001',
        severity: 'high',
        description: '描述'.repeat(300),
        evidence: ['证据'.repeat(300)],
        suggestion: '建议'.repeat(300),
      },
    ],
    criteria: [{ name: '检查项', status: 'FAIL', reason: '原因'.repeat(300) }],
    summary: '总结'.repeat(400),
    unverified: Array.from({ length: 20 }, () => '未验证'.repeat(100)),
  });
  assert.equal(record.issues.length, 1);
  assert.ok(record.issues[0].description.length <= 300);
  assert.ok(record.issues[0].evidence[0].length <= 160);
  assert.ok(record.criteria[0].reason.length <= 200);
  assert.ok(record.summary.length <= 400);
  assert.ok(record.unverified.length <= 6);
  assert.equal(record.issues[0].id, 'issue-001');
});
