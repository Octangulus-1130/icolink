/* eslint-disable max-lines, max-lines-per-function -- R5 验收按清单逐项展开，便于核对每条断言与截图。 */
/**
 * R5 端到端验收：
 * - 自动化总览改为覆盖抽屉（非独立页）：列表/新建/启用/立即运行/测试/删除/空态、narrow/dark、无新 <dialog>；
 * - 知识库改为右侧抽屉：全宽搜索、常用筛选不重叠、高级筛选 popover、有数据/空态、窄屏/暗色；
 * - 工作目录紧凑 popover：已保存目录切换保存后 composer 标签 / Workbench / 侧栏状态 / 持久化立即同步，刷新保持；
 * - 输入区不再有「运行中」胶囊；运行态只保留一个主按钮「停止」替换发送；
 * - 新消息/追问使用当前 cwd（旧运行历史保留原 cwd）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { WorkflowStore } from '../src/workflows/store.js';
import { normalizeTemplate } from '../src/workflows/schema.js';
import { TriggerStore } from '../src/triggers/store.js';
import { TriggerManager } from '../src/triggers/manager.js';
import { validateTrigger } from '../src/triggers/schema.js';

const HARNESSES = ['workbuddy', 'dsh'];
const SHOTS = path.join(process.cwd(), 'e2e', 'shots');

async function launchBrowser() {
  let chromium = null;
  try {
    ({ chromium } = await import('playwright-core'));
  } catch {
    return { browser: null, reason: '没有安装 playwright-core' };
  }
  for (const channel of ['chrome', 'msedge']) {
    try {
      return { browser: await chromium.launch({ channel, headless: true }), reason: '' };
    } catch {
      /* try next channel */
    }
  }
  return { browser: null, reason: '本机没有 Chrome / Edge，跳过浏览器冒烟' };
}

function skipWithoutBrowser(t, reason) {
  if (process.env.ICOLINK_E2E_REQUIRED === '1') assert.fail(`浏览器冒烟是必需的：${reason}`);
  t.skip(reason);
}

function seedWorkflow(dir, name = 'R5 巡检流') {
  const workflows = new WorkflowStore(path.join(dir, 'workflows.json'));
  const result = workflows.create(
    normalizeTemplate({
      name,
      description: 'R5 验收夹具模板。',
      defaults: { harnesses: HARNESSES, mode: 'lead', rounds: 1, synthesize: true },
      graph: {
        tasks: [
          {
            id: 't1',
            kind: 'agent',
            title: '巡检',
            description: '检查项目状态',
            assignedHarness: 'workbuddy',
          },
        ],
      },
    }),
    { harnessIds: HARNESSES },
  );
  if (!result.ok) throw new Error(result.error);
  return workflows;
}

function makeCore(dir, { settings = {}, started = [], onStart = null } = {}) {
  const store = new Store(path.join(dir, 'sessions.json'));
  const workflows = seedWorkflow(dir);
  const triggers = new TriggerStore(path.join(dir, 'triggers.json'));
  let currentSettings = {
    workspaceRoots: [dir],
    sandbox: { mode: 'off' },
    budget: {},
    historyRetentionRuns: 40,
    locale: 'zh',
    ...settings,
  };
  const core = {
    workflows,
    triggers,
    store,
    config: {
      get settings() {
        return currentSettings;
      },
      updateSettings(patch) {
        currentSettings = { ...currentSettings, ...patch };
        return currentSettings;
      },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () =>
        HARNESSES.map((id) => ({ id, name: id, detected: true, authStatus: 'ready', version: '1.0.0' })),
      findHarness: (id) => ({ id, name: id, detected: true, authStatus: 'ready' }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
    },
    projects: {
      get: () => null,
      rootsFor: (_p, roots) => roots || currentSettings.workspaceRoots,
      list: () => [],
    },
    orchestrator: {
      running: false,
      started,
      async start(input) {
        started.push(input);
        if (typeof onStart === 'function') return onStart(input);
        const run = store.createRun({
          prompt: input.prompt || '触发运行',
          mode: input.mode || 'lead',
          cwd: input.cwd || dir,
          workspace: input.workspace || input.cwd || dir,
          harnessIds: input.harnessIds || HARNESSES,
          graph: { ...(input.graph || {}), ok: true, tasks: input.graph?.tasks || [] },
          workflowId: input.workflowId,
          workflowName: input.workflowName,
        });
        store.finishRun(run.id, 'COMPLETED', '', 'ok');
        return store.get(run.id);
      },
      cancel(runId) {
        const run = store.get(runId);
        if (!run) return null;
        store.updateRun(runId, { state: 'CANCELLED', endedAt: new Date().toISOString() });
        return store.get(runId);
      },
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
      knowledgeOf: () => null,
    },
    audit: { status: () => ({ writable: true }), append: () => {}, prune: () => null, retentionDays: 30 },
  };
  core.triggerManager = new TriggerManager({ core, store: triggers });
  return core;
}

function finishedRun(store, dir, overrides = {}) {
  const run = store.createRun({
    prompt: overrides.prompt || 'R5 历史运行',
    mode: 'lead',
    cwd: overrides.cwd || dir,
    workspace: overrides.workspace || overrides.cwd || dir,
    harnessIds: HARNESSES,
    graph: {
      tasks: [{ id: 't1', title: '历史', status: 'COMPLETED', assignedHarness: 'workbuddy' }],
      nodeMap: {},
      truncated: 0,
      ok: true,
      progress: {},
    },
  });
  store.updateRun(run.id, { state: 'RUNNING' });
  store.finishRun(run.id, 'COMPLETED', '', 'ok');
  return store.get(run.id);
}

function makeKnowledgeRoute(counter, runId, state = {}) {
  const entry1 = {
    id: 'knowledge-r5-001',
    type: 'decision',
    kind: 'decision',
    status: 'open',
    content: '发布前必须跑完所有单元测试与 E2E，并在失败时保留完整日志便于追查。',
    stage: 'draft',
    verification: 'pending',
    conflictState: 'open',
    conflictsWith: ['knowledge-r5-002'],
    evidence: [
      { kind: 'file', ref: 'src/release.js', range: 'L12-L18', note: '发布检查' },
      { kind: 'file', ref: 'scripts/test-run.mjs', note: '全量测试入口' },
    ],
    authorRole: 'maker',
    sourceHarness: 'workbuddy',
    createdAt: '2026-12-27T08:00:00.000Z',
    updatedAt: '2026-12-27T08:30:00.000Z',
    origin: { runId, runTitle: '历史运行（旧 cwd）', workspace: 'D:/Work/Demo' },
  };
  const entry2 = {
    ...entry1,
    id: 'knowledge-r5-002',
    type: 'claim',
    kind: 'claim',
    content: '可以跳过回归测试直接发布。',
    conflictState: 'none',
    conflictsWith: [],
  };
  return async (route) => {
    const url = new URL(route.request().url());
    counter.push(url);
    const cursor = url.searchParams.get('cursor');
    if (cursor && state.failCursor) {
      await route.fulfill({ status: 500, json: { error: '服务暂时不可用', code: 'busy' } });
      return;
    }
    const data = cursor
      ? { entries: [entry2], total: 2, scanned: 3, nextCursor: '' }
      : { entries: [entry1], total: 2, scanned: 3, nextCursor: 'cur-r5-2' };
    await route.fulfill({ status: 200, json: data });
  };
}

async function boot(t, options = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-r5-')));
  const dir2 = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-r5b-')));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  });
  const started = [];
  const core = options.core || makeCore(dir, { settings: { workspaceRoots: [dir, dir2] }, started });
  const token = 'e2e-r5-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(async () => {
    await server.close();
  });
  const base = `http://127.0.0.1:${server.port}`;
  const { browser, reason } = await launchBrowser();
  if (!browser) return { skip: reason, dir, dir2, core };
  t.after(async () => {
    await browser.close();
  });
  return { base, token, browser, dir, dir2, core, started };
}

