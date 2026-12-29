/* eslint-disable max-lines-per-function -- F2 右栏草稿编辑/版本历史 E2E 按旅程顺序断言完整链路。 */
/**
 * Phase F2 右栏 Workbench 草稿编辑 / 版本历史 E2E：
 * 节点联选与作用域 chip、标题/执行者/预算/删除内联确认、dirty 冲突保留与 409 stale、
 * 版本抽屉查看差异/内联回滚/409/键盘与窄屏、确认运行后无可编辑控件。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { boot, openPage, pickHarnesses, sendPrompt } from './f1-helpers.mjs';

async function apiJson(ready, method, pathname, body) {
  const res = await fetch(`${ready.base}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${ready.token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() };
}

async function draftInfo(ready, draftId) {
  const res = await apiJson(ready, 'GET', `/api/drafts/${draftId}`);
  return res.body.draft;
}

async function waitRevision(page, minRevision, timeout = 10_000) {
  await page.waitForFunction(
    (min) => Number(document.getElementById('plan-card')?.dataset.revision || 0) >= min,
    minRevision,
    { timeout },
  );
}

async function openHistory(page) {
  await page.click('#wb-more-btn');
  await page.waitForSelector('#wb-more-menu:not([hidden])');
  await page.click('#draft-history-btn');
  await page.waitForSelector('#draft-history-drawer:not([hidden])');
  await page.waitForSelector('#draft-history-drawer .dh-item');
}

async function selectGraphNode(page, nodeId) {
  const current = await page.evaluate(() => document.getElementById('draft-inspector')?.dataset.nodeId || '');
  if (current !== nodeId) await page.click(`#graph-canvas .graph-node[data-node-id="${nodeId}"]`);
  await page.waitForFunction(
    (id) => document.getElementById('draft-inspector')?.dataset.nodeId === id,
    nodeId,
  );
}

test('F2 E2E 右栏草稿编辑：字段保存/删除确认/预算/dirty 冲突/版本差异回滚与窄屏', async (t) => {
  const ready = await boot(t);
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await pickHarnesses(page, ['workbuddy', 'dsh']);
  await sendPrompt(page, '先计划，WorkBuddy 和 DeepSeek Harness 并行实现，独立复核后汇总');
  const draftId = await page.locator('#plan-card').getAttribute('data-draft-id');
  await page.waitForFunction(() => document.querySelectorAll('#graph-canvas .graph-node').length >= 4);
  const initialDraft = await draftInfo(ready, draftId);
  const agents = initialDraft.graph.tasks.filter((node) => node.kind === 'agent');
  assert.ok(agents.length >= 2);
  const nodeA = agents[0];
  const nodeB = agents[1];
  const nodeExec =
    agents.find((node) => {
      const other = node.assignedHarness === 'dsh' ? 'workbuddy' : 'dsh';
      return (node.reviewer || '') !== other;
    }) || nodeB;
  const deleteTarget = initialDraft.graph.tasks.find((node) => node.kind === 'review') || nodeB;
  assert.equal(await page.locator('#draft-inspector').isVisible(), false, '未选中节点时不出现空编辑器');

  // 1) 联选：计划卡行 ↔ 右栏节点 ↔ 编辑器 ↔ 作用域 chip 一致。
  await page.click(`#plan-card .plan-node[data-node-id="${nodeA.id}"] .plan-node-title`);
  await page.waitForFunction(
    (id) => document.getElementById('draft-inspector')?.dataset.nodeId === id,
    nodeA.id,
  );
  const selected = await page.evaluate(
    (id) => ({
      inspectorTitle: document.querySelector('#draft-inspector .de-title')?.textContent || '',
      fieldTitle: document.querySelector('#draft-inspector [data-field="title"]')?.value || '',
      graphSelected: document
        .querySelector(`#graph-canvas .graph-node[data-node-id="${id}"]`)
        ?.classList.contains('is-selected'),
      scopeText: document.getElementById('composer-scope')?.textContent || '',
      scopeHidden: document.getElementById('composer-scope')?.hidden,
      rowSelected: document
        .querySelector(`#plan-card .plan-node[data-node-id="${id}"]`)
        ?.classList.contains('is-selected'),
    }),
    nodeA.id,
  );
  assert.equal(selected.inspectorTitle, nodeA.title);
  assert.equal(selected.fieldTitle, nodeA.title);
  assert.equal(selected.graphSelected, true);
  assert.equal(selected.rowSelected, true);
  assert.equal(selected.scopeHidden, false);
  assert.ok(selected.scopeText.includes('作用于：') && selected.scopeText.includes(nodeA.title));
  await selectGraphNode(page, nodeB.id);
  assert.equal(
    await page
      .locator(`#plan-card .plan-node[data-node-id="${nodeB.id}"]`)
      .evaluate((n) => n.classList.contains('is-selected')),
    true,
  );
  assert.ok((await page.locator('#composer-scope').innerText()).includes(nodeB.title));
  await page.click('#composer-scope [data-action="clear-scope"]');
  await page.waitForFunction(() => document.getElementById('draft-inspector')?.hidden !== false);
  assert.equal(await page.locator('#composer-scope').isVisible(), false);

  // 2) 编辑标题：取消还原；应用 → 计划卡/右图/编辑器同步 + 确认失效提示。
  await selectGraphNode(page, nodeA.id);
  await page.fill('#draft-inspector [data-field="title"]', '临时标题');
  assert.equal(await page.locator('#draft-inspector [data-action="de-apply"]').isEnabled(), true);
  await page.click('#draft-inspector [data-action="de-cancel"]');
  await page.waitForFunction(
    (original) => document.querySelector('#draft-inspector [data-field="title"]')?.value === original,
    nodeA.title,
  );
  assert.equal(await draftInfo(ready, draftId).then((d) => d.revision), 1);
  await page.fill('#draft-inspector [data-field="title"]', '节点新标题');
  await page.click('#draft-inspector [data-action="de-apply"]');
  await waitRevision(page, 2);
  await page.waitForFunction(
    (id) =>
      document.querySelector(`#plan-card .plan-node[data-node-id="${id}"] .plan-node-title`)?.textContent ===
      '节点新标题',
    nodeA.id,
  );
  await page.waitForFunction(
    (id) =>
      document.querySelector(`#graph-canvas .graph-node[data-node-id="${id}"] .gn-title`)?.textContent ===
      '节点新标题',
    nodeA.id,
  );
  const afterTitle = await page.evaluate(() => ({
    notice: document.querySelector('#plan-card .plan-notice')?.textContent || '',
    inspectorTitle: document.querySelector('#draft-inspector .de-title')?.textContent || '',
    modal: Boolean(document.querySelector('dialog[open]')),
  }));
  assert.equal(afterTitle.notice, '', 'G1：编辑成功不再显示绿色/版本气泡');
  assert.equal(afterTitle.inspectorTitle, '节点新标题');
  assert.equal(afterTitle.modal, false);

  // 3) 执行者/提示词：改节点执行者 + 描述后应用（避开与既有复核者同 Harness 的冲突）。
  await selectGraphNode(page, nodeExec.id);
  const otherHarness = nodeExec.assignedHarness === 'dsh' ? 'workbuddy' : 'dsh';
  const otherName = otherHarness === 'dsh' ? 'DeepSeek Harness' : 'WorkBuddy';
  await page.selectOption('#draft-inspector [data-field="executor.0"]', otherHarness);
  await page.fill('#draft-inspector [data-field="description"]', '右栏编辑后的提示词');
  await page.click('#draft-inspector [data-action="de-apply"]');
  await page.waitForFunction(
    () =>
      Number(document.getElementById('plan-card')?.dataset.revision || 0) >= 3 ||
      Boolean(document.querySelector('#draft-inspector .de-error')),
    null,
    { timeout: 10_000 },
  );
  const execError = await page.evaluate(
    () => document.querySelector('#draft-inspector .de-error')?.textContent || '',
  );
  assert.equal(execError, '', `执行者/提示词保存不应失败：${execError}`);
  await waitRevision(page, 3);
  await page.waitForFunction(
    ([id, hoped]) =>
      document.querySelector(`#plan-card .plan-node[data-node-id="${id}"] .plan-exec-select`)
        ?.selectedOptions?.[0]?.textContent === hoped,
    [nodeExec.id, otherName],
  );
  await page.waitForFunction(
    ([id, hoped]) =>
      document
        .querySelector(`#graph-canvas .graph-node[data-node-id="${id}"] .gn-meta`)
        ?.textContent.includes(hoped),
    [nodeExec.id, otherHarness],
  );
  const savedDraft = await draftInfo(ready, draftId);
  const savedExec = savedDraft.graph.tasks.find((node) => node.id === nodeExec.id);
  assert.equal(savedExec.assignedHarness, otherHarness);
  assert.equal(savedExec.description, '右栏编辑后的提示词');
  assert.equal(savedDraft.confirmedRevision, null);

  // 4) 删除节点：内联确认（非模态），取消不改，确认后计划卡/右图同步移除。
  await selectGraphNode(page, deleteTarget.id);
  await page.click(`#draft-inspector [data-action="de-delete"]`);
  await page.waitForSelector('#draft-inspector .de-delete-confirm');
  const deleteConfirm = await page.evaluate(() => ({
    text: document.querySelector('#draft-inspector .de-delete-confirm')?.textContent || '',
    modal: Boolean(document.querySelector('dialog[open]')),
  }));
  assert.match(deleteConfirm.text, /删除/);
  assert.equal(deleteConfirm.modal, false);
  const revBeforeDelete = await draftInfo(ready, draftId).then((d) => d.revision);
  await page.click('#draft-inspector [data-action="de-delete-cancel"]');
  await page.waitForFunction(() => !document.querySelector('#draft-inspector .de-delete-confirm'));
  assert.equal(await draftInfo(ready, draftId).then((d) => d.revision), revBeforeDelete);
  const beforeDeleteCount = await page.locator('#plan-card .plan-node').count();
  await page.click('#draft-inspector [data-action="de-delete"]');
  await page.waitForSelector('#draft-inspector .de-delete-confirm');
  await page.click('#draft-inspector [data-action="de-delete-confirm"]');
  await waitRevision(page, revBeforeDelete + 1);
  await page.waitForFunction(
    (n) => document.querySelectorAll('#plan-card .plan-node').length < n,
    beforeDeleteCount,
  );
  assert.equal(await page.locator(`#plan-card .plan-node[data-node-id="${deleteTarget.id}"]`).count(), 0);
  await page.waitForFunction(
    (id) => !document.querySelector(`#graph-canvas .graph-node[data-node-id="${id}"]`),
    deleteTarget.id,
  );

  // 5) 全局预算字段：dirty 应用；右栏面板滚动不溢出。
  await selectGraphNode(page, nodeA.id);
  await page.fill('#draft-inspector [data-field="budget.maxTokens"]', '1200');
  await page.click('#draft-inspector [data-action="de-apply"]');
  await page.waitForFunction(() => Number(document.getElementById('plan-card')?.dataset.revision) >= 5);
  const budgetMeta = await page.locator('#plan-card .plan-settings').textContent();
  assert.ok(budgetMeta.includes('1200 tokens'));

  // 6) dirty 冲突：本地改了标题未应用时，别处（对话改图）推进草稿 → 保留本地值 + 冲突提示；再应用成功。
  const revBeforeDirty = await draftInfo(ready, draftId).then((d) => d.revision);
  await page.fill('#draft-inspector [data-field="title"]', '本地冲突标题');
  await page.fill('#prompt', '预算减半');
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
  await page.click('#send-btn');
  await page.waitForSelector('#patch-cards .patch-card[data-status="preview"]');
  await page.click('#patch-cards .patch-card [data-action="patch-apply"]');
  await waitRevision(page, revBeforeDirty + 1);
  await page.waitForFunction(
    () =>
      (document.querySelector('#draft-inspector .de-notice')?.textContent || '').includes('已保留你的修改'),
    null,
    { timeout: 10_000 },
  );
  const conflict = await page.evaluate(() => ({
    notice: document.querySelector('#draft-inspector .de-notice')?.textContent || '',
    titleValue: document.querySelector('#draft-inspector [data-field="title"]')?.value || '',
    dirty: document.getElementById('draft-inspector')?.dataset.dirty,
  }));
  assert.match(conflict.notice, /草稿已更新到 v\d+/);
  assert.equal(conflict.titleValue, '本地冲突标题', '外部更新不覆盖本地 dirty 字段');
  assert.equal(conflict.dirty, 'true');
  await page.click('#draft-inspector [data-action="de-apply"]');
  await waitRevision(page, revBeforeDirty + 2);
  await page.waitForFunction(
    (id) =>
      document.querySelector(`#plan-card .plan-node[data-node-id="${id}"] .plan-node-title`)?.textContent ===
      '本地冲突标题',
    nodeA.id,
  );

  // 7) 右栏 409 stale：自动刷新并保留 dirty，内联提示后重新应用成功。
  const revBeforeStale = await draftInfo(ready, draftId).then((d) => d.revision);
  await page.fill('#draft-inspector [data-field="title"]', '刷新后保留标题');
  let staleIntercepted = false;
  await page.route(`**/api/drafts/${draftId}/apply-patch`, async (route) => {
    if (staleIntercepted || route.request().method() !== 'POST') return route.continue();
    const body = JSON.parse(route.request().postData() || '{}');
    if (body.mode !== 'apply') return route.continue();
    staleIntercepted = true;
    await route.fulfill({
      status: 409,
      contentType: 'application/json',
      body: JSON.stringify({
        error: '草稿已在别处更新，请刷新后重试',
        code: 'draft_stale',
        currentRevision: revBeforeStale,
      }),
    });
  });
  await page.click('#draft-inspector [data-action="de-apply"]');
  await page.waitForFunction(
    () =>
      (document.querySelector('#draft-inspector .de-notice')?.textContent || '').includes('已保留你的修改'),
    null,
    { timeout: 10_000 },
  );
  assert.equal(await page.locator('#draft-inspector [data-field="title"]').inputValue(), '刷新后保留标题');
  await page.unroute(`**/api/drafts/${draftId}/apply-patch`);
  await page.click('#draft-inspector [data-action="de-apply"]');
  await waitRevision(page, revBeforeStale + 1);
  assert.equal(
    await page.locator(`#plan-card .plan-node[data-node-id="${nodeA.id}"] .plan-node-title`).innerText(),
    '刷新后保留标题',
  );

  // 8) 版本历史抽屉：查看差异（复用差异渲染）→ 内联确认回滚 → 刷新计划卡/右图/确认失效。
  const beforeHistoryRev = await draftInfo(ready, draftId).then((d) => d.revision);
  await openHistory(page);
  const drawerMeta = await page.evaluate(() => {
    const drawer = document.getElementById('draft-history-drawer');
    return {
      role: drawer?.getAttribute('role'),
      modal: drawer?.getAttribute('aria-modal'),
      labelled: drawer?.getAttribute('aria-labelledby'),
      title: drawer?.querySelector('h2')?.textContent || '',
      items: [...drawer.querySelectorAll('.dh-item')].map((n) => ({
        rev: n.dataset.rev,
        current: n.classList.contains('is-current'),
        text: n.textContent,
      })),
    };
  });
  assert.equal(drawerMeta.role, 'dialog');
  assert.equal(drawerMeta.modal, 'true');
  assert.equal(drawerMeta.title, '版本历史');
  assert.ok(drawerMeta.labelled);
  assert.ok(drawerMeta.items.length >= 4);
  assert.equal(drawerMeta.items.filter((item) => item.current).length, 1);
  const oldest = drawerMeta.items[drawerMeta.items.length - 1];
  await page.click(`#draft-history-drawer .dh-item[data-rev="${oldest.rev}"]`);
  await page.waitForSelector('#draft-history-drawer .dh-diff .patch-change');
  const diff = await page.evaluate(() => ({
    title: document.querySelector('#draft-history-drawer .dh-diff-title')?.textContent || '',
    changes: [...document.querySelectorAll('#draft-history-drawer .dh-diff .patch-change')].map((n) =>
      n.textContent.trim(),
    ),
    rollback: Boolean(document.querySelector('#draft-history-drawer [data-action="dh-rollback"]')),
  }));
  assert.match(diff.title, /与当前 v\d+ 的差异/);
  assert.ok(diff.changes.length >= 1);
  assert.equal(diff.rollback, true);
  await page.click('#draft-history-drawer [data-action="dh-rollback"]');
  await page.waitForSelector('#draft-history-drawer .dh-confirm');
  assert.match(await page.locator('#draft-history-drawer .dh-confirm').innerText(), /回滚到 v\d+/);
  await page.click('#draft-history-drawer [data-action="dh-rollback-cancel"]');
  await page.waitForFunction(() => !document.querySelector('#draft-history-drawer .dh-confirm'));
  await page.click('#draft-history-drawer [data-action="dh-rollback"]');
  await page.waitForSelector('#draft-history-drawer .dh-confirm');
  await page.click('#draft-history-drawer [data-action="dh-rollback-confirm"]');
  await page.waitForFunction(() => document.getElementById('draft-history-drawer')?.hidden === true);
  await waitRevision(page, beforeHistoryRev + 1);
  await page.waitForFunction(
    ([id, title]) =>
      document
        .querySelector(`#graph-canvas .graph-node[data-node-id="${id}"] .gn-title`)
        ?.textContent?.trim() === title,
    [nodeA.id, nodeA.title],
    { timeout: 5_000 },
  );
  const rolled = await page.evaluate(
    (id) => ({
      notice: document.querySelector('#plan-card .plan-notice')?.textContent || '',
      title:
        document.querySelector(`#plan-card .plan-node[data-node-id="${id}"] .plan-node-title`)?.textContent ||
        '',
      graphTitle:
        document.querySelector(`#graph-canvas .graph-node[data-node-id="${id}"] .gn-title`)?.textContent ||
        '',
    }),
    nodeA.id,
  );
  assert.equal(rolled.notice, '', '回滚成功不再显示绿色/版本气泡');
  const rolledDraft = await draftInfo(ready, draftId);
  assert.equal(rolledDraft.revision, beforeHistoryRev + 1);
  assert.equal(rolledDraft.confirmedRevision, null);
  assert.equal(rolledDraft.history.at(-1).source, 'undo');
  assert.equal(rolled.title, nodeA.title);
  assert.equal(rolled.graphTitle, nodeA.title);

  // 9) 抽屉 Esc 关闭与焦点归还；409 stale 回滚下拉刷新并内联提示；窄屏 390 可用。
  await openHistory(page);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.getElementById('draft-history-drawer')?.hidden === true);
  await page.waitForFunction(() => document.activeElement?.id === 'wb-more-btn');
  await openHistory(page);
  const itemsNow = await page.evaluate(() =>
    [...document.querySelectorAll('#draft-history-drawer .dh-item')].map((n) => n.dataset.rev),
  );
  const oldRev = itemsNow[itemsNow.length - 1];
  await page.click(`#draft-history-drawer .dh-item[data-rev="${oldRev}"]`);
  await page.waitForSelector('#draft-history-drawer .dh-diff .patch-change');
  const latest = await draftInfo(ready, draftId);
  let rollbackIntercepted = false;
  await page.route(`**/api/drafts/${draftId}/undo`, async (route) => {
    if (rollbackIntercepted || route.request().method() !== 'POST') return route.continue();
    rollbackIntercepted = true;
    await route.fulfill({
      status: 409,
      contentType: 'application/json',
      body: JSON.stringify({
        error: '草稿已在别处更新，请刷新后重试',
        code: 'draft_stale',
        currentRevision: latest.revision,
      }),
    });
  });
  await page.click('#draft-history-drawer [data-action="dh-rollback"]');
  await page.waitForSelector('#draft-history-drawer .dh-confirm');
  await page.click('#draft-history-drawer [data-action="dh-rollback-confirm"]');
  await page.waitForFunction(
    () =>
      (document.querySelector('#draft-history-drawer .dh-inline-error')?.textContent || '').includes(
        '草稿已更新到 v',
      ),
    null,
    { timeout: 10_000 },
  );
  assert.equal(await page.locator('#draft-history-drawer').isVisible(), true);
  assert.equal(
    await page.locator('#draft-history-drawer .dh-item.is-current').getAttribute('data-rev'),
    String(latest.revision),
  );
  await page.unroute(`**/api/drafts/${draftId}/undo`);
  await page.setViewportSize({ width: 390, height: 844 });
  const box = await page.locator('#draft-history-drawer').boundingBox();
  assert.ok(box && box.width <= 390 && box.x >= -1 && box.x + box.width <= 391);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.getElementById('draft-history-drawer')?.hidden === true);
  await page.setViewportSize({ width: 1360, height: 900 });

  // 10) 确认运行后切换运行图：不出现草稿可编辑控件。
  await page.waitForSelector('#plan-card [data-action="confirm-run"]');
  await page.click('#plan-card [data-action="confirm-run"]');
  await page.waitForFunction(() => document.getElementById('graph-pane')?.dataset.mode === 'run', null, {
    timeout: 10_000,
  });
  const runState = await page.evaluate(() => ({
    inspectorVisible: document.getElementById('draft-inspector')?.offsetParent !== null,
    editableControls: document.querySelectorAll(
      '#draft-inspector [data-field], #draft-inspector [data-action="de-apply"]',
    ).length,
    patchApply: document.querySelectorAll('#patch-cards [data-action="patch-apply"]').length,
  }));
  assert.equal(runState.inspectorVisible, false);
  assert.equal(runState.editableControls, 0);
  assert.equal(runState.patchApply, 0);
  assert.equal(ready.started.length, 1);
  await page.waitForFunction(() => document.getElementById('stop-btn')?.hidden === true, null, {
    timeout: 10_000,
  });
  assert.deepEqual(errors, []);
});

