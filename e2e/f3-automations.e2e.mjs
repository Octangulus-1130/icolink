/* eslint-disable max-lines-per-function -- F3 自动化与 trigger 节点端到端验收。 */
/**
 * Phase F3 E2E：
 * 1) Draft trigger 节点显示/编辑/校验/高风险内联确认/从草稿保存自动化；
 * 2) 自动化总览（抽屉）：列表状态/脱敏/启停暂停/立即运行/历史/删除内联确认/
 *    保存授权（版本绑定、fullAccess 禁止、sandbox 更严、预算夹紧）/口令只写不回显/
 *    模板新版本需重新授权与恢复重新授权。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { apiJson, boot, createTrigger, openPage } from './f3-helpers.mjs';

async function pickHarnesses(page, wanted) {
  await page.click('#harness-picker-btn');
  await page.waitForSelector('#harness-popover:not([hidden])');
  await page.waitForSelector('#harness-list .harness input[type="checkbox"]', { timeout: 10_000 });
  const boxes = page.locator('#harness-list .harness input[type="checkbox"]');
  const count = await boxes.count();
  for (let index = 0; index < count; index += 1) {
    const id = await boxes.nth(index).getAttribute('value');
    const should = wanted.includes(id);
    const checked = await boxes.nth(index).isChecked();
    if (should && !checked) await boxes.nth(index).check();
    if (!should && checked) await boxes.nth(index).uncheck();
  }
  await page.keyboard.press('Escape');
  await page.waitForSelector('#harness-popover', { state: 'hidden' });
}

async function sendPrompt(page, text) {
  await page.fill('#prompt', text);
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
  await page.click('#send-btn');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 15_000 });
}

test('F3 trigger 节点：草稿图中识别/编辑/校验/高风险内联确认/从草稿保存自动化', async (t) => {
  const ready = await boot(t, {
    settings: { sandbox: { mode: 'prefer' }, budget: { limits: { maxTokens: 1000, maxCostUsd: 5 } } },
  });
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await pickHarnesses(page, ['workbuddy', 'dsh']);
  await sendPrompt(page, '帮我写一份设计方案');
  const draftId = await page.locator('#plan-card').getAttribute('data-draft-id');
  assert.match(draftId, /^drf_/);

  // 计划卡添加自动运行步骤（风险内联确认）
  await page.click('#plan-card [data-action="toggle-add"]');
  await page.waitForSelector('#plan-card .plan-add-choices [data-action="add-trigger"]');
  await page.click('#plan-card .plan-add-choices [data-action="add-trigger"]');
  await page.waitForSelector('#plan-card .plan-risk, #plan-card [data-action="risk-ack"]', {
    timeout: 10_000,
  });
  assert.equal(await page.locator('dialog[open]').count(), 0, '风险确认不弹模态');
  await page.click('#plan-card [data-action="risk-ack"]');
  await page.waitForSelector('#plan-card .plan-node[data-kind="trigger"]', { timeout: 10_000 });
  await page.waitForSelector('#graph-canvas .graph-node.is-trigger', { timeout: 10_000 });
  const triggerNode = await page.evaluate(() => {
    const node = document.querySelector('#graph-canvas .graph-node.is-trigger');
    const planNode = document.querySelector('#plan-card .plan-node[data-kind="trigger"]');
    return {
      nodeId: node?.dataset.nodeId || '',
      trigger: node?.dataset.trigger,
      enabled: node?.dataset.triggerEnabled,
      kind: node?.querySelector('.gn-kind')?.textContent || '',
      status: node?.querySelector('.gn-status-text')?.textContent || '',
      meta: node?.querySelector('.gn-meta')?.textContent || '',
      legacy: node?.classList.contains('is-legacy'),
      planClass: planNode?.classList.contains('plan-node-trigger'),
      planMeta: planNode?.querySelector('.plan-node-meta')?.textContent || '',
    };
  });
  assert.equal(triggerNode.trigger, 'true');
  assert.equal(triggerNode.enabled, 'false');
  assert.match(triggerNode.kind, /仅手动/);
  assert.match(triggerNode.status, /仅手动/);
  assert.match(triggerNode.meta, /仅手动/);
  assert.equal(triggerNode.legacy, false, 'trigger 节点不被当作旧模式节点');
  assert.equal(triggerNode.planClass, true);
  assert.match(triggerNode.planMeta, /仅手动/);

  // 选中 trigger 节点 → 右栏草稿检查器显示 trigger 属性
  await page.click(`#plan-card .plan-node[data-node-id="${triggerNode.nodeId}"] .plan-node-title`);
  await page.waitForSelector('#draft-inspector[data-kind="trigger"]:not([hidden])', { timeout: 10_000 });
  const inspector = await page.evaluate(() => {
    const box = document.getElementById('draft-inspector');
    const type = box.querySelector('[data-field="trigger.type"]');
    return {
      type: type?.value,
      githubDisabled: [...(type?.options || [])].find((o) => o.value === 'github')?.disabled === true,
      enabled: box.querySelector('[data-field="trigger.enabled"]')?.value,
      fields: [...box.querySelectorAll('[data-field]')].map((el) => el.dataset.field),
      text: box.innerText,
      content: box.textContent || '',
    };
  });
  assert.equal(inspector.type, 'manual');
  assert.equal(inspector.githubDisabled, true, 'GitHub 触发器保持禁用不可选');
  assert.equal(inspector.enabled, 'false');
  assert.ok(inspector.fields.includes('trigger.type'));
  assert.ok(inspector.fields.includes('trigger.enabled'));
  assert.ok(inspector.fields.includes('trigger.sandboxMode'));
  assert.match(inspector.content, /自动化禁止完全访问权限/);

  // 校验：文件触发器缺路径 → 内联错误，不推进 revision
  const revBefore = await page.locator('#plan-card').getAttribute('data-revision');
  await page.selectOption('#draft-inspector [data-field="trigger.type"]', 'file');
  await page.waitForFunction(() =>
    Boolean(document.querySelector('#draft-inspector [data-field="trigger.paths"]')),
  );
  await page.click('#draft-inspector [data-action="de-apply"]');
  await page.waitForSelector('#draft-inspector .de-error', { timeout: 5_000 });
  assert.match(await page.locator('#draft-inspector .de-error').innerText(), /至少需要一个监听路径/);
  assert.equal(await page.locator('#plan-card').getAttribute('data-revision'), revBefore);
  // 非法路径 ../
  await page.fill('#draft-inspector [data-field="trigger.paths"]', '../escape');
  await page.click('#draft-inspector [data-action="de-apply"]');
  await page.waitForFunction(() =>
    (document.querySelector('#draft-inspector .de-error')?.textContent || '').includes('路径不合法'),
  );
  assert.equal(await page.locator('#plan-card').getAttribute('data-revision'), revBefore);

  // 合法保存：文件触发 + 启用 + 参数 + 沙箱更严格；高风险内联确认
  await page.fill('#draft-inspector [data-field="trigger.paths"]', 'src/\npackage.json');
  await page.selectOption('#draft-inspector [data-field="trigger.enabled"]', 'true');
  await page.fill('#draft-inspector [data-field="trigger.params"]', 'target=release');
  await page.click('#draft-inspector details.de-trigger-adv summary');
  await page.selectOption('#draft-inspector [data-field="trigger.sandboxMode"]', 'required');
  const sandboxDisabled = await page.evaluate(
    () =>
      document.querySelector('#draft-inspector [data-field="trigger.sandboxMode"] option[value="off"]')
        ?.disabled,
  );
  assert.equal(sandboxDisabled, true, '全局 prefer 时更宽松的 off 不可选');
  await page.selectOption('#draft-inspector [data-field="trigger.sandboxMode"]', 'required');
  await page.click('#draft-inspector [data-action="de-apply"]');
  await page.waitForSelector('#draft-inspector .de-risk', { timeout: 5_000 });
  assert.equal(await page.locator('dialog[open]').count(), 0, 'trigger 高风险确认内联');
  assert.match(await page.locator('#draft-inspector .de-risk').innerText(), /高风险改动/);
  await page.click('#draft-inspector [data-action="de-risk-confirm"]');
  await page.waitForFunction(
    (before) => document.getElementById('plan-card')?.dataset.revision !== before,
    revBefore,
    { timeout: 10_000 },
  );
  const saved = await apiJson(ready, 'GET', `/api/drafts/${draftId}`);
  const savedTrigger = saved.body.draft.graph.tasks.find((node) => node.kind === 'trigger');
  assert.equal(savedTrigger.trigger.type, 'file');
  assert.deepEqual(savedTrigger.trigger.files.paths, ['src/', 'package.json']);
  assert.equal(savedTrigger.trigger.enabled, true);
  assert.deepEqual(savedTrigger.trigger.params, { target: 'release' });
  assert.equal(savedTrigger.trigger.permissions.fullAccess, false);
  assert.equal(savedTrigger.trigger.permissions.sandboxMode, 'required');
  const graphNow = await page.evaluate(() => {
    const node = document.querySelector('#graph-canvas .graph-node.is-trigger');
    return {
      kind: node?.querySelector('.gn-kind')?.textContent || '',
      status: node?.querySelector('.gn-status-text')?.textContent || '',
      meta: node?.querySelector('.gn-meta')?.textContent || '',
      enabled: node?.dataset.triggerEnabled,
    };
  });
  assert.match(graphNow.kind, /文件变化/);
  assert.match(graphNow.status, /自动化启用/);
  assert.match(graphNow.meta, /2 个监听路径/);
  assert.equal(graphNow.enabled, 'true');

  // 保存自动化：计划卡「更多 → 设为自动化」，沿用草稿触发条件（列表出现）
  await page.click('#plan-card [data-action="toggle-more"]');
  await page.click('#plan-card [data-action="open-automation"]');
  await page.waitForSelector('#plan-card .plan-inline-panel [data-auto-field="name"]', { timeout: 5_000 });
  const autoDefaults = await page.evaluate(() => ({
    type: document.querySelector('#plan-card [data-auto-field="type"]')?.value || '',
    paths: document.querySelector('#plan-card [data-auto-field="paths"]')?.value || '',
    text: document.querySelector('#plan-card .plan-inline-panel')?.innerText || '',
  }));
  assert.equal(autoDefaults.type, 'file', '从草稿带入已配置的自动运行方式');
  assert.ok(autoDefaults.paths.includes('src/'));
  assert.equal(autoDefaults.text.includes('触发器'), false, '设为自动化表单不出现触发器字样');
  await page.fill('#plan-card [data-auto-field="name"]', '草稿自动化');
  await page.click('#plan-card [data-action="save-automation"]');
  await page.waitForFunction(
    () =>
      (document.querySelector('#plan-card .plan-static-note')?.textContent || '').includes(
        '已保存到自动化总览',
      ),
    null,
    { timeout: 8_000 },
  );
  await page.click('#nav-triggers');
  await page.waitForSelector('#trg-list .trg-item', { timeout: 8_000 });
  const rowText = await page.locator('#trg-list .trg-item').first().innerText();
  assert.match(rowText, /草稿自动化/);
  const created = ready.triggers.all().find((item) => item.name === '草稿自动化');
  assert.ok(created, '草稿保存自动化已创建');
  assert.equal(created.type, 'file');
  assert.equal(created.permissions.fullAccess, false);
  assert.equal(created.permissions.sandboxMode, 'required');
  const template = ready.workflows.get(created.workflowId);
  assert.equal(created.workflowVersion, template.version, '绑定保存时模板版本');
  assert.ok(created.workflowFingerprint, '绑定内容指纹');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('F3 自动化总览：列表/状态/脱敏/启停暂停/立即运行/历史/删除内联/口令不回显/预算夹紧/重授权', async (t) => {
  const ready = await boot(t, {
    settings: { sandbox: { mode: 'prefer' }, budget: { limits: { maxTokens: 1000, maxCostUsd: 5 } } },
  });
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await page.click('#nav-triggers');
  await page.waitForSelector('#automation-drawer:not([hidden])', { timeout: 5_000 });
  const overview = await page.evaluate(() => ({
    newBtn: document.getElementById('trg-new'),
    editorHidden: document.getElementById('trg-form')?.hidden === true,
    text: document.getElementById('automation-drawer')?.innerText || '',
  }));
  assert.equal(overview.newBtn, null, '总览不再有大表单新建入口');
  assert.equal(overview.editorHidden, true, '自动化编辑器在总览隐藏');
  assert.equal(overview.text.includes('触发器'), false, '可见文案不再叫触发器');

  // 创建自动化（后台授权边界不变）：列表人话展示何时运行、绑定版本指纹
  const workflow = ready.workflows.list()[0];
  const created = createTrigger(ready, {
    name: '定时巡检自动化',
    type: 'schedule',
    enabled: true,
    schedule: { everySec: 300 },
    params: { target: 'release' },
    permissions: { fullAccess: false, sandboxMode: 'required' },
  });
  assert.equal(created.permissions.fullAccess, false);
  assert.equal(created.permissions.sandboxMode, 'required');
  assert.equal(created.workflowVersion, 1);
  assert.ok(created.workflowFingerprint);
  const webRes = await apiJson(ready, 'POST', '/api/automations', {
    name: '外部事件自动化',
    workflowId: workflow.id,
    type: 'webhook',
    enabled: true,
    confirm: true,
    secret: 'sup3r-secret-value',
    permissions: { fullAccess: false, sandboxMode: 'inherit' },
  });
  assert.ok(webRes.status === 201 || webRes.status === 200, `webhook 创建失败: ${webRes.status}`);
  const webhook = ready.triggers.all().find((item) => item.name === '外部事件自动化');
  assert.ok(webhook);
  assert.equal(webhook.secret, 'sup3r-secret-value');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.getElementById('automation-drawer')?.hidden === true);
  await page.click('#nav-triggers');
  await page.waitForSelector(`#trg-list .trg-item[data-id="${created.id}"]`, { timeout: 8_000 });
  const row = page.locator(`#trg-list .trg-item[data-id="${created.id}"]`);
  const rowText = await row.innerText();
  assert.match(rowText, /定时巡检自动化/);
  assert.match(rowText, /每 5 分钟/);
  assert.match(rowText, /已启用/);
  assert.equal(/绑定 v\d/.test(rowText), false, '列表不显示技术版本号');
  const listText = await page.locator('#trg-list').innerText();
  assert.equal(listText.includes('sup3r-secret-value'), false, '列表不回显口令');
  assert.match(listText, /外部调用时/);

  // 文件触发路径脱敏（绝对路径只显示末段名）
  const file = ready.triggers.create(
    {
      name: '文件监听自动化',
      workflowId: ready.workflows.list()[0].id,
      type: 'file',
      enabled: true,
      files: { paths: ['C:\\Users\\me\\secret\\docs'], debounceSec: 30, recursive: true },
      permissions: { fullAccess: false, sandboxMode: 'inherit' },
    },
    {
      workflow: ready.workflows.list()[0],
      harnessIds: ['workbuddy', 'dsh'],
      validate: () => ({ ok: true, problems: [] }),
    },
  );
  assert.equal(file.ok, true);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.getElementById('automation-drawer')?.hidden === true);
  await page.click('#nav-triggers');
  await page.waitForSelector(`#trg-list .trg-item[data-id="${file.trigger.id}"]`, { timeout: 8_000 });
  const fileList = await page.locator('#trg-list').innerText();
  assert.equal(fileList.includes('C:\\Users'), false, '列表不暴露绝对路径');
  assert.match(fileList, /…\/docs/);

  // 立即运行、测试、历史、取消最近
  const schedRow = page.locator(`#trg-list .trg-item[data-id="${created.id}"]`).locator('xpath=..');
  await schedRow.locator('[data-action="fire"]').click();
  await page.waitForFunction(
    (id) =>
      document.querySelector('#trg-list .trg-item[data-id="' + id + '"]')?.innerText.includes('上次 · 完成'),
    created.id,
    { timeout: 8_000 },
  );
  assert.equal(ready.calls.fire.length, 1, '立即运行走手动触发');
  assert.equal(ready.calls.fire[0].manual, true);
  await schedRow.locator('.trg-more-btn').click();
  await schedRow.locator('.trg-row-menu [data-action="history"]').click();
  await page.waitForSelector('#trg-history:not([hidden])', { timeout: 5_000 });
  await page.waitForSelector('#trg-history-list .trg-history-item', { timeout: 5_000 });
  const historyText = await page.locator('#trg-history').innerText();
  assert.match(historyText, /运行历史/);
  assert.match(historyText, /完成/);
  assert.match(historyText, /打开线程/);
  assert.equal(await page.locator('#trg-history-list [data-action="cancel-last"]').count(), 1);
  await page.click('#trg-history-list [data-action="open-thread"]');
  await page.waitForFunction(() => document.getElementById('automation-drawer')?.hidden === true, null, {
    timeout: 5_000,
  });
  await page.waitForFunction(
    () => /定时巡检自动化|自动化/.test(document.getElementById('run-title')?.textContent || ''),
    null,
    { timeout: 8_000 },
  );

  // 重新打开：暂停/启用；模板新版本 → 需重新授权 → 恢复时重新授权
  await page.click('#nav-triggers');
  await page.waitForSelector('#automation-drawer:not([hidden])', { timeout: 5_000 });
  await page.waitForSelector(`#trg-list .trg-item[data-id="${created.id}"]`, { timeout: 8_000 });
  await page
    .locator(`#trg-list .trg-item[data-id="${created.id}"]`)
    .locator('xpath=..')
    .locator('[data-action="toggle"]')
    .click();
  await page.waitForFunction(
    (id) => document.querySelector(`#trg-list .trg-item[data-id="${id}"]`)?.innerText.includes('已暂停'),
    created.id,
    { timeout: 8_000 },
  );
  assert.equal(ready.triggers.get(created.id).enabled, false);
  const updated = ready.workflows.update(
    created.workflowId,
    { description: 'v2' },
    { harnessIds: ['workbuddy', 'dsh'] },
  );
  assert.equal(updated.ok, true);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.getElementById('automation-drawer')?.hidden === true);
  await page.click('#nav-triggers');
  await page.waitForSelector(`#trg-list .trg-item[data-id="${created.id}"]`, { timeout: 8_000 });
  await page.waitForFunction(
    (id) =>
      (document.querySelector(`#trg-list .trg-item[data-id="${id}"]`)?.innerText || '').includes(
        '需重新授权',
      ),
    created.id,
    { timeout: 8_000 },
  );
  assert.match(await page.locator('#trg-list').innerText(), /模板已产生新版本/);
  await page
    .locator(`#trg-list .trg-item[data-id="${created.id}"]`)
    .locator('xpath=..')
    .locator('[data-action="toggle"]')
    .click();
  await page.waitForFunction(
    (id) => {
      const text = document.querySelector(`#trg-list .trg-item[data-id="${id}"]`)?.innerText || '';
      return text.includes('已启用') && !text.includes('需重新授权');
    },
    created.id,
    { timeout: 8_000 },
  );
  const reauthorized = ready.triggers.get(created.id);
  assert.equal(reauthorized.enabled, true);
  assert.equal(reauthorized.workflowVersion, 2, '重新授权绑定当前版本');
  assert.ok(reauthorized.workflowFingerprint);

  // 删除：内联确认（无模态），先取消再确认
  const delRow = page.locator(`#trg-list .trg-item[data-id="${file.trigger.id}"]`).locator('xpath=..');
  await delRow.locator('.trg-more-btn').click();
  await delRow.locator('.trg-row-menu [data-action="delete"]').click();
  await page.waitForSelector(
    `#trg-list .trg-item[data-id="${file.trigger.id}"] ~ * .trg-inline-confirm, #trg-list .trg-inline-confirm`,
  );
  assert.equal(await page.locator('dialog[open]').count(), 0, '删除确认内联无模态');
  await page.click('#trg-list [data-action="delete-cancel"]');
  await page.waitForFunction(() => !document.querySelector('#trg-list .trg-inline-confirm'));
  assert.ok(ready.triggers.get(file.trigger.id), '取消不删除');
  await delRow.locator('.trg-more-btn').click();
  await delRow.locator('.trg-row-menu [data-action="delete"]').click();
  await page.click('#trg-list [data-action="delete-confirm"]');
  await page.waitForFunction(
    (id) => !document.querySelector(`#trg-list .trg-item[data-id="${id}"]`),
    file.trigger.id,
    { timeout: 8_000 },
  );
  assert.equal(ready.triggers.get(file.trigger.id), null);

  // API 授权边界：fullAccess 禁止 409、非法 sandbox 400、GitHub 400、无确认 400
  const base = {
    name: '越权测试',
    workflowId: ready.workflows.list()[0].id,
    type: 'manual',
    confirm: true,
  };
  const full = await apiJson(ready, 'POST', '/api/automations', { ...base, fullAccess: true });
  assert.equal(full.status, 409);
  const badSandbox = await apiJson(ready, 'POST', '/api/automations', {
    ...base,
    permissions: { sandboxMode: 'loose' },
  });
  assert.equal(badSandbox.status, 400);
  const github = await apiJson(ready, 'POST', '/api/automations', { ...base, type: 'github' });
  assert.equal(github.status, 400);
  const noConfirm = await apiJson(ready, 'POST', '/api/automations', { ...base, confirm: false });
  assert.equal(noConfirm.status, 400);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});
