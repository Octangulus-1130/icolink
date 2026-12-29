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

import { apiJson, boot, openPage } from './f3-helpers.mjs';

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

  // 计划卡添加 trigger 节点（风险内联确认）
  await page.click('#plan-card [data-action="add-node"]');
  await page.waitForSelector('#plan-card .plan-pop [data-action="add-trigger"]');
  await page.click('#plan-card .plan-pop [data-action="add-trigger"]');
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

  // 保存自动化：从当前草稿保存（绑定当前版本与指纹；列表出现）
  await page.click('#nav-triggers');
  await page.waitForSelector('#automation-drawer:not([hidden])', { timeout: 5_000 });
  await page.waitForSelector('#trg-from-draft:not([hidden])', { timeout: 5_000 });
  await page.click('#trg-from-draft');
  await page.waitForFunction(
    () => (document.getElementById('trg-form-hint')?.textContent || '').includes('当前草稿'),
    null,
    { timeout: 5_000 },
  );
  await page.fill('#trg-name', '草稿自动化');
  await page.click('#trg-save');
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
  assert.equal(await page.locator('#trg-from-draft').isHidden(), true, '无当前草稿时不显示从草稿保存');

  // 新建自动化：类型选项禁用 GitHub；沙箱仅继承或更严；fullAccess 禁止说明；预算夹紧提示
  await page.click('#trg-new');
  const formInfo = await page.evaluate(() => {
    const type = document.getElementById('trg-type');
    const sandbox = document.getElementById('trg-sandbox');
    return {
      githubDisabled: type?.querySelector('option[value="github"]')?.disabled,
      types: [...(type?.options || [])].map((o) => o.value),
      sandboxOffDisabled: sandbox?.querySelector('option[value="off"]')?.disabled,
      sandboxOptions: [...(sandbox?.options || [])].map((o) => [o.value, o.disabled]),
      note: document.getElementById('trg-auth-note')?.textContent || '',
    };
  });
  assert.equal(formInfo.githubDisabled, true);
  assert.deepEqual(formInfo.types, ['schedule', 'file', 'webhook', 'manual', 'runComplete', 'mcp', 'github']);
  assert.equal(formInfo.sandboxOffDisabled, true, '全局 prefer 时 off 不可选');
  assert.deepEqual(formInfo.sandboxOptions, [
    ['inherit', false],
    ['off', true],
    ['prefer', false],
    ['required', false],
  ]);
  assert.match(formInfo.note, /完全访问|重新授权/);

  await page.fill('#trg-name', '定时巡检自动化');
  await page.selectOption('#trg-type', 'schedule');
  await page.fill('#trg-every', '300');
  await page.fill('#trg-params', 'target=release');
  await page.click('#trg-form details.trg-advanced summary');
  await page.fill('#trg-budget-tokens', '5000');
  await page.fill('#trg-budget-cost', '100');
  await page.waitForFunction(() =>
    (document.getElementById('trg-clamp-note')?.textContent || '').includes('夹紧'),
  );
  const clampText = await page.locator('#trg-clamp-note').innerText();
  assert.match(clampText, /Token 上限/);
  assert.match(clampText, /费用上限/);
  await page.selectOption('#trg-sandbox', 'required');
  await page.click('#trg-save');
  await page.waitForSelector('#trg-list .trg-item', { timeout: 8_000 });
  const created = ready.triggers.all().find((item) => item.name === '定时巡检自动化');
  assert.ok(created, '已创建自动化');
  assert.equal(created.budget.limits.maxTokens, 1000, '预算被全局上限夹紧');
  assert.equal(created.budget.limits.maxCostUsd, 5, '预算被全局上限夹紧');
  assert.equal(created.permissions.fullAccess, false);
  assert.equal(created.permissions.sandboxMode, 'required');
  assert.equal(created.workflowVersion, 1);
  assert.ok(created.workflowFingerprint);

  const row = page.locator(`#trg-list .trg-item[data-id="${created.id}"]`);
  const rowText = await row.innerText();
  assert.match(rowText, /定时巡检自动化/);
  assert.match(rowText, /定时/);
  assert.match(rowText, /已启用/);
  assert.match(rowText, /绑定 v1/);

  // 口令只写不回显：新建 webhook 自动化
  await page.click('#trg-new');
  await page.fill('#trg-name', '外部事件自动化');
  await page.selectOption('#trg-type', 'webhook');
  await page.waitForSelector('#trg-secret-field:not([hidden])');
  await page.fill('#trg-secret', 'sup3r-secret-value');
  await page.click('#trg-save');
  await page.waitForFunction(() => document.querySelectorAll('#trg-list .trg-item').length === 2, null, {
    timeout: 8_000,
  });
  const webhook = ready.triggers.all().find((item) => item.name === '外部事件自动化');
  assert.ok(webhook);
  assert.equal(webhook.secret, 'sup3r-secret-value');
  const listText = await page.locator('#trg-list').innerText();
  assert.equal(listText.includes('sup3r-secret-value'), false, '列表不回显口令');
  assert.match(listText, /口令已配置/);
  await page.locator(`#trg-list .trg-item[data-id="${webhook.id}"]`).click();
  await page.waitForFunction(() => document.getElementById('trg-name')?.value === '外部事件自动化');
  assert.equal(await page.inputValue('#trg-secret'), '', '编辑时口令输入框为空');
  assert.match(await page.locator('#trg-secret-state').innerText(), /已设置口令/);

  // 未保存守卫：行内「运行历史」也不能绕过确认悄悄丢掉当前编辑
  await page.fill('#trg-name', '未保存-临时名称');
  const otherRow = page.locator(`#trg-list .trg-item[data-id="${created.id}"]`).locator('xpath=..');
  await otherRow.locator('[data-action="history"]').click();
  await page.waitForSelector('#unsaved-dialog[open]', { timeout: 5_000 });
  await page.click('#unsaved-cancel');
  await page.waitForFunction(() => !document.querySelector('#unsaved-dialog')?.open);
  assert.equal(await page.inputValue('#trg-name'), '未保存-临时名称');
  assert.equal(await page.locator('#trg-history').isHidden(), true);
  await page.click('#trg-revert');
  await page.waitForFunction(() => document.getElementById('trg-name')?.value === '外部事件自动化');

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
  await schedRow.locator('[data-action="history"]').click();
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
  await delRow.locator('[data-action="delete"]').click();
  await page.waitForSelector(
    `#trg-list .trg-item[data-id="${file.trigger.id}"] ~ * .trg-inline-confirm, #trg-list .trg-inline-confirm`,
  );
  assert.equal(await page.locator('dialog[open]').count(), 0, '删除确认内联无模态');
  await page.click('#trg-list [data-action="delete-cancel"]');
  await page.waitForFunction(() => !document.querySelector('#trg-list .trg-inline-confirm'));
  assert.ok(ready.triggers.get(file.trigger.id), '取消不删除');
  await delRow.locator('[data-action="delete"]').click();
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