test('F2 E2E SSE v2：外部草稿更新刷新计划卡/右图且不覆盖本地 dirty 字段', async (t) => {
  const ready = await boot(t);
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await pickHarnesses(page, ['workbuddy', 'dsh']);
  await sendPrompt(page, '帮我写一份简短说明');
  const draftId = await page.locator('#plan-card').getAttribute('data-draft-id');
  const nodeId = await page.locator('#plan-card .plan-node').first().getAttribute('data-node-id');
  await page.waitForFunction(() => document.querySelectorAll('#graph-canvas .graph-node').length === 1);
  await page.click(`#graph-canvas .graph-node[data-node-id="${nodeId}"]`);
  await page.waitForSelector('#draft-inspector:not([hidden])');
  // 本地 dirty 标题未应用；另一窗口通过 PATCH 推进草稿，SSE v2 到达后应刷新但保留本地值。
  await page.fill('#draft-inspector [data-field="title"]', '本地未保存标题');
  const patch = await apiJson(ready, 'PATCH', `/api/drafts/${draftId}`, {
    baseRevision: 1,
    title: '外部窗口标题',
  });
  assert.equal(patch.status, 200);
  await page.waitForFunction(() => document.getElementById('plan-card')?.dataset.revision === '2', null, {
    timeout: 10_000,
  });
  await page.waitForFunction(
    () =>
      (document.querySelector('#draft-inspector .de-notice')?.textContent || '').includes('已保留你的修改'),
    null,
    { timeout: 10_000 },
  );
  const stateNow = await page.evaluate(() => ({
    planTitle: document.querySelector('#plan-card .plan-title')?.textContent || '',
    inspectorTitle: document.querySelector('#draft-inspector [data-field="title"]')?.value || '',
    dirty: document.getElementById('draft-inspector')?.dataset.dirty,
  }));
  assert.equal(stateNow.planTitle, '外部窗口标题');
  assert.equal(stateNow.inspectorTitle, '本地未保存标题');
  assert.equal(stateNow.dirty, 'true');
  assert.deepEqual(errors, []);
});
