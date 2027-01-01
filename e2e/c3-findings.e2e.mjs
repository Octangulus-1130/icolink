/**
 * C3 E2E：finding 列表/状态展示 + 人工「标记已处理/接受风险」+ 390 不溢出。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { boot, openPage, seedRun, apiJson } from './f3-helpers.mjs';

test('C3 finding 生命周期 UI/API：节点检查器展示状态并可人工接受风险，原 review 不改写', async (t) => {
  const ready = await boot(t);
  const run = seedRun(ready.store, ready.dir, {
    title: '复核问题闭环运行',
    prompt: '复核问题闭环运行',
    graph: {
      tasks: [
        {
          id: 't1',
          title: '写报告',
          status: 'FAILED',
          needsHuman: true,
          assignedHarness: 'workbuddy',
          reviews: [
            {
              revision: 0,
              status: 'REQUEST_CHANGES',
              checkerRole: 'checker',
              reviewerId: 'dsh',
              reviewerHarnessId: 'dsh',
              independenceOk: true,
              issues: [{ id: 'issue-001', severity: 'high', description: '缺少错误处理' }],
              findings: [
                {
                  id: 'issue-001',
                  severity: 'high',
                  category: 'review',
                  status: 'needsHuman',
                  description: '缺少错误处理',
                  evidence: ['src/a.js:10'],
                  suggestion: '补上错误处理',
                  explicitId: true,
                  firstRevision: 0,
                  lastRevision: 0,
                  occurrences: 1,
                  raisedByHarnessId: 'dsh',
                },
              ],
              criteria: [],
            },
          ],
        },
      ],
      nodeMap: {},
      ok: false,
    },
  });
  ready.store.finishRun(run.id, 'FAILED', '需要人工处理');

  const apiBefore = await apiJson(ready, 'GET', `/api/runs/${run.id}/findings`);
  assert.equal(apiBefore.status, 200);
  assert.equal(apiBefore.body.findings.length, 1);
  assert.equal(apiBefore.body.findings[0].status, 'needsHuman');
  assert.equal(apiBefore.body.counts.needsHuman, 1);

  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await page.locator('#history-list .history', { hasText: '复核问题闭环运行' }).first().click();
  await page.waitForSelector('.graph-node[data-node-id="t1"]', { timeout: 10_000 });

  // 结果层 finding 摘要展示状态
  await page.waitForSelector('#finding-summary:not([hidden])', { timeout: 10_000 });
  await page.click('#finding-summary .finding-summary-line');
  await page.waitForFunction(
    () => document.querySelector('#finding-summary details.finding-box')?.open === true,
  );
  const summaryText = await page.locator('#finding-summary .finding-body').innerText();
  assert.match(summaryText, /缺少错误处理/);
  assert.match(summaryText, /需人工处理/);

  // 节点检查器复核页签：展示 finding 状态与操作按钮
  await page.click('.graph-node[data-node-id="t1"]');
  await page.waitForSelector('#node-inspector:not([hidden])', { timeout: 10_000 });
  await page.click('#inspector-tab-reviews');
  await page.waitForSelector('.inspector-findings [data-finding-id="issue-001"]', { timeout: 10_000 });
  const row = await page.evaluate(() => {
    const el = document.querySelector('.inspector-findings [data-finding-id="issue-001"]');
    return {
      status: el?.dataset.findingStatus || '',
      text: el?.innerText || '',
      actions: [...(el?.querySelectorAll('[data-finding-action]') || [])].map((b) => b.dataset.findingAction),
    };
  });
  assert.equal(row.status, 'needsHuman');
  assert.match(row.text, /需人工处理/);
  assert.deepEqual(row.actions.sort(), ['accept-risk', 'waive']);

  await page.click('.inspector-findings [data-finding-id="issue-001"] [data-finding-action="accept-risk"]');
  await page.waitForFunction(
    () =>
      document
        .querySelector('.inspector-findings [data-finding-id="issue-001"]')
        ?.getAttribute('data-finding-status') === 'accepted-risk',
    null,
    { timeout: 10_000 },
  );
  const afterText = await page.locator('.inspector-findings [data-finding-id="issue-001"]').innerText();
  assert.match(afterText, /已接受风险/);

  // 原 review 记录不改写；findingDecisions 单独落盘
  const storedReview = ready.store.get(run.id).graph.tasks[0].reviews[0];
  assert.equal(storedReview.findings[0].status, 'needsHuman');
  assert.equal(ready.store.get(run.id).findingDecisions.length, 1);
  assert.equal(ready.store.get(run.id).findingDecisions[0].action, 'accepted-risk');

  const apiAfter = await apiJson(ready, 'GET', `/api/runs/${run.id}/findings`);
  assert.equal(apiAfter.status, 200);
  assert.equal(apiAfter.body.findings[0].status, 'accepted-risk');
  assert.equal(apiAfter.body.findings[0].baseStatus, 'needsHuman');

  // 窄屏 390：检查器与 finding 操作不横向溢出
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(120);
  const narrow = await page.evaluate(() => {
    const row = document.querySelector('.inspector-findings [data-finding-id="issue-001"]');
    const rect = row?.getBoundingClientRect();
    const items = [...document.querySelectorAll('#finding-summary .finding-item')].map((el) => {
      const r = el.getBoundingClientRect();
      return { width: r.width, right: r.right, text: el.innerText || '' };
    });
    return {
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      rowWidth: rect?.width || 0,
      rowRight: rect?.right || 0,
      viewport: window.innerWidth,
      summaryItems: items,
    };
  });
  assert.ok(narrow.overflow <= 1, `390 不应横向溢出（${narrow.overflow}px）`);
  if (narrow.rowWidth > 0) {
    assert.ok(narrow.rowRight <= narrow.viewport + 1, 'finding 行在 390 视口内');
  } else {
    assert.ok(
      narrow.summaryItems.some((item) => item.width > 0 && item.right <= narrow.viewport + 1),
      `390 摘要 finding 条目可见且不越界 ${JSON.stringify(narrow)}`,
    );
  }

  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});
