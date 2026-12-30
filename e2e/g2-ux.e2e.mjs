/* G2 E2E：知识库清爽化 / 自动化打磨 / 本次完全访问单次入口；全部受控假数据，不耗真实额度。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { apiJson, boot, createTrigger, openPage, seedRun } from './f3-helpers.mjs';

async function pickAllHarnesses(page) {
  const btn = page.locator('#harness-picker-btn');
  if (!(await btn.count())) return;
  await btn.click();
  await page.waitForSelector('#harness-popover:not([hidden])', { timeout: 10_000 });
  const boxes = page.locator('#harness-list .harness input[type="checkbox"]');
  for (let i = 0; i < (await boxes.count()); i += 1) {
    if (!(await boxes.nth(i).isChecked())) await boxes.nth(i).check();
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

function makeKnowledgeRoute(runId, state) {
  const base = {
    verification: 'pending',
    stage: 'draft',
    status: 'open',
    conflictState: 'none',
    conflictsWith: [],
    supersedes: [],
    relatesTo: [],
    resolution: null,
    authorRole: 'maker',
    sourceHarness: 'workbuddy',
    createdAt: '2026-12-27T08:00:00.000Z',
    updatedAt: '2026-12-27T08:30:00.000Z',
    origin: { runId, runTitle: '历史发布运行', workspace: 'D:/Work/Demo' },
    evidence: [{ kind: 'file', ref: 'src/release.js', range: '1-20', note: '发布脚本' }],
  };
  state.entries = [
    {
      ...base,
      id: 'knowledge-g2-001',
      type: 'claim',
      kind: 'claim',
      content: '发布前需要跑完回归测试。',
      conflictState: 'open',
      conflictsWith: ['knowledge-g2-002'],
    },
    {
      ...base,
      id: 'knowledge-g2-002',
      type: 'decision',
      kind: 'decision',
      status: 'resolved',
      stage: 'confirmed',
      verification: 'verified',
      conflictState: 'none',
      conflictsWith: [],
      content:
        '发布流程必须保留人工复核与回滚窗口；' +
        '在自动发布前先完成回归、灰度、监控与值守确认，并把每一步的证据写入黑板便于追溯。'.repeat(5),
    },
  ];
  return async (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON() || {};
      state.posts.push(body);
      const entry = state.entries.find((item) => item.id === body.id);
      if (!entry)
        return route.fulfill({ status: 404, json: { error: '不存在', code: 'knowledge_entry_missing' } });
      if (body.action === 'confirm') entry.stage = 'confirmed';
      else if (body.action === 'draft') entry.stage = 'draft';
      else if (body.action === 'verify') entry.verification = 'verified';
      else if (body.action === 'dispute') entry.verification = 'disputed';
      else if (body.action === 'resolve') {
        entry.conflictState = 'resolved';
        entry.status = 'resolved';
      } else if (body.action === 'close') entry.status = 'resolved';
      else if (body.action === 'supersede') entry.status = 'superseded';
      else if (body.action === 'edit') entry.content = body.content;
      return route.fulfill({ status: 200, json: { entry } });
    }
    state.gets.push(url.search);
    return route.fulfill({
      status: 200,
      json: {
        entries: state.entries,
        total: state.entries.length,
        scanned: state.entries.length,
        nextCursor: '',
      },
    });
  };
}

test('G2.1 知识库清爽视图：主内容+单个轻标签+人话来源，依据/更多/筛选默认折叠且六动作可用', async (t) => {
  const ready = await boot(t);
  const run = seedRun(ready.store, ready.dir, { title: '历史发布运行' });
  ready.store.finishRun(run.id, 'COMPLETED', '', 'ok');
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  const state = { entries: [], gets: [], posts: [] };
  await page.route(/\/api\/knowledge\?/, makeKnowledgeRoute(run.id, state));
  await page.route(`**/api/runs/${run.id}/knowledge`, makeKnowledgeRoute(run.id, state));
  await page.click('#knowledge-btn');
  await page.waitForSelector('#knowledge-drawer:not([hidden])', { timeout: 10_000 });
  await page.waitForSelector('#knowledge-list .knowledge-row', { timeout: 10_000 });

  const initial = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('#knowledge-list .knowledge-row')];
    const first = rows[0];
    const visible = (el) => el && !el.hidden && el.getClientRects().length > 0;
    return {
      rowCount: rows.length,
      firstText: first?.innerText || '',
      headTags: first?.querySelectorAll(
        '.knowledge-head .knowledge-tag, .knowledge-head .knowledge-conflict-badge',
      ).length,
      conflict: first?.querySelector('.knowledge-conflict-badge')?.textContent || '',
      meta: first?.querySelector('.knowledge-meta')?.textContent || '',
      detailsOpen: first?.querySelector('.knowledge-details')?.open,
      evidenceVisible: visible(first?.querySelector('.knowledge-evidence')),
      primary: first?.querySelectorAll('.knowledge-actions > .knowledge-primary').length,
      visibleActions: [...(first?.querySelectorAll('.knowledge-actions button') || [])]
        .filter(visible)
        .map((b) => b.textContent.trim()),
      moreHidden: first?.querySelector('.knowledge-more-menu')?.hidden,
      longToggle: (() => {
        const toggle = rows[1]?.querySelector('.knowledge-content-toggle');
        return Boolean(toggle && !toggle.hidden && toggle.getClientRects().length > 0);
      })(),
      popHidden: document.getElementById('knowledge-advanced-pop')?.hidden === true,
      scopeVisible: Boolean(document.querySelector('#knowledge-scope')?.offsetParent),
      typeVisible: Boolean(document.querySelector('#knowledge-type')?.offsetParent),
      filterRowOld: Boolean(document.querySelector('.knowledge-filter-row')),
      modal: document.querySelectorAll('dialog[open]').length,
    };
  });
  assert.equal(initial.rowCount, 2);
  assert.equal(initial.firstText.includes(run.id), false, '默认层不显示 run_id');
  assert.equal(initial.firstText.includes('workbuddy'), false, '默认层不显示内部小写 id');
  assert.match(initial.meta, /来自 WorkBuddy/, '来源人话用 roster 显示名');
  assert.equal(initial.headTags, 1, '默认最多一个轻标签');
  assert.equal(initial.conflict, '未决冲突');
  assert.equal(initial.detailsOpen, false, '依据与来源默认折叠');
  assert.equal(initial.evidenceVisible, false, '原始 citation 默认不可见');
  assert.equal(initial.primary, 1, '默认只露一个主操作');
  assert.deepEqual(initial.visibleActions, ['确认条目', '更多 ⋯'], '默认只露主操作 + 更多');
  assert.equal(initial.moreHidden, true);
  assert.equal(initial.longToggle, true, '长文有展开全文折叠');
  assert.equal(initial.popHidden, true, '筛选 popover 默认收起');
  assert.equal(initial.scopeVisible || initial.typeVisible, false, '范围/类型默认收进筛选入口');
  assert.equal(initial.filterRowOld, false, '不再有一排大下拉 + 筛选按钮');
  assert.equal(initial.modal, 0);

  // 展开依据与来源：证据安全纯文本 + 打开来源运行；长文展开
  await page.click('#knowledge-list .knowledge-row .knowledge-details summary');
  const details = await page.evaluate(() => {
    const row = document.querySelector('#knowledge-list .knowledge-row');
    return {
      open: row?.querySelector('.knowledge-details')?.open === true,
      evidenceVisible: Boolean(row?.querySelector('.knowledge-evidence')?.getClientRects().length),
      evidence: row?.querySelector('.knowledge-evidence')?.innerText || '',
      openRun: row?.querySelector('.knowledge-foot button')?.textContent || '',
    };
  });
  assert.equal(details.open, true);
  assert.equal(details.evidenceVisible, true);
  assert.match(details.evidence, /src\/release\.js/);
  assert.equal(details.openRun, '打开来源运行');
  await page.click('#knowledge-list .knowledge-row:nth-child(2) .knowledge-content-toggle');
  assert.equal(
    await page.evaluate(() =>
      document
        .querySelector('#knowledge-list .knowledge-row:nth-child(2)')
        ?.classList.contains('is-content-expanded'),
    ),
    true,
  );

  // 更多菜单收纳其余动作；确认条目 → 行内即时更新（不重新 GET 列表）
  const getsBefore = state.gets.length;
  await page.click('#knowledge-list .knowledge-row .knowledge-more-btn');
  await page.waitForSelector('#knowledge-list .knowledge-more-menu:not([hidden])', { timeout: 5_000 });
  const menu = await page
    .locator('#knowledge-list .knowledge-row .knowledge-more-menu')
    .locator('.trg-menu-item, .knowledge-menu-item')
    .allInnerTexts();
  for (const label of ['标为已验证', '存疑', '解决冲突', '关闭条目', '作废条目', '改判']) {
    assert.ok(menu.includes(label), `更多菜单应保留动作：${label}`);
  }
  await page.keyboard.press('Escape');
  await page.locator('#knowledge-list .knowledge-row .knowledge-primary').first().click();
  await page.waitForFunction(
    () =>
      (
        document.querySelector('#knowledge-list .knowledge-row .knowledge-row-feedback')?.textContent || ''
      ).includes('已更新'),
    null,
    { timeout: 5000 },
  );
  assert.equal(state.posts.at(-1).action, 'confirm');
  assert.equal(state.gets.length, getsBefore, '操作成功后不重复请求列表');

  // 更多 → 解决冲突：行内状态即时变为已裁决
  await page.click('#knowledge-list .knowledge-row .knowledge-more-btn');
  await page
    .locator('#knowledge-list .knowledge-more-menu:not([hidden]) .knowledge-menu-item', {
      hasText: '解决冲突',
    })
    .click();
  await page.waitForSelector('#knowledge-list .knowledge-row.knowledge-conflict-resolved', { timeout: 5000 });
  assert.equal(state.posts.at(-1).action, 'resolve');

  // 更多 → 改判：内联编辑保存
  await page.click('#knowledge-list .knowledge-row .knowledge-more-btn');
  await page
    .locator('#knowledge-list .knowledge-more-menu:not([hidden]) .knowledge-menu-item', { hasText: '改判' })
    .click();
  await page.waitForSelector('#knowledge-list .knowledge-edit:not([hidden]) textarea', { timeout: 5000 });
  await page.fill('#knowledge-list .knowledge-edit textarea', '改判后的知识内容');
  await page.click('#knowledge-list .knowledge-edit .btn-primary');
  await page.waitForFunction(
    () =>
      (
        document.querySelector('#knowledge-list .knowledge-row .knowledge-content')?.textContent || ''
      ).includes('改判后的知识内容'),
    null,
    { timeout: 5000 },
  );
  assert.equal(state.posts.at(-1).action, 'edit');
  assert.equal(state.posts.at(-1).content, '改判后的知识内容');
  assert.match(
    await page.locator('#knowledge-list .knowledge-row .knowledge-content').first().innerText(),
    /改判后的知识内容/,
  );

  // 筛选：单个入口 popover 内 范围/类型/状态，更多筛选默认折叠；参数仍传后端
  await page.click('#knowledge-advanced-toggle');
  await page.waitForSelector('#knowledge-advanced-pop:not([hidden])', { timeout: 5000 });
  const filterUi = await page.evaluate(() => {
    const vis = (sel) => Boolean(document.querySelector(sel)?.offsetParent);
    return {
      scope: vis('#knowledge-scope'),
      type: vis('#knowledge-type'),
      status: vis('#knowledge-status'),
      kind: vis('#knowledge-kind'),
      moreOpen: document.querySelector('.knowledge-adv-more')?.open === true,
    };
  });
  assert.deepEqual(
    {
      scope: filterUi.scope,
      type: filterUi.type,
      status: filterUi.status,
      kind: filterUi.kind,
      moreOpen: filterUi.moreOpen,
    },
    { scope: true, type: true, status: true, kind: false, moreOpen: false },
  );
  await page.click('.knowledge-adv-more summary');
  assert.equal(await page.locator('#knowledge-kind').isVisible(), true);
  await page.selectOption('#knowledge-type', 'decision');
  await page.waitForTimeout(200);
  assert.ok(state.gets.at(-1).includes('type=decision'));
  await page.selectOption('#knowledge-status', 'open');
  await page.waitForTimeout(200);
  assert.ok(state.gets.at(-1).includes('status=open'));
  assert.equal(await page.locator('#knowledge-advanced-dot').isVisible(), true, '筛选生效有状态点');
  await page.click('#knowledge-advanced-clear');
  await page.waitForTimeout(200);
  assert.equal(state.gets.at(-1).includes('type='), false, '清除筛选清掉类型参数');
  await page.click('#knowledge-advanced-done');
  assert.equal(await page.locator('#knowledge-advanced-pop').isVisible(), false);
  assert.equal(await page.locator('dialog[open]').count(), 0);
  assert.deepEqual(errors, [], `页面不应有未捕获异常：${errors.join('\n')}`);
});

test('G2.1 知识正文约 110 字在 390 窄屏被截断时仍有「展开全文」，不会截没主内容', async (t) => {
  const ready = await boot(t);
  const run = seedRun(ready.store, ready.dir, { title: '窄屏知识运行' });
  ready.store.finishRun(run.id, 'COMPLETED', '', 'ok');
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await page.setViewportSize({ width: 390, height: 844 });
  const state = { entries: [], gets: [], posts: [] };
  await page.route(/\/api\/knowledge\?/, makeKnowledgeRoute(run.id, state));
  await page.route(`**/api/runs/${run.id}/knowledge`, makeKnowledgeRoute(run.id, state));
  // 101–140 字区间：旧阈值（>140）不显示按钮但 CSS 4 行会截断。
  const medium =
    '发布前先确认回归通过，再检查灰度与回滚窗口，并把每一步证据写入黑板，方便后续追溯与复核。'.repeat(3);
  assert.ok(medium.length > 100 && medium.length <= 140, `夹具长度 ${medium.length}`);
  state.entries = [{ ...state.entries[0], content: medium, conflictState: 'none', conflictsWith: [] }];
  await page.click('#knowledge-btn');
  await page.waitForSelector('#knowledge-drawer:not([hidden])', { timeout: 10_000 });
  await page.waitForSelector('#knowledge-list .knowledge-row', { timeout: 10_000 });
  const measure = await page.evaluate(() => {
    const row = document.querySelector('#knowledge-list .knowledge-row');
    const content = row?.querySelector('.knowledge-content');
    const toggle = row?.querySelector('.knowledge-content-toggle');
    const visible = (el) => Boolean(el && !el.hidden && el.getClientRects().length > 0);
    return {
      clamped: Boolean(content && content.scrollHeight > content.clientHeight + 1),
      toggleVisible: visible(toggle),
    };
  });
  assert.equal(measure.clamped, true, '390 窄屏下 4 行确实溢出');
  assert.equal(measure.toggleVisible, true, '溢出时必须出现展开全文入口');
  await page.click('#knowledge-list .knowledge-content-toggle');
  assert.equal(
    await page.evaluate(() =>
      document.querySelector('#knowledge-list .knowledge-row')?.classList.contains('is-content-expanded'),
    ),
    true,
  );
  assert.deepEqual(errors, [], `页面不应有未捕获异常：${errors.join('\n')}`);
});

test('G2.2 自动化打磨：行内唯一操作+更多菜单、高级设置默认折叠、设为自动化人话表单', async (t) => {
  const ready = await boot(t);
  const created = createTrigger(ready, {
    name: '每半小时巡检',
    type: 'schedule',
    enabled: true,
    schedule: { everySec: 1800 },
    params: { target: 'release' },
    permissions: { fullAccess: false, sandboxMode: 'inherit' },
  });
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await page.click('#nav-triggers');
  await page.waitForSelector(`#trg-list .trg-item[data-id="${created.id}"]`, { timeout: 10_000 });
  const row = page.locator(`#trg-list .trg-item[data-id="${created.id}"]`).locator('xpath=..');
  const rowState = await page.evaluate((id) => {
    const item = document.querySelector(`#trg-list .trg-item[data-id="${id}"]`);
    const li = item?.closest('li');
    return {
      text: item?.innerText || '',
      drawerText: document.getElementById('automation-drawer')?.innerText || '',
      acts: li?.querySelectorAll('.trg-row-actions .trg-act').length || 0,
      directDelete: li?.querySelectorAll('.trg-row-actions [data-action="delete"]').length || 0,
      menuHidden: li?.querySelector('.trg-row-menu')?.hidden === true,
      modal: document.querySelectorAll('dialog[open]').length,
      editorHidden: document.getElementById('trg-form')?.hidden === true,
    };
  }, created.id);
  assert.match(rowState.text, /每半小时巡检/);
  assert.match(rowState.text, /每 30 分钟/);
  assert.match(rowState.text, /已启用/);
  assert.equal(rowState.drawerText.includes('触发器'), false, '自动化总览不出现触发器字样');
  assert.equal(rowState.drawerText.includes('绑定 v'), false, '列表不暴露技术版本号');
  assert.equal(rowState.acts, 3, '每行只保留立即运行/暂停启用/更多 3 个紧凑操作');
  assert.equal(rowState.directDelete, 0, '删除收进更多菜单，不在行内重复');
  assert.equal(rowState.menuHidden, true);
  assert.equal(rowState.modal, 0);
  assert.equal(rowState.editorHidden, true);

  // 更多菜单：编辑/运行历史/删除；点击编辑打开编辑器，高级设置默认折叠
  await row.locator('.trg-more-btn').click();
  await page.waitForSelector('#trg-list .trg-row-menu:not([hidden])', { timeout: 5000 });
  const menuItems = await page
    .locator('#trg-list .trg-row-menu:not([hidden]) .trg-menu-item')
    .allInnerTexts();
  assert.deepEqual(menuItems, ['编辑', '运行历史', '删除']);
  await page.locator('#trg-list .trg-row-menu:not([hidden]) .trg-menu-item', { hasText: '编辑' }).click();
  await page.waitForSelector('#trg-form:not([hidden])', { timeout: 10_000 });
  const editor = await page.evaluate(() => {
    const form = document.getElementById('trg-form');
    const basic = {
      name: Boolean(document.querySelector('#trg-name')?.offsetParent),
      type: Boolean(document.querySelector('#trg-type')?.offsetParent),
      every: Boolean(document.querySelector('#trg-every')?.offsetParent),
      everyLabel: document.querySelector('#trg-every-field span')?.textContent || '',
      everyValue: document.getElementById('trg-every')?.value || '',
    };
    const adv = document.getElementById('trg-advanced');
    const text = form?.innerText || '';
    return {
      basic,
      advOpen: adv?.open === true,
      sandboxVisible: Boolean(document.querySelector('#trg-sandbox')?.offsetParent),
      paramsVisible: Boolean(document.querySelector('#trg-params')?.offsetParent),
      advSummary: adv?.querySelector('summary')?.innerText || '',
      text,
      modal: document.querySelectorAll('dialog[open]').length,
    };
  });
  assert.deepEqual(editor.basic, {
    name: true,
    type: true,
    every: true,
    everyLabel: '每隔多少分钟',
    everyValue: '30',
  });
  assert.equal(editor.advOpen, false, '高级设置默认折叠');
  assert.equal(editor.sandboxVisible || editor.paramsVisible, false, '沙箱/执行参数默认不露出');
  assert.match(editor.advSummary, /高级设置/);
  assert.equal(editor.text.includes('sandboxMode'), false);
  assert.equal(editor.text.includes('fingerprint'), false);
  assert.equal(/指纹/.test(editor.text), false, '默认层不暴露指纹术语');
  assert.equal(editor.modal, 0);
  await page.click('#trg-advanced summary');
  const advOpen = await page.evaluate(() => {
    const group = document.querySelector('#trg-advanced')?.innerText || '';
    return {
      sandbox: Boolean(document.querySelector('#trg-sandbox')?.offsetParent),
      params: Boolean(document.querySelector('#trg-params')?.offsetParent),
      labels: [...document.querySelectorAll('#trg-advanced .trg-grid .field > span')].map(
        (el) => el.textContent,
      ),
      group,
    };
  });
  assert.equal(advOpen.sandbox && advOpen.params, true);
  for (const human of [
    '沙箱策略',
    '两次运行最少间隔（秒）',
    '一小时最多自动运行几次',
    '一次运行最长多久（分钟）',
    '模板版本',
  ]) {
    assert.ok(advOpen.labels.includes(human), `高级设置人话标签：${human}`);
  }
  assert.equal(advOpen.labels.includes('沙箱模式'), false, '不暴露内部字段名');
  assert.equal(advOpen.labels.includes('执行限制'), false);

  // 行内更多 → 运行历史（无 run_id 技术串）
  await row.locator('.trg-more-btn').click();
  await page.locator('#trg-list .trg-row-menu:not([hidden]) .trg-menu-item', { hasText: '运行历史' }).click();
  await page.waitForSelector('#trg-history:not([hidden])', { timeout: 5000 });
  const historyText = await page.locator('#trg-history').innerText();
  assert.equal(/run_[A-Za-z0-9_-]{4,}/.test(historyText), false, '运行历史不暴露 run_id');

  // 口令只写不回显
  const webhook = createTrigger(ready, {
    name: '外部事件自动化',
    type: 'webhook',
    enabled: true,
    secret: 'super-secret-value',
    permissions: { fullAccess: false, sandboxMode: 'inherit' },
  });
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.getElementById('automation-drawer')?.hidden === true);
  await page.click('#nav-triggers');
  await page.waitForSelector(`#trg-list .trg-item[data-id="${webhook.id}"]`, { timeout: 8000 });
  await page.locator(`#trg-list .trg-item[data-id="${webhook.id}"]`).click();
  await page.waitForSelector('#trg-form:not([hidden])', { timeout: 8000 });
  assert.equal(await page.locator('#trg-secret').inputValue(), '', '编辑时不回显口令');
  assert.match(await page.locator('#trg-secret-state').innerText(), /已设置口令/);
  assert.equal((await page.locator('#automation-drawer').innerText()).includes('super-secret-value'), false);

  // 计划卡 更多 → 设为自动化：人话 2-3 项，保存后总览可见
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.getElementById('automation-drawer')?.hidden === true);
  await pickAllHarnesses(page);
  await sendPrompt(page, '写一份简短说明');
  await page.click('#plan-card [data-action="toggle-more"]');
  await page.click('#plan-card [data-action="open-automation"]');
  await page.waitForSelector('#plan-card .plan-inline-panel [data-auto-field="name"]');
  const autoPanel = await page.locator('#plan-card .plan-inline-panel').innerText();
  assert.ok(autoPanel.includes('名称') && autoPanel.includes('何时自动运行'));
  assert.equal(autoPanel.includes('触发器'), false);
  assert.equal(/hash|sandboxMode|指纹/.test(autoPanel), false);
  await page.fill('#plan-card .plan-inline-panel [data-auto-field="name"]', '新自动化');
  await page.selectOption('#plan-card .plan-inline-panel [data-auto-field="type"]', 'schedule');
  await page.fill('#plan-card .plan-inline-panel [data-auto-field="everyMin"]', '15');
  await page.click('#plan-card [data-action="save-automation"]');
  await page.waitForFunction(
    () =>
      (document.querySelector('#plan-card .plan-static-note')?.textContent || '').includes(
        '已保存到自动化总览',
      ),
    null,
    { timeout: 10_000 },
  );
  await page.click('#nav-triggers');
  await page.waitForFunction(
    () => (document.getElementById('trg-list')?.innerText || '').includes('新自动化'),
    null,
    { timeout: 10_000 },
  );
  const listText = await page.locator('#trg-list').innerText();
  assert.match(listText, /每 15 分钟/);
  assert.equal(listText.includes('触发器'), false);
  assert.deepEqual(errors, [], `页面不应有未捕获异常：${errors.join('\n')}`);
});