async function shoot(page, name, wait = 380) {
  await page.waitForTimeout(wait);
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

// eslint-disable-next-line complexity -- R5 全流程验收在一个旅程里顺序核对各抽屉/同步/单按钮。
test('R5 自动化总览抽屉 / 知识库抽屉 / 工作目录同步 / 单按钮运行态', async (t) => {
  const ready = await boot(t);
  if (ready.skip) return skipWithoutBrowser(t, ready.skip);
  const { base, token, browser, dir, dir2, core, started } = ready;
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const knowledgeGets = [];
  const knowledgeRouteState = { failCursor: false };
  const historyRun = finishedRun(core.store, dir, { prompt: '历史运行（旧 cwd）' });
  await page.route(
    /\/api\/knowledge\?/,
    makeKnowledgeRoute(knowledgeGets, historyRun.id, knowledgeRouteState),
  );
  const knowledgePosts = [];
  await page.route(`**/api/runs/${historyRun.id}/knowledge`, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    knowledgePosts.push(route.request().postDataJSON());
    await route.fulfill({ status: 200, json: { ok: true } });
  });
  await page.goto(`${base}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });

  // ── 1) 自动化总览：rail 打开低层级抽屉而非独立整页 ─────────────
  assert.equal(await page.locator('#view-triggers').count(), 0, '旧独立触发器整页已删除');
  await page.click('#nav-triggers');
  await page.waitForSelector('#automation-drawer:not([hidden])', { timeout: 5_000 });
  assert.equal(await page.evaluate(() => document.body.dataset.view), 'sessions', '打开总览不换页');
  const drawerMeta = await page.evaluate(() => {
    const drawer = document.getElementById('automation-drawer');
    const r = drawer.getBoundingClientRect();
    return {
      tag: drawer.tagName,
      role: drawer.getAttribute('role'),
      modal: drawer.getAttribute('aria-modal'),
      labelledby: drawer.getAttribute('aria-labelledby'),
      title: document.getElementById('trg-title')?.textContent || '',
      count: document.getElementById('trg-count')?.textContent || '',
      close: Boolean(document.querySelector('#automation-close[aria-label]')),
      width: Math.round(r.width),
      right: Math.round(r.right),
      dialogOpen: document.querySelectorAll('dialog[open]').length,
      overlays: Boolean(
        document.getElementById('automation-overlay') &&
        !document.getElementById('automation-overlay').hidden,
      ),
    };
  });
  assert.deepEqual(
    {
      tag: drawerMeta.tag,
      role: drawerMeta.role,
      modal: drawerMeta.modal,
      labelledby: drawerMeta.labelledby,
      title: drawerMeta.title,
      count: drawerMeta.count,
      close: drawerMeta.close,
      dialogOpen: drawerMeta.dialogOpen,
    },
    {
      tag: 'ASIDE',
      role: 'dialog',
      modal: 'true',
      labelledby: 'trg-title',
      title: '自动化总览',
      count: '0',
      close: true,
      dialogOpen: 0,
    },
    '自动化总览是 aside 抽屉，无新 <dialog>，头部为标题+计数+关闭',
  );
  assert.equal(drawerMeta.right, 1360, '抽屉覆在当前会话右侧');
  assert.ok(drawerMeta.width >= 480 && drawerMeta.width <= 640, `抽屉宽度克制：${drawerMeta.width}`);
  assert.equal(drawerMeta.overlays, true, '使用现有 overlay 遮罩');
  const emptyText = (await page.locator('#trg-note').innerText()).trim();
  assert.equal(emptyText, '还没有自动化，点「新建自动化」创建第一条。', '空态一行简洁');
  assert.equal(await page.locator('#trg-form').isVisible(), true, '紧凑表单子面板可见');

  // 新建自动化（抽屉内紧凑表单，不跳页/不弹模态）
  await page.click('#trg-new');
  await page.waitForFunction(() => document.getElementById('trg-form-title')?.textContent === '新建自动化');
  await page.fill('#trg-name', 'R5 每五分钟巡检');
  await page.selectOption('#trg-type', 'schedule');
  assert.equal(await page.locator('#trg-workflow option').count(), 1);
  await page.fill('#trg-every', '300');
  await page.fill('#trg-params', 'target=release');
  await page.check('#trg-enabled');
  await page.click('#trg-save');
  await page.waitForSelector('#trg-list .trg-item', { timeout: 5_000 });
  assert.equal(await page.locator('#trg-count').innerText(), '1');
  const created = core.triggers.list()[0];
  assert.ok(created, '抽屉内创建触发器中转后端成功');
  assert.equal(created.name, 'R5 每五分钟巡检');
  assert.equal(created.schedule.everySec, 300);
  assert.equal(core.triggers.get(created.id).params.target, 'release');
  assert.equal(await page.locator('#trg-note').isHidden(), true, '有数据后空态隐藏');
  const row = page.locator('#trg-list .trg-row').first();
  assert.equal(await row.locator('.trg-act').count(), 4, '每行紧凑操作：运行/开关/测试/删除');
  for (const action of ['fire', 'toggle', 'test', 'delete']) {
    const button = row.locator(`[data-action="${action}"]`);
    assert.equal(
      await button.getAttribute('aria-label'),
      await button.getAttribute('title'),
      `${action} 有可访问名`,
    );
  }

  // 行内测试（不启动）
  const beforeTest = started.length;
  await row.locator('[data-action="test"]').click();
  await page.waitForSelector('#trg-test-panel:not([hidden])', { timeout: 5_000 });
  assert.equal(started.length, beforeTest, '测试不启动运行');
  assert.match(await page.locator('#trg-test-body').innerText(), /权限与模板/);
  await page.click('#trg-test-close');
  await page.waitForFunction(() => document.getElementById('trg-test-panel')?.hidden === true);

  // 行内暂停/启用
  await row.locator('[data-action="toggle"]').click();
  await page.waitForFunction(
    (id) => !document.querySelector(`#trg-list .trg-item[data-id="${id}"]`)?.classList.contains('is-on'),
    created.id,
    { timeout: 5_000 },
  );
  assert.equal(core.triggers.get(created.id).enabled, false, '暂停后持久化 enabled=false');
  await page
    .locator(`#trg-list .trg-item[data-id="${created.id}"]`)
    .locator('xpath=..')
    .locator('[data-action="toggle"]')
    .click();
  await page.waitForFunction(
    (id) => document.querySelector(`#trg-list .trg-item[data-id="${id}"]`)?.classList.contains('is-on'),
    created.id,
    { timeout: 5_000 },
  );
  assert.equal(core.triggers.get(created.id).enabled, true, '启用后持久化 enabled=true');

  // 脏表单 + 行内切换：当前正在编辑的触发器被行内暂停时，表单勾选同步服务端值；
  // 随后保存不会把暂停状态悄悄改回启用。
  await page.fill('#trg-name', 'R5 每五分钟巡检（草稿）');
  await page.waitForSelector('#trg-form-hint:not([hidden])');
  await page
    .locator(`#trg-list .trg-item[data-id="${created.id}"]`)
    .locator('xpath=..')
    .locator('[data-action="toggle"]')
    .click();
  await page.waitForFunction(
    (id) => !document.querySelector(`#trg-list .trg-item[data-id="${id}"]`)?.classList.contains('is-on'),
    created.id,
    { timeout: 5_000 },
  );
  assert.equal(await page.locator('#trg-enabled').isChecked(), false, '行内暂停同步表单启用勾选');
  await page.click('#trg-save');
  await page.waitForFunction(() => document.getElementById('trg-form-hint')?.hidden === true, null, {
    timeout: 5_000,
  });
  assert.equal(core.triggers.get(created.id).name, 'R5 每五分钟巡检（草稿）');
  assert.equal(core.triggers.get(created.id).enabled, false, '保存不会把行内暂停改回启用');
  await page
    .locator(`#trg-list .trg-item[data-id="${created.id}"]`)
    .locator('xpath=..')
    .locator('[data-action="toggle"]')
    .click();
  await page.waitForFunction(
    (id) => document.querySelector(`#trg-list .trg-item[data-id="${id}"]`)?.classList.contains('is-on'),
    created.id,
    { timeout: 5_000 },
  );
  assert.equal(await page.locator('#trg-enabled').isChecked(), true);

  // 行内立即运行
  const beforeFire = started.length;
  await page
    .locator(`#trg-list .trg-item[data-id="${created.id}"]`)
    .locator('xpath=..')
    .locator('[data-action="fire"]')
    .click();
  await page.waitForTimeout(350);
  assert.equal(started.length, beforeFire + 1, '立即运行启动一次请求');
  assert.equal(core.triggers.list()[0].lastState, 'COMPLETED', '列表刷新为上次运行结果');

  // 行内删除：先展开内联确认（无模态），再点确认才发 DELETE。
  await page
    .locator(`#trg-list .trg-item[data-id="${created.id}"]`)
    .locator('xpath=..')
    .locator('[data-action="delete"]')
    .click();
  await page.waitForSelector('#trg-list .trg-inline-confirm', { timeout: 5_000 });
  assert.equal(await page.locator('dialog[open]').count(), 0, '删除确认内联展示，不弹模态');
  await page.click('#trg-list [data-action="delete-confirm"]');
  await page.waitForFunction(() => document.querySelectorAll('#trg-list .trg-item').length === 0, null, {
    timeout: 5_000,
  });
  assert.equal(await page.locator('#trg-count').innerText(), '0');
  assert.equal(await page.locator('#trg-note').isVisible(), true, '删空后回到一行空态');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.getElementById('automation-drawer')?.hidden === true);
  assert.equal(
    await page.evaluate(() => document.activeElement?.id),
    'nav-triggers',
    'Esc 关闭后焦点回到图标栏入口',
  );

  // ── 2) 知识库：右侧抽屉、搜索/筛选不重叠、高级筛选 popover ────
  await page.click('#knowledge-btn');
  await page.waitForSelector('#knowledge-drawer:not([hidden])', { timeout: 5_000 });
  await page.waitForSelector('#knowledge-list .knowledge-row', { timeout: 5_000 });
  const knowledgeMeta = await page.evaluate(() => {
    const drawer = document.getElementById('knowledge-drawer');
    const r = drawer.getBoundingClientRect();
    return {
      tag: drawer.tagName,
      role: drawer.getAttribute('role'),
      width: Math.round(r.width),
      dialogOpen: document.querySelectorAll('dialog[open]').length,
      old: Boolean(document.getElementById('knowledge-dialog')),
      bodyView: document.body.dataset.view,
    };
  });
  assert.deepEqual(knowledgeMeta, {
    tag: 'ASIDE',
    role: 'dialog',
    width: 571,
    dialogOpen: 0,
    old: false,
    bodyView: 'sessions',
  });
  assert.ok(knowledgeMeta.width >= 520 && knowledgeMeta.width <= 640, '知识库抽屉桌面宽 520–640');
  const layout = await page.evaluate(() => {
    const rect = (sel) => document.querySelector(sel)?.getBoundingClientRect().toJSON();
    const overlap = (a, b) =>
      Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
      Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
    const search = rect('#knowledge-search');
    const searchRow = rect('.knowledge-search-row');
    const scope = rect('#knowledge-scope');
    const type = rect('#knowledge-type');
    const filterBtn = rect('#knowledge-advanced-toggle');
    const drawer = rect('#knowledge-drawer');
    return {
      searchFull: Math.round(search.width),
      searchRow: Math.round(searchRow.width),
      rowWidth: Math.round(drawer.width - 32),
      overlaps: overlap(scope, type) || overlap(type, filterBtn) || overlap(scope, filterBtn),
      scopeVisible: Boolean(document.querySelector('#knowledge-scope')?.offsetParent),
      typeVisible: Boolean(document.querySelector('#knowledge-type')?.offsetParent),
      advHidden: document.getElementById('knowledge-advanced-pop')?.hidden === true,
      badge: document.querySelector('#knowledge-list .knowledge-conflict-badge')?.textContent || '',
      evidence: document.querySelector('#knowledge-list .knowledge-evidence')?.innerText || '',
      actions: [...document.querySelectorAll('#knowledge-list .knowledge-actions button')].map((b) =>
        b.textContent.trim(),
      ),
      noLongNote: !/知识默认保留|黑板保留/.test(document.getElementById('knowledge-note')?.textContent || ''),
    };
  });
  assert.ok(
    layout.searchRow >= layout.rowWidth - 2,
    `搜索框外框全宽：${layout.searchRow}/${layout.rowWidth}`,
  );
  assert.ok(
    layout.searchFull >= layout.rowWidth - 80,
    `搜索输入占据整行主要宽度：${layout.searchFull}/${layout.rowWidth}`,
  );
  assert.equal(layout.overlaps, false, '常用筛选与搜索不重叠');
  assert.equal(layout.scopeVisible && layout.typeVisible, true, '范围/类型两项直接露出');
  assert.equal(layout.advHidden, true, '高级筛选默认收进 popover');
  assert.match(layout.badge, /未决冲突/);
  assert.match(layout.evidence, /src\/release\.js/);
  for (const label of ['确认条目', '存疑', '改判', '解决冲突']) {
    assert.ok(
      layout.actions.some((text) => text.includes(label)),
      `缺少知识动作：${label}`,
    );
  }
  assert.equal(layout.noLongNote, true, '不再显示「知识默认保留…黑板保留…」长说明');

  await page.click('#knowledge-advanced-toggle');
  await page.waitForSelector('#knowledge-advanced-pop:not([hidden])', { timeout: 5_000 });
  const advBox = await page.locator('#knowledge-advanced-pop').evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, vw: innerWidth, vh: innerHeight };
  });
  assert.ok(
    advBox.left >= 0 && advBox.right <= advBox.vw + 1 && advBox.top >= 0 && advBox.bottom <= advBox.vh + 1,
    `高级筛选 popover 不出视口：${JSON.stringify(advBox)}`,
  );
  for (const id of [
    'knowledge-kind',
    'knowledge-status',
    'knowledge-conflict',
    'knowledge-stage',
    'knowledge-verification',
    'knowledge-from',
    'knowledge-to',
  ]) {
    assert.equal(await page.locator(`#${id}`).isVisible(), true, `高级筛选控件 #${id} 可用`);
  }
  await page.selectOption('#knowledge-kind', 'claim');
  await page.selectOption('#knowledge-status', 'open');
  await page.selectOption('#knowledge-conflict', 'open');
  await page.selectOption('#knowledge-stage', 'confirmed');
  await page.selectOption('#knowledge-verification', 'disputed');
  await page.fill('#knowledge-from', '2026-12-01');
  await page.fill('#knowledge-to', '2026-12-31');
  await page.waitForTimeout(300);
  const lastGet = knowledgeGets.at(-1)?.search || '';
  for (const part of [
    'kind=claim',
    'status=open',
    'conflict=open',
    'stage=confirmed',
    'verification=disputed',
    'from=',
    'to=',
  ]) {
    assert.ok(lastGet.includes(part), `知识筛选参数传给后端：缺少 ${part} (${lastGet})`);
  }
  assert.equal(await page.locator('#knowledge-advanced-dot').isVisible(), true, '高级筛选生效有状态点');
  await page.click('#knowledge-advanced-done');
  await page.waitForFunction(() => document.getElementById('knowledge-advanced-pop')?.hidden === true);
  // 搜索框输入 + 类型筛选仍走同一后端
  await page.fill('#knowledge-search', '发布');
  await page.press('#knowledge-search', 'Enter');
  await page.waitForTimeout(200);
  assert.ok(knowledgeGets.at(-1)?.search.includes('query='), '关键词传后端');
  await page.selectOption('#knowledge-type', 'decision');
  await page.waitForTimeout(200);
  assert.ok(knowledgeGets.at(-1)?.search.includes('type=decision'), '类型传后端');
  // 分页 / 加载更多：分页失败保留已加载条目与重试入口，重试成功再追加。
  await page.click('#knowledge-advanced-toggle');
  await page.click('#knowledge-advanced-clear');
  await page.waitForSelector('#knowledge-more:not([hidden])', { timeout: 5_000 });
  knowledgeRouteState.failCursor = true;
  await page.click('#knowledge-more');
  await page.waitForFunction(
    () => (document.getElementById('knowledge-note')?.textContent || '').trim().length > 0,
    null,
    { timeout: 5_000 },
  );
  assert.equal(
    await page.locator('#knowledge-list .knowledge-row').count(),
    1,
    '加载更多失败不能清空已加载条目',
  );
  assert.equal(await page.locator('#knowledge-more').isVisible(), true, '失败后保留重试入口');
  knowledgeRouteState.failCursor = false;
  await page.click('#knowledge-more');
  await page.waitForFunction(
    () => document.querySelectorAll('#knowledge-list .knowledge-row').length === 2,
    null,
    {
      timeout: 5_000,
    },
  );
  assert.ok(
    knowledgeGets.some((url) => url.search.includes('cursor=cur-r5-2')),
    '加载更多带 cursor',
  );
  // 核验动作
  await page.locator('#knowledge-list .knowledge-actions button', { hasText: '确认条目' }).first().click();
  await page.waitForTimeout(200);
  assert.equal(knowledgePosts.at(-1)?.action, 'confirm');
  // 打开来源运行关闭抽屉
  await page.locator('#knowledge-list .knowledge-foot button', { hasText: '打开来源运行' }).first().click();
  await page.waitForFunction(() => document.getElementById('knowledge-drawer')?.hidden === true, null, {
    timeout: 5_000,
  });
  assert.equal(
    await page.evaluate(() => document.activeElement?.id),
    'knowledge-btn',
    '关闭知识库焦点回到入口',
  );

  // 知识库打开来源运行：等待历史运行加载
  await page.waitForFunction(() => document.getElementById('run-title')?.textContent.length > 0, null, {
    timeout: 5_000,
  });

  // ── 3) 工作目录 popover：保存后全组件同步 + 持久化 + 发送目标 ────
  await page.evaluate(() => {
    const btn = document.getElementById('new-session-item');
    btn?.click();
  });
  await page.waitForTimeout(150);
  // 新建会话后回到默认工作区（无预设），重新打开 popover 确认旧模态不存在
  assert.equal(await page.locator('dialog#workspace-dialog').count(), 0, '旧工作目录模态已移除');
  await page.click('#cwd-btn');
  await page.waitForSelector('#workspace-pop:not([hidden])', { timeout: 5_000 });
  const wsMeta = await page.evaluate(() => {
    const pop = document.getElementById('workspace-pop');
    const r = pop.getBoundingClientRect();
    const cwd = document.getElementById('cwd-btn').getBoundingClientRect();
    return {
      role: pop.getAttribute('role'),
      tag: pop.tagName,
      dialogOpen: document.querySelectorAll('dialog[open]').length,
      width: Math.round(r.width),
      aboveCwd: r.bottom <= cwd.top + 2,
      note: (document.getElementById('ws-cwd-note')?.textContent || '').trim(),
      saved: document.querySelectorAll('#ws-saved-list .ws-saved-item').length,
    };
  });
  assert.equal(wsMeta.tag, 'DIV');
  assert.equal(wsMeta.role, 'dialog');
  assert.equal(wsMeta.dialogOpen, 0, '工作目录 popover 不是 <dialog>');
  assert.ok(wsMeta.width <= 380, `popover 紧凑：${wsMeta.width}`);
  assert.equal(wsMeta.aboveCwd, true, 'popover 锚定在 cwd 选择器上方');
  assert.equal(wsMeta.note, '', '不显示「保存后切换到该工作目录」说明小字');
  assert.equal(wsMeta.saved, 2, '已保存目录 compact rows 可移除');
  // 点选已保存目录 → 保存 → 即时同步
  await page.evaluate((root) => {
    const btn = [...document.querySelectorAll('#ws-saved-list .ws-saved-pick')].find(
      (item) => item.querySelector('.ws-saved-path')?.textContent === root,
    );
    btn?.click();
  }, dir2);
  assert.equal(await page.inputValue('#ws-cwd'), dir2, '点已保存目录回填');
  await page.click('#ws-save');
  await page.waitForFunction(() => document.querySelector('#workspace-pop')?.hidden === true, null, {
    timeout: 5_000,
  });
  const name2 = path.basename(dir2);
  const synced = await page.evaluate(() => ({
    label: document.getElementById('cwd-label')?.textContent || '',
    wb: document.getElementById('wb-cwd-label')?.textContent || '',
    wbTitle: document.getElementById('wb-cwd')?.getAttribute('title') || '',
    status: document.getElementById('sidebar-status')?.textContent || '',
    stored: localStorage.getItem('icolink.cwd'),
    oldDialog: Boolean(document.getElementById('workspace-dialog')),
  }));
  assert.equal(synced.label, name2, 'composer cwd 标签立即同步');
  assert.equal(synced.wb, name2, '右侧 Workbench cwd 立即同步');
  assert.equal(synced.wbTitle, dir2);
  assert.ok(synced.status.includes(name2), '侧栏底部状态行包含当前工作区');
  assert.equal(synced.stored, dir2, '状态持久化到 localStorage');
  assert.equal(synced.oldDialog, false);
  // 刷新后保持
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#cwd-btn', { timeout: 10_000 });
  assert.equal(await page.locator('#cwd-label').innerText(), name2, '刷新后 cwd 标签保持');
  assert.equal(await page.locator('#wb-cwd-label').innerText(), name2, '刷新后 Workbench cwd 保持');

  // 新发送目标 cwd：发送新运行携带当前 cwd
  await page.fill('#prompt', '用新的工作目录发送');
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled, null, { timeout: 5_000 });
  const beforeSend = started.length;
  await page.click('#send-btn');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 10_000 });
  assert.equal(started.length, beforeSend, '未确认前不应自动启动运行');
  await page.click('#plan-card [data-action="confirm-run"]');
  await page.waitForTimeout(350);
  assert.equal(started.length, beforeSend + 1, '点击确认并运行后启动新运行');
  assert.equal(started.at(-1)?.cwd, dir2, '新发送目标使用当前 cwd');
  assert.equal(started.at(-1)?.workspace, dir2);
  // 取消刚起的运行，恢复输入区
  if (await page.locator('#stop-btn').isVisible()) {
    await page.click('#stop-btn');
    await page.waitForFunction(() => document.getElementById('stop-btn')?.hidden === true, null, {
      timeout: 8_000,
    });
  }

  // 错误路径：服务端拒绝新目录时保留原 cwd 并给出清晰提示，不关闭 popover
  await page.route('**/api/settings', async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    await route.fulfill({ status: 200, json: { settings: { workspaceRoots: [dir, dir2] } } });
  });
  await page.click('#cwd-btn');
  await page.waitForSelector('#workspace-pop:not([hidden])', { timeout: 5_000 });
  await page.fill('#ws-cwd', path.join(path.dirname(dir), 'icolink-r5-missing-dir'));
  await page.click('#ws-save');
  await page.waitForFunction(
    () => (document.getElementById('ws-cwd-note')?.textContent || '').includes('不存在或不可用'),
    null,
    { timeout: 5_000 },
  );
  assert.equal(
    await page.evaluate(() => document.getElementById('workspace-pop')?.hidden === false),
    true,
    '错误时留在 popover',
  );
  assert.equal(await page.locator('#cwd-label').innerText(), name2, '错误路径不改变当前 cwd');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#workspace-pop')?.hidden === true);
  await page.unroute('**/api/settings');

  // 追问（同一话题）使用当前 cwd，旧运行历史保留原 cwd
  // 打开 cwd 为 dir 的历史运行（旧轮次保留原 cwd），再以当前 dir2 追问
  await page.route(new RegExp(`/api/runs/${historyRun.id}/context$`), (route) =>
    route.fulfill({
      status: 200,
      json: {
        threadId: historyRun.id,
        latestTurn: 1,
        locks: [],
        pins: [],
        refs: [],
        refsResolution: { mode: 'none', items: [], maxChars: 6000, usedChars: 0, note: '', noteCode: '' },
        context: { turns: [{ turn: 1, injected: true, truncated: false, locked: false }], omittedTurns: 0 },
      },
    }),
  );
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('#history-list .history')].find((b) =>
      (b.textContent || '').includes('历史运行'),
    );
    btn?.click();
  });
  await page.waitForFunction(() => document.getElementById('run-title')?.textContent.length > 0);
  await page.waitForTimeout(200);
  const beforeTurn = started.length;
  await page.fill('#prompt', '第二轮用新目录');
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled, null, { timeout: 5_000 });
  await page.click('#send-btn');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 10_000 });
  assert.equal(started.length, beforeTurn, '追问草稿确认前不启动运行');
  await page.click('#plan-card [data-action="confirm-run"]');
  await page.waitForTimeout(400);
  assert.equal(started.length, beforeTurn + 1, '确认后追问启动新运行');
  assert.equal(started.at(-1)?.thread?.id, historyRun.id, '追问仍归属原话题');
  assert.equal(started.at(-1)?.cwd, dir2, '追问按当前选择的 cwd 运行');
  assert.equal(started.at(-1)?.workspace, dir2, '追问按当前选择的 workspace 运行');
  assert.equal(core.store.get(historyRun.id)?.cwd, dir, '旧运行历史保留原 cwd');
  await page.unroute(new RegExp(`/api/runs/${historyRun.id}/context$`));

  // ── 4) 输入区运行态：无运行中胶囊、只一个主按钮「停止」 ────────
  const runningBefore = started.length;
  await page.evaluate(() => document.getElementById('new-session-item')?.click());
  await page.waitForTimeout(150);
  core.orchestrator.start = async (input) => {
    started.push(input);
    const run = core.store.createRun({
      prompt: input.prompt,
      mode: input.mode || 'broadcast',
      cwd: input.cwd || dir2,
      workspace: input.workspace || dir2,
      harnessIds: input.harnessIds || HARNESSES,
      graph: { tasks: [], nodeMap: {}, truncated: 0, ok: true, progress: {} },
    });
    core.store.updateRun(run.id, { state: 'RUNNING' });
    core.store.addStep(run.id, { harnessId: 'workbuddy', name: 'workbuddy', label: '执行', taskId: 't1' });
    return core.store.get(run.id);
  };
  await page.fill('#prompt', '运行态单按钮验收');
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled, null, { timeout: 5_000 });
  await page.click('#send-btn');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 10_000 });
  await page.click('#plan-card [data-action="confirm-run"]');
  await page.waitForSelector('#stop-btn:not([hidden])', { timeout: 5_000 });
  const runningUi = await page.evaluate(() => {
    const visible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return getComputedStyle(el).display !== 'none' && r.width > 0 && r.height > 0 && !el.hidden;
    };
    const rightButtons = [...document.querySelectorAll('.composer-right button')]
      .filter(visible)
      .map((b) => b.id);
    const stop = document.getElementById('stop-btn');
    return {
      capsuleGone: !document.getElementById('active-runs') && !document.querySelector('.active-runs'),
      rightButtons,
      stopText: stop.innerText.trim(),
      stopPrimary: stop.classList.contains('btn-primary'),
      stopAria: stop.getAttribute('aria-label') || stop.title || '',
      sendHidden: document.getElementById('send-btn').hidden === true,
      sendVisible: visible(document.getElementById('send-btn')),
    };
  });
  assert.equal(runningUi.capsuleGone, true, '输入框上方无运行中胶囊/task chip');
  assert.deepEqual(
    runningUi.rightButtons,
    ['harness-picker-btn', 'stop-btn'],
    '运行中底栏只显示模型选择与唯一主按钮停止',
  );
  assert.equal(runningUi.stopText, '停止');
  assert.equal(runningUi.stopPrimary, true, '停止是主按钮样式');
  assert.equal(runningUi.sendHidden && !runningUi.sendVisible, true, '发送被停止替换，不并存两个按钮');
  await page.click('#stop-btn');
  await page.waitForFunction(() => document.getElementById('stop-btn')?.hidden === true, null, {
    timeout: 8_000,
  });
  assert.equal(await page.locator('#send-btn').isVisible(), true, '停止后恢复发送');
  assert.equal(started.length, runningBefore + 1);

  // 跨进程取消 202：持有进程确认终态后也必须收起停止、恢复发送。
  let crossRunId = '';
  core.orchestrator.start = async (input) => {
    started.push(input);
    const run = core.store.createRun({
      prompt: input.prompt,
      mode: input.mode || 'broadcast',
      cwd: input.cwd || dir2,
      workspace: input.workspace || dir2,
      harnessIds: input.harnessIds || HARNESSES,
      graph: { tasks: [], nodeMap: {}, truncated: 0, ok: true, progress: {} },
    });
    core.store.updateRun(run.id, { state: 'RUNNING' });
    core.store.addStep(run.id, { harnessId: 'workbuddy', name: 'workbuddy', label: '执行', taskId: 't1' });
    crossRunId = run.id;
    return core.store.get(run.id);
  };
  await page.evaluate(() => document.getElementById('new-session-item')?.click());
  await page.waitForTimeout(120);
  await page.fill('#prompt', '跨进程取消终态验收');
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled, null, { timeout: 5_000 });
  await page.click('#send-btn');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 10_000 });
  await page.click('#plan-card [data-action="confirm-run"]');
  await page.waitForSelector('#stop-btn:not([hidden])', { timeout: 5_000 });
  assert.ok(crossRunId, '已创建运行');
  await page.route(new RegExp(`/api/runs/${crossRunId}/cancel$`), async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await route.fulfill({
      status: 202,
      json: { cancelRequested: true, run: core.store.get(crossRunId) },
    });
  });
  await page.route(new RegExp(`/api/runs/${crossRunId}$`), async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    await route.fulfill({
      status: 200,
      json: {
        run: {
          ...core.store.get(crossRunId),
          state: 'CANCELLED',
          endedAt: new Date().toISOString(),
        },
        outputs: {},
      },
    });
  });
  await page.click('#stop-btn');
  await page.waitForFunction(
    () => [...document.querySelectorAll('.toast')].some((node) => node.textContent.includes('等待它确认')),
    null,
    { timeout: 5_000 },
  );
  await page.waitForFunction(() => document.getElementById('stop-btn')?.hidden === true, null, {
    timeout: 8_000,
  });
  assert.equal(await page.locator('#send-btn').isVisible(), true, '跨进程取消确认后恢复发送');
  await page.unroute(new RegExp(`/api/runs/${crossRunId}/cancel$`));
  await page.unroute(new RegExp(`/api/runs/${crossRunId}$`));

  // ── 5) 窄屏 390 / 暗色 / 键盘 / aria ──────────────────────────
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(250);
  await page.click('#nav-triggers');
  await page.waitForSelector('#automation-drawer:not([hidden])', { timeout: 5_000 });
  const narrowAuto = await page.evaluate(() => {
    const drawer = document.getElementById('automation-drawer');
    const r = drawer.getBoundingClientRect();
    const bg = getComputedStyle(drawer).backgroundColor;
    const nums = (bg.match(/[\d.]+/g) || []).map(Number);
    const lum = (([rr, gg, bb]) => {
      const lin = [rr, gg, bb].map((v) => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
    })(nums.slice(0, 3));
    return {
      width: Math.round(r.width),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      bgLum: lum,
    };
  });
  assert.equal(narrowAuto.width, 390, '390 窄屏自动化总览全宽抽屉');
  assert.ok(narrowAuto.overflow <= 1, `窄屏无横向溢出：${narrowAuto.overflow}`);
  assert.ok(narrowAuto.bgLum < 0.2, `暗色抽屉保持深色：${narrowAuto.bgLum}`);
  await page.locator('#automation-close').focus();
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.getElementById('automation-drawer')?.hidden === true);
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'nav-triggers');
  await page.click('#knowledge-btn');
  await page.waitForSelector('#knowledge-drawer:not([hidden])', { timeout: 5_000 });
  const narrowKnow = await page.evaluate(() => {
    const drawer = document.getElementById('knowledge-drawer');
    const r = drawer.getBoundingClientRect();
    const rect = (sel) => document.querySelector(sel)?.getBoundingClientRect().toJSON();
    const overlap = (a, b) =>
      Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
      Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
    const search = rect('#knowledge-search');
    const scope = rect('#knowledge-scope');
    const type = rect('#knowledge-type');
    const btn = rect('#knowledge-advanced-toggle');
    return {
      width: Math.round(r.width),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      searchWidth: Math.round(search.width),
      overlaps: overlap(scope, type) || overlap(type, btn) || overlap(scope, btn),
    };
  });
  assert.equal(narrowKnow.width, 390, '390 窄屏知识库全宽抽屉');
  assert.ok(narrowKnow.overflow <= 1, '窄屏知识库无横向溢出');
  assert.ok(narrowKnow.searchWidth >= 280, '窄屏搜索框保持清晰全宽');
  assert.equal(narrowKnow.overlaps, false, '窄屏筛选控件不重叠');
  await page.click('#knowledge-advanced-toggle');
  await page.waitForSelector('#knowledge-advanced-pop:not([hidden])', { timeout: 5_000 });
  const narrowAdv = await page.locator('#knowledge-advanced-pop').evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, vw: innerWidth, vh: innerHeight };
  });
  assert.ok(
    narrowAdv.left >= 0 &&
      narrowAdv.right <= narrowAdv.vw + 1 &&
      narrowAdv.top >= 0 &&
      narrowAdv.bottom <= narrowAdv.vh + 1,
    `窄屏高级筛选不出视口：${JSON.stringify(narrowAdv)}`,
  );
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.getElementById('knowledge-advanced-pop')?.hidden === true);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.getElementById('knowledge-drawer')?.hidden === true);
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'knowledge-btn');

  // 抽屉互斥 / Tab 焦点陷阱 / 旧 triggers 深链启动时焦点留在抽屉内。
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.evaluate(() => document.getElementById('nav-triggers')?.click());
  await page.waitForSelector('#automation-drawer:not([hidden])', { timeout: 5_000 });
  await page.locator('#automation-close').focus();
  for (let index = 0; index < 14; index += 1) {
    await page.keyboard.press('Tab');
    const inside = await page.evaluate(() => Boolean(document.activeElement?.closest('#automation-drawer')));
    assert.equal(inside, true, `Tab 焦点必须留在自动化抽屉内（第 ${index + 1} 次）`);
  }
  assert.equal(
    await page.locator('#nav-triggers').getAttribute('aria-expanded'),
    'true',
    'rail 入口 aria-expanded 同步打开状态',
  );
  // 抽屉打开时触发的未保存确认框（模态）必须保留自己的 Tab 导航，不能被抽屉抢走。
  await page.fill('#trg-name', '临时草稿');
  await page.waitForSelector('#trg-form-hint:not([hidden])');
  await page.click('#automation-close');
  await page.waitForSelector('#unsaved-dialog[open]', { timeout: 5_000 });
  for (let index = 0; index < 8; index += 1) {
    await page.keyboard.press('Tab');
    assert.equal(
      await page.evaluate(() => Boolean(document.activeElement?.closest('#unsaved-dialog'))),
      true,
      '模态确认框打开时 Tab 留在确认框内',
    );
  }
  await page.click('#unsaved-discard');
  await page.waitForFunction(() => document.getElementById('automation-drawer')?.hidden === true);
  await page.evaluate(() => document.getElementById('nav-triggers')?.click());
  await page.waitForSelector('#automation-drawer:not([hidden])', { timeout: 5_000 });
  await page.evaluate(() => document.getElementById('knowledge-btn')?.click());
  await page.waitForSelector('#knowledge-drawer:not([hidden])', { timeout: 5_000 });
  await page.waitForFunction(() => document.getElementById('automation-drawer')?.hidden === true);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.getElementById('knowledge-drawer')?.hidden === true);
  await page.evaluate(() => localStorage.setItem('icolink.view', 'triggers'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#automation-drawer:not([hidden])', { timeout: 10_000 });
  assert.equal(
    await page.evaluate(() => Boolean(document.activeElement?.closest('#automation-drawer'))),
    true,
    '旧 triggers 深链启动后焦点留在自动化抽屉内（不被输入框抢走）',
  );
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('R5 截图矩阵：自动化总览/知识库/工作目录/运行态（亮暗 × 1440/1280/960/390）', async (t) => {
  const ready = await boot(t);
  if (ready.skip) return skipWithoutBrowser(t, ready.skip);
  const { base, token, browser, dir, dir2, core } = ready;
  // 种子两条触发器（定时 + Webhook 失败），截图用
  const workflow = core.workflows.list()[0];
  const created = core.triggers.create(
    {
      name: '每半小时巡检',
      workflowId: workflow.id,
      type: 'schedule',
      schedule: { everySec: 1800 },
      limits: { minIntervalSec: 60, maxRunsPerHour: 6 },
    },
    { workflow, harnessIds: HARNESSES, validate: validateTrigger },
  );
  if (!created.ok) throw new Error(created.error);
  core.triggers.recordRun(created.trigger.id, { runId: 'run_r5shot1', reason: '定时' });
  core.triggers.recordOutcome(created.trigger.id, { runId: 'run_r5shot1', state: 'COMPLETED' });
  const webhook = core.triggers.create(
    { name: '构建完成回调', workflowId: workflow.id, type: 'webhook', secret: 'r5-secret' },
    { workflow, harnessIds: HARNESSES, validate: validateTrigger },
  );
  if (!webhook.ok) throw new Error(webhook.error);
  core.triggers.recordRun(webhook.trigger.id, { runId: 'run_r5shot2', reason: '外部调用' });
  core.triggers.recordOutcome(webhook.trigger.id, {
    runId: 'run_r5shot2',
    state: 'FAILED',
    error: '连接超时',
  });

  const sizes = [
    [1440, 900],
    [1280, 800],
    [960, 620],
    [390, 844],
  ];
  for (const scheme of ['light', 'dark']) {
    for (const [width, height] of sizes) {
      const page = await browser.newPage({ viewport: { width, height }, colorScheme: scheme });
      const errors = [];
      page.on('pageerror', (error) => errors.push(String(error)));
      let emptyKnowledge = false;
      await page.route(/\/api\/knowledge\?/, async (route) => {
        if (emptyKnowledge) {
          await route.fulfill({ status: 200, json: { entries: [], total: 0, scanned: 0 } });
          return;
        }
        const url = new URL(route.request().url());
        const entry = {
          id: 'knowledge-shot-1',
          type: 'decision',
          kind: 'decision',
          status: 'open',
          content: '发布前必须完成全量单元测试与端到端验收，失败时保留完整日志。',
          stage: 'draft',
          verification: 'pending',
          conflictState: 'open',
          conflictsWith: ['knowledge-shot-2'],
          evidence: [{ kind: 'file', ref: 'src/release.js', range: 'L12-L18', note: '发布检查' }],
          sourceHarness: 'workbuddy',
          updatedAt: '2026-12-27T08:30:00.000Z',
          origin: { runId: 'run_r5shot1', runTitle: '发布前检查', workspace: dir },
        };
        await route.fulfill({
          status: 200,
          json: {
            entries: url.searchParams.has('cursor') ? [] : [entry],
            total: 1,
            scanned: 2,
            nextCursor: '',
          },
        });
      });
      await page.goto(`${base}/#t=${token}`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#nav-sessions', { state: 'attached', timeout: 10_000 });
      await page.waitForTimeout(300);

      await page.click('#nav-triggers');
      await page.waitForSelector('#automation-drawer:not([hidden])', { timeout: 5_000 });
      await page.waitForSelector('#trg-list .trg-item', { timeout: 5_000 });
      await shoot(page, `${scheme}-r5-automation-list-${width}`);
      await page.click('#trg-new');
      await page.waitForFunction(
        () => document.getElementById('trg-form-title')?.textContent === '新建自动化',
      );
      await shoot(page, `${scheme}-r5-automation-new-${width}`);
      // 空态（同一页拦截空列表后重新打开）
      let emptyTriggers = true;
      await page.route('**/api/triggers', async (route) => {
        if (route.request().method() !== 'GET') return route.continue();
        if (emptyTriggers) await route.fulfill({ status: 200, json: { triggers: [], running: false } });
        else await route.continue();
      });
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => document.getElementById('automation-drawer')?.hidden === true);
      await page.click('#nav-triggers');
      await page.waitForFunction(
        () => (document.getElementById('trg-count')?.textContent || '') === '0',
        null,
        {
          timeout: 5_000,
        },
      );
      await shoot(page, `${scheme}-r5-automation-empty-${width}`);
      emptyTriggers = false;
      await page.unroute('**/api/triggers');
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => document.getElementById('automation-drawer')?.hidden === true);

      await page.click('#knowledge-btn');
      await page.waitForSelector('#knowledge-drawer:not([hidden])', { timeout: 5_000 });
      await page.waitForSelector('#knowledge-list .knowledge-row', { timeout: 5_000 });
      await shoot(page, `${scheme}-r5-knowledge-${width}`);
      await page.click('#knowledge-advanced-toggle');
      await page.waitForSelector('#knowledge-advanced-pop:not([hidden])', { timeout: 5_000 });
      await shoot(page, `${scheme}-r5-knowledge-filters-${width}`);
      await page.click('#knowledge-advanced-done');
      emptyKnowledge = true;
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => document.getElementById('knowledge-drawer')?.hidden === true);
      await page.click('#knowledge-btn');
      await page.waitForSelector('#knowledge-drawer:not([hidden])', { timeout: 5_000 });
      await page.waitForSelector('#knowledge-list .knowledge-empty', { timeout: 5_000 });
      await shoot(page, `${scheme}-r5-knowledge-empty-${width}`);
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => document.getElementById('knowledge-drawer')?.hidden === true);

      await page.click('#cwd-btn');
      await page.waitForSelector('#workspace-pop:not([hidden])', { timeout: 5_000 });
      await shoot(page, `${scheme}-r5-workspace-pop-${width}`);
      await page.evaluate((root) => {
        const btn = [...document.querySelectorAll('#ws-saved-list .ws-saved-pick')].find(
          (item) => item.querySelector('.ws-saved-path')?.textContent === root,
        );
        btn?.click();
      }, dir2);
      await page.click('#ws-save');
      await page.waitForFunction(() => document.querySelector('#workspace-pop')?.hidden === true, null, {
        timeout: 5_000,
      });
      await shoot(page, `${scheme}-r5-workspace-synced-${width}`);
      assert.deepEqual(errors, [], `截图画布不应有未捕获异常：${scheme}-${width}`);
      await page.close();
    }
  }

  // 运行态 composer（唯一主按钮「停止」）：插入一条活跃运行后逐尺寸截图
  const active = core.store.createRun({
    prompt: '正在运行的会话',
    mode: 'lead',
    cwd: dir,
    workspace: dir,
    harnessIds: HARNESSES,
    graph: { tasks: [], nodeMap: {}, truncated: 0, ok: true, progress: {} },
  });
  core.store.updateRun(active.id, { state: 'RUNNING' });
  core.store.addStep(active.id, { harnessId: 'workbuddy', name: 'workbuddy', label: '执行', taskId: 't1' });
  for (const scheme of ['light', 'dark']) {
    for (const [width, height] of sizes) {
      const page = await browser.newPage({ viewport: { width, height }, colorScheme: scheme });
      const errors = [];
      page.on('pageerror', (error) => errors.push(String(error)));
      await page.goto(`${base}/#t=${token}`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#nav-sessions', { state: 'attached', timeout: 10_000 });
      await page.waitForSelector('#stop-btn:not([hidden])', { timeout: 8_000 });
      const state = await page.evaluate(() => ({
        noCapsule: !document.getElementById('active-runs') && !document.querySelector('.active-runs'),
        sendVisible: !document.getElementById('send-btn').hidden,
        stopVisible: !document.getElementById('stop-btn').hidden,
        stopPrimary: document.getElementById('stop-btn').classList.contains('btn-primary'),
        stopText: document.getElementById('stop-btn').innerText.trim(),
      }));
      assert.deepEqual(state, {
        noCapsule: true,
        sendVisible: false,
        stopVisible: true,
        stopPrimary: true,
        stopText: '停止',
      });
      await shoot(page, `${scheme}-r5-running-composer-${width}`);
      assert.deepEqual(errors, [], `运行态页面不应有未捕获异常：${scheme}-${width}`);
      await page.close();
    }
  }
});
