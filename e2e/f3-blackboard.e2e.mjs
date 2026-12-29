/**
 * Phase F3 E2E：typed 黑板条目/过滤/搜索/冲突/容量/脱敏/长文折叠/finding 线程摘要折叠/定位检查器。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { boot, openPage, seedRun } from './f3-helpers.mjs';

function blackboardKnowledge() {
  return {
    entries: [
      {
        id: 'knowledge-0001',
        kind: 'claim',
        content: '采用方案 B 作为主架构，唯一串 CLAIM_UNIQUE_TEXT',
        status: 'open',
        conflictState: 'open',
        conflictsWith: ['knowledge-0002'],
        sourceHarness: 'workbuddy',
        sourceTask: 'discuss_r1_p1',
        authorRole: 'proposer',
        round: 1,
        stepId: 's1',
        createdAt: '2026-12-29T10:00:00.000Z',
        evidence: [
          {
            kind: 'file',
            ref: 'C:\\Users\\me\\secret\\design.md',
            note: '设计文档',
          },
        ],
      },
      {
        id: 'knowledge-0002',
        kind: 'review_finding',
        content: '方案 B 的成本证据不足 <img src=x onerror=alert(1)>',
        status: 'pending',
        conflictState: 'resolved',
        conflictsWith: ['knowledge-0001'],
        sourceHarness: 'dsh',
        sourceTask: 'discuss_r1_p2',
        authorRole: 'red-team',
        round: 1,
        createdAt: '2026-12-29T10:01:00.000Z',
        evidence: [{ kind: 'artifact', ref: 'artifacts/cost-report.md', note: '成本报告' }],
      },
      {
        id: 'knowledge-0003',
        kind: 'decision',
        content: '决定先做方案 B 的最小可用版本',
        status: 'resolved',
        conflictsWith: [],
        sourceHarness: 'workbuddy',
        sourceTask: 'discuss_r1_h',
        round: 1,
        createdAt: '2026-12-29T10:02:00.000Z',
      },
      {
        id: 'knowledge-0004',
        kind: 'evidence',
        content: '基准测试显示吞吐提升 30%',
        status: 'supported',
        conflictsWith: [],
        sourceHarness: 'dsh',
        sourceTask: 'discuss_r1_h',
        round: 1,
        evidence: [{ kind: 'citation', ref: 'https://example.invalid/bench', note: '基准' }],
      },
      {
        id: 'knowledge-0005',
        kind: 'todo',
        content: '补充回滚演练脚本',
        status: 'open',
        conflictsWith: [],
        sourceTask: 'discuss_r1_h',
        round: 1,
      },
      {
        id: 'knowledge-0006',
        kind: 'open_question',
        content: '是否兼容旧数据格式？',
        status: 'open',
        conflictsWith: [],
        sourceTask: 'discuss_r1_p1',
        round: 1,
      },
      {
        id: 'knowledge-0007',
        kind: 'evidence',
        content: '长文条目：LONG_MARKER ' + '很长内容'.repeat(150),
        status: 'open',
        conflictsWith: [],
        sourceHarness: 'dsh',
        sourceTask: 'discuss_r1_p2',
        round: 2,
      },
    ],
    problems: ['无法解析的条目：{bad', '第二条问题', '第三条问题', '第四条问题'],
  };
}

test('F3 黑板/finding：线程摘要折叠、定位检查器、过滤/搜索/冲突/容量/脱敏/长文折叠/安全渲染', async (t) => {
  const ready = await boot(t);
  const run = seedRun(ready.store, ready.dir, {
    title: '圆桌黑板运行',
    prompt: '圆桌黑板运行',
    graph: {
      tasks: [
        { id: 'discuss_r1_p1', title: '第1轮 proposer', status: 'COMPLETED', assignedHarness: 'workbuddy' },
        { id: 'discuss_r1_p2', title: '第1轮 red-team', status: 'COMPLETED', assignedHarness: 'dsh' },
        { id: 'discuss_r1_h', title: '第1轮 主持人', status: 'COMPLETED', assignedHarness: 'workbuddy' },
        { id: 'discuss_r2_h', title: '第2轮 主持人', status: 'SKIPPED', assignedHarness: 'workbuddy' },
        { id: 'discuss_r3_h', title: '第3轮 主持人', status: 'SKIPPED', assignedHarness: 'workbuddy' },
      ],
      ok: true,
    },
  });
  const step = ready.store.addStep(run.id, {
    harnessId: 'workbuddy',
    name: 'WorkBuddy',
    label: '第1轮 主持人',
    taskId: 'discuss_r1_h',
  });
  ready.store.appendOutput(
    run.id,
    step.id,
    '本轮汇总。\n{"consensus":["先做最小可用版本"],"disagreements":["成本估算"],"unresolved":["回滚方案"],"continue":false}\nCONTINUE: false',
  );
  ready.store.updateStep(run.id, step.id, { state: 'COMPLETED' });
  ready.store.finishRun(run.id, 'COMPLETED', '', 'ok');
  ready.knowledgeByRun.set(run.id, blackboardKnowledge());

  const legacy = seedRun(ready.store, ready.dir, { title: '无黑板旧运行', prompt: '无黑板旧运行' });
  ready.store.finishRun(legacy.id, 'COMPLETED', '', 'ok');

  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await page.locator('#history-list .history', { hasText: '圆桌黑板运行' }).first().click();
  await page.waitForSelector('#finding-summary:not([hidden])', { timeout: 10_000 });
  await page.waitForSelector('#finding-summary .finding-summary-line', { timeout: 10_000 });

  // 线程结果层：默认折叠、克制摘要；不把全部黑板铺进时间线
  const timeline = await page.evaluate(() => {
    const box = document.getElementById('finding-summary');
    const details = box.querySelector('details.finding-box');
    return {
      open: details?.open === true,
      line: box.querySelector('.finding-summary-line')?.innerText || '',
      stageText: document.getElementById('stage')?.innerText || '',
      hasClaim: (document.getElementById('stage')?.innerText || '').includes('CLAIM_UNIQUE_TEXT'),
      hasAllEvidence: (document.getElementById('stage')?.innerText || '').includes('基准测试显示吞吐提升'),
    };
  });
  assert.equal(timeline.open, false, 'finding 摘要默认折叠');
  assert.match(timeline.line, /发现与讨论/);
  assert.match(timeline.line, /黑板 7 条/);
  assert.match(timeline.line, /复核发现 1/);
  assert.match(timeline.line, /未决冲突 1/);
  assert.match(timeline.line, /讨论 1\/3 轮/);
  assert.match(timeline.line, /提前结束/);
  assert.equal(timeline.hasClaim, false, '时间线不铺全部黑板条目');
  assert.equal(timeline.hasAllEvidence, false, '时间线不铺全部黑板条目');

  // 展开摘要：共识/分歧/未验证结论/复核发现/早停原因
  await page.click('#finding-summary .finding-summary-line');
  await page.waitForFunction(
    () => document.querySelector('#finding-summary details.finding-box')?.open === true,
  );
  const expanded = await page.locator('#finding-summary .finding-body').innerText();
  assert.match(expanded, /先做最小可用版本/);
  assert.match(expanded, /成本估算/);
  assert.match(expanded, /回滚方案/);
  assert.match(expanded, /方案 B 的成本证据不足/);
  assert.match(expanded, /CONTINUE: false|早停/);
  assert.match(expanded, /黑板已达 200 条上限|600 字|无法解析/);

  // 点击「查看黑板」定位右栏节点检查器黑板页签
  await page.click('#finding-summary .finding-open');
  await page.waitForSelector('#inspector-blackboard', { timeout: 10_000 });
  const bb = await page.evaluate(() => {
    const root = document.getElementById('inspector-blackboard');
    const entries = [...root.querySelectorAll('.bb-entry')];
    return {
      count: entries.length,
      kinds: entries.map((el) => el.dataset.kind),
      text: root.innerText,
      conflicts: [...root.querySelectorAll('.bb-conflict')].map((el) => ({
        state: el.dataset.state,
        text: el.innerText,
      })),
      problems: [...root.querySelectorAll('.bb-problems p')].map((el) => el.textContent),
      longCount: root.querySelectorAll('.bb-long').length,
      longOpen: [...root.querySelectorAll('.bb-long')].some((el) => el.open),
      imgs: root.querySelectorAll('img').length,
      htmlInjection: (root.textContent || '').includes('<img src=x'),
      evidence: [...root.querySelectorAll('.bb-evidence li')].map((el) => el.textContent),
      meta: root.querySelector('.bb-entry-meta')?.textContent || '',
      toolbar: {
        kind: Boolean(root.querySelector('.bb-filter-kind')),
        status: Boolean(root.querySelector('.bb-filter-status')),
        search: Boolean(root.querySelector('.bb-search')),
      },
    };
  });
  assert.equal(bb.count, 7, '全部 typed 条目可见');
  for (const kind of ['claim', 'decision', 'evidence', 'todo', 'open_question', 'review_finding']) {
    assert.ok(bb.kinds.includes(kind), `缺少类型 ${kind}`);
  }
  assert.equal(bb.conflicts.length, 1, '双向冲突只显示一对');
  assert.equal(bb.conflicts[0].state, 'open');
  assert.match(bb.conflicts[0].text, /冲突未决/);
  assert.match(bb.conflicts[0].text, /knowledge-0001/);
  assert.match(bb.conflicts[0].text, /knowledge-0002/);
  assert.ok(
    bb.problems.some((line) => line.includes('600 字')),
    '容量/截断提示可见',
  );
  assert.ok(
    bb.problems.some((line) => line.includes('无法解析')),
    'problems 可见',
  );
  assert.equal(bb.longCount, 1, '长文默认折叠为 details');
  assert.equal(bb.longOpen, false, '长文默认不展开');
  assert.equal(bb.imgs, 0, '纯文本渲染，不注入 HTML');
  assert.equal(bb.htmlInjection, true, '注入内容按文本显示');
  assert.equal(bb.text.includes('C:\\Users'), false, '不暴露绝对路径');
  assert.ok(
    bb.evidence.some((line) => line.includes('…/design.md')),
    '绝对路径只保留末段',
  );
  assert.match(bb.meta, /workbuddy/);
  assert.match(bb.meta, /第 1 轮/);
  assert.match(bb.meta, /proposer/);
  assert.deepEqual(bb.toolbar, { kind: true, status: true, search: true });

  // 类型过滤
  await page.selectOption('#inspector-blackboard .bb-filter-kind', 'evidence');
  assert.equal(await page.locator('#inspector-blackboard .bb-entry').count(), 2);
  // 状态过滤
  await page.selectOption('#inspector-blackboard .bb-filter-status', 'open');
  assert.equal(await page.locator('#inspector-blackboard .bb-entry').count(), 1);
  // 搜索（含来源/内容）
  await page.selectOption('#inspector-blackboard .bb-filter-kind', '');
  await page.selectOption('#inspector-blackboard .bb-filter-status', '');
  await page.fill('#inspector-blackboard .bb-search', '回滚演练');
  await page.waitForFunction(() => document.querySelectorAll('#inspector-blackboard .bb-entry').length === 1);
  assert.match(await page.locator('#inspector-blackboard .bb-entry').innerText(), /补充回滚演练脚本/);
  await page.fill('#inspector-blackboard .bb-search', 'proposer');
  await page.waitForFunction(() => document.querySelectorAll('#inspector-blackboard .bb-entry').length === 1);
  await page.fill('#inspector-blackboard .bb-search', '没有这个条目');
  await page.waitForFunction(() =>
    (document.querySelector('#inspector-blackboard .bb-list')?.innerText || '').includes('没有符合筛选'),
  );

  // 旧运行/无黑板：不显示空 finding 面板
  await page.locator('#history-list .history', { hasText: '无黑板旧运行' }).first().click();
  await page.waitForFunction(
    () => (document.getElementById('run-title')?.textContent || '').includes('无黑板旧运行'),
    null,
    {
      timeout: 8_000,
    },
  );
  await page.waitForFunction(() => document.getElementById('finding-summary')?.hidden === true, null, {
    timeout: 5_000,
  });
  assert.equal((await page.locator('#finding-summary').innerText()).trim(), '', '旧运行不显示空面板');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('F3 黑板：空态筛选与多轮 panel 无结构化输出时不崩', async (t) => {
  const ready = await boot(t);
  const run = seedRun(ready.store, ready.dir, {
    title: '简单圆桌',
    prompt: '简单圆桌',
    graph: {
      tasks: [
        { id: 'p_r1_p1', title: '参与者', status: 'COMPLETED', assignedHarness: 'workbuddy' },
        { id: 'p_r1_h', title: '主持人', status: 'COMPLETED', assignedHarness: 'dsh' },
      ],
      ok: true,
    },
  });
  ready.store.finishRun(run.id, 'COMPLETED', '', 'ok');
  ready.knowledgeByRun.set(run.id, {
    entries: [
      {
        id: 'knowledge-0001',
        kind: 'claim',
        content: '只有一条主张',
        status: 'open',
        sourceHarness: 'workbuddy',
      },
    ],
  });
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await page.locator('#history-list .history', { hasText: '简单圆桌' }).first().click();
  await page.waitForSelector('#finding-summary:not([hidden])', { timeout: 10_000 });
  const line = await page.locator('#finding-summary .finding-summary-line').innerText();
  assert.match(line, /讨论 1\/1 轮/);
  await page.click('#finding-summary .finding-summary-line');
  await page.waitForFunction(
    () => document.querySelector('#finding-summary details.finding-box')?.open === true,
  );
  await page.click('#finding-summary .finding-open');
  await page.waitForSelector('#inspector-blackboard', { timeout: 10_000 });
  // 冲突不存在时不显示冲突区块
  assert.equal(await page.locator('#inspector-blackboard .bb-conflicts').count(), 0);
  // 单条目且无长文/证据：不渲染空折叠
  assert.equal(await page.locator('#inspector-blackboard .bb-long').count(), 0);
  assert.equal(await page.locator('#inspector-blackboard .bb-evidence').count(), 0);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});
