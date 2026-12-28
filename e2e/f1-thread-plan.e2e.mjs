/* eslint-disable max-lines-per-function -- F1 E2E 旅程按步骤顺序断言完整链路。 */
/**
 * Phase F1 前端大改 E2E：
 * 1) 简单任务极简计划卡 → 改执行者/撤销/409 → 确认并运行 → 结果简洁视图 → 多轮续写新计划卡；
 * 2) 多节点计划卡：改执行者/轮数/复核/添加常用节点/删节点/预算风险内联确认/错误内联/重新规划/放弃；
 * 3) 旧运行紧凑视图：单列可折叠摘要、更多菜单收纳操作、极简头部与旧模式只读投影。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { HARNESSES, boot, openPage, pickHarnesses, sendPrompt, chooseExecutor } from './f1-helpers.mjs';

test('F1 E2E 简单任务：极简计划卡→改执行者/撤销/409→确认运行→结果简洁→多轮续写新计划卡', async (t) => {
  const ready = await boot(t);
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await pickHarnesses(page, ['workbuddy']);

  // 空会话不显示右栏；发送后只出现计划卡与右侧草稿图，绝不自动运行。
  assert.equal(await page.locator('#graph-pane').isVisible(), false);
  await sendPrompt(page, '帮我写一份简短说明');
  assert.equal(ready.started.length, 0, '未确认前绝不启动运行');
  await page.waitForTimeout(500);
  assert.equal(ready.started.length, 0, '等待后仍未自动运行');
  const simple = await page.evaluate(() => {
    const box = document.getElementById('plan-card');
    const pane = document.getElementById('graph-pane');
    return {
      nodes: box.querySelectorAll('.plan-node').length,
      single: Boolean(box.querySelector('.plan-node.is-single')),
      revision: box.dataset.revision,
      draftId: box.dataset.draftId,
      module: box.querySelector('.plan-module')?.textContent || '',
      paneMode: pane?.dataset.mode,
      paneVisible: pane?.offsetParent !== null,
      badge: document.getElementById('graph-draft-badge')?.textContent || '',
      badgeHidden: document.getElementById('graph-draft-badge')?.hidden,
      graphNodes: document.querySelectorAll('#graph-canvas .graph-node').length,
      graphTitle: document.getElementById('wf-title')?.textContent || '',
      hasLegacyBadge: !document.getElementById('graph-legacy-badge')?.hidden,
    };
  });
  assert.equal(simple.nodes, 1, '简单任务计划卡只有一个节点行');
  assert.equal(simple.single, true, '单节点行极简化');
  assert.equal(simple.revision, '1');
  assert.match(simple.draftId, /^drf_/);
  assert.ok(simple.module.includes('单任务'));
  assert.equal(simple.paneMode, 'draft');
  assert.equal(simple.paneVisible, true, '有活跃草稿时右栏展开');
  assert.equal(simple.badge, '草稿 · 待确认');
  assert.equal(simple.badgeHidden, false);
  assert.equal(simple.graphNodes, 1, '右栏显示草稿图节点');
  assert.ok(simple.graphTitle.includes('帮我写一份简短说明'));
  assert.equal(simple.hasLegacyBadge, false, '草稿态不显示旧模式推导视图');

  // ① 改执行者：模型 picker popover → 计划卡与右图同步更新。
  const nodeId = await page.locator('#plan-card .plan-node').first().getAttribute('data-node-id');
  await page.click(`#plan-card .plan-node[data-node-id="${nodeId}"] .plan-exec-btn`);
  await page.waitForSelector('#plan-card .plan-pop[role="dialog"]');
  const picker = await page.evaluate(() => ({
    label: document.querySelector('#plan-card .plan-pop')?.getAttribute('aria-label') || '',
    items: [...document.querySelectorAll('#plan-card .plan-pop [data-action="choose-executor"]')].map(
      (node) => node.textContent.trim(),
    ),
    current: document
      .querySelector('#plan-card .plan-pop [aria-pressed="true"]')
      ?.getAttribute('data-harness-id'),
    role: document.querySelector('#plan-card .plan-pop')?.getAttribute('role'),
  }));
  assert.equal(picker.role, 'dialog');
  assert.ok(picker.label.includes('选择执行者'));
  assert.deepEqual(picker.items, ['WorkBuddy', 'DeepSeek Harness']);
  assert.equal(picker.current, 'workbuddy');
  await page.click('#plan-card .plan-pop [data-action="choose-executor"][data-harness-id="dsh"]');
  await page.waitForFunction(() => document.getElementById('plan-card')?.dataset.revision === '2', null, {
    timeout: 10_000,
  });
  await page.waitForFunction(
    (id) =>
      document
        .querySelector(`#graph-canvas .graph-node[data-node-id="${id}"] .gn-meta`)
        ?.textContent.includes('dsh'),
    nodeId,
    { timeout: 5_000 },
  );
  const edited = await page.evaluate(
    (id) => ({
      exec:
        document.querySelector(`#plan-card .plan-node[data-node-id="${id}"] .plan-exec-btn`)?.textContent ||
        '',
      notice: document.querySelector('#plan-card .plan-notice')?.textContent || '',
      undoVisible: Boolean(document.querySelector('#plan-card [data-action="undo-draft"]')),
    }),
    nodeId,
  );
  assert.equal(edited.exec, 'DeepSeek Harness');
  assert.ok(edited.notice.includes('已更新到 v2'));
  assert.equal(edited.undoVisible, true);

  // 撤销最近一次改动：走 /undo，计划卡与右图回到 workbuddy。
  await page.click('#plan-card [data-action="undo-draft"]');
  await page.waitForFunction(() => document.getElementById('plan-card')?.dataset.revision === '3', null, {
    timeout: 10_000,
  });
  await page.waitForFunction(
    (id) =>
      document
        .querySelector(`#graph-canvas .graph-node[data-node-id="${id}"] .gn-meta`)
        ?.textContent.includes('workbuddy'),
    nodeId,
    { timeout: 5_000 },
  );
  const undone = await page.evaluate(
    (id) => ({
      exec:
        document.querySelector(`#plan-card .plan-node[data-node-id="${id}"] .plan-exec-btn`)?.textContent ||
        '',
      notice: document.querySelector('#plan-card .plan-notice')?.textContent || '',
      meta:
        document.querySelector(`#graph-canvas .graph-node[data-node-id="${id}"] .gn-meta`)?.textContent || '',
    }),
    nodeId,
  );
  assert.equal(undone.exec, 'WorkBuddy');
  assert.ok(undone.notice.includes('已撤销到 v3'));
  assert.ok(undone.meta.includes('workbuddy'));

  // 409 冲突：另一窗口先改了草稿，本地旧 baseRevision 提交 → 内联提示已刷新到 v4。
  const draftId = simple.draftId;
  const patchRes = await fetch(`${ready.base}/api/drafts/${draftId}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${ready.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ baseRevision: 3, title: '帮我写一份简短说明（已更新）' }),
  });
  assert.equal(patchRes.status, 200);
  await chooseExecutor(page, nodeId, 'dsh');
  await page.waitForFunction(
    () => (document.querySelector('#plan-card .plan-error')?.textContent || '').includes('v4'),
    null,
    { timeout: 10_000 },
  );
  const conflict = await page.evaluate(() => ({
    error: document.querySelector('#plan-card .plan-error')?.textContent || '',
    revision: document.getElementById('plan-card')?.dataset.revision || '',
    title: document.querySelector('#plan-card .plan-title')?.textContent || '',
    graphTitle: document.getElementById('wf-title')?.textContent || '',
  }));
  assert.ok(conflict.error.includes('计划已更新到 v4'));
  assert.equal(conflict.revision, '4');
  assert.ok(conflict.title.includes('已更新'));
  assert.ok(conflict.graphTitle.includes('已更新'));
  assert.equal(ready.started.length, 0, '冲突后未确认仍不运行');

  // 确认并运行：v4 确认 → 运行图出现，计划卡收为只读摘要。
  await page.click('#plan-card [data-action="confirm-run"]');
  await page.waitForFunction(() => document.getElementById('graph-pane')?.dataset.mode === 'run', null, {
    timeout: 10_000,
  });
  await page.waitForSelector('#channels .channel', { timeout: 10_000 });
  await page.waitForFunction(() => document.getElementById('stop-btn')?.hidden === true, null, {
    timeout: 10_000,
  });
  assert.equal(ready.started.length, 1);
  assert.equal(ready.started[0].input.draftRevision, 4);
  await page.waitForFunction(
    () => (document.querySelector('#channels .channel .ch-output')?.innerText || '').includes('结论一'),
    null,
    { timeout: 5_000 },
  );
  const runView = await page.evaluate(() => {
    const card = document.getElementById('plan-card');
    return {
      badge: card?.querySelector('.plan-badge')?.textContent || '',
      cardNodes: card?.querySelectorAll('.plan-node').length || 0,
      cardButtons: card?.querySelectorAll('button').length || 0,
      draftBadgeHidden: document.getElementById('graph-draft-badge')?.hidden,
      graphNodes: document.querySelectorAll('#graph-canvas .graph-node').length,
      channels: document.querySelectorAll('#channels .channel').length,
      expanded: document.querySelectorAll('#channels .channel.is-expanded').length,
      footText: document.querySelector('#channels .channel .ch-foot')?.innerText || '',
      output: document.querySelector('#channels .channel .ch-output')?.innerText || '',
    };
  });
  assert.ok(/运行中|已完成/.test(runView.badge));
  assert.equal(runView.cardNodes, 0, '运行/结束后计划卡不再堆节点与编辑按钮');
  assert.equal(runView.cardButtons, 0);
  assert.equal(runView.draftBadgeHidden, true);
  assert.ok(runView.graphNodes >= 1);
  assert.equal(runView.channels, 1);
  assert.equal(runView.expanded, 1, '单步运行结果默认展开');
  assert.equal(runView.output.includes('结论一'), true);
  assert.equal(/查看全文|查看原始输出|下载全文/.test(runView.footText), false, '卡片底部不再常驻操作排');
  await page.click('#channels .channel .ch-more-btn');
  await page.waitForSelector('#channels .channel .ch-more-menu:not([hidden])');
  const menuItems = await page.locator('#channels .channel .ch-more-menu .ch-menu-item').allInnerTexts();
  assert.deepEqual(menuItems, ['查看全文', '查看原始输出', '下载全文', '复制']);
  await page.click('#channels .channel .ch-more-btn');

  // 运行完成后续写：续写提示收进 placeholder / 屏幕阅读器提示，不再显示胶囊。
  await page.waitForFunction(
    () => (document.getElementById('continue-note')?.textContent || '').includes('继续第 2 轮对话'),
    null,
    { timeout: 5_000 },
  );
  const cont = await page.evaluate(() => {
    const note = document.getElementById('continue-note');
    const rect = note.getBoundingClientRect();
    return {
      placeholder: document.getElementById('prompt')?.getAttribute('placeholder') || '',
      noteW: rect.width,
      noteH: rect.height,
    };
  });
  assert.ok(cont.placeholder.includes('继续第 2 轮对话'));
  assert.ok(cont.noteW <= 2 && cont.noteH <= 2, '续写提示不占可见胶囊');

  // 多轮续写 → 新 Turn/新 Draft 计划卡；未确认前不运行第二轮。
  await page.fill('#prompt', '再补充一点');
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
  await page.click('#send-btn');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 10_000 });
  const second = await page.evaluate(() => ({
    draftId: document.getElementById('plan-card')?.dataset.draftId || '',
    revision: document.getElementById('plan-card')?.dataset.revision || '',
    paneMode: document.getElementById('graph-pane')?.dataset.mode || '',
    badgeHidden: document.getElementById('graph-draft-badge')?.hidden,
  }));
  assert.notEqual(second.draftId, draftId, '续写生成新 Turn 的新草稿');
  assert.equal(second.revision, '1');
  assert.equal(second.paneMode, 'draft');
  assert.equal(second.badgeHidden, false);
  assert.equal(ready.started.length, 1, '第二轮未确认前不运行');
  await page.click('#plan-card [data-action="confirm-run"]');
  await page.waitForFunction(() => document.getElementById('graph-pane')?.dataset.mode === 'run', null, {
    timeout: 10_000,
  });
  await page.waitForFunction(() => document.querySelectorAll('#channels .channel').length >= 1);
  assert.equal(ready.started.length, 2);
  assert.equal(Number(ready.started[1].input.thread?.turn), 2);
  await page.waitForFunction(() => document.getElementById('thread-history')?.hidden === false, null, {
    timeout: 10_000,
  });
  const history = await page.evaluate(() => ({
    pastPrompt: document.querySelector('#thread-history .turn-past .turn-prompt-text')?.textContent || '',
    current: document.querySelector('#thread-history .turn-current')?.textContent || '',
    modeLabels: document.querySelectorAll('#thread-history .turn-mode, #thread-history .turn-state').length,
  }));
  assert.ok(history.pastPrompt.includes('帮我写一份简短说明'));
  assert.ok(history.current.includes('再补充一点'));
  assert.equal(history.modeLabels, 0, '历史轮次不再堆模式/状态小标签');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('F1 E2E 多节点计划卡：改执行者/轮数/复核/添加节点/删节点/预算风险/校验错误/重规划/放弃', async (t) => {
  const ready = await boot(t);
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await pickHarnesses(page, ['workbuddy', 'dsh']);
  await sendPrompt(page, '先计划，WorkBuddy 和 DeepSeek Harness 并行实现，独立复核后汇总');
  const draftId = await page.locator('#plan-card').getAttribute('data-draft-id');
  const initial = await page.evaluate(() => ({
    nodes: document.querySelectorAll('#plan-card .plan-node').length,
    graphNodes: document.querySelectorAll('#graph-canvas .graph-node').length,
    module: document.querySelector('#plan-card .plan-module')?.textContent || '',
    paneMode: document.getElementById('graph-pane')?.dataset.mode,
  }));
  assert.ok(initial.nodes >= 4 && initial.nodes <= 8, `多节点计划卡应展示节点：${initial.nodes}`);
  assert.ok(initial.graphNodes >= 4, '右栏草稿图同步展示多节点');
  assert.ok(initial.module.includes('计划'));
  assert.equal(initial.paneMode, 'draft');

  // 校验错误内联：拦截一次 apply-patch 返回 422 + problems，不弹窗。
  let intercepted = false;
  await page.route(`**/api/drafts/${draftId}/apply-patch`, async (route) => {
    if (intercepted || route.request().method() !== 'POST') return route.continue();
    intercepted = true;
    await route.fulfill({
      status: 422,
      contentType: 'application/json',
      body: JSON.stringify({
        error: '改图后校验失败',
        code: 'patch_invalid',
        problems: [{ message: '节点缺少描述' }],
      }),
    });
  });
  const firstNode = await page.locator('#plan-card .plan-node').first().getAttribute('data-node-id');
  await chooseExecutor(page, firstNode, 'dsh');
  await page.waitForFunction(
    () => document.querySelector('#plan-card .plan-error')?.textContent.includes('改图后校验失败'),
    null,
    { timeout: 5_000 },
  );
  const validation = await page.evaluate(() => ({
    error: document.querySelector('#plan-card .plan-error')?.textContent || '',
    problems: [...document.querySelectorAll('#plan-card .plan-problems li')].map((n) => n.textContent),
    revision: document.getElementById('plan-card')?.dataset.revision || '',
    modal: Boolean(document.querySelector('dialog[open]')),
  }));
  assert.ok(validation.error.includes('改图后校验失败'));
  assert.deepEqual(validation.problems, ['节点缺少描述']);
  assert.equal(validation.revision, '1', '校验失败不推进 revision');
  assert.equal(validation.modal, false, '错误内联，不弹模态');
  await page.unroute(`**/api/drafts/${draftId}/apply-patch`);

  // 改任意 agent 节点执行者。
  await chooseExecutor(page, firstNode, 'dsh');
  await page.waitForFunction(() => document.getElementById('plan-card')?.dataset.revision === '2', null, {
    timeout: 10_000,
  });
  await page.waitForFunction(
    (id) =>
      document
        .querySelector(`#graph-canvas .graph-node[data-node-id="${id}"] .gn-meta`)
        ?.textContent.includes('dsh'),
    firstNode,
    { timeout: 5_000 },
  );
  assert.equal(
    (
      await page.locator(`#plan-card .plan-node[data-node-id="${firstNode}"] .plan-exec-btn`).innerText()
    ).trim(),
    'DeepSeek Harness',
  );

  // 添加讨论/圆桌 → 调整轮数与共识策略。
  await page.click('#plan-card [data-action="add-node"]');
  await page.waitForSelector('#plan-card .plan-pop [data-action="add-discussion"]');
  await page.click('#plan-card .plan-pop [data-action="add-discussion"]');
  await page.waitForFunction(
    (n) => document.querySelectorAll('#plan-card .plan-node').length === n + 1,
    initial.nodes,
    { timeout: 10_000 },
  );
  await page.waitForFunction(() => document.getElementById('plan-card')?.dataset.revision === '3');
  const panelNode = await page
    .locator('#plan-card .plan-node[data-kind="panel"]')
    .getAttribute('data-node-id');
  await page.click(`#plan-card .plan-node[data-node-id="${panelNode}"] .plan-node-menu`);
  await page.waitForSelector('#plan-card .plan-pop [data-action="edit-params"]');
  await page.click('#plan-card .plan-pop [data-action="edit-params"]');
  await page.waitForSelector('#plan-card .plan-pop [data-field="rounds"]');
  await page.selectOption('#plan-card .plan-pop [data-field="rounds"]', '3');
  await page.selectOption('#plan-card .plan-pop [data-field="consensus"]', 'quorum');
  await page.click('#plan-card .plan-pop [data-action="apply-params"]');
  await page.waitForFunction(() => document.getElementById('plan-card')?.dataset.revision === '4', null, {
    timeout: 10_000,
  });
  const panelMeta = await page
    .locator(`#plan-card .plan-node[data-node-id="${panelNode}"] .plan-node-meta`)
    .innerText();
  assert.ok(panelMeta.includes('3 轮'));

  // 添加独立复核（模型 picker 过滤掉被复核任务同模型）。
  await page.click('#plan-card [data-action="add-node"]');
  await page.click('#plan-card .plan-pop [data-action="add-review"]');
  await page.waitForSelector('#plan-card .plan-pop [data-action="choose-reviewer"]');
  const reviewers = await page
    .locator('#plan-card .plan-pop [data-action="choose-reviewer"]')
    .allInnerTexts();
  assert.equal(reviewers.length >= 1, true);
  await page.click('#plan-card .plan-pop [data-action="choose-reviewer"]');
  await page.waitForFunction(() => document.getElementById('plan-card')?.dataset.revision === '5', null, {
    timeout: 10_000,
  });
  const reviewMeta = await page.locator('#plan-card .plan-node-meta').allInnerTexts();
  assert.ok(
    reviewMeta.some((text) => text.includes('复核 ')),
    '复核者标记出现在节点行',
  );

  // 添加常用节点：任务 + 并行组。
  const beforeAdd = await page.locator('#plan-card .plan-node').count();
  await page.click('#plan-card [data-action="add-node"]');
  await page.click('#plan-card .plan-pop [data-action="add-task"]');
  await page.waitForFunction(
    (n) => document.querySelectorAll('#plan-card .plan-node').length === n + 1,
    beforeAdd,
    { timeout: 10_000 },
  );
  await page.waitForFunction(() => document.getElementById('plan-card')?.dataset.revision === '6');
  await page.click('#plan-card [data-action="add-node"]');
  await page.click('#plan-card .plan-pop [data-action="add-parallel"]');
  await page.waitForFunction(
    (n) => document.querySelectorAll('#plan-card .plan-node').length === n + 1,
    beforeAdd + 1,
    { timeout: 10_000 },
  );
  await page.waitForFunction(() => document.getElementById('plan-card')?.dataset.revision === '7');
  assert.equal(await page.locator('#plan-card .plan-node[data-kind="parallel"]').count(), 1);

  // 删除节点（多节点时节点菜单内提供删除）。
  await page.click('#plan-card .plan-node[data-kind="panel"] .plan-node-menu');
  await page.waitForSelector('#plan-card .plan-pop [data-action="delete-node"]');
  await page.click('#plan-card .plan-pop [data-action="delete-node"]');
  await page.waitForFunction(
    () => document.querySelectorAll('#plan-card .plan-node[data-kind="panel"]').length === 0,
    null,
    { timeout: 10_000 },
  );
  await page.waitForFunction(() => document.getElementById('plan-card')?.dataset.revision === '8');

  // 预算：先设 1000，再改到 5000 触发高风险 → 卡片内联确认（无模态）。
  const revBeforeBudget = Number(await page.locator('#plan-card').getAttribute('data-revision'));
  await page.click('#plan-card [data-action="edit-budget"]');
  await page.waitForSelector('#plan-card .plan-pop [data-field="maxTokens"]');
  await page.fill('#plan-card .plan-pop [data-field="maxTokens"]', '1000');
  await page.selectOption('#plan-card .plan-pop [data-field="policy"]', 'stop');
  await page.click('#plan-card .plan-pop [data-action="apply-budget"]');
  await page.waitForFunction(
    (rev) =>
      Number(document.getElementById('plan-card')?.dataset.revision) > rev ||
      Boolean(document.querySelector('#plan-card .plan-risk')),
    revBeforeBudget,
    { timeout: 10_000 },
  );
  if (await page.locator('#plan-card .plan-risk').isVisible()) {
    await page.click('#plan-card [data-action="risk-ack"]');
  }
  await page.waitForFunction(
    (rev) => Number(document.getElementById('plan-card')?.dataset.revision) > rev,
    revBeforeBudget,
    { timeout: 10_000 },
  );
  const revAfterFirst = Number(await page.locator('#plan-card').getAttribute('data-revision'));
  await page.click('#plan-card [data-action="edit-budget"]');
  await page.waitForSelector('#plan-card .plan-pop [data-field="maxTokens"]');
  await page.fill('#plan-card .plan-pop [data-field="maxTokens"]', '5000');
  await page.click('#plan-card .plan-pop [data-action="apply-budget"]');
  await page.waitForSelector('#plan-card .plan-risk');
  const risk = await page.evaluate(() => ({
    text: document.querySelector('#plan-card .plan-risk')?.textContent || '',
    modal: Boolean(document.querySelector('dialog[open]')),
    revision: document.getElementById('plan-card')?.dataset.revision || '',
  }));
  assert.ok(risk.text.includes('影响较大'));
  assert.equal(risk.modal, false, '风险确认内联在计划卡，不弹模态');
  assert.equal(Number(risk.revision), revAfterFirst, '风险未确认前不落盘');
  await page.click('#plan-card [data-action="risk-ack"]');
  await page.waitForFunction(
    (rev) =>
      !document.querySelector('#plan-card .plan-risk') &&
      Number(document.getElementById('plan-card')?.dataset.revision) === rev + 1,
    revAfterFirst,
    { timeout: 10_000 },
  );
  const budgetMeta = await page.locator('#plan-card .plan-meta').innerText();
  assert.ok(budgetMeta.includes('5000 tokens'));

  // 重新规划（内联确认）与放弃。
  const revBeforeReplan = Number(await page.locator('#plan-card').getAttribute('data-revision'));
  await page.click('#plan-card [data-action="replan"]');
  await page.waitForSelector('#plan-card .plan-pop [data-action="confirm-replan"]');
  await page.click('#plan-card .plan-pop [data-action="confirm-replan"]');
  await page.waitForFunction(
    (rev) => Number(document.getElementById('plan-card')?.dataset.revision) > rev,
    revBeforeReplan,
    { timeout: 20_000 },
  );
  assert.match(await page.locator('#plan-card .plan-notice').innerText(), /已重新规划到 v/);
  await page.click('#plan-card [data-action="abandon"]');
  await page.waitForSelector('#plan-card [data-action="abandon-confirm"]');
  await page.click('#plan-card [data-action="abandon-confirm"]');
  await page.waitForFunction(
    () => document.getElementById('plan-card')?.textContent.includes('已放弃'),
    null,
    { timeout: 10_000 },
  );
  const abandoned = await page.evaluate(() => ({
    mode: document.getElementById('graph-pane')?.dataset.mode || '',
    paneVisible: document.getElementById('graph-pane')?.offsetParent !== null,
    draftBadge: document.getElementById('graph-draft-badge')?.hidden,
  }));
  assert.equal(abandoned.mode, 'run');
  assert.equal(abandoned.paneVisible, false, '放弃后收起空右栏');
  assert.equal(abandoned.draftBadge, true);
  assert.equal(ready.started.length, 0, '未确认运行前放弃不会产生任何运行');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('F1 E2E 旧运行紧凑视图 + 极简头部 + 旧模式只读投影', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-f1-legacy-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const store = new Store(path.join(dir, 'sessions.json'));
  const outputs = [
    `## 方案一\n\n采用事件驱动架构，吞吐更高。\n\n- 优点：解耦\n- 风险：复杂度上升\n\n${'详细论证与对比说明。'.repeat(60)}`,
    '## 方案二\n\n采用批处理架构，运维更简单。\n\n- 优点：稳定\n- 风险：延迟',
    '## 方案三\n\n采用混合架构，先批后流。',
    '## 方案四\n\n采用无服务器架构，按量计费。',
  ];
  const at = Date.parse('2026-12-20T10:00:00.000Z');
  const seedSteps = HARNESSES.concat(['codex', 'gemini']);
  const run = store.createRun({
    prompt: '比较四个方案并给出建议',
    title: '比较四个方案',
    mode: 'broadcast',
    cwd: dir,
    harnessIds: seedSteps,
    turns: 1,
    synthesize: true,
    synthesis: {
      id: 'syn_legacy1',
      harnessId: 'workbuddy',
      name: 'WorkBuddy',
      state: 'COMPLETED',
      durationMs: 400,
      output: '综合建议：先采用方案二，保留方案一作为优化方向。',
    },
  });
  for (const harnessId of seedSteps) {
    const index = seedSteps.indexOf(harnessId);
    const step = store.addStep(run.id, {
      harnessId,
      name:
        harnessId === 'dsh'
          ? 'DeepSeek Harness'
          : harnessId === 'codex'
            ? 'Codex'
            : harnessId === 'gemini'
              ? 'Gemini'
              : 'WorkBuddy',
      state: 'COMPLETED',
      label: '独立作答',
      round: 1,
      role: 'member',
      deliverable: true,
      attempt: 1,
      durationMs: 900,
      output: outputs[index],
    });
    store.updateStep(run.id, step.id, { state: 'COMPLETED', output: outputs[index], durationMs: 900 });
  }
  store.updateRun(run.id, {
    state: 'COMPLETED',
    outcome: 'ok',
    endedAt: new Date(at + 8000).toISOString(),
  });
  store.finishRun(run.id, 'COMPLETED', '', 'ok');
  const core = {
    store,
    workflows: { list: () => [] },
    config: {
      settings: {
        workspaceRoots: [dir],
        sandbox: { mode: 'off' },
        budget: {},
        historyRetentionRuns: 40,
        planner: { llm: { enabled: 'off' } },
      },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      capabilityProfiles: () => ({}),
      listHarnessesAsync: async () =>
        HARNESSES.map((id) => ({ id, name: id, detected: true, authStatus: 'ready' })),
      findHarness: (id) => ({ id, name: id, detected: true, authStatus: 'ready' }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
    },
    projects: { get: () => null, rootsFor: (_p, roots) => roots || [dir], list: () => [] },
    orchestrator: {
      start: async () => run,
      cancel: () => null,
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
      knowledgeOf: () => null,
    },
    audit: { status: () => ({ writable: true }), append: () => {}, prune: () => null, retentionDays: 30 },
  };
  const token = 'e2e-f1-legacy-0123456789abcd';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const opened = await openPage(t, { base: `http://127.0.0.1:${server.port}`, token });
  if (!opened) return;
  const { page, errors } = opened;
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('#channels .channel[data-step-id]', { timeout: 10_000 });
  const compact = await page.evaluate(() => {
    const channels = [...document.querySelectorAll('#channels .channel')];
    const first = channels[0];
    const r = first.getBoundingClientRect();
    return {
      count: channels.length,
      collapsed: channels.filter((node) => node.classList.contains('is-collapsed')).length,
      bodyHidden: channels.filter((node) => node.querySelector('.ch-body')?.hidden === true).length,
      summaries: channels.map((node) => node.querySelector('.ch-summary')?.textContent || ''),
      summaryVisible: !first.querySelector('.ch-summary')?.hidden,
      footHidden: channels.every((node) => node.querySelector('.ch-foot')?.hidden === true),
      columns: getComputedStyle(document.getElementById('channels')).display,
      firstWidth: r.width,
      titleSize: getComputedStyle(document.getElementById('run-title')).fontSize,
      subtitle: document.getElementById('run-subtitle')?.textContent || '',
      progressHidden: document.getElementById('run-progress')?.hidden,
      legacyBadge: document.getElementById('graph-legacy-badge')?.textContent || '',
      legacyVisible: !document.getElementById('graph-legacy-badge')?.hidden,
      contextText: document.querySelector('#thread-context summary')?.innerText || '',
      contextHeight: document.querySelector('#thread-context summary')?.getBoundingClientRect().height || 0,
      footButtons: [...document.querySelectorAll('#channels .channel .ch-foot .mini')].length,
    };
  });
  assert.equal(compact.count, 4, '旧广播 4 个参与者步骤');
  assert.equal(compact.collapsed, 4, '多参与者旧运行默认收成紧凑摘要行');
  assert.equal(compact.bodyHidden, 4, '折叠时正文默认收起');
  assert.equal(compact.summaryVisible, true);
  assert.ok(
    compact.summaries.every((text) => text.length > 0 && text.length <= 130),
    '摘要一两行内截断',
  );
  assert.ok(compact.summaries[0].startsWith('方案一'), '摘要从结论正文开头提取');
  assert.equal(compact.footHidden, true);
  assert.equal(compact.columns, 'flex', '频道区单列排列，不再两列大卡片');
  assert.equal(compact.titleSize, '15px', '头部标题克制到 15px');
  assert.equal(/广播|更新|第 1\/4 轮/.test(compact.subtitle), false, '头部不堆模式/轮次/更新时间小字');
  assert.equal(compact.progressHidden, true, '完成后不显示重复进度小字');
  assert.equal(compact.legacyVisible, true);
  assert.ok(compact.legacyBadge.includes('旧模式推导视图'));
  assert.ok(compact.contextText.includes('将注入 1/1 轮'));
  assert.ok(compact.contextText.length < 40, '话题上下文收为极简一行');
  assert.ok(compact.contextHeight <= 40, `话题上下文单行高度：${compact.contextHeight}`);

  // 展开摘要行：正文出现，行数限高可滚动；更多菜单收纳全文/原始输出/下载/复制。
  await page.locator('#channels .channel .ch-summary').first().click();
  await page.waitForFunction(() =>
    document.querySelector('#channels .channel')?.classList.contains('is-expanded'),
  );
  const expanded = await page.evaluate(() => {
    const first = document.querySelector('#channels .channel');
    const body = first.querySelector('.ch-body');
    const foot = first.querySelector('.ch-foot');
    return {
      bodyHidden: body.hidden,
      bodyHeight: body.getBoundingClientRect().height,
      bodyScrollable: body.scrollHeight > body.clientHeight,
      footText: foot.innerText,
      footMiniCount: foot.querySelectorAll('.mini').length,
    };
  });
  assert.equal(expanded.bodyHidden, false);
  assert.ok(expanded.bodyHeight > 80 && expanded.bodyHeight <= 260, `正文默认限高：${expanded.bodyHeight}`);
  assert.equal(expanded.bodyScrollable, true, '长文本默认限高可滚动');
  assert.equal(/查看全文|查看原始输出|下载全文|复制/.test(expanded.footText), false);
  assert.ok(expanded.footMiniCount <= 1, '底部最多只留展开全文按钮');
  await page.locator('#channels .channel .ch-more-btn').first().click();
  await page.waitForSelector('#channels .channel .ch-more-menu:not([hidden])');
  const items = await page
    .locator('#channels .channel .ch-more-menu .ch-menu-item')
    .first()
    .locator('..')
    .locator('.ch-menu-item')
    .allInnerTexts();
  assert.deepEqual(items, ['查看全文', '查看原始输出', '下载全文', '复制']);
  await page.keyboard.press('Escape');
  await page.waitForFunction(
    () => document.querySelector('#channels .channel .ch-more-menu')?.hidden === true,
  );
  assert.ok((await page.locator('.graph-node').count()) >= 4, '旧运行仍由 GraphView 只读投影展示');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});
