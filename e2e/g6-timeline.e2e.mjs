/**
 * 批次 6A E2E：上下文切片摘要（节点检查器「这一步实际看到了什么」）+
 * 只读协作时间线（默认折叠、展开后按需读取、人话展示、无内部 ID/JSON）+ 390 不溢出。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { boot, openPage, seedRun } from './f3-helpers.mjs';

test('6A 上下文切片 + 协作时间线 UI：默认折叠、人话展示、390 不溢出', async (t) => {
  const ready = await boot(t);
  const run = seedRun(ready.store, ready.dir, {
    title: '上下文切片与时间线运行',
    prompt: '上下文切片与时间线运行',
    graph: {
      tasks: [
        {
          id: 't1',
          title: '写报告',
          status: 'COMPLETED',
          assignedHarness: 'workbuddy',
          reviews: [
            {
              revision: 0,
              status: 'PASS',
              checkerRole: 'checker',
              reviewerHarnessId: 'dsh',
              independenceOk: true,
              at: new Date().toISOString(),
              issues: [],
              findings: [
                {
                  id: 'issue-001',
                  severity: 'high',
                  category: 'review',
                  status: 'verified',
                  description: '问题正文不应显示在时间线',
                },
              ],
            },
          ],
        },
      ],
      nodeMap: {},
      ok: true,
    },
  });
  const started = new Date(Date.now() - 60_000).toISOString();
  const ended = new Date(Date.now() - 30_000).toISOString();
  const maker = ready.store.addStep(run.id, {
    harnessId: 'workbuddy',
    name: 'WorkBuddy',
    monogram: 'WB',
    role: 'maker',
    taskId: 't1',
    label: '写报告',
  });
  ready.store.updateStep(run.id, maker.id, {
    state: 'RUNNING',
    startedAt: started,
  });
  ready.store.updateStep(run.id, maker.id, {
    state: 'COMPLETED',
    endedAt: ended,
    durationMs: 30_000,
    context: {
      budgetChars: 3000,
      usedChars: 120,
      blocks: 2,
      budgetSource: 'task',
      actions: [{ action: 'summary', source: 't1', from: 500, to: 120, note: '长文本改为摘要' }],
      slice: {
        role: 'maker',
        budgetChars: 3000,
        usedChars: 120,
        hash: 'abcdef0123456789',
        included: [
          { source: 'task', kind: 'task', refs: [], chars: 40, reason: 'required' },
          {
            source: 'dep:t0',
            kind: 'dependency',
            refs: ['docs/research.md'],
            chars: 80,
            reason: 'budget_limited',
            action: 'summary',
          },
        ],
        omitted: [
          { source: 'handoffBrief', reason: 'missing' },
          { source: 'artifacts', reason: 'budget_exhausted' },
        ],
      },
    },
  });
  const checker = ready.store.addStep(run.id, {
    harnessId: 'dsh',
    name: 'DeepSeek Harness',
    monogram: 'DS',
    role: 'checker',
    label: '复核 写报告',
    deliverable: false,
  });
  ready.store.updateStep(run.id, checker.id, {
    state: 'RUNNING',
    startedAt: started,
  });
  ready.store.updateStep(run.id, checker.id, { state: 'COMPLETED', endedAt: ended, durationMs: 5 });
  ready.store.recordRunEvent(run.id, {
    kind: 'task',
    code: 'assignment.decided',
    taskId: 't1',
    harnessId: 'workbuddy',
    role: 'lead',
    action: 'auto',
    reason: 'prefer',
    count: 2,
  });
  ready.store.finishRun(run.id, 'COMPLETED', '', 'ok');

  // 旧记录：没有 context.slice；页面应优雅退化
  const legacy = seedRun(ready.store, ready.dir, {
    title: '旧记录无切片',
    prompt: '旧记录无切片',
    graph: {
      tasks: [{ id: 'old', title: '旧任务', status: 'COMPLETED', assignedHarness: 'workbuddy' }],
      nodeMap: {},
      ok: true,
    },
  });
  const oldStep = ready.store.addStep(legacy.id, {
    harnessId: 'workbuddy',
    name: 'WorkBuddy',
    label: '旧任务',
    taskId: 'old',
  });
  ready.store.updateStep(legacy.id, oldStep.id, { state: 'RUNNING', startedAt: started });
  ready.store.updateStep(legacy.id, oldStep.id, {
    state: 'COMPLETED',
    endedAt: ended,
    durationMs: 123,
    context: { budgetChars: 1000, usedChars: 0, blocks: 0, budgetSource: 'default', actions: [] },
  });
  ready.store.finishRun(legacy.id, 'COMPLETED', '', 'ok');

  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await page.locator('#history-list .history', { hasText: '上下文切片与时间线运行' }).first().click();
  await page.waitForSelector('.graph-node[data-node-id="t1"]', { timeout: 10_000 });

  // 协作时间线：默认折叠，展开前不发请求也能看到摘要；展开后列出人话行
  await page.waitForSelector('#collab-timeline:not([hidden])', { timeout: 10_000 });
  const collapsed = await page.evaluate(() => {
    const box = document.getElementById('collab-timeline');
    return {
      open: box.querySelector('details.collab-timeline-box')?.open === true,
      line: box.querySelector('.collab-timeline-line')?.innerText || '',
    };
  });
  assert.equal(collapsed.open, false, '协作时间线默认折叠');
  assert.match(collapsed.line, /协作时间线/);

  await page.click('#collab-timeline .collab-timeline-line');
  await page.waitForSelector('#collab-timeline .collab-timeline-row', { timeout: 10_000 });
  const timeline = await page.evaluate(() => {
    const box = document.getElementById('collab-timeline');
    const rows = [...box.querySelectorAll('.collab-timeline-row')].map((el) => el.innerText || '');
    return {
      rows,
      text: box.innerText || '',
      open: box.querySelector('details.collab-timeline-box')?.open === true,
    };
  });
  assert.equal(timeline.open, true);
  assert.ok(timeline.rows.length >= 3, `应有步骤/复核/分配等时间线行 ${JSON.stringify(timeline.rows)}`);
  assert.ok(timeline.rows.some((line) => /执行/.test(line) && /已完成/.test(line)));
  assert.ok(timeline.rows.some((line) => /复核/.test(line) && /复核通过/.test(line)));
  assert.ok(timeline.rows.some((line) => /自动分配执行者/.test(line)));
  assert.match(timeline.text, /共 \d+ 条/);
  assert.equal(/stp_|run_|workbuddy|dsh|issue-001|\{.*\}/.test(timeline.text), false, '不显示内部 ID/JSON');
  assert.equal(timeline.text.includes('问题正文不应显示在时间线'), false, '时间线不显示 finding 正文');

  // 节点检查器上下文页签：这一步实际看到了什么（包含/省略摘要）
  await page.click('.graph-node[data-node-id="t1"]');
  await page.waitForSelector('#node-inspector:not([hidden])', { timeout: 10_000 });
  await page.click('#inspector-tab-context');
  await page.waitForSelector('#inspector-context-slice', { timeout: 10_000 });
  const sliceCollapsed = await page.evaluate(
    () => document.getElementById('inspector-context-slice')?.open === true,
  );
  assert.equal(sliceCollapsed, false, '上下文切片摘要默认折叠');
  await page.click('#inspector-context-slice-summary');
  await page.waitForFunction(() => document.getElementById('inspector-context-slice')?.open === true, null, {
    timeout: 5_000,
  });
  const sliceText = await page.locator('#inspector-context-slice').innerText();
  assert.match(sliceText, /这一步实际看到了什么/);
  assert.match(sliceText, /包含 2 项来源/);
  assert.match(sliceText, /任务要求/);
  assert.match(sliceText, /直接依赖/);
  assert.match(sliceText, /已压缩为摘要/);
  assert.match(sliceText, /预算不足/);
  assert.match(sliceText, /未提供/);
  assert.equal(sliceText.includes('"source"'), false, '上下文摘要不显示 JSON');

  // 390 窄屏：时间线、检查器与切片摘要不横向溢出
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  const narrow = await page.evaluate(() => {
    const timelineBox = document.getElementById('collab-timeline');
    const sliceBox = document.getElementById('inspector-context-slice');
    const row = timelineBox?.querySelector('.collab-timeline-row');
    return {
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      rowRight: row?.getBoundingClientRect().right || 0,
      sliceRight:
        sliceBox?.querySelector('.context-slice-list li')?.getBoundingClientRect().right ||
        sliceBox?.getBoundingClientRect().right ||
        0,
      viewport: window.innerWidth,
    };
  });
  assert.ok(narrow.overflow <= 1, `390 不应横向溢出（${narrow.overflow}px）`);
  assert.ok(narrow.rowRight <= narrow.viewport + 1, '时间线行在 390 视口内');
  assert.ok(narrow.sliceRight <= narrow.viewport + 1, '切片摘要行在 390 视口内');

  // 旧记录：无 slice 时优雅退化，不出现脚本错误
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('#history-list .history')].find(
      (item) =>
        (item.textContent || '').includes('旧记录无切片') || (item.title || '').includes('旧记录无切片'),
    );
    button?.click();
  });
  await page.waitForFunction(
    () => (document.getElementById('run-title')?.textContent || '').includes('旧记录无切片'),
    null,
    { timeout: 8_000 },
  );
  await page.waitForSelector('.graph-node[data-node-id="old"]', { timeout: 10_000 });
  await page.click('.graph-node[data-node-id="old"]');
  await page.waitForSelector('#node-inspector:not([hidden])', { timeout: 10_000 });
  await page.click('#inspector-tab-context');
  await page.waitForSelector('#inspector-context-text', { timeout: 10_000 });
  assert.equal(await page.locator('#inspector-context-slice').count(), 0, '旧记录不伪造切片摘要');
  const oldContextText = await page.locator('#inspector-tab-context').innerText();
  assert.match(oldContextText, /上下文/);
  assert.equal(await page.locator('#collab-timeline').isVisible(), true, '旧记录仍可显示步骤时间线');

  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});