test('G2.3 本次完全访问：全局关无入口/API 拒绝；开启后单次确认→计划卡可见→只跑本次→复位/取消/不继承', async (t) => {
  const ready = await boot(t, { settings: { allowFullAccess: false } });
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  const denied = await apiJson(ready, 'POST', '/api/threads', {
    prompt: '全局关闭仍申请完全访问',
    harnessIds: ['workbuddy'],
    cwd: ready.dir,
    workspace: ready.dir,
    fullAccess: true,
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, 'full_access_disabled');
  const off = await page.evaluate(() => ({
    wrapHidden: document.getElementById('full-access-toggle-wrap')?.hidden === true,
    toggleVisible: Boolean(document.getElementById('full-access-toggle')?.offsetParent),
    noteHidden: document.getElementById('full-access-note')?.hidden === true,
  }));
  assert.equal(off.wrapHidden || !off.toggleVisible, true, '全局关闭时输入区不暴露完全访问入口');
  assert.equal(off.noteHidden, true);

  // 打开全局允许开关后刷新：输入区出现单次入口
  ready.core.config.updateSettings({ allowFullAccess: true });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#window:not([hidden])', { timeout: 10_000 });
  await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });
  await pickAllHarnesses(page);
  assert.equal(await page.locator('#full-access-toggle').isVisible(), true);
  await page.check('#full-access-toggle');
  const checked = await page.evaluate(() => ({
    noteVisible: Boolean(document.getElementById('full-access-note')?.offsetParent),
    note: document.getElementById('full-access-note')?.textContent || '',
    label: document.getElementById('send-label')?.textContent || '',
    modal: document.querySelectorAll('dialog[open]').length,
  }));
  assert.equal(checked.noteVisible, true, '勾选后输入区内联风险提示');
  assert.match(checked.note, /仅本次有效/);
  assert.equal(checked.label, '确认以完全访问发送', '发送按钮变为明确确认文案');
  assert.equal(checked.modal, 0, '完全访问确认不弹模态');

  await page.fill('#prompt', '检查这台机器');
  await page.click('#send-btn');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 15_000 });
  const afterSend = await page.evaluate(() => ({
    banner: document.querySelector('#plan-card .plan-full-access')?.innerText || '',
    bannerVisible: Boolean(document.querySelector('#plan-card .plan-full-access')?.offsetParent),
    toggleChecked: document.getElementById('full-access-toggle')?.checked === true,
    noteHidden: document.getElementById('full-access-note')?.hidden === true,
    label: document.getElementById('send-label')?.textContent || '',
    clearBtn: Boolean(document.querySelector('#plan-card [data-action="clear-full-access"]')),
  }));
  assert.equal(afterSend.bannerVisible, true, '计划卡可见提示本次完全访问');
  assert.match(afterSend.banner, /本次完全访问/);
  assert.match(afterSend.banner, /绕过工作目录范围与沙箱/);
  assert.equal(afterSend.clearBtn, true, '确认运行前可取消完全访问');
  assert.equal(afterSend.toggleChecked, false, '发送后单次开关自动复位');
  assert.equal(afterSend.noteHidden, true);
  assert.equal(afterSend.label, '发送');
  const draftId = await page.locator('#plan-card').getAttribute('data-draft-id');
  const draftInfo = await apiJson(ready, 'GET', `/api/drafts/${draftId}`);
  assert.equal(draftInfo.body.draft.permissions.fullAccess, true, '草稿携带本次完全访问意图');
  assert.equal(ready.calls.starts.length, 0, '确认前不创建运行');

  // 确认并运行 → run 记录 fullAccess（旧沙箱语义沿用）
  await page.click('#plan-card [data-action="confirm-run"]');
  await page.waitForFunction(() => document.getElementById('stop-btn')?.hidden === true, null, {
    timeout: 10_000,
  });
  assert.equal(ready.calls.starts.length, 1);
  assert.equal(ready.calls.starts[0].fullAccess, true);
  assert.equal(ready.calls.starts[0].acknowledgeFullAccess, true);
  const fullRun = ready.store.get(ready.calls.starts[0].runId);
  assert.equal(fullRun.permission.mode, 'full', '运行记录标记完全访问');

  // 取消完全访问：计划卡取消后确认运行不带 fullAccess
  assert.equal(await page.locator('#full-access-toggle').isVisible(), true);
  await page.check('#full-access-toggle');
  await page.fill('#prompt', '再来一次普通检查');
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
  await page.click('#send-btn');
  await page.waitForSelector('#plan-card .plan-full-access', { timeout: 15_000 });
  await page.click('#plan-card [data-action="clear-full-access"]');
  await page.waitForFunction(() => !document.querySelector('#plan-card .plan-full-access'), null, {
    timeout: 8000,
  });
  const cleared = await apiJson(
    ready,
    'GET',
    `/api/drafts/${await page.locator('#plan-card').getAttribute('data-draft-id')}`,
  );
  assert.equal(cleared.body.draft.permissions.fullAccess, false);
  await page.click('#plan-card [data-action="confirm-run"]');
  await page.waitForFunction(() => document.getElementById('stop-btn')?.hidden === true, null, {
    timeout: 10_000,
  });
  assert.equal(ready.calls.starts.length, 2);
  assert.equal(ready.calls.starts[1].fullAccess, false, '取消后运行不带完全访问');
  assert.notEqual(ready.store.get(ready.calls.starts[1].runId).permission.mode, 'full');

  // 普通草稿直传 fullAccess 被拒；续规划/追问不继承
  const plain = await apiJson(ready, 'POST', '/api/threads', {
    prompt: '普通任务',
    harnessIds: ['workbuddy'],
    cwd: ready.dir,
    workspace: ready.dir,
  });
  const escalate = await apiJson(ready, 'POST', `/api/drafts/${plain.body.draft.id}/run`, {
    confirmedRevision: plain.body.draft.revision,
    confirm: true,
    fullAccess: true,
    acknowledgeFullAccess: true,
  });
  assert.equal(escalate.status, 400);
  assert.equal(escalate.body.code, 'full_access_not_requested');
  const running = seedRun(ready.store, ready.dir, {
    title: '追问不继承',
    state: 'RUNNING',
    graph: {
      tasks: [{ id: 't1', kind: 'agent', title: '步骤', status: 'RUNNING', assignedHarness: 'workbuddy' }],
      ok: false,
    },
  });
  ready.store.updateRun(running.id, { state: 'RUNNING', startedAt: new Date().toISOString() });
  const followup = await apiJson(ready, 'POST', `/api/runs/${running.id}/followup`, {
    instruction: '改成简短结论',
    requestId: 'fu_g2_0001',
    fullAccess: true,
  });
  assert.ok(followup.status === 201 || followup.status === 200, JSON.stringify(followup.body));
  assert.equal(followup.body.draft.permissions.fullAccess, false, '追问/续规划草稿不继承完全访问');
  assert.deepEqual(errors, [], `页面不应有未捕获异常：${errors.join('\n')}`);
});
