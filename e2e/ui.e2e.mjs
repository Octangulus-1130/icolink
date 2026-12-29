/**
 * 真实浏览器冒烟（UI E2E）。
 *
 * 为什么单独放 e2e/ 而不是 test/：`npm test` 是「无外部依赖、任何机器都能跑」
 * 的底线，浏览器冒烟需要本机装了 Chrome 或 Edge。它放在这里由
 * `npm run test:e2e` 显式触发；本地没有浏览器时整体跳过，但 CI 会设
 * `ICOLINK_E2E_REQUIRED=1` 把「跳过」变成失败（跳过等于没验证）。
 *
 * 它验证的是「静态检查看不出来」的那一层：
 * - 页面真的能加载，且没有未捕获异常；
 * - 画布把汇合、子工作流节点画出来了；
 * - 预演对话框里能看到汇合策略；
 * - 设置页的「隔离与权限」真的渲染出来。
 *
 * 数据用预置模板：E2E 不该依赖点击十几个输入框才能到达断言点。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { WorkflowStore } from '../src/workflows/store.js';
import { normalizeTemplate } from '../src/workflows/schema.js';
import { ProjectStore } from '../src/projects.js';
import { TriggerStore } from '../src/triggers/store.js';
import { TriggerManager } from '../src/triggers/manager.js';
import { validateTrigger } from '../src/triggers/schema.js';
import { ConfigStore } from '../src/config.js';
import { ProjectShareStore } from '../src/projects/shares.js';
import { publicRun, Store } from '../src/store.js';
import { ProjectUsageStore } from '../src/project-usage.js';
import { WorkspaceStore } from '../src/workspace.js';

const HARNESSES = ['workbuddy', 'dsh'];

function seedTemplates(dir) {
  const store = new WorkflowStore(path.join(dir, 'workflows.json'));
  const created = store.create(
    normalizeTemplate({
      name: '子流程：取数',
      defaults: { harnesses: ['workbuddy'] },
      graph: {
        tasks: [
          { id: 'x', kind: 'agent', title: '取数', description: '把数据取回来' },
          { id: 'y', kind: 'agent', title: '校验', description: '校验数据', dependencies: ['x'] },
        ],
      },
    }),
    { harnessIds: HARNESSES },
  );
  assert.equal(created.ok, true, created.error);
  const child = created.workflow;

  store.create(
    normalizeTemplate({
      name: '并行 + 汇合 + 子流程',
      defaults: { harnesses: ['workbuddy'] },
      graph: {
        tasks: [
          { id: 'a', kind: 'agent', title: '方案 A', description: '写 A' },
          { id: 'b', kind: 'agent', title: '方案 B', description: '写 B' },
          { id: 'j', kind: 'join', title: '汇合', dependencies: ['a', 'b'], joinMode: 'any', joinCount: 1 },
          { id: 's', kind: 'subflow', title: '子流程', dependencies: [], templateId: child.id },
          { id: 'd', kind: 'agent', title: '子流程收口', description: '整理子流程产出', dependencies: ['s'] },
          { id: 'c', kind: 'agent', title: '收口', description: '汇总', dependencies: ['j'] },
        ],
      },
    }),
    { harnessIds: HARNESSES },
  );
  return store;
}

function fakeCore(dir) {
  const store = seedTemplates(dir);
  const runs = new Map();
  return {
    core: {
      workflows: store,
      config: {
        settings: { workspaceRoots: [dir], sandbox: { mode: 'off' }, budget: {} },
        mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
        listHarnessesAsync: async () => [],
        findHarness: (id) => ({ id, name: id, detected: true }),
        secretsSummary: () => ({ detected: [], missing: [] }),
        bridgeEndpoint: () => '',
      },
      projects: {
        get: () => null,
        rootsFor: () => [dir],
        list: () => [],
      },
      store: {
        file: path.join(dir, 'runs.json'),
        get: (id) => runs.get(id) || null,
        storage: { readRun: (id) => runs.get(id) || null },
        list: () => [],
      },
      orchestrator: { start: async () => ({ id: 'run_e2e0001', state: 'RUNNING' }) },
    },
    store,
  };
}

async function launchBrowser() {
  let chromium = null;
  try {
    ({ chromium } = await import('playwright-core'));
  } catch {
    return { browser: null, reason: '没有安装 playwright-core（npm i -D playwright-core）' };
  }
  // 用本机已装的浏览器：不往仓库里下载一份 200MB 的 Chromium。
  for (const channel of ['chrome', 'msedge']) {
    try {
      return { browser: await chromium.launch({ channel, headless: true }), reason: '' };
    } catch {
      // 换下一个渠道
    }
  }
  return { browser: null, reason: '本机没有 Chrome / Edge，跳过浏览器冒烟' };
}

/** 打开项目对话框（项目管理入口已整合进设置 → 工作目录与权限 → 项目与共享）。 */
async function openProjectDialog(page, projectId = '', { create = false } = {}) {
  const already = await page.evaluate(() => document.getElementById('settings-dialog')?.open === true);
  if (!already) {
    await clickRail(page, '#open-settings');
    await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  }
  await page.check('#set-advanced');
  await page.waitForSelector('#settings-projects-group:not([hidden])', { timeout: 5_000 });
  if (create) {
    await page.click('#settings-project-new');
  } else {
    await page.waitForFunction(
      (id) => Boolean(document.querySelector(`#settings-project-select option[value="${id}"]`)),
      projectId,
      { timeout: 10_000 },
    );
    await page.selectOption('#settings-project-select', projectId);
    await page.click('#settings-project-edit');
  }
  await page.waitForSelector('#project-dialog[open]', { timeout: 5_000 });
}

async function clickRail(page, selector) {
  const target = page.locator(selector).first();
  if (!(await target.isVisible().catch(() => false))) {
    const collapsed = await page.evaluate(
      () => document.querySelector('.window')?.classList.contains('is-sidebar-collapsed') === true,
    );
    if (
      collapsed &&
      (await page
        .locator('#show-sidebar')
        .isVisible()
        .catch(() => false))
    ) {
      await page.click('#show-sidebar');
      await page.waitForTimeout(80);
    }
  }
  await target.click();
}

/** R4：顶部「新建」→ 新建会话（空会话不显示右栏）。 */
async function startNewSession(page) {
  await page.click('#new-btn');
  await page.waitForFunction(() => document.getElementById('new-menu')?.hidden === false, null, {
    timeout: 5_000,
  });
  await page.evaluate(() => document.getElementById('new-session-item')?.click());
  await page.waitForFunction(() => document.getElementById('new-menu')?.hidden !== false, null, {
    timeout: 5_000,
  });
}

/** R3 右侧工作台：打开模板库抽屉（空会话经「+ → 从模板开始」，已有线程用右侧「模板」）。 */
async function openWorkflowLibrary(page) {
  const open = await page.evaluate(() =>
    document.getElementById('graph-pane')?.classList.contains('is-library-open'),
  );
  if (!open) {
    const state = await page.evaluate(() => ({
      empty: document.getElementById('window')?.classList.contains('is-empty-session') === true,
      paneHidden: document.getElementById('graph-pane')?.offsetParent === null,
    }));
    if (state.empty && state.paneHidden) {
      await page.evaluate(() => document.getElementById('new-btn')?.click());
      await page.waitForFunction(() => document.getElementById('new-menu')?.hidden === false, null, {
        timeout: 5_000,
      });
      await page.evaluate(() => document.getElementById('new-template-item')?.click());
      await page.waitForFunction(() => document.getElementById('new-menu')?.hidden !== false, null, {
        timeout: 5_000,
      });
    } else {
      if (state.paneHidden) await page.evaluate(() => document.getElementById('wb-tab-graph')?.click());
      await page.click('#wb-more-btn');
      await page.waitForSelector('#wb-more-menu:not([hidden])', { timeout: 5_000 });
      await page.click('#wb-library-item');
    }
  }
  await page.waitForFunction(
    () => document.getElementById('graph-pane')?.classList.contains('is-library-open'),
    null,
    { timeout: 10_000 },
  );
  await page.waitForSelector('#side-workflows', { state: 'visible', timeout: 10_000 });
}

async function closeWorkflowLibrary(page) {
  const open = await page.evaluate(() =>
    document.getElementById('graph-pane')?.classList.contains('is-library-open'),
  );
  if (!open) return;
  await page.keyboard.press('Escape');
  await page.waitForFunction(
    () => !document.getElementById('graph-pane')?.classList.contains('is-library-open'),
    null,
    { timeout: 5_000 },
  );
}

async function pickWorkflowTemplate(page, hasText) {
  await openWorkflowLibrary(page);
  const item = page.locator('#wf-templates .wf-template').filter({ hasText }).first();
  await item.click();
  await page.waitForFunction(
    () =>
      document.getElementById('graph-pane')?.dataset.mode === 'edit' &&
      !document.getElementById('graph-pane')?.classList.contains('is-library-open'),
    null,
    { timeout: 10_000 },
  );
  await page.waitForSelector('.wf-node', { timeout: 10_000 });
}

/** R2 简化工作台：展开「⋯ → 高级编辑」（完整节点类型/字段/工具条）。 */
async function openAdvancedEditor(page) {
  const advanced = await page.evaluate(
    () => document.getElementById('graph-pane')?.dataset.advanced === 'true',
  );
  if (advanced) return;
  const open = await page.evaluate(() => document.getElementById('wb-more-menu')?.hidden === false);
  if (!open) await page.click('#wb-more-btn');
  await page.waitForSelector('#wb-more-menu:not([hidden])', { timeout: 5_000 });
  await page.click('#wb-advanced-toggle');
  await page.waitForFunction(() => document.getElementById('graph-pane')?.dataset.advanced === 'true', null, {
    timeout: 5_000,
  });
}

/** R2：点击收进「⋯」菜单的工作流动作。 */
async function clickWorkflowMore(page, selector) {
  const open = await page.evaluate(() => document.getElementById('wb-more-menu')?.hidden === false);
  if (!open) await page.click('#wb-more-btn');
  await page.waitForSelector('#wb-more-menu:not([hidden])', { timeout: 5_000 });
  await page.click(selector);
}

/** R1 输入区：Harness 选择弹层。 */
async function openHarnessPicker(page) {
  const open = await page.evaluate(() => document.getElementById('harness-popover')?.hidden === false);
  if (!open) await page.click('#harness-picker-btn');
  await page.waitForSelector('#harness-popover:not([hidden])', { timeout: 5_000 });
}

async function closeHarnessPicker(page) {
  const open = await page.evaluate(() => document.getElementById('harness-popover')?.hidden === false);
  if (open) {
    await page.keyboard.press('Escape');
    await page.waitForSelector('#harness-popover', { state: 'hidden', timeout: 5_000 });
  }
}

/** R4 侧栏：搜索框常驻可见（不再折叠成图标）。 */
async function openSidebarSearch(page) {
  const collapsed = await page.evaluate(
    () => document.querySelector('.window')?.classList.contains('is-sidebar-collapsed') === true,
  );
  if (collapsed) {
    await page.click('#show-sidebar');
    await page.waitForTimeout(80);
  }
  await page.waitForSelector('#history-search', { state: 'visible', timeout: 5_000 });
}

async function openSidebarFilter(page) {
  const collapsed = await page.evaluate(
    () => document.querySelector('.window')?.classList.contains('is-sidebar-collapsed') === true,
  );
  if (collapsed) {
    await page.click('#show-sidebar');
    await page.waitForTimeout(80);
  }
  const open = await page.evaluate(() => document.getElementById('history-filter-pop')?.hidden === false);
  if (!open) await page.click('#history-filter-toggle');
  await page.waitForSelector('#history-filter-pop:not([hidden])', { timeout: 5_000 });
}

/**
 * 没有浏览器时的处理。
 *
 * 本地开发机可以不装浏览器，跳过是合理的；但 CI 里「跳过」等于「没验证」——
 * 流水线全绿会让人以为 UI 已经测过了。`ICOLINK_E2E_REQUIRED=1` 时把跳过
 * 变成失败（CI 的 e2e 作业会设这个变量）。
 */
function skipWithoutBrowser(t, reason) {
  if (process.env.ICOLINK_E2E_REQUIRED === '1') {
    assert.fail(`浏览器冒烟是必需的，但当前环境起不了浏览器：${reason}`);
  }
  t.skip(reason);
}

// eslint-disable-next-line max-lines-per-function -- R5 适配后旅程较长，按原测试流程逐项保留。
test('UI 冒烟：画布画出汇合与子流程，预演与设置页可用', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { core } = fakeCore(dir);
  // 令牌至少要 16 位：页面只认这个长度的 `#t=`，短了会被当成「启动信息缺失」。
  const token = 'e2e-token-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());

  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });

  // 执行环境摘要（UI-04）整栏已移除：不再占输入区上方的空间。
  assert.equal(await page.locator('#env-summary').count(), 0, '执行环境摘要栏应已删除');
  await page.waitForSelector('#send-btn', { timeout: 10_000 });

  // VIS-07 边界：禁用按钮不再靠整体透明度，文字对比度要真的可读。
  const disabledState = await page.evaluate(() => {
    const el = document.querySelector('#send-btn');
    const style = getComputedStyle(el);
    const parse = (value) => {
      const nums = (value.match(/[\d.]+/g) || []).map(Number);
      // color(srgb 0.92 0.95 0.98) 的分量是 0..1，rgb() 是 0..255。
      return nums.length === 3 && nums.every((n) => n <= 1) ? nums.map((n) => n * 255) : nums;
    };
    const lum = ([r, g, b]) => {
      const [R, G, B] = [r, g, b].map((v) => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * R + 0.7152 * G + 0.0722 * B;
    };
    const [r, g, b] = parse(style.color);
    const [br, bg, bb] = parse(style.backgroundColor);
    const [light, dark] = [lum([r, g, b]), lum([br, bg, bb])].sort((x, y) => y - x);
    return {
      disabled: el.disabled,
      opacity: style.opacity,
      ratio: (light + 0.05) / (dark + 0.05),
    };
  });
  assert.equal(disabledState.disabled, true, '未输入时发送按钮应禁用');
  assert.equal(disabledState.opacity, '1', '禁用按钮不应再整体降透明度');
  assert.ok(disabledState.ratio >= 4.5, `禁用按钮文字对比度应 ≥ 4.5，实际 ${disabledState.ratio.toFixed(2)}`);

  // 右侧工作台模板库：预置模板出现在抽屉，点开之后画布上有汇合与子流程节点。
  await openWorkflowLibrary(page);
  const items = page.locator('#wf-templates button');
  const count = await items.count();
  let opened = false;
  for (let index = 0; index < count; index += 1) {
    const text = await items.nth(index).innerText();
    if (text.includes('并行')) {
      await items.nth(index).click();
      opened = true;
      break;
    }
  }
  assert.equal(opened, true, '模板库应能选中预置模板');
  await page.waitForFunction(
    () =>
      document.getElementById('graph-pane')?.dataset.mode === 'edit' &&
      !document.getElementById('graph-pane')?.classList.contains('is-library-open'),
    null,
    { timeout: 10_000 },
  );
  await openAdvancedEditor(page);
  await page.waitForSelector('.wf-node.kind-join', { timeout: 10_000 });
  assert.equal(await page.locator('.wf-node.kind-join').count(), 1, '汇合节点应画出来');
  assert.equal(await page.locator('.wf-node.kind-subflow').count(), 1, '子工作流节点应画出来');
  // 高级编辑会展开检查器抽屉；先收起，避免悬浮抽屉遮挡画布节点。
  if (await page.locator('#wf-inspector').isVisible()) await page.click('#wf-inspector-toggle');
  await page.waitForFunction(() => document.getElementById('wf-inspector')?.hidden === true);

  // VIS-03：统一节点结构（类型图标 + 状态徽标），且打开模板会自动适应画布。
  const nodeCount = await page.locator('.wf-node').count();
  assert.equal(await page.locator('.wf-node .wf-node-icon svg use').count(), nodeCount);
  assert.equal(await page.locator('.wf-node .wf-node-status').count(), nodeCount);

  // 检查器（Batch 4d）：点一个节点，右侧必须真的画出标题字段与说明卡，
  // 而不是只有面板容器。节点面板迁到 workflows/inspector.js 后，这条是唯一回归。
  await page.locator('.wf-node.kind-join').click();
  await page.waitForFunction(
    () => (document.querySelector('#wf-inspector')?.innerText || '').includes('标题'),
    null,
    { timeout: 5_000 },
  );
  const inspectorText = await page.locator('#wf-inspector').innerText();
  assert.match(inspectorText, /这个节点做什么/, '说明卡应渲染');
  assert.match(inspectorText, /汇合|全部|上游/, '汇合节点应说明判定方式');
  // 删除节点是面板里唯一的危险动作：实心警示按钮并占满整行，不能只是普通安静按钮。
  const deleteNode = page.locator('#wf-inspector .wf-actions .btn-danger');
  assert.equal(await deleteNode.count(), 1, '节点面板应有醒目的删除节点按钮');
  assert.match(await deleteNode.innerText(), /删除节点/);
  const actionBox = await page.locator('#wf-inspector .wf-actions').boundingBox();
  const deleteBox = await deleteNode.boundingBox();
  assert.ok(
    actionBox && deleteBox && deleteBox.width >= actionBox.width - 1,
    `删除节点按钮应占满整行：${JSON.stringify({ actionBox, deleteBox })}`,
  );
  const restingBg = await deleteNode.evaluate((el) => getComputedStyle(el).backgroundColor);
  await deleteNode.hover();
  const hoveredBg = await deleteNode.evaluate((el) => getComputedStyle(el).backgroundColor);
  assert.equal(hoveredBg, restingBg, '悬停删除节点时仍应保持警示色背景，不能被普通按钮灰底覆盖');
  const canvasBox = await page.locator('#wf-canvas').boundingBox();
  const nodeBoxes = await page
    .locator('.wf-node')
    .evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().toJSON()));
  // 右侧工作台较窄时 Fit 保持 65% 可读下限，可能提示部分节点在视野外；能全放下时逐个核对在画布内。
  if (await page.locator('#wf-zoom-note').isVisible()) {
    const notice = await page.locator('#wf-zoom-note').getAttribute('title');
    assert.match(notice, /65% 可读下限|部分节点在视野外/);
    assert.equal(
      (await page.locator('#wf-zoom-note').innerText()).trim(),
      '',
      '适配提示只显示图标，不显示长句',
    );
    assert.ok(Number((await page.locator('#wf-zoom').innerText()).replace('%', '')) >= 65);
  } else {
    for (const box of nodeBoxes) {
      assert.ok(box.left >= canvasBox.x - 2, '节点应在画布内（左）');
      assert.ok(box.right <= canvasBox.x + canvasBox.width + 2, '节点应在画布内（右）');
      assert.ok(box.top >= canvasBox.y - 2, '节点应在画布内（上）');
      assert.ok(box.bottom <= canvasBox.y + canvasBox.height + 2, '节点应在画布内（下）');
    }
  }
  // 检查器抽屉看过后收起，继续操作画布工具条。
  if (await page.locator('#wf-inspector').isVisible()) await page.click('#wf-inspector-toggle');
  await page.waitForFunction(() => document.getElementById('wf-inspector')?.hidden === true);

  // 远景（<60%）只留图标/标题/状态点；中景保留一行说明。
  for (let index = 0; index < 7; index += 1) await page.click('#wf-zoom-out');
  await page.waitForSelector('.wf-canvas.is-zoom-far', { timeout: 5_000 });
  assert.equal(
    await page
      .locator('.wf-node.kind-agent .wf-node-body')
      .first()
      .evaluate((node) => getComputedStyle(node).display),
    'none',
    '远景应隐藏节点说明',
  );
  await page.click('#wf-fit');
  await page.waitForFunction(() => !document.querySelector('.wf-canvas')?.classList.contains('is-zoom-far'));

  // 连线选中：加粗 + 强调色，且不影响之后的节点操作。
  await page.locator('#wf-edges .wf-edge-hit').first().click({ force: true });
  await page.waitForSelector('#wf-edges .wf-edge.is-selected', { timeout: 5_000 });
  assert.equal(await page.locator('#wf-edges .wf-edge.is-selected').count(), 1);

  // 节点上直接显示汇合策略与引用的模板（U04），不必点开属性面板。
  assert.match(await page.locator('.wf-node.kind-join').innerText(), /任一成功/);
  assert.match(await page.locator('.wf-node.kind-subflow').innerText(), /子流程：取数/);

  // 节点说明（UI-05）：点开汇合，先用一句话说清「任一成功」与上游是谁，
  // 而不是让人从 joinMode=any 反推。
  await page.locator('.wf-node.kind-join').click();
  await page.waitForSelector('.wf-explain', { timeout: 5_000 });
  const joinExplain = await page.locator('.wf-explain').innerText();
  assert.match(joinExplain, /任意一个上游成功就继续/);
  assert.match(joinExplain, /上游：方案 A、方案 B/);
  assert.match(joinExplain, /被条件跳过的分支不算成功/);
  await page.click('#wf-inspector-toggle');
  await page.waitForFunction(() => document.getElementById('wf-inspector')?.hidden === true);

  // 小地图（U04）：节点矩形 + 视口矩形；点一下会平移画布。
  await page.waitForSelector('#wf-minimap:not([hidden])');
  assert.equal(await page.locator('#wf-minimap .mm-node').count(), 6);
  assert.equal(await page.locator('#wf-minimap .mm-view').count(), 1);

  // 节点搜索（U04）：命中高亮 + 计数；清空后恢复。
  await page.fill('#wf-search', '方案 A');
  await page.waitForFunction(() => document.querySelectorAll('.wf-node.is-search-hit').length === 1);
  assert.match(await page.locator('#wf-search-count').innerText(), /1/);
  await page.fill('#wf-search', '');
  await page.waitForFunction(() => document.querySelectorAll('.wf-node.is-search-hit').length === 0);

  // 键盘连线（C04-1）：出口 Enter 选起点，目标节点 Enter 落点。
  const edgeCount = await page.locator('#wf-edges path.wf-edge').count();
  await page.locator('.wf-node[data-id="b"] .wf-port.out').focus();
  await page.keyboard.press('Enter');
  await page.locator('.wf-node[data-id="d"]').focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(
    (before) => document.querySelectorAll('#wf-edges path.wf-edge').length === before + 1,
    edgeCount,
  );
  assert.match(await page.locator('.wf-node[data-id="d"]').innerText(), /依赖 2/);

  // 拖动中断（C01-3）：pointercancel 后节点回到按下时的位置，不留拖动态。
  const beforeDrag = await page.evaluate(() => {
    const node = document.querySelector('.wf-node[data-id="a"]');
    return { left: node.style.left, top: node.style.top };
  });
  await page.evaluate(() => {
    const node = document.querySelector('.wf-node[data-id="a"]');
    const rect = node.getBoundingClientRect();
    node.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: rect.left + 10,
        clientY: rect.top + 10,
      }),
    );
    window.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        cancelable: true,
        clientX: rect.left + 120,
        clientY: rect.top + 120,
      }),
    );
    window.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true }));
  });
  const afterDrag = await page.evaluate(() => {
    const node = document.querySelector('.wf-node[data-id="a"]');
    return {
      left: node.style.left,
      top: node.style.top,
      dragging: node.classList.contains('is-dragging'),
    };
  });
  assert.deepEqual({ left: afterDrag.left, top: afterDrag.top }, beforeDrag, '取消拖动要回到原位');
  assert.equal(afterDrag.dragging, false, '拖动状态必须复位');

  // 网格步长（U04 尾项）：换档后背景点阵立刻跟着变，并记住选择。
  await page.selectOption('#wf-grid', '40');
  const gridState = await page.evaluate(() => ({
    css: getComputedStyle(document.getElementById('wf-canvas')).getPropertyValue('--wf-grid').trim(),
    background: getComputedStyle(document.getElementById('wf-canvas')).backgroundSize,
    stored: localStorage.getItem('icolink.wf.grid'),
  }));
  assert.equal(gridState.css, '40px');
  assert.equal(gridState.background, '40px 40px');
  assert.equal(gridState.stored, '40');
  await page.selectOption('#wf-grid', '20');

  // 多选（U04）：Shift 点选两个节点 → 标 is-multi；Delete 批量删除后撤销回来。
  await page.locator('.wf-node[data-id="a"]').click();
  if (await page.locator('#wf-inspector').isVisible()) await page.click('#wf-inspector-toggle');
  await page.locator('.wf-node[data-id="b"]').click({ modifiers: ['Shift'] });
  assert.equal(await page.locator('.wf-node.is-multi').count(), 1, '主选之外的节点标 is-multi');
  await page.locator('.wf-node[data-id="b"]').press('Delete');
  await page.waitForSelector('#confirm-dialog[open]');
  assert.match(await page.locator('#confirm-detail').innerText(), /相连的线/);
  await page.click('#confirm-ok');
  await page.waitForFunction(() => document.querySelectorAll('.wf-node').length === 4);
  await page.locator('#wf-canvas').focus();
  await page.keyboard.press('Control+z');
  await page.waitForFunction(() => document.querySelectorAll('.wf-node').length === 6, null, {
    timeout: 5_000,
  });

  // 属性分组折叠（U04）：点节点后按段折叠，再展开。
  await page.locator('.wf-node[data-id="a"]').click();
  await page.waitForSelector('#wf-inspector details.wf-inspector-section');
  const sectionCount = await page.locator('#wf-inspector details.wf-inspector-section').count();
  assert.ok(sectionCount >= 2, `属性面板应有可折叠分组，实际 ${sectionCount}`);
  const firstSection = page.locator('#wf-inspector details.wf-inspector-section').first();
  await firstSection.locator('summary').click();
  assert.equal(await firstSection.evaluate((el) => el.open), false, '点标题应折叠');
  await firstSection.locator('summary').click();
  assert.equal(await firstSection.evaluate((el) => el.open), true, '再点应展开');
  await page.click('#wf-inspector-toggle');
  await page.waitForFunction(() => document.getElementById('wf-inspector')?.hidden === true);

  // 小地图点击定位：世界层的 transform 会变（放在最后，平移可能把节点挪到
  // 小地图下面，影响后续点击）。
  await page.waitForTimeout(120);
  const beforePan = await page.evaluate(() => document.getElementById('wf-world').style.transform);
  const mapBox = await page.locator('#wf-minimap').boundingBox();
  // 点小地图右下角（远离适配视图的居中位置，确保定位产生可见平移）。
  await page.mouse.click(mapBox.x + mapBox.width - 8, mapBox.y + mapBox.height - 8);
  await page.waitForFunction(
    (before) => document.getElementById('wf-world').style.transform !== before,
    beforePan,
    { timeout: 2_000 },
  );
  const afterPan = await page.evaluate(() => document.getElementById('wf-world').style.transform);
  assert.notEqual(afterPan, beforePan, '点小地图应当平移画布');

  // 预演：必须与服务端执行计划一致——汇合策略、子工作流展开后的任务都在里面。
  await clickWorkflowMore(page, '#wf-preview');
  await page.waitForSelector('#wf-preview-dialog[open]', { timeout: 5_000 });
  const preview = await page.locator('#wf-preview-body').innerText();
  assert.match(preview, /汇合/);
  assert.match(preview, /任一成功/);
  // 子模板的两个任务（取数 / 校验）必须出现在预演里：展开发生在服务端。
  assert.match(preview, /取数/);
  assert.match(preview, /校验/);
  await page.click('#wf-preview-cancel');

  // 模板库换模板也要走三选一（UI-01），不能悄悄丢掉草稿。
  await openWorkflowLibrary(page);
  await page.locator('#wf-templates .wf-template').filter({ hasText: '子流程：取数' }).click();
  await page.waitForSelector('#unsaved-dialog[open]', { timeout: 5_000 });
  assert.match(await page.locator('#unsaved-save').innerText(), /保存并继续/);
  await page.click('#unsaved-cancel');
  assert.equal(await page.locator('#unsaved-dialog[open]').count(), 0);
  assert.equal(await page.locator('.wf-node.kind-join').count(), 1, '取消后应留在原模板');
  await closeWorkflowLibrary(page);

  // 示例对话框：列表渲染与关闭（在模板库抽屉里入口可达）。
  await openWorkflowLibrary(page);
  await page.click('#wf-examples');
  await page.waitForSelector('#wf-example-dialog[open]', { timeout: 5_000 });
  assert.ok((await page.locator('#wf-example-list .wf-example').count()) > 0, '示例列表应有卡片');
  await page.click('#wf-example-close');
  assert.equal(await page.locator('#wf-example-dialog[open]').count(), 0);
  await closeWorkflowLibrary(page);

  // R5：自动化总览是覆盖在会话上方的抽屉，不换页、不丢弃工作流草稿；关闭后仍在画布。
  await page.click('#wf-layout');
  await clickRail(page, '#nav-triggers');
  await page.waitForSelector('#automation-drawer:not([hidden])', { timeout: 5_000 });
  assert.equal(await page.locator('#unsaved-dialog[open]').count(), 0, '打开覆盖抽屉无需离开画布');
  await page.click('#nav-sessions');
  await page.waitForFunction(() => document.getElementById('automation-drawer')?.hidden === true);
  assert.equal(await page.locator('#view-workflows').isVisible(), true, '关闭抽屉后仍在工作流画布');
  assert.ok((await page.locator('#wf-templates .wf-template').count()) >= 0);

  // 设置页：C02 加的「隔离与权限」不能因为一次改动被整块吞掉；
  // MCP 客户端表单要能看到工作区根与配额（U01 补齐的字段）。
  await clickRail(page, '#open-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  const settings = await page.locator('#settings-dialog').innerText();
  assert.match(settings, /隔离与权限/);
  assert.equal(await page.locator('#mcp-client-id').isVisible(), false, '默认只显示基础设置');
  // 搜索优先于层级：还没开高级，搜 mcp 也能看到。
  await page.fill('#set-search', 'mcp');
  assert.equal(await page.locator('#mcp-client-id').isVisible(), true, '搜索命中不受层级限制');
  await page.fill('#set-search', '');
  await page.check('#set-advanced');
  assert.equal(await page.locator('#set-search-note').isHidden(), true);
  const advancedText = await page.locator('#settings-dialog').innerText();
  assert.match(advancedText, /允许的工作目录/);
  assert.match(advancedText, /配额：活跃任务/);

  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

// eslint-disable-next-line max-lines-per-function -- R5 适配后旅程较长，按原测试流程逐项保留。
test('UI 冒烟：触发器测试对话框只校验、不启动', async (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-trg-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const alpha = path.join(base, 'alpha');
  const beta = path.join(base, 'beta');
  fs.mkdirSync(path.join(alpha, 'docs'), { recursive: true });
  fs.mkdirSync(beta, { recursive: true });
  fs.writeFileSync(path.join(alpha, 'watch.txt'), 'x');
  fs.writeFileSync(path.join(alpha, 'docs', 'report.md'), '# 报告');
  // 目录里有疑似凭据：预检必须让人显式确认，不能只给一条警告。
  fs.writeFileSync(path.join(alpha, 'docs', '.env'), 'TOKEN=do-not-share');

  const globalRoots = [alpha, beta];
  const workflows = seedTemplates(alpha);
  const workflow = workflows.list()[0];
  const projects = new ProjectStore(path.join(base, 'projects.json'), { globalRoots: () => globalRoots });
  const created = projects.create({ name: 'A 项目', cwd: alpha, allowedRoots: [alpha] }, { globalRoots });
  assert.equal(created.ok, true, created.error);
  const target = projects.create({ name: 'B 项目', cwd: beta, allowedRoots: [beta] }, { globalRoots });
  assert.equal(target.ok, true, target.error);
  // 预置一条 A → B 的共享，供撤销用例使用。
  const projectShares = new ProjectShareStore(path.join(base, 'shares.json'), {
    projects,
    globalRoots: () => globalRoots,
  });
  projectShares.create({
    fromProjectId: created.project.id,
    toProjectId: target.project.id,
    paths: ['docs'],
    allowSensitive: true,
  });

  const runs = new Map();
  const orchestrator = {
    started: [],
    async start(input) {
      this.started.push(input);
      // publicRun() 会读 harnessIds：缺了它路由会在运行已启动之后抛 500，
      // 界面上就是「跑起来了但弹出服务内部错误」。夹具按真实形状给。
      return {
        id: 'run_e2e0002',
        state: 'RUNNING',
        harnessIds: ['claude'],
        tasks: [],
        steps: [],
      };
    },
  };
  const core = {
    workflows,
    projects,
    projectShares,
    triggers: new TriggerStore(path.join(base, 'triggers.json')),
    config: {
      settings: { workspaceRoots: [alpha], sandbox: { mode: 'off' }, budget: {} },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () => [],
      findHarness: (id) => ({ id, name: id, detected: true }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
    },
    store: {
      file: path.join(base, 'runs.json'),
      get: (id) => runs.get(id) || null,
      storage: { readRun: (id) => runs.get(id) || null },
      list: () => [],
    },
    orchestrator,
  };
  const manager = new TriggerManager({ core, store: core.triggers });
  core.triggerManager = manager;

  const trigger = core.triggers.create(
    { name: 'E2E 触发', workflowId: workflow.id, type: 'manual' },
    { workflow, harnessIds: HARNESSES, validate: validateTrigger },
  );
  assert.equal(trigger.ok, true, trigger.error);

  const token = 'e2e-trigger-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());

  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await clickRail(page, '#nav-triggers');
  await page.waitForSelector('#trg-list .trg-item', { timeout: 10_000 });
  await page.click('#trg-list .trg-item');
  await page.waitForSelector('#trg-test:not([disabled])', { timeout: 5_000 });
  // VIS-05：表单分区与「仅手动」健康标题；分区不是新字段，原有控件都还在。
  assert.equal((await page.locator('.trg-section-title').count()) >= 4, true);
  assert.match(await page.locator('#trg-status').innerText(), /仅手动触发/);
  assert.deepEqual(
    await page.locator('#trg-status .trg-status-heading').allInnerTexts(),
    ['定义状态', '调度状态', '执行历史'],
    '状态区应把定义、调度与执行历史分开',
  );
  assert.equal(await page.locator('#trg-status .trg-status-block').count(), 3);
  assert.match(await page.locator('#trg-list .trg-item').first().innerText(), /仅手动/);
  await page.click('#trg-test');
  await page.waitForSelector('#trg-test-panel:not([hidden])', { timeout: 5_000 });

  const sub = await page.locator('#trg-test-sub').innerText();
  assert.match(sub, /可以启动|Can start/);
  const body = await page.locator('#trg-test-body').innerText();
  assert.match(body, /权限与模板/);
  // 测试不启动运行：编排层一次都不该被调用。
  assert.equal(orchestrator.started.length, 0);
  assert.equal(
    (await page.locator('#trg-test-note').innerText()).trim(),
    '',
    '测试说明收进使用指南，不在测试对话框里重复',
  );

  // 未保存修改（UI-01）：切视图必须三选一，不能悄悄丢草稿，也不能悄悄离开。
  await page.click('#trg-test-close');
  await page.fill('#trg-name', '草稿-未保存');
  await page.waitForSelector('#trg-form-hint:not([hidden])');
  await page.click('#nav-sessions');
  await page.waitForSelector('#unsaved-dialog[open]', { timeout: 5_000 });
  // 取消：留在自动化总览抽屉，草稿还在。
  await page.click('#unsaved-cancel');
  assert.equal(await page.locator('#automation-drawer').isVisible(), true);
  assert.equal(await page.locator('#trg-name').inputValue(), '草稿-未保存');

  // 放弃修改：关闭抽屉并丢掉草稿；再回来看到的是已保存的配置。
  await page.click('#nav-sessions');
  await page.waitForSelector('#unsaved-dialog[open]');
  await page.click('#unsaved-discard');
  await page.waitForFunction(() => document.getElementById('automation-drawer')?.hidden === true);
  assert.equal(await page.evaluate(() => document.body.dataset.view), 'sessions');
  const refreshed = page.waitForResponse(
    (resp) => resp.url().includes('/api/triggers') && resp.request().method() === 'GET',
  );
  await clickRail(page, '#nav-triggers');
  await refreshed;
  await page.waitForTimeout(150);
  assert.notEqual(
    await page.locator('#trg-name').inputValue(),
    '草稿-未保存',
    '放弃修改后不能再把草稿带回来',
  );

  // 口令只写 + 人工触发（复审 P1/P2）：编辑不能清空口令，界面也必须点得动。
  const secured = core.triggers.create(
    {
      name: 'E2E 口令',
      workflowId: workflow.id,
      type: 'webhook',
      secret: 's3cret',
      limits: { minIntervalSec: 0, maxRunsPerHour: 10 },
    },
    { workflow, harnessIds: HARNESSES, validate: validateTrigger },
  );
  assert.equal(secured.ok, true, secured.error);
  // 已经切走过一次，这里没有脏标记：回会话再进触发器，强制刷新列表。
  await page.click('#nav-sessions');
  await clickRail(page, '#nav-triggers');
  await page.waitForSelector(`#trg-list .trg-item[data-id="${secured.trigger.id}"]`);
  await page.click(`#trg-list .trg-item[data-id="${secured.trigger.id}"]`);
  assert.equal(await page.locator('#trg-secret').inputValue(), '', '编辑时不能回填明文口令');
  assert.match(await page.locator('#trg-secret-state').innerText(), /已设置口令/);
  assert.equal(await page.locator('#trg-secret-clear').isVisible(), true);
  assert.match(await page.locator('.trg-health-text strong').innerText(), /等待外部调用/);

  // Webhook 接入信息（UI-03）：路径、两个头、去重窗口要直接写出来，
  // 不能让人去翻 README；口令仍然是只写字段，界面上只出现占位符。
  const webhookText = await page.locator('#trg-status').innerText();
  assert.match(webhookText, /Webhook 接入信息/);
  assert.match(webhookText, /\/api\/triggers\/trg_[a-z0-9]+\/fire/);
  assert.match(webhookText, /Authorization/);
  assert.match(webhookText, /Bearer/);
  assert.match(webhookText, /x-icolink-trigger-secret/);
  assert.match(webhookText, /600 秒/);
  assert.equal(webhookText.includes('s3cret'), false, '界面上不能出现口令明文');

  await page.fill('#trg-name', 'E2E 口令改名');
  // 有未保存修改：测试/触发必须禁用，否则跑的是磁盘上的旧配置。
  assert.equal(await page.locator('#trg-fire').isDisabled(), true);
  assert.equal(await page.locator('#trg-test').isDisabled(), true);
  await page.click('#trg-save');
  await page.waitForFunction(() => document.querySelector('#trg-form-hint')?.hidden === true);
  assert.equal(core.triggers.get(secured.trigger.id).name, 'E2E 口令改名');
  assert.equal(core.triggers.get(secured.trigger.id).secret, 's3cret', '保存不能清掉口令');

  const beforeFire = orchestrator.started.length;
  await page.click('#trg-fire');
  await page.waitForTimeout(300);
  assert.equal(orchestrator.started.length, beforeFire + 1, '设了口令也要能从界面手动触发');

  // 停用后人工触发仍可跑一次，但不会重新启用。用界面停用：既验证开关本身，
  // 也验证健康块会立刻从「正在监听」变成「已停用」，而不是只写一句「已启用」。
  await page.uncheck('#trg-enabled');
  await page.click('#trg-save');
  await page.waitForFunction(() => document.querySelector('#trg-form-hint')?.hidden === true);
  await page.waitForFunction(
    () => document.querySelector('.trg-health')?.textContent.includes('已停用'),
    null,
    { timeout: 5_000 },
  );
  assert.equal(core.triggers.get(secured.trigger.id).enabled, false);
  const beforeManual = orchestrator.started.length;
  await page.click('#trg-fire');
  await page.waitForTimeout(300);
  assert.equal(orchestrator.started.length, beforeManual + 1);
  assert.equal(core.triggers.get(secured.trigger.id).enabled, false);

  // 文件监听默认递归：测试结果要能看见「递归」，不是旧文案的「不递归」。
  const fileTrigger = core.triggers.create(
    {
      name: 'E2E 监听',
      workflowId: workflow.id,
      type: 'file',
      files: { paths: ['docs'], debounceSec: 30 },
    },
    { workflow, harnessIds: HARNESSES, validate: validateTrigger },
  );
  assert.equal(fileTrigger.ok, true, fileTrigger.error);
  await page.click('#nav-sessions');
  await clickRail(page, '#nav-triggers');
  await page.click(`#trg-list .trg-item[data-id="${fileTrigger.trigger.id}"]`);
  assert.equal(await page.locator('#trg-recursive').isChecked(), true);
  const fileStatus = await page.locator('#trg-status').innerText();
  assert.match(fileStatus, /文件监听/);
  assert.match(fileStatus, /递归子目录/);
  // 未保存时测试/触发是禁用的：服务端只有旧配置，不能拿它冒充新配置。
  await page.fill('#trg-name', 'E2E 监听改名');
  assert.equal(await page.locator('#trg-test').isDisabled(), true, '未保存时不能测试旧配置');
  await page.click('#trg-save');
  await page.waitForSelector('#trg-test:not([disabled])');
  assert.equal(core.triggers.get(fileTrigger.trigger.id).name, 'E2E 监听改名');
  await page.click('#trg-test');
  await page.waitForSelector('#trg-test-panel:not([hidden])');
  assert.match(await page.locator('#trg-test-body').innerText(), /递归/);
  await page.click('#trg-test-close');
  await page.waitForFunction(() => document.getElementById('trg-test-panel')?.hidden === true);

  // 新建自动化（R5）：在当前抽屉内用紧凑表单子面板创建，不跳页、不弹模态。
  await page.click('#trg-new');
  await page.waitForFunction(
    () => document.getElementById('trg-form-title')?.textContent === '新建自动化',
    null,
    { timeout: 5_000 },
  );
  assert.equal(await page.locator('#view-triggers').count(), 0, '旧独立触发器整页已移除');
  await page.fill('#trg-name', 'E2E 向导');
  await page.selectOption('#trg-workflow', workflow.id);
  await page.selectOption('#trg-type', 'schedule');
  await page.fill('#trg-every', '600');
  await page.fill('#trg-params', 'target=docs');
  await page.click('#trg-save');
  await page.waitForFunction(
    () => [...document.querySelectorAll('.toast')].some((node) => node.textContent.includes('已保存')),
    null,
    { timeout: 5_000 },
  );
  await page.waitForSelector('#trg-list .trg-item.is-current', { timeout: 5_000 });
  await page.click('#trg-test');
  await page.waitForSelector('#trg-test-panel:not([hidden])', { timeout: 10_000 });
  assert.match(await page.locator('#trg-test-body').innerText(), /权限与模板/);
  await page.click('#trg-test-close');
  const wizCreated = core.triggers.list().find((item) => item.name === 'E2E 向导');
  assert.ok(wizCreated, '抽屉内保存后应该有一条触发器');
  assert.equal(wizCreated.schedule.everySec, 600);
  assert.equal(wizCreated.workflowId, workflow.id);
  // 状态面板先回答「在不在监听」，而不是只写「已启用」。
  await page.waitForFunction(
    () => document.querySelector('.trg-health')?.textContent.includes('正在监听'),
    null,
    { timeout: 5_000 },
  );

  // 跨项目共享（U03/U05）：预检规范化路径 + 目录类型；撤销后列表与后端都清空。
  await page.click('#nav-sessions');
  await openProjectDialog(page, created.project.id);
  await page.waitForSelector('#share-outgoing li', { timeout: 5_000 });

  // 共享表单改竖排后，字段仍应全在；滚到底时标题与关闭按钮不能跟着滚走。
  assert.equal(await page.locator('#project-shares .share-compose .field').count(), 2);
  const sheetBody = page.locator('#project-dialog .sheet-body');
  await sheetBody.evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  const headPinned = await page.locator('#project-dialog .sheet-head').evaluate((head) => {
    const rect = head.getBoundingClientRect();
    const dialog = head.closest('dialog').getBoundingClientRect();
    return rect.top >= dialog.top - 1 && rect.bottom <= dialog.bottom + 1;
  });
  assert.equal(headPinned, true, '对话框滚到底后标题不应滚出视口');
  await sheetBody.evaluate((node) => {
    node.scrollTop = 0;
  });

  // 只读目录浏览（U04 尾项）：打开浏览器 → 进入 docs → 把目录加入共享路径。
  // 纯 Web 没有原生选择器，这里验证服务端列目录与前端写回是同一条链。
  await page.click('#share-browse');
  await page.waitForSelector('#share-picker:not([hidden])', { timeout: 5_000 });
  await page.waitForSelector('#share-picker-list .share-picker-item', { timeout: 5_000 });
  const pickerRoot = await page.locator('#share-picker-list').innerText();
  assert.match(pickerRoot, /docs/);
  assert.equal(pickerRoot.includes('.icolink'), false, '内部目录不该出现在选择器里');
  await page.locator('#share-picker-list .share-picker-name').filter({ hasText: 'docs' }).click();
  await page.waitForFunction(
    () => document.querySelector('#share-picker-path')?.textContent.includes('docs'),
    null,
    { timeout: 5_000 },
  );
  assert.match(await page.locator('#share-picker-list').innerText(), /report\.md/);
  await page.click('#share-picker-add-dir');
  assert.equal(await page.locator('#share-paths').inputValue(), 'docs');
  await page.click('#share-picker-close');
  assert.equal(await page.locator('#share-picker').isHidden(), true);

  await page.fill('#share-paths', 'docs');
  await page.selectOption('#share-target', target.project.id);
  await page.click('#share-preview');
  await page.waitForSelector('#share-preview-result:not([hidden])', { timeout: 5_000 });
  const previewText = await page.locator('#share-preview-result').innerText();
  const docsReal = fs.realpathSync.native(path.join(alpha, 'docs'));
  assert.ok(previewText.includes(docsReal), `预检要显示规范化路径，实际：${previewText}`);
  assert.match(previewText, /目录/);
  // 目录里有 .env：默认不允许直接创建，必须勾选确认。
  assert.equal(await page.locator('#share-allow-wrap').isVisible(), true);
  assert.equal(await page.locator('#share-create').isDisabled(), true);
  await page.check('#share-allow-sensitive');
  assert.equal(await page.locator('#share-create').isDisabled(), false);

  await page
    .locator('#share-outgoing li')
    .filter({ hasText: 'B 项目' })
    .getByRole('button', { name: '撤销' })
    .click();
  await page.waitForSelector('#confirm-dialog[open]');
  assert.match(await page.locator('#confirm-message').innerText(), /B 项目/);
  await page.click('#confirm-ok');
  await page.waitForFunction(() =>
    document.querySelector('#share-outgoing')?.innerText.includes('还没有共享'),
  );
  assert.equal(projectShares.list({ fromProjectId: created.project.id }).length, 0);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：MCP 客户端权限可编辑（工作区根与配额）', async (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-mcp-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const configFile = path.join(base, 'config.json');
  fs.writeFileSync(configFile, '{}');
  const configStore = new ConfigStore(
    configFile,
    path.join(base, 'capabilities.json'),
    path.join(base, 'mcp-clients.json'),
  );
  configStore.updateSettings({ workspaceRoots: [base], sandbox: { mode: 'off' }, budget: {} });

  const core = {
    config: {
      get settings() {
        return configStore.settings;
      },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () => HARNESSES.map((id) => ({ id, name: id, detected: true })),
      findHarness: (id) => ({ id, name: id, detected: true }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
      get mcpClients() {
        return configStore.mcpClients;
      },
      upsertMcpClient: (raw) => configStore.upsertMcpClient(raw),
      removeMcpClient: (id) => configStore.removeMcpClient(id),
    },
    workflows: new WorkflowStore(path.join(base, 'workflows.json')),
    projects: { get: () => null, rootsFor: (_project, roots) => roots, list: () => [] },
    store: {
      file: path.join(base, 'runs.json'),
      get: () => null,
      storage: { readRun: () => null },
      list: () => [],
    },
    orchestrator: { start: async () => ({ id: 'run_e2e0003', state: 'RUNNING' }), knowledgeOf: () => null },
  };
  const token = 'e2e-mcp-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await clickRail(page, '#open-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  // UI-02：MCP 属于高级设置，先展开。
  await page.check('#set-advanced');
  await page.waitForSelector('#mcp-client-list li', { timeout: 10_000 });

  // 新建一个最小权限客户端：只勾读取，显式配工作区根与配额。
  await page.fill('#mcp-client-id', 'work');
  await page.fill('#mcp-client-name', 'Work');
  // UI-05：Harness 不再手打 ID，用可搜索的勾选列表；结果仍写回原输入框。
  await page.click('#mcp-client-harnesses-pick');
  await page.waitForSelector('#scope-picker[open]', { timeout: 5_000 });
  await page.fill('#scope-picker-search', 'work');
  await page.waitForFunction(
    () => document.querySelectorAll('#scope-picker-list .scope-picker-item').length === 1,
  );
  await page.locator('#scope-picker-list .scope-picker-item').first().click();
  await page.fill('#scope-picker-search', 'dsh');
  await page.waitForFunction(
    () => document.querySelectorAll('#scope-picker-list .scope-picker-item').length === 1,
  );
  await page.locator('#scope-picker-list .scope-picker-item').first().click();
  // 「允许全部」与具体名单互斥：勾上后单项应不可再编辑。
  await page.check('#scope-picker-all');
  assert.equal(
    await page.locator('#scope-picker-list input[type="checkbox"]').first().isDisabled(),
    true,
    '允许全部时单项不能再勾',
  );
  await page.uncheck('#scope-picker-all');
  await page.click('#scope-picker-apply');
  assert.equal(await page.locator('#mcp-client-harnesses').inputValue(), 'workbuddy,dsh');
  await page.fill('#mcp-client-workspace-roots', base);
  await page.fill('#mcp-client-max-active', '3');
  await page.fill('#mcp-client-max-per-minute', '20');
  await page.fill('#mcp-client-workflow-ids', 'wf_aaaaaaaa,wf_bbbbbbbb');
  await page.fill('#mcp-client-workflow-projects', 'prj_aaaaaaaa,prj_bbbbbbbb');
  await page.check('#mcp-client-workflow-read');
  await page.check('#mcp-client-workflow-run');
  await page.check('#mcp-client-workflow-confirm');
  await page.click('#mcp-client-save');
  await page.waitForFunction(() =>
    document.querySelector('#mcp-client-list')?.innerText.includes('Work（work）'),
  );
  assert.deepEqual(configStore.mcpClients[0].workflows.projects, ['prj_aaaaaaaa', 'prj_bbbbbbbb']);

  const listText = await page.locator('#mcp-client-list').innerText();
  assert.match(listText, /活跃 3 \/ 每分钟 20/);
  assert.match(listText, /工作区根:/);
  assert.match(listText, /工作流权限/);
  // 内置 default 按真实权限表展示：现在是只读，不能再写「全权限」。
  assert.match(listText, /default（内置，只读）/);

  // 编辑：字段要回填，改完能保存。
  await page
    .locator('#mcp-client-list li')
    .filter({ hasText: 'Work（work）' })
    .getByRole('button', { name: '编辑' })
    .click();
  assert.equal(await page.locator('#mcp-client-max-active').inputValue(), '3');
  assert.equal(await page.locator('#mcp-client-workspace-roots').inputValue(), base);
  assert.equal(await page.locator('#mcp-client-workflow-ids').inputValue(), 'wf_aaaaaaaa,wf_bbbbbbbb');
  assert.equal(await page.locator('#mcp-client-workflow-projects').inputValue(), 'prj_aaaaaaaa,prj_bbbbbbbb');
  assert.equal(await page.locator('#mcp-client-workflow-read').isChecked(), true);
  assert.equal(await page.locator('#mcp-client-workflow-run').isChecked(), true);
  assert.equal(await page.locator('#mcp-client-workflow-confirm').isChecked(), true);
  await page.fill('#mcp-client-name', 'Work 2');
  await page.click('#mcp-client-save');
  await page.waitForFunction(() =>
    document.querySelector('#mcp-client-list')?.innerText.includes('Work 2（work）'),
  );
  assert.deepEqual(
    configStore.mcpClients[0].workflows.projects,
    ['prj_aaaaaaaa', 'prj_bbbbbbbb'],
    '仅改名字保存不能丢失或放宽 workflows.projects',
  );
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：任务视图与时间线（含向前翻页）', async (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-run-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const baseAt = Date.parse('2026-12-10T00:00:00.000Z');
  const run = {
    id: 'run_view01',
    prompt: '查看任务视图',
    mode: 'lead',
    cwd: base,
    harnessIds: ['workbuddy'],
    state: 'COMPLETED',
    outcome: 'partial',
    note: '',
    rounds: 1,
    synthesize: false,
    cancelled: false,
    timeoutMs: 0,
    createdAt: new Date(baseAt).toISOString(),
    endedAt: new Date(baseAt + 60_000).toISOString(),
    steps: [
      {
        id: 's1',
        taskId: 't1',
        harnessId: 'workbuddy',
        state: 'COMPLETED',
        label: '分析',
        deliverable: true,
        attempt: 1,
        durationMs: 1200,
        output: 'ok',
      },
      {
        id: 's2',
        taskId: 't2',
        harnessId: 'workbuddy',
        state: 'FAILED',
        label: '实现',
        deliverable: true,
        attempt: 2,
        error: '命令失败',
        output: '',
      },
    ],
    graph: {
      tasks: [
        {
          id: 't1',
          title: '分析',
          status: 'COMPLETED',
          assignedHarness: 'workbuddy',
          dependencies: [],
          attempts: 1,
          artifacts: [],
        },
        {
          id: 't2',
          title: '实现',
          status: 'FAILED',
          assignedHarness: 'workbuddy',
          dependencies: ['t1'],
          attempts: 2,
          needsHuman: true,
          artifacts: [],
        },
        {
          id: 't3',
          title: '汇合',
          status: 'PENDING',
          dependencies: ['t2'],
          join: { mode: 'quorum', count: 2 },
          artifacts: [],
        },
      ],
      nodeMap: {},
      truncated: 0,
      ok: false,
      progress: {},
    },
    events: Array.from({ length: 30 }, (_, index) => ({
      seq: index + 1,
      at: new Date(baseAt + index * 1000).toISOString(),
      kind: 'step',
      id: `e${index + 1}`,
      name: `事件 ${index + 1}`,
      harnessId: 'workbuddy',
      state: 'RUNNING',
      reason: '',
    })),
    materials: [],
    citations: [],
    crossProject: [],
    failures: [],
  };
  const jobs = {
    global: { active: 0, waiting: 0, limit: 6 },
    lanes: [],
  };
  const core = {
    workflows: new WorkflowStore(path.join(base, 'workflows.json')),
    projects: { get: () => null, rootsFor: (_project, roots) => roots, list: () => [] },
    config: {
      settings: { workspaceRoots: [base], sandbox: { mode: 'off' }, budget: {} },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () => [],
      findHarness: (id) => ({ id, name: id, detected: true }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
    },
    store: {
      file: path.join(base, 'runs.json'),
      get: (id) => (id === run.id ? run : null),
      storage: { readRun: (id) => (id === run.id ? run : null) },
      list: () => [publicRun(run)],
    },
    orchestrator: {
      start: async () => ({ id: run.id, state: 'COMPLETED' }),
      queueStats: () => jobs,
      knowledgeOf: () => null,
    },
  };
  const token = 'e2e-run-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('#run-overview:not([hidden])', { timeout: 10_000 });
  await assertRunTabsGone(page);

  // 运行概况（UI-04）：完成/失败/总任务分开计数，主要问题与技术详情可见。
  const overview = await page.locator('#run-overview').innerText();
  assert.match(overview, /本次运行概况/);
  assert.match(overview, /失败/);
  assert.match(overview, /总任务/);
  assert.match(overview, /主要问题/);
  assert.match(await page.locator('#ro-technical-text').evaluate((el) => el.textContent), /kind: /);
  // VIS-04：堆叠条按状态分段；待人工只作为附注，不单独占一段。
  assert.equal(await page.locator('#ro-progress .ro-seg').count(), 3);
  const segmentLabels = await page
    .locator('#ro-progress .ro-seg')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label')));
  assert.ok(
    segmentLabels.every((label) => /^.+ \d+ \/ 3（\d+%）$/.test(label)),
    segmentLabels.join(' | '),
  );
  assert.match(await page.locator('#ro-progress-note').innerText(), /共 3 个任务/);
  assert.match(await page.locator('#ro-human').innerText(), /其中 1 个任务需要人工处理/);
  assert.match(await page.locator('#ro-problem-kind').innerText(), /执行失败/);

  // 任务明细折叠在运行概况里；不再另设与之重复的「查看任务」按钮。
  assert.equal(await page.locator('#ro-details').isVisible(), true, '有任务时概况里应出现「任务明细」折叠块');
  assert.equal(await page.locator('#ro-tasks').count(), 0, '不应再保留与任务明细重复的「查看任务」按钮');
  await page.click('#ro-details > summary');
  await page.waitForSelector('.run-task');
  assert.equal(await page.locator('.run-task').count(), 3);
  assert.equal(await page.locator('.run-task.is-needs-human').count(), 1);
  assert.equal(await page.locator('.run-task.is-static').count(), 1, '没有输出卡片的行不应是按钮');
  const taskText = await page.locator('.run-task').allInnerTexts();
  assert.ok(
    taskText.some((line) => line.includes('汇合') && line.includes('够数即可')),
    '任务行要显示汇合策略',
  );
  // 错误诊断（UI-04）：任务行不再只甩原文，先给「标题 · 原因」。
  assert.ok(
    taskText.some((line) => line.includes('执行失败 · 命令失败')),
    `错误应可读，实际：${taskText.join(' | ')}`,
  );
  // 任务行状态固定在右侧，不再混在 meta 文本里。
  assert.equal(await page.locator('.run-task .rt-aside').count(), 3);
  assert.match(await page.locator('.run-task.is-needs-human .rt-state').innerText(), /待人工/);
  // 点有输出卡片的一行：跳到对话里的对应卡片，而不必先切页签。
  await page.click('.run-task[data-step-id="s1"]');
  await page.waitForTimeout(150);
  assert.equal(await page.locator('#channels .channel').count(), 2, '对话卡片始终可见，不再被页签藏起');

  // VIS-06：减少动态效果时，过渡被压到接近 0，但状态仍由文字/颜色表达。
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const reduced = await page
    .locator('#send-btn')
    .evaluate((node) => getComputedStyle(node).transitionDuration);
  assert.ok(Number.parseFloat(reduced) < 0.01, `reduced motion 应关闭过渡，实际 ${reduced}`);
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // VIS-07：390px 下工具条只留图标，不能被挤出视口。
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(320);
  const toolbarRight = await page
    .locator('.toolbar-actions')
    .evaluate((node) => node.getBoundingClientRect().right);
  assert.ok(toolbarRight <= 391, `工具条不应超出 390px，实际 ${toolbarRight}`);
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth <= 1),
    true,
  );

  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

async function runGuideQuickStart(page, configStore, work) {
  // 独立的快速开始模块已删除：没有卡片、没有对话框、设置里也没有重开入口。
  await page.waitForSelector('#nav-sessions', { timeout: 10_000 });
  assert.equal(await page.locator('#onboard, #onboard-card, #onboard-reopen').count(), 0);

  // 从品牌行的圆圈问号打开指南，翻到最后一步「准备第一次运行」。
  await clickRail(page, '#open-help');
  await page.waitForSelector('#help-dialog[open]', { timeout: 5_000 });
  assert.equal(await page.locator('#help-onboard, #help-settings').count(), 0);
  for (let index = 0; index < 10; index += 1) await page.click('#tour-next');
  assert.match(await page.locator('#tour-progress').innerText(), /第 11 \/ 11 步/);
  assert.equal(await page.locator('#tour-cwd').inputValue(), work);
  assert.match(await page.locator('#tour-harness-list').innerText(), /workbuddy/);
  assert.match(await page.locator('#tour-harness-note').innerText(), /2 个可用/);

  // 选「优先隔离」：保存后设置里应是 prefer，而不是悄悄留在 off。
  await page.locator('#tour-sandbox .wiz-card').filter({ hasText: '优先隔离' }).click();
  await page.locator('#tour-samples .onboard-sample').filter({ hasText: '多执行者协作' }).click();
  await page.click('#tour-apply');
  await page.waitForFunction(() => !document.querySelector('#help-dialog')?.open, null, {
    timeout: 5_000,
  });

  // 示例只填进输入框，不替用户发送。
  assert.match(await page.locator('#prompt').inputValue(), /两个执行者/);
  assert.equal(configStore.settings.sandbox.mode, 'prefer');
  assert.equal(await page.evaluate(() => window.localStorage.getItem('icolink.cwd')), work);

  // 再打开指南时，最后一步沿用现有设置（便于复看与修改）。
  await clickRail(page, '#open-help');
  await page.waitForSelector('#help-dialog[open]', { timeout: 5_000 });
  for (let index = 0; index < 10; index += 1) await page.click('#tour-next');
  assert.equal(await page.locator('#tour-cwd').inputValue(), work);
  assert.equal(await page.locator('input[name="tour-sandbox"]:checked').inputValue(), 'prefer');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#help-dialog')?.open);
}

test('UI 冒烟：使用指南最后一步整合快速开始，原独立向导已删除', async (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-onboard-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const work = path.join(base, 'work');
  fs.mkdirSync(work, { recursive: true });
  const configFile = path.join(base, 'config.json');
  fs.writeFileSync(configFile, '{}');
  const configStore = new ConfigStore(
    configFile,
    path.join(base, 'capabilities.json'),
    path.join(base, 'mcp-clients.json'),
  );
  configStore.updateSettings({ workspaceRoots: [work], sandbox: { mode: 'off' }, budget: {} });

  const core = {
    config: {
      get settings() {
        return configStore.settings;
      },
      updateSettings: (patch) => configStore.updateSettings(patch),
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      // 向导第二步要真的看到执行者：返回完整状态，而不是空列表。
      listHarnessesAsync: async () =>
        HARNESSES.map((id) => ({
          id,
          name: id,
          detected: true,
          authStatus: 'ready',
        })),
      findHarness: (id) => ({ id, name: id, detected: true, authStatus: 'ready' }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
    },
    // 全新安装：没有项目、没有历史，向导入口才该出现。
    workflows: new WorkflowStore(path.join(base, 'workflows.json')),
    triggers: new TriggerStore(path.join(base, 'triggers.json')),
    // 触发器列表要问「现在能不能跑」；没有这个桩，/api/triggers 会 500。
    triggerManager: {
      running: false,
      statusOf: () => ({
        armed: false,
        templateMissing: false,
        missingHarness: [],
        label: '',
      }),
    },
    projects: { get: () => null, rootsFor: (_project, roots) => roots, list: () => [] },
    store: {
      file: path.join(base, 'runs.json'),
      get: () => null,
      storage: { readRun: () => null },
      list: () => [],
    },
    orchestrator: {
      start: async () => ({
        id: 'run_e2e0004',
        state: 'RUNNING',
        harnessIds: ['workbuddy'],
        steps: [],
      }),
    },
  };

  const token = 'e2e-onboard-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());

  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });

  await runGuideQuickStart(page, configStore, work);

  // 示例模板（UI-06）：从右侧模板库的「书」按钮创建一份，POST 成真模板并直接打开。
  await openWorkflowLibrary(page);
  await page.waitForSelector('#wf-examples', { timeout: 5_000 });
  await page.click('#wf-examples');
  await page.waitForSelector('#wf-example-dialog[open]', { timeout: 5_000 });
  assert.match(await page.locator('#wf-example-dialog').innerText(), /并行评审/);
  await page
    .locator('.wf-example')
    .filter({ hasText: '并行评审' })
    .getByRole('button', { name: '使用这个示例' })
    .click();
  await page.waitForFunction(() => !document.querySelector('#wf-example-dialog')?.open, null, {
    timeout: 10_000,
  });
  const created = core.workflows.list().find((item) => item.name === '并行评审');
  assert.ok(created, '示例应建成一份真模板');
  assert.equal(core.workflows.get(created.id).graph.tasks.length, 4);

  // 使用指南（原帮助）：F1 打开，蒙版分步；底部只保留上一步 / 下一步，不再有快捷入口。
  await page.keyboard.press('F1');
  await page.waitForSelector('#help-dialog[open]', { timeout: 5_000 });
  assert.match(await page.locator('#help-dialog').innerText(), /欢迎使用 icolink/);
  assert.equal(await page.locator('#help-dialog .tour-step:not([hidden])').count(), 1);
  assert.match(await page.locator('#tour-progress').innerText(), /第 1 \/ 11 步/);
  assert.equal(await page.locator('#help-onboard, #help-settings').count(), 0);
  assert.equal(
    /快速开始|打开设置/.test(await page.locator('#help-dialog .tour-foot').innerText()),
    false,
    '指南底部不应再有快速开始 / 打开设置',
  );
  await page.click('#tour-next');
  assert.match(await page.locator('#help-dialog').innerText(), /三个词/);
  assert.match(await page.locator('#tour-progress').innerText(), /第 2 \/ 11 步/);
  await page.click('#tour-prev');
  assert.match(await page.locator('#help-dialog').innerText(), /欢迎使用 icolink/);
  // 原散落在触发器测试对话框的说明，已迁到第 6 步（触发器）。
  for (let index = 0; index < 5; index += 1) await page.click('#tour-next');
  assert.match(await page.locator('#tour-progress').innerText(), /第 6 \/ 11 步/);
  assert.match(
    await page.locator('#help-dialog').innerText(),
    /测试只校验，不会创建运行，也不占去重与限频窗口/,
  );
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#help-dialog')?.open, null, {
    timeout: 5_000,
  });

  // UI-07 窄屏：两栏改为上下堆叠，状态/配置落到下方，页面不横向溢出。
  await clickRail(page, '#nav-triggers');
  await page.waitForSelector('#trg-form', { timeout: 5_000 });
  await page.setViewportSize({ width: 760, height: 900 });
  // 侧栏收起有 220ms 过渡：等它走完再量，否则会量到动画中的位置。
  await page.waitForTimeout(320);
  assert.equal(
    await page.locator('.trg-body').evaluate((el) => getComputedStyle(el).flexDirection),
    'column',
  );
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, `窄屏不应横向溢出，实际多出 ${overflow}px`);
  const formBox = await page.locator('#trg-form').boundingBox();
  const statusBox = await page.locator('#trg-status').boundingBox();
  assert.ok(statusBox.y >= formBox.y + 120, '状态面板应落在表单下方');
  assert.ok(
    Math.abs(statusBox.width - formBox.width) <= 2 && statusBox.width >= 400,
    `状态面板应占满可用宽度：${JSON.stringify({ status: statusBox.width, form: formBox.width })}`,
  );

  await page.setViewportSize({ width: 1360, height: 900 });
  await page.evaluate(() => document.getElementById('nav-sessions')?.click());
  await openWorkflowLibrary(page);
  await page.waitForSelector('.wf-body', { state: 'attached' });
  await page.setViewportSize({ width: 760, height: 900 });
  await page.waitForTimeout(320);
  await page.click('#wb-tab-graph');
  await page.waitForFunction(() => document.getElementById('graph-pane')?.offsetParent !== null);
  const wfNarrowOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  assert.ok(wfNarrowOverflow <= 1, `窄屏右侧模板库不应横向溢出，实际多出 ${wfNarrowOverflow}px`);
  await closeWorkflowLibrary(page);
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.waitForTimeout(200);

  // 从窄屏拉回宽屏后侧栏保持收起，先展开侧栏再从「更多」进入设置。
  if (
    await page.evaluate(() => document.querySelector('.window')?.classList.contains('is-sidebar-collapsed'))
  ) {
    await page.click('#show-sidebar');
    await page.waitForTimeout(260);
  }
  // VIS-07 主题矩阵：显式深色 / 浅色都要落到 <html data-theme>。
  await clickRail(page, '#open-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  await page.selectOption('#set-theme', 'dark');
  // 主题预览会改 CSS 变量；用 DOM 点击避开 Playwright 的稳定性重试。
  await page.evaluate(() => document.querySelector('#save-settings')?.click());
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark', null, {
    timeout: 5_000,
  });
  await page.selectOption('#set-theme', 'light');
  await page.evaluate(() => document.querySelector('#save-settings')?.click());
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light', null, {
    timeout: 5_000,
  });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#settings-dialog')?.open);

  // UI-07 全语言：切到英文后，新加的三块界面不应残留中文。
  await clickRail(page, '#open-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  await page.selectOption('#set-locale', 'en');
  const reloaded = page.waitForEvent('load');
  await page.click('#save-settings');
  await reloaded;
  await page.waitForSelector('#nav-sessions', { timeout: 10_000 });
  assert.equal(await page.evaluate(() => document.documentElement.lang), 'en');

  await page.keyboard.press('F1');
  await page.waitForSelector('#help-dialog[open]', { timeout: 5_000 });
  const helpEn = await page.locator('#help-dialog').innerText();
  assert.equal(/[\u4e00-\u9fff]/.test(helpEn), false, `帮助仍有中文：${helpEn}`);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#help-dialog')?.open);

  await page.keyboard.press('F1');
  await page.waitForSelector('#help-dialog[open]', { timeout: 5_000 });
  for (let index = 0; index < 10; index += 1) await page.click('#tour-next');
  const quickEn = await page.locator('#help-dialog').innerText();
  assert.equal(/[\u4e00-\u9fff]/.test(quickEn), false, `快速开始步骤仍有中文：${quickEn}`);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#help-dialog')?.open);

  await openWorkflowLibrary(page);
  await page.waitForSelector('#wf-examples', { timeout: 5_000 });
  await page.click('#wf-examples');
  await page.waitForSelector('#wf-example-dialog[open]', { timeout: 5_000 });
  const examplesEn = await page.locator('#wf-example-dialog').innerText();
  assert.equal(/[\u4e00-\u9fff]/.test(examplesEn), false, `示例对话框仍有中文：${examplesEn}`);
  await page.click('#wf-example-close');

  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：产物 / 工作空间 / 统计审计三个面板各自打开', async (t) => {
  // Batch 4a 的控制器回归：入口、对话框、页签必须仍然由各自的控制器接住。
  // 这里只给最小的成功路径（空统计、空审计、快照里的产物），不验证业务计算。
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-panels-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const baseAt = Date.parse('2026-12-10T00:00:00.000Z');
  const run = {
    id: 'run_panel0001',
    prompt: '三个面板都打得开',
    mode: 'broadcast',
    cwd: base,
    harnessIds: ['workbuddy'],
    state: 'COMPLETED',
    outcome: 'ok',
    rounds: 1,
    synthesize: false,
    createdAt: new Date(baseAt).toISOString(),
    endedAt: new Date(baseAt + 30_000).toISOString(),
    steps: [
      {
        id: 's1',
        taskId: 't1',
        harnessId: 'workbuddy',
        state: 'COMPLETED',
        label: '产出',
        deliverable: true,
        attempt: 1,
        durationMs: 800,
        output: 'ok',
      },
    ],
    graph: {
      tasks: [
        {
          id: 't1',
          title: '产出',
          status: 'COMPLETED',
          assignedHarness: 'workbuddy',
          dependencies: [],
          attempts: 1,
          artifacts: ['out/report.md', 'out/data.csv'],
          sharedArtifacts: ['out/data.csv'],
        },
      ],
      nodeMap: {},
      truncated: 0,
      ok: true,
      progress: {},
    },
    events: [],
    materials: [],
    citations: [],
    failures: [],
    progress: {},
  };
  const core = {
    workflows: new WorkflowStore(path.join(base, 'workflows.json')),
    projects: { get: () => null, rootsFor: (_project, roots) => roots, list: () => [] },
    config: {
      settings: { workspaceRoots: [base], sandbox: { mode: 'off' }, budget: {} },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () => [],
      findHarness: (id) => ({ id, name: id, detected: true }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
    },
    store: {
      file: path.join(base, 'runs.json'),
      get: (id) => (id === run.id ? run : null),
      storage: { readRun: (id) => (id === run.id ? run : null) },
      list: () => [publicRun(run)],
      historyRuns: () => ({ runs: [], degraded: false, reason: '' }),
    },
    artifacts: { indexRun: async () => {}, list: () => [], stats: () => ({}) },
    workspaces: {
      read: () => null,
      // 与 WorkspaceStore.freeze 的返回形状一致：{ snapshot, created }。
      freeze: (_id, snapshot) => ({ snapshot, created: true }),
    },
    board: { snapshot: () => null },
    audit: { dir: '' },
    orchestrator: {
      start: async () => ({ id: run.id, state: 'COMPLETED' }),
      knowledgeOf: () => null,
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
    },
  };
  const token = 'e2e-panels-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('#run-overview:not([hidden])', { timeout: 10_000 });
  assert.equal(await page.locator('#run-views').count(), 0, '任务/时间线页签已移除');
  assert.equal(await page.locator('#ro-actions').isVisible(), true, '有产物时动作区应显示');
  assert.equal(
    await page.locator('#ro-artifacts').isVisible(),
    true,
    '历史运行首帧就应显示「查看已有产物」，不依赖顶部按钮的更新时机',
  );

  // 产物（Batch 4a）：快照里的路径先出，索引不可用也不该变成空面板。
  await page.click('#artifacts-btn');
  await page.waitForSelector('#artifacts-dialog[open]', { timeout: 5_000 });
  assert.equal(await page.locator('#artifact-list .artifact').count(), 2);
  const artifactsText = await page.locator('#artifact-list').innerText();
  assert.match(artifactsText, /report\.md/);
  assert.match(artifactsText, /共享/);
  await page.click('#artifacts-done');
  await page.waitForFunction(() => !document.querySelector('#artifacts-dialog')?.open);

  // 工作空间（Batch 4a）：空数据也要给出确定的状态，而不是空白。
  await page.click('#workspace-btn');
  await page.waitForSelector('#shared-workspace-dialog[open]', { timeout: 5_000 });
  await page.waitForFunction(
    () => !(document.querySelector('#ws-stats')?.textContent || '').includes('正在读取'),
    null,
    { timeout: 5_000 },
  );
  assert.match(await page.locator('#ws-stats').innerText(), /1\/1 个任务完成/);
  assert.match(await page.locator('#ws-tasks').innerText(), /产出/);
  await page.click('#ws-done');
  await page.waitForFunction(() => !document.querySelector('#shared-workspace-dialog')?.open);

  // 统计与审计（Batch 4a）：同一个 sheet 的两个页签。
  await clickRail(page, '#stats-btn');
  await page.waitForSelector('#stats-dialog[open]', { timeout: 5_000 });
  await page.waitForFunction(
    () => !(document.querySelector('#stats-body')?.textContent || '').includes('正在统计'),
    null,
    { timeout: 5_000 },
  );
  assert.match(await page.locator('#stats-body').innerText(), /没有运行记录/);
  await page.click('#tab-audit');
  await page.waitForFunction(() => !document.querySelector('#audit-panel')?.hidden);
  await page.waitForFunction(
    () => !(document.querySelector('#audit-body')?.textContent || '').includes('正在读取审计'),
    null,
    { timeout: 5_000 },
  );
  assert.match(await page.locator('#audit-body').innerText(), /还没有审计记录/);
  assert.equal(await page.locator('#stats-panel').isHidden(), true);
  await page.click('#tab-stats');
  await page.waitForFunction(() => !document.querySelector('#stats-panel')?.hidden);
  await page.click('#stats-done');
  await page.waitForFunction(() => !document.querySelector('#stats-dialog')?.open);

  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：发送后流式输出落进频道卡片，结束后控件复位', async (t) => {
  // Batch 4c 的最后一格回归：send / followRun / handleEvent / appendChunk 迁移后，
  // 点击发送仍然要建立 SSE、把增量画进卡片，并在 end 事件后收起「停止」。
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-send-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const at = Date.parse('2026-12-10T02:00:00.000Z');
  const run = {
    id: 'run_stream0001',
    prompt: '请把结论写出来',
    mode: 'broadcast',
    cwd: base,
    harnessIds: ['workbuddy'],
    state: 'RUNNING',
    rounds: 1,
    synthesize: false,
    createdAt: new Date(at).toISOString(),
    steps: [
      {
        id: 's1',
        harnessId: 'workbuddy',
        state: 'RUNNING',
        label: '输出',
        attempt: 1,
      },
    ],
    graph: { tasks: [], nodeMap: {}, truncated: 0, ok: true, progress: {} },
    events: [],
    materials: [],
    citations: [],
    failures: [],
    progress: {},
  };
  let received = null;
  const harness = {
    id: 'workbuddy',
    name: 'WorkBuddy',
    monogram: 'WB',
    detected: true,
    version: '1.0.0',
    authStatus: 'ready',
    authMode: 'none',
  };
  const core = {
    workflows: new WorkflowStore(path.join(base, 'workflows.json')),
    projects: { get: () => null, rootsFor: (_project, roots) => roots, list: () => [] },
    config: {
      settings: { workspaceRoots: [base], sandbox: { mode: 'off' }, budget: {} },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () => [harness],
      findHarness: (id) => (id === harness.id ? harness : null),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
    },
    store: {
      file: path.join(base, 'runs.json'),
      get: (id) => (id === run.id ? run : null),
      storage: { readRun: (id) => (id === run.id ? run : null) },
      list: () => [],
      historyRuns: () => ({ runs: [], degraded: false, reason: '' }),
      subscribe: (id, send) => {
        if (id !== run.id) return () => {};
        // 先推一段思考、再推正文、最后收尾。用定时器让这几帧真的走过 SSE 解析路径，
        // 中间留出时间给「运行中折叠标题是正在思考」的断言。
        const think = setTimeout(() => {
          send({ t: 'chunk', stepId: 's1', s: 'think', d: '先想一下。' });
        }, 40);
        const chunk = setTimeout(() => {
          send({ t: 'chunk', stepId: 's1', d: '第一段输出 [M1:1]。' });
        }, 220);
        const cite = setTimeout(() => {
          run.citations = [
            {
              type: 'material',
              id: 'M1',
              raw: '[M1:1]',
              from: 1,
              to: 1,
              valid: true,
              status: 'valid',
              reason: '',
              excerpt: '实时证据',
            },
          ];
          send({ t: 'run', run: publicRun(run) });
        }, 600);
        const end = setTimeout(() => {
          run.state = 'COMPLETED';
          run.outcome = 'ok';
          run.endedAt = new Date(at + 5_000).toISOString();
          run.steps[0].state = 'COMPLETED';
          run.steps[0].durationMs = 5_000;
          send({ t: 'end', run: publicRun(run) });
        }, 1100);
        return () => {
          clearTimeout(think);
          clearTimeout(chunk);
          clearTimeout(cite);
          clearTimeout(end);
        };
      },
    },
    artifacts: { indexRun: async () => {}, list: () => [], stats: () => ({}) },
    workspaces: { read: () => null, freeze: (_id, snapshot) => ({ snapshot, created: true }) },
    board: { snapshot: () => null },
    audit: { dir: '' },
    orchestrator: {
      start: async (input) => {
        received = input;
        run.state = 'RUNNING';
        run.steps[0].state = 'RUNNING';
        delete run.endedAt;
        return run;
      },
      knowledgeOf: () => null,
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
    },
  };
  const token = 'e2e-send-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });

  const sendBtn = page.locator('#send-btn');
  assert.equal(await sendBtn.isDisabled(), true, '未输入时发送按钮应禁用');

  await openHarnessPicker(page);
  await page.locator('#harness-list .harness input[type="checkbox"]').first().check();
  await closeHarnessPicker(page);
  await page.fill('#prompt', '请把结论写出来');
  await page.waitForFunction(() => !document.querySelector('#send-btn').disabled);
  await sendBtn.click();
  // Phase 1：发送生成计划卡，显式确认后才启动运行。
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 10_000 });
  await page.click('#plan-card [data-action="confirm-run"]');

  // 第一帧 run 事件就要画出参与者卡片；chunk 到达后正文里有内容。
  await page.waitForSelector('#channels .channel', { timeout: 10_000 });
  assert.equal(await page.locator('#channels .channel').count(), 1);
  // 运行中：只显示一个主按钮「停止」替换发送；旧运行中胶囊不存在。
  assert.equal(await page.locator('#stop-btn').isHidden(), false, '运行中应显示停止');
  assert.equal(await page.locator('#send-btn').isHidden(), true, '运行中发送按钮被停止替换');
  assert.equal(await page.locator('#active-runs').count(), 0, '输入框上方无运行中胶囊');
  // 思考过程单独折叠：默认收起，运行中折叠标题显示「正在思考」。
  await page.waitForSelector('#channels .channel .ch-think:not([hidden])', { timeout: 10_000 });
  const thinkingNow = await page.evaluate(() => {
    const think = document.querySelector('#channels .channel .ch-think');
    return {
      open: think.open,
      label: think.querySelector('.think-label')?.textContent || '',
    };
  });
  assert.equal(thinkingNow.open, false, '思考过程默认应收起');
  assert.equal(thinkingNow.label, '正在思考', '折叠时标题应显示正在思考');
  await page.waitForFunction(
    () => (document.querySelector('#channels .channel .ch-body')?.innerText || '').includes('第一段输出'),
    null,
    { timeout: 10_000 },
  );
  // 引用校验尚未完成时 chip 标 unverified；run 快照带 citations 后原地刷新为 valid。
  const liveChip = page.locator('#channels .channel .ch-output .cite-chip').first();
  await liveChip.waitFor({ state: 'visible', timeout: 5_000 });
  assert.equal(await liveChip.getAttribute('data-cite-status'), 'unverified');
  await page.waitForFunction(
    () => document.querySelector('#channels .channel .ch-output .cite-chip')?.dataset.citeStatus === 'valid',
    null,
    { timeout: 5_000 },
  );
  assert.match(await liveChip.getAttribute('class'), /is-valid/);
  assert.match(await liveChip.getAttribute('title'), /有效/);
  assert.equal(await liveChip.textContent(), '[M1:1]');

  // end 之后：停止收起，输入框已清空，卡片保留最终内容。
  await page.waitForFunction(() => document.querySelector('#stop-btn')?.hidden === true, null, {
    timeout: 10_000,
  });
  await page.waitForFunction(
    () => (document.querySelector('#channels .channel .ch-body')?.innerText || '').includes('第一段输出'),
    null,
    { timeout: 5_000 },
  );
  // 思考过程与真实输出分开：正文输出不含思考文字；折叠标题收尾后变「已思考」；
  // 点开折叠块才显示思考正文。
  const afterEnd = await page.evaluate(() => {
    const ch = document.querySelector('#channels .channel');
    const think = ch.querySelector('.ch-think');
    const out = ch.querySelector('.ch-body .ch-output');
    return {
      label: think.querySelector('.think-label')?.textContent || '',
      open: think.open,
      hidden: think.hidden,
      thinkText: ch.querySelector('.think-pre')?.textContent || '',
      outText: out?.textContent || '',
    };
  });
  assert.equal(afterEnd.label, '已思考', '收尾后折叠标题应变为已思考');
  assert.equal(afterEnd.open, false, '思考过程保持收起');
  assert.equal(afterEnd.thinkText, '先想一下。');
  assert.ok(afterEnd.outText.includes('第一段输出'), '正文区应保留真实输出');
  assert.equal(afterEnd.outText.includes('先想一下'), false, '思考过程不能混进正文');
  await page.locator('#channels .channel .ch-think summary').click();
  await page.waitForFunction(() => document.querySelector('#channels .channel .ch-think')?.open === true);
  assert.equal(await page.locator('#channels .channel .think-pre').isVisible(), true, '展开后应看到思考过程');
  assert.equal(received?.prompt, '请把结论写出来', '请求体应带上输入框里的指令');
  assert.equal(received?.cwd, base, '请求体应带上工作目录');

  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：实时汇总引用校验完成后 chip 从 unverified 刷新为 valid', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-livesyn-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = makeMinimalRun(dir, {
    id: 'run_livesyn1',
    prompt: '实时汇总引用',
    synthesize: true,
    state: 'RUNNING',
    outcome: null,
    endedAt: null,
    citations: [],
    steps: [
      {
        id: 's1',
        taskId: 't1',
        harnessId: 'workbuddy',
        name: 'WorkBuddy',
        state: 'RUNNING',
        label: '输出',
        attempt: 1,
        output: '',
      },
    ],
    synthesis: {
      id: 'syn_live001',
      harnessId: 'workbuddy',
      name: 'WorkBuddy',
      state: 'RUNNING',
      outcome: null,
      attempt: 1,
      durationMs: null,
      output: '',
    },
  });
  let releaseCitations;
  const citationGate = new Promise((resolve) => {
    releaseCitations = resolve;
  });
  const core = minimalCore(dir, run);
  core.store.subscribe = (id, send) => {
    if (id !== run.id) return () => {};
    let closed = false;
    const chunk = setTimeout(() => {
      if (!closed) send({ t: 'chunk', stepId: 'syn_live001', synthesis: true, d: '汇总结论 [M1:1]' });
    }, 60);
    citationGate.then(() => {
      if (closed) return;
      run.citations = [
        {
          type: 'material',
          id: 'M1',
          raw: '[M1:1]',
          from: 1,
          to: 1,
          valid: true,
          status: 'valid',
          reason: '',
          excerpt: '实时汇总结论证据',
        },
      ];
      send({ t: 'run', run: publicRun(run) });
    });
    const guard = setTimeout(() => {
      closed = true;
    }, 5000);
    return () => {
      closed = true;
      clearTimeout(chunk);
      clearTimeout(guard);
    };
  };
  const token = 'e2e-livesyn-0123456789abcd';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  const chip = page.locator('#synth-body .cite-chip').first();
  await page.waitForFunction(
    () => document.querySelector('#synth-body .cite-chip')?.dataset.citeStatus === 'unverified',
    null,
    { timeout: 10_000 },
  );
  assert.equal(await chip.getAttribute('data-cite-status'), 'unverified');
  releaseCitations();
  await page.waitForFunction(
    () => document.querySelector('#synth-body .cite-chip')?.dataset.citeStatus === 'valid',
    null,
    { timeout: 5_000 },
  );
  assert.match(await chip.getAttribute('class'), /is-valid/);
  assert.match(await chip.getAttribute('title'), /有效/);
  assert.equal(await chip.textContent(), '[M1:1]');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：舞台长输出先滚卡片正文、到边后接力滚外层舞台', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-stage-scroll-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const longText = Array.from(
    { length: 120 },
    (_, index) => `第 ${index + 1} 行：长输出用于检查舞台上的滚轮翻页。`,
  ).join('\n');
  const run = makeMinimalRun(dir, {
    id: 'run_scroll001',
    prompt: '长输出滚动测试',
    title: '长输出滚动测试',
    state: 'COMPLETED',
    outcome: 'ok',
    synthesize: true,
    steps: [
      {
        id: 's1',
        taskId: 't1',
        harnessId: 'workbuddy',
        name: 'WorkBuddy',
        state: 'COMPLETED',
        label: '输出',
        attempt: 1,
        durationMs: 800,
        output: longText,
      },
    ],
    synthesis: {
      id: 'syn_scroll01',
      harnessId: 'workbuddy',
      name: 'WorkBuddy',
      state: 'COMPLETED',
      outcome: 'ok',
      attempt: 1,
      durationMs: 500,
      output: longText,
    },
  });
  const core = minimalCore(dir, run);
  const token = 'e2e-scroll-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('#channels .channel .ch-body', { timeout: 10_000 });
  await page.waitForTimeout(260);

  const before = await page.evaluate(() => {
    const stage = document.querySelector('.stage');
    const channel = document.querySelector('#channels .channel');
    const head = channel.querySelector('.ch-head');
    const body = channel.querySelector('.ch-body');
    const rectOf = (node) => {
      const r = node.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    };
    return {
      scrollTop: stage.scrollTop,
      scrollable: stage.scrollHeight > stage.clientHeight + 40,
      stageHeight: stage.clientHeight,
      channelHeight: channel.getBoundingClientRect().height,
      bodyScrollable: body.scrollHeight > body.clientHeight + 80,
      head: rectOf(head),
      body: rectOf(body),
    };
  });
  assert.equal(before.scrollable, true, '长输出应让舞台可滚动');
  assert.equal(before.bodyScrollable, true, '长输出应在卡片正文内部滚动，而不是把卡片撑长');
  assert.ok(before.channelHeight < before.stageHeight, `频道卡片应缩短到比舞台矮：${JSON.stringify(before)}`);
  assert.ok(before.channelHeight <= 421, `频道卡片高度应受上限约束：${JSON.stringify(before)}`);
  assert.ok(before.body.height > 80, '频道卡片正文应可见');

  // 滚轮落在卡片正文上：先在卡片内部滚动，外层舞台保持不动。
  const bodyX = before.body.x + before.body.width / 2;
  const bodyY = before.body.y + 80;
  await page.mouse.move(bodyX, bodyY);
  await page.mouse.wheel(0, 360);
  await page.waitForFunction(() => document.querySelector('#channels .ch-body').scrollTop > 0, null, {
    timeout: 3_000,
  });
  const first = await page.evaluate(() => ({
    stage: document.querySelector('.stage').scrollTop,
    body: document.querySelector('#channels .ch-body').scrollTop,
  }));
  assert.ok(first.body > 0, '滚轮应先滚卡片正文');
  assert.equal(first.stage, 0, '卡片正文还没到底时，舞台不应被带着滚');

  // 卡片正文滚到底后继续滚轮：事件应交给外层舞台，而不是卡死在卡片里。
  await page.evaluate(() => {
    const body = document.querySelector('#channels .ch-body');
    body.scrollTop = body.scrollHeight;
  });
  await page.mouse.move(bodyX, bodyY);
  await page.mouse.wheel(0, 360);
  await page.waitForFunction(() => document.querySelector('.stage').scrollTop > 0, null, {
    timeout: 3_000,
  });
  const chained = await page.evaluate(() => ({
    stage: document.querySelector('.stage').scrollTop,
    body: document.querySelector('#channels .ch-body').scrollTop,
  }));
  assert.ok(chained.stage > 0, `卡片正文到底后滚轮应带动舞台滚动：${JSON.stringify(chained)}`);

  // 光标落在卡片抬头（非滚动区）上：直接滚动外层舞台。
  await page.evaluate(() => {
    document.querySelector('.stage').scrollTop = 0;
    document.querySelector('#channels .ch-body').scrollTop = 0;
  });
  await page.mouse.move(before.head.x + before.head.width / 2, before.head.y + before.head.height / 2);
  await page.mouse.wheel(0, 360);
  await page.waitForFunction(() => document.querySelector('.stage').scrollTop > 0, null, {
    timeout: 3_000,
  });
  const viaHead = await page.evaluate(() => ({
    stage: document.querySelector('.stage').scrollTop,
    body: document.querySelector('#channels .ch-body').scrollTop,
  }));
  assert.ok(viaHead.stage > 0, `卡片抬头上的滚轮应直接滚动舞台：${JSON.stringify(viaHead)}`);
  assert.equal(viaHead.body, 0, '抬头上的滚轮不应滚动卡片正文');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：输出按 Markdown 渲染，knowledge 提交块与原始 HTML 不当内容执行', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-md-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const output = [
    '## 结论',
    '',
    '这是 **加粗** 与 `行内代码`。',
    '',
    '- 项一',
    '- 项二',
    '',
    '```js',
    'const a = 1;',
    '```',
    '',
    '| 列 | 值 |',
    '| --- | --- |',
    '| A | 1 |',
    '',
    '<img src=x onerror="window.__xss=1">',
    '',
    '```knowledge',
    '{"type":"fact","content":"不应展示的知识"}',
    '```',
  ].join('\n');
  const run = makeMinimalRun(dir, {
    id: 'run_md0001',
    prompt: 'Markdown 渲染',
    title: 'Markdown 渲染',
    steps: [
      {
        id: 's1',
        taskId: 't1',
        harnessId: 'workbuddy',
        state: 'COMPLETED',
        label: '输出',
        attempt: 1,
        durationMs: 120,
        output,
      },
    ],
  });
  const core = minimalCore(dir, run);
  const token = 'e2e-md-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForFunction(
    () => document.querySelector('#channels .ch-output h2')?.textContent === '结论',
    null,
    { timeout: 10_000 },
  );
  const snap = await page.evaluate(() => {
    const box = document.querySelector('#channels .ch-output');
    return {
      text: box.innerText,
      strong: box.querySelector('strong')?.textContent || '',
      inlineCode: box.querySelector('.md-code-inline')?.textContent || '',
      blockCode: box.querySelector('pre.md-code code')?.textContent || '',
      items: [...box.querySelectorAll('ul li')].map((node) => node.innerText),
      tableCell: box.querySelectorAll('tbody td')[1]?.textContent || '',
      images: box.querySelectorAll('img').length,
      xss: window.__xss ?? null,
    };
  });
  assert.equal(snap.strong, '加粗');
  assert.equal(snap.text.includes('**'), false, '加粗符号应被渲染掉');
  assert.equal(snap.inlineCode, '行内代码');
  assert.equal(snap.blockCode, 'const a = 1;');
  assert.deepEqual(snap.items, ['项一', '项二']);
  assert.equal(snap.tableCell, '1');
  assert.equal(snap.images, 0, '原始 HTML 不应被当成标签插入');
  assert.equal(snap.text.includes('<img src=x onerror="window.__xss=1">'), true, '原始 HTML 只按文本展示');
  assert.equal(snap.xss, null, '原始 HTML 里的脚本不应执行');
  assert.equal(snap.text.includes('不应展示的知识'), false, 'knowledge 提交块不应展示');
  assert.equal(snap.text.includes('```knowledge'), false);
  assert.equal(await page.locator('#ro-actions').isHidden(), true, '没有产物时不显示动作区');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：同一话题可追加多轮对话，不新开话题且刷新后能回放此前各轮', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-turns-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const base = Date.parse('2026-12-10T03:00:00.000Z');
  const run1 = makeMinimalRun(dir, {
    id: 'run_first0001',
    prompt: '第一轮问题：请把方案列出来',
    title: '第一轮问题',
    threadId: 'run_first0001',
    turn: 1,
    continuedFrom: null,
    state: 'COMPLETED',
    outcome: 'ok',
    synthesize: true,
    createdAt: new Date(base).toISOString(),
    endedAt: new Date(base + 5_000).toISOString(),
    materials: [
      {
        id: 'M1',
        name: 'old-requirements.txt',
        status: 'text',
        path: 'old-requirements.txt',
        sha256: 'a'.repeat(64),
        textSha256: 'a'.repeat(64),
        truncated: false,
        textStatus: 'text',
        mediaCategory: 'text',
      },
    ],
    citations: [
      {
        type: 'material',
        id: 'M1',
        raw: '[M1:1]',
        from: 1,
        to: 1,
        valid: true,
        status: 'valid',
        reason: '',
        excerpt: '第一轮运行时专属证据',
        sha256: 'a'.repeat(64),
        path: 'old-requirements.txt',
      },
    ],
    steps: [
      {
        id: 's1',
        harnessId: 'workbuddy',
        name: 'WorkBuddy',
        state: 'COMPLETED',
        label: '回答',
        attempt: 1,
        durationMs: 900,
        output: '第一轮回答：先给出方案 A。',
      },
    ],
    synthesis: {
      id: 'syn_1',
      harnessId: 'workbuddy',
      name: 'WorkBuddy',
      state: 'COMPLETED',
      outcome: null,
      attempt: 1,
      durationMs: 500,
      output: '第一轮结论：方案 A [M1:1]。',
    },
  });
  const run2 = makeMinimalRun(dir, {
    id: 'run_second002',
    prompt: '第二轮追问：展开讲讲方案 A',
    title: '第二轮追问',
    threadId: 'run_first0001',
    turn: 2,
    continuedFrom: 'run_first0001',
    state: 'RUNNING',
    outcome: null,
    synthesize: true,
    createdAt: new Date(base + 60_000).toISOString(),
    endedAt: null,
    steps: [
      {
        id: 's2',
        harnessId: 'workbuddy',
        name: 'WorkBuddy',
        state: 'RUNNING',
        label: '回答',
        attempt: 1,
        durationMs: null,
        output: '',
      },
    ],
    synthesis: {
      id: 'syn_2',
      harnessId: 'workbuddy',
      name: 'WorkBuddy',
      state: 'RUNNING',
      outcome: null,
      attempt: 1,
      durationMs: null,
      output: '',
    },
  });
  const runs = [run1];
  run1.graph.tasks[0].artifacts = ['old-out.md'];
  run2.graph.tasks[0].artifacts = ['new-out.md'];
  const core = minimalCore(dir, runs);
  const artifactFixtures = {
    run_first0001: [
      {
        artifactId: 'art_1111111111111111',
        scope: 'output',
        name: 'old-out.md',
        path: path.join(dir, 'old-out.md'),
        size: 4,
        mediaType: 'text/markdown',
        sha256: 'a'.repeat(64),
        taskId: 't1',
        sourceHarness: 'workbuddy',
        runId: 'run_first0001',
        versions: [],
      },
    ],
    run_second002: [
      {
        artifactId: 'art_2222222222222222',
        scope: 'output',
        name: 'new-out.md',
        path: path.join(dir, 'new-out.md'),
        size: 4,
        mediaType: 'text/markdown',
        sha256: 'b'.repeat(64),
        taskId: 't1',
        sourceHarness: 'workbuddy',
        runId: 'run_second002',
        versions: [],
      },
    ],
  };
  core.artifacts = {
    list: ({ runId } = {}) => artifactFixtures[runId] || [],
    indexRun: async () => ({ artifacts: [], skipped: [] }),
    stats: () => ({}),
  };
  core.store.subscribe = (id, send) => {
    if (id !== run2.id) return () => {};
    const chunk = setTimeout(() => {
      send({ t: 'chunk', stepId: 's2', d: '第二轮回答：方案 A ' });
    }, 80);
    const chunk2 = setTimeout(() => {
      send({ t: 'chunk', stepId: 's2', d: '的细节在这里。' });
      send({ t: 'chunk', stepId: 'syn_2', synthesis: true, d: '第二轮结论：细节已展开。' });
    }, 160);
    const end = setTimeout(() => {
      run2.state = 'COMPLETED';
      run2.outcome = 'ok';
      run2.endedAt = new Date(base + 62_000).toISOString();
      run2.steps[0].state = 'COMPLETED';
      run2.steps[0].durationMs = 1_200;
      run2.steps[0].output = '第二轮回答：方案 A 的细节在这里。';
      run2.synthesis.state = 'COMPLETED';
      run2.synthesis.durationMs = 300;
      run2.synthesis.output = '第二轮结论：细节已展开。';
      send({ t: 'end', run: publicRun(run2) });
    }, 520);
    return () => {
      clearTimeout(chunk);
      clearTimeout(chunk2);
      clearTimeout(end);
    };
  };
  let turnRequest = null;
  core.store.runsOfThread = (threadId) =>
    runs
      .filter((item) => (item.threadId || item.id) === threadId)
      .sort((a, b) => (Number(a.turn) || 1) - (Number(b.turn) || 1));
  core.orchestrator.start = async (input) => {
    turnRequest = { runId: input.thread?.id, ...input };
    if (!runs.includes(run2)) runs.push(run2);
    return run2;
  };
  const token = 'e2e-turns-0123456789abcd';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  assert.equal(await page.locator('#history-list .history').count(), 1);

  // 打开第一轮：单轮不显示历史区，但发送按钮旁提示下一次发送会继续第 2 轮。
  await page.click('#history-list .history');
  await page.waitForFunction(
    () => (document.querySelector('#synth-body')?.textContent || '').includes('第一轮结论：方案 A'),
    null,
    { timeout: 10_000 },
  );
  assert.equal(await page.locator('#thread-history').isHidden(), true, '单轮会话不铺历史区');
  await page.waitForFunction(
    () => (document.getElementById('continue-note')?.textContent || '').includes('继续第 2 轮对话'),
    null,
    { timeout: 5_000 },
  );
  // 第二轮：发送只生成新 Turn 草稿计划卡；点击「确认并运行」后走 /turns 追加同一话题。
  await page.fill('#prompt', '第二轮追问：展开讲讲方案 A');
  await page.waitForFunction(() => !document.getElementById('send-btn').disabled);
  await page.click('#send-btn');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 10_000 });
  await page.click('#plan-card [data-action="confirm-run"]');
  await page.waitForFunction(() => document.querySelector('#thread-history')?.hidden === false, null, {
    timeout: 10_000,
  });
  assert.equal(turnRequest?.runId, 'run_first0001', '追问应追加到当前话题');
  assert.equal(turnRequest?.prompt, '第二轮追问：展开讲讲方案 A');
  assert.equal(turnRequest?.cwd, dir, 'R5：新消息按当前选择的工作目录发送（旧轮次保留原 cwd）');
  assert.equal(turnRequest?.workspace, dir);
  await page.waitForFunction(
    () =>
      (document.querySelector('#thread-history .turn-past .turn-prompt-text')?.textContent || '').includes(
        '第一轮问题',
      ),
    null,
    { timeout: 10_000 },
  );
  const historyNow = await page.evaluate(() => ({
    past: document.querySelector('#thread-history .turn-past')?.textContent || '',
    prompt: document.querySelector('#thread-history .turn-past .turn-prompt-text')?.textContent || '',
    answer: document.querySelector('#thread-history .turn-past .turn-answer-body')?.textContent || '',
    current: document.querySelector('#thread-history .turn-current')?.textContent || '',
  }));
  assert.equal(historyNow.prompt, '第一轮问题：请把方案列出来');
  assert.match(historyNow.answer, /第一轮结论：方案 A/);
  assert.match(historyNow.current, /第二轮追问：展开讲讲方案 A/);
  assert.match(historyNow.current, /第 2 轮对话/);

  await page.waitForFunction(
    () => (document.querySelector('#channels .channel .ch-body')?.innerText || '').includes('细节在这里'),
    null,
    { timeout: 10_000 },
  );
  await page.waitForFunction(() => document.querySelector('#stop-btn')?.hidden === true, null, {
    timeout: 10_000,
  });
  await page.waitForFunction(
    () => (document.getElementById('synth-body')?.textContent || '').includes('第二轮结论：细节已展开'),
    null,
    { timeout: 5_000 },
  );
  // 侧栏仍只有一条会话：标题沿用首轮问题，标注 2 轮对话。
  assert.equal(await page.locator('#history-list .history').count(), 1, '多轮应合并为一条会话');
  const entry = await page.locator('#history-list .history').innerText();
  assert.match(entry, /第一轮问题/);
  assert.match(entry, /2 轮对话/);
  await page.waitForFunction(
    () => (document.getElementById('continue-note')?.textContent || '').includes('继续第 3 轮对话'),
    null,
    { timeout: 5_000 },
  );
  // 切到任务 / 时间线视图：多轮历史区跟着收起，切回对话视图再出现。
  if (await page.locator('#run-tab-tasks').isVisible()) {
    await page.click('#run-tab-tasks');
    assert.equal(await page.locator('#thread-history').isVisible(), false, '任务视图不显示对话历史');
    await page.click('#run-tab-chat');
    assert.equal(await page.locator('#thread-history').isVisible(), true, '切回对话视图恢复历史');
  }

  // 刷新后点回这条会话：从 /thread 取回第 1 轮并铺回舞台，正文仍是第 2 轮。
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  assert.equal(await page.locator('#history-list .history').count(), 1);
  await page.click('#history-list .history');
  await page.waitForFunction(() => document.querySelector('#thread-history')?.hidden === false, null, {
    timeout: 10_000,
  });
  await page.waitForFunction(
    () =>
      (document.querySelector('#thread-history .turn-past .turn-answer-body')?.textContent || '').includes(
        '第一轮结论：方案 A',
      ),
    null,
    { timeout: 10_000 },
  );
  await page.waitForFunction(
    () => (document.querySelector('#channels .channel .ch-body')?.innerText || '').includes('细节在这里'),
    null,
    { timeout: 10_000 },
  );
  // 当前运行的产物索引先加载一次，随后切到历史运行引用时不得串台。
  await page.click('#evidence-btn');
  await page.waitForSelector('#evidence-dialog[open]', { timeout: 5_000 });
  await page.click('#evidence-tabs [data-evidence-tab="artifacts"]');
  await page.waitForFunction(
    () =>
      (document.querySelector('#evidence-list')?.textContent || '').includes('new-out.md') &&
      (document.querySelector('#evidence-list')?.textContent || '').includes('sha256 bbbbbbbb'),
    null,
    { timeout: 5_000 },
  );
  await page.click('#evidence-done');
  await page.waitForFunction(() => !document.querySelector('#evidence-dialog')?.open);

  // 历史回合的引用 chip 必须按该回合 runId 读取证据，不能拿当前运行上下文顶替。
  await page.locator('#thread-history .turn-past .turn-answer summary').click();
  const historyChip = page.locator('#thread-history .turn-past .cite-chip').first();
  await historyChip.waitFor({ state: 'visible', timeout: 5_000 });
  assert.equal(await historyChip.textContent(), '[M1:1]');
  await historyChip.click();
  await page.waitForSelector('#evidence-dialog[open]', { timeout: 5_000 });
  assert.match(await page.locator('#evidence-sub').innerText(), /历史运行：run_first0001/);
  assert.match(await page.locator('#evidence-list .material-row').innerText(), /old-requirements\.txt/);
  assert.match(await page.locator('#evidence-detail').innerText(), /第一轮运行时专属证据/);
  await page.click('#evidence-tabs [data-evidence-tab="artifacts"]');
  await page.waitForFunction(
    () =>
      (document.querySelector('#evidence-list')?.textContent || '').includes('old-out.md') &&
      (document.querySelector('#evidence-list')?.textContent || '').includes('sha256 aaaaaaaa'),
    null,
    { timeout: 5_000 },
  );
  const historyArtifacts = await page.locator('#evidence-list').innerText();
  assert.equal(historyArtifacts.includes('new-out.md'), false, '历史运行产物面板不得串入当前运行索引');
  await page.click('#evidence-done');
  await page.waitForFunction(() => !document.querySelector('#evidence-dialog')?.open);
  // 新建会话清空舞台：历史区与「继续第 N 轮」提示都收起，下一次发送走新话题。
  await startNewSession(page);
  await page.waitForFunction(
    () =>
      document.getElementById('thread-history')?.hidden === true &&
      document.getElementById('continue-note')?.hidden === true,
    null,
    { timeout: 5_000 },
  );
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：侧栏可按协作种类筛选历史，刷新后仍记得选择', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = new Date('2026-12-10T02:00:00.000Z').toISOString();
  const makeRun = (id, mode, prompt) => ({
    id,
    prompt,
    mode,
    cwd: dir,
    harnessIds: ['workbuddy'],
    state: 'COMPLETED',
    outcome: 'ok',
    rounds: 1,
    synthesize: false,
    createdAt: at,
    startedAt: at,
    endedAt: at,
    steps: [],
    events: [],
    materials: [],
    citations: [],
    failures: [],
  });
  const runs = [
    makeRun('run_bcast0001', 'broadcast', '广播里的讨论'),
    makeRun('run_round0001', 'roundtable', '圆桌里的讨论'),
    makeRun('run_discu0001', 'discuss', '旧版讨论模式的记录'),
    makeRun('run_resum0001', 'resume', '续跑里的讨论'),
  ];
  const { core } = fakeCore(dir);
  core.store = {
    file: path.join(dir, 'runs.json'),
    list: () => runs,
    get: (id) => runs.find((item) => item.id === id) || null,
    storage: { readRun: (id) => runs.find((item) => item.id === id) || null },
  };
  const token = 'e2e-mode-filter-0123456789ab';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => Boolean(document.querySelector('#mode-filter option[value="roundtable"]')),
    null,
    { timeout: 10_000 },
  );
  await page.waitForFunction(() => document.querySelectorAll('#history-list .history').length === 4, null, {
    timeout: 10_000,
  });

  const options = await page.evaluate(() =>
    [...document.querySelectorAll('#mode-filter option')].map((opt) => ({
      value: opt.value,
      label: opt.textContent,
    })),
  );
  for (const [value, label] of [
    ['', '全部类型'],
    ['broadcast', '广播'],
    ['roundtable', '圆桌'],
    ['relay', '接力'],
    ['lead', '主管'],
    ['resume', '续跑'],
  ]) {
    assert.ok(
      options.some((opt) => opt.value === value && opt.label === label),
      `缺少筛选项 ${label}(${value})：${JSON.stringify(options)}`,
    );
  }

  // 下拉选项必须显式设定字色与底色：深色主题下原生弹层不跟随页面背景，
  // 继承的浅色字落到系统白底上几乎看不清。两种主题都要满足 4.5:1。
  const filterContrast = await page.evaluate(() => {
    const root = document.documentElement;
    const option = document.querySelector('#mode-filter option');
    const parse = (value) => (value.match(/[\d.]+/g) || []).map(Number).slice(0, 3);
    const lum = ([r, g, b]) => {
      const [R, G, B] = [r, g, b].map((v) => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * R + 0.7152 * G + 0.0722 * B;
    };
    const ratio = () => {
      const cs = getComputedStyle(option);
      const [r, g, b] = parse(cs.color);
      const [br, bg, bb] = parse(cs.backgroundColor);
      const [light, dark] = [lum([r, g, b]), lum([br, bg, bb])].sort((a, b) => b - a);
      return {
        ratio: (light + 0.05) / (dark + 0.05),
        color: cs.color,
        background: cs.backgroundColor,
      };
    };
    const light = ratio();
    root.dataset.theme = 'dark';
    const dark = ratio();
    root.removeAttribute('data-theme');
    return { light, dark };
  });
  assert.ok(
    filterContrast.light.ratio >= 4.5,
    `浅色主题下筛选选项对比度应 ≥ 4.5：${JSON.stringify(filterContrast.light)}`,
  );
  assert.ok(
    filterContrast.dark.ratio >= 4.5,
    `深色主题下筛选选项对比度应 ≥ 4.5：${JSON.stringify(filterContrast.dark)}`,
  );

  await openSidebarFilter(page);
  await page.selectOption('#mode-filter', 'roundtable');
  await page.waitForFunction(
    () => {
      const text = document.getElementById('history-list')?.innerText || '';
      return (
        text.includes('圆桌里的讨论') && text.includes('旧版讨论模式的记录') && !text.includes('广播里的讨论')
      );
    },
    null,
    { timeout: 5_000 },
  );
  // 旧记录的 discuss 归到圆桌，不能成为筛不出来的孤儿。
  assert.equal(await page.locator('#history-list .history').count(), 2);

  await page.selectOption('#mode-filter', 'resume');
  await page.waitForFunction(
    () => {
      const items = [...document.querySelectorAll('#history-list .history')];
      return items.length === 1 && items[0].innerText.includes('续跑里的讨论');
    },
    null,
    { timeout: 5_000 },
  );

  await page.selectOption('#mode-filter', 'roundtable');
  await page.waitForFunction(() => window.localStorage.getItem('icolink.modeFilter') === 'roundtable', null, {
    timeout: 5_000,
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelector('#mode-filter')?.value === 'roundtable', null, {
    timeout: 10_000,
  });
  await page.waitForFunction(
    () => {
      const text = document.getElementById('history-list')?.innerText || '';
      return text.includes('圆桌里的讨论') && !text.includes('广播里的讨论');
    },
    null,
    { timeout: 10_000 },
  );
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

/** R1 侧栏只放会话列表：头部/搜索/筛选固定，历史只在自己的容器里滚动。 */
async function checkSidebarLayout(page) {
  for (const height of [900, 768, 640, 620]) {
    await page.setViewportSize({ width: 1360, height });
    await page.waitForTimeout(140);
    const fit = await page.evaluate(() => {
      const top = document.querySelector('.side-top').getBoundingClientRect();
      const search = document.getElementById('history-search').getBoundingClientRect();
      const scroll = document.getElementById('history-scroll');
      const scrollRect = scroll.getBoundingClientRect();
      const status = document.getElementById('sidebar-status').getBoundingClientRect();
      const newBtn = document.getElementById('new-btn');
      const nr = newBtn.getBoundingClientRect();
      const hit = document.elementFromPoint(
        Math.round(nr.left + nr.width / 2),
        Math.round(nr.top + nr.height / 2),
      );
      return {
        overflowY: getComputedStyle(scroll).overflowY,
        topBottom: Math.round(top.bottom),
        scrollTop: Math.round(scrollRect.top),
        searchVisible: search.width >= 80 && search.height >= 20 && search.bottom <= top.bottom + 1,
        newInToolbar: Boolean(document.querySelector('.toolbar #new-btn')),
        newInSidebar: Boolean(document.querySelector('#sidebar #new-btn')),
        newHit: hit ? newBtn.contains(hit) : false,
        newInsideViewport: nr.bottom <= window.innerHeight + 1 && nr.top >= 0,
        statusVisible: status.height >= 20 && status.height <= 44,
        statusInsideViewport: status.bottom <= window.innerHeight + 1,
        statusBelowList: Math.round(status.top) >= Math.round(scrollRect.bottom) - 2,
        railVisible: Boolean(document.querySelector('.rail #nav-sessions')),
      };
    });
    assert.equal(fit.overflowY, 'auto', `${height}px 高时历史列表应在自身区域内滚动`);
    assert.equal(fit.searchVisible, true, '侧栏顶部搜索框常驻可见');
    assert.equal(fit.newInToolbar, true, '新建入口唯一在主区顶部');
    assert.equal(fit.newInSidebar, false, '侧栏不再放新建按钮');
    assert.equal(fit.newHit, true, `${height}px 高时顶部新建按钮应可见可点`);
    assert.equal(fit.newInsideViewport, true, '矮窗口下新建按钮仍在视口内');
    assert.equal(fit.statusVisible, true, '侧栏底部静默状态行可见');
    assert.equal(fit.statusInsideViewport, true, '矮窗口下状态行仍在视口内');
    assert.equal(fit.statusBelowList, true, '状态行固定在列表下方');
    assert.equal(fit.railVisible, true, '左侧图标栏常驻');
    assert.ok(fit.scrollTop >= fit.topBottom - 1, `${height}px 高时列表压住了搜索框：${JSON.stringify(fit)}`);
  }
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.waitForTimeout(160);
  // 筛选合并为一个 popover：打开后完整落在视口内。
  await openSidebarFilter(page);
  const pop = await page.evaluate(() => {
    const r = document.getElementById('history-filter-pop').getBoundingClientRect();
    return {
      left: r.left,
      right: r.right,
      top: r.top,
      bottom: r.bottom,
      vw: window.innerWidth,
      vh: window.innerHeight,
    };
  });
  assert.ok(
    pop.left >= 0 && pop.right <= pop.vw + 1 && pop.top >= 0 && pop.bottom <= pop.vh + 1,
    `筛选 popover 不应溢出视口：${JSON.stringify(pop)}`,
  );
  await page.keyboard.press('Escape');
  await page.waitForSelector('#history-filter-pop', { state: 'hidden' });
  const rectOf = (selector) =>
    page.evaluate((sel) => {
      const r = document.querySelector(sel).getBoundingClientRect();
      return { top: Math.round(r.top), bottom: Math.round(r.bottom) };
    }, selector);
  // 矮窗口下列表必然超出：滚动只发生在 #history-scroll 内，顶部搜索行保持不动。
  await page.setViewportSize({ width: 1360, height: 560 });
  await page.waitForTimeout(140);
  const headBefore = await rectOf('.side-top');
  await page.evaluate(() => {
    const scroll = document.getElementById('history-scroll');
    scroll.scrollTop = scroll.scrollHeight;
  });
  await page.waitForTimeout(120);
  assert.ok(
    (await page.evaluate(() => document.getElementById('history-scroll').scrollTop)) > 0,
    '历史列表应可滚动',
  );
  assert.deepEqual(await rectOf('.side-top'), headBefore, '滚动列表时侧栏头部不应移动');
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.waitForTimeout(120);
}

/** 设置页：搜索与分类目录固定在滚动区外，滚动内容时不会叠合。 */
async function checkSettingsLayout(page) {
  await clickRail(page, '#open-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  await page.waitForTimeout(320);
  const settingsLayout = await page.evaluate(() => {
    const head = document.querySelector('.settings-head').getBoundingClientRect();
    const nav = document.getElementById('settings-nav');
    const body = document.getElementById('settings-scroll');
    return {
      navPosition: getComputedStyle(nav).position,
      headBottom: Math.round(head.bottom),
      bodyTop: Math.round(body.getBoundingClientRect().top),
      navInHead: Boolean(head && nav.closest('.settings-head')),
    };
  });
  assert.equal(settingsLayout.navPosition, 'static', '分类目录不再吸顶覆盖滚动内容');
  assert.equal(settingsLayout.navInHead, true, '目录与搜索在滚动区外的固定头部里');
  assert.ok(settingsLayout.headBottom <= settingsLayout.bodyTop + 1, '固定头部与滚动内容不重叠');
  const headTopBefore = await page.evaluate(() =>
    Math.round(document.querySelector('.settings-head').getBoundingClientRect().top),
  );
  await page.evaluate(() => {
    const body = document.getElementById('settings-scroll');
    body.scrollTop = body.scrollHeight * 0.6;
  });
  await page.waitForTimeout(150);
  assert.equal(
    await page.evaluate(() =>
      Math.round(document.querySelector('.settings-head').getBoundingClientRect().top),
    ),
    headTopBefore,
    '滚动设置内容时固定头部不动',
  );
  assert.equal(await page.evaluate(() => Boolean(document.getElementById('settings-dialog')?.open)), true);
  await page.keyboard.press('Escape');
}

/** 工作空间的 ⋯ 菜单：管理工作目录只预填表单，取消弹窗不改变当前工作目录。 */
async function checkWorkspaceMenuPrefill(page, workspace) {
  await page.evaluate(() =>
    document.querySelectorAll('#history-list .workspace-group')[1].querySelector('.ws-more').click(),
  );
  await page.waitForSelector('.sidebar-menu', { timeout: 3_000 });
  const menu = await page.locator('.sidebar-menu').innerText();
  assert.match(menu, /在此工作空间新建会话/);
  assert.match(menu, /管理工作目录…/);
  await page.click('.sidebar-menu-item:has-text("管理工作目录…")');
  await page.waitForSelector('#workspace-pop:not([hidden])', { timeout: 5_000 });
  assert.equal(await page.inputValue('#ws-cwd'), workspace, '管理弹窗应预填该工作空间');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#workspace-pop')?.hidden === true, null, {
    timeout: 5_000,
  });
  assert.equal(
    await page.evaluate(() => window.localStorage.getItem('icolink.cwd')),
    '',
    '取消管理弹窗不应偷偷切换当前工作目录',
  );
}

/** 归档 → 折叠区展开；归档区菜单提供取消归档与删除，删除前有确认。 */
async function exerciseArchiveFlow(page) {
  const firstGroup = '#history-list .workspace-group';
  await page.click(`${firstGroup} .history-more`);
  await page.waitForSelector('.sidebar-menu', { timeout: 3_000 });
  const menuText = await page.locator('.sidebar-menu').innerText();
  assert.match(menuText, /归档会话/);
  assert.match(menuText, /删除会话/);
  await page.click('.sidebar-menu-item:has-text("归档会话")');
  await page.waitForFunction(
    () => document.querySelector('.archived-group .project-count')?.textContent === '3',
    null,
    { timeout: 5_000 },
  );
  // 归档后从原工作空间分组移出（该组 12 条仍按上限保留 6 条），会话总数多出归档区那一条。
  assert.equal(await page.locator('#history-list .history').count(), 18);
  // 展开已归档：默认折叠的会话出现，状态记住。
  await page.click('.archived-head');
  await page.waitForFunction(() => document.querySelector('.archived-sessions')?.hidden === false);
  assert.equal(await page.locator('.archived-sessions .history').count(), 3);
  assert.equal(await page.evaluate(() => window.localStorage.getItem('icolink.archivedOpen')), '1');

  // 归档区会话的菜单提供「取消归档」与「删除会话」两种独立操作。
  await page.click('.archived-sessions .history-more');
  await page.waitForSelector('.sidebar-menu', { timeout: 3_000 });
  const archivedMenu = await page.locator('.sidebar-menu').innerText();
  assert.match(archivedMenu, /取消归档/);
  assert.match(archivedMenu, /删除会话/);
  await page.click('.sidebar-menu-item:has-text("删除会话")');
  await page.waitForSelector('#confirm-dialog[open]', { timeout: 3_000 });
  assert.match(await page.locator('#confirm-message').innerText(), /删除这个会话/);
  await page.click('#confirm-ok');
  await page.waitForFunction(
    () => document.querySelector('.archived-group .project-count')?.textContent === '2',
    null,
    { timeout: 5_000 },
  );
  assert.equal(await page.locator('.archived-sessions .history').count(), 2);
}

test('UI 冒烟：侧栏按工作空间分组，支持会话归档折叠与删除，布局不叠合', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = new Date('2026-12-10T02:00:00.000Z').toISOString();
  const wsB = 'C:/Work/ProjectB';
  const makeRun = (index, workspace, extra = {}) => ({
    id: `run_side${String(index).padStart(4, '0')}`,
    prompt: `侧栏第 ${index} 条会话`,
    mode: 'broadcast',
    cwd: workspace || dir,
    workspace,
    harnessIds: ['workbuddy'],
    state: 'COMPLETED',
    outcome: 'ok',
    rounds: 1,
    synthesize: false,
    createdAt: new Date(Date.parse(at) - index * 60_000).toISOString(),
    startedAt: at,
    endedAt: at,
    archivedAt: null,
    steps: [],
    events: [],
    materials: [],
    citations: [],
    failures: [],
    ...extra,
  });
  const runs = [
    ...Array.from({ length: 12 }, (_, i) => makeRun(i + 1, dir)),
    ...Array.from({ length: 6 }, (_, i) => makeRun(20 + i, wsB)),
    ...Array.from({ length: 3 }, (_, i) => makeRun(30 + i, '')),
    makeRun(40, dir, { archivedAt: at }),
    makeRun(41, '', { archivedAt: at }),
  ];
  const { core } = fakeCore(dir);
  core.config = {
    ...core.config,
    settings: { ...core.config.settings, historyLimit: 6, workspaceRoots: [dir, wsB] },
    listHarnessesAsync: async () =>
      HARNESSES.map((id) => ({ id, name: id, detected: true, authStatus: 'ready' })),
    findHarness: (id) => ({ id, name: id, detected: true, authStatus: 'ready' }),
  };
  core.store = {
    file: path.join(dir, 'runs.json'),
    list: () => runs,
    get: (id) => runs.find((item) => item.id === id) || null,
    storage: { readRun: (id) => runs.find((item) => item.id === id) || null },
    runsOfThread: (tid) => runs.filter((r) => (r.threadId || r.id) === tid),
    setThreadArchived: (id, archived) => {
      const target = runs.find((r) => r.id === id);
      if (!target) return null;
      const stamp = archived ? new Date().toISOString() : null;
      for (const r of runs) if ((r.threadId || r.id) === (target.threadId || target.id)) r.archivedAt = stamp;
      return runs.filter((r) => (r.threadId || r.id) === (target.threadId || target.id)).map(publicRun);
    },
    deleteThread: (id) => {
      const target = runs.find((r) => r.id === id);
      if (!target) return null;
      const ids = runs
        .filter((r) => (r.threadId || r.id) === (target.threadId || target.id))
        .map((r) => r.id);
      for (const rid of ids) {
        const idx = runs.findIndex((r) => r.id === rid);
        if (idx !== -1) runs.splice(idx, 1);
      }
      return { removed: ids };
    },
  };
  const token = 'e2e-sidebar-0123456789ab';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => document.querySelectorAll('#history-list .workspace-group').length === 3,
    null,
    {
      timeout: 10_000,
    },
  );

  // 1) 结构：不再有项目分组/新建项目/默认项目/全部运行；按工作空间（工作目录）分组。
  const structure = await page.evaluate(() => ({
    projectButtonsGone: !document.getElementById('project-new') && !document.getElementById('project-edit'),
    noLegacyRows: !document.querySelector('#history-list .project-all'),
    newBtnLabel: document.getElementById('new-btn')?.getAttribute('aria-label') || '',
    newBtnIcon: document.getElementById('new-btn')?.querySelector('use')?.getAttribute('href') || '',
    newBtnSize: (() => {
      const r = document.getElementById('new-btn').getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height) };
    })(),
    newBtnInToolbar: Boolean(document.querySelector('.toolbar #new-btn')),
    newBtnInSidebar: Boolean(document.querySelector('#sidebar #new-btn')),
    groups: [...document.querySelectorAll('#history-list .workspace-group')].map((g) => ({
      ws: g.dataset.workspace,
      name: g.querySelector('.project-name')?.textContent || '',
      count: g.querySelector('.project-count')?.textContent || '',
      rows: g.querySelectorAll('.history').length,
      actions: [...g.querySelectorAll('.ws-action')].map((b) => b.className),
    })),
    archived: {
      count: document.querySelector('.archived-group .project-count')?.textContent || '',
      hidden: document.querySelector('.archived-sessions')?.hidden === true,
    },
    historyCount: document.querySelectorAll('#history-list .history').length,
    listInScroll: Boolean(
      document.getElementById('history-scroll')?.contains(document.getElementById('history-list')),
    ),
  }));
  assert.equal(structure.projectButtonsGone, true, '项目新建/编辑按钮已从侧栏移除');
  assert.equal(structure.noLegacyRows, true, '不再有「全部运行」根项');
  assert.equal(structure.newBtnLabel, '新建', '「新建」按钮具备可访问名与悬浮提示');
  assert.equal(structure.newBtnIcon, '#i-plus');
  assert.ok(
    structure.newBtnSize.h >= 26 && structure.newBtnSize.h <= 32 && structure.newBtnSize.w >= 40,
    `主区顶部「＋ 新建」为紧凑文字按钮：${JSON.stringify(structure.newBtnSize)}`,
  );
  assert.equal(structure.newBtnInToolbar, true, '新建唯一入口在主区顶部');
  assert.equal(structure.newBtnInSidebar, false, '侧栏不放第二份新建入口');
  assert.deepEqual(
    structure.groups.map((g) => [g.name, g.count, g.rows, g.actions.length]),
    [
      [path.basename(dir), '6', 6, 2],
      ['ProjectB', '6', 6, 2],
      ['无归属会话', '3', 3, 0],
    ],
    '按工作空间分组（无归属最后），每个工作空间保留 historyLimit 条，无归属不带 + / ⋯',
  );
  assert.equal(structure.archived.count, '2', '已归档会话收在底部折叠区');
  assert.equal(structure.archived.hidden, true, '已归档默认折叠');
  assert.equal(structure.historyCount, 17, '未归档分组 6+6+3 + 折叠的 2 条归档 = 17');
  assert.equal(structure.listInScroll, true);

  // 2/3) 矮窗口不叠合；滚动只在历史列表内发生，标题与筛选固定不动。
  await checkSidebarLayout(page);

  // 4) 折叠工作空间分组并记住；再次点击展开。
  const firstGroup = '#history-list .workspace-group';
  await page.click(`${firstGroup} .project-head`);
  await page.waitForFunction(
    () => document.querySelector('#history-list .workspace-group .project-sessions')?.hidden === true,
    null,
    { timeout: 3_000 },
  );
  assert.equal(await page.getAttribute(`${firstGroup} .project-head`, 'aria-expanded'), 'false');
  const collapsedPref = await page.evaluate(
    () => window.localStorage.getItem('icolink.collapsedWorkspaces') || '',
  );
  assert.ok(collapsedPref.includes('icolink-e2e-'), '折叠状态应写入偏好');
  await page.click(`${firstGroup} .project-head`);
  await page.waitForFunction(
    () => document.querySelector('#history-list .workspace-group .project-sessions')?.hidden === false,
    null,
    { timeout: 3_000 },
  );

  // 5) 新建会话：全局 + 不预设工作空间（置空）；分组 + 预设该工作空间。
  await page.evaluate(() =>
    document.querySelectorAll('#history-list .workspace-group')[1].querySelector('.ws-new').click(),
  );
  await page.waitForFunction((ws) => window.localStorage.getItem('icolink.cwd') === ws, wsB, {
    timeout: 3_000,
  });
  assert.match(await page.locator('#cwd-label').innerText(), /ProjectB/);
  await page.waitForFunction(
    () => document.querySelectorAll('#history-list .workspace-group')[1]?.classList.contains('is-current'),
    null,
    { timeout: 3_000 },
  );
  await startNewSession(page);
  await page.waitForFunction(
    () => document.getElementById('cwd-label')?.textContent === '选择工作目录',
    null,
    {
      timeout: 3_000,
    },
  );
  assert.equal(
    await page.evaluate(() => window.localStorage.getItem('icolink.cwd')),
    '',
    '直接点新建会话应把工作空间置空',
  );
  await checkWorkspaceMenuPrefill(page, wsB);

  // 6) 会话菜单：归档与删除是两种独立操作，已归档折叠区可展开并记住。
  await exerciseArchiveFlow(page);

  // 7) 设置页：搜索与分类目录固定在滚动区外，滚动时不会与内容叠合。
  await checkSettingsLayout(page);
  await page.keyboard.press('Escape');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：桌面桥只装一次、目录选择只填值、设置搜索覆盖全部设置组', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { core } = fakeCore(dir);
  // 页面要真的列出执行者：覆盖成带 Harness 的配置（fakeCore 默认返回空列表）。
  core.config = {
    ...core.config,
    listHarnessesAsync: async () =>
      HARNESSES.map((id) => ({ id, name: id, detected: true, authStatus: 'ready' })),
    findHarness: (id) => ({ id, name: id, detected: true, authStatus: 'ready' }),
  };
  const token = 'e2e-desktop-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());

  // ── 普通浏览器：没有桌面桥时目录按钮必须藏着；设置搜索覆盖常用组 ──
  const plain = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const plainErrors = [];
  plain.on('pageerror', (error) => plainErrors.push(String(error)));
  await plain.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await plain.waitForSelector('#harness-picker-btn', { timeout: 10_000 });

  await plain.click('#cwd-btn');
  await plain.waitForSelector('#workspace-pop:not([hidden])', { timeout: 5_000 });
  assert.equal(await plain.locator('#ws-cwd-pick').isVisible(), false, '浏览器里没有原生选择器，按钮应隐藏');
  assert.equal(await plain.locator('#ws-roots').count(), 0, '工作目录只保留一个输入框，不再拆出授权目录');
  assert.equal((await plain.locator('#ws-cwd-note').innerText()).trim(), '', '不再显示保存后切换的说明小字');
  assert.equal(await plain.locator('dialog#workspace-dialog').count(), 0, '旧工作目录模态已移除');
  // 连续两次打开：非模态 popover 幂等，不抛异常，X 一次关闭。
  await plain.evaluate(() => {
    document.getElementById('ws-close').click();
    const btn = document.getElementById('cwd-btn');
    btn.click();
    btn.click();
  });
  await plain.waitForSelector('#workspace-pop:not([hidden])', { timeout: 5_000 });
  await plain.click('#ws-close');
  await plain.waitForFunction(() => document.querySelector('#workspace-pop')?.hidden === true);

  await clickRail(plain, '#open-settings');
  await plain.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  assert.equal(await plain.locator('#set-locale').isVisible(), true);
  assert.equal(await plain.locator('#mcp-client-id').isVisible(), false);
  // 设置分类导航：高级类未展开时隐藏；高风险类目标识与后果说明。
  assert.equal(await plain.locator('#settings-nav').isVisible(), true);
  assert.equal(await plain.locator('#settings-nav [data-settings-jump]').count(), 7);
  assert.equal(
    await plain.locator('[data-settings-jump="settings-cat-network"]').isVisible(),
    false,
    '高级类默认隐藏，展开「显示高级设置」后才出现',
  );
  await plain.click('[data-settings-jump="settings-cat-access"]');
  assert.equal(
    await plain.locator('[data-settings-jump="settings-cat-access"]').getAttribute('aria-current'),
    'true',
  );
  assert.equal(await plain.locator('.field-group.is-risky .risk-badge').innerText(), '高风险选项');
  assert.equal(await plain.locator('#set-allow-full-access').isVisible(), true, '完全访问归到权限类');
  await plain.fill('#set-search', '主题');
  assert.equal(await plain.locator('#set-locale').isVisible(), true, '命中的常用组应保留');
  assert.equal(
    await plain.locator('#settings-form .field-group').nth(1).isVisible(),
    false,
    '不匹配的常用组也应隐藏，而不是永远全露',
  );
  assert.match(await plain.locator('#set-search-note').innerText(), /找到 1 组设置/);
  await plain.fill('#set-search', 'mcp');
  assert.equal(await plain.locator('#mcp-client-id').isVisible(), true, '搜索命中高级组时自动显示');
  await plain.fill('#set-search', '');
  assert.equal(await plain.locator('#mcp-client-id').isVisible(), false, '清空后恢复高级设置的显示偏好');
  assert.equal(await plain.locator('#set-locale').isVisible(), true);

  await plain.click('#settings-dialog .icon-btn[data-close]');
  await plain.waitForFunction(() => !document.querySelector('#settings-dialog')?.open);
  assert.equal(
    await plain.evaluate(() => document.activeElement?.id || ''),
    'open-settings',
    '关闭弹窗后焦点应回到打开它的按钮',
  );
  assert.deepEqual(plainErrors, [], '普通页面不应有未捕获异常');
  await plain.close();

  // ── 带桌面桥（模拟 preload）：窗口按钮一次只发一次 IPC；选择器只填值 ──
  const desk = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const deskErrors = [];
  desk.on('pageerror', (error) => deskErrors.push(String(error)));
  await desk.addInitScript(() => {
    window.__calls = { minimize: 0, toggleMaximize: 0, close: 0, ready: 0, picks: [], listeners: [] };
    window.__picked = 'D:/Work/Run';
    window.icolinkDesktop = {
      minimize: () => {
        window.__calls.minimize += 1;
      },
      toggleMaximize: () => {
        window.__calls.toggleMaximize += 1;
      },
      close: () => {
        window.__calls.close += 1;
      },
      ready: () => {
        window.__calls.ready += 1;
      },
      onMaximizedChange: (callback) => {
        window.__calls.listeners.push(callback);
        return () => {};
      },
      pickDirectory: () => {
        window.__calls.picks.push(window.__picked);
        return Promise.resolve(window.__picked);
      },
    };
  });
  await desk.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await desk.waitForSelector('#win-controls:not([hidden])', { timeout: 10_000 });
  await desk.click('#win-min');
  await desk.click('#win-max');
  await desk.click('#win-close');
  const calls = await desk.evaluate(() => ({
    minimize: window.__calls.minimize,
    toggleMaximize: window.__calls.toggleMaximize,
    close: window.__calls.close,
    ready: window.__calls.ready,
    listeners: window.__calls.listeners.length,
  }));
  assert.deepEqual(
    calls,
    { minimize: 1, toggleMaximize: 1, close: 1, ready: 1, listeners: 1 },
    '窗口按钮每个只应发一次 IPC，状态监听只注册一次',
  );
  await desk.evaluate(() => window.__calls.listeners[0](true));
  assert.equal(await desk.evaluate(() => document.body.classList.contains('is-maximized')), true);
  assert.equal(await desk.getAttribute('#win-max', 'aria-label'), '还原');

  await desk.waitForSelector('#harness-picker-btn', { timeout: 10_000 });
  await desk.click('#cwd-btn');
  await desk.waitForSelector('#workspace-pop:not([hidden])', { timeout: 5_000 });
  assert.equal(await desk.locator('#ws-cwd-pick').isVisible(), true, '桌面壳里应显示原生选择按钮');
  await desk.click('#ws-cwd-pick');
  assert.equal(await desk.inputValue('#ws-cwd'), 'D:/Work/Run', '选中的目录应自动填入工作目录');
  assert.equal(
    (await desk.locator('#ws-cwd-note').innerText()).trim(),
    '',
    '不再显示「保存后切换」说明小字，保存后直接同步',
  );
  // 取消选择：什么都不改。
  await desk.evaluate(() => {
    window.__picked = null;
  });
  await desk.click('#ws-cwd-pick');
  assert.equal(await desk.inputValue('#ws-cwd'), 'D:/Work/Run', '取消选择不应改动表单');

  // 无边框窗口：触发器/工作流页头的动作按钮必须避开右上角窗口按钮（重叠回归）。
  await desk.keyboard.press('Escape');
  await desk.waitForFunction(() => document.querySelector('#workspace-pop')?.hidden === true);
  await clickRail(desk, '#nav-triggers');
  await desk.waitForSelector('#trg-form', { timeout: 5_000 });
  const overlap = await desk.evaluate(() => {
    const controls = document.getElementById('win-controls').getBoundingClientRect();
    const close = document.getElementById('automation-close').getBoundingClientRect();
    const remove = document.getElementById('trg-delete').getBoundingClientRect();
    const wfPad = getComputedStyle(document.querySelector('.graph-pane-head')).paddingRight;
    const intersects = (a, b) =>
      Math.min(a.right, b.right) - Math.max(a.left, b.left) > 2 &&
      Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 2;
    return {
      controlsLeft: controls.left,
      actionsRight: close.right,
      removeRight: remove.right,
      removeOverlaps:
        intersects(remove, controls) || (remove.right > controls.left - 4 && remove.top < controls.bottom),
      wfPad,
    };
  });
  assert.ok(
    overlap.actionsRight <= overlap.controlsLeft - 4,
    `自动化总览抽屉关闭按钮压到窗口按钮：${JSON.stringify(overlap)}`,
  );
  assert.equal(overlap.removeOverlaps, false, '删除按钮不应被窗口按钮盖住');
  assert.equal(overlap.wfPad, '152px', '右侧工作台头部同样应为窗口按钮留出位置');

  // 无边框窗口：顶栏/品牌行是 -webkit-app-region: drag 的系统拖拽区，会吞掉
  // 落在其矩形里的真实点击（运行中顶栏变高后，高弹窗的头部与右上角叉号就在其中）。
  // 弹窗打开期间必须关掉拖拽区，弹窗自身也要声明 no-drag，否则点叉号像点标题栏。
  await desk.click('#nav-sessions');
  const appRegion = (selector) =>
    desk.evaluate(
      (sel) => getComputedStyle(document.querySelector(sel)).getPropertyValue('-webkit-app-region').trim(),
      selector,
    );
  assert.equal(await appRegion('.toolbar'), 'drag', '平时顶栏应是窗口拖动区');
  assert.equal(await appRegion('.side-top'), 'drag', '平时侧栏头部应是窗口拖动区');
  await clickRail(desk, '#open-settings');
  await desk.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  assert.equal(await appRegion('.toolbar'), 'no-drag', '弹窗打开时顶栏不能再占着系统拖拽区');
  assert.equal(await appRegion('.side-top'), 'no-drag', '弹窗打开时侧栏头部不能再占着系统拖拽区');
  assert.equal(await appRegion('#settings-dialog'), 'no-drag', '弹窗自身应是 no-drag');
  await desk.keyboard.press('Escape');
  await desk.waitForFunction(() => !document.querySelector('#settings-dialog')?.open);
  assert.equal(await appRegion('.toolbar'), 'drag', '弹窗关闭后顶栏恢复拖动区');

  assert.deepEqual(deskErrors, [], '桌面桥页面不应有未捕获异常');
});

test('UI 冒烟：弹窗约定——都有关闭入口、Esc 恢复焦点、存模板回车走保存', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { core } = fakeCore(dir);
  core.config = {
    ...core.config,
    listHarnessesAsync: async () =>
      HARNESSES.map((id) => ({ id, name: id, detected: true, authStatus: 'ready' })),
    findHarness: (id) => ({ id, name: id, detected: true, authStatus: 'ready' }),
  };
  const token = 'e2e-dialogs-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());

  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });

  // 1) 静态清点：除「必须二选一」的确认框外，每个 dialog 都应有 data-close 入口；
  //    确认类两个反而不能挂 data-close（不能给用户一条绕开选择的静默关闭路径）。
  const audit = await page.evaluate(() => {
    const exempt = new Set(['confirm-dialog', 'unsaved-dialog']);
    const missing = [];
    const unexpected = [];
    for (const dialog of document.querySelectorAll('dialog')) {
      const hasClose = Boolean(dialog.querySelector('[data-close]'));
      if (!exempt.has(dialog.id) && !hasClose) missing.push(dialog.id);
      if (exempt.has(dialog.id) && hasClose) unexpected.push(dialog.id);
    }
    return { total: document.querySelectorAll('dialog').length, missing, unexpected };
  });
  assert.ok(audit.total >= 24, '静态 dialog 数量不对劲：' + audit.total);
  assert.deepEqual(audit.missing, [], '这些弹窗缺少 data-close 入口：' + audit.missing.join('、'));
  assert.deepEqual(audit.unexpected, [], '确认类弹窗不应有 data-close：' + audit.unexpected.join('、'));

  // 2) 帮助弹窗：按钮打开 → X 关闭 → 焦点回到帮助按钮。
  await clickRail(page, '#open-help');
  await page.waitForSelector('#help-dialog[open]', { timeout: 5_000 });
  await page.click('#help-close');
  await page.waitForFunction(() => !document.querySelector('#help-dialog')?.open);
  assert.equal(await page.evaluate(() => document.activeElement?.id || ''), 'open-help');

  // 3) 帮助弹窗：F1 打开 → Esc 关闭 → 焦点回到触发前的位置。
  await page.keyboard.press('F1');
  await page.waitForSelector('#help-dialog[open]', { timeout: 5_000 });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#help-dialog')?.open);
  assert.equal(await page.evaluate(() => document.activeElement?.id || ''), 'open-help');

  // 4) 工作目录弹窗：Esc 关闭，焦点回触发按钮。
  await page.click('#cwd-btn');
  await page.waitForSelector('#workspace-pop:not([hidden])', { timeout: 5_000 });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#workspace-pop')?.hidden === true);
  assert.equal(await page.evaluate(() => document.activeElement?.id || ''), 'cwd-btn');

  // 5) 存为模板弹窗：在名称框按回车应命中「保存」（returnValue=ok），
  //    不能落到 DOM 里排在前面的「取消」上静默丢输入。
  assert.equal(
    await page.evaluate(() => {
      const dialog = document.getElementById('save-template-dialog');
      dialog.returnValue = '';
      document.getElementById('save-template-name').value = '回车测试';
      dialog.showModal();
      const input = document.getElementById('save-template-name');
      input.focus();
      input.select();
      return dialog.open;
    }),
    true,
  );
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => !document.getElementById('save-template-dialog')?.open, null, {
    timeout: 5_000,
  });
  assert.equal(
    await page.evaluate(() => document.getElementById('save-template-dialog').returnValue),
    'ok',
    '回车应走保存',
  );

  // 6) 连续开关同一弹窗不残留：#cwd-btn 连点两次不能抛 InvalidStateError，X 关一次就干净。
  await page.evaluate(() => {
    const btn = document.getElementById('cwd-btn');
    btn.click();
    btn.click();
  });
  await page.waitForSelector('#workspace-pop:not([hidden])', { timeout: 5_000 });
  await page.click('#ws-close');
  await page.waitForFunction(() => document.querySelector('#workspace-pop')?.hidden === true);

  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：输入区分层——执行选项独立成组、附件直连选择器、轮数非法保留上次值', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { core } = fakeCore(dir);
  core.config = {
    ...core.config,
    listHarnessesAsync: async () =>
      HARNESSES.map((id) => ({ id, name: id, detected: true, authStatus: 'ready' })),
    findHarness: (id) => ({ id, name: id, detected: true, authStatus: 'ready' }),
  };
  const token = 'e2e-composer-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());

  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });

  // 1) 输入区只留必需控件：Harness 触发器 + 附件 + 发送；旧选项/成本/并行发送句均已删除。
  const barText = await page.locator('.composer-bar').innerText();
  assert.doesNotMatch(
    barText,
    /结束后汇总|执行选项|汇总者|本次完全访问|将并行发送给|选项/,
    '旧选项/广播文案不再出现',
  );
  const composerBarText = await page.locator('.composer-bar').innerText();
  assert.equal(composerBarText.includes('Harness 2'), false, '不再显示裸 Harness N');
  assert.equal(composerBarText.includes('模型 · 自动'), true, '模型触发器默认显示「模型 · 自动」');
  for (const id of [
    'options-btn',
    'composer-options',
    'cost-btn',
    'cost-popover',
    'send-scope',
    'selection-chip',
  ]) {
    assert.equal(await page.locator(`#${id}`).count(), 0, `#${id} 应已删除`);
  }
  const barButtons = await page.evaluate(() =>
    [...document.querySelectorAll('.composer-bar button')]
      .filter((b) => b.offsetParent !== null)
      .map((b) => b.id),
  );
  assert.deepEqual(barButtons, ['attach-btn', 'harness-picker-btn', 'send-btn']);

  // 2) 附件：只有一个「+」图标，点开小菜单选择文件/文件夹；不再有箭头第二按钮。
  assert.equal(await page.locator('#attach-toggle').count(), 0, '不再有附件下拉箭头按钮');
  const probe = await page.evaluate(() => {
    const input = document.getElementById('attach-input');
    let clicked = 0;
    const original = input.click;
    input.click = () => {
      clicked += 1;
    };
    const btn = document.getElementById('attach-btn');
    btn.click();
    const open1 = document.getElementById('attach-menu').hidden === false;
    const expanded1 = btn.getAttribute('aria-expanded');
    const acts = [...document.querySelectorAll('#attach-menu button')].map((b) => b.dataset.act);
    document.querySelector('#attach-menu [data-act="files"]').click();
    const clickedAfterPick = clicked;
    const closedAfterPick = document.getElementById('attach-menu').hidden === true;
    btn.click();
    const open2 = document.getElementById('attach-menu').hidden === false;
    btn.click();
    const closed2 = document.getElementById('attach-menu').hidden === true;
    input.click = original;
    return { open1, expanded1, acts, clickedAfterPick, closedAfterPick, open2, closed2, clicked };
  });
  assert.deepEqual(probe, {
    open1: true,
    expanded1: 'true',
    acts: ['files', 'dir'],
    clickedAfterPick: 1,
    closedAfterPick: true,
    open2: true,
    closed2: true,
    clicked: 1,
  });

  // 3) 轮数/模式/执行选项/完全访问不再从外部界面暴露；后端旧模式 API 兼容由后端单测覆盖。
  assert.equal(await page.locator('#mode-list').count(), 0);
  assert.equal(await page.locator('#rounds-field').count(), 0, '轮数字段已删除');
  assert.equal(await page.locator('#synth-toggle').count(), 0, '结束后汇总开关已删除');
  assert.equal(await page.locator('#full-access-toggle').count(), 0, '本次完全访问开关已删除');

  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：第 4 批信息架构——侧栏配置可折叠、空状态是引导、工具栏分组、检查器页签', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { core } = fakeCore(dir);
  core.config = {
    ...core.config,
    listHarnessesAsync: async () =>
      HARNESSES.map((id) => ({ id, name: id, detected: true, authStatus: 'ready' })),
    findHarness: (id) => ({ id, name: id, detected: true, authStatus: 'ready' }),
  };
  const token = 'e2e-ia4-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());

  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });

  // 1) R4 外壳：44px 图标栏 + 单一侧栏 + 主区顶部新建/画布开关；无「更多」菜单。
  const shell = await page.evaluate(() => {
    const rect = (sel) => {
      const r = document.querySelector(sel)?.getBoundingClientRect();
      return r ? { w: Math.round(r.width), h: Math.round(r.height) } : null;
    };
    return {
      rail: rect('.rail'),
      side: rect('#sidebar'),
      railIds: [...document.querySelectorAll('.rail .rail-btn')].map((b) => b.id),
      sideHasSetup: Boolean(document.getElementById('session-setup')),
      modeInSidebar: Boolean(document.querySelector('#sidebar #mode-list')),
      harnessInSidebar: Boolean(document.querySelector('#sidebar #harness-list')),
      harnessPopoverHidden: document.getElementById('harness-popover')?.hidden === true,
      optionsGone: !document.getElementById('options-btn') && !document.getElementById('composer-options'),
      costGone: !document.getElementById('cost-btn') && !document.getElementById('cost-popover'),
      newBtnLabel: document.getElementById('new-btn')?.getAttribute('aria-label') || '',
      newBtnInToolbar: Boolean(document.querySelector('.toolbar #new-btn')),
      newBtnInSidebar: Boolean(document.querySelector('#sidebar #new-btn')),
      moreMenuGone: !document.getElementById('rail-more-btn') && !document.getElementById('rail-more-menu'),
      searchBox: Boolean(document.getElementById('history-search')),
      sidebarFooterGone: !document.getElementById('sidebar-footer'),
      status: Boolean(document.getElementById('sidebar-status')),
    };
  });
  assert.equal(shell.rail && shell.rail.w, 44, `左侧极窄图标栏应为 44px：${JSON.stringify(shell.rail)}`);
  assert.ok(
    shell.side && shell.side.w >= 260 && shell.side.w <= 280,
    `侧栏宽 260–280：${JSON.stringify(shell.side)}`,
  );
  assert.deepEqual(shell.railIds, [
    'nav-sessions',
    'rail-inbox',
    'nav-triggers',
    'knowledge-btn',
    'stats-btn',
    'open-doctor',
    'open-help',
    'rail-theme',
    'open-settings',
  ]);
  assert.equal(shell.sideHasSetup, false, '侧栏不再堆放会话配置');
  assert.equal(shell.modeInSidebar, false, '协作模式不再常驻侧栏');
  assert.equal(shell.harnessInSidebar, false, '模型选择已移入输入区弹层');
  assert.equal(shell.harnessPopoverHidden, true, '模型弹层首屏收起');
  assert.equal(shell.optionsGone, true, '选项 popover 与按钮已删除');
  assert.equal(shell.costGone, true, '成本 popover 与按钮已删除');
  assert.equal(shell.newBtnLabel, '新建');
  assert.equal(shell.newBtnInToolbar, true, '新建唯一在主区顶部');
  assert.equal(shell.newBtnInSidebar, false, '侧栏没有第二份新建入口');
  assert.equal(shell.moreMenuGone, true, '「更多」popover 已删除');
  assert.equal(shell.searchBox, true, '侧栏顶部常驻搜索框');
  assert.equal(shell.sidebarFooterGone, true, '旧 slim footer 已删除');
  assert.equal(shell.status, true, '侧栏底部静默状态行存在');

  // 1b) Harness 弹层：长列表在弹层内部滚动，行不重叠、不溢出视口。
  await openHarnessPicker(page);
  const overflow = await page.evaluate(async () => {
    const list = document.getElementById('harness-list');
    const originals = [...list.children];
    for (let round = 0; round < 20; round += 1) {
      for (const node of originals) list.append(node.cloneNode(true));
    }
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const pop = document.getElementById('harness-popover').getBoundingClientRect();
    const rows = [...list.querySelectorAll('.harness')].slice(0, 2).map((el) => {
      const r = el.getBoundingClientRect();
      return { top: Math.round(r.top), bottom: Math.round(r.bottom), h: Math.round(r.height) };
    });
    const result = {
      scrolls: list.scrollHeight > list.clientHeight + 4,
      inViewport: pop.left >= 0 && pop.right <= window.innerWidth + 1 && pop.top >= 0,
      rowsDisjoint: rows.length === 2 ? rows[0].bottom <= rows[1].top + 1 : true,
      rowsCompact: rows.every((row) => row.h > 16 && row.h <= 64),
    };
    for (const node of [...list.children].slice(originals.length)) node.remove();
    return result;
  });
  assert.equal(overflow.scrolls, true, '超长 Harness 列表应在弹层内部滚动');
  assert.equal(overflow.inViewport, true, 'Harness 弹层不应溢出视口');
  assert.equal(overflow.rowsDisjoint, true, 'Harness 行不应换行重叠');
  assert.equal(overflow.rowsCompact, true, 'Harness 行保持紧凑单行副标题');
  await closeHarnessPicker(page);

  // 1c) 「更多」popover 已删除：低层级入口直接摆在左侧图标栏（指南/主题/设置收在底部）。
  assert.equal(await page.locator('#rail-more-btn').count(), 0);
  assert.equal(await page.locator('#rail-more-menu').count(), 0);
  const railGroups = await page.evaluate(() => ({
    main: [...document.querySelectorAll('.rail-main .rail-btn')].map((b) => b.id),
    bottom: [...document.querySelectorAll('.rail-bottom .rail-btn')].map((b) => b.id),
  }));
  assert.deepEqual(railGroups, {
    main: ['nav-sessions', 'rail-inbox', 'nav-triggers', 'knowledge-btn', 'stats-btn', 'open-doctor'],
    bottom: ['open-help', 'rail-theme', 'open-settings'],
  });

  // 2) 空状态：居中极简输入区（不是旧海报/引导长文）；R3 无大标题、无右栏。
  const emptyAudit = await page.evaluate(() => ({
    guide: document.querySelectorAll('#empty-state .empty-guide').length,
    steps: document.querySelectorAll('#empty-state .empty-steps li').length,
    graphic: document.querySelectorAll('#empty-state .empty-graphic').length,
    mode: document.querySelectorAll('#empty-state .empty-mode-line').length,
    welcome: Boolean(document.getElementById('composer-welcome')),
    paneVisible: document.getElementById('graph-pane')?.offsetParent !== null,
  }));
  assert.deepEqual(emptyAudit, {
    guide: 0,
    steps: 0,
    graphic: 0,
    mode: 0,
    welcome: false,
    paneVisible: false,
  });

  // 3) 运行工具栏：结果族与「更多」菜单分开；更多菜单可打开、Esc 收回焦点。
  const menuProbe = await page.evaluate(() => {
    const more = document.getElementById('run-more');
    const btn = document.getElementById('run-more-btn');
    document.getElementById('resume-btn').hidden = false;
    more.hidden = false;
    btn.click();
    const opened = !document.getElementById('run-more-menu').hidden;
    const expanded = btn.getAttribute('aria-expanded');
    const focusInMenu = document.activeElement?.closest('#run-more-menu') !== null;
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    const closedByEsc = document.getElementById('run-more-menu').hidden;
    const focusBack = document.activeElement?.id;
    const results = ['quality-btn', 'materials-btn', 'artifacts-btn', 'workspace-btn', 'board-btn'].every(
      (id) => document.getElementById('run-result-actions')?.contains(document.getElementById(id)),
    );
    const moreItems = ['resume-btn', 'save-template-btn', 'branch-btn', 'export-btn'].every((id) =>
      document.getElementById('run-more-menu')?.contains(document.getElementById(id)),
    );
    return { opened, expanded, focusInMenu, closedByEsc, focusBack, results, moreItems };
  });
  assert.deepEqual(menuProbe, {
    opened: true,
    expanded: 'true',
    focusInMenu: true,
    closedByEsc: true,
    focusBack: 'run-more-btn',
    results: true,
    moreItems: true,
  });

  // 4) 工作流检查器：节点 / 模板两级页签；面板可收起（右栏内抽屉），再展开。
  await pickWorkflowTemplate(page, '并行');
  await page.click('#wf-inspector-toggle');
  await page.waitForSelector('#wf-inspector:not([hidden])', { timeout: 5_000 });
  await page.waitForSelector('.wf-node.kind-join', { timeout: 10_000 });
  const initialTab = await page.evaluate(() => ({
    active: document.querySelector('#wf-inspector .wf-inspector-tab.is-active')?.textContent?.trim(),
    nodeDisabled: document.querySelectorAll('#wf-inspector .wf-inspector-tab')[0]?.disabled,
    templateText: (document.getElementById('wf-inspector')?.innerText || '').includes('模板设置'),
  }));
  assert.deepEqual(initialTab, { active: '模板', nodeDisabled: true, templateText: true });
  // 检查器是悬浮抽屉：通过真实 DOM click 选中节点，避免被抽屉遮挡。
  await page.evaluate(() => document.querySelector('.wf-node.kind-join')?.click());
  await page.waitForFunction(
    () => document.querySelectorAll('#wf-inspector .wf-inspector-tab')[0]?.classList.contains('is-active'),
    null,
    { timeout: 5_000 },
  );
  assert.match(await page.locator('#wf-inspector').innerText(), /标题/);
  // 切到「模板」：节点仍选中，但面板换成模板设置；再切回节点。
  await page.locator('#wf-inspector .wf-inspector-tab').nth(1).click();
  assert.match(await page.locator('#wf-inspector').innerText(), /模板设置/);
  assert.equal(
    await page
      .locator('#wf-inspector .wf-inspector-tab')
      .nth(1)
      .evaluate((el) => el.classList.contains('is-active')),
    true,
  );
  await page.locator('#wf-inspector .wf-inspector-tab').nth(0).click();
  assert.match(await page.locator('#wf-inspector').innerText(), /标题/);

  const before = await page.locator('#wf-canvas').boundingBox();
  await page.click('#wf-inspector-toggle');
  assert.equal(await page.locator('#wf-inspector').isVisible(), false);
  assert.equal(await page.getAttribute('#wf-inspector-toggle', 'aria-expanded'), 'false');
  const after = await page.locator('#wf-canvas').boundingBox();
  assert.equal(Math.round(after.width), Math.round(before.width), '检查器为悬浮抽屉，收起不挤压画布');
  await page.click('#wf-inspector-toggle');
  assert.equal(await page.locator('#wf-inspector').isVisible(), true);
  assert.equal(await page.getAttribute('#wf-inspector-toggle', 'aria-expanded'), 'true');

  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：无障碍与按钮扫描——可访问名、表单标签、重复 ID、非法 tabindex', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { core } = fakeCore(dir);
  core.config = {
    ...core.config,
    listHarnessesAsync: async () =>
      HARNESSES.map((id) => ({ id, name: id, detected: true, authStatus: 'ready' })),
    findHarness: (id) => ({ id, name: id, detected: true, authStatus: 'ready' }),
  };
  const token = 'e2e-a11y-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());

  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });

  const scan = async (surface) => {
    const issues = await page.evaluate(() => {
      const out = [];
      const nameOf = (el) => {
        const aria = (el.getAttribute('aria-label') || '').trim();
        if (aria) return aria;
        const by = el.getAttribute('aria-labelledby');
        if (by) {
          const text = by
            .split(/\s+/)
            .map((id) => document.getElementById(id)?.textContent || '')
            .join(' ')
            .trim();
          if (text) return text;
        }
        if (el.closest('label')) return (el.closest('label').textContent || '').trim();
        return (el.textContent || '').trim();
      };
      const fieldName = (el) => {
        const aria = (el.getAttribute('aria-label') || '').trim();
        if (aria) return aria;
        const by = el.getAttribute('aria-labelledby');
        if (by) {
          const text = by
            .split(/\s+/)
            .map((id) => document.getElementById(id)?.textContent || '')
            .join(' ')
            .trim();
          if (text) return text;
        }
        const wrap = el.closest('label');
        if (wrap) return (wrap.textContent || '').trim();
        const forLabel = el.id && document.querySelector(`label[for="${el.id}"]`);
        return forLabel ? (forLabel.textContent || '').trim() : '';
      };
      for (const btn of document.querySelectorAll('button')) {
        // 隐藏按钮（由脚本按状态填字）在显示前不要求可访问名。
        if (btn.hidden || btn.closest('[hidden]')) continue;
        if (!nameOf(btn)) out.push('button 无可访问名：' + (btn.id || btn.className || '(无标识)'));
      }
      for (const field of document.querySelectorAll('input, select, textarea')) {
        if (['hidden', 'file'].includes(field.type)) continue;
        if (!fieldName(field))
          out.push('控件无关联标签或标签为空：' + (field.id || field.name || field.type));
      }
      const ids = [...document.querySelectorAll('[id]')].map((el) => el.id);
      const dup = [...new Set(ids.filter((id, index) => ids.indexOf(id) !== index))];
      if (dup.length) out.push('重复 id：' + dup.join('、'));
      // 只查可交互控件：进度段等图形说明的 title 可以比 aria-label 更细。
      for (const el of document.querySelectorAll(
        'button[aria-label][title], input[aria-label][title], select[aria-label][title], textarea[aria-label][title], a[aria-label][title]',
      )) {
        if (el.getAttribute('aria-label') !== el.getAttribute('title')) {
          out.push('aria-label 与 title 不一致：' + (el.id || el.tagName));
        }
      }
      for (const el of document.querySelectorAll('[tabindex]')) {
        if (Number.isNaN(Number(el.getAttribute('tabindex')))) {
          out.push('非法 tabindex：' + (el.id || el.tagName));
        }
      }
      return out;
    });
    assert.deepEqual(issues, [], `${surface} 的无障碍扫描有问题：\n${issues.join('\n')}`);
  };

  // 1) 会话页（含侧栏、输入区、全部静态弹窗）；2) 设置弹窗 + 显示高级设置；
  await scan('会话页');
  await clickRail(page, '#open-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  await page.check('#set-advanced');
  await scan('设置（含高级）');
  await page.keyboard.press('Escape');

  // 3) Harness 详情弹窗与项目弹窗
  await openHarnessPicker(page);
  await page.locator('#harness-list .harness-main').first().click();
  await page.waitForSelector('#harness-dialog[open]', { timeout: 5_000 });
  await scan('Harness 详情');
  await page.keyboard.press('Escape');
  await openProjectDialog(page, '', { create: true });
  await scan('项目弹窗');
  await page.keyboard.press('Escape');

  // 4) 右侧工作台编辑态（画布 + 选中节点后的检查器）。
  await pickWorkflowTemplate(page, '并行');
  await page.waitForSelector('.wf-node', { timeout: 10_000 });
  await page.locator('.wf-node').first().click();
  await page.waitForFunction(
    () => document.querySelectorAll('#wf-inspector .wf-inspector-tab')[0]?.classList.contains('is-active'),
    null,
    { timeout: 5_000 },
  );
  await scan('工作流（节点检查器）');

  // 5) 触发器视图
  await clickRail(page, '#nav-triggers');
  await page.waitForSelector('#trg-form', { timeout: 5_000 });
  await scan('触发器');

  // 6) 图标去重：几个关键按钮不再共用同一个图标符号
  const iconRefs = await page.evaluate(() => {
    const icon = (id) => document.getElementById(id)?.querySelector('use')?.getAttribute('href') || '';
    return {
      stats: icon('stats-btn'),
      newBtn: icon('new-btn'),
      materials: icon('materials-btn'),
      artifacts: icon('artifacts-btn'),
      workspace: icon('workspace-btn'),
      board: icon('board-btn'),
      resume: icon('resume-btn'),
      refresh: icon('refresh-harness'),
      saveTemplate: icon('save-template-btn'),
      exportBtn: icon('export-btn'),
    };
  });
  assert.notEqual(iconRefs.stats, '#i-spark', '统计不应再用类似 AI 的星火图标');
  assert.notEqual(iconRefs.stats, iconRefs.newBtn, '统计与新建会话不应共用同一个图标');
  assert.notEqual(iconRefs.materials, iconRefs.artifacts, '材料与产出不应共用文件夹');
  assert.notEqual(iconRefs.workspace, iconRefs.board, '运行工作空间与黑板不应共用图标');
  assert.notEqual(iconRefs.resume, iconRefs.refresh, '续跑与重新探测不应共用刷新图标');
  assert.notEqual(iconRefs.saveTemplate, iconRefs.exportBtn, '存为模板与导出不应共用图标');

  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

/** 旧的运行视图页签（任务/时间线）已移除：任务明细并入运行概况，时间线视图删除。 */
async function assertRunTabsGone(page) {
  const state = await page.evaluate(() => ({
    tabs: document.querySelectorAll('[data-run-view]').length,
    timeline: Boolean(document.getElementById('run-timeline')),
    tasksInOverview: Boolean(document.querySelector('#run-overview #run-tasks')),
  }));
  assert.deepEqual(state, { tabs: 0, timeline: false, tasksInOverview: true });
}

/** 展开运行概况里的「任务明细」并等待任务行出现。 */
async function openRunTasks(page) {
  await page.waitForSelector('#ro-details:not([hidden])', { timeout: 10_000 });
  await page.evaluate(() => {
    const details = document.getElementById('ro-details');
    if (details) details.open = true;
  });
  await page.waitForSelector('.run-task', { timeout: 10_000 });
}

test('UI 冒烟：可靠性——活动运行认领、新建会话清残留、快捷键尊重弹窗', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2a-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = Date.parse('2026-12-10T03:00:00.000Z');
  const run = {
    id: 'run_active01',
    prompt: '历史里的一条运行',
    mode: 'broadcast',
    cwd: dir,
    harnessIds: ['workbuddy'],
    state: 'COMPLETED',
    outcome: 'ok',
    rounds: 1,
    synthesize: false,
    createdAt: new Date(at).toISOString(),
    endedAt: new Date(at + 30_000).toISOString(),
    budget: {
      policy: 'stop',
      usage: [{ label: '时长', text: '1 / 60 秒', status: 'ok', limit: 60, note: '' }],
    },
    steps: [
      {
        id: 's1',
        harnessId: 'workbuddy',
        state: 'COMPLETED',
        label: '输出',
        attempt: 1,
        durationMs: 1000,
        output: 'ok',
      },
    ],
    graph: {
      tasks: [
        {
          id: 't1',
          title: '任务一',
          status: 'COMPLETED',
          assignedHarness: 'workbuddy',
          dependencies: [],
          attempts: 1,
          artifacts: [],
        },
      ],
      nodeMap: {},
      truncated: 0,
      ok: true,
      progress: {},
    },
    events: [],
    materials: [],
    citations: [],
    failures: [],
    progress: {},
  };
  let startCalls = 0;
  const core = {
    workflows: new WorkflowStore(path.join(dir, 'workflows.json')),
    projects: { get: () => null, rootsFor: (_project, roots) => roots, list: () => [] },
    config: {
      settings: { workspaceRoots: [dir], sandbox: { mode: 'off' }, budget: {} },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () =>
        HARNESSES.map((id) => ({ id, name: id, detected: true, authStatus: 'ready' })),
      findHarness: (id) => ({ id, name: id, detected: true, authStatus: 'ready' }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
    },
    store: {
      file: path.join(dir, 'runs.json'),
      get: (id) => (id === run.id ? run : null),
      storage: { readRun: (id) => (id === run.id ? run : null) },
      list: () => [publicRun(run)],
      subscribe: () => () => {},
    },
    orchestrator: {
      start: async () => {
        startCalls += 1;
        return run;
      },
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
      knowledgeOf: () => null,
    },
  };
  const token = 'e2e-r2a-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });

  await openHarnessPicker(page);
  await page.locator('#harness-list .harness input[type="checkbox"]').first().check();
  await closeHarnessPicker(page);
  await page.fill('#prompt', '这条指令不该从弹窗背后被快捷键发出去');
  await page.waitForFunction(() => !document.getElementById('send-btn').disabled);

  // R2-03：弹窗打开时 Ctrl+Enter 不得触发发送（否则弹窗背后会真的起一次运行）。
  await clickRail(page, '#open-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  await page.keyboard.press('Control+Enter');
  await page.waitForTimeout(350);
  assert.equal(startCalls, 0, '弹窗打开时快捷键不应发送');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#settings-dialog')?.open);

  // R2-02：加载一条已完成运行 → 概况与预算条可见；新建会话必须一起收起。
  await page.click('#history-list .history');
  await page.waitForSelector('#run-overview:not([hidden])', { timeout: 10_000 });
  assert.equal(await page.locator('#budget-strip').isHidden(), false, '这条运行的预算条应显示');
  await startNewSession(page);
  assert.equal(await page.locator('#run-overview').isHidden(), true, '新建会话应收起旧概况');
  assert.equal(await page.locator('#budget-strip').isHidden(), true, '新建会话应收起旧预算条');
  assert.equal(await page.locator('#budget-strip').evaluate((el) => el.children.length), 0);

  // R2-01 / R5：从历史点开仍在跑的会话必须认领当前舞台的活跃 run：
  // 运行中只显示一个主按钮「停止」替换发送，旧运行中胶囊不再存在。
  run.state = 'RUNNING';
  run.steps[0].state = 'RUNNING';
  delete run.endedAt;
  await page.click('#history-list .history');
  await page.waitForFunction(() => document.getElementById('stop-btn')?.hidden === false, null, {
    timeout: 10_000,
  });
  assert.equal(await page.locator('#send-btn').isHidden(), true, '运行中隐藏发送，由停止按钮替换');
  assert.equal(await page.locator('#stop-btn').innerText(), '停止');
  assert.equal(
    await page
      .locator('#stop-btn')
      .getAttribute('class')
      .then((c) => c.includes('btn-primary')),
    true,
  );
  assert.equal(await page.locator('#active-runs').count(), 0, '旧运行中胶囊已移除');
  assert.equal(startCalls, 0);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——工作流保存/预演防连点、模板切换旧响应不覆盖画布', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2b-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { core, store } = fakeCore(dir);
  core.config = {
    ...core.config,
    listHarnessesAsync: async () =>
      HARNESSES.map((id) => ({ id, name: id, detected: true, authStatus: 'ready' })),
    findHarness: (id) => ({ id, name: id, detected: true, authStatus: 'ready' }),
  };
  const templates = store.list();
  const slowTpl = templates.find((item) => item.name === '子流程：取数');
  const fastTpl = templates.find((item) => item.name.includes('并行'));
  const token = 'e2e-r2b-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  let delaySwitches = false;
  let patchCount = 0;
  let previewCount = 0;
  await page.route(/\/api\/workflows\/[^/]+$/, async (route) => {
    const method = route.request().method();
    const url = route.request().url();
    if (delaySwitches && method === 'GET') {
      if (url.endsWith(`/${slowTpl.id}`)) await new Promise((resolve) => setTimeout(resolve, 350));
      else if (url.endsWith(`/${fastTpl.id}`)) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (method === 'PATCH') {
      patchCount += 1;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    await route.continue();
  });
  await page.route('**/api/workflows/preview', async (route) => {
    previewCount += 1;
    await new Promise((resolve) => setTimeout(resolve, 250));
    await route.continue();
  });

  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await openWorkflowLibrary(page);

  // R2-10：先点慢模板再点快模板，后点的必须赢；慢模板晚到的响应不许覆盖画布。
  delaySwitches = true;
  await page.locator('#wf-templates .wf-template', { hasText: '子流程：取数' }).click();
  await page.locator('#wf-templates .wf-template', { hasText: '并行' }).click();
  await page.waitForFunction(
    () => (document.getElementById('wf-title')?.textContent || '').includes('并行'),
    null,
    { timeout: 5_000 },
  );
  await page.waitForTimeout(450);
  assert.match(await page.locator('#wf-title').innerText(), /并行/, '先点的慢响应不能把当前模板换回去');

  // R2-04：保存按钮在途禁用，连点两次只发一次 PATCH，完成后恢复可点。
  await page.evaluate(() => {
    const button = document.getElementById('wf-save');
    button.click();
    button.click();
  });
  assert.equal(await page.locator('#wf-save').isDisabled(), true, '保存在途应禁用按钮');
  assert.equal(await page.getAttribute('#wf-save', 'aria-busy'), 'true');
  await page.waitForFunction(() => document.getElementById('wf-save')?.disabled === false, null, {
    timeout: 5_000,
  });
  await page.waitForTimeout(150);
  assert.equal(patchCount, 1, '保存连点只应发一次 PATCH');

  // R2-04：预演连点两次只发一次请求，第二次不会因为对话框已开而抛 InvalidStateError。
  await page.evaluate(() => {
    const button = document.getElementById('wf-preview');
    button.click();
    button.click();
  });
  assert.equal(await page.locator('#wf-preview').isDisabled(), true, '预演在途应禁用按钮');
  await page.waitForSelector('#wf-preview-dialog[open]', { timeout: 5_000 });
  await page.waitForFunction(() => document.getElementById('wf-preview')?.disabled === false, null, {
    timeout: 5_000,
  });
  await page.waitForTimeout(200);
  assert.equal(previewCount, 1, '预演连点只应发一次请求');
  const toasts = await page.evaluate(() => document.querySelector('.toasts')?.innerText || '');
  assert.equal(toasts.includes('InvalidStateError'), false, '不应把 DOMException 当成预演失败提示');
  await page.click('#wf-preview-cancel');
  await page.waitForFunction(() => !document.querySelector('#wf-preview-dialog')?.open);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——离开工作流停轮询，回来接着看并收敛到完成', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2p-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { core } = fakeCore(dir);
  core.config = {
    ...core.config,
    listHarnessesAsync: async () =>
      HARNESSES.map((id) => ({ id, name: id, detected: true, authStatus: 'ready' })),
    findHarness: (id) => ({ id, name: id, detected: true, authStatus: 'ready' }),
  };
  const token = 'e2e-r2p-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));

  let runState = 'RUNNING';
  let runGets = 0;
  const statusRun = () => ({
    id: 'run_wf0001',
    prompt: '工作流运行',
    mode: 'lead',
    cwd: dir,
    harnessIds: ['workbuddy'],
    state: runState,
    createdAt: new Date().toISOString(),
    endedAt: runState === 'RUNNING' ? undefined : new Date().toISOString(),
    steps: [],
    graph: { tasks: [], nodeMap: {}, truncated: 0, ok: true, progress: {} },
    events: [],
    materials: [],
    citations: [],
    failures: [],
    progress: {},
  });
  await page.route(/\/api\/workflows\/[^/]+\/run$/, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await route.fulfill({ status: 201, json: { run: statusRun() } });
  });
  await page.route(/\/api\/runs\/run_wf0001$/, async (route) => {
    runGets += 1;
    await route.fulfill({ status: 200, json: { run: statusRun() } });
  });
  // 实时流保持挂起：本用例只测编辑器轮询在离开/返回工作台时的停启。
  let releaseStream = () => {};
  await page.route(/\/api\/runs\/run_wf0001\/stream$/, async (route) => {
    await new Promise((resolve) => {
      releaseStream = resolve;
    });
    await route.abort().catch(() => {});
  });
  t.after(() => releaseStream());

  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await pickWorkflowTemplate(page, '并行');
  await page.click('#wf-run');
  await page.waitForFunction(
    () => document.getElementById('wf-run-state')?.textContent.includes('进行中'),
    null,
    {
      timeout: 5_000,
    },
  );
  await page.waitForFunction(() => document.body.dataset.view === 'sessions');

  // 离开工作台到自动化总览：suspend 停掉编辑器轮询（运行本身没停），之后不该再请求这条运行。
  await clickRail(page, '#nav-triggers');
  await page.waitForSelector('#automation-drawer:not([hidden])', { timeout: 5_000 });
  await page.waitForTimeout(180);
  const whileAway = runGets;
  await page.waitForTimeout(1700);
  assert.equal(runGets, whileAway, '离开工作台后不应继续轮询');

  // 回来：恢复轮询，状态不能冻结在离开那一刻。
  await page.click('#nav-sessions');
  await page.waitForFunction(() => document.body.dataset.view === 'sessions');
  await page.waitForFunction(
    () => document.getElementById('wf-run-state')?.textContent.includes('进行中'),
    null,
  );
  await page.waitForTimeout(1600);
  assert.ok(runGets > whileAway, '回到工作台后应恢复轮询');

  runState = 'COMPLETED';
  await page.waitForFunction(
    () => document.getElementById('wf-run-state')?.textContent.includes('已完成'),
    null,
    { timeout: 6_000 },
  );
  const atFinish = runGets;
  await page.waitForTimeout(1700);
  assert.equal(runGets, atFinish, '运行完成后轮询应停止');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——触发器保存遇到在途刷新不被旧列表替换', async (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2t-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const alpha = path.join(base, 'alpha');
  fs.mkdirSync(alpha, { recursive: true });
  const workflows = seedTemplates(alpha);
  const workflow = workflows.list()[0];
  const runs = new Map();
  const triggerStore = new TriggerStore(path.join(base, 'triggers.json'));
  const core = {
    workflows,
    projects: { get: () => null, rootsFor: (_project, roots) => roots, list: () => [] },
    triggers: triggerStore,
    config: {
      settings: { workspaceRoots: [alpha], sandbox: { mode: 'off' }, budget: {} },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () => [],
      findHarness: (id) => ({ id, name: id, detected: true }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
    },
    store: {
      file: path.join(base, 'runs.json'),
      get: (id) => runs.get(id) || null,
      storage: { readRun: (id) => runs.get(id) || null },
      list: () => [],
    },
    orchestrator: {
      started: [],
      start: async () => ({
        id: 'run_e2e0003',
        state: 'RUNNING',
        harnessIds: ['workbuddy'],
        tasks: [],
        steps: [],
      }),
    },
  };
  const manager = new TriggerManager({ core, store: core.triggers });
  core.triggerManager = manager;
  const created = triggerStore.create(
    { name: '旧名字触发器', workflowId: workflow.id, type: 'manual' },
    { workflow, harnessIds: HARNESSES, validate: validateTrigger },
  );
  assert.equal(created.ok, true, created.error);
  const token = 'e2e-r2t-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  let holdNextGet = false;
  let heldSnapshot = false;
  let getCount = 0;
  let releaseHeld = null;
  const gate = new Promise((resolve) => {
    releaseHeld = resolve;
  });
  await page.route('**/api/triggers', async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    getCount += 1;
    if (!holdNextGet) return route.continue();
    holdNextGet = false;
    // 先把「保存之前」的旧列表抓到手，等保存完成后再放回去——模拟在途的 15 秒刷新。
    const response = await route.fetch();
    heldSnapshot = true;
    await gate;
    await route.fulfill({ response });
  });

  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await clickRail(page, '#nav-triggers');
  await page.waitForSelector(`#trg-list .trg-item[data-id="${created.trigger.id}"]`, { timeout: 10_000 });
  await page.click(`#trg-list .trg-item[data-id="${created.trigger.id}"]`);
  await page.waitForFunction(
    (id) => document.querySelector('.trg-item.is-current')?.dataset.id === id,
    created.trigger.id,
  );

  await page.click('#nav-sessions');
  await page.waitForFunction(() => document.body.dataset.view === 'sessions');
  holdNextGet = true;
  await clickRail(page, '#nav-triggers');
  await page.waitForSelector('#automation-drawer:not([hidden])', { timeout: 5_000 });
  const deadline = Date.now() + 5000;
  while (!heldSnapshot && Date.now() < deadline) await page.waitForTimeout(30);
  assert.equal(heldSnapshot, true, '应有一轮刷新被按住在途');
  const getsAtHold = getCount;

  await page.fill('#trg-name', '改名后的触发器');
  await page.click('#trg-save');
  await page.waitForFunction(() => document.getElementById('trg-name')?.value === '改名后的触发器', null, {
    timeout: 5_000,
  });
  assert.equal(triggerStore.get(created.trigger.id).name, '改名后的触发器', '保存应已落盘');

  // 放行旧快照：它属于上一代数据，必须整份丢弃；排队的新刷新随后把列表更新到最新。
  releaseHeld();
  const deadline2 = Date.now() + 6000;
  while (getCount < getsAtHold + 1 && Date.now() < deadline2) await page.waitForTimeout(30);
  await page.waitForTimeout(300);
  assert.equal(
    await page.inputValue('#trg-name'),
    '改名后的触发器',
    '旧刷新晚到不能把表单切回旧名字或其他触发器',
  );
  assert.match(await page.locator('#trg-list .trg-item.is-current').innerText(), /改名后的触发器/);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——Enter 不绕过禁用态，工作目录回车保存且防重入', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2f-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { core } = fakeCore(dir);
  core.config = {
    ...core.config,
    listHarnessesAsync: async () =>
      HARNESSES.map((id) => ({ id, name: id, detected: true, authStatus: 'ready' })),
    findHarness: (id) => ({ id, name: id, detected: true, authStatus: 'ready' }),
  };
  const token = 'e2e-r2f-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  let addPosts = 0;
  let settingPatches = 0;
  await page.route('**/api/harnesses', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    addPosts += 1;
    await new Promise((resolve) => setTimeout(resolve, 250));
    await route.fulfill({
      status: 201,
      json: { harness: { id: 'custom_e2e01', name: '我的自定义', detected: true, custom: true } },
    });
  });
  await page.route('**/api/settings', async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    settingPatches += 1;
    await new Promise((resolve) => setTimeout(resolve, 250));
    await route.fulfill({ status: 200, json: { settings: { workspaceRoots: [dir] } } });
  });

  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await openHarnessPicker(page);
  await page.waitForSelector('#add-harness', { timeout: 10_000 });

  // R2-07a：添加 Harness 的 Enter 处理器绕过按钮禁用 → 现在请求在途时重入直接返回。
  await page.click('#add-harness');
  await page.waitForSelector('#add-dialog[open]', { timeout: 5_000 });
  await page.fill('#add-name', '我的自定义');
  await page.fill('#add-command', 'node');
  await page.locator('#add-name').press('Enter');
  await page.locator('#add-name').press('Enter');
  assert.equal(await page.locator('#add-submit').isDisabled(), true, '添加在途应禁用按钮');
  await page.waitForFunction(() => !document.querySelector('#add-dialog')?.open, null, {
    timeout: 5_000,
  });
  await page.waitForTimeout(150);
  assert.equal(addPosts, 1, '连按 Enter 只应创建一次');

  // R2-07b：工作目录是单行输入，Enter 提交且连按只保存一次。
  await page.click('#cwd-btn');
  await page.waitForSelector('#workspace-pop:not([hidden])', { timeout: 5_000 });
  await page.fill('#ws-cwd', dir);
  await page.locator('#ws-cwd').press('Enter');
  await page.locator('#ws-cwd').press('Enter');
  await page.waitForFunction(() => document.querySelector('#workspace-pop')?.hidden === true, null, {
    timeout: 5_000,
  });
  await page.waitForTimeout(150);
  assert.equal(settingPatches, 1, '工作目录连按 Enter 只应保存一次');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——材料预览与统计筛选用序号丢弃晚到的旧响应', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2o-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = Date.parse('2026-12-10T04:00:00.000Z');
  const run = {
    id: 'run_mat0001',
    prompt: '乱序响应测试',
    mode: 'broadcast',
    cwd: dir,
    harnessIds: ['workbuddy'],
    state: 'COMPLETED',
    outcome: 'ok',
    rounds: 1,
    synthesize: false,
    createdAt: new Date(at).toISOString(),
    endedAt: new Date(at + 20_000).toISOString(),
    steps: [
      {
        id: 's1',
        harnessId: 'workbuddy',
        state: 'COMPLETED',
        label: '输出',
        attempt: 1,
        durationMs: 800,
        output: 'ok',
      },
    ],
    graph: { tasks: [], nodeMap: {}, truncated: 0, ok: true, progress: {} },
    events: [],
    materials: [
      { id: 'm1', name: 'A.txt', path: path.join(dir, 'A.txt'), status: 'text', textChars: 10 },
      { id: 'm2', name: 'B.txt', path: path.join(dir, 'B.txt'), status: 'text', textChars: 10 },
    ],
    citations: [],
    failures: [],
    progress: {},
  };
  const core = {
    workflows: new WorkflowStore(path.join(dir, 'workflows.json')),
    projects: { get: () => null, rootsFor: (_project, roots) => roots, list: () => [] },
    config: {
      settings: { workspaceRoots: [dir], sandbox: { mode: 'off' }, budget: {} },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () => [],
      findHarness: (id) => ({ id, name: id, detected: true }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
    },
    store: {
      file: path.join(dir, 'runs.json'),
      get: (id) => (id === run.id ? run : null),
      storage: { readRun: (id) => (id === run.id ? run : null) },
      list: () => [publicRun(run)],
    },
    orchestrator: { start: async () => run, queueStats: () => ({ global: { active: 0 }, lanes: [] }) },
  };
  const token = 'e2e-r2o-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  await page.route('**/api/runs/run_mat0001/materials/m1/text', async (route) => {
    await wait(300);
    await route.fulfill({ status: 200, json: { text: 'MATERIAL-A' } });
  });
  await page.route('**/api/runs/run_mat0001/materials/m2/text', async (route) => {
    await wait(25);
    await route.fulfill({ status: 200, json: { text: 'MATERIAL-B' } });
  });
  await page.route('**/api/stats?*', async (route) => {
    const days = new URL(route.request().url()).searchParams.get('days');
    const from = days === '7' ? '2026-02-07' : '2026-02-01';
    await wait(days === '7' ? 25 : 300);
    await route.fulfill({
      status: 200,
      json: {
        stats: {
          range: { from: `${from}T00:00:00.000Z`, to: '2026-02-28T00:00:00.000Z' },
          insufficient: true,
        },
      },
    });
  });

  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('#materials-btn:not([hidden])', { timeout: 10_000 });
  await page.click('#materials-btn');
  await page.waitForSelector('#materials-dialog[open]', { timeout: 5_000 });
  const rows = page.locator('#material-list .artifact');
  assert.equal(await rows.count(), 2);

  // R2-08a：先点慢的 A、再点快的 B；A 晚到不许把正文改回去。
  await rows.nth(0).click();
  await rows.nth(1).click();
  await page.waitForFunction(
    () => document.getElementById('material-text')?.textContent === 'MATERIAL-B',
    null,
    { timeout: 5_000 },
  );
  await page.waitForTimeout(400);
  assert.equal(await page.locator('#material-text').innerText(), 'MATERIAL-B', '旧材料的晚到响应应被丢弃');

  // R2-08b：打开慢的 A 后立刻关闭弹窗，响应回来不许再写 DOM。
  await rows.nth(0).click();
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#materials-dialog')?.open);
  await page.waitForTimeout(450);
  assert.equal(await page.locator('#material-text').evaluate((el) => el.textContent), '');
  assert.equal(await page.locator('#material-note').isHidden(), true, '关闭后的旧响应不应显示提示');

  // R2-09a：统计先发默认 30 天（慢），马上切 7 天（快）；旧范围晚到不能覆盖新范围。
  await clickRail(page, '#stats-btn');
  await page.waitForSelector('#stats-dialog[open]', { timeout: 5_000 });
  await page.selectOption('#stats-days', '7');
  await page.waitForFunction(
    () => document.getElementById('stats-sub')?.textContent.includes('2026-02-07'),
    null,
    { timeout: 5_000 },
  );
  await page.waitForTimeout(400);
  assert.match(
    await page.locator('#stats-sub').innerText(),
    /2026-02-07/,
    '30 天的旧响应不应覆盖 7 天的结果',
  );
  await page.click('#stats-done');
  await page.waitForFunction(() => !document.querySelector('#stats-dialog')?.open);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——工作流放弃修改失败时保留草稿并提示', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2u-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { core, store } = fakeCore(dir);
  core.config = {
    ...core.config,
    listHarnessesAsync: async () =>
      HARNESSES.map((id) => ({ id, name: id, detected: true, authStatus: 'ready' })),
    findHarness: (id) => ({ id, name: id, detected: true, authStatus: 'ready' }),
  };
  const fastTpl = store.list().find((item) => item.name.includes('并行'));
  const token = 'e2e-r2u-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await pickWorkflowTemplate(page, '并行');
  await openAdvancedEditor(page);
  // 加一个节点让草稿变脏。
  await page.locator('#wf-add button').first().click();
  await page.waitForFunction(() => (document.getElementById('thread-system')?.innerText || '').length > 0);

  // 放弃修改要重新拉模板；让这次请求失败：必须留在原视图、继续算「有改动」，并给出错误提示。
  await page.route(`**/api/workflows/${fastTpl.id}`, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    await route.fulfill({ status: 500, json: { error: '服务暂时不可用', code: 'busy' } });
  });
  // R5：视图切换只剩会话，离开守卫由会整页重载的语言切换触发。
  await clickRail(page, '#open-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  await page.selectOption('#set-locale', 'en');
  await page.click('#save-settings');
  await page.waitForSelector('#unsaved-dialog[open]', { timeout: 5_000 });
  await page.click('#unsaved-discard');
  await page.waitForFunction(
    () => (document.getElementById('settings-note')?.textContent || '').trim().length > 0,
    null,
    { timeout: 5_000 },
  );
  await page.waitForTimeout(150);
  assert.equal(await page.locator('#view-workflows').isVisible(), true, '放弃失败应留在工作流视图');
  assert.equal(await page.locator('#wf-sub').count(), 0, '头部不再有副标题小字');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#settings-dialog')?.open);

  // 再换模板仍要弹未保存确认（旧实现会因 dirty 被提前清掉而直接离开）。
  await openWorkflowLibrary(page);
  await page.locator('#wf-templates .wf-template').filter({ hasText: '子流程：取数' }).first().click();
  await page.waitForSelector('#unsaved-dialog[open]', { timeout: 5_000 });
  await page.click('#unsaved-cancel');
  assert.equal(await page.locator('#view-workflows').isVisible(), true);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——项目归档保留未保存输入，F1 不叠在弹窗上', async (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2a2-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const alpha = path.join(base, 'alpha');
  fs.mkdirSync(alpha, { recursive: true });
  const projects = new ProjectStore(path.join(base, 'projects.json'), { globalRoots: () => [alpha] });
  const created = projects.create(
    { name: 'A 项目', cwd: alpha, allowedRoots: [alpha] },
    { globalRoots: [alpha] },
  );
  assert.equal(created.ok, true, created.error);
  const projectId = created.project.id;
  const projectShares = new ProjectShareStore(path.join(base, 'shares.json'), {
    projects,
    globalRoots: () => [alpha],
  });
  const core = {
    workflows: seedTemplates(alpha),
    projects,
    projectShares,
    config: {
      settings: { workspaceRoots: [alpha], sandbox: { mode: 'off' }, budget: {} },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () =>
        HARNESSES.map((id) => ({ id, name: id, detected: true, authStatus: 'ready' })),
      findHarness: (id) => ({ id, name: id, detected: true, authStatus: 'ready' }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
    },
    store: {
      file: path.join(base, 'runs.json'),
      get: () => null,
      storage: { readRun: () => null },
      list: () => [],
    },
    orchestrator: { start: async () => ({ id: 'run_x', state: 'COMPLETED' }) },
  };
  const token = 'e2e-r2a2-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  let archivePosts = 0;
  await page.route(/\/api\/projects\/[^/]+\/archive$/, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    archivePosts += 1;
    await new Promise((resolve) => setTimeout(resolve, 250));
    await route.continue();
  });
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await openProjectDialog(page, projectId);
  await page.fill('#project-name', '未保存的新名字');
  await page.fill('#project-note', '未保存的备注');
  await page.click('#project-archive');
  assert.equal(await page.locator('#project-archive').isDisabled(), true, '归档在途应禁用按钮');
  await page.evaluate(() => {
    document.getElementById('project-archive').click();
  });
  await page.waitForFunction(
    () => document.getElementById('project-sub')?.textContent.includes('已归档'),
    null,
    { timeout: 5_000 },
  );
  await page.waitForTimeout(120);
  assert.equal(archivePosts, 1, '归档连点只应发一次请求');
  assert.equal(await page.inputValue('#project-name'), '未保存的新名字', '归档不能重开弹窗冲掉输入');
  assert.equal(await page.inputValue('#project-note'), '未保存的备注');
  assert.equal(await page.locator('#project-archive').innerText(), '取消归档');
  assert.equal(await page.locator('#project-export').isHidden(), true);
  assert.equal(await page.locator('#project-archive').isDisabled(), false);

  await page.click('#project-archive');
  await page.waitForFunction(
    () => document.getElementById('project-archive')?.textContent.trim() === '归档项目',
    null,
    { timeout: 5_000 },
  );
  assert.equal(archivePosts, 2);
  assert.match(await page.locator('#project-sub').innerText(), /项目之间不共享/);
  assert.equal(await page.inputValue('#project-name'), '未保存的新名字', '取消归档同样保留输入');
  await page.click('#project-cancel');
  await page.waitForFunction(() => !document.querySelector('#project-dialog')?.open);

  // R2-19：设置弹窗开着时按 F1 不得再叠一个帮助框；没有弹窗时 F1 仍可开关帮助。
  await clickRail(page, '#open-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  await page.keyboard.press('F1');
  await page.waitForTimeout(150);
  assert.equal(await page.locator('#help-dialog').evaluate((el) => el.open), false);
  assert.equal(await page.locator('#settings-dialog').evaluate((el) => el.open), true);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#settings-dialog')?.open);
  await page.keyboard.press('F1');
  await page.waitForSelector('#help-dialog[open]', { timeout: 5_000 });
  await page.keyboard.press('F1');
  await page.waitForFunction(() => !document.querySelector('#help-dialog')?.open);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——关闭黑板后不再启动轮询', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2b2-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = Date.parse('2026-12-10T05:00:00.000Z');
  const run = {
    id: 'run_board01',
    prompt: '黑板轮询测试',
    mode: 'broadcast',
    cwd: dir,
    harnessIds: ['workbuddy'],
    state: 'RUNNING',
    rounds: 1,
    synthesize: false,
    createdAt: new Date(at).toISOString(),
    steps: [{ id: 's1', harnessId: 'workbuddy', state: 'RUNNING', label: '输出', attempt: 1 }],
    graph: { tasks: [], nodeMap: {}, truncated: 0, ok: true, progress: {} },
    events: [],
    materials: [],
    citations: [],
    failures: [],
    progress: {},
  };
  const core = {
    workflows: new WorkflowStore(path.join(dir, 'workflows.json')),
    projects: { get: () => null, rootsFor: (_project, roots) => roots, list: () => [] },
    config: {
      settings: { workspaceRoots: [dir], sandbox: { mode: 'off' }, budget: {} },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () =>
        HARNESSES.map((id) => ({ id, name: id, detected: true, authStatus: 'ready' })),
      findHarness: (id) => ({ id, name: id, detected: true, authStatus: 'ready' }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
    },
    store: {
      file: path.join(dir, 'runs.json'),
      get: (id) => (id === run.id ? run : null),
      storage: { readRun: (id) => (id === run.id ? run : null) },
      list: () => [publicRun(run)],
      subscribe: () => () => {},
    },
    orchestrator: {
      start: async () => run,
      queueStats: () => ({ global: { active: 1, waiting: 0, limit: 6 }, lanes: [] }),
      knowledgeOf: () => null,
    },
  };
  const token = 'e2e-r2b2-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  let boardGets = 0;
  let boardVersion = 1;
  const boardEntry = (stepId, name, status) => ({
    stepId,
    name,
    status,
    excerpt:
      Array.from({ length: 70 }, (_, index) => `${name} 第 ${index + 1} 行 · 黑板正文`).join('\n') +
      `\n版本 ${boardVersion}`,
  });
  await page.route('**/api/runs/run_board01/board', async (route) => {
    boardGets += 1;
    await new Promise((resolve) => setTimeout(resolve, 300));
    await route.fulfill({
      status: 200,
      json: {
        board: {
          dir: dir,
          entries: [
            boardEntry('s1', 'WorkBuddy', 'running'),
            boardEntry('s2', 'DeepSeek Harness', 'running'),
            boardEntry('s3', '圆桌 A', 'ok'),
            boardEntry('s4', '圆桌 B', 'waiting'),
          ],
        },
      },
    });
  });

  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#board-btn:not([hidden])', { timeout: 10_000 });

  // 打开后立刻关闭（首次读取还没回来）：不应留下每 2 秒的后台请求。
  await page.click('#board-btn');
  await page.waitForSelector('#board-dialog[open]', { timeout: 5_000 });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#board-dialog')?.open);
  await page.waitForTimeout(2600);
  assert.equal(boardGets, 1, '关闭黑板后不应启动轮询');

  // 保持打开时轮询照常工作；关闭后停掉。
  await page.click('#board-btn');
  await page.waitForSelector('#board-dialog[open]', { timeout: 5_000 });
  await page.waitForFunction(() => true);
  const deadline = Date.now() + 4500;
  while (boardGets < 3 && Date.now() < deadline) await page.waitForTimeout(60);
  assert.ok(boardGets >= 3, '打开期间应持续刷新黑板');

  // 黑板轮询不能把用户的滚动位置冲回顶部：内容没变时不重建 DOM，
  // 内容变化需要重建时也要保留整张黑板与各卡片正文的滚动位置。
  await page.waitForFunction(
    () => {
      const sheet = document.querySelector('#board-dialog .sheet-body');
      return Boolean(sheet && sheet.scrollHeight > sheet.clientHeight + 20);
    },
    null,
    { timeout: 5_000 },
  );
  const scrollBoard = async () => {
    const start = boardGets;
    await page.evaluate(() => {
      document.querySelector('#board-dialog .sheet-body').scrollTop = 110;
      document.querySelector('#board-dialog .board-text').scrollTop = 90;
    });
    const waitDeadline = Date.now() + 4_000;
    while (boardGets <= start && Date.now() < waitDeadline) await page.waitForTimeout(50);
    // 路由延迟 300ms 后才返回并渲染：等这一轮轮询确实落地。
    await page.waitForTimeout(460);
    return page.evaluate(() => ({
      sheet: document.querySelector('#board-dialog .sheet-body').scrollTop,
      first: document.querySelector('#board-dialog .board-text').scrollTop,
      text: document.querySelector('#board-dialog .board-text').textContent || '',
    }));
  };
  const unchanged = await scrollBoard();
  assert.equal(unchanged.sheet, 110, '内容没变时黑板整页滚动不应回到顶部');
  assert.equal(unchanged.first, 90, '内容没变时卡片正文滚动不应回到顶部');

  boardVersion = 2;
  let refreshedText = '';
  const waitVersion = Date.now() + 5_000;
  while (!refreshedText.includes('版本 2') && Date.now() < waitVersion) {
    await page.waitForTimeout(80);
    refreshedText = await page.evaluate(
      () => document.querySelector('#board-dialog .board-text')?.textContent || '',
    );
  }
  assert.ok(refreshedText.includes('版本 2'), '黑板内容更新后应刷新正文');
  const changed = await page.evaluate(() => ({
    sheet: document.querySelector('#board-dialog .sheet-body').scrollTop,
    first: document.querySelector('#board-dialog .board-text').scrollTop,
  }));
  assert.equal(changed.sheet, 110, '内容更新重建后黑板整页滚动不应回到顶部');
  assert.equal(changed.first, 90, '内容更新重建后卡片正文滚动不应回到顶部');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#board-dialog')?.open);
  const afterClose = boardGets;
  await page.waitForTimeout(2300);
  assert.equal(boardGets, afterClose, '关闭后轮询应停止');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

/* ── Batch 3（R2-23/24/25/26/27/28/29/31）夹具助手 ─────────────── */

function makeMinimalRun(dir, overrides = {}) {
  const at = Date.parse('2026-12-10T06:00:00.000Z');
  return {
    id: 'run_b3default',
    prompt: 'Batch 3 测试',
    mode: 'broadcast',
    cwd: dir,
    harnessIds: ['workbuddy'],
    state: 'COMPLETED',
    outcome: 'ok',
    rounds: 1,
    synthesize: false,
    createdAt: new Date(at).toISOString(),
    endedAt: new Date(at + 20_000).toISOString(),
    steps: [
      {
        id: 's1',
        taskId: 't1',
        harnessId: 'workbuddy',
        state: 'COMPLETED',
        label: '输出',
        attempt: 1,
        durationMs: 800,
        output: 'ok',
      },
    ],
    graph: {
      tasks: [
        {
          id: 't1',
          title: '输出',
          status: 'COMPLETED',
          assignedHarness: 'workbuddy',
          dependencies: [],
          attempts: 1,
          artifacts: [],
        },
      ],
      nodeMap: {},
      truncated: 0,
      ok: true,
      progress: {},
    },
    events: [],
    materials: [],
    citations: [],
    failures: [],
    progress: {},
    ...overrides,
  };
}

function minimalCore(dir, runs, extras = {}) {
  const list = Array.isArray(runs) ? runs : runs ? [runs] : [];
  const { settings = {}, config = {}, ...rest } = extras;
  return {
    workflows: new WorkflowStore(path.join(dir, 'workflows.json')),
    projects: { get: () => null, rootsFor: (_project, roots) => roots, list: () => [] },
    config: {
      settings: { workspaceRoots: [dir], sandbox: { mode: 'off' }, budget: {}, ...settings },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () =>
        HARNESSES.map((id) => ({ id, name: id, detected: true, authStatus: 'ready' })),
      findHarness: (id) => ({ id, name: id, detected: true, authStatus: 'ready' }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
      ...config,
    },
    store: {
      file: path.join(dir, 'runs.json'),
      get: (id) => list.find((item) => item.id === id) || null,
      storage: { readRun: (id) => list.find((item) => item.id === id) || null },
      list: () => list.map((item) => publicRun(item)),
      historyRuns: () => ({ runs: list, degraded: false, reason: '' }),
      subscribe: () => () => {},
    },
    orchestrator: {
      start: async () => list[0] || { id: 'run_x', state: 'RUNNING' },
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
      knowledgeOf: () => null,
    },
    ...rest,
  };
}

test('UI 冒烟：可靠性——审计导出在途禁用与失败反馈，导出目录清空后不回填', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2e3-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = makeMinimalRun(dir, { id: 'run_audit001' });
  const core = minimalCore(dir, run);
  const token = 'e2e-r2e3-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  let exportCalls = 0;
  await page.route(/\/api\/audit\/export\?/, async (route) => {
    exportCalls += 1;
    if (exportCalls === 1) {
      await wait(300);
      await route.fulfill({
        status: 200,
        headers: {
          'Content-Type': 'application/x-ndjson',
          'Content-Disposition': 'attachment; filename="audit.jsonl"',
          'X-Audit-Lines': '3',
        },
        body: '{"a":1}\n{"a":2}\n{"a":3}\n',
      });
    } else {
      await wait(200);
      await route.fulfill({ status: 500, json: { error: '审计目录不可写', code: 'internal' } });
    }
  });
  await page.route(/\/api\/audit\?/, (route) =>
    route.fulfill({ status: 200, json: { records: [], scanned: 0 } }),
  );
  await page.route(/\/api\/audit\/status$/, (route) =>
    route.fulfill({ status: 200, json: { writable: true } }),
  );
  let exportPosts = 0;
  await page.route(/\/api\/runs\/run_audit001\/export$/, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    exportPosts += 1;
    await route.fulfill({ status: 200, json: { path: path.join(dir, 'out'), bytes: 2048 } });
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('#open-settings', { timeout: 10_000 });

  // R2-23：导出在途禁用 + aria-busy，连点只发一次；完成后恢复。
  await clickRail(page, '#stats-btn');
  await page.waitForSelector('#stats-dialog[open]', { timeout: 5_000 });
  await page.click('#tab-audit');
  await page.waitForFunction(
    () => !(document.getElementById('audit-body')?.textContent || '').includes('正在读取审计'),
    null,
    { timeout: 5_000 },
  );
  const auditExport = page.locator('#audit-export');
  const downloadPromise = page.waitForEvent('download');
  await auditExport.click();
  assert.equal(await auditExport.isDisabled(), true, '导出在途应禁用按钮');
  assert.equal(await auditExport.getAttribute('aria-busy'), 'true');
  await auditExport.evaluate((el) => el.click());
  const download = await downloadPromise;
  assert.equal(download.suggestedFilename(), 'audit.jsonl');
  await page.waitForFunction(
    () => document.querySelector('.toast')?.textContent?.includes('已导出 3 条'),
    null,
    {
      timeout: 5_000,
    },
  );
  assert.equal(exportCalls, 1, '连点不应发第二次导出');
  assert.equal(await auditExport.isDisabled(), false, '导出完成后按钮应恢复');

  // R2-23：失败走错误 toast 且按钮恢复。
  await auditExport.click();
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('.toast.is-error')].some((node) =>
        node.textContent.includes('导出失败：审计目录不可写'),
      ),
    null,
    { timeout: 5_000 },
  );
  assert.equal(exportCalls, 2);
  assert.equal(await auditExport.isDisabled(), false);
  await page.click('#stats-done');
  await page.waitForFunction(() => !document.querySelector('#stats-dialog')?.open);

  // R2-29：导出目录记住非空值；清空后成功导出，再打开不得回填旧目录。
  const openExport = async () => {
    await page.click('#run-more-btn');
    await page.click('#export-btn');
    await page.waitForSelector('#export-dialog[open]', { timeout: 5_000 });
  };
  const doExport = async () => {
    await page.click('#export-go');
    await page.waitForFunction(
      () => (document.getElementById('export-note')?.textContent || '').includes('已导出'),
      null,
      { timeout: 5_000 },
    );
  };
  await openExport();
  await page.fill('#export-dir', 'C:////out////b3');
  await doExport();
  assert.equal(exportPosts, 1);
  await page.click('#export-cancel');
  await page.waitForFunction(() => !document.querySelector('#export-dialog')?.open);

  await openExport();
  assert.equal(await page.inputValue('#export-dir'), 'C:////out////b3', '应记住上次导出目录');
  await page.fill('#export-dir', '');
  await doExport();
  assert.equal(exportPosts, 2);
  await page.click('#export-cancel');
  await page.waitForFunction(() => !document.querySelector('#export-dialog')?.open);

  await openExport();
  assert.equal(await page.inputValue('#export-dir'), '', '清空后不应回填旧目录');
  await page.click('#export-cancel');
  await page.waitForFunction(() => !document.querySelector('#export-dialog')?.open);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——并发上传占位互不清除，异常响应友好，401 回到启动页', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2u-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = ['a.txt', 'b.txt', 'c.txt', 'd.txt'].map((name) => {
    const full = path.join(dir, name);
    fs.writeFileSync(full, name);
    return full;
  });
  const core = minimalCore(dir, null);
  const token = 'e2e-r2u-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  let uploadCalls = 0;
  await page.route(/\/api\/upload$/, async (route) => {
    uploadCalls += 1;
    const current = uploadCalls;
    if (current === 1) {
      await wait(450);
      await route.fulfill({
        status: 200,
        json: { files: [{ name: 'a.txt', path: files[0], textStatus: 'text', mediaType: 'text/plain' }] },
      });
    } else if (current === 2) {
      await wait(120);
      await route.fulfill({
        status: 200,
        json: { files: [{ name: 'b.txt', path: files[1], textStatus: 'text', mediaType: 'text/plain' }] },
      });
    } else if (current === 3) {
      await route.fulfill({ status: 200, json: {} });
    } else {
      await route.fulfill({ status: 401, json: { error: '令牌已失效', code: 'unauthorized' } });
    }
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#prompt', { timeout: 10_000 });

  // R2-27：两批上传并发；先完成的一批不能把另一批的「正在上传…」占位冲掉。
  await page.setInputFiles('#attach-input', files[0]);
  await page.waitForFunction(() => document.querySelectorAll('#attach-list .is-pending').length === 1);
  await page.setInputFiles('#attach-input', files[1]);
  await page.waitForFunction(() => document.querySelectorAll('#attach-list .is-pending').length === 2, null, {
    timeout: 3_000,
  });
  // 第二批（120ms）先回来：b.txt 挂上，同时第一批的占位还在。
  await page.waitForFunction(
    () =>
      document.getElementById('attach-list')?.textContent.includes('b.txt') &&
      document.querySelectorAll('#attach-list .is-pending').length === 1,
    null,
    { timeout: 3_000 },
  );
  // 第一批（450ms）回来：占位全部消失，两个附件都在且不重复。
  await page.waitForFunction(
    () =>
      document.getElementById('attach-list')?.textContent.includes('a.txt') &&
      document.querySelectorAll('#attach-list .is-pending').length === 0,
    null,
    { timeout: 3_000 },
  );
  assert.equal(await page.locator('#attach-list .attach-chip').count(), 2, '两个附件各一个 chip');
  assert.equal(await page.locator('#attach-list .attach-chip.is-pending').count(), 0);

  // R2-26：200 但格式不对 → 给出可读错误，不抛 TypeError，占位清理。
  await page.setInputFiles('#attach-input', files[2]);
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('.toast.is-error')].some((node) =>
        node.textContent.includes('上传失败：服务返回的格式不正确'),
      ),
    null,
    { timeout: 5_000 },
  );
  await page.waitForFunction(() => document.querySelectorAll('#attach-list .is-pending').length === 0);
  assert.equal(await page.locator('#attach-list .attach-chip').count(), 2, '失败的上传不新增附件');

  // R2-26：令牌失效时与其它请求一致，弹出启动页而不是只在输入区弹一条。
  await page.setInputFiles('#attach-input', files[3]);
  await page.waitForSelector('#boot:not([hidden])', { timeout: 5_000 });
  assert.equal(await page.locator('#boot-title').innerText(), '令牌已失效');
  await page.waitForFunction(() => document.querySelectorAll('#attach-list .is-pending').length === 0);
  assert.equal(uploadCalls, 4);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——轮询失败一次不再永久停摆，退避重试并收敛到完成', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2p-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = makeMinimalRun(dir, { id: 'run_poll0001', state: 'RUNNING' });
  delete run.endedAt;
  delete run.outcome;
  run.steps[0].state = 'RUNNING';
  run.graph.tasks[0].status = 'RUNNING';
  const done = makeMinimalRun(dir, { id: 'run_poll0001' });
  const core = minimalCore(dir, run);
  const token = 'e2e-r2p-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  let streamCalls = 0;
  await page.route(/\/api\/runs\/run_poll0001\/stream$/, (route) => {
    streamCalls += 1;
    return route.fulfill({ status: 500, json: { error: '流不可用', code: 'internal' } });
  });
  let gets = 0;
  await page.route(/\/api\/runs\/run_poll0001$/, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    gets += 1;
    if (gets === 1) return route.fulfill({ status: 200, json: { run, outputs: {} } });
    if (gets === 2) {
      await wait(30);
      return route.fulfill({ status: 500, json: { error: '服务暂时不可用', code: 'internal' } });
    }
    return route.fulfill({ status: 200, json: { run: done, outputs: { s1: 'ok' } } });
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('#stop-btn:not([hidden])', { timeout: 10_000 });

  // 实时流 500 → 降级轮询；第 2 次 GET 500：不能就此停表，应显示重试提示并继续。
  await page.waitForFunction(
    () => (document.getElementById('run-progress')?.textContent || '').includes('自动重试'),
    null,
    { timeout: 6_000 },
  );
  assert.equal(streamCalls, 1, '实时流失败后应进入轮询');
  assert.equal(gets, 2, '第一次轮询拿到 500');
  assert.match(await page.locator('#run-progress').innerText(), /服务暂时不可用/);

  // 退避 3.6 秒后再拉一次：这次返回 COMPLETED，界面收敛且停止轮询。
  await page.waitForFunction(() => document.getElementById('stop-btn')?.hidden === true, null, {
    timeout: 10_000,
  });
  assert.equal(gets, 3, '失败后应自动重试并拿到终态');
  assert.equal(
    (await page.locator('#run-progress').evaluate((el) => el.textContent)).includes('自动重试'),
    false,
    '成功后应清掉重试提示',
  );
  await page.waitForTimeout(2400);
  assert.equal(gets, 3, '终态后不应继续轮询');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——英文界面下触发器与工作流错误不混入中文', async (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2en-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const alpha = path.join(base, 'alpha');
  fs.mkdirSync(alpha, { recursive: true });
  const workflows = seedTemplates(alpha);
  const workflow = workflows.list()[0];
  const triggerStore = new TriggerStore(path.join(base, 'triggers.json'));
  const core = {
    workflows,
    projects: { get: () => null, rootsFor: (_project, roots) => roots, list: () => [] },
    triggers: triggerStore,
    config: {
      settings: { locale: 'en', workspaceRoots: [alpha], sandbox: { mode: 'off' }, budget: {} },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () =>
        HARNESSES.map((id) => ({ id, name: id, detected: true, authStatus: 'ready' })),
      findHarness: (id) => ({ id, name: id, detected: true, authStatus: 'ready' }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: '',
    },
    store: {
      file: path.join(base, 'runs.json'),
      get: () => null,
      storage: { readRun: () => null },
      list: () => [],
      subscribe: () => () => {},
    },
    orchestrator: {
      start: async () => ({ id: 'run_x', state: 'RUNNING', harnessIds: ['workbuddy'], tasks: [], steps: [] }),
      knowledgeOf: () => null,
    },
  };
  const manager = new TriggerManager({ core, store: core.triggers });
  core.triggerManager = manager;
  const created = triggerStore.create(
    { name: '旧名字触发器', workflowId: workflow.id, type: 'manual' },
    { workflow, harnessIds: HARNESSES, validate: validateTrigger },
  );
  assert.equal(created.ok, true, created.error);
  const token = 'e2e-r2en-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.addInitScript(() => {
    try {
      window.localStorage.setItem('icolink.locale', 'en');
    } catch {
      /* 隐私模式忽略 */
    }
  });

  await page.route(/\/api\/triggers\/trg_[a-z0-9]+$/, (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    return route.fulfill({ status: 500, json: { error: '磁盘已满，保存失败', code: 'internal' } });
  });
  await page.route(/\/api\/workflows\/wf_[a-z0-9]+$/, (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    return route.fulfill({ status: 500, json: { error: '磁盘已满，保存失败', code: 'internal' } });
  });
  await page.route(/\/api\/workflows$/, (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    return route.fulfill({ status: 500, json: { error: '磁盘已满，保存失败', code: 'internal' } });
  });
  const noCjk = (text) => /[\u4e00-\u9fff]/.test(text) === false;

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#open-settings', { timeout: 10_000 });
  assert.equal(await page.evaluate(() => document.documentElement.lang), 'en');

  // 触发器保存失败：英文界面显示英文错误，而不是服务端中文原文。
  await clickRail(page, '#nav-triggers');
  await page.waitForSelector('#trg-list .trg-item[data-id="' + created.trigger.id + '"]', {
    timeout: 10_000,
  });
  await page.click('#trg-list .trg-item[data-id="' + created.trigger.id + '"]');
  await page.waitForFunction(
    (id) => document.querySelector('.trg-item.is-current')?.dataset.id === id,
    created.trigger.id,
  );
  await page.fill('#trg-name', 'Renamed trigger');
  await page.click('#trg-save');
  await page.waitForSelector('.toast.is-error', { timeout: 5_000 });
  const triggerToast = await page.locator('.toast.is-error').last().innerText();
  assert.equal(noCjk(triggerToast), true, '触发器错误混入中文：' + triggerToast);
  assert.match(triggerToast, /internal error/);
  await page.click('#trg-revert');
  await page.waitForFunction(() => document.getElementById('trg-name')?.value === '旧名字触发器');

  // 工作流保存失败：同样走 errorText。
  await clickRail(page, '#nav-sessions');
  await pickWorkflowTemplate(page, '并行');
  await clickWorkflowMore(page, '#wf-save');
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('.toast.is-error')].some((node) =>
        node.textContent.includes('internal error'),
      ),
    null,
    { timeout: 5_000 },
  );
  const workflowToast = await page.locator('.toast.is-error').last().innerText();
  assert.equal(noCjk(workflowToast), true, '工作流错误混入中文：' + workflowToast);

  // 示例创建失败的 exampleNote 也走 errorText。
  await openWorkflowLibrary(page);
  await page.click('#wf-examples');
  await page.waitForSelector('#wf-example-dialog[open]', { timeout: 5_000 });
  await page.locator('#wf-example-list .wf-example button').first().click();
  await page.waitForSelector('#wf-example-note.is-error', { timeout: 5_000 });
  const noteText = await page.locator('#wf-example-note').innerText();
  assert.equal(noCjk(noteText), true, '示例错误混入中文：' + noteText);
  assert.match(noteText, /internal error/);
  await page.click('#wf-example-close');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——取消触发器最近运行与刷新工作空间都在途禁用', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2c-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workflows = seedTemplates(dir);
  const workflow = workflows.list()[0];
  const triggerStore = new TriggerStore(path.join(dir, 'triggers.json'));
  const run = makeMinimalRun(dir, { id: 'run_ws0001' });
  const core = minimalCore(dir, run, { workflows, triggers: triggerStore });
  const manager = new TriggerManager({ core, store: triggerStore });
  core.triggerManager = manager;
  const created = triggerStore.create(
    { name: '取消测试触发器', workflowId: workflow.id, type: 'manual' },
    { workflow, harnessIds: HARNESSES, validate: validateTrigger },
  );
  assert.equal(created.ok, true, created.error);
  triggerStore.recordRun(created.trigger.id, { runId: 'run_old0001', reason: 'manual' });
  const token = 'e2e-r2c-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  let cancelCalls = 0;
  await page.route(/\/api\/triggers\/trg_[a-z0-9]+\/cancel$/, async (route) => {
    cancelCalls += 1;
    await wait(300);
    await route.fulfill({ status: 200, json: { canceled: true, already: false } });
  });
  let wsGets = 0;
  await page.route(/\/api\/runs\/run_ws0001\/workspace$/, async (route) => {
    wsGets += 1;
    if (wsGets > 1) await wait(300);
    await route.fulfill({
      status: 200,
      json: {
        workspace: {
          live: false,
          frozenAt: new Date().toISOString(),
          stats: { tasks: { completed: 1, total: 1 }, files: { total: 0 }, knowledge: { total: 0 } },
          tasks: [],
          files: [],
          outputs: [],
          knowledge: [],
          board: { entries: [], chars: 0 },
        },
      },
    });
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#open-settings', { timeout: 10_000 });
  await clickRail(page, '#nav-triggers');
  await page.waitForSelector('#trg-list .trg-item[data-id="' + created.trigger.id + '"]', {
    timeout: 10_000,
  });
  await page.click('#trg-list .trg-item[data-id="' + created.trigger.id + '"]');
  await page.waitForSelector('#trg-cancel:not([disabled])', { timeout: 5_000 });

  // R2-31：取消在途禁用 + aria-busy；连点只发一次。
  await page.click('#trg-cancel');
  assert.equal(await page.locator('#trg-cancel').isDisabled(), true, '取消在途应禁用按钮');
  assert.equal(await page.locator('#trg-cancel').getAttribute('aria-busy'), 'true');
  await page.locator('#trg-cancel').evaluate((el) => el.click());
  await page.waitForFunction(
    () => [...document.querySelectorAll('.toast')].some((node) => node.textContent.includes('已请求停止')),
    null,
    { timeout: 5_000 },
  );
  assert.equal(cancelCalls, 1, '连点不应发第二次取消请求');
  await page.waitForFunction(() => document.getElementById('trg-cancel')?.disabled === false, null, {
    timeout: 5_000,
  });

  // R2-31：工作空间「刷新」在途禁用 + aria-busy；连点只发一次。
  await page.click('#nav-sessions');
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('#workspace-btn:not([hidden])', { timeout: 10_000 });
  await page.click('#workspace-btn');
  await page.waitForSelector('#shared-workspace-dialog[open]', { timeout: 5_000 });
  await page.waitForFunction(
    () => (document.getElementById('ws-stats')?.textContent || '').includes('1/1 个任务完成'),
    null,
    { timeout: 5_000 },
  );
  assert.equal(wsGets, 1);
  await page.click('#ws-refresh');
  assert.equal(await page.locator('#ws-refresh').isDisabled(), true, '刷新在途应禁用按钮');
  assert.equal(await page.locator('#ws-refresh').getAttribute('aria-busy'), 'true');
  await page.locator('#ws-refresh').evaluate((el) => el.click());
  await page.waitForTimeout(400);
  assert.equal(wsGets, 2, '连点刷新只应发一次请求');
  await page.waitForFunction(() => document.getElementById('ws-refresh')?.disabled === false, null, {
    timeout: 5_000,
  });
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——删除 MCP 客户端与撤销共享都在途禁用', async (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2m-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const alpha = path.join(base, 'alpha');
  const beta = path.join(base, 'beta');
  fs.mkdirSync(path.join(alpha, 'docs'), { recursive: true });
  fs.mkdirSync(beta, { recursive: true });
  fs.writeFileSync(path.join(alpha, 'docs', 'report.md'), '# ok');
  const globalRoots = [alpha, beta];
  const configFile = path.join(base, 'config.json');
  fs.writeFileSync(configFile, '{}');
  const configStore = new ConfigStore(
    configFile,
    path.join(base, 'capabilities.json'),
    path.join(base, 'mcp-clients.json'),
  );
  configStore.updateSettings({ workspaceRoots: globalRoots, sandbox: { mode: 'off' }, budget: {} });
  configStore.upsertMcpClient({
    id: 'work',
    name: 'Work',
    allow: { harnesses: '*' },
    actions: { read: true },
  });
  const projects = new ProjectStore(path.join(base, 'projects.json'), { globalRoots: () => globalRoots });
  const projectA = projects.create({ name: 'A 项目', cwd: alpha, allowedRoots: [alpha] }, { globalRoots });
  const projectB = projects.create({ name: 'B 项目', cwd: beta, allowedRoots: [beta] }, { globalRoots });
  assert.equal(projectA.ok, true, projectA.error);
  assert.equal(projectB.ok, true, projectB.error);
  const projectShares = new ProjectShareStore(path.join(base, 'shares.json'), {
    projects,
    globalRoots: () => globalRoots,
  });
  projectShares.create({
    fromProjectId: projectA.project.id,
    toProjectId: projectB.project.id,
    paths: ['docs'],
  });
  const core = {
    workflows: seedTemplates(alpha),
    projects,
    projectShares,
    triggers: new TriggerStore(path.join(base, 'triggers.json')),
    config: {
      get settings() {
        return configStore.settings;
      },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () =>
        HARNESSES.map((id) => ({ id, name: id, detected: true, authStatus: 'ready' })),
      findHarness: (id) => ({ id, name: id, detected: true, authStatus: 'ready' }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: '',
      get mcpClients() {
        return configStore.mcpClients;
      },
      upsertMcpClient: (raw) => configStore.upsertMcpClient(raw),
      removeMcpClient: (id) => configStore.removeMcpClient(id),
    },
    store: {
      file: path.join(base, 'runs.json'),
      get: () => null,
      storage: { readRun: () => null },
      list: () => [],
      subscribe: () => () => {},
    },
    orchestrator: {
      start: async () => ({ id: 'run_x', state: 'RUNNING', harnessIds: ['workbuddy'], tasks: [], steps: [] }),
      knowledgeOf: () => null,
    },
  };
  const token = 'e2e-r2m-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  let shareDeletes = 0;
  await page.route(/\/api\/shares\/shr_[a-z0-9]+$/, async (route) => {
    if (route.request().method() !== 'DELETE') return route.continue();
    shareDeletes += 1;
    await wait(300);
    return route.continue();
  });
  let mcpDeletes = 0;
  await page.route(/\/api\/mcp-clients\/work$/, async (route) => {
    if (route.request().method() !== 'DELETE') return route.continue();
    mcpDeletes += 1;
    await wait(300);
    return route.continue();
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await openProjectDialog(page, projectA.project.id);
  await page.waitForSelector('#share-outgoing button', { timeout: 10_000 });
  assert.match(await page.locator('#share-outgoing').innerText(), /共享给 B 项目/);

  // R2-31：撤销共享在途禁用 + aria-busy；连点只发一次 DELETE。
  await page.click('#share-outgoing button');
  await page.waitForSelector('#confirm-dialog[open]', { timeout: 5_000 });
  await page.click('#confirm-ok');
  await page.waitForFunction(
    () => document.querySelector('#share-outgoing button')?.disabled === true,
    null,
    {
      timeout: 5_000,
    },
  );
  assert.equal(await page.locator('#share-outgoing button').getAttribute('aria-busy'), 'true');
  await page.locator('#share-outgoing button').evaluate((el) => el.click());
  await page.waitForFunction(
    () => [...document.querySelectorAll('.toast')].some((node) => node.textContent.includes('已撤销共享')),
    null,
    { timeout: 5_000 },
  );
  assert.equal(shareDeletes, 1, '连点不应发第二次撤销请求');
  await page.waitForFunction(
    () => (document.getElementById('share-outgoing')?.textContent || '').includes('还没有共享'),
    null,
    { timeout: 5_000 },
  );
  await page.click('#project-cancel');
  await page.waitForFunction(() => !document.querySelector('#project-dialog')?.open);

  // R2-31：删除 MCP 客户端在途禁用 + aria-busy；连点只发一次 DELETE。
  await clickRail(page, '#open-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  await page.check('#set-advanced');
  await page.waitForFunction(
    () => (document.getElementById('mcp-client-list')?.innerText || '').includes('Work（work）'),
    null,
    { timeout: 10_000 },
  );
  const row = page.locator('#mcp-client-list li').filter({ hasText: 'Work（work）' });
  await row.getByRole('button', { name: '删除' }).click();
  await page.waitForSelector('#confirm-dialog[open]', { timeout: 5_000 });
  await page.click('#confirm-ok');
  await page.waitForFunction(
    () => {
      const item = [...document.querySelectorAll('#mcp-client-list li')].find((li) =>
        li.textContent.includes('Work（work）'),
      );
      const button = item?.querySelector('button:last-of-type');
      return button?.disabled === true;
    },
    null,
    { timeout: 5_000 },
  );
  assert.equal(await row.getByRole('button', { name: '删除' }).getAttribute('aria-busy'), 'true');
  await row.getByRole('button', { name: '删除' }).evaluate((el) => el.click());
  await page.waitForFunction(
    () => [...document.querySelectorAll('.toast')].some((node) => node.textContent.includes('已删除客户端')),
    null,
    { timeout: 5_000 },
  );
  assert.equal(mcpDeletes, 1, '连点不应发第二次删除请求');
  await page.waitForFunction(
    () => !(document.getElementById('mcp-client-list')?.innerText || '').includes('Work（work）'),
    null,
    { timeout: 5_000 },
  );
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——请求超时会中止并恢复按钮、给出可读错误', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2to-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const core = minimalCore(dir, null);
  const token = 'e2e-r2to-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.clock.install();
  let patchCalls = 0;
  await page.route(/\/api\/settings$/, (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    patchCalls += 1;
    // 本地服务卡住不响应：等前端的超时计时器主动中止这次 fetch。
    return new Promise(() => {});
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#open-settings', { timeout: 10_000 });
  await clickRail(page, '#open-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  await page.click('#save-settings');
  assert.equal(patchCalls, 1);
  assert.equal(await page.locator('#save-settings').isDisabled(), true, '请求在途应禁用保存');

  await page.clock.fastForward(61_000);
  await page.waitForFunction(() => document.getElementById('save-settings')?.disabled === false, null, {
    timeout: 5_000,
  });
  const note = await page.locator('#settings-note').innerText();
  assert.match(note, /请求超时/, '超时应给出可读提示，实际：' + note);
  assert.equal(await page.locator('#settings-dialog').evaluate((el) => el.open), true);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——切换工作目录清空旧附件，传输中切换的上传不挂到新会话', async (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2prj-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const alpha = path.join(base, 'alpha');
  const beta = path.join(base, 'beta');
  fs.mkdirSync(alpha, { recursive: true });
  fs.mkdirSync(beta, { recursive: true });
  const localFile = path.join(alpha, 'note.txt');
  fs.writeFileSync(localFile, 'hello');
  const globalRoots = [alpha, beta];
  const runA = makeMinimalRun(alpha, { id: 'run_prjA0001', prompt: 'A 工作目录的运行' });
  const runB = makeMinimalRun(beta, { id: 'run_prjB0001', prompt: 'B 工作目录的运行' });
  const core = minimalCore(base, [runA, runB], {
    settings: { workspaceRoots: globalRoots },
  });
  // 让工作目录对话框的保存落到内存配置里（服务端 PATCH /api/settings 会调它）。
  core.config.updateSettings = (patch) => {
    core.config.settings = { ...core.config.settings, ...patch };
    return core.config.settings;
  };
  const token = 'e2e-r2prj-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let uploads = 0;
  await page.route(/\/api\/upload$/, async (route) => {
    uploads += 1;
    if (uploads === 1) {
      await route.fulfill({
        status: 200,
        json: { files: [{ name: 'a.txt', path: path.join(alpha, 'a.txt'), textStatus: 'text' }] },
      });
      return;
    }
    await wait(350);
    await route.fulfill({
      status: 200,
      json: { files: [{ name: 'late.txt', path: path.join(alpha, 'late.txt'), textStatus: 'text' }] },
    });
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForFunction(
    () => document.querySelectorAll('#history-list .workspace-group').length === 2,
    null,
    { timeout: 10_000 },
  );
  // 舞台不再有黄字的「舞台归属」提示条（已删除）。
  assert.equal(await page.locator('#run-project-note').count(), 0);
  await page.waitForFunction(
    () => (document.getElementById('history-list')?.textContent || '').includes('A 工作目录的运行'),
    null,
    { timeout: 10_000 },
  );
  await page.click('#history-list .history');
  await page.waitForFunction(
    () => document.getElementById('run-title')?.textContent.includes('A 工作目录的运行'),
    null,
    { timeout: 10_000 },
  );

  // alpha 下上传一个附件。
  await page.setInputFiles('#attach-input', localFile);
  await page.waitForFunction(
    () => (document.getElementById('attach-list')?.textContent || '').includes('a.txt'),
    null,
    { timeout: 5_000 },
  );

  // 切换到 beta 工作目录 → 旧附件清掉并有提示；舞台仍可查看 A 的运行。
  const switchCwd = async (dir) => {
    await page.click('#cwd-btn');
    await page.waitForSelector('#workspace-pop:not([hidden])', { timeout: 5_000 });
    await page.fill('#ws-cwd', dir);
    await page.locator('#ws-cwd').press('Enter');
    await page.waitForFunction(() => document.querySelector('#workspace-pop')?.hidden === true, null, {
      timeout: 5_000,
    });
  };
  await switchCwd(beta);
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('.toast')].some((node) =>
        node.textContent.includes('切换工作目录后已清空旧的附件（1 个）'),
      ),
    null,
    { timeout: 5_000 },
  );
  assert.equal(await page.locator('#attach-list .attach-chip').count(), 0, '旧工作目录的附件应被清空');
  assert.match(
    await page.locator('#run-title').innerText(),
    /A 工作目录的运行/,
    '切目录不销毁正在查看的舞台',
  );

  // 上传在途时切换工作目录：返回结果不挂到新目录的输入区。
  await switchCwd(alpha);
  await page.setInputFiles('#attach-input', localFile);
  await page.waitForFunction(() => document.querySelectorAll('#attach-list .is-pending').length === 1, null, {
    timeout: 3_000,
  });
  await switchCwd(beta);
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('.toast.is-error')].some((node) =>
        node.textContent.includes('传输期间已切换'),
      ),
    null,
    { timeout: 5_000 },
  );
  await page.waitForFunction(() => document.querySelectorAll('#attach-list .is-pending').length === 0);
  assert.equal(await page.locator('#attach-list .attach-chip').count(), 0, '切换后返回的上传结果应被丢弃');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——拖拽上传只在会话视图且没有弹窗时生效', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2dr-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const triggers = new TriggerStore(path.join(dir, 'triggers.json'));
  const core = minimalCore(dir, null, { triggers });
  core.triggerManager = new TriggerManager({ core, store: triggers });
  const token = 'e2e-r2dr-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let uploads = 0;
  await page.route(/\/api\/upload$/, async (route) => {
    uploads += 1;
    await route.fulfill({
      status: 200,
      json: { files: [{ name: 'drop.txt', path: path.join(dir, 'drop.txt'), textStatus: 'text' }] },
    });
  });
  const drag = (type) =>
    page.evaluate((eventType) => {
      const dt = new DataTransfer();
      dt.items.add(new File(['hello'], 'drop.txt', { type: 'text/plain' }));
      const event = new DragEvent(eventType, {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
      });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    }, type);
  const dropping = () =>
    page.evaluate(() => document.getElementById('composer')?.classList.contains('is-dropping'));

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#prompt', { timeout: 10_000 });

  // 非会话视图（自动化总览）忽略拖入，且仍需阻止默认导航/打开文件。
  await clickRail(page, '#nav-triggers');
  await page.waitForSelector('#automation-drawer:not([hidden])', { timeout: 5_000 });
  await drag('dragenter');
  assert.equal(await dropping(), false, '非会话视图不应亮拖拽高亮');
  assert.equal(await drag('drop'), true, '非会话视图的 drop 仍需 preventDefault');
  await wait(250);
  assert.equal(uploads, 0, '自动化总览里拖入文件不应上传');

  // 会话视图但被弹窗挡住：仍然不上传。
  await page.click('#nav-sessions');
  await page.waitForFunction(() => document.body.dataset.view === 'sessions');
  await clickRail(page, '#open-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  await drag('drop');
  await wait(250);
  assert.equal(uploads, 0, '弹窗打开时拖入文件不应上传');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#settings-dialog')?.open);

  // 会话视图且没有弹窗：拖入亮高亮、放下后上传并挂成附件。
  assert.equal(await drag('dragenter'), true);
  assert.equal(await dropping(), true, '会话视图应给出拖拽高亮');
  assert.equal(await drag('drop'), true);
  await page.waitForFunction(
    () => (document.getElementById('attach-list')?.textContent || '').includes('drop.txt'),
    null,
    { timeout: 5_000 },
  );
  assert.equal(uploads, 1);
  assert.equal(await dropping(), false, '放下后高亮应熄灭');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——切换语言触发重载前先走未保存守卫', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2lc-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configFile = path.join(dir, 'config.json');
  fs.writeFileSync(configFile, '{}');
  const configStore = new ConfigStore(
    configFile,
    path.join(dir, 'capabilities.json'),
    path.join(dir, 'mcp-clients.json'),
  );
  configStore.updateSettings({ locale: 'zh', workspaceRoots: [dir], sandbox: { mode: 'off' }, budget: {} });
  const workflows = seedTemplates(dir);
  const template = workflows.list().find((item) => item.name.includes('并行'));
  const core = {
    workflows,
    projects: { get: () => null, rootsFor: (_project, roots) => roots, list: () => [] },
    config: {
      get settings() {
        return configStore.settings;
      },
      updateSettings: (patch) => configStore.updateSettings(patch),
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () =>
        HARNESSES.map((id) => ({ id, name: id, detected: true, authStatus: 'ready' })),
      findHarness: (id) => ({ id, name: id, detected: true, authStatus: 'ready' }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: '',
    },
    store: {
      file: path.join(dir, 'runs.json'),
      get: () => null,
      storage: { readRun: () => null },
      list: () => [],
      subscribe: () => () => {},
      setRetention: () => null,
    },
    orchestrator: {
      start: async () => ({ id: 'run_x', state: 'RUNNING', harnessIds: ['workbuddy'], tasks: [], steps: [] }),
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
      knowledgeOf: () => null,
    },
  };
  const token = 'e2e-r2lc-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await pickWorkflowTemplate(page, '并行');
  await openAdvancedEditor(page);
  // 等模板真正加载并重绘完检查器，避免点击与编辑赛跑（慢请求会把刚改的名字覆盖回去）。
  await page.waitForFunction(
    () => (document.querySelector('#wf-inspector input')?.value || '').includes('并行'),
    null,
    { timeout: 5_000 },
  );
  // 在模板设置里改名（合法且会被保存的改动），让画布进入「未保存」。
  await page.locator('#wf-inspector input').first().fill('并行 + 改名');
  await page.waitForFunction(
    () => (document.querySelector('#wf-inspector input')?.value || '') === '并行 + 改名',
  );

  // R2-15：有未保存工作流改动时改语言保存 → 先弹三选一，而不是直接整页刷新。
  await clickRail(page, '#open-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  await page.selectOption('#set-locale', 'en');
  await page.click('#save-settings');
  await page.waitForSelector('#unsaved-dialog[open]', { timeout: 5_000 });
  assert.equal(configStore.settings.locale, 'zh', '未确认前不应提交设置');

  // 选「取消」：不提交、不重载，设置框与草稿都还在。
  await page.click('#unsaved-cancel');
  await page.waitForFunction(() => !document.querySelector('#unsaved-dialog')?.open);
  await wait(200);
  assert.equal(configStore.settings.locale, 'zh');
  assert.equal(await page.locator('#settings-dialog').evaluate((el) => el.open), true);
  assert.equal(await page.locator('#save-settings').isDisabled(), false, '取消后保存按钮应恢复');
  assert.equal(
    await page.locator('#wf-inspector input').first().inputValue(),
    '并行 + 改名',
    '取消后工作流草稿应保留',
  );

  // 选「保存并继续」：先保存工作流，再保存设置，最后按新语言整页重载。
  await page.click('#save-settings');
  await page.waitForSelector('#unsaved-dialog[open]', { timeout: 5_000 });
  const reloaded = page.waitForEvent('load');
  await page.click('#unsaved-save');
  await reloaded;
  await page.waitForSelector('#nav-sessions', { timeout: 10_000 });
  assert.equal(await page.evaluate(() => document.documentElement.lang), 'en');
  assert.equal(configStore.settings.locale, 'en');
  assert.equal(
    workflows.list().find((item) => item.id === template.id).name,
    '并行 + 改名',
    '选择保存并继续时，工作流改动应已落盘',
  );
  // 重载后回到会话：模板改动已落盘；重新打开模板头部只有流程名、没有副标题小字。
  await pickWorkflowTemplate(page, '并行 + 改名');
  assert.equal(await page.locator('#wf-title').innerText(), '并行 + 改名');
  assert.equal(await page.locator('#wf-sub').count(), 0, '头部没有副标题小字');
  const headTextEn = await page.locator('.graph-pane-head').innerText();
  assert.equal(/未保存|Unsaved/.test(headTextEn), false, '保存后头部不显示未保存标记');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——停在会话视图时后台新运行会出现在最近记录', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2bg-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runs = [];
  const core = minimalCore(dir, runs);
  const token = 'e2e-r2bg-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.clock.install();

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#prompt', { timeout: 10_000 });
  await page.waitForFunction(() =>
    (document.getElementById('history-list')?.textContent || '').includes('还没有会话'),
  );

  // 后台（触发器 / 另一个窗口）新建运行：用户一直停在会话视图，没发指令也没切视图。
  runs.push(
    makeMinimalRun(dir, {
      id: 'run_bg0001',
      prompt: '后台触发的运行',
      title: '后台触发的运行',
    }),
  );
  await page.clock.fastForward(16000);
  await page.waitForFunction(
    () => (document.getElementById('history-list')?.textContent || '').includes('后台触发的运行'),
    null,
    { timeout: 5_000 },
  );
  assert.equal(await page.locator('#history-list .history').count(), 1);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——工作目录提示按规范化路径判断，保存时自动并入范围', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2pp-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nextDir = `${dir}-next`;
  fs.mkdirSync(nextDir, { recursive: true });
  t.after(() => fs.rmSync(nextDir, { recursive: true, force: true }));
  const core = minimalCore(dir, null);
  const token = 'e2e-r2pp-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  let patched = [];
  let serverRoots = [dir];
  await page.route('**/api/settings', async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    const body = route.request().postDataJSON();
    patched.push(body);
    serverRoots = Array.isArray(body.workspaceRoots) ? body.workspaceRoots : serverRoots;
    await route.fulfill({ status: 200, json: { settings: { workspaceRoots: serverRoots } } });
  });
  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#cwd-btn', { timeout: 10_000 });
  await page.click('#cwd-btn');
  await page.waitForSelector('#workspace-pop:not([hidden])', { timeout: 5_000 });
  assert.equal(await page.locator('#ws-saved-list .ws-saved-item').count(), 1);
  assert.equal(
    await page.locator('#ws-saved-list .ws-saved-remove').isDisabled(),
    true,
    '只剩一个工作目录时不应允许移除',
  );
  const base = dir.replace(/\\/g, '/');
  const other = path.join(dir, '..', 'Other').replace(/\\/g, '/');

  // R5：不再显示「保存后切换/设为工作目录」这类说明小字。
  await page.fill('#ws-cwd', `${base}/Sub/..`);
  assert.equal((await page.locator('#ws-cwd-note').innerText()).trim(), '');
  await page.fill('#ws-cwd', other);
  assert.equal((await page.locator('#ws-cwd-note').innerText()).trim(), '');
  await page.fill('#ws-cwd', `${base}2`);
  assert.equal((await page.locator('#ws-cwd-note').innerText()).trim(), '');
  await page.fill('#ws-cwd', `${base}/Sub/../../Other`);
  assert.equal((await page.locator('#ws-cwd-note').innerText()).trim(), '');
  await page.fill('#ws-cwd', `${base}/../${path.basename(dir)}/Sub`);
  assert.equal((await page.locator('#ws-cwd-note').innerText()).trim(), '');

  // 选一个新目录保存：自动并入工作区范围，并立即同步 composer / Workbench / 侧栏状态。
  await page.fill('#ws-cwd', nextDir);
  await page.click('#ws-save');
  await page.waitForFunction(() => document.querySelector('#workspace-pop')?.hidden === true, null, {
    timeout: 5_000,
  });
  assert.deepEqual(patched[0]?.workspaceRoots, [dir, nextDir], '新工作目录应自动并入范围');
  assert.equal(
    await page.evaluate(() => window.localStorage.getItem('icolink.cwd')),
    nextDir,
    '保存后输入区应切换到新工作目录',
  );
  const nextName = path.basename(nextDir);
  assert.equal(await page.locator('#cwd-label').innerText(), nextName, 'composer cwd 标签立即更新');
  assert.equal(await page.locator('#wb-cwd-label').innerText(), nextName, 'Workbench cwd 立即更新');
  assert.equal(await page.locator('#wb-cwd').getAttribute('title'), nextDir);
  assert.match(
    await page.locator('#sidebar-status').innerText(),
    new RegExp(nextName),
    '侧栏状态行含当前目录',
  );

  // 已保存目录可在同一 popover 里点选切换，再保存立即同步；移除当前目录回退到剩下的目录。
  await page.click('#cwd-btn');
  await page.waitForSelector('#workspace-pop:not([hidden])', { timeout: 5_000 });
  assert.equal(await page.locator('#ws-saved-list .ws-saved-item').count(), 2);
  await page
    .locator('#ws-saved-list .ws-saved-item')
    .filter({ hasText: nextDir })
    .locator('.ws-saved-pick')
    .click();
  assert.equal(await page.inputValue('#ws-cwd'), nextDir, '点选已保存目录应回填输入框');
  await page.evaluate((root) => {
    const btn = [...document.querySelectorAll('#ws-saved-list .ws-saved-pick')].find(
      (item) => item.querySelector('.ws-saved-path')?.textContent === root,
    );
    btn?.click();
  }, dir);
  assert.equal(await page.inputValue('#ws-cwd'), dir, '可切换到另一个已保存目录');
  await page.click('#ws-save');
  await page.waitForFunction(() => document.querySelector('#workspace-pop')?.hidden === true, null, {
    timeout: 5_000,
  });
  assert.equal(
    await page.evaluate(() => window.localStorage.getItem('icolink.cwd')),
    dir,
    '从已保存目录切换并保存后持久化新 cwd',
  );
  assert.equal(await page.locator('#cwd-label').innerText(), path.basename(dir));
  assert.equal(await page.locator('#wb-cwd-label').innerText(), path.basename(dir));
  assert.equal(
    await page.evaluate(() =>
      fetch('/api/state', { headers: { Authorization: 'Bearer ' + 'e2e-r2pp-0123456789abcdef' } }).then(
        (r) => r.ok,
      ),
    ),
    true,
  );
  // 保存后刷新页面仍保持当前 cwd。
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#cwd-btn', { timeout: 10_000 });
  assert.equal(await page.locator('#cwd-label').innerText(), path.basename(dir), '刷新后保持 cwd');
  assert.equal(
    await page.evaluate(() => window.localStorage.getItem('icolink.cwd')),
    dir,
    '刷新后持久化 cwd 不丢',
  );

  await page.click('#cwd-btn');
  await page.waitForSelector('#workspace-pop:not([hidden])', { timeout: 5_000 });
  await page.fill('#ws-cwd', nextDir);
  await page.click('#ws-save');
  await page.waitForFunction(() => document.querySelector('#workspace-pop')?.hidden === true, null, {
    timeout: 5_000,
  });
  await page.click('#cwd-btn');
  await page.waitForSelector('#workspace-pop:not([hidden])', { timeout: 5_000 });
  await page
    .locator('#ws-saved-list .ws-saved-item')
    .filter({ hasText: nextDir })
    .locator('.ws-saved-remove')
    .click();
  await page.waitForFunction(
    () => document.querySelectorAll('#ws-saved-list .ws-saved-item').length === 1,
    null,
    { timeout: 5_000 },
  );
  assert.deepEqual(patched.at(-1)?.workspaceRoots, [dir], '移除后只剩原有工作目录');
  assert.equal(
    await page.evaluate(() => window.localStorage.getItem('icolink.cwd')),
    dir,
    '移除当前工作目录后应回退到剩下的目录',
  );
  assert.equal(await page.locator('#ws-cwd').inputValue(), dir, '表单输入也应同步回退后的工作目录');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#workspace-pop')?.hidden === true);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：工作目录达到上限时先移除已保存目录再添加', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-wdcap-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const saved = Array.from({ length: 8 }, (_, index) => {
    const one = path.join(dir, `work-${index + 1}`);
    fs.mkdirSync(one, { recursive: true });
    return one;
  });
  const extra = path.join(dir, 'work-extra');
  fs.mkdirSync(extra, { recursive: true });
  const core = minimalCore(dir, null, { settings: { workspaceRoots: saved } });
  const token = 'e2e-wdcap-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  let serverRoots = [...saved];
  const patches = [];
  await page.route('**/api/settings', async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    const body = route.request().postDataJSON();
    patches.push(body.workspaceRoots);
    serverRoots = Array.isArray(body.workspaceRoots) ? body.workspaceRoots : serverRoots;
    await route.fulfill({ status: 200, json: { settings: { workspaceRoots: serverRoots } } });
  });
  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#cwd-btn', { timeout: 10_000 });
  await page.click('#cwd-btn');
  await page.waitForSelector('#workspace-pop:not([hidden])', { timeout: 5_000 });
  assert.equal(await page.locator('#ws-saved-list .ws-saved-item').count(), 8);

  await page.fill('#ws-cwd', extra);
  await page.click('#ws-save');
  await page.waitForFunction(
    () => (document.getElementById('ws-cwd-note')?.textContent || '').includes('最多保存 8 个工作目录'),
    null,
    { timeout: 5_000 },
  );
  assert.equal(
    await page.locator('#workspace-pop').evaluate((el) => !el.hidden),
    true,
    '达到上限时应留在弹窗里',
  );
  assert.equal(patches.length, 0, '达到上限时不应发出保存请求');

  // 移除第一个已保存目录后即可加入新目录。
  await page.locator('#ws-saved-list .ws-saved-remove').first().click();
  await page.waitForFunction(
    () => document.querySelectorAll('#ws-saved-list .ws-saved-item').length === 7,
    null,
    { timeout: 5_000 },
  );
  await page.fill('#ws-cwd', extra);
  await page.click('#ws-save');
  await page.waitForFunction(() => document.querySelector('#workspace-pop')?.hidden === true, null, {
    timeout: 5_000,
  });
  assert.equal(patches.length, 2, '移除与保存各提交一次');
  assert.equal(patches[1].length, 8);
  assert.equal(patches[1].includes(saved[0]), false, '被移除的目录不应还在范围里');
  assert.equal(patches[1].includes(extra), true, '新工作目录应加入范围');
  assert.equal(
    await page.evaluate(() => window.localStorage.getItem('icolink.cwd')),
    extra,
    '保存后应切换到新工作目录',
  );
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——原生目录选择在途只开一个对话框，项目与工作区共用', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2pk-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const core = minimalCore(dir, null);
  const token = 'e2e-r2pk-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.addInitScript(() => {
    window.__pickCalls = 0;
    window.__resolvePick = null;
    window.icolinkDesktop = {
      minimize: () => {},
      toggleMaximize: () => {},
      close: () => {},
      ready: () => {},
      onMaximizedChange: () => () => {},
      pickDirectory: () => {
        window.__pickCalls += 1;
        return new Promise((resolve) => {
          window.__resolvePick = resolve;
        });
      },
    };
  });
  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#cwd-btn', { timeout: 10_000 });
  await page.click('#cwd-btn');
  await page.waitForSelector('#workspace-pop:not([hidden])', { timeout: 5_000 });
  assert.equal(await page.locator('#ws-cwd-pick').isVisible(), true);

  // 连点两次选择按钮：底层只调用一次 pickDirectory，复用在途选择。
  await page.click('#ws-cwd-pick');
  await page.waitForFunction(() => window.__pickCalls === 1);
  await page.evaluate(() => document.getElementById('ws-cwd-pick').click());
  await page.waitForTimeout(120);
  assert.equal(await page.evaluate(() => window.__pickCalls), 1, '在途时第二次选择应复用在途请求');
  await page.evaluate(() => window.__resolvePick('C:/Shared/Dir'));
  await page.waitForFunction(() => document.getElementById('ws-cwd')?.value === 'C:/Shared/Dir');

  // 结束后锁释放：下一次点击会发起新的选择；取消不改输入框。
  await page.click('#ws-cwd-pick');
  await page.waitForFunction(() => window.__pickCalls === 2);
  await page.evaluate(() => window.__resolvePick(null));
  await page.waitForTimeout(120);
  assert.equal(await page.inputValue('#ws-cwd'), 'C:/Shared/Dir', '取消选择不应改动表单');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#workspace-pop')?.hidden === true);

  // 项目弹窗的原生选择也走同一个在途锁入口（入口在设置 → 项目与共享）。
  await openProjectDialog(page, '', { create: true });
  assert.equal(await page.locator('#project-cwd-pick').isVisible(), true);
  await page.click('#project-cwd-pick');
  await page.waitForFunction(() => window.__pickCalls === 3);
  await page.evaluate(() => window.__resolvePick('C:/Shared/Proj'));
  await page.waitForFunction(() => document.getElementById('project-cwd')?.value === 'C:/Shared/Proj');
  await page.click('#project-cancel');
  await page.waitForFunction(() => !document.querySelector('#project-dialog')?.open);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：产品体验——默认全选在发送按钮旁标明范围，空状态文案与默认行为一致', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2sc-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const core = minimalCore(dir, null);
  const token = 'e2e-r2sc-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });
  await page.waitForFunction(
    () => document.getElementById('harness-picker-label')?.textContent === '模型 · 自动',
    null,
    { timeout: 10_000 },
  );

  // R3：保留默认全选快速路径，但不再出现「将并行发送给 N 个 Harness」与旧选项入口。
  assert.equal(
    await page.locator('#harness-list .harness input[type="checkbox"]:checked').count(),
    2,
    '首次仍默认勾选全部可用 Harness（保留快速路径）',
  );
  assert.equal(await page.locator('#send-scope').count(), 0, '并行发送提示句已删除');
  assert.equal(await page.getAttribute('#send-btn', 'aria-describedby'), null);
  assert.equal(await page.locator('#options-btn').count(), 0, '选项按钮已删除');
  assert.equal(await page.locator('#cost-btn').count(), 0, '成本按钮已删除');
  assert.equal(
    await page.locator('#empty-state .empty-steps li').count(),
    0,
    '空状态不再堆放引导长文，说明统一收进使用指南',
  );
  // 迁移后的说明仍可在指南第 3 步（会话）里读到。
  await clickRail(page, '#open-help');
  await page.waitForSelector('#help-dialog[open]', { timeout: 5_000 });
  await page.click('#tour-next');
  await page.click('#tour-next');
  assert.match(
    await page.locator('#help-dialog').innerText(),
    /可用项已默认勾选/,
    '使用指南应整合原来的默认全选说明',
  );
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#help-dialog')?.open);

  // 只选一个时 Harness 触发器直接显示名称。
  await openHarnessPicker(page);
  await page.locator('#harness-list .harness input[type="checkbox"]').nth(1).uncheck();
  await page.waitForFunction(
    () => document.getElementById('harness-picker-label')?.textContent === '模型 · workbuddy',
    null,
    { timeout: 5_000 },
  );
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：产品体验——工作流发起的运行在会话侧同样遵守单活跃约束并可停止', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2sa-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workflows = seedTemplates(dir);
  const runs = [];
  const core = minimalCore(dir, runs, { workflows });
  const token = 'e2e-r2sa-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const run = makeMinimalRun(dir, {
    id: 'run_wf0002',
    prompt: '工作流运行',
    mode: 'lead',
    harnessIds: ['workbuddy'],
    state: 'RUNNING',
    steps: [],
    graph: { tasks: [], nodeMap: {}, truncated: 0, ok: true, progress: {} },
  });
  delete run.endedAt;
  delete run.outcome;
  let workflowPosts = 0;
  let cancelPosts = 0;
  await page.route(/\/api\/workflows\/[^/]+\/run$/, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    workflowPosts += 1;
    if (!runs.length) runs.push(run);
    return route.fulfill({ status: 201, json: { run } });
  });
  await page.route(/\/api\/runs\/run_wf0002\/cancel$/, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    cancelPosts += 1;
    run.state = 'CANCELLED';
    run.endedAt = new Date().toISOString();
    return route.fulfill({ status: 200, json: { run } });
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#prompt', { timeout: 10_000 });
  await page.fill('#prompt', '等这条结束再发');
  await pickWorkflowTemplate(page, '并行');
  await page.click('#wf-run');
  await page.waitForFunction(
    () => (document.getElementById('wf-run-state')?.textContent || '').includes('进行中'),
    null,
    { timeout: 5_000 },
  );
  assert.equal(workflowPosts, 1);

  // R5：输入框上方不再有运行中胶囊；后台运行在侧栏标出，切到该会话后仍是唯一主按钮「停止」。
  await startNewSession(page);
  await page.waitForFunction(() => document.body.dataset.view === 'sessions');
  await page.waitForFunction(
    () => (document.getElementById('history-list')?.textContent || '').includes('工作流运行'),
    null,
    { timeout: 5_000 },
  );
  assert.equal(await page.locator('#active-runs').count(), 0, '旧运行中胶囊已移除');
  assert.equal(await page.locator('#send-btn').isVisible(), true, '新会话空闲时显示发送');
  assert.equal(await page.locator('#send-label').innerText(), '发送');
  assert.match(await page.locator('#mode-hint').innerText(), /另有 1 个会话正在运行/);
  await page.locator('#history-list .history').filter({ hasText: '工作流运行' }).first().click();
  await page.waitForSelector('#stop-btn:not([hidden])', { timeout: 5_000 });
  assert.equal(await page.locator('#send-btn').isHidden(), true, '切到运行中会话后发送被停止替换');
  await page.click('#stop-btn');
  await page.waitForFunction(() => document.getElementById('stop-btn')?.hidden === true, null, {
    timeout: 8_000,
  });
  assert.equal(cancelPosts, 1, '必须只向正确的运行发一次取消请求');
  assert.equal(await page.locator('#stop-btn').isHidden(), true);
  assert.equal(await page.locator('#send-btn').isVisible(), true);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：无障碍——历史列表刷新不重建未变化的节点，变化后恢复焦点', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2hf-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const liveRun = makeMinimalRun(dir, {
    id: 'run_focus01',
    prompt: '正在跑的会话',
    title: '正在跑的会话',
    state: 'RUNNING',
  });
  delete liveRun.endedAt;
  delete liveRun.outcome;
  liveRun.steps[0].state = 'RUNNING';
  liveRun.graph.tasks[0].status = 'RUNNING';
  const runs = [liveRun];
  const core = minimalCore(dir, runs);
  const token = 'e2e-r2hf-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.route(new RegExp('/api/runs/run_focus01/stream$'), (route) =>
    route.fulfill({ status: 500, json: { error: '流不可用', code: 'internal' } }),
  );
  await page.route(new RegExp('/api/runs/run_focus01$'), (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({ status: 200, json: { run: liveRun, outputs: {} } });
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('#stop-btn:not([hidden])', { timeout: 10_000 });
  await page.locator('#history-list .history').first().focus();
  await page.evaluate(() => {
    window.__histNode = document.querySelector('#history-list .history');
  });
  await page.waitForTimeout(3600);
  assert.equal(
    await page.evaluate(() => document.activeElement?.dataset?.runId || ''),
    'run_focus01',
    '内容未变的轮询不应让焦点丢失',
  );
  assert.equal(
    await page.evaluate(() => document.querySelector('#history-list .history') === window.__histNode),
    true,
    '内容未变的轮询不应重建历史列表',
  );

  runs.push(makeMinimalRun(dir, { id: 'run_bg002', prompt: '后台新增的会话', title: '后台新增的会话' }));
  await page.waitForFunction(
    () => (document.getElementById('history-list')?.textContent || '').includes('后台新增的会话'),
    null,
    { timeout: 8_000 },
  );
  assert.equal(
    await page.evaluate(() => document.querySelector('#history-list .history') === window.__histNode),
    false,
    '内容变化后应重建列表',
  );
  assert.equal(
    await page.evaluate(() => document.activeElement?.dataset?.runId || ''),
    'run_focus01',
    '重建后焦点应回到原来那条',
  );
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：无障碍——任务行刷新保留焦点，运行更多与附件菜单支持方向键', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2tk-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const currentRun = makeMinimalRun(dir, {
    id: 'run_focus02',
    prompt: '两步骤任务',
    title: '两步骤任务',
    mode: 'lead',
    state: 'RUNNING',
  });
  delete currentRun.endedAt;
  delete currentRun.outcome;
  currentRun.steps = [
    {
      id: 's1',
      taskId: 't1',
      harnessId: 'workbuddy',
      state: 'RUNNING',
      label: '第一步',
      attempt: 1,
      durationMs: 0,
      output: '',
    },
    {
      id: 's2',
      taskId: 't2',
      harnessId: 'workbuddy',
      state: 'PENDING',
      label: '第二步',
      attempt: 1,
      durationMs: 0,
      output: '',
    },
  ];
  currentRun.graph.tasks = [
    {
      id: 't1',
      title: '第一步',
      status: 'RUNNING',
      assignedHarness: 'workbuddy',
      dependencies: [],
      attempts: 1,
      artifacts: [],
    },
    {
      id: 't2',
      title: '第二步',
      status: 'PENDING',
      assignedHarness: 'workbuddy',
      dependencies: ['t1'],
      attempts: 1,
      artifacts: [],
    },
  ];
  const runs = [currentRun];
  const core = minimalCore(dir, runs);
  const token = 'e2e-r2tk-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.route(new RegExp('/api/runs/run_focus02/stream$'), (route) =>
    route.fulfill({ status: 500, json: { error: '流不可用', code: 'internal' } }),
  );
  await page.route(new RegExp('/api/runs/run_focus02$'), (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    return route.fulfill({ status: 200, json: { run: currentRun, outputs: {} } });
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('#stop-btn:not([hidden])', { timeout: 10_000 });
  await openRunTasks(page);
  await page.waitForSelector('.run-task[data-step-id="s1"]', { timeout: 10_000 });
  await page.locator('.run-task[data-step-id="s1"]').focus();
  await page.evaluate(() => {
    window.__taskNode = document.querySelector('.run-task[data-step-id="s1"]');
  });
  await page.waitForTimeout(2200);
  assert.equal(
    await page.evaluate(() => document.activeElement?.dataset?.stepId || ''),
    's1',
    '内容未变的任务刷新不应让焦点丢失',
  );
  assert.equal(
    await page.evaluate(() => document.querySelector('.run-task[data-step-id="s1"]') === window.__taskNode),
    true,
    '内容未变的轮询不应重建任务行',
  );

  currentRun.graph.tasks[1].title = '第二步（已更新）';
  currentRun.graph.tasks[1].status = 'COMPLETED';
  currentRun.steps[1].label = '第二步（已更新）';
  currentRun.steps[1].state = 'COMPLETED';
  await page.waitForFunction(
    () => (document.getElementById('run-tasks')?.textContent || '').includes('第二步（已更新）'),
    null,
    { timeout: 8_000 },
  );
  assert.equal(
    await page.evaluate(() => document.activeElement?.dataset?.stepId || ''),
    's1',
    '任务重建后焦点应回到原来那一行',
  );
  assert.equal(
    await page.evaluate(() => document.querySelector('.run-task[data-step-id="s1"]') === window.__taskNode),
    false,
    '任务内容变化后应重建',
  );

  currentRun.state = 'COMPLETED';
  currentRun.outcome = 'ok';
  currentRun.endedAt = new Date().toISOString();
  await page.waitForFunction(() => document.getElementById('stop-btn')?.hidden === true, null, {
    timeout: 8_000,
  });
  // 运行结束后重新点开这条存档：完成态的「更多」里才会出现「存为模板」等多项。
  await startNewSession(page);
  await page.click('#history-list .history');
  await page.waitForSelector('#run-more-btn', { state: 'visible', timeout: 5_000 });
  // 重开同一条运行必须重新画出任务行（指纹缓存不能跨 resetStage 残留）。
  await openRunTasks(page);
  await page.waitForSelector('.run-task[data-step-id="s1"]', { timeout: 5_000 });

  await page.locator('#run-more-btn').focus();

  await page.locator('#run-more-btn').focus();
  await page.keyboard.press('ArrowDown');
  await page.waitForFunction(() => document.getElementById('run-more-menu')?.hidden === false);
  const menuIds = await page
    .locator('#run-more-menu button:visible')
    .evaluateAll((els) => els.map((el) => el.id));
  assert.ok(menuIds.length >= 2, '更多菜单应至少有 2 个可见项，实际：' + menuIds.join(','));
  assert.equal(await page.evaluate(() => document.activeElement?.id), menuIds[0]);
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.evaluate(() => document.activeElement?.id), menuIds[1]);
  await page.keyboard.press('End');
  assert.equal(await page.evaluate(() => document.activeElement?.id), menuIds[menuIds.length - 1]);
  await page.keyboard.press('Home');
  assert.equal(await page.evaluate(() => document.activeElement?.id), menuIds[0]);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.getElementById('run-more-menu')?.hidden === true);
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'run-more-btn');
  await page.keyboard.press('ArrowDown');
  await page.waitForFunction(() => document.getElementById('run-more-menu')?.hidden === false);
  await page.keyboard.press('End');
  await page.keyboard.press('Tab');
  await page.waitForFunction(() => document.getElementById('run-more-menu')?.hidden === true);

  await startNewSession(page);
  await page.waitForSelector('#attach-btn', { state: 'visible', timeout: 5_000 });
  await page.locator('#attach-btn').focus();
  await page.keyboard.press('ArrowDown');
  await page.waitForFunction(() => document.getElementById('attach-menu')?.hidden === false);
  const acts = await page
    .locator('#attach-menu button:visible')
    .evaluateAll((els) => els.map((el) => el.dataset.act));
  assert.deepEqual(acts, ['files', 'dir']);
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.act || ''), 'files');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.act || ''), 'dir');
  await page.keyboard.press('Home');
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.act || ''), 'files');
  await page.keyboard.press('End');
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.act || ''), 'dir');
  await page.keyboard.press('Home');
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.act || ''), 'files');
  await page.keyboard.press('Tab');
  assert.equal(
    await page.evaluate(() => document.getElementById('attach-menu')?.hidden),
    false,
    'Tab 还在菜单内不应收起',
  );
  await page.keyboard.press('Tab');
  await page.waitForFunction(() => document.getElementById('attach-menu')?.hidden === true);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：无障碍——统计页签方向键与 tab 语义，项目保存错误带 aria-invalid', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2tb-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = makeMinimalRun(dir, { id: 'run_tabs01' });
  const core = minimalCore(dir, run);
  const token = 'e2e-r2tb-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.route(new RegExp('/api/stats[?]'), (route) =>
    route.fulfill({ status: 200, json: { stats: { insufficient: true } } }),
  );
  await page.route(new RegExp('/api/audit[?]'), (route) =>
    route.fulfill({ status: 200, json: { records: [], scanned: 0 } }),
  );
  await page.route(new RegExp('/api/audit/status$'), (route) =>
    route.fulfill({ status: 200, json: { writable: true } }),
  );
  let projectPosts = 0;
  await page.route(new RegExp('/api/projects$'), (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    projectPosts += 1;
    return route.fulfill({ status: 409, json: { error: '项目名称已存在', code: 'conflict' } });
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('#open-settings', { timeout: 10_000 });
  await clickRail(page, '#stats-btn');
  await page.waitForSelector('#stats-dialog[open]', { timeout: 5_000 });

  assert.equal(await page.getAttribute('#tab-stats', 'aria-controls'), 'stats-panel');
  assert.equal(await page.getAttribute('#tab-audit', 'aria-controls'), 'audit-panel');
  assert.equal(await page.getAttribute('#tab-stats', 'tabindex'), '0');
  assert.equal(await page.getAttribute('#tab-audit', 'tabindex'), '-1');
  assert.equal(await page.getAttribute('#stats-panel', 'role'), 'tabpanel');
  assert.equal(await page.getAttribute('#stats-panel', 'aria-labelledby'), 'tab-stats');
  assert.equal(await page.getAttribute('#audit-panel', 'role'), 'tabpanel');
  assert.equal(await page.getAttribute('#audit-panel', 'aria-labelledby'), 'tab-audit');

  await page.locator('#tab-stats').focus();
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(
    () => document.getElementById('tab-audit')?.getAttribute('aria-selected') === 'true',
  );
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'tab-audit');
  assert.equal(await page.getAttribute('#tab-audit', 'tabindex'), '0');
  assert.equal(await page.getAttribute('#tab-stats', 'tabindex'), '-1');
  assert.equal(await page.evaluate(() => document.getElementById('stats-panel')?.hidden), true);
  assert.equal(await page.evaluate(() => document.getElementById('audit-panel')?.hidden), false);
  await page.keyboard.press('ArrowLeft');
  await page.waitForFunction(
    () => document.getElementById('tab-stats')?.getAttribute('aria-selected') === 'true',
  );
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'tab-stats');
  await page.keyboard.press('End');
  await page.waitForFunction(
    () => document.getElementById('tab-audit')?.getAttribute('aria-selected') === 'true',
  );
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'tab-audit');
  await page.keyboard.press('Home');
  await page.waitForFunction(
    () => document.getElementById('tab-stats')?.getAttribute('aria-selected') === 'true',
  );
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'tab-stats');
  await page.click('#stats-done');
  await page.waitForFunction(() => !document.querySelector('#stats-dialog')?.open);

  await openProjectDialog(page, '', { create: true });
  assert.equal(await page.getAttribute('#project-hint', 'role'), 'alert');
  assert.equal(await page.getAttribute('#project-name', 'aria-describedby'), 'project-hint');
  await page.fill('#project-name', '重复项目');
  await page.click('#project-save');
  await page.waitForFunction(
    () => (document.getElementById('project-hint')?.textContent || '').includes('项目名称已存在'),
    null,
    { timeout: 5_000 },
  );
  assert.equal(projectPosts, 1);
  assert.equal(await page.getAttribute('#project-name', 'aria-invalid'), 'true');
  assert.equal(await page.getAttribute('#project-save', 'aria-describedby'), 'project-hint');
  await page.click('#project-cancel');
  await page.waitForFunction(() => !document.querySelector('#project-dialog')?.open);
  await openProjectDialog(page, '', { create: true });
  assert.equal(
    await page.getAttribute('#project-name', 'aria-invalid'),
    null,
    '重开弹窗应清除上次的无效标记',
  );
  await page.click('#project-cancel');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：无障碍——触发器后台刷新内容未变时不重建列表，焦点留在原项', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2tg-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workflows = seedTemplates(dir);
  const workflow = workflows.list()[0];
  const triggerStore = new TriggerStore(path.join(dir, 'triggers.json'));
  const core = minimalCore(dir, null, { workflows, triggers: triggerStore });
  const manager = new TriggerManager({ core, store: triggerStore });
  core.triggerManager = manager;
  const created = triggerStore.create(
    { name: '焦点保留触发器', workflowId: workflow.id, type: 'manual' },
    { workflow, harnessIds: HARNESSES, validate: validateTrigger },
  );
  assert.equal(created.ok, true, created.error);
  const token = 'e2e-r2tg-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.clock.install();
  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await clickRail(page, '#nav-triggers');
  await page.waitForSelector('#trg-list .trg-item[data-id="' + created.trigger.id + '"]', {
    timeout: 10_000,
  });
  await page.click('#trg-list .trg-item[data-id="' + created.trigger.id + '"]');
  await page.waitForFunction(() => document.getElementById('trg-name')?.value === '焦点保留触发器', null, {
    timeout: 5_000,
  });
  await page.locator('#trg-list .trg-item[data-id="' + created.trigger.id + '"]').focus();
  await page.evaluate(() => {
    window.__trgNode = document.querySelector('#trg-list .trg-item.is-current');
  });
  const refreshed = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/triggers' && response.request().method() === 'GET',
  );
  await page.clock.fastForward(16_000);
  await refreshed;
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(
    await page.evaluate(() => document.querySelector('#trg-list .trg-item.is-current') === window.__trgNode),
    true,
    '内容未变的后台刷新不应重建触发器列表',
  );
  assert.equal(
    await page.evaluate(() => document.activeElement?.dataset?.id || ''),
    created.trigger.id,
    '后台刷新不应让焦点丢失',
  );
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

async function waitForNode(predicate, timeout = 4000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeout) throw new Error('condition timeout');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('UI 冒烟：可靠性——产物下载接入统一请求层（失败可读、离线亮连接条、401 回启动页）', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2dl-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = makeMinimalRun(dir, { id: 'run_dl0001', prompt: '下载产物' });
  // publicRun 的 artifacts 索引来自任务图里的产出路径。
  run.graph.tasks[0].artifacts = ['out/report.md'];
  const core = minimalCore(dir, run);
  const token = 'e2e-r2dl-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  await page.route(/\/api\/runs\/run_dl0001\/artifacts$/, (route) =>
    route.fulfill({
      status: 200,
      json: {
        artifacts: [
          {
            path: 'out/report.md',
            artifactId: 'art_dl0001',
            taskId: 't1',
            sourceHarness: 'workbuddy',
            size: 12,
            shared: false,
          },
        ],
        skipped: [],
      },
    }),
  );
  await page.route(/\/api\/artifacts\/art_dl0001\/preview\?/, (route) =>
    route.fulfill({
      status: 200,
      json: {
        artifact: {
          name: 'report.md',
          path: 'out/report.md',
          mediaType: 'text/markdown',
          size: 12,
          scope: 'output',
        },
        kind: 'extracted',
        text: 'hello world',
        offset: 0,
        limit: 20000,
        total: 11,
        partial: false,
        nextOffset: null,
      },
    }),
  );
  let downloads = 0;
  await page.route(/\/api\/artifacts\/art_dl0001\/download$/, async (route) => {
    downloads += 1;
    if (downloads === 1) {
      await wait(280);
      return route.fulfill({ status: 500, json: { error: '文件读不出来', code: 'internal' } });
    }
    if (downloads === 2) return route.abort('failed');
    return route.fulfill({ status: 401, json: { error: '令牌已失效', code: 'unauthorized' } });
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('#artifacts-btn:not([hidden])', { timeout: 10_000 });
  await page.click('#artifacts-btn');
  await page.waitForSelector('#artifacts-dialog[open]', { timeout: 5_000 });
  await page.waitForSelector('#artifact-list .artifact.is-openable', { timeout: 5_000 });
  await page.click('#artifact-list .artifact.is-openable');
  await page.waitForSelector('#artifact-dialog[open]', { timeout: 5_000 });
  await page.waitForSelector('#artifact-download:not([disabled])', { timeout: 5_000 });
  const download = page.locator('#artifact-download');

  // 服务端失败：按钮在途禁用 + aria-busy，错误本地化，结束后恢复。
  await download.click();
  assert.equal(await download.isDisabled(), true);
  assert.equal(await download.getAttribute('aria-busy'), 'true');
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('.toast.is-error')].some((node) =>
        node.textContent.includes('文件读不出来'),
      ),
    null,
    { timeout: 5_000 },
  );
  assert.equal(downloads, 1);
  assert.equal(await download.isDisabled(), false);
  assert.equal(await download.getAttribute('aria-busy'), null);

  // 断网：apiBlob 重试一次后给出「连不上」并亮起连接条。
  await download.click();
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('.toast.is-error')].some((node) =>
        node.textContent.includes('连不上本地服务'),
      ),
    null,
    { timeout: 5_000 },
  );
  assert.equal(downloads, 2, '断网应只发这一次请求并给出可读错误');
  await page.waitForSelector('#conn-bar:not([hidden])', { timeout: 5_000 });
  assert.equal(await download.isDisabled(), false);

  // 401：与其它请求一致回到启动页，按钮同样恢复。
  await download.click();
  await page.waitForSelector('#boot:not([hidden])', { timeout: 5_000 });
  assert.equal(await page.locator('#boot-title').innerText(), '令牌已失效');
  assert.equal(downloads, 3);
  assert.equal(await download.isDisabled(), false);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——审计导出断网亮连接条、401 回启动页', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2ae-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = makeMinimalRun(dir, { id: 'run_ae0001' });
  const core = minimalCore(dir, run);
  const token = 'e2e-r2ae-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));

  let exportCalls = 0;
  await page.route(/\/api\/audit\/export\?/, (route) => {
    exportCalls += 1;
    if (exportCalls === 1) return route.abort('failed');
    return route.fulfill({ status: 401, json: { error: '令牌已失效', code: 'unauthorized' } });
  });
  await page.route(/\/api\/audit\?/, (route) =>
    route.fulfill({ status: 200, json: { records: [], scanned: 0 } }),
  );
  await page.route(/\/api\/audit\/status$/, (route) =>
    route.fulfill({ status: 200, json: { writable: true } }),
  );

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('#open-settings', { timeout: 10_000 });
  await clickRail(page, '#stats-btn');
  await page.waitForSelector('#stats-dialog[open]', { timeout: 5_000 });
  await page.click('#tab-audit');
  await page.waitForFunction(
    () => !(document.getElementById('audit-body')?.textContent || '').includes('正在读取审计'),
    null,
    { timeout: 5_000 },
  );
  const auditExport = page.locator('#audit-export');

  // 断网：给出「导出失败：连不上…」并亮连接条，按钮恢复（不再只提示检查服务）。
  await auditExport.click();
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('.toast.is-error')].some((node) =>
        node.textContent.includes('导出失败：连不上本地服务'),
      ),
    null,
    { timeout: 5_000 },
  );
  assert.equal(exportCalls, 1);
  await page.waitForSelector('#conn-bar:not([hidden])', { timeout: 5_000 });
  assert.equal(await auditExport.isDisabled(), false);

  // 401：回启动页，不再在设置/弹窗里留一个普通错误 toast。
  await auditExport.click();
  await page.waitForSelector('#boot:not([hidden])', { timeout: 5_000 });
  assert.equal(await page.locator('#boot-title').innerText(), '令牌已失效');
  assert.equal(exportCalls, 2);
  assert.equal(await auditExport.isDisabled(), false);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——触发器触发/测试/删除在途不会被 15 秒刷新放开', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2ts-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workflows = seedTemplates(dir);
  const workflow = workflows.list()[0];
  const triggerStore = new TriggerStore(path.join(dir, 'triggers.json'));
  const core = minimalCore(dir, null, { workflows, triggers: triggerStore });
  core.triggerManager = new TriggerManager({ core, store: triggerStore });
  const created = triggerStore.create(
    { name: '在途触发器', workflowId: workflow.id, type: 'manual' },
    { workflow, harnessIds: HARNESSES, validate: validateTrigger },
  );
  assert.equal(created.ok, true, created.error);
  const token = 'e2e-r2ts-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  await page.clock.install();

  let fireCalls = 0;
  let releaseFire = null;
  await page.route(/\/api\/triggers\/trg_[a-z0-9]+\/fire$/, async (route) => {
    fireCalls += 1;
    await new Promise((resolve) => {
      releaseFire = resolve;
    });
    return route.fulfill({ status: 200, json: { skipped: true, reason: '测试跳过' } });
  });
  let testCalls = 0;
  let releaseTest = null;
  await page.route(/\/api\/triggers\/trg_[a-z0-9]+\/test$/, async (route) => {
    testCalls += 1;
    await new Promise((resolve) => {
      releaseTest = resolve;
    });
    return route.fulfill({ status: 200, json: { ok: true, checks: [] } });
  });
  let deleteCalls = 0;
  let releaseDelete = null;
  await page.route(/\/api\/triggers\/trg_[a-z0-9]+$/, async (route) => {
    if (route.request().method() !== 'DELETE') return route.continue();
    deleteCalls += 1;
    await new Promise((resolve) => {
      releaseDelete = resolve;
    });
    return route.fulfill({ status: 200, json: { ok: true } });
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await clickRail(page, '#nav-triggers');
  await page.waitForSelector('#trg-list .trg-item[data-id="' + created.trigger.id + '"]', {
    timeout: 10_000,
  });
  await page.click('#trg-list .trg-item[data-id="' + created.trigger.id + '"]');
  await page.waitForFunction(() => document.getElementById('trg-name')?.value === '在途触发器', null, {
    timeout: 5_000,
  });
  await page.waitForSelector('#trg-fire:not([disabled])', { timeout: 5_000 });

  // 立即触发：请求未返回前，15 秒后台刷新不能把按钮恢复成可点。
  const fireReq = page.waitForRequest(
    (request) =>
      request.method() === 'POST' && /\/api\/triggers\/[^/]+\/fire$/.test(new URL(request.url()).pathname),
  );
  await page.click('#trg-fire');
  await fireReq;
  await waitForNode(() => fireCalls === 1 && Boolean(releaseFire));
  assert.equal(await page.locator('#trg-fire').isDisabled(), true);
  assert.equal(await page.locator('#trg-fire').getAttribute('aria-busy'), 'true');
  const refresh1 = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/triggers' && response.request().method() === 'GET',
  );
  await page.clock.fastForward(16_000);
  await refresh1;
  await wait(120);
  assert.equal(await page.locator('#trg-fire').isDisabled(), true, '刷新不应放开在途的触发按钮');
  assert.equal(await page.locator('#trg-fire').getAttribute('aria-busy'), 'true');
  assert.equal(fireCalls, 1, '在途期间不应发出第二次触发请求');
  const afterFire = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/triggers' && response.request().method() === 'GET',
  );
  releaseFire();
  await afterFire;
  await page.waitForFunction(() => document.getElementById('trg-fire')?.disabled === false, null, {
    timeout: 5_000,
  });
  assert.ok(
    await page.evaluate(() =>
      [...document.querySelectorAll('.toast')].some((node) => node.textContent.includes('测试跳过')),
    ),
  );

  // 测试：15 秒刷新同样不能放开测试按钮，结束后恢复并弹出结果。
  const testReq = page.waitForRequest(
    (request) =>
      request.method() === 'POST' && /\/api\/triggers\/[^/]+\/test$/.test(new URL(request.url()).pathname),
  );
  await page.click('#trg-test');
  await testReq;
  await waitForNode(() => testCalls === 1 && Boolean(releaseTest));
  assert.equal(await page.locator('#trg-test').isDisabled(), true);
  assert.equal(await page.locator('#trg-test').getAttribute('aria-busy'), 'true');
  const refresh2 = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/api/triggers' && response.request().method() === 'GET',
  );
  await page.clock.fastForward(16_000);
  await refresh2;
  await wait(120);
  assert.equal(await page.locator('#trg-test').isDisabled(), true, '刷新不应放开在途的测试按钮');
  assert.equal(testCalls, 1);
  releaseTest();
  await page.waitForSelector('#trg-test-panel:not([hidden])', { timeout: 5_000 });
  assert.equal(await page.locator('#trg-test').isDisabled(), false);
  await page.click('#trg-test-close');
  await page.waitForFunction(() => document.getElementById('trg-test-panel')?.hidden === true);

  // 删除：确认后的 DELETE 在途禁用 + aria-busy，连点不会发第二次。
  const delReq = page.waitForRequest(
    (request) =>
      request.method() === 'DELETE' && /\/api\/triggers\/[^/]+$/.test(new URL(request.url()).pathname),
  );
  await page.click('#trg-delete');
  await page.waitForSelector('#confirm-dialog[open]', { timeout: 5_000 });
  await page.click('#confirm-ok');
  await delReq;
  await waitForNode(() => deleteCalls === 1 && Boolean(releaseDelete));
  assert.equal(await page.locator('#trg-delete').isDisabled(), true);
  assert.equal(await page.locator('#trg-delete').getAttribute('aria-busy'), 'true');
  await page.locator('#trg-delete').evaluate((el) => el.click());
  await wait(120);
  assert.equal(deleteCalls, 1, '删除在途时不应再发起请求');
  releaseDelete();
  await wait(220);
  assert.ok(
    await page.evaluate(() =>
      [...document.querySelectorAll('.toast')].some((node) => node.textContent.includes('已删除')),
    ),
  );
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——共享预检与创建互相锁定，改路径会作废旧预检', async (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2sh-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const alpha = path.join(base, 'alpha');
  const beta = path.join(base, 'beta');
  fs.mkdirSync(path.join(alpha, 'docs'), { recursive: true });
  fs.mkdirSync(beta, { recursive: true });
  fs.writeFileSync(path.join(alpha, 'docs', 'report.md'), '# ok');
  const globalRoots = [alpha, beta];
  const projects = new ProjectStore(path.join(base, 'projects.json'), { globalRoots: () => globalRoots });
  const projectA = projects.create({ name: 'A 项目', cwd: alpha, allowedRoots: [alpha] }, { globalRoots });
  const projectB = projects.create({ name: 'B 项目', cwd: beta, allowedRoots: [beta] }, { globalRoots });
  assert.equal(projectA.ok, true, projectA.error);
  assert.equal(projectB.ok, true, projectB.error);
  const projectShares = new ProjectShareStore(path.join(base, 'shares.json'), {
    projects,
    globalRoots: () => globalRoots,
  });
  const core = minimalCore(base, null, {
    projects,
    projectShares,
    settings: { workspaceRoots: globalRoots },
  });
  const token = 'e2e-r2sh-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const previewPayload = {
    fromProjectId: projectA.project.id,
    toProjectId: projectB.project.id,
    paths: [{ path: 'docs', type: 'dir', size: 0 }],
    warnings: [],
    requiresSensitiveConfirmation: false,
  };
  let previewCalls = 0;
  let releasePreview = null;
  await page.route(/\/api\/projects\/[^/]+\/shares\/preview$/, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    previewCalls += 1;
    await new Promise((resolve) => {
      releasePreview = resolve;
    });
    return route.fulfill({ status: 200, json: previewPayload });
  });
  let createCalls = 0;
  let releaseCreate = null;
  await page.route(/\/api\/projects\/[^/]+\/shares$/, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    createCalls += 1;
    await new Promise((resolve) => {
      releaseCreate = resolve;
    });
    return route.fulfill({ status: 201, json: { share: { id: 'shr_new001' } } });
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await openProjectDialog(page, projectA.project.id);
  await page.waitForFunction(
    (id) => Boolean(document.querySelector('#share-target option[value="' + id + '"]')),
    projectB.project.id,
    { timeout: 10_000 },
  );
  await page.fill('#share-paths', 'docs');

  // 预检在途：两个按钮都锁定；此时改路径会作废旧预检（响应回来也不显示）。
  releasePreview = null;
  const previewReq = page.waitForRequest(
    (request) => request.method() === 'POST' && /\/shares\/preview$/.test(new URL(request.url()).pathname),
  );
  await page.click('#share-preview');
  await previewReq;
  await waitForNode(() => previewCalls === 1 && Boolean(releasePreview));
  assert.equal(await page.locator('#share-preview').isDisabled(), true);
  assert.equal(await page.locator('#share-preview').getAttribute('aria-busy'), 'true');
  assert.equal(await page.locator('#share-create').isDisabled(), true, '预检在途时创建也必须禁用');
  assert.equal(await page.locator('#share-create').getAttribute('aria-busy'), 'false');
  await page.fill('#share-paths', 'docs/other');
  await page.waitForFunction(() => document.getElementById('share-preview-result')?.hidden === true);
  assert.equal(await page.locator('#share-preview').isDisabled(), false, '改路径后旧预检作废，可重新预检');
  releasePreview();
  await wait(160);
  assert.equal(previewCalls, 1);
  assert.equal(
    await page.evaluate(() => document.getElementById('share-preview-result')?.hidden),
    true,
    '旧路径的预检响应不应出现在界面上',
  );

  // 第二次预检：成功后展示结果并放开两个按钮。
  previewPayload.paths = [{ path: 'docs/other', type: 'dir', size: 0 }];
  releasePreview = null;
  const previewReq2 = page.waitForRequest(
    (request) => request.method() === 'POST' && /\/shares\/preview$/.test(new URL(request.url()).pathname),
  );
  await page.click('#share-preview');
  await previewReq2;
  await waitForNode(() => previewCalls === 2 && Boolean(releasePreview));
  assert.equal(await page.locator('#share-create').isDisabled(), true);
  releasePreview();
  await page.waitForFunction(() => document.getElementById('share-preview-result')?.hidden === false);
  assert.match(await page.locator('#share-preview-result').innerText(), /docs\/other/);
  assert.equal(await page.locator('#share-preview').isDisabled(), false);
  assert.equal(await page.locator('#share-create').isDisabled(), false);

  // 改路径清空已显示的预检；创建在途时两个按钮一起锁，连点只发一次 POST。
  await page.fill('#share-paths', 'docs');
  await page.waitForFunction(() => document.getElementById('share-preview-result')?.hidden === true);
  releaseCreate = null;
  const createReq = page.waitForRequest(
    (request) => request.method() === 'POST' && /\/shares$/.test(new URL(request.url()).pathname),
  );
  await page.click('#share-create');
  await createReq;
  await waitForNode(() => createCalls === 1 && Boolean(releaseCreate));
  assert.equal(await page.locator('#share-create').isDisabled(), true);
  assert.equal(await page.locator('#share-create').getAttribute('aria-busy'), 'true');
  assert.equal(await page.locator('#share-preview').isDisabled(), true, '创建在途时预检也应禁用');
  await page.locator('#share-create').evaluate((el) => el.click());
  await wait(120);
  assert.equal(createCalls, 1, '连点不应发第二次创建请求');
  releaseCreate();
  await page.waitForFunction(
    () => [...document.querySelectorAll('.toast')].some((node) => node.textContent.includes('已建立共享')),
    null,
    { timeout: 5_000 },
  );
  await page.waitForFunction(() => document.getElementById('share-create')?.disabled === false, null, {
    timeout: 5_000,
  });
  assert.equal(await page.locator('#share-preview').isDisabled(), false);
  assert.equal(await page.locator('#share-paths').inputValue(), '');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——恢复加载失败留诊断，恢复/忽略在途锁住两个按钮', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r2rc-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const core = minimalCore(dir, null);
  const token = 'e2e-r2rc-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  const logs = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (message) => logs.push(message.text()));

  let recoveryMode = 'error';
  const entries = [
    {
      runId: 'run_rec0001',
      counts: { reuse: 1, pending: 0, interrupted: 1, failed: 0 },
      needsConfirmation: false,
    },
  ];
  await page.route(/\/api\/recovery$/, (route) => {
    if (recoveryMode === 'error') {
      return route.fulfill({ status: 500, json: { error: '恢复记录读不出来', code: 'internal' } });
    }
    return route.fulfill({ status: 200, json: { entries } });
  });

  // C-04：500 不能当成「没有可恢复的运行」静默吞掉，应留下后台诊断。
  const firstLoad = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/recovery');
  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await firstLoad;
  await waitForNode(() => logs.some((line) => line.includes('恢复提示加载失败')));
  assert.equal(
    await page.evaluate(() => document.getElementById('recovery-bar')?.hidden),
    true,
    '加载失败时不应假装有恢复条',
  );

  // 服务恢复后重开页面：恢复条出现。
  recoveryMode = 'ok';
  const secondLoad = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/recovery');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await secondLoad;
  await page.waitForSelector('#recovery-bar:not([hidden])', { timeout: 10_000 });
  assert.match(await page.locator('#recovery-text').innerText(), /上一次运行被打断/);

  // C-05：忽略在途时两个按钮都禁用 + aria-busy；重复点击不再发 DELETE。
  let deleteCalls = 0;
  let releaseDelete = null;
  await page.route(/\/api\/recovery\/run_rec0001$/, async (route) => {
    if (route.request().method() !== 'DELETE') return route.continue();
    deleteCalls += 1;
    await new Promise((resolve) => {
      releaseDelete = resolve;
    });
    return route.fulfill({ status: 200, json: { ok: true } });
  });
  const delReq = page.waitForRequest(
    (request) =>
      request.method() === 'DELETE' && /\/api\/recovery\/run_rec0001$/.test(new URL(request.url()).pathname),
  );
  await page.click('#recovery-drop');
  await page.waitForSelector('#confirm-dialog[open]', { timeout: 5_000 });
  await page.click('#confirm-ok');
  await delReq;
  await waitForNode(() => deleteCalls === 1 && Boolean(releaseDelete));
  assert.equal(await page.locator('#recovery-drop').isDisabled(), true);
  assert.equal(await page.locator('#recovery-drop').getAttribute('aria-busy'), 'true');
  assert.equal(await page.locator('#recovery-apply').isDisabled(), true, '同一在途锁应覆盖继续按钮');
  await page.locator('#recovery-drop').evaluate((el) => el.click());
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(deleteCalls, 1, '在途时不应再发 DELETE');
  releaseDelete();
  await page.waitForFunction(() => document.getElementById('recovery-drop')?.disabled === false, null, {
    timeout: 5_000,
  });
  assert.equal(await page.locator('#recovery-apply').isDisabled(), false);
  assert.equal(await page.locator('#recovery-drop').getAttribute('aria-busy'), 'false');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：更新——检查更新显示新版本，应用更新在途禁用并给出重启提示', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-c09u-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const core = minimalCore(dir, null);
  const token = 'e2e-c09u-0123456789abcdef';
  // 测试环境默认没有更新外壳；显式声明可更新，才能走到「检查 → 应用」路径。
  const server = await startServer({ core, token, port: 0, runtime: { canUpdate: true } });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  let applyCalls = 0;
  await page.route(/\/api\/update\/check\?refresh=1$/, (route) =>
    route.fulfill({
      status: 200,
      json: { current: '1.0.0', hasUpdate: true, latest: { version: '1.2.0' } },
    }),
  );
  await page.route(/\/api\/update\/apply$/, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    applyCalls += 1;
    await wait(260);
    return route.fulfill({ status: 200, json: { version: '1.2.0' } });
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#open-settings', { timeout: 10_000 });
  await clickRail(page, '#open-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  await page.click('#check-update');
  await page.waitForFunction(
    () => (document.getElementById('update-note')?.textContent || '').includes('发现新版本 1.2.0'),
    null,
    { timeout: 5_000 },
  );
  const note = await page.locator('#update-note').innerText();
  assert.match(note, /当前 1\.0\.0/);
  assert.equal(await page.locator('#apply-update').isVisible(), true);
  assert.equal(await page.locator('#apply-update').innerText(), '更新到 1.2.0');
  assert.equal(await page.locator('#check-update').isDisabled(), false);

  await page.click('#apply-update');
  assert.equal(await page.locator('#apply-update').isDisabled(), true, '应用更新在途应禁用');
  assert.equal(await page.locator('#check-update').isDisabled(), true);
  await page.locator('#apply-update').evaluate((el) => el.click());
  assert.match(await page.locator('#update-note').innerText(), /正在下载并应用更新/);
  await page.waitForFunction(
    () => (document.getElementById('update-note')?.textContent || '').includes('已更新到 1.2.0'),
    null,
    { timeout: 5_000 },
  );
  assert.equal(applyCalls, 1);
  assert.ok(
    await page.evaluate(() =>
      [...document.querySelectorAll('.toast')].some((node) =>
        node.textContent.includes('更新完成，正在重启 icolink。'),
      ),
    ),
  );
  assert.equal(await page.locator('#apply-update').isDisabled(), true);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：Harness 详情保存覆盖项，环境变量密钥可保存与清除', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-c09h-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const harness = {
    id: 'workbuddy',
    name: 'WorkBuddy',
    monogram: 'WB',
    detected: true,
    probeOk: true,
    version: '1.0.0',
    custom: false,
    enabled: true,
    model: '',
    modelApplies: true,
    baseUrl: '',
    baseUrlEnv: '',
    baseUrlVia: '',
    command: 'workbuddy',
    resolvedCommand: 'workbuddy',
    commandTemplate: 'workbuddy',
    args: ['--prompt', '{prompt}'],
    argTemplate: ['--prompt', '{prompt}'],
    timeoutMs: 300000,
    authStatus: 'missing',
    auth: { mode: 'env', envKeys: ['WORKBUDDY_KEY'], hint: '' },
    bridgeApplies: false,
    bridgeMode: 'auto',
  };
  let secretValue = '';
  const core = minimalCore(dir, null, {
    config: {
      listHarnessesAsync: async () => [harness],
      findHarness: (id) => (id === harness.id ? harness : null),
      secretsSummary: () => ({ WORKBUDDY_KEY: Boolean(secretValue) }),
    },
  });
  const token = 'e2e-c09h-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));

  await page.route(/\/api\/harnesses\/workbuddy\/capabilities$/, (route) =>
    route.fulfill({
      status: 200,
      json: { capabilities: { entries: {}, summary: {}, source: 'preset' }, error: '' },
    }),
  );
  await page.route(/\/api\/harnesses\/workbuddy\/models(?:\?.*)?$/, (route) =>
    route.fulfill({ status: 200, json: { models: [], source: 'unavailable', reason: 'no_models' } }),
  );
  let patchBody = null;
  await page.route(/\/api\/harnesses\/workbuddy$/, async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    patchBody = route.request().postDataJSON();
    Object.assign(harness, {
      command: patchBody.command,
      commandTemplate: patchBody.command,
      resolvedCommand: patchBody.command,
      args: patchBody.args,
      argTemplate: patchBody.args,
      timeoutMs: patchBody.timeoutMs,
    });
    return route.fulfill({ status: 200, json: { harness: null } });
  });
  const secretBodies = [];
  await page.route(/\/api\/secrets$/, async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    const body = route.request().postDataJSON();
    secretBodies.push(body);
    secretValue = body.value || '';
    return route.fulfill({
      status: 200,
      json: { secrets: { WORKBUDDY_KEY: Boolean(secretValue) } },
    });
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await openHarnessPicker(page);
  await page
    .waitForSelector('#harness-list .harness[data-id="workbuddy"] .harness-main', {
      timeout: 10_000,
    })
    .catch(async () => {
      const info = await page.evaluate(() => ({
        boot: `${document.getElementById('boot-title')?.textContent || ''} ${document.getElementById('boot-copy')?.textContent || ''}`.trim(),
        windowHidden: Boolean(document.getElementById('window')?.hidden),
        setupOpen: Boolean(document.getElementById('session-setup')?.open),
        collapsed: Boolean(document.querySelector('.window')?.classList.contains('is-sidebar-collapsed')),
      }));
      assert.fail(`Harness 列表不可见：${JSON.stringify(info)}`);
    });
  await page.click('#harness-list .harness[data-id="workbuddy"] .harness-main');
  await page.waitForSelector('#harness-dialog[open]', { timeout: 5_000 });
  // 启动命令/超时收在「高级选项」折叠里，先展开再编辑。
  await page.click('#hd-adv summary');
  await page.waitForSelector('#hd-command', { state: 'visible', timeout: 5_000 });
  assert.equal(await page.locator('#hd-command').inputValue(), 'workbuddy');

  // 保存启动覆盖项：PATCH 期间禁用按钮，成功后刷新详情并提示已保存。
  await page.fill('#hd-command', 'workbuddy-next');
  await page.fill('#hd-timeout', '420');
  await page.click('#hd-save');
  await page.waitForFunction(
    () => (document.getElementById('hd-note')?.textContent || '').includes('已保存。'),
    null,
    { timeout: 5_000 },
  );
  assert.equal(patchBody.command, 'workbuddy-next');
  assert.deepEqual(patchBody.args, ['--prompt', '{prompt}']);
  assert.equal(patchBody.timeoutMs, 420000);
  assert.equal(patchBody.promptTransport, 'argv');
  assert.equal(await page.locator('#hd-command').inputValue(), 'workbuddy-next');
  assert.equal(await page.locator('#hd-save').isDisabled(), false);

  // 密钥保存：env 型 Harness 的输入框 → 保存后状态变「已配置」并出现清除按钮。
  await page.waitForSelector('#hd-auth-group:not([hidden])', { timeout: 5_000 });
  await page.waitForSelector('.key-row', { timeout: 5_000 });
  assert.equal(await page.locator('.key-row .key-state').innerText(), '未配置');
  await page.fill('.key-row input[type="password"]', 'sk-e2e-secret');
  await page.click('.key-actions button:not(.btn-quiet)');
  await page.waitForFunction(
    () => document.querySelector('.key-row .key-state')?.textContent === '已配置',
    null,
    { timeout: 5_000 },
  );
  assert.deepEqual(secretBodies[0], { key: 'WORKBUDDY_KEY', value: 'sk-e2e-secret' });
  assert.ok(
    await page.evaluate(() =>
      [...document.querySelectorAll('.toast')].some((node) =>
        node.textContent.includes('WORKBUDDY_KEY 已保存'),
      ),
    ),
  );

  // 密钥清除：留空提交，状态回到「未配置」，清除按钮消失。
  await page.click('.key-actions button.btn-quiet');
  await page.waitForFunction(
    () => document.querySelector('.key-row .key-state')?.textContent === '未配置',
    null,
    { timeout: 5_000 },
  );
  assert.deepEqual(secretBodies[1], { key: 'WORKBUDDY_KEY', value: '' });
  assert.equal(await page.locator('.key-actions button.btn-quiet').count(), 0);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#harness-dialog')?.open);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：login 型 Harness 识别本地配置为可用，API Key 入口标注为可选', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-auth-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const harness = {
    id: 'codex',
    name: 'Codex',
    monogram: 'CX',
    detected: true,
    probeOk: true,
    version: '1.0.0',
    custom: false,
    enabled: true,
    model: '',
    modelApplies: true,
    modelViaFlag: true,
    modelArgs: ['-m', '{model}'],
    baseUrl: '',
    baseUrlEnv: 'OPENAI_BASE_URL',
    baseUrlVia: 'env',
    command: 'codex',
    resolvedCommand: 'codex',
    commandTemplate: 'codex',
    args: ['exec', '{prompt}'],
    argTemplate: ['exec', '{prompt}'],
    timeoutMs: 300000,
    authMode: 'login',
    authStatus: 'ready',
    authSource: 'config',
    auth: { mode: 'login', envKeys: ['OPENAI_API_KEY'], hint: '' },
    needsKey: ['OPENAI_API_KEY'],
    loginAvailable: true,
    bridgeApplies: false,
    bridgeMode: 'auto',
  };
  let secretValue = '';
  // dsh 型：模型靠 --patch overlay 落地，空模型也应显示「默认模型」而不是「未指定」。
  const patchHarness = {
    ...harness,
    id: 'dsh',
    name: 'DeepSeek Harness',
    monogram: 'DS',
    modelViaFlag: false,
    modelArgs: undefined,
    modelViaPatch: true,
    modelPatch: { flag: '--patch', file: 'dsh-model.yml' },
    baseUrlEnv: 'DEEPSEEK_BASE_URL',
    baseUrlVia: 'provider-overlay',
    authMode: 'env',
    authStatus: 'ready',
    auth: { mode: 'env', envKeys: ['DEEPSEEK_API_KEY'], hint: '' },
    needsKey: ['DEEPSEEK_API_KEY'],
  };
  const core = minimalCore(dir, null, {
    config: {
      listHarnessesAsync: async () => [harness, patchHarness],
      findHarness: (id) => [harness, patchHarness].find((item) => item.id === id) || null,
      secretsSummary: () => ({ OPENAI_API_KEY: Boolean(secretValue) }),
    },
  });
  const token = 'e2e-auth-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));

  await page.route(/\/api\/harnesses\/codex\/capabilities$/, (route) =>
    route.fulfill({
      status: 200,
      json: { capabilities: { entries: {}, summary: {}, source: 'preset' }, error: '' },
    }),
  );
  await page.route(/\/api\/harnesses\/codex\/models(?:\?.*)?$/, (route) =>
    route.fulfill({ status: 200, json: { models: [], source: 'none' } }),
  );
  const secretBodies = [];
  await page.route(/\/api\/secrets$/, async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    const body = route.request().postDataJSON();
    secretBodies.push(body);
    secretValue = body.value || '';
    return route.fulfill({ status: 200, json: { secrets: { OPENAI_API_KEY: Boolean(secretValue) } } });
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await openHarnessPicker(page);
  await page.waitForSelector('#harness-list .harness[data-id="codex"] .harness-main', {
    timeout: 10_000,
  });
  // R3 弹层只留名称+状态点：模型信息收进 title 提示（不再有可见模型副行）。
  const codexTitle = await page
    .locator('#harness-list .harness[data-id="codex"] .harness-main')
    .getAttribute('title');
  assert.match(codexTitle, /默认模型/, 'modelViaFlag + 空模型在提示里说明「默认模型」');
  const dshTitle = await page
    .locator('#harness-list .harness[data-id="dsh"] .harness-main')
    .getAttribute('title');
  assert.match(dshTitle, /默认模型/, 'modelViaPatch + 空模型同样显示默认模型');
  assert.equal(
    await page.locator('#harness-list .harness .h-meta').count(),
    0,
    '弹层不再渲染模型副行，保持干净',
  );
  await page.click('#harness-list .harness[data-id="codex"] .harness-main');
  await page.waitForSelector('#harness-dialog[open]', { timeout: 5_000 });
  // 凭据区在「高级选项」折叠里，先展开。
  await page.click('#hd-adv summary');
  await page.waitForSelector('#hd-auth-body .login-state', { timeout: 5_000 });
  assert.match(
    await page.locator('#hd-auth-body .login-state').innerText(),
    /本地配置/,
    '已配好自定义供应商的 CLI 应显示为可用，而不是待登录',
  );
  // 账号登录终端入口仍在，但不是唯一的路。
  assert.equal(await page.locator('#hd-auth-body .foot-actions button').isEnabled(), true);
  assert.ok(
    (await page.locator('#hd-auth-body .field-note').filter({ hasText: '可选' }).count()) >= 1,
    'API Key 输入要明确标注为可选',
  );
  // 可选的 API Key 输入：保存后状态变「已配置」。
  await page.waitForSelector('#hd-auth-body .key-row', { timeout: 5_000 });
  assert.equal(await page.locator('#hd-auth-body .key-row .key-name').innerText(), 'OPENAI_API_KEY');
  assert.equal(await page.locator('#hd-auth-body .key-row .key-state').innerText(), '未配置');
  await page.fill('#hd-auth-body .key-row input[type="password"]', 'sk-e2e-codex');
  await page.click('#hd-auth-body .key-actions button:not(.btn-quiet)');
  await page.waitForFunction(
    () => document.querySelector('#hd-auth-body .key-row .key-state')?.textContent === '已配置',
    null,
    { timeout: 5_000 },
  );
  assert.deepEqual(secretBodies[0], { key: 'OPENAI_API_KEY', value: 'sk-e2e-codex' });
  // 没有模型清单接口时只提示「读不到模型清单」，不再冒出「未知原因」。
  // 保存密钥后详情页会重渲染并异步拉一次清单：等提示落下来再断言，避免和请求赛跑。
  await page.waitForFunction(
    () => document.querySelector('#hd-model-note')?.innerText.includes('读不到模型清单'),
    null,
    { timeout: 5_000 },
  );
  const modelNote = await page.locator('#hd-model-note').innerText();
  assert.match(modelNote, /读不到模型清单/);
  assert.doesNotMatch(modelNote, /未知原因/);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：运行动作——续跑先取方案，确认后在途禁用并认领新运行', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-c09r-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const oldRun = makeMinimalRun(dir, { id: 'run_rs0001', prompt: '原来的任务' });
  const newRun = {
    id: 'run_rs0002',
    prompt: '原来的任务',
    mode: 'broadcast',
    cwd: dir,
    harnessIds: ['workbuddy'],
    state: 'RUNNING',
    rounds: 1,
    synthesize: false,
    createdAt: new Date().toISOString(),
    steps: [],
    graph: { tasks: [], nodeMap: {}, truncated: 0, ok: true, progress: {} },
    events: [],
    materials: [],
    citations: [],
    failures: [],
    progress: {},
  };
  const core = minimalCore(dir, oldRun);
  const token = 'e2e-c09r-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  await page.route(/\/api\/runs\/run_rs0001\/resume-plan$/, async (route) => {
    await wait(180);
    return route.fulfill({ status: 200, json: { plan: { ok: true, summary: '可复用 1 个已完成节点' } } });
  });
  let resumeBody = null;
  await page.route(/\/api\/runs\/run_rs0001\/resume$/, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    resumeBody = route.request().postDataJSON();
    await wait(220);
    return route.fulfill({ status: 200, json: { run: newRun } });
  });
  await page.route(/\/api\/runs\/run_rs0002\/stream$/, (route) =>
    route.fulfill({ status: 500, json: { error: '流不可用', code: 'internal' } }),
  );
  await page.route(/\/api\/runs\/run_rs0002$/, (route) =>
    route.fulfill({ status: 200, json: { run: newRun, outputs: {} } }),
  );

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('#run-more-btn:not([hidden])', { timeout: 10_000 });
  await page.click('#run-more-btn');
  await page.waitForFunction(() => document.getElementById('run-more-menu')?.hidden === false);
  const planReq = page.waitForRequest(
    (request) =>
      request.method() === 'GET' &&
      /\/api\/runs\/run_rs0001\/resume-plan$/.test(new URL(request.url()).pathname),
  );
  await page.click('#resume-btn');
  await planReq;
  assert.equal(
    await page.evaluate(() => document.getElementById('resume-btn')?.disabled),
    true,
    '方案请求在途时续跑入口应禁用',
  );
  assert.equal(
    await page.evaluate(() => document.getElementById('resume-btn')?.getAttribute('aria-busy')),
    'true',
  );
  await page.waitForSelector('#resume-dialog[open]', { timeout: 5_000 });
  assert.match(await page.locator('#resume-summary').innerText(), /可复用 1 个已完成节点/);
  assert.equal(await page.locator('#resume-btn').isDisabled(), false);

  const resumeReq = page.waitForRequest(
    (request) =>
      request.method() === 'POST' && /\/api\/runs\/run_rs0001\/resume$/.test(new URL(request.url()).pathname),
  );
  await page.click('#resume-go');
  await resumeReq;
  assert.equal(await page.locator('#resume-go').isDisabled(), true, '续跑请求在途应禁用确认按钮');
  await page.waitForFunction(
    () => [...document.querySelectorAll('.toast')].some((node) => node.textContent.includes('已开始续跑')),
    null,
    { timeout: 5_000 },
  );
  assert.equal(resumeBody && Object.keys(resumeBody).length, 0);
  assert.equal(await page.evaluate(() => document.querySelector('#resume-dialog')?.open), false);
  await page.waitForSelector('#stop-btn:not([hidden])', { timeout: 5_000 });
  assert.equal(await page.locator('#send-btn').isHidden(), true, '新运行应被认领，发送被停止替换');
  assert.equal(await page.locator('#resume-go').isDisabled(), false);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：运行动作——分支可改指令与模式，创建在途禁用并认领新运行', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-c09b-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const oldRun = makeMinimalRun(dir, { id: 'run_br0001', prompt: '原始指令' });
  const newRun = {
    id: 'run_br0002',
    prompt: '换一种做法',
    mode: 'relay',
    cwd: dir,
    harnessIds: ['workbuddy'],
    state: 'RUNNING',
    rounds: 1,
    synthesize: false,
    createdAt: new Date().toISOString(),
    steps: [],
    graph: { tasks: [], nodeMap: {}, truncated: 0, ok: true, progress: {} },
    events: [],
    materials: [],
    citations: [],
    failures: [],
    progress: {},
  };
  const core = minimalCore(dir, oldRun);
  const token = 'e2e-c09b-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  let branchBody = null;
  await page.route(/\/api\/runs\/run_br0001\/branch$/, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    branchBody = route.request().postDataJSON();
    await wait(220);
    return route.fulfill({ status: 200, json: { run: newRun } });
  });
  await page.route(/\/api\/runs\/run_br0002\/stream$/, (route) =>
    route.fulfill({ status: 500, json: { error: '流不可用', code: 'internal' } }),
  );
  await page.route(/\/api\/runs\/run_br0002$/, (route) =>
    route.fulfill({ status: 200, json: { run: newRun, outputs: {} } }),
  );

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('#run-more-btn:not([hidden])', { timeout: 10_000 });
  await page.click('#run-more-btn');
  await page.waitForFunction(() => document.getElementById('run-more-menu')?.hidden === false);
  await page.click('#branch-btn');
  await page.waitForSelector('#branch-dialog[open]', { timeout: 5_000 });
  assert.equal(await page.locator('#branch-prompt').inputValue(), '原始指令');
  assert.equal(await page.locator('#branch-mode').inputValue(), '');
  await page.fill('#branch-prompt', '  换一种做法  ');
  await page.selectOption('#branch-mode', 'relay');
  const branchReq = page.waitForRequest(
    (request) =>
      request.method() === 'POST' && /\/api\/runs\/run_br0001\/branch$/.test(new URL(request.url()).pathname),
  );
  await page.click('#branch-go');
  await branchReq;
  assert.equal(await page.locator('#branch-go').isDisabled(), true, '分支请求在途应禁用确认按钮');
  await page.waitForFunction(
    () => [...document.querySelectorAll('.toast')].some((node) => node.textContent.includes('已创建分支')),
    null,
    { timeout: 5_000 },
  );
  assert.equal(branchBody.prompt, '换一种做法');
  assert.equal(branchBody.mode, 'relay');
  assert.equal(await page.evaluate(() => document.querySelector('#branch-dialog')?.open), false);
  await page.waitForSelector('#stop-btn:not([hidden])', { timeout: 5_000 });
  assert.equal(await page.locator('#send-btn').isHidden(), true, '新分支应被认领，发送被停止替换');
  assert.equal(await page.locator('#branch-go').isDisabled(), false);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：无任务图运行可从「重跑失败步骤」对话框查看未完成参与者并原地重跑', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-rr-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = makeMinimalRun(dir, {
    id: 'run_rr0001',
    prompt: '广播失败续跑',
    mode: 'broadcast',
    outcome: 'partial',
    graph: { tasks: [], nodeMap: {}, truncated: 0, ok: true, progress: {} },
    steps: [
      {
        id: 'stp_a1',
        harnessId: 'workbuddy',
        name: 'WorkBuddy',
        state: 'FAILED',
        reason: 'empty_output',
        error: '没有输出',
        attempt: 1,
        durationMs: 10,
        output: '',
      },
      {
        id: 'stp_b1',
        harnessId: 'dsh',
        name: 'DSH',
        state: 'COMPLETED',
        attempt: 1,
        durationMs: 12,
        output: '完成',
      },
    ],
  });
  const core = minimalCore(dir, run);
  const token = 'e2e-rr-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  let planCalls = 0;
  let postCalls = 0;
  await page.route(/\/api\/runs\/run_rr0001\/step-resume-plan$/, async (route) => {
    planCalls += 1;
    return route.fulfill({
      status: 200,
      json: {
        plan: {
          ok: true,
          mode: 'broadcast',
          round: 1,
          targets: [
            {
              harnessId: 'workbuddy',
              name: 'WorkBuddy',
              stepId: 'stp_a1',
              attempt: 1,
              round: 1,
              state: 'FAILED',
              reason: 'empty_output',
              available: true,
            },
          ],
          reused: [{ harnessId: 'dsh', name: 'DSH', stepId: 'stp_b1', round: 1 }],
          synthesize: { enabled: false, state: '' },
        },
      },
    });
  });
  await page.route(/\/api\/runs\/run_rr0001\/step-resume$/, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    postCalls += 1;
    run.state = 'RUNNING';
    delete run.endedAt;
    run.outcome = null;
    run.steps = [
      {
        id: 'stp_a2',
        harnessId: 'workbuddy',
        name: 'WorkBuddy',
        state: 'RUNNING',
        reason: '',
        attempt: 2,
        retryOf: 'stp_a1',
        durationMs: 0,
        output: '',
      },
      run.steps[1],
    ];
    return route.fulfill({ status: 200, json: { run: publicRun(run) } });
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('#run-more-btn:not([hidden])', { timeout: 10_000 });
  await page.click('#run-more-btn');
  await page.waitForFunction(() => document.getElementById('run-more-menu')?.hidden === false);
  assert.equal(await page.locator('#rerun-steps-btn').isHidden(), false);
  await page.click('#rerun-steps-btn');
  await page.waitForSelector('#rerun-steps-dialog[open]', { timeout: 5_000 });
  assert.equal(planCalls, 1);
  assert.match(await page.locator('#rerun-steps-summary').innerText(), /将重跑 1 个失败或未完成的参与者/);
  assert.match(await page.locator('#rerun-steps-list').innerText(), /WorkBuddy/);
  assert.match(await page.locator('#rerun-steps-list').innerText(), /无输出/);
  assert.match(await page.locator('#rerun-steps-reused').innerText(), /DSH/);
  await page.click('#rerun-steps-go');
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('.toast')].some((node) =>
        node.textContent.includes('已开始重跑未完成步骤'),
      ),
    null,
    { timeout: 5_000 },
  );
  assert.equal(postCalls, 1);
  assert.equal(await page.evaluate(() => document.querySelector('#rerun-steps-dialog')?.open), false);
  await page.waitForSelector('#stop-btn:not([hidden])', { timeout: 5_000 });
  assert.equal(await page.locator('#channels .channel').count(), 2);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：质量弹窗列出规则原因与模型评审分数', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-c09q-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = makeMinimalRun(dir, {
    id: 'run_ql0001',
    prompt: '检查质量',
    outcome: 'partial',
    quality: {
      verdict: 'defective',
      reasons: ['缺少测试覆盖', '结论与附件不一致'],
      modelReview: { verdict: '需要留意', score: 72 },
    },
  });
  const core = minimalCore(dir, run);
  const token = 'e2e-c09q-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('#quality-btn:not([hidden])', { timeout: 10_000 });
  assert.match(await page.locator('#run-subtitle').innerText(), /质量：有问题/);
  await page.click('#quality-btn');
  await page.waitForSelector('#quality-dialog[open]', { timeout: 5_000 });
  assert.equal(await page.locator('#quality-sub').innerText(), '规则检查发现需要修正的问题');
  const items = await page.locator('#quality-body .quality-list li').allInnerTexts();
  assert.deepEqual(items, ['缺少测试覆盖', '结论与附件不一致']);
  const body = await page.locator('#quality-body').innerText();
  assert.match(body, /模型评审：需要留意/);
  assert.match(body, /72 分/);
  await page.click('#quality-done');
  await page.waitForFunction(() => !document.querySelector('#quality-dialog')?.open);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

function evidenceFixture(dir) {
  const run = makeMinimalRun(dir, {
    id: 'run_evd0001',
    prompt: '证据与溯源测试',
    synthesize: true,
    materials: [
      {
        id: 'M1',
        name: 'req.txt',
        status: 'text',
        path: 'docs/req.txt',
        sha256: 'a'.repeat(64),
        textSha256: 'a'.repeat(64),
        truncated: false,
        textStatus: 'text',
        mediaCategory: 'text',
      },
    ],
    sources: [
      {
        type: 'task',
        id: 't1',
        harnessId: 'workbuddy',
        artifacts: ['docs/out.md'],
        artifactCount: 1,
        artifactsTruncated: false,
        runId: 'run_evd0001',
        status: 'COMPLETED',
      },
      {
        type: 'external',
        id: 'doc-1',
        title: '外部规范',
        url: 'https://example.test/spec',
      },
    ],
    citations: [
      {
        type: 'material',
        id: 'M1',
        raw: '[M1:1-2]',
        from: 1,
        to: 2,
        valid: true,
        status: 'valid',
        reason: '',
        excerpt: '第一行 第二行要求',
        sha256: 'a'.repeat(64),
        path: 'docs/req.txt',
      },
      {
        type: 'task',
        id: 't1',
        raw: '[t1]',
        from: 0,
        to: 0,
        valid: true,
        status: 'valid',
        reason: '',
        excerpt: '',
      },
      {
        type: 'artifact',
        id: 'docs/out.md',
        raw: '[artifact:docs/out.md]',
        from: 0,
        to: 0,
        valid: true,
        status: 'valid',
        reason: '',
        excerpt: '',
      },
      {
        type: 'material',
        id: 'M9',
        raw: '[M9]',
        from: 1,
        to: 1,
        valid: false,
        status: 'invalid',
        reason: '没有这个材料编号',
        excerpt: '',
      },
      {
        type: 'external',
        id: 'doc-1',
        raw: '[external:doc-1]',
        from: 0,
        to: 0,
        valid: false,
        status: 'unverified',
        reason: '外部来源尚无可验证闭环',
        path: 'https://example.test/spec',
      },
    ],
    graph: {
      tasks: [
        {
          id: 't1',
          title: '写报告',
          status: 'COMPLETED',
          assignedHarness: 'workbuddy',
          dependencies: [],
          attempts: 1,
          artifacts: ['docs/out.md'],
          provenance: {
            runId: 'run_evd0001',
            harnessId: 'workbuddy',
            tracked: true,
            startedAt: '2026-12-10T06:00:01.000Z',
            endedAt: '2026-12-10T06:00:05.000Z',
            artifactCount: 1,
            artifactsTruncated: false,
            artifacts: [{ path: 'docs/out.md', by: 'workbuddy', at: '2026-12-10T06:00:05.000Z' }],
          },
          reviews: [
            {
              revision: 1,
              status: 'PASS',
              executorId: 'workbuddy',
              reviewerId: 'dsh',
              reviewerHarnessId: 'dsh',
              policy: 'different-harness',
              independenceOk: true,
              criteria: [{ name: '正确性', status: 'PASS', reason: '符合要求' }],
              issues: [],
              unverified: [],
              summary: '复核通过',
              at: '2026-12-10T06:00:06.000Z',
            },
          ],
        },
        {
          id: 't2',
          title: '旧任务',
          status: 'FAILED',
          assignedHarness: 'dsh',
          dependencies: [],
          attempts: 1,
          artifacts: [],
          error: '命令失败',
        },
      ],
      nodeMap: {},
      truncated: 0,
      ok: true,
      progress: {},
    },
    artifacts: [{ path: 'docs/out.md', taskId: 't1', harnessId: 'workbuddy', shared: false, claimedBy: '' }],
    quality: {
      verdict: 'attention',
      summary: '需要留意的小问题',
      reasons: ['有一个小问题'],
    },
    synthesis: {
      id: 'syn_evd001',
      harnessId: 'workbuddy',
      name: 'WorkBuddy',
      state: 'COMPLETED',
      outcome: 'ok',
      attempt: 1,
      durationMs: 500,
      output:
        '结论：需求要求二次验证 [M1:1-2] 并完成任务 [t1]。\n产出见 [artifact:docs/out.md]。\n编造引用 [M9]。\n外部参考 [external:doc-1]。',
    },
  });
  const indexedArtifact = {
    artifactId: 'art_0123456789abcdef',
    scope: 'output',
    name: 'out.md',
    path: path.join(dir, 'docs', 'out.md'),
    size: fs.statSync(path.join(dir, 'docs', 'out.md')).size,
    mediaType: 'text/markdown',
    sha256: 'b'.repeat(64),
    taskId: 't1',
    sourceHarness: 'workbuddy',
    runId: 'run_evd0001',
    createdAt: '2026-12-10T06:00:05.000Z',
    updatedAt: '2026-12-10T06:00:05.000Z',
    versions: [],
  };
  const core = minimalCore(dir, run, {
    artifacts: {
      list: ({ runId } = {}) => (!runId || runId === run.id ? [indexedArtifact] : []),
      indexRun: async () => ({ artifacts: [indexedArtifact], skipped: [] }),
    },
  });
  return { core };
}

test('UI 冒烟：证据与溯源面板显示引用/任务复核/材料/外部来源，并可导出溯源报告', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-evidence-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', 'req.txt'), '第一行\n第二行要求');
  fs.writeFileSync(path.join(dir, 'docs', 'out.md'), '# 结果\n');
  const { core } = evidenceFixture(dir);
  const token = 'e2e-evidence-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const reportRequests = [];
  page.on('request', (request) => {
    if (request.url().includes('/provenance.')) reportRequests.push(request.url());
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('#evidence-btn:not([hidden])', { timeout: 10_000 });
  await page.waitForSelector('#synth-body .cite-chip', { timeout: 10_000 });

  // 最终结论下方有证据摘要，无效/未验证一眼可见。
  const summaryText = await page.locator('#synth-evidence').innerText();
  assert.match(summaryText, /3 有效/);
  assert.match(summaryText, /1 无效/);
  assert.match(summaryText, /1 未验证/);
  assert.match(summaryText, /质量：需要留意/);
  assert.match(summaryText, /复核/);
  const chips = await page
    .locator('#synth-body .cite-chip')
    .evaluateAll((nodes) =>
      nodes.map((node) => ({ text: node.textContent, status: node.dataset.citeStatus })),
    );
  assert.deepEqual(
    chips.map((item) => `${item.text}=${item.status}`),
    [
      '[M1:1-2]=valid',
      '[t1]=valid',
      '[artifact:docs/out.md]=valid',
      '[M9]=invalid',
      '[external:doc-1]=unverified',
    ],
  );

  // 点击有效材料引用：打开材料面板并读到正文。
  await page.locator('#synth-body .cite-chip').filter({ hasText: '[M1:1-2]' }).click();
  await page.waitForSelector('#evidence-dialog[open]', { timeout: 5_000 });
  assert.match(await page.locator('#evidence-note').innerText(), /引用 \[M1:1-2\]：有效/);
  assert.equal(
    await page.locator('#evidence-tabs [data-evidence-tab="materials"]').getAttribute('aria-pressed'),
    'true',
  );
  await page.locator('#evidence-list .material-row').first().click();
  await page.waitForSelector('#evidence-detail .evidence-material-text', { timeout: 5_000 });
  assert.match(await page.locator('#evidence-detail').innerText(), /第二行要求/);
  await page.click('#evidence-done');
  await page.waitForFunction(() => !document.querySelector('#evidence-dialog')?.open);

  // 点击任务引用：任务面板显示 provenance 与复核；旧任务标 UNREVIEWED。
  await page.locator('#synth-body .cite-chip').filter({ hasText: '[t1]' }).click();
  await page.waitForSelector('#evidence-dialog[open]', { timeout: 5_000 });
  assert.equal(
    await page.locator('#evidence-tabs [data-evidence-tab="tasks"]').getAttribute('aria-pressed'),
    'true',
  );
  const taskText = await page.locator('#evidence-list').innerText();
  assert.match(taskText, /PASS/);
  assert.match(taskText, /different-harness/);
  assert.match(taskText, /已确认/);
  assert.match(taskText, /UNREVIEWED/);
  assert.equal(await page.locator('#evidence-list .task-row.is-unreviewed').count(), 1);
  await page.click('#evidence-done');
  await page.waitForFunction(() => !document.querySelector('#evidence-dialog')?.open);

  // 点击外部来源引用：外部来源面板明确标未验证，链接只走 http/https。
  await page.locator('#synth-body .cite-chip').filter({ hasText: '[external:doc-1]' }).click();
  await page.waitForSelector('#evidence-dialog[open]', { timeout: 5_000 });
  assert.equal(
    await page.locator('#evidence-tabs [data-evidence-tab="external"]').getAttribute('aria-pressed'),
    'true',
  );
  const externalText = await page.locator('#evidence-list').innerText();
  assert.match(externalText, /外部规范/);
  assert.match(externalText, /未验证/);
  assert.equal(
    await page.locator('#evidence-list .external-row a.ev-link').getAttribute('href'),
    'https://example.test/spec',
  );
  await page.click('#evidence-done');
  await page.waitForFunction(() => !document.querySelector('#evidence-dialog')?.open);

  // 点击产物引用：产物面板打开，并合并索引里的 sha256/大小等元数据。
  await page.locator('#synth-body .cite-chip').filter({ hasText: '[artifact:docs/out.md]' }).click();
  await page.waitForSelector('#evidence-dialog[open]', { timeout: 5_000 });
  assert.equal(
    await page.locator('#evidence-tabs [data-evidence-tab="artifacts"]').getAttribute('aria-pressed'),
    'true',
  );
  await page.waitForFunction(
    () => (document.querySelector('#evidence-list')?.textContent || '').includes('sha256 bbbbbbbb'),
    null,
    { timeout: 5_000 },
  );
  assert.match(await page.locator('#evidence-list').innerText(), /docs\/out\.md/);
  await page.locator('#evidence-list .artifact-row').first().click();
  const artifactDetail = await page.locator('#evidence-detail').innerText();
  assert.match(artifactDetail, /docs\/out\.md/);
  assert.match(artifactDetail, /sha256/);
  await page.click('#evidence-done');
  await page.waitForFunction(() => !document.querySelector('#evidence-dialog')?.open);

  // 点击无效引用：状态与原因明确标出，不冒充有效材料。
  await page.locator('#synth-body .cite-chip').filter({ hasText: '[M9]' }).click();
  await page.waitForSelector('#evidence-dialog[open]', { timeout: 5_000 });
  const invalidNote = await page.locator('#evidence-note').innerText();
  assert.match(invalidNote, /\[M9\]：无效/);
  assert.match(invalidNote, /没有这个材料编号/);
  assert.equal(
    await page.locator('#evidence-note').evaluate((node) => node.classList.contains('is-error')),
    true,
  );
  await page.click('#evidence-done');
  await page.waitForFunction(() => !document.querySelector('#evidence-dialog')?.open);

  // 顶部证据按钮：引用列表与质量页签，随后导出 Markdown / JSON 溯源报告。
  await page.click('#evidence-btn');
  await page.waitForSelector('#evidence-dialog[open]', { timeout: 5_000 });
  assert.equal(await page.locator('#evidence-list .citation-row').count(), 5);
  const citationsText = await page.locator('#evidence-list').innerText();
  assert.match(citationsText, /无效/);
  assert.match(citationsText, /未验证/);
  await page.click('#evidence-tabs [data-evidence-tab="quality"]');
  const qualityText = await page.locator('#evidence-list').innerText();
  assert.match(qualityText, /需要留意的小问题/);
  assert.match(qualityText, /复核概览/);
  assert.match(qualityText, /1 未复核/);

  const mdDownload = page.waitForEvent('download');
  await page.click('#evidence-export-md');
  assert.equal((await mdDownload).suggestedFilename(), 'provenance-run_evd0001.md');
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('.toast')].some((node) => node.textContent.includes('溯源报告已导出')),
    null,
    { timeout: 5_000 },
  );
  const jsonDownload = page.waitForEvent('download');
  await page.click('#evidence-export-json');
  assert.equal((await jsonDownload).suggestedFilename(), 'provenance-run_evd0001.json');
  assert.ok(reportRequests.some((url) => url.endsWith('/provenance.md')));
  assert.ok(reportRequests.some((url) => url.endsWith('/provenance.json')));
  await page.click('#evidence-done');
  await page.waitForFunction(() => !document.querySelector('#evidence-dialog')?.open);

  // 导出对话框提供结构化溯源报告选项（Markdown + JSON）。
  await page.click('#run-more-btn');
  await page.click('#export-btn');
  await page.waitForSelector('#export-dialog[open]', { timeout: 5_000 });
  const labels = await page.locator('#export-includes label').allInnerTexts();
  assert.ok(
    labels.some((text) => text.includes('溯源报告（Markdown + JSON）')),
    labels.join('|'),
  );
  assert.equal(await page.locator('#export-includes input[value="provenance"]').isChecked(), true);
  await page.click('#export-cancel');
  await page.waitForFunction(() => !document.querySelector('#export-dialog')?.open);

  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：恢复条确认后继续运行，在途禁用并在成功后打开恢复的运行', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-c09rc-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const resumedRun = makeMinimalRun(dir, { id: 'run_recnew1', prompt: '恢复后的运行' });
  const core = minimalCore(dir, resumedRun);
  const token = 'e2e-c09rc-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  let recoveryMode = 'entries';
  await page.route(/\/api\/recovery$/, (route) => {
    if (recoveryMode === 'entries') {
      return route.fulfill({
        status: 200,
        json: {
          entries: [
            {
              runId: 'run_rec0001',
              counts: { reuse: 2, pending: 0, interrupted: 1, failed: 0 },
              needsConfirmation: true,
            },
          ],
        },
      });
    }
    return route.fulfill({ status: 200, json: { entries: [] } });
  });
  let postBody = null;
  await page.route(/\/api\/recovery\/run_rec0001$/, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    postBody = route.request().postDataJSON();
    await wait(200);
    recoveryMode = 'empty';
    return route.fulfill({ status: 200, json: { run: { id: 'run_recnew1' } } });
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#recovery-bar:not([hidden])', { timeout: 10_000 });
  assert.match(await page.locator('#recovery-text').innerText(), /上一次运行被打断/);
  await page.click('#recovery-apply');
  await page.waitForSelector('#confirm-dialog[open]', { timeout: 5_000 });
  assert.match(await page.locator('#confirm-message').innerText(), /run_rec0001/);
  const postReq = page.waitForRequest(
    (request) =>
      request.method() === 'POST' && /\/api\/recovery\/run_rec0001$/.test(new URL(request.url()).pathname),
  );
  await page.click('#confirm-ok');
  await page.waitForFunction(() => document.getElementById('recovery-apply')?.disabled === true, null, {
    timeout: 5_000,
  });
  await postReq;
  assert.equal(await page.locator('#recovery-drop').isDisabled(), true, '继续在途时忽略也应禁用');
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('.toast')].some((node) =>
        node.textContent.includes('已恢复为运行 run_recnew1。'),
      ),
    null,
    { timeout: 5_000 },
  );
  assert.equal(postBody.force, true);
  assert.equal(postBody.reason, '桌面端确认恢复');
  await page.waitForFunction(() => document.getElementById('recovery-bar')?.hidden === true, null, {
    timeout: 5_000,
  });
  await page.waitForFunction(
    () => (document.getElementById('run-title')?.textContent || '').includes('恢复后的运行'),
    null,
    { timeout: 8_000 },
  );
  await page.waitForFunction(() => document.getElementById('recovery-apply')?.disabled === false, null, {
    timeout: 5_000,
  });
  await wait(80);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——续跑方案在途切运行，旧方案不再弹框（A-02）', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-a02-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runA = makeMinimalRun(dir, { id: 'run_a2old', prompt: '运行 A' });
  const runB = makeMinimalRun(dir, { id: 'run_a2new', prompt: '运行 B' });
  const core = minimalCore(dir, [runA, runB]);
  const token = 'e2e-a02-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));

  let releasePlan;
  const gate = new Promise((resolve) => {
    releasePlan = resolve;
  });
  let startedResolve;
  const started = new Promise((resolve) => {
    startedResolve = resolve;
  });
  await page.route(/\/api\/runs\/run_a2old\/resume-plan$/, async (route) => {
    startedResolve();
    await gate;
    await route.fulfill({
      status: 200,
      json: { plan: { ok: true, summary: '旧运行的续跑方案' } },
    });
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list [data-run-id="run_a2old"]');
  await page.waitForFunction(() => document.getElementById('run-title')?.textContent === '运行 A');
  await page.waitForSelector('#run-more-btn:not([hidden])', { timeout: 10_000 });
  await page.click('#run-more-btn');
  await page.click('#resume-btn');
  await started;

  // 方案请求还挂着，用户已经切到另一条运行。
  await page.click('#history-list [data-run-id="run_a2new"]');
  await page.waitForFunction(() => document.getElementById('run-title')?.textContent === '运行 B');
  releasePlan();
  await page.waitForTimeout(200);

  assert.equal(
    await page.evaluate(() => document.querySelector('#resume-dialog')?.open),
    false,
    '旧运行的续跑方案不能再弹到新运行上',
  );
  assert.equal(await page.locator('#resume-btn').isDisabled(), false, '在途锁最终应恢复');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——工作空间与导出换目标重开后旧响应不写新面板（A-07 / A-08）', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-a07-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runA = makeMinimalRun(dir, { id: 'run_a7old', prompt: '运行 A' });
  const runB = makeMinimalRun(dir, { id: 'run_a7new', prompt: '运行 B' });
  const core = minimalCore(dir, [runA, runB]);
  const token = 'e2e-a07-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));

  let wsRelease;
  const wsGate = new Promise((resolve) => {
    wsRelease = resolve;
  });
  let wsStartedResolve;
  const wsStarted = new Promise((resolve) => {
    wsStartedResolve = resolve;
  });
  let wsBRequests = 0;
  await page.route(/\/api\/runs\/run_a7old\/workspace$/, async (route) => {
    wsStartedResolve();
    await wsGate;
    await route.fulfill({
      status: 200,
      json: {
        workspace: {
          live: false,
          frozenAt: new Date().toISOString(),
          stats: { tasks: { completed: 0, total: 0 }, files: { total: 0 }, knowledge: { total: 0 } },
          tasks: [],
          files: [],
          outputs: [],
          knowledge: [],
          board: { entries: [], chars: 0 },
        },
      },
    });
  });
  await page.route(/\/api\/runs\/run_a7new\/workspace$/, async (route) => {
    wsBRequests += 1;
    await route.fulfill({
      status: 200,
      json: {
        workspace: {
          live: false,
          frozenAt: new Date().toISOString(),
          stats: { tasks: { completed: 1, total: 1 }, files: { total: 0 }, knowledge: { total: 0 } },
          tasks: [],
          files: [],
          outputs: [],
          knowledge: [],
          board: { entries: [], chars: 0 },
        },
      },
    });
  });

  let exportRelease;
  const exportGate = new Promise((resolve) => {
    exportRelease = resolve;
  });
  let exportStartedResolve;
  const exportStarted = new Promise((resolve) => {
    exportStartedResolve = resolve;
  });
  await page.route(/\/api\/runs\/run_a7old\/export$/, async (route) => {
    exportStartedResolve();
    await exportGate;
    await route.fulfill({ status: 200, json: { path: path.join(dir, 'old.zip'), bytes: 1024 } });
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list [data-run-id="run_a7old"]');
  await page.waitForFunction(() => document.getElementById('run-title')?.textContent === '运行 A');

  // A-07：A 的工作空间加载在途时关闭，切到 B 重开必须真的发起 B 的加载。
  await page.click('#workspace-btn');
  await page.waitForSelector('#shared-workspace-dialog[open]', { timeout: 5_000 });
  await wsStarted;
  await page.click('#close-workspace');
  await page.waitForFunction(() => !document.querySelector('#shared-workspace-dialog')?.open);
  await page.click('#history-list [data-run-id="run_a7new"]');
  await page.waitForFunction(() => document.getElementById('run-title')?.textContent === '运行 B');
  await page.click('#workspace-btn');
  await page.waitForFunction(
    () => (document.getElementById('ws-stats')?.textContent || '').includes('1/1 个任务完成'),
    null,
    { timeout: 5_000 },
  );
  assert.equal(wsBRequests, 1, 'B 的工作空间应真正发出自己的加载请求');
  wsRelease();
  await page.waitForTimeout(150);
  assert.match(await page.locator('#ws-stats').innerText(), /1\/1 个任务完成/, 'A 的旧响应不能覆盖 B 的面板');
  await page.click('#ws-done');
  await page.waitForFunction(() => !document.querySelector('#shared-workspace-dialog')?.open);

  // A-08：A 的导出在途时关闭，切到 B 重开导出弹窗，旧结果不能写进 B 的弹窗。
  await page.click('#history-list [data-run-id="run_a7old"]');
  await page.waitForFunction(() => document.getElementById('run-title')?.textContent === '运行 A');
  await page.click('#run-more-btn');
  await page.click('#export-btn');
  await page.waitForSelector('#export-dialog[open]', { timeout: 5_000 });
  await page.click('#export-go');
  await exportStarted;
  await page.click('#close-export');
  await page.waitForFunction(() => !document.querySelector('#export-dialog')?.open);
  await page.click('#history-list [data-run-id="run_a7new"]');
  await page.waitForFunction(() => document.getElementById('run-title')?.textContent === '运行 B');
  await page.click('#run-more-btn');
  await page.click('#export-btn');
  await page.waitForSelector('#export-dialog[open]', { timeout: 5_000 });
  exportRelease();
  await page.waitForTimeout(200);
  assert.equal(await page.locator('#export-note').innerText(), '', 'A 的导出结果不能写进 B 的导出弹窗');
  assert.equal(await page.locator('#export-go').isDisabled(), false, 'B 的导出按钮应保持可点');
  await page.click('#export-cancel');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：无障碍——跳过链接目标随视图切换、检查器页签方向键、参数弹窗有名称（A-04 / A-05 / A-06）', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-a04-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { core } = fakeCore(dir);
  // 触发器视图也要打开一次（验证 skip link 目标），给两个最小字段避免 500 噪声。
  core.triggers = { list: () => [] };
  core.triggerManager = { statusOf: () => ({ state: 'idle' }), running: false, refresh() {} };
  const created = core.workflows.create(
    normalizeTemplate({
      name: '带参数模板',
      defaults: { harnesses: ['workbuddy'] },
      params: [{ name: 'topic', label: '主题', type: 'string', required: true }],
      graph: {
        tasks: [{ id: 'p1', kind: 'agent', title: '写主题', description: '围绕 {{topic}} 写一段说明' }],
      },
    }),
    { harnessIds: HARNESSES },
  );
  assert.equal(created.ok, true, created.error);
  const token = 'e2e-a04-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#history-list, #prompt', { timeout: 10_000 });
  const skipHref = () => page.evaluate(() => document.getElementById('skip-link')?.getAttribute('href'));
  assert.equal(await skipHref(), '#stage', '会话视图的跳过链接指向 #stage');

  await openWorkflowLibrary(page);
  await page.waitForSelector('#wf-templates button', { timeout: 10_000 });
  assert.equal(await skipHref(), '#stage', '右侧工作台仍在会话视图，跳过链接指向 #stage');
  assert.equal(
    await page.evaluate(() => document.getElementById('view-workflows')?.getAttribute('tabindex')),
    '-1',
  );
  await page.locator('#wf-templates .wf-template', { hasText: '带参数' }).first().click();
  await page.waitForFunction(
    () =>
      document.getElementById('graph-pane')?.dataset.mode === 'edit' &&
      !document.getElementById('graph-pane')?.classList.contains('is-library-open'),
    null,
    { timeout: 10_000 },
  );
  await page.waitForSelector('.wf-node.kind-agent', { timeout: 10_000 });

  // A-05：有参数时点预演，先弹出的运行参数对话框必须有可访问名。
  await clickWorkflowMore(page, '#wf-preview');
  await page.waitForSelector('dialog.wf-param-dialog[open]', { timeout: 5_000 });
  assert.equal(
    await page.locator('dialog.wf-param-dialog').getAttribute('aria-labelledby'),
    'wf-param-title',
  );
  assert.equal(await page.locator('#wf-param-title').innerText(), '运行参数');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('dialog.wf-param-dialog'));

  // A-06：检查器页签支持方向键切换、roving tabindex 与 tabpanel 关联。
  await page.click('.wf-node.kind-agent');
  await page.waitForSelector('#wf-inspector-tab-node', { timeout: 5_000 });
  assert.equal(
    await page.locator('#wf-inspector-body').getAttribute('role'),
    'tabpanel',
    '检查器内容应为 tabpanel',
  );
  assert.equal(
    await page.locator('#wf-inspector-body').getAttribute('aria-labelledby'),
    'wf-inspector-tab-node',
  );
  assert.equal(await page.locator('#wf-inspector-tab-node').getAttribute('tabindex'), '0');
  assert.equal(await page.locator('#wf-inspector-tab-template').getAttribute('tabindex'), '-1');
  await page.locator('#wf-inspector-tab-node').focus();
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(() => document.activeElement?.id === 'wf-inspector-tab-template');
  assert.equal(await page.locator('#wf-inspector-tab-template').getAttribute('aria-selected'), 'true');
  assert.equal(
    await page.locator('#wf-inspector-body').getAttribute('aria-labelledby'),
    'wf-inspector-tab-template',
  );
  await page.keyboard.press('ArrowLeft');
  await page.waitForFunction(() => document.activeElement?.id === 'wf-inspector-tab-node');
  assert.equal(await page.locator('#wf-inspector-tab-node').getAttribute('aria-selected'), 'true');

  await clickRail(page, '#nav-triggers');
  await page.waitForSelector('#automation-drawer:not([hidden])');
  assert.equal(await skipHref(), '#stage', '自动化总览是覆盖抽屉，跳过链接仍指向 #stage');
  assert.equal(await page.evaluate(() => document.body.dataset.view), 'sessions', '打开总览不换页');
  await page.click('#nav-sessions');
  await page.waitForFunction(() => document.getElementById('automation-drawer')?.hidden === true);
  await page.waitForFunction(() => document.body.dataset.view === 'sessions');
  assert.equal(await skipHref(), '#stage');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——示例创建与删除模板在途禁用（A-09）', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-a09-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { core } = fakeCore(dir);
  core.config.listHarnessesAsync = async () =>
    HARNESSES.map((id) => ({
      id,
      name: id,
      detected: true,
      probeOk: true,
      enabled: true,
      authStatus: 'ready',
    }));
  const token = 'e2e-a09-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));

  let postCount = 0;
  let postRelease;
  const postGate = new Promise((resolve) => {
    postRelease = resolve;
  });
  let postStartedResolve;
  const postStarted = new Promise((resolve) => {
    postStartedResolve = resolve;
  });
  await page.route(/\/api\/workflows$/, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    postCount += 1;
    postStartedResolve();
    await postGate;
    return route.continue();
  });

  let deleteCount = 0;
  let deleteRelease;
  const deleteGate = new Promise((resolve) => {
    deleteRelease = resolve;
  });
  let deleteStartedResolve;
  const deleteStarted = new Promise((resolve) => {
    deleteStartedResolve = resolve;
  });
  await page.route(/\/api\/workflows\/wf_[a-z0-9]+$/, async (route) => {
    if (route.request().method() !== 'DELETE') return route.continue();
    deleteCount += 1;
    deleteStartedResolve();
    await deleteGate;
    return route.continue();
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#history-list', { timeout: 10_000 });
  await openWorkflowLibrary(page);
  await page.waitForSelector('#wf-templates button', { timeout: 10_000 });
  await page.click('#wf-examples');
  await page.waitForSelector('#wf-example-dialog[open]', { timeout: 5_000 });
  const buttons = page.locator('#wf-example-list .wf-example button');
  assert.ok((await buttons.count()) >= 2, '示例对话框应至少有两张卡');
  await buttons.first().click();
  await postStarted;
  assert.equal(await buttons.first().getAttribute('aria-busy'), 'true');
  assert.equal(await buttons.nth(1).isDisabled(), true, '一份示例在途时其它示例按钮也应禁用');
  await buttons.nth(1).evaluate((el) => el.click());
  await page.waitForTimeout(80);
  assert.equal(postCount, 1, '在途时另一张卡不能发第二次创建');
  postRelease();
  await page.waitForFunction(() => !document.querySelector('#wf-example-dialog')?.open, null, {
    timeout: 10_000,
  });

  await page.waitForFunction(
    () => (document.getElementById('thread-system')?.innerText || '').includes('已打开模板'),
    null,
    { timeout: 10_000 },
  );
  await clickWorkflowMore(page, '#wf-delete');
  await page.waitForSelector('#confirm-dialog[open]', { timeout: 5_000 });
  await page.click('#confirm-ok');
  await deleteStarted;
  assert.equal(await page.locator('#wf-delete').isDisabled(), true, '删除在途应禁用按钮');
  assert.equal(await page.locator('#wf-delete').getAttribute('aria-busy'), 'true');
  await page.evaluate(() => document.getElementById('wf-delete')?.click());
  await page.waitForTimeout(80);
  assert.equal(deleteCount, 1, '删除在途时再点不能发第二次 DELETE');
  deleteRelease();
  await page.waitForFunction(() => document.getElementById('wf-delete')?.disabled === false, null, {
    timeout: 10_000,
  });
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：英文界面——质量理由、时间线事件原因、续跑摘要按 code 拼句（B-01 / B-02 / B-06）', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-b012-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = '2026-12-10T06:00:10.000Z';
  const run = makeMinimalRun(dir, {
    id: 'run_b012en',
    prompt: 'English structured messages',
    quality: {
      verdict: 'defective',
      reasons: ['中文旧理由不应显示'],
      reasonItems: [
        { id: 'failed_tasks', taskId: '', params: { count: 1, ids: ['t1'] } },
        { id: 'missing_expected', taskId: 't1', params: { taskId: 't1', files: ['report.md'] } },
      ],
      modelReview: null,
    },
    events: [
      {
        seq: 1,
        at,
        kind: 'run',
        id: 'run_b012en',
        name: '',
        harnessId: '',
        from: 'RUNNING',
        state: 'CANCELLED',
        reason: 'budget_exceeded',
      },
    ],
  });
  const core = minimalCore(dir, run, { settings: { locale: 'en' } });
  const token = 'e2e-b012-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.addInitScript(() => {
    try {
      window.localStorage.setItem('icolink.locale', 'en');
    } catch {
      /* 隐私模式忽略 */
    }
  });
  await page.route(/\/api\/runs\/run_b012en\/resume-plan$/, (route) =>
    route.fulfill({
      status: 200,
      json: {
        plan: {
          ok: true,
          summary: '中文摘要不应显示',
          summaryParts: [{ code: 'resume_reused', params: { done: 1, files: 2, todo: 1, skipped: 0 } }],
          completed: [{ id: 't1' }],
          tasks: [{ id: 't2' }],
          artifacts: ['a.txt', 'b.txt'],
          skipped: [],
        },
      },
    }),
  );

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('#quality-btn:not([hidden])', { timeout: 10_000 });

  // B-01：英文界面质量弹窗按 reasonItems 拼句，不显示中文旧理由。
  await page.click('#quality-btn');
  await page.waitForSelector('#quality-dialog[open]', { timeout: 5_000 });
  const qualityItems = await page.locator('#quality-body .quality-list li').allInnerTexts();
  assert.deepEqual(qualityItems, [
    '1 tasks failed: t1',
    'Task t1 declared output files report.md, but none were recorded',
  ]);
  assert.equal(/[\u4e00-\u9fff]/.test(await page.locator('#quality-body').innerText()), false);
  await page.click('#quality-done');
  await page.waitForFunction(() => !document.querySelector('#quality-dialog')?.open);

  // B-06：任务/时间线页签已合并进概况（时间线视图移除），不再从这里进入事件列表。
  await assertRunTabsGone(page);

  // B-02：续跑弹窗按 summaryParts 拼英文摘要，而不是服务端中文 summary。
  await page.click('#run-more-btn');
  await page.click('#resume-btn');
  await page.waitForSelector('#resume-dialog[open]', { timeout: 5_000 });
  assert.equal(
    await page.locator('#resume-summary').innerText(),
    'Reused 1 completed tasks (2 files); continuing with 1 unfinished tasks',
  );
  await page.click('#resume-cancel');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：产品打磨——大图 Fit 保持可读下限并提示，适配选中不越界（P2）', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-fit-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { core } = fakeCore(dir);
  const tasks = Array.from({ length: 10 }, (_, index) => ({
    id: `n${index + 1}`,
    kind: 'agent',
    title: `任务 ${index + 1}`,
    description: `第 ${index + 1} 个节点`,
    position: { x: 100 + index * 520, y: 120 + (index % 3) * 280 },
  }));
  const created = core.workflows.create(
    normalizeTemplate({
      name: '大图模板',
      defaults: { harnesses: ['workbuddy'] },
      graph: { tasks },
    }),
    { harnessIds: HARNESSES },
  );
  assert.equal(created.ok, true, created.error);
  const token = 'e2e-fit-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await pickWorkflowTemplate(page, '大图模板');
  await openAdvancedEditor(page);
  await page.waitForFunction(() => document.querySelectorAll('.wf-node').length === 10, null, {
    timeout: 10_000,
  });

  // R4：打开模板/编辑态自动 fit 允许低于可读下限，先把全部节点收进视野（不裁切、不弹长句提示）。
  await page.waitForFunction(
    () => {
      const canvas = document.getElementById('wf-canvas')?.getBoundingClientRect();
      const nodes = [...document.querySelectorAll('.wf-node')].map((n) => n.getBoundingClientRect());
      return (
        canvas &&
        nodes.length === 10 &&
        nodes.every(
          (r) =>
            r.left >= canvas.left - 1 &&
            r.right <= canvas.right + 1 &&
            r.top >= canvas.top - 1 &&
            r.bottom <= canvas.bottom + 1,
        )
      );
    },
    null,
    { timeout: 5_000 },
  );
  assert.equal(
    await page.evaluate(() => document.getElementById('wf-zoom-note')?.hidden),
    true,
    '自动适配不显示长句提示',
  );
  // 等自动 fit 的延迟帧全部结束，再手动点「适配全图」：回到 65% 可读下限并给出图标提示。
  await page.waitForTimeout(420);
  await page.click('#wf-fit');
  await page.waitForSelector('#wf-zoom-note:not([hidden])', { timeout: 5_000 });
  assert.equal(await page.locator('#wf-zoom').innerText(), '65%');
  const note = await page.locator('#wf-zoom-note').getAttribute('title');
  assert.match(note, /65% 可读下限/);
  assert.match(note, /部分节点在视野外/);
  assert.equal((await page.locator('#wf-zoom-note').innerText()).trim(), '', '不展示长句提示');
  assert.equal(await page.locator('#wf-fit-selection').isDisabled(), true, '未选节点时适配选中禁用');

  // 搜索选中并对中一个节点（远景下其它节点可能在视野外，不能直接点）；
  // 选中后只适配它：缩放回到可读范围且提示消失。
  await page.fill('#wf-search', '任务 5');
  await page.press('#wf-search', 'Enter');
  await page.waitForFunction(() => document.getElementById('wf-fit-selection')?.disabled === false);
  if (await page.locator('#wf-inspector').isVisible()) {
    await page.click('#wf-inspector-toggle');
    await page.waitForFunction(() => document.getElementById('wf-inspector')?.hidden === true);
  }
  await page.click('#wf-fit-selection');
  await page.waitForFunction(() => document.getElementById('wf-zoom')?.textContent === '120%');
  assert.equal(
    await page.evaluate(() => document.getElementById('wf-zoom-note')?.hidden),
    true,
    '单节点适配不再有视图受限提示',
  );
  const canvasBox = await page.locator('#wf-canvas').boundingBox();
  const nodeBox = await page.locator('.wf-node.is-selected').boundingBox();
  assert.ok(
    Math.abs(nodeBox.x + nodeBox.width / 2 - (canvasBox.x + canvasBox.width / 2)) < 80,
    '适配选中后节点应居中',
  );
  await page.click('#wf-fit');
  await page.waitForFunction(() => document.getElementById('wf-zoom')?.textContent === '65%');
  assert.equal(await page.locator('#wf-zoom-note').isVisible(), true);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——更新检查与应用的失败路径恢复按钮，重开清空结果（P1 行为覆盖）', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-upfail-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const core = minimalCore(dir, null);
  const token = 'e2e-upfail-0123456789abcdef';
  const server = await startServer({ core, token, port: 0, runtime: { canUpdate: true } });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));

  let checkFails = true;
  let applyFails = true;
  await page.route(/\/api\/update\/check\?refresh=1$/, (route) => {
    if (checkFails) {
      return route.fulfill({ status: 500, json: { error: '检查更新失败（模拟）', code: 'internal' } });
    }
    return route.fulfill({
      status: 200,
      json: { current: '1.0.0', hasUpdate: true, latest: { version: '1.2.0' } },
    });
  });
  await page.route(/\/api\/update\/apply$/, (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    if (applyFails) {
      return route.fulfill({ status: 500, json: { error: '应用更新失败（模拟）', code: 'internal' } });
    }
    return route.fulfill({ status: 200, json: { version: '1.2.0' } });
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#open-settings', { timeout: 10_000 });
  await clickRail(page, '#open-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });

  // 检查失败：提示错误、恢复按钮、不露出应用按钮；重试可成功。
  await page.click('#check-update');
  await page.waitForFunction(
    () => (document.getElementById('update-note')?.textContent || '').includes('检查更新失败'),
    null,
    { timeout: 5_000 },
  );
  await page.waitForFunction(() => document.getElementById('check-update')?.disabled === false, null, {
    timeout: 5_000,
  });
  assert.equal(await page.locator('#apply-update').isVisible(), false);
  checkFails = false;
  await page.click('#check-update');
  await page.waitForFunction(
    () => (document.getElementById('update-note')?.textContent || '').includes('发现新版本 1.2.0'),
    null,
    { timeout: 5_000 },
  );
  assert.equal(await page.locator('#apply-update').isVisible(), true);

  // 应用失败：按钮恢复、弹窗保持打开、可以再次尝试。
  await page.click('#apply-update');
  await page.waitForFunction(
    () => (document.getElementById('update-note')?.textContent || '').includes('应用更新失败'),
    null,
    { timeout: 5_000 },
  );
  await page.waitForFunction(() => document.getElementById('apply-update')?.disabled === false, null, {
    timeout: 5_000,
  });
  assert.equal(await page.locator('#check-update').isDisabled(), false);
  assert.equal(await page.locator('#settings-dialog').evaluate((el) => el.open), true);

  // 关掉重开：不残留上一次的版本提示与「更新到」按钮（状态重置）。
  await page.click('#settings-dialog .icon-btn[data-close]');
  await page.waitForFunction(() => !document.querySelector('#settings-dialog')?.open);
  await clickRail(page, '#open-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  assert.equal(await page.locator('#update-note').innerText(), '');
  assert.equal(await page.locator('#apply-update').isVisible(), false);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：运行动作——续跑取方案与确认失败可恢复，分支取消不发请求（P1 行为覆盖）', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-actfail-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const oldRun = makeMinimalRun(dir, { id: 'run_af0001', prompt: '原始指令' });
  const core = minimalCore(dir, oldRun);
  const token = 'e2e-actfail-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  let planFails = true;
  let resumeFails = true;
  let resumePosts = 0;
  await page.route(/\/api\/runs\/run_af0001\/resume-plan$/, (route) => {
    if (planFails) {
      return route.fulfill({ status: 500, json: { error: '续跑方案暂时不可用', code: 'internal' } });
    }
    return route.fulfill({
      status: 200,
      json: {
        plan: {
          ok: true,
          summary: '可复用 1 个已完成节点',
          summaryParts: [{ code: 'resume_reused', params: { done: 1, files: 0, todo: 1, skipped: 0 } }],
        },
      },
    });
  });
  await page.route(/\/api\/runs\/run_af0001\/resume$/, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    resumePosts += 1;
    await wait(140);
    if (resumeFails) {
      return route.fulfill({ status: 500, json: { error: '续跑没有启动（模拟）', code: 'internal' } });
    }
    return route.continue();
  });
  let branchPosts = 0;
  await page.route(/\/api\/runs\/run_af0001\/branch$/, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    branchPosts += 1;
    await wait(140);
    return route.fulfill({ status: 500, json: { error: '分支没有创建（模拟）', code: 'internal' } });
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('#run-more-btn:not([hidden])', { timeout: 10_000 });

  // 方案请求失败：不弹空框，toast 说明原因，续跑入口恢复可点。
  await page.click('#run-more-btn');
  await page.click('#resume-btn');
  await page.waitForFunction(
    () => [...document.querySelectorAll('.toast')].some((n) => n.textContent.includes('续跑方案暂时不可用')),
    null,
    { timeout: 5_000 },
  );
  await page.waitForFunction(() => document.getElementById('resume-btn')?.disabled === false, null, {
    timeout: 5_000,
  });
  assert.equal(await page.evaluate(() => document.querySelector('#resume-dialog')?.open), false);

  // 取到方案后确认失败：弹窗保留、确认按钮恢复，取消后不再发请求。
  planFails = false;
  await page.click('#run-more-btn');
  await page.click('#resume-btn');
  await page.waitForSelector('#resume-dialog[open]', { timeout: 5_000 });
  await page.click('#resume-go');
  assert.equal(await page.locator('#resume-go').isDisabled(), true, '续跑确认在途禁用');
  await page.locator('#resume-go').evaluate((el) => el.click());
  await page.waitForFunction(
    () => [...document.querySelectorAll('.toast')].some((n) => n.textContent.includes('续跑没有启动')),
    null,
    { timeout: 5_000 },
  );
  await page.waitForFunction(() => document.getElementById('resume-go')?.disabled === false, null, {
    timeout: 5_000,
  });
  assert.equal(await page.locator('#resume-dialog').evaluate((el) => el.open), true);
  assert.equal(resumePosts, 1);
  await page.click('#resume-cancel');
  await page.waitForFunction(() => !document.querySelector('#resume-dialog')?.open);

  // 分支提交失败：弹窗保留、按钮恢复（可重试）；取消不发第二条请求。
  await page.click('#run-more-btn');
  await page.click('#branch-btn');
  await page.waitForSelector('#branch-dialog[open]', { timeout: 5_000 });
  await page.fill('#branch-prompt', '会失败的提交');
  await page.click('#branch-go');
  assert.equal(await page.locator('#branch-go').isDisabled(), true, '分支创建在途禁用');
  await page.locator('#branch-go').evaluate((el) => el.click());
  await page.waitForFunction(
    () => [...document.querySelectorAll('.toast')].some((n) => n.textContent.includes('分支没有创建')),
    null,
    { timeout: 5_000 },
  );
  assert.equal(branchPosts, 1);
  await page.waitForFunction(() => document.getElementById('branch-go')?.disabled === false, null, {
    timeout: 5_000,
  });
  assert.equal(await page.locator('#branch-dialog').evaluate((el) => el.open), true);
  await page.click('#branch-cancel');
  await page.waitForFunction(() => !document.querySelector('#branch-dialog')?.open);

  // 分支取消：不发请求，重新打开时表单回到运行原值（不保留被丢弃的编辑）。
  await page.click('#run-more-btn');
  await page.click('#branch-btn');
  await page.waitForSelector('#branch-dialog[open]', { timeout: 5_000 });
  await page.fill('#branch-prompt', '不会提交的修改');
  await page.click('#branch-cancel');
  await page.waitForFunction(() => !document.querySelector('#branch-dialog')?.open);
  assert.equal(branchPosts, 1);
  await page.click('#run-more-btn');
  await page.click('#branch-btn');
  await page.waitForSelector('#branch-dialog[open]', { timeout: 5_000 });
  assert.equal(await page.locator('#branch-prompt').inputValue(), '原始指令');
  await page.click('#branch-cancel');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：可靠性——恢复继续失败保留恢复条，忽略取消不发请求（P1 行为覆盖）', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-recfail-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const core = minimalCore(dir, null);
  const token = 'e2e-recfail-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));

  let postCalls = 0;
  let deleteCalls = 0;
  await page.route(/\/api\/recovery$/, (route) =>
    route.fulfill({
      status: 200,
      json: {
        entries: [
          {
            runId: 'run_recfail1',
            counts: { reuse: 1, pending: 1, interrupted: 0, failed: 0 },
            needsConfirmation: false,
          },
        ],
      },
    }),
  );
  await page.route(/\/api\/recovery\/run_recfail1$/, (route) => {
    if (route.request().method() === 'POST') {
      postCalls += 1;
      return route.fulfill({ status: 500, json: { error: '恢复没有成功（模拟）', code: 'internal' } });
    }
    if (route.request().method() === 'DELETE') {
      deleteCalls += 1;
      return route.fulfill({ status: 200, json: { ok: true } });
    }
    return route.continue();
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#recovery-bar:not([hidden])', { timeout: 10_000 });
  await page.click('#recovery-apply');
  await page.waitForFunction(
    () => [...document.querySelectorAll('.toast')].some((n) => n.textContent.includes('恢复没有成功')),
    null,
    { timeout: 5_000 },
  );
  assert.equal(postCalls, 1);
  await page.waitForFunction(() => document.getElementById('recovery-apply')?.disabled === false, null, {
    timeout: 5_000,
  });
  assert.equal(await page.locator('#recovery-drop').isDisabled(), false, '失败后忽略按钮恢复');
  assert.equal(await page.locator('#recovery-bar').isVisible(), true, '失败后恢复条保留');

  // 忽略的取消路径：只开确认框，不真正发 DELETE。
  await page.click('#recovery-drop');
  await page.waitForSelector('#confirm-dialog[open]', { timeout: 5_000 });
  await page.click('#confirm-cancel');
  await page.waitForFunction(() => !document.querySelector('#confirm-dialog')?.open);
  assert.equal(deleteCalls, 0);
  assert.equal(await page.locator('#recovery-bar').isVisible(), true);

  // 切到自动化总览再回来：恢复条由同一份状态渲染，不因视图切换丢失。
  await clickRail(page, '#nav-triggers');
  await page.waitForSelector('#automation-drawer:not([hidden])', { timeout: 5_000 });
  await page.click('#nav-sessions');
  await page.waitForFunction(() => document.body.dataset.view === 'sessions');
  assert.equal(await page.locator('#recovery-bar').isVisible(), true);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：Harness 详情——保存失败保留输入，密钥失败不误标已配置（P1 行为覆盖）', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-hdfail-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const harness = {
    id: 'workbuddy',
    name: 'WorkBuddy',
    monogram: 'WB',
    detected: true,
    probeOk: true,
    version: '1.0.0',
    custom: false,
    enabled: true,
    model: '',
    modelApplies: true,
    baseUrl: '',
    baseUrlEnv: '',
    baseUrlVia: '',
    command: 'workbuddy',
    resolvedCommand: 'workbuddy',
    commandTemplate: 'workbuddy',
    args: ['--prompt', '{prompt}'],
    argTemplate: ['--prompt', '{prompt}'],
    timeoutMs: 300000,
    authStatus: 'missing',
    auth: { mode: 'env', envKeys: ['WORKBUDDY_KEY'], hint: '' },
    bridgeApplies: false,
  };
  let secretValue = false;
  const core = minimalCore(dir, null, {
    config: {
      listHarnessesAsync: async () => [harness],
      findHarness: (id) => (id === harness.id ? harness : null),
      secretsSummary: () => ({ WORKBUDDY_KEY: Boolean(secretValue) }),
    },
  });
  const token = 'e2e-hdfail-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));

  await page.route(/\/api\/harnesses\/workbuddy\/capabilities$/, (route) =>
    route.fulfill({
      status: 200,
      json: { capabilities: { entries: {}, summary: {}, source: 'preset' }, error: '' },
    }),
  );
  await page.route(/\/api\/harnesses\/workbuddy\/models(?:\?.*)?$/, (route) =>
    route.fulfill({ status: 200, json: { models: [], source: 'unavailable', reason: 'no_models' } }),
  );
  let patchFails = true;
  let patchCount = 0;
  let patchBody = null;
  await page.route(/\/api\/harnesses\/workbuddy$/, async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    patchCount += 1;
    patchBody = route.request().postDataJSON();
    if (patchFails) {
      return route.fulfill({ status: 500, json: { error: '保存启动项失败（模拟）', code: 'internal' } });
    }
    await new Promise((resolve) => setTimeout(resolve, 160));
    Object.assign(harness, {
      command: patchBody.command,
      commandTemplate: patchBody.command,
      resolvedCommand: patchBody.command,
    });
    return route.fulfill({ status: 200, json: { harness: null } });
  });
  let secretFails = true;
  await page.route(/\/api\/secrets$/, (route) => {
    if (route.request().method() !== 'PATCH') return route.continue();
    if (secretFails) {
      return route.fulfill({ status: 500, json: { error: '密钥保存失败（模拟）', code: 'internal' } });
    }
    secretValue = true;
    return route.fulfill({ status: 200, json: { secrets: { WORKBUDDY_KEY: true } } });
  });

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await openHarnessPicker(page);
  await page.waitForSelector('#harness-list .harness[data-id="workbuddy"] .harness-main', {
    timeout: 10_000,
  });
  await page.click('#harness-list .harness[data-id="workbuddy"] .harness-main');
  await page.waitForSelector('#harness-dialog[open]', { timeout: 5_000 });
  await page.click('#hd-adv summary');
  await page.waitForSelector('#hd-command', { state: 'visible', timeout: 5_000 });

  // 保存失败：错误显示在详情里、按钮恢复、输入未被清掉；成功后能保存。
  await page.fill('#hd-command', 'workbuddy-next');
  await page.click('#hd-save');
  await page.waitForFunction(
    () => (document.getElementById('hd-note')?.textContent || '').includes('保存启动项失败'),
    null,
    { timeout: 5_000 },
  );
  assert.equal(await page.locator('#hd-save').isDisabled(), false);
  assert.equal(await page.locator('#hd-command').inputValue(), 'workbuddy-next', '失败时保留用户输入');
  assert.equal(patchBody.command, 'workbuddy-next');
  patchFails = false;
  patchCount = 0;
  await page.click('#hd-save');
  assert.equal(await page.locator('#hd-save').isDisabled(), true, '保存请求在途应禁用按钮');
  await page.evaluate(() => document.getElementById('hd-save')?.click());
  await page.waitForFunction(
    () => (document.getElementById('hd-note')?.textContent || '').includes('已保存。'),
    null,
    { timeout: 5_000 },
  );
  assert.equal(patchCount, 1, '在途时重复点击不能再发一次 PATCH');

  // 密钥保存失败：toast 报错、状态仍是未配置、按钮恢复。
  await page.waitForSelector('#hd-auth-group:not([hidden])', { timeout: 5_000 });
  await page.waitForSelector('.key-row', { timeout: 5_000 });
  await page.fill('.key-row input[type="password"]', 'sk-e2e-fail');
  await page.click('.key-actions button:not(.btn-quiet)');
  await page.waitForFunction(
    () => [...document.querySelectorAll('.toast')].some((n) => n.textContent.includes('密钥保存失败')),
    null,
    { timeout: 5_000 },
  );
  // 弹窗内触发的提示条必须随弹窗处于顶层且可见：此前 .toasts 留在 body 里，
  // 被模态遮罩与弹窗压在下面，界面上只看得到「未配置」却看不到失败原因。
  const modalToast = await page.evaluate(() => {
    const host = document.querySelector('.toasts');
    const toast = host?.querySelector('.toast:last-child');
    const dialog = document.querySelector('#harness-dialog');
    const inner = dialog?.querySelector('.sheet-inner');
    if (!host || !toast || !dialog?.open || !inner) return null;
    const foot = inner.querySelector('.sheet-foot')?.getBoundingClientRect();
    const r = toast.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return {
      insideDialog: host.parentElement === inner,
      beforeFooter: !foot || r.bottom <= foot.top + 1,
      hitOk: hit === toast || toast.contains(hit),
    };
  });
  assert.deepEqual(
    modalToast,
    { insideDialog: true, beforeFooter: true, hitOk: true },
    '弹窗内报错提示条应嵌在弹窗页脚上方并能被点到',
  );
  assert.equal(await page.locator('.key-row .key-state').innerText(), '未配置');
  assert.equal(await page.locator('.key-actions button:not(.btn-quiet)').isDisabled(), false);
  secretFails = false;
  await page.click('.key-actions button:not(.btn-quiet)');
  await page.waitForFunction(
    () => document.querySelector('.key-row .key-state')?.textContent === '已配置',
    null,
    { timeout: 5_000 },
  );
  // Esc 关闭丢弃未保存的修改：重开详情仍是服务端最后一次保存的值。
  await page.fill('#hd-command', 'discard-me');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#harness-dialog')?.open);
  await openHarnessPicker(page);
  await page.click('#harness-list .harness[data-id="workbuddy"] .harness-main');
  await page.waitForSelector('#harness-dialog[open]', { timeout: 5_000 });
  if (!(await page.locator('#hd-adv').evaluate((el) => el.open))) {
    await page.click('#hd-adv summary');
  }
  await page.waitForSelector('#hd-command', { state: 'visible', timeout: 5_000 });
  assert.equal(await page.locator('#hd-command').inputValue(), 'workbuddy-next');
  await page.keyboard.press('Escape');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});
function r4Run(dir) {
  const baseAt = Date.parse('2026-12-10T00:00:00.000Z');
  return makeMinimalRun(dir, {
    outcome: 'partial',
    steps: [
      {
        id: 's1',
        taskId: 't1',
        harnessId: 'workbuddy',
        state: 'COMPLETED',
        label: '分析',
        attempt: 1,
        durationMs: 800,
        output: 'ok',
      },
      {
        id: 's2',
        taskId: 't2',
        harnessId: 'workbuddy',
        state: 'FAILED',
        label: '实现',
        attempt: 1,
        error: '命令失败',
        output: '',
      },
    ],
    graph: {
      tasks: [
        {
          id: 't1',
          title: '分析',
          status: 'COMPLETED',
          assignedHarness: 'workbuddy',
          dependencies: [],
          attempts: 1,
          artifacts: [],
        },
        {
          id: 't2',
          title: '实现',
          status: 'FAILED',
          assignedHarness: 'workbuddy',
          dependencies: ['t1'],
          attempts: 1,
          needsHuman: true,
          artifacts: [],
        },
      ],
      nodeMap: {},
      truncated: 0,
      ok: false,
      progress: {},
    },
    events: Array.from({ length: 30 }, (_, index) => ({
      seq: index + 1,
      at: new Date(baseAt + index * 1000).toISOString(),
      kind: 'step',
      id: `e${index + 1}`,
      name: `事件 ${index + 1}`,
      harnessId: 'workbuddy',
      state: 'RUNNING',
      reason: '',
    })),
  });
}

async function startR4Page(t, viewport, { desktop = false } = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-r4-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const core = minimalCore(dir, r4Run(dir), { workflows: seedTemplates(dir) });
  const token = 'e2e-r4-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const { browser, reason } = await launchBrowser();
  if (!browser) return { skip: reason };
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  if (desktop) {
    await page.route(/\/api\/detect$/, (route) => route.fulfill({ status: 200, json: { harnesses: [] } }));
    await page.addInitScript(() => {
      window.icolinkDesktop = {
        minimize: () => {},
        toggleMaximize: () => {},
        close: () => {},
        ready: () => {},
        onMaximizedChange: () => () => {},
        pickDirectory: async () => null,
      };
    });
  }
  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector(desktop ? '#win-controls:not([hidden])' : '#nav-sessions', {
    state: desktop ? 'visible' : 'attached',
    timeout: 10_000,
  });
  return { page, errors };
}

test('UI 冒烟：布局回归——窄屏触发器/工作流侧栏入口与设置目录跳转（r4）', async (t) => {
  const ready = await startR4Page(t, { width: 390, height: 844 });
  if (ready.skip) {
    skipWithoutBrowser(t, ready.skip);
    return;
  }
  const { page: narrow, errors: narrowErrors } = ready;
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  await narrow.evaluate(() => document.querySelector('#nav-triggers')?.click());
  await narrow.waitForSelector('#automation-drawer:not([hidden])', { timeout: 5_000 });
  await narrow.waitForSelector('#trg-form', { timeout: 5_000 });
  await wait(280);
  const trigMenu = await narrow.evaluate(() => {
    const drawer = document.getElementById('automation-drawer').getBoundingClientRect();
    const btn = document.getElementById('automation-close');
    const r = btn.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return {
      width: Math.round(drawer.width),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      visible: r.width > 0 && getComputedStyle(btn).display !== 'none',
      hitOk: hit === btn || btn.contains(hit),
    };
  });
  assert.equal(trigMenu.width, 390, '390 窄屏自动化总览抽屉全宽');
  assert.ok(trigMenu.overflow <= 1, '窄屏抽屉无横向溢出');
  assert.deepEqual(
    { visible: trigMenu.visible, hitOk: trigMenu.hitOk },
    { visible: true, hitOk: true },
    '窄屏自动化总览抽屉要露出关闭入口',
  );
  await narrow.click('#automation-close');
  await wait(220);
  await narrow.waitForFunction(() => document.getElementById('automation-drawer')?.hidden === true);
  // 窄屏下右侧工作台入口可达：回到会话视图 → 切到画布页签 → 模板按钮可见可点 → 打开右栏模板抽屉。
  await narrow.evaluate(() => document.querySelector('#nav-sessions')?.click());
  await narrow.waitForFunction(() => document.body.dataset.view === 'sessions');
  await narrow.evaluate(() => document.querySelector('#wb-tab-graph')?.click());
  await narrow.waitForFunction(() => document.getElementById('graph-pane')?.offsetParent !== null);
  await wait(280);
  // 清掉早先触发器 500 的提示条，避免它恰好盖住右上角按钮（提示条行为由其它用例覆盖）。
  await narrow.evaluate(() => document.querySelector('.toasts')?.replaceChildren());
  const wfMenu = await narrow.evaluate(() => {
    const btn = document.getElementById('wb-more-btn');
    const r = btn.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return {
      visible: r.width > 0 && getComputedStyle(btn).display !== 'none',
      hitOk: hit === btn || btn.contains(hit),
      hit: hit ? hit.id || hit.className || hit.tagName : '',
      rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
    };
  });
  assert.equal(
    wfMenu.visible && wfMenu.hitOk,
    true,
    `窄屏右侧工作台要露出「⋯」入口：${JSON.stringify(wfMenu)}`,
  );
  await narrow.evaluate(() => document.getElementById('wb-more-btn')?.click());
  await narrow.waitForSelector('#wb-more-menu:not([hidden])', { timeout: 5_000 });
  await narrow.evaluate(() => document.getElementById('wb-library-item')?.click());
  await narrow.waitForFunction(
    () => document.getElementById('graph-pane')?.classList.contains('is-library-open'),
    null,
    { timeout: 10_000 },
  );
  assert.equal(await narrow.locator('#side-workflows').isVisible(), true, '窄屏模板库在右侧抽屉展开');
  await narrow.click('#wb-library-close');
  await narrow.waitForFunction(
    () => !document.getElementById('graph-pane')?.classList.contains('is-library-open'),
  );
  await narrow.evaluate(() => document.querySelector('#wb-tab-chat')?.click());
  await wait(200);

  // 窄屏设置目录换行成三行后，点目录跳转仍要把分类标题停在吸顶导航下方。
  await narrow.setViewportSize({ width: 360, height: 800 });
  await narrow.evaluate(() => document.querySelector('#open-settings')?.click());
  await narrow.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  await wait(320);
  const jumps = await narrow.evaluate(async () => {
    const nav = document.querySelector('#settings-nav');
    const body = document.querySelector('#settings-dialog .sheet-body');
    const out = [];
    for (const btn of [...nav.querySelectorAll('[data-settings-jump]')]) {
      if (btn.hidden) continue;
      btn.click();
      await new Promise((r) => setTimeout(r, 900));
      const target = document.getElementById(btn.dataset.settingsJump);
      if (!target) continue;
      const navR = nav.getBoundingClientRect();
      const tR = target.getBoundingClientRect();
      out.push({
        id: target.id,
        cleared: tR.top >= navR.bottom - 2,
        atBottom: Math.ceil(body.scrollTop + body.clientHeight) >= body.scrollHeight - 1,
        active: nav.querySelector('.settings-nav-btn.is-current')?.dataset.settingsJump,
      });
    }
    return out;
  });
  assert.ok(jumps.length >= 5, '设置目录应有可跳转分类');
  for (const row of jumps) {
    assert.ok(row.cleared || row.atBottom, `分类标题被吸顶目录压住：${JSON.stringify(row)}`);
    assert.equal(row.active, row.id, `跳转后当前分类高亮应同步：${JSON.stringify(row)}`);
  }
  assert.deepEqual(narrowErrors, [], '窄屏页面不应有未捕获异常');
});

test('UI 冒烟：布局回归——960 桌面工作流工具条、运行舞台与提示条让位（r4）', async (t) => {
  const ready = await startR4Page(t, { width: 960, height: 620 }, { desktop: true });
  if (ready.skip) {
    skipWithoutBrowser(t, ready.skip);
    return;
  }
  const { page: desk, errors: deskErrors } = ready;
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  // 960 桌面默认折叠右栏：展开右侧工作台 → 模板库选模板 → 高级编辑工具条不溢出。
  await desk.evaluate(() => document.getElementById('wb-toggle-canvas')?.click());
  await desk.waitForFunction(
    () => !document.querySelector('.main')?.classList.contains('is-graph-collapsed'),
  );
  await openWorkflowLibrary(desk);
  await desk.evaluate(() => document.querySelector('.wf-template')?.click());
  await desk.waitForFunction(() => document.getElementById('graph-pane')?.dataset.mode === 'edit', null, {
    timeout: 10_000,
  });
  await desk.waitForSelector('.wf-node', { timeout: 10_000 });
  await openAdvancedEditor(desk);
  await wait(320);
  const toolbarFit = await desk.evaluate(() => {
    const main = document.querySelector('.wf-main').getBoundingClientRect();
    const toolbar = document.querySelector('.wf-toolbar');
    const outside = [
      '#wf-search',
      '#wf-grid',
      '#wf-layout',
      '#wf-zoom-out',
      '#wf-zoom-in',
      '#wf-fit',
      '#wf-fit-selection',
      '#wf-inspector-toggle',
    ]
      .map((sel) => document.querySelector(sel))
      .filter((el) => el && getComputedStyle(el).display !== 'none')
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.left < main.left - 1 || r.right > main.right + 1;
      }).length;
    return { outside, overflow: toolbar.scrollWidth - toolbar.clientWidth };
  });
  assert.deepEqual(
    toolbarFit,
    { outside: 0, overflow: 0 },
    '工作流工具条在 960px 桌面窗口不应溢出到检查器上',
  );

  // 收起右栏回到运行舞台：检查 960×620 下舞台滚动与输入区位置。
  await desk.evaluate(() => document.getElementById('wb-toggle-canvas')?.click());
  await desk.waitForFunction(() => document.querySelector('.main')?.classList.contains('is-graph-collapsed'));
  await desk.waitForSelector('#history-list .history', { timeout: 10_000 });
  await desk.evaluate(() => document.querySelector('#history-list .history')?.click());
  await desk.waitForSelector('#run-overview:not([hidden])', { timeout: 10_000 }).catch(() => {});
  await wait(320);
  const stageLayout = await desk.evaluate(() => {
    const stage = document.querySelector('.stage');
    const composer = document.querySelector('.composer').getBoundingClientRect();
    const sr = stage.getBoundingClientRect();
    const prompt = document.getElementById('prompt');
    const pr = prompt.getBoundingClientRect();
    const hit = document.elementFromPoint(pr.left + pr.width / 2, pr.top + pr.height / 2);
    return {
      scrollable: getComputedStyle(stage).overflowY === 'auto',
      stageBottom: Math.round(sr.bottom),
      composerTop: Math.round(composer.top),
      promptHit: hit === prompt || prompt.contains(hit),
      canScroll: stage.scrollHeight > stage.clientHeight,
    };
  });
  assert.equal(stageLayout.scrollable, true, '运行舞台应自己承担纵向滚动');
  assert.ok(stageLayout.composerTop >= stageLayout.stageBottom - 1, '输入区应紧接舞台下沿，不和舞台内容重叠');
  assert.equal(stageLayout.promptHit, true, '输入框不能被溢出的事件列表盖住');
  assert.equal(stageLayout.canScroll, true, '这组夹具在 960×620 下应确实需要舞台滚动');

  // 运行视图页签已移除：任务明细折叠在概况里，不再通过切页签重置滚动。
  assert.equal(await desk.evaluate(() => document.querySelectorAll('[data-run-view]').length), 0);
  await desk.evaluate(() => {
    document.querySelector('.stage').scrollTop = 180;
    document.querySelector('#new-btn')?.click();
    document.querySelector('#new-session-item')?.click();
  });
  await wait(220);
  const afterNew = await desk.evaluate(() => ({
    scroll: document.querySelector('.stage').scrollTop,
    emptyHidden: document.getElementById('empty-state').hidden,
  }));
  assert.deepEqual(afterNew, { scroll: 0, emptyHidden: false }, '新建会话要把舞台滚回顶部并露出空状态');

  // 运行中顶栏变高时，提示条应让到工具栏下方而不是压住「停止 / 更多」。
  await desk.evaluate(() => document.querySelector('#history-list .history')?.click());
  await desk.waitForSelector('#run-overview:not([hidden])', { timeout: 10_000 }).catch(() => {});
  await wait(320);
  await desk.evaluate(() => {
    const progress = document.getElementById('run-progress');
    if (progress) {
      progress.textContent = '执行中 2 个节点 · 第 1 轮 · 后台还有 5 个在排队等待调度';
      progress.hidden = false;
    }
    const budget = document.getElementById('budget-strip');
    if (budget) {
      budget.innerHTML =
        '<span class="budget-chip">Token 已用 82%</span><span class="budget-chip">费用 已用 55%</span>';
      budget.hidden = false;
    }
  });
  await desk.evaluate(() => document.querySelector('#refresh-harness')?.click());
  await desk.waitForSelector('.toasts .toast', { timeout: 5_000 });
  await wait(280);
  const toastTop = await desk.evaluate(() => {
    const toolbar = document.querySelector('.toolbar').getBoundingClientRect();
    const toast = document.querySelector('.toast');
    const r = toast.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return {
      toolbarBottom: Math.round(toolbar.bottom),
      toastTop: Math.round(r.top),
      hitOk: hit === toast || toast.contains(hit),
    };
  });
  assert.ok(
    toastTop.toastTop >= toastTop.toolbarBottom + 2 && toastTop.hitOk,
    `运行中提示条压住了工具栏：${JSON.stringify(toastTop)}`,
  );
  assert.deepEqual(deskErrors, [], '桌面窗口页面不应有未捕获异常');
});

/* r5 使用指南：每一步框出讲到的位置（高亮框 + 四周蒙版虚化），卡片按剩余空间换边；
   找不到可见目标时退回居中卡片。下面用真实命中几何核对，不依赖截图。 */
function tourSnapshot(page, selector) {
  return page.evaluate((sel) => {
    const rect = (node) => {
      if (!node) return null;
      const box = node.getBoundingClientRect();
      return {
        left: box.left,
        top: box.top,
        right: box.right,
        bottom: box.bottom,
        width: box.width,
        height: box.height,
      };
    };
    const dialog = document.querySelector('#help-dialog');
    const spot = dialog?.querySelector('.tour-spot');
    const arrow = dialog?.querySelector('.tour-arrow');
    return {
      open: Boolean(dialog?.open),
      hasSpot: Boolean(dialog?.classList.contains('has-spot')),
      place: dialog?.dataset.tourPlace || '',
      step: Number(dialog?.querySelector('.tour-step:not([hidden])')?.dataset.tourStep || 0),
      card: rect(dialog?.querySelector('.tour-inner')),
      spot: spot && getComputedStyle(spot).display !== 'none' ? rect(spot) : null,
      target: sel ? rect(document.querySelector(sel)) : null,
      arrow: arrow && !arrow.hidden ? rect(arrow) : null,
      vw: window.innerWidth,
      vh: window.innerHeight,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  }, selector);
}
function assertTourInside(state, label) {
  assert.ok(state.card, `${label}：应有卡片`);
  assert.ok(
    state.card.left >= -1 &&
      state.card.top >= -1 &&
      state.card.right <= state.vw + 1 &&
      state.card.bottom <= state.vh + 1,
    `${label}：卡片不应越出视口：${JSON.stringify(state.card)}`,
  );
  assert.ok(state.overflow <= 1, `${label}：页面不应横向溢出：${state.overflow}`);
}
function assertTourFramed(state, label) {
  const { spot, target } = state;
  assert.ok(spot && target, `${label}：应有高亮框和目标`);
  assert.ok(
    spot.left >= target.left - 9.5 &&
      spot.top >= target.top - 9.5 &&
      spot.right <= target.right + 9.5 &&
      spot.bottom <= target.bottom + 9.5,
    `${label}：高亮框应只比目标外扩一圈：${JSON.stringify({ spot, target })}`,
  );
  const coverX = Math.max(0, Math.min(spot.right, target.right) - Math.max(spot.left, target.left));
  const coverY = Math.max(0, Math.min(spot.bottom, target.bottom) - Math.max(spot.top, target.top));
  assert.ok(
    coverX * coverY >= target.width * target.height * 0.96,
    `${label}：高亮框要完整圈住目标：${JSON.stringify({ spot, target })}`,
  );
}
function assertTourApart(state, label) {
  const { card, spot } = state;
  const apart =
    card.right <= spot.left + 1 ||
    card.left >= spot.right - 1 ||
    card.bottom <= spot.top + 1 ||
    card.top >= spot.bottom - 1;
  assert.ok(apart, `${label}：卡片不应盖住高亮框：${JSON.stringify({ card, spot })}`);
}
async function checkDesktopGuideSpot(page) {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  await page.keyboard.press('F1');
  await page.waitForSelector('#help-dialog[open]', { timeout: 5_000 });
  await wait(80);
  for (let index = 0; index < 6; index += 1) await page.click('#tour-next');
  await wait(80);
  const state = await tourSnapshot(page, '#open-settings');
  assert.equal(state.step, 7);
  assert.equal(state.hasSpot, true);
  assert.equal(state.place, 'right');
  assertTourInside(state, '960 桌面第 7 步');
  assertTourFramed(state, '960 桌面第 7 步');
  assertTourApart(state, '960 桌面第 7 步');
  const controls = await page.evaluate(() => {
    const node = document.querySelector('#win-controls');
    const box = node.getBoundingClientRect();
    return { hidden: node.hidden, left: box.left, top: box.top, right: box.right, bottom: box.bottom };
  });
  const { card } = state;
  const covers =
    !controls.hidden &&
    controls.right > 0 &&
    card.right > controls.left + 1 &&
    card.left < controls.right - 1 &&
    card.bottom > controls.top + 1 &&
    card.top < controls.bottom - 1;
  assert.equal(covers, false, `960 桌面第 7 步卡片不应压住窗口按钮：${JSON.stringify({ card, controls })}`);
  await page.keyboard.press('Escape');
}

test('UI 冒烟：使用指南框出当前步对应的位置，卡片就近换边且不越界（r5）', async (t) => {
  const ready = await startR4Page(t, { width: 1440, height: 900 });
  if (ready.skip) {
    skipWithoutBrowser(t, ready.skip);
    return;
  }
  const { page, errors } = ready;
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const openTour = async () => {
    await page.keyboard.press('F1');
    await page.waitForSelector('#help-dialog[open]', { timeout: 5_000 });
    await wait(80);
  };
  const closeTour = async () => {
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('#help-dialog')?.open);
    await wait(60);
  };

  // 欢迎步没有具体目标：卡片居中，只有整屏蒙版。
  await clickRail(page, '#open-help');
  await page.waitForSelector('#help-dialog[open]', { timeout: 5_000 });
  await wait(80);
  let state = await tourSnapshot(page, null);
  assert.equal(state.step, 1);
  assert.equal(state.hasSpot, false, '欢迎步不框目标');
  assert.equal(state.place, '');
  assert.equal(state.spot, null);
  assert.equal(state.arrow, null);
  assertTourInside(state, '欢迎步');
  assert.ok(Math.abs((state.card.left + state.card.right) / 2 - state.vw / 2) <= 1, '欢迎步卡片应居中');

  // 第 2 步「三个词」：框住左侧图标栏，卡片摆到右侧。
  await page.click('#tour-next');
  await wait(80);
  state = await tourSnapshot(page, '#side-sessions');
  assert.equal(state.step, 2);
  assert.equal(state.hasSpot, true);
  assert.equal(state.place, 'right', '第 2 步应把卡片摆在侧栏右边');
  assertTourInside(state, '第 2 步');
  assertTourFramed(state, '第 2 步');
  assertTourApart(state, '第 2 步');
  assert.ok(state.card.left >= state.spot.right, '第 2 步卡片应在高亮框右侧');
  assert.ok(
    state.arrow && state.arrow.left >= -1 && state.arrow.right <= state.vw + 1,
    '第 2 步应有落在视口内的指向箭头',
  );

  // 第 3 步「会话」：框住输入区，卡片摆到它上方。
  await page.click('#tour-next');
  await wait(80);
  state = await tourSnapshot(page, '#composer');
  assert.equal(state.step, 3);
  assert.equal(state.hasSpot, true);
  assert.equal(state.place, 'top', '第 3 步应把卡片摆在输入区上方');
  assertTourInside(state, '第 3 步');
  assertTourFramed(state, '第 3 步');
  assertTourApart(state, '第 3 步');
  assert.ok(state.card.bottom <= state.spot.top + 1, '第 3 步卡片应在输入区上方');

  // 第 5 步在会话页讲工作流：框出侧栏顶部「+」（空白流程 / 从模板开始统一入口）。
  await page.click('#tour-next');
  await page.click('#tour-next');
  await wait(80);
  state = await tourSnapshot(page, '#new-btn');
  assert.equal(state.step, 5);
  assert.equal(state.hasSpot, true, '会话页讲工作流时框出侧栏顶部 + 入口');
  assert.equal(state.place, 'bottom');
  assertTourInside(state, '第 5 步（会话页 + 流程入口）');
  assertTourFramed(state, '第 5 步（会话页 + 流程入口）');
  assertTourApart(state, '第 5 步（会话页 + 流程入口）');

  // 第 7 步「设置」：框住品牌行的设置齿轮。
  await page.click('#tour-next');
  await page.click('#tour-next');
  await wait(80);
  state = await tourSnapshot(page, '#open-settings');
  assert.equal(state.step, 7);
  assert.equal(state.hasSpot, true);
  assert.equal(state.place, 'right');
  assertTourInside(state, '第 7 步');
  assertTourFramed(state, '第 7 步');
  assertTourApart(state, '第 7 步');

  // 第 11 步（最后一步）内嵌快速开始：面板本身就是卡片，退回居中；蒙版不能挡住卡片里的按钮。
  for (let index = 0; index < 4; index += 1) await page.click('#tour-next');
  await wait(80);
  state = await tourSnapshot(page, null);
  assert.equal(state.step, 11);
  assert.equal(state.hasSpot, false, '快速开始步不框外面');
  assertTourInside(state, '第 11 步');
  assert.ok(Math.abs((state.card.left + state.card.right) / 2 - state.vw / 2) <= 1, '第 11 步卡片应居中');
  await page.locator('#tour-apply').scrollIntoViewIfNeeded();
  const applyHit = await page.evaluate(() => {
    const button = document.querySelector('#tour-apply');
    const box = button.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return hit === button || button.contains(hit);
  });
  assert.equal(applyHit, true, '卡片要压在蒙版之上，按钮能直接点到');

  // 关闭再打开：清掉上一步的高亮，回到居中的欢迎步。
  await closeTour();
  assert.equal(
    await page.evaluate(() => document.querySelector('#help-dialog').classList.contains('has-spot')),
    false,
    '关闭后应清掉高亮状态',
  );
  await openTour();
  state = await tourSnapshot(page, null);
  assert.equal(state.step, 1);
  assert.equal(state.hasSpot, false);
  assertTourInside(state, '重新打开');
  await closeTour();

  // 右侧工作台编辑态：第 5 步框住真实画布工具条，卡片换到它下方；第 10 步回到居中。
  await pickWorkflowTemplate(page, '并行');
  await wait(280);
  await openTour();
  for (let index = 0; index < 4; index += 1) await page.click('#tour-next');
  await wait(80);
  state = await tourSnapshot(page, '.wf-toolbar');
  assert.equal(state.step, 5);
  assert.equal(state.hasSpot, true, '编辑态应框住画布工具条');
  assert.equal(state.place, 'bottom');
  assertTourInside(state, '第 5 步（编辑态）');
  assertTourFramed(state, '第 5 步（编辑态）');
  assertTourApart(state, '第 5 步（编辑态）');
  assert.ok(state.card.top >= state.spot.bottom, '编辑态第 5 步卡片应在工具条下方');
  for (let index = 0; index < 5; index += 1) await page.click('#tour-next');
  await wait(80);
  state = await tourSnapshot(page, null);
  assert.equal(state.step, 10);
  assert.equal(state.hasSpot, false, '收尾步不框目标');
  assertTourInside(state, '第 10 步');
  assert.ok(Math.abs((state.card.left + state.card.right) / 2 - state.vw / 2) <= 1, '第 10 步卡片应居中');
  await closeTour();

  // 触发器页：第 6 步框住页头动作，卡片换到它下方。
  await clickRail(page, '#nav-triggers');
  await page.waitForSelector('#trg-form', { timeout: 5_000 });
  await wait(260);
  await openTour();
  for (let index = 0; index < 5; index += 1) await page.click('#tour-next');
  await wait(80);
  state = await tourSnapshot(page, '.automation-toolbar');
  assert.equal(state.step, 6);
  assert.equal(state.hasSpot, true, '自动化总览抽屉应框住抽屉工具条');
  assert.equal(state.place, 'bottom');
  assertTourInside(state, '第 6 步（触发器页）');
  assertTourFramed(state, '第 6 步（触发器页）');
  assertTourApart(state, '第 6 步（触发器页）');
  await closeTour();

  // 窄屏：侧栏收起后第 2 步改框输入区，卡片跟着换到上方；缩到 320 也不越界。
  await page.click('#nav-sessions');
  await page.waitForSelector('#composer', { state: 'visible', timeout: 5_000 });
  await wait(240);
  await openTour();
  await page.click('#tour-next');
  await wait(80);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(
    () => document.querySelector('.window')?.classList.contains('is-sidebar-collapsed'),
    null,
    { timeout: 3_000 },
  );
  await wait(360);
  state = await tourSnapshot(page, '#composer');
  assert.equal(state.step, 2);
  assert.equal(state.hasSpot, true, '窄屏侧栏收起后第 2 步改框输入区');
  assert.equal(state.place, 'top');
  assertTourInside(state, '390 第 2 步');
  assertTourFramed(state, '390 第 2 步');
  assertTourApart(state, '390 第 2 步');

  await page.setViewportSize({ width: 320, height: 640 });
  await wait(120);
  await page.click('#tour-next');
  await wait(140);
  state = await tourSnapshot(page, '#composer');
  assert.equal(state.step, 3);
  assert.equal(state.hasSpot, true);
  assertTourInside(state, '320 第 3 步');
  assertTourFramed(state, '320 第 3 步');
  assertTourApart(state, '320 第 3 步');
  assert.ok(state.card.width <= 297, `320 下卡片不应宽过视口：${state.card.width}`);
  await closeTour();

  // 桌面无边框窗口 960×620：第 7 步的设置齿轮靠右摆时不能压到右上角窗口按钮。
  const desktop = await startR4Page(t, { width: 960, height: 620 }, { desktop: true });
  if (!desktop.skip) {
    await checkDesktopGuideSpot(desktop.page);
    assert.deepEqual(desktop.errors, [], '桌面窗口指南不应有未捕获异常');
  }

  assert.deepEqual(errors, [], '指南页面不应有未捕获异常');
});

test('UI 冒烟：未检测到的 Harness 可在详情页选择安装目录并保存', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-dirpick-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const missingRoots = ['C://Users//example//AppData//Local//Programs//Codex'];
  const initial = {
    id: 'codex',
    name: 'Codex',
    monogram: 'CX',
    detected: false,
    probeOk: false,
    version: '',
    custom: false,
    enabled: false,
    model: '',
    modelApplies: false,
    modelViaFlag: false,
    baseUrl: '',
    baseUrlEnv: '',
    command: 'codex',
    resolvedCommand: null,
    commandTemplate: 'codex',
    args: ['exec', '{prompt}'],
    argTemplate: ['exec', '{prompt}'],
    timeoutMs: 300000,
    authMode: 'login',
    authStatus: 'unknown',
    authSource: '',
    auth: { mode: 'login', envKeys: ['OPENAI_API_KEY'] },
    needsKey: ['OPENAI_API_KEY'],
    loginAvailable: false,
    bridgeApplies: false,
    bridgeMode: 'auto',
    missingHint: `没有在这些位置找到安装：${missingRoots[0]}`,
    missingCode: 'harness_install_missing',
    missingRoots,
    installDir: '',
  };
  let current = { ...initial };
  const patches = [];
  const core = minimalCore(dir, null, {
    config: {
      listHarnessesAsync: async () => [current],
      findHarness: (id) => (id === current.id ? current : null),
      isCustom: () => false,
      updateOverride: (id, body) => {
        patches.push(body);
        if (typeof body.installDir === 'string' && body.installDir) {
          const chosen = body.installDir;
          current = {
            ...current,
            detected: true,
            probeOk: true,
            version: '1.2.3',
            installDir: chosen,
            installRoot: chosen,
            resolvedEntry: `${chosen}\\codex.exe`,
            resolvedCommand: `${chosen}\\codex.exe`,
            missingHint: '',
            missingCode: '',
            missingRoots: [],
          };
        }
        return {};
      },
      secretsSummary: () => ({ OPENAI_API_KEY: false }),
    },
  });
  const token = 'e2e-dirpick-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.route(/\/api\/harnesses\/codex\/capabilities(?:\?.*)?$/, (route) =>
    route.fulfill({
      status: 200,
      json: { capabilities: { entries: {}, summary: {}, source: 'preset' }, error: '' },
    }),
  );
  await page.route(/\/api\/harnesses\/codex\/models(?:\?.*)?$/, (route) =>
    route.fulfill({ status: 200, json: { models: [], source: 'none' } }),
  );

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  // 未安装的 Harness 默认折叠在「另有 N 个未安装 · 显示」入口里，先展开。
  await openHarnessPicker(page);
  await page.waitForSelector('#harness-more', { timeout: 10_000 });
  await page.click('#harness-more');
  await page.waitForSelector('#harness-list .harness[data-id="codex"] .harness-main', {
    timeout: 10_000,
  });
  await page.click('#harness-list .harness[data-id="codex"] .harness-main');
  await page.waitForSelector('#harness-dialog[open]', { timeout: 5_000 });
  // 未检测到：露出安装目录一行；浏览器里没有原生选择器，选择按钮隐藏。
  assert.equal(await page.locator('#hd-install-dir-field').isVisible(), true, '找不到安装时应露出安装目录');
  assert.equal(
    await page.locator('#hd-install-dir-pick').isVisible(),
    false,
    '浏览器里没有原生目录选择器，按钮应隐藏',
  );
  assert.match(await page.locator('#hd-install-dir-note').innerText(), /安装目录/);

  // 桌面壳：选择目录按钮出现，选中后把路径填进输入框，保存时随 PATCH 提交。
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#harness-dialog')?.open);
  await page.evaluate(() => {
    window.icolinkDesktop = { pickDirectory: async () => 'C://Tools//Codex' };
  });
  await openHarnessPicker(page);
  await page.click('#harness-list .harness[data-id="codex"] .harness-main');
  await page.waitForSelector('#harness-dialog[open]', { timeout: 5_000 });
  assert.equal(await page.locator('#hd-install-dir-pick').isVisible(), true, '桌面壳应显示选择目录按钮');
  await page.click('#hd-install-dir-pick');
  await page.waitForFunction(() => document.querySelector('#hd-install-dir')?.value === 'C://Tools//Codex');
  assert.match(await page.locator('#hd-note').innerText(), /点「保存」/);
  await page.click('#hd-save');
  await page.waitForFunction(() => document.querySelector('#hd-status')?.innerText.includes('可用'), null, {
    timeout: 5_000,
  });
  assert.ok(patches.length >= 1, '保存应发出 PATCH');
  assert.equal(patches[0].installDir, 'C://Tools//Codex');
  assert.equal(patches[0].command, 'codex');
  // 已检测到但保留着手选目录覆盖：字段仍可见以便清空恢复自动查找，但不再提供新的目录选择。
  assert.equal(await page.locator('#hd-install-dir-field').isVisible(), true);
  assert.match(await page.locator('#hd-install-dir-note').innerText(), /已指定安装目录/);
  assert.equal(await page.locator('#hd-install-dir-pick').isVisible(), false);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：扫描命中的 Harness 直接锁定为可用，不要求确认，也不露出手选安装目录', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-scandir-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scannedRoot = 'C://LenovoSoftstore//Install//WorkBuddy//versions//5.13.2';
  const current = {
    id: 'workbuddy',
    name: 'WorkBuddy',
    monogram: 'WB',
    // 扫描命中并校验通过后直接锁定：detected=true、probeOk=true、可勾选派活。
    detected: true,
    probeOk: true,
    version: '5.13.2',
    custom: false,
    enabled: true,
    model: '',
    modelApplies: false,
    modelViaFlag: false,
    baseUrl: '',
    baseUrlEnv: '',
    command: 'node.exe',
    resolvedCommand: 'node.exe',
    commandTemplate: 'node.exe',
    args: ['{entry}', '-p', '{prompt}'],
    argTemplate: ['{entry}', '-p', '{prompt}'],
    timeoutMs: 300000,
    authMode: 'login',
    authStatus: 'ready',
    authSource: 'config',
    auth: { mode: 'login', envKeys: [], hint: '' },
    needsKey: [],
    loginAvailable: false,
    bridgeApplies: false,
    bridgeMode: 'auto',
    installDir: '',
    installRoot: scannedRoot,
    resolvedRoot: scannedRoot,
    installSource: 'scan',
  };
  const core = minimalCore(dir, null, {
    config: {
      listHarnessesAsync: async () => [current],
      findHarness: (id) => (id === current.id ? current : null),
      isCustom: () => false,
      secretsSummary: () => ({}),
    },
  });
  const token = 'e2e-scandir-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.route(/\/api\/harnesses\/workbuddy\/capabilities(?:\?.*)?$/, (route) =>
    route.fulfill({
      status: 200,
      json: { capabilities: { entries: {}, summary: {}, source: 'preset' }, error: '' },
    }),
  );
  await page.route(/\/api\/harnesses\/workbuddy\/models(?:\?.*)?$/, (route) =>
    route.fulfill({ status: 200, json: { models: [], source: 'none' } }),
  );

  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await openHarnessPicker(page);
  await page.waitForSelector('#harness-list .harness[data-id="workbuddy"] .harness-main', {
    timeout: 10_000,
  });
  const meta = await page
    .locator('#harness-list .harness[data-id="workbuddy"] .harness-main')
    .getAttribute('title');
  assert.doesNotMatch(meta, /待确认|未安装/, '扫描命中直接视为已安装，不再显示待确认');
  assert.equal(
    await page.locator('#harness-list .harness[data-id="workbuddy"] input[type="checkbox"]').isEnabled(),
    true,
    '扫描命中锁定后可以勾选派活',
  );
  await page.click('#harness-list .harness[data-id="workbuddy"] .harness-main');
  await page.waitForSelector('#harness-dialog[open]', { timeout: 5_000 });
  assert.match(await page.locator('#hd-status').innerText(), /可用/, '直接显示可用');
  assert.equal(
    await page.locator('#hd-install-dir-field').isVisible(),
    false,
    '已找到安装时不开放手选安装目录',
  );
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：侧栏折叠收起为 0 宽（无图标栏残留），工具栏按钮可重新展开', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-fold-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const core = minimalCore(dir, null);
  const token = 'e2e-fold-0123456789abcdef';
  const server = await startServer({ core, token, port: 3000 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#hide-sidebar', { timeout: 10_000 });

  const snapshot = async () =>
    page.evaluate(() => {
      const sidebar = document.getElementById('sidebar');
      const sr = sidebar.getBoundingClientRect();
      const showBtn = document.getElementById('show-sidebar');
      const main = document.querySelector('.main').getBoundingClientRect();
      const win = document.getElementById('window').getBoundingClientRect();
      const rail = document.querySelector('.rail').getBoundingClientRect();
      return {
        collapsed: document.querySelector('.window').classList.contains('is-sidebar-collapsed'),
        sidebarWidth: Math.round(sr.width),
        railWidth: Math.round(rail.width),
        mainOffset: Math.round(main.left - win.left),
        showBtnVisible: !showBtn.hidden && showBtn.getBoundingClientRect().width > 0,
        newBtnVisible: document.getElementById('new-btn').getBoundingClientRect().width > 0,
        overflowX: document.documentElement.scrollWidth - window.innerWidth,
      };
    });

  const expanded = await snapshot();
  assert.equal(expanded.collapsed, false);
  assert.equal(expanded.railWidth, 44, '左侧图标栏固定 44px');
  assert.ok(expanded.sidebarWidth >= 240, `展开态侧栏应约 260px：${expanded.sidebarWidth}`);
  assert.ok(
    Math.abs(expanded.mainOffset - (expanded.railWidth + expanded.sidebarWidth)) <= 2,
    '主区紧贴侧栏右侧',
  );
  assert.equal(expanded.newBtnVisible, true);
  assert.equal(expanded.showBtnVisible, false, '展开态不显示工具栏展开按钮');

  await page.click('#hide-sidebar');
  await page.waitForFunction(() =>
    document.querySelector('.window')?.classList.contains('is-sidebar-collapsed'),
  );
  await page.waitForTimeout(280);
  const collapsed = await snapshot();
  assert.equal(collapsed.collapsed, true);
  assert.equal(collapsed.railWidth, 44, '折叠侧栏后图标栏保留');
  assert.ok(collapsed.sidebarWidth <= 1, `折叠后侧栏应收起：${collapsed.sidebarWidth}`);
  assert.ok(Math.abs(collapsed.mainOffset - collapsed.railWidth) <= 2, '折叠后主区紧贴图标栏右侧');
  assert.equal(collapsed.showBtnVisible, true, '折叠后工具栏显示展开侧栏按钮');
  assert.equal(await page.evaluate(() => localStorage.getItem('icolink.sidebar')), '1');

  await page.click('#show-sidebar');
  await page.waitForFunction(
    () => !document.querySelector('.window')?.classList.contains('is-sidebar-collapsed'),
  );
  await page.waitForTimeout(280);
  const reopened = await snapshot();
  assert.equal(reopened.collapsed, false);
  assert.ok(reopened.sidebarWidth >= 240, '点击工具栏按钮应恢复侧栏');
  assert.ok(
    Math.abs(reopened.mainOffset - (reopened.railWidth + reopened.sidebarWidth)) <= 2,
    '恢复后主区重新紧贴侧栏',
  );
  assert.equal(reopened.newBtnVisible, true);
  assert.equal(reopened.showBtnVisible, false);
  assert.ok(reopened.overflowX <= 1, '折叠/展开不应产生横向溢出');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：黑板标题与入口徽标按去重参与者计数，不按黑板条目数', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-people-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const at = Date.parse('2026-12-10T08:00:00.000Z');
  const step = (id, taskId, harnessId, round) => ({
    id,
    taskId,
    harnessId,
    state: 'COMPLETED',
    label: `第 ${round} 轮`,
    attempt: 1,
    round,
    durationMs: 100,
    output: 'ok',
  });
  const run = makeMinimalRun(dir, {
    id: 'run_people01',
    prompt: '黑板人数口径',
    mode: 'roundtable',
    harnessIds: ['workbuddy', 'dsh'],
    state: 'COMPLETED',
    rounds: 2,
    synthesize: true,
    createdAt: new Date(at).toISOString(),
    endedAt: new Date(at + 30_000).toISOString(),
    steps: [
      step('s1', 't1', 'workbuddy', 1),
      step('s2', 't2', 'dsh', 1),
      step('s3', 't3', 'workbuddy', 2),
      step('s4', 't4', 'dsh', 2),
    ],
    synthesis: {
      id: 'syn1',
      harnessId: 'workbuddy',
      name: 'WorkBuddy',
      state: 'COMPLETED',
      output: '汇总',
    },
  });
  const core = minimalCore(dir, run);
  const token = 'e2e-people-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const boardEntry = (stepId, harnessId, name, round, extra = {}) => ({
    stepId,
    harnessId,
    name,
    role: 'member',
    round,
    status: 'ok',
    excerpt: `${name} 第 ${round} 轮`,
    ...extra,
  });
  await page.route('**/api/runs/run_people01/board', (route) =>
    route.fulfill({
      status: 200,
      json: {
        board: {
          dir,
          entries: [
            boardEntry('s1', 'workbuddy', 'WorkBuddy', 1),
            boardEntry('s2', 'dsh', 'DeepSeek Harness', 1),
            boardEntry('s3', 'workbuddy', 'WorkBuddy', 2),
            boardEntry('s4', 'dsh', 'DeepSeek Harness', 2),
            boardEntry('syn1', 'workbuddy', 'WorkBuddy', 1, { role: 'synthesis', label: '汇总' }),
          ],
        },
      },
    }),
  );
  await page.goto('http://127.0.0.1:' + server.port + '/#t=' + token, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('#board-btn:not([hidden])', { timeout: 10_000 });
  assert.equal(await page.locator('#board-count').innerText(), '2', '工具栏徽标应与参与者数一致');
  assert.match(await page.locator('#run-subtitle').innerText(), /2 个参与者/, '抬头人数应一致');
  await page.click('#board-btn');
  await page.waitForSelector('#board-dialog[open]', { timeout: 5_000 });
  await page.waitForFunction(() => /个参与者/.test(document.getElementById('board-sub')?.textContent || ''));
  assert.equal(await page.locator('#board-sub').innerText(), '2 个参与者 · 已归档');
  assert.equal(await page.locator('#board-body .board-card').count(), 5, '黑板卡片仍应展示全部条目');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#board-dialog')?.open);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：工作流测试模式——模拟测试按钮打开结果面板、不启动真实运行（C-02）', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-c02-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { core } = fakeCore(dir);
  const created = core.workflows.create(
    normalizeTemplate({
      name: 'C02 模拟模板',
      expectedDeliverables: ['out.md'],
      defaults: { harnesses: ['workbuddy'] },
      graph: {
        tasks: [
          { id: 'a', kind: 'agent', title: '准备', description: '准备材料', expectedOutput: ['a.md'] },
          {
            id: 'b',
            kind: 'agent',
            title: '汇总',
            description: '汇总输出',
            dependencies: ['a'],
            expectedOutput: ['out.md'],
          },
        ],
      },
    }),
    { harnessIds: HARNESSES },
  );
  assert.equal(created.ok, true, created.error);
  const token = 'e2e-c02-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  let startedRuns = 0;
  await page.route(/\/api\/workflows\/wf_[a-z0-9]+\/run$/, (route) => {
    startedRuns += 1;
    return route.fulfill({ status: 500, json: { error: '不应启动正式运行', code: 'unexpected' } });
  });
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, {
    waitUntil: 'domcontentloaded',
  });
  await pickWorkflowTemplate(page, 'C02 模拟模板');
  assert.equal(await page.locator('.wf-node').count(), 2);
  await page.click('#wb-more-btn');
  await page.waitForSelector('#wb-more-menu:not([hidden])', { timeout: 5_000 });
  assert.equal(await page.locator('#wf-trial').isVisible(), true, '试运行按钮在 ⋯ 菜单里可达');
  await page.click('#wf-test');
  await page.waitForSelector('#wf-test-dialog[open]', { timeout: 10_000 });
  await page.waitForFunction(
    () => (document.getElementById('wf-test-sub')?.textContent || '').includes('模拟测试通过'),
    null,
    { timeout: 10_000 },
  );
  const body = await page.locator('#wf-test-body').innerText();
  assert.match(body, /仅模拟执行/);
  assert.match(body, /任务节点/);
  assert.match(body, /交付物对比/);
  assert.match(body, /满足 2\/2/);
  assert.equal(startedRuns, 0, '模拟测试不应调用正式运行接口');
  await page.click('#wf-test-close');
  await page.waitForFunction(() => !document.querySelector('#wf-test-dialog')?.open);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：C-03 用户确认入口——真实点击接受/修改/拒绝并刷新运行视图与统计', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-c03ui-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = makeMinimalRun(dir, {
    id: 'run_decide01',
    prompt: '确认入口测试',
    state: 'COMPLETED',
  });
  const core = minimalCore(dir, run);
  core.store.updateRun = (id, patch) => {
    if (id !== run.id) return null;
    Object.assign(run, patch);
    return run;
  };
  const token = 'e2e-c03ui-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('#run-overview:not([hidden])', { timeout: 10_000 });
  assert.equal(await page.locator('#decision-btn').isVisible(), true, '已完成正式运行应显示确认入口');
  assert.match(await page.locator('#ro-decision').innerText(), /尚未记录用户确认/);

  // 接受结论并附备注：提交后运行视图立即显示当前 userDecision。
  await page.click('#decision-btn');
  await page.waitForSelector('#decision-dialog[open]', { timeout: 5_000 });
  assert.match(await page.locator('#decision-current').innerText(), /尚未记录用户确认/);
  await page.fill('#decision-note', '第一版可用');
  await page.click('#decision-accept');
  await page.waitForFunction(() => !document.querySelector('#decision-dialog')?.open, null, {
    timeout: 5_000,
  });
  await page.waitForFunction(
    () => (document.getElementById('ro-decision')?.textContent || '').includes('已接受'),
    null,
    { timeout: 5_000 },
  );
  const acceptedText = await page.locator('#ro-decision').innerText();
  assert.match(acceptedText, /用户确认：已接受/);
  assert.match(acceptedText, /备注：第一版可用/);
  assert.match(acceptedText, /时间：/);
  assert.match(await page.locator('#decision-count').innerText(), /已接受/);
  assert.equal(run.userDecision.decision, 'accepted');
  assert.equal(run.userDecision.note, '第一版可用');

  // 需修改：覆盖旧决定，备注回填后修改。
  await page.click('#decision-btn');
  await page.waitForSelector('#decision-dialog[open]', { timeout: 5_000 });
  assert.equal(await page.locator('#decision-note').inputValue(), '第一版可用', '再次打开应回填备注');
  await page.fill('#decision-note', '第二段请改写');
  await page.click('#decision-modified');
  await page.waitForFunction(
    () => (document.getElementById('ro-decision')?.textContent || '').includes('需修改'),
    null,
    { timeout: 5_000 },
  );
  assert.match(await page.locator('#ro-decision').innerText(), /备注：第二段请改写/);
  assert.equal(run.userDecision.decision, 'modified');

  // 拒绝：清空备注后提交。
  await page.click('#decision-btn');
  await page.waitForSelector('#decision-dialog[open]', { timeout: 5_000 });
  await page.fill('#decision-note', '');
  await page.click('#decision-reject');
  await page.waitForFunction(
    () => (document.getElementById('ro-decision')?.textContent || '').includes('已拒绝'),
    null,
    { timeout: 5_000 },
  );
  assert.equal(run.userDecision.decision, 'rejected');

  // 统计页聚合计数读的是同一条 userDecision。
  await clickRail(page, '#stats-btn');
  await page.waitForSelector('#stats-dialog[open]', { timeout: 5_000 });
  await page.waitForFunction(
    () => (document.getElementById('stats-body')?.innerText || '').includes('拒绝 1'),
    null,
    { timeout: 10_000 },
  );
  assert.match(await page.locator('#stats-body').innerText(), /接受 0 · 修改 0 · 拒绝 1/);
  await page.click('#stats-done');
  await page.waitForFunction(() => !document.querySelector('#stats-dialog')?.open);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：复核独立性节点检查器/卡片回显 + 版本历史自动加载与按版本运行统计', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-ind-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new WorkflowStore(path.join(dir, 'workflows.json'));
  const created = store.create(
    normalizeTemplate({
      name: '独立性回归模板',
      description: '用于验证模板元数据摘要与复核独立性配置',
      domain: 'analysis',
      riskLevel: 'high',
      requiredCapabilities: ['tools'],
      expectedDeliverables: ['out.md'],
      reviewPolicy: { required: true, independence: 'different-provider', maxRevisions: 1 },
      defaults: { harnesses: ['workbuddy'] },
      graph: {
        tasks: [
          {
            id: 'a',
            kind: 'agent',
            title: '执行任务',
            description: '完成任务',
            assignedHarness: 'workbuddy',
          },
        ],
      },
    }),
    { harnessIds: HARNESSES },
  );
  assert.equal(created.ok, true, created.error);
  const workflowId = created.workflow.id;
  const updated = store.update(workflowId, { description: '更新后的元数据摘要' }, { harnessIds: HARNESSES });
  assert.equal(updated.ok, true, updated.error);
  store.create(
    normalizeTemplate({
      name: '另一份模板',
      defaults: { harnesses: ['workbuddy'] },
      graph: { tasks: [{ id: 'z', kind: 'agent', title: '占位', description: '占位任务' }] },
    }),
    { harnessIds: HARNESSES },
  );
  const runV1 = makeMinimalRun(dir, {
    id: 'run_indv0001',
    workflowId,
    workflowVersion: 1,
    workflowName: '独立性回归模板',
    state: 'COMPLETED',
  });
  const runV2 = makeMinimalRun(dir, {
    id: 'run_indv0002',
    workflowId,
    workflowVersion: 2,
    workflowName: '独立性回归模板',
    state: 'FAILED',
  });
  const core = minimalCore(dir, [runV1, runV2], { workflows: store });
  const token = 'e2e-indep-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await openWorkflowLibrary(page);
  await page.waitForSelector('#wf-templates .wf-template', { timeout: 10_000 });

  // C-01 模板列表展示元数据摘要与描述。
  const row = page.locator('#wf-templates .wf-template').filter({ hasText: '独立性回归模板' });
  const rowText = await row.innerText();
  assert.match(rowText, /领域：analysis/);
  assert.match(rowText, /风险：高/);
  assert.match(rowText, /能力：tools/);
  assert.match(rowText, /更新后的元数据摘要/);
  await row.click();
  await page.waitForFunction(() => document.getElementById('graph-pane')?.dataset.mode === 'edit', null, {
    timeout: 10_000,
  });
  await page.waitForSelector('.wf-node[data-id="a"]', { timeout: 10_000 });

  // C-04 版本历史从 ⋯ → 版本历史打开（无需先选节点），对比显示按版本运行统计与样本不足提示。
  await clickWorkflowMore(page, '#wb-history-btn');
  await page.waitForSelector('#wf-inspector .wf-history-row', { timeout: 10_000 });
  const historyText = await page.locator('#wf-inspector .wf-history').innerText();
  assert.match(historyText, /已保存模板自动加载版本历史/);
  assert.match(historyText, /v1/);
  assert.match(historyText, /v2/);
  const compareButton = page
    .locator('#wf-inspector .wf-history-row')
    .filter({ hasText: 'v1' })
    .getByRole('button', { name: '与当前版本对比' });
  await compareButton.click();
  await page.waitForSelector('#wf-inspector .wf-history-runs', { timeout: 10_000 });
  const runsText = await page.locator('#wf-inspector .wf-history-runs').innerText();
  assert.match(runsText, /按版本运行统计/);
  assert.match(runsText, /旧版本 v1：运行 1 次/);
  assert.match(runsText, /成功率 100%/);
  assert.match(runsText, /新版本 v2：运行 1 次/);
  assert.match(runsText, /成功率 0%/);
  assert.match(runsText, /样本不足/);

  // 节点卡片回显模板默认独立性；检查器有“跟随模板”默认项。
  assert.match(
    await page.locator('.wf-node[data-id="a"] .wf-node-independence').innerText(),
    /不同服务提供方/,
  );
  await openAdvancedEditor(page);
  if (await page.locator('#wf-inspector').isVisible()) {
    await page.click('#wf-inspector-toggle');
    await page.waitForFunction(() => document.getElementById('wf-inspector')?.hidden === true);
  }
  await page.locator('.wf-node[data-id="a"]').click();
  await page.waitForSelector('#wf-inspector .field:has-text("复核独立性") select', { timeout: 5_000 });
  const independenceSelect = page
    .locator('#wf-inspector .field')
    .filter({ hasText: '复核独立性' })
    .locator('select');
  assert.equal(await independenceSelect.inputValue(), '', '节点未显式设置时默认跟随模板');
  assert.match(await independenceSelect.innerText(), /跟随模板（不同服务提供方）/);
  await independenceSelect.selectOption('different-family');
  await page.waitForFunction(
    () =>
      (document.querySelector('.wf-node[data-id="a"] .wf-node-independence')?.textContent || '').includes(
        '不同模型家族',
      ),
    null,
    { timeout: 5_000 },
  );
  await clickWorkflowMore(page, '#wf-save');
  await page.waitForFunction(
    () => (document.getElementById('thread-system')?.innerText || '').includes('已保存模板'),
    null,
    {
      timeout: 10_000,
    },
  );
  const saved = store.get(workflowId);
  assert.equal(saved.reviewPolicy.independence, 'different-provider', '模板默认保持不变');
  assert.equal(saved.graph.tasks[0].reviewPolicy.independence, 'different-family', '节点显式设置优先');
  assert.equal(saved.graph.tasks[0].reviewPolicy.independenceExplicit, true);

  // 切换模板再切回来：保存后的显式设置能正确加载回显。
  await pickWorkflowTemplate(page, '另一份模板');
  await page.waitForSelector('.wf-node[data-id="z"]', { timeout: 10_000 });
  await pickWorkflowTemplate(page, '独立性回归模板');
  await page.waitForSelector('.wf-node[data-id="a"]', { timeout: 10_000 });
  assert.match(await page.locator('.wf-node[data-id="a"] .wf-node-independence').innerText(), /不同模型家族/);
  if (await page.locator('#wf-inspector').isVisible()) {
    await page.click('#wf-inspector-toggle');
    await page.waitForFunction(() => document.getElementById('wf-inspector')?.hidden === true);
  }
  await page.locator('.wf-node[data-id="a"]').click();
  await page.waitForFunction(
    () =>
      document.querySelector('#wf-inspector .field select') &&
      [...document.querySelectorAll('#wf-inspector .field')]
        .find((box) => box.textContent.includes('复核独立性'))
        ?.querySelector('select')?.value === 'different-family',
    null,
    { timeout: 5_000 },
  );
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：质量弹窗展示规则明细与任务复核 summary/criteria/issues/unverified 并可跳证据面板', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-qdet-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = makeMinimalRun(dir, {
    id: 'run_qdetail1',
    prompt: '质量明细测试',
    quality: {
      verdict: 'attention',
      summary: '需要留意的小问题',
      reasons: ['复核提出了修改意见'],
      ruleChecks: {
        checks: [
          { id: 'unreviewed_review', level: 'warn', taskId: 't1', detail: '任务 t1 有未验证项' },
          { id: 'empty_output', level: 'error', taskId: 't2', detail: '任务 t2 输出为空' },
        ],
      },
      modelReview: null,
    },
    graph: {
      tasks: [
        {
          id: 't1',
          title: '写报告',
          status: 'COMPLETED',
          assignedHarness: 'workbuddy',
          dependencies: [],
          attempts: 1,
          artifacts: [],
          reviews: [
            {
              revision: 1,
              status: 'REQUEST_CHANGES',
              reviewerId: 'dsh',
              reviewerHarnessId: 'dsh',
              policy: 'different-harness',
              independenceOk: true,
              summary: '仍缺少边界测试',
              criteria: [{ name: '边界条件', status: 'FAIL', reason: '未覆盖空输入' }],
              issues: [
                {
                  severity: 'high',
                  description: '缺少空输入测试',
                  suggestion: '补一条空输入测试',
                },
              ],
              unverified: ['外部接口超时行为'],
            },
          ],
        },
        {
          id: 't2',
          title: '旧任务',
          status: 'COMPLETED',
          assignedHarness: 'dsh',
          dependencies: [],
          attempts: 1,
          artifacts: [],
        },
      ],
      nodeMap: {},
      truncated: 0,
      ok: true,
      progress: {},
    },
  });
  const core = minimalCore(dir, run);
  const token = 'e2e-qdetail-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('#quality-btn:not([hidden])', { timeout: 10_000 });
  await page.click('#quality-btn');
  await page.waitForSelector('#quality-dialog[open]', { timeout: 5_000 });
  const body = await page.locator('#quality-body').innerText();
  assert.match(body, /规则检查明细（2）/);
  assert.match(body, /任务 t1 有未验证项/);
  assert.match(body, /任务 t2 输出为空/);
  assert.match(body, /任务复核明细/);
  assert.match(body, /仍缺少边界测试/);
  assert.match(body, /FAIL · 边界条件 · 未覆盖空输入/);
  assert.match(body, /\[high\] 缺少空输入测试 · 补一条空输入测试/);
  assert.match(body, /无法确认：外部接口超时行为/);
  // 内容区限高可滚动，旧记录缺字段不崩。
  const scrollInfo = await page
    .locator('#quality-body .quality-details-body')
    .first()
    .evaluate((el) => ({
      overflowY: getComputedStyle(el).overflowY,
      maxHeight: getComputedStyle(el).maxHeight,
    }));
  assert.equal(scrollInfo.overflowY, 'auto');
  assert.notEqual(scrollInfo.maxHeight, 'none');

  // 跳转到证据面板“任务与复核”页签，并在任务详情中显示复核摘要。
  await page.click('#quality-body .quality-evidence-link');
  await page.waitForSelector('#evidence-dialog[open]', { timeout: 5_000 });
  assert.equal(
    await page.locator('#evidence-tabs [data-evidence-tab="tasks"]').getAttribute('aria-pressed'),
    'true',
  );
  await page.locator('#evidence-list .task-row').filter({ hasText: 't1' }).click();
  await page.waitForSelector('#evidence-detail dl', { timeout: 5_000 });
  const detailText = await page.locator('#evidence-detail').innerText();
  assert.match(detailText, /复核摘要/);
  assert.match(detailText, /仍缺少边界测试/);
  assert.match(detailText, /FAIL · 边界条件 · 未覆盖空输入/);
  await page.click('#evidence-done');
  await page.waitForFunction(() => !document.querySelector('#evidence-dialog')?.open);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：C-02 模拟测试高级选项可配置失败/非法 JSON 安全报错，MCP 设置页说明工作流工具权限', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-c02adv-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { core } = fakeCore(dir);
  const created = core.workflows.create(
    normalizeTemplate({
      name: 'C02 高级选项模板',
      expectedDeliverables: ['out.md'],
      defaults: { harnesses: ['workbuddy'] },
      graph: {
        tasks: [
          { id: 'a', kind: 'agent', title: '准备', description: '准备材料', expectedOutput: ['a.md'] },
          {
            id: 'b',
            kind: 'agent',
            title: '汇总',
            description: '汇总输出',
            dependencies: ['a'],
            expectedOutput: ['out.md'],
          },
        ],
      },
    }),
    { harnessIds: HARNESSES },
  );
  assert.equal(created.ok, true, created.error);
  const token = 'e2e-c02adv-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  let testRequests = 0;
  page.on('request', (request) => {
    if (/\/api\/workflows\/wf_[a-z0-9]+\/test$/.test(request.url())) testRequests += 1;
  });
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await pickWorkflowTemplate(page, 'C02 高级选项模板');
  await page.waitForSelector('.wf-node[data-id="a"]', { timeout: 10_000 });
  // 默认空选项保持全成功，先打开对话框。
  await clickWorkflowMore(page, '#wf-test');
  await page.waitForSelector('#wf-test-dialog[open]', { timeout: 10_000 });
  await page.waitForFunction(
    () => (document.getElementById('wf-test-sub')?.textContent || '').includes('模拟测试通过'),
    null,
    { timeout: 10_000 },
  );
  const baselineRequests = testRequests;
  await page.click('#wf-test-adv summary');
  await page.fill('#wf-test-outcomes', '{bad json');
  await page.click('#wf-test-run');
  await page.waitForFunction(
    () => (document.getElementById('wf-test-sub')?.textContent || '').includes('测试失败'),
    null,
    { timeout: 5_000 },
  );
  assert.match(await page.locator('#wf-test-adv-error').innerText(), /不是合法 JSON/);
  assert.match(await page.locator('#wf-test-body').innerText(), /不是合法 JSON/);
  assert.equal(testRequests, baselineRequests, '非法 JSON 不应发测试请求');

  await page.fill('#wf-test-outcomes', '{"a":"fail"}');
  await page.fill('#wf-test-fail-task', 'b');
  await page.click('#wf-test-run');
  await page.waitForFunction(
    () => (document.getElementById('wf-test-sub')?.textContent || '').includes('模拟测试失败'),
    null,
    { timeout: 10_000 },
  );
  assert.equal(testRequests, baselineRequests + 1);
  const failedBody = await page.locator('#wf-test-body').innerText();
  assert.match(failedBody, /失败/);
  assert.match(failedBody, /模拟失败/);
  await page.click('#wf-test-close');
  await page.waitForFunction(() => !document.querySelector('#wf-test-dialog')?.open);

  await clickRail(page, '#open-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  await page.check('#set-advanced');
  await page.waitForSelector('#mcp-client-list li', { timeout: 10_000 });
  await page.fill('#set-search', 'mcp');
  await page.waitForSelector('#mcp-workflow-help', { timeout: 5_000 });
  const help = await page.locator('#mcp-workflow-help').innerText();
  assert.match(help, /icolink_workflows_list/);
  assert.match(help, /icolink_workflow_preview/);
  assert.match(help, /icolink_workflow_run/);
  assert.match(help, /workflow:read/);
  assert.match(help, /workflow:run/);
  assert.match(help, /留空 = 不允许任何工作流/);
  assert.match(help, /交集/);
  assert.match(help, /confirm: true/);
  assert.match(help, /旧客户端/);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

// eslint-disable-next-line max-lines-per-function -- P1-3 成本闭环端到端链路（设置/预检/项目/运行/工作空间）集中验证。
test('UI 冒烟：P1-3 成本闭环——设置页 Token/费用上限、运行前预检、项目累计与运行/工作空间展示', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-budget-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const dataDir = path.join(dir, '.icolink');
  fs.mkdirSync(dataDir, { recursive: true });
  const config = new ConfigStore(path.join(dataDir, 'config.json'), path.join(dataDir, 'capabilities.json'));
  config.updateSettings({
    workspaceRoots: [dir],
    sandbox: { mode: 'off' },
    budget: { policy: 'stop', limits: { maxTokens: 120000, maxCostUsd: 4.5 } },
  });
  const projects = new ProjectStore(path.join(dataDir, 'projects.json'), { globalRoots: () => [dir] });
  projects.ensureDefault();
  const projectUsage = new ProjectUsageStore(path.join(dataDir, 'project-usage.json'));
  const store = new Store(path.join(dataDir, 'sessions.json'));
  const workspaces = new WorkspaceStore(path.join(dataDir, 'workspaces'));
  const createdAt = new Date().toISOString();
  const run = store.createRun({
    prompt: '带累计的运行',
    mode: 'broadcast',
    projectId: 'prj_default0000',
    harnessIds: ['gemini'],
    cwd: dir,
    synthesize: false,
    rounds: 1,
  });
  store.updateRun(run.id, { state: 'RUNNING', startedAt: createdAt });
  const step = store.addStep(run.id, {
    harnessId: 'gemini',
    name: 'Gemini',
    monogram: 'GM',
    label: '输出',
    deliverable: true,
  });
  store.updateStep(run.id, step.id, { state: 'RUNNING', startedAt: createdAt });
  store.updateStep(run.id, step.id, {
    state: 'COMPLETED',
    reason: 'ok',
    durationMs: 5000,
    output: '完成',
    endedAt: createdAt,
  });
  store.updateRun(run.id, {
    state: 'COMPLETED',
    outcome: 'ok',
    startedAt: createdAt,
    endedAt: createdAt,
    budget: {
      policy: 'stop',
      limits: { maxTokens: 120000 },
      usage: [
        {
          key: 'maxTokens',
          label: 'Token 用量',
          unit: 'token',
          limit: 120000,
          used: 3000,
          source: 'measured',
          status: 'ok',
          note: 'Harness 回报的 token 用量',
          text: '3,000 / 120,000 token',
        },
      ],
      status: 'ok',
      unknown: ['maxCostUsd'],
      tokens: { value: 3000, source: 'measured', note: 'Harness 回报的 token 用量' },
      cost: { value: 0.2, source: 'measured', note: 'Harness 回报的费用' },
      steps: 1,
      elapsedMs: 5000,
    },
  });
  projectUsage.recordRun({
    runId: run.id,
    projectId: 'prj_default0000',
    at: Date.now(),
    tokens: { value: 3000, source: 'measured' },
    cost: { value: 0.2, source: 'measured' },
    durationMs: 5000,
    steps: 1,
  });
  const harnesses = {
    gemini: { id: 'gemini', name: 'Gemini', detected: true, streamFormat: 'plain', authStatus: 'ready' },
  };
  config.findHarness = (id) => harnesses[id] || null;
  config.listHarnessesAsync = async () => Object.values(harnesses);
  config.secretsSummary = () => ({});
  config.bridgeEndpoint = () => '';
  const core = {
    config,
    projects,
    store,
    projectUsage,
    workspaces,
    artifacts: { indexRun: async () => {}, list: () => [] },
    board: { snapshot: () => null },
    audit: { status: () => ({ writable: true, lastError: '' }), prune: () => {}, append: () => {} },
    orchestrator: {
      async start() {
        return run;
      },
      knowledgeOf: () => null,
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
    },
  };
  const token = 'e2e-budget-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#send-btn', { timeout: 10_000 });

  // 1) 设置页暴露 Token / 费用上限，能恢复并保存。
  await clickRail(page, '#open-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  await page.waitForSelector('#set-budget-tokens', { timeout: 5_000 });
  assert.equal(await page.inputValue('#set-budget-tokens'), '120000');
  assert.equal(await page.inputValue('#set-budget-cost'), '4.5');
  await page.fill('#set-budget-tokens', '200000');
  await page.fill('#set-budget-cost', '6.25');
  await page.click('#save-settings');
  await page.waitForFunction(() => !document.querySelector('#settings-dialog')?.open, null, {
    timeout: 5_000,
  });
  assert.equal(config.settings.budget.limits.maxTokens, 200000);
  assert.equal(config.settings.budget.limits.maxCostUsd, 6.25);
  await clickRail(page, '#open-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  assert.equal(await page.inputValue('#set-budget-tokens'), '200000');
  assert.equal(await page.inputValue('#set-budget-cost'), '6.25');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#settings-dialog')?.open);

  // 2) 发送前预检：上限、不可控提示、项目累计/剩余与历史参考声明。
  await page.waitForFunction(
    () => {
      const strip = document.getElementById('preflight-strip');
      return strip && strip.hidden === false && (strip.innerText || '').includes('200,000 token');
    },
    null,
    { timeout: 10_000 },
  );
  const preflightText = await page.locator('#preflight-strip').innerText();
  assert.match(preflightText, /预算上限/);
  assert.match(preflightText, /\$6\.2500/);
  assert.doesNotMatch(preflightText, /历史参考|usage 不可控/, '主界面只留一行预算提示，不堆胶囊');
  assert.ok(preflightText.length < 160, '主界面提示应保持一行极简');

  // R3：成本与预算 popover 已从输入区删除；主界面只留一行极简预算提示，
  // 完整明细仍保留在项目/工作空间预算面板与后端预检中（下方第 3/4 步覆盖）。
  assert.equal(await page.locator('#cost-btn').count(), 0, '输入区不再有成本/硬币按钮');
  assert.equal(await page.locator('#cost-popover').count(), 0, '成本 popover 已删除');
  assert.equal(await page.locator('#options-btn').count(), 0, '输入区不再有选项按钮');

  // 3) 项目默认预算保存/恢复 + 项目累计展示。
  await openProjectDialog(page, 'prj_default0000');
  await page.waitForSelector('#project-budget-tokens', { timeout: 5_000 });
  await page.fill('#project-budget-tokens', '150000');
  await page.fill('#project-budget-cost', '3.5');
  await page.fill('#project-budget-duration', '600');
  await page.fill('#project-budget-rounds', '3');
  await page.fill('#project-budget-agents', '4');
  await page.fill('#project-budget-output', '50000');
  await page.fill('#project-budget-concurrent', '3');
  await page.selectOption('#project-budget-policy', 'ask');
  await page.click('#project-save');
  await page.waitForFunction(() => !document.querySelector('#project-dialog')?.open, null, {
    timeout: 5_000,
  });
  const savedProject = projects.get('prj_default0000');
  assert.equal(savedProject.budget.policy, 'ask');
  assert.equal(savedProject.budget.limits.maxTokens, 150000);
  assert.equal(savedProject.budget.limits.maxCostUsd, 3.5);
  assert.equal(savedProject.budget.limits.maxDurationMs, 600000);
  assert.equal(savedProject.budget.limits.maxRounds, 3);
  assert.equal(savedProject.budget.limits.maxAgents, 4);
  assert.equal(savedProject.budget.limits.maxOutputChars, 50000);
  assert.equal(savedProject.budget.limits.maxConcurrent, 3);
  await openProjectDialog(page, 'prj_default0000');
  assert.equal(await page.inputValue('#project-budget-tokens'), '150000');
  assert.equal(await page.inputValue('#project-budget-cost'), '3.5');
  assert.equal(await page.inputValue('#project-budget-agents'), '4');
  assert.equal(await page.inputValue('#project-budget-output'), '50000');
  assert.equal(await page.inputValue('#project-budget-concurrent'), '3');
  await page.waitForFunction(
    () => {
      const box = document.getElementById('project-usage');
      return box && box.hidden === false && (box.innerText || '').includes('本月累计');
    },
    null,
    { timeout: 10_000 },
  );
  const projectUsageText = await page.locator('#project-usage').innerText();
  assert.match(projectUsageText, /本周累计/);
  assert.match(projectUsageText, /本月剩余/);
  assert.match(projectUsageText, /147,000/);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#project-dialog')?.open);

  // 4) 运行页预算条与工作空间面板展示项目累计/剩余。
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('#run-overview:not([hidden])', { timeout: 10_000 });
  await page.waitForFunction(
    () => (document.getElementById('budget-strip')?.innerText || '').includes('本周累计'),
    null,
    { timeout: 10_000 },
  );
  const stripText = await page.locator('#budget-strip').innerText();
  assert.match(stripText, /本周累计/);
  assert.match(stripText, /本月剩余/);
  await page.click('#workspace-btn');
  await page.waitForSelector('#shared-workspace-dialog[open]', { timeout: 5_000 });
  await page.waitForFunction(
    () => (document.getElementById('ws-budget')?.innerText || '').includes('本周累计'),
    null,
    { timeout: 10_000 },
  );
  assert.match(await page.locator('#ws-budget').innerText(), /本月累计/);
  await page.click('#ws-done');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

/* ── v2.4.1 总审计修复批次 E2E（P1-02/P1-03/P1-05/P2-01/P2-03/P2-05/P2-06/P2-18/P2-19/P2-20/P2-24） ── */

// eslint-disable-next-line max-lines-per-function -- 总审计修复浏览器冒烟把单轮上下文/知识核验/对比/事件回显集中验证
test('UI 冒烟：总审计修复——单轮话题上下文、知识核验筛选、汇总原始输出、事件回显与对比负值', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-audit241-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const at = Date.parse('2026-12-20T10:00:00.000Z');
  const run = makeMinimalRun(dir, {
    id: 'run_audit241',
    title: '审计修复运行',
    prompt: '审计修复验证',
    createdAt: new Date(at).toISOString(),
    endedAt: new Date(at + 20_000).toISOString(),
    synthesize: true,
    synthesis: {
      id: 'sny_audit1',
      name: '汇总',
      state: 'COMPLETED',
      durationMs: 800,
      output: '审计修复结论正文',
    },
    budget: {
      policy: 'stop',
      limits: {},
      status: 'ok',
      unknown: [],
      tokens: { value: 1000, source: 'measured', note: 'Harness 回报的 token 用量' },
      cost: { value: 0.05, source: 'measured', note: 'Harness 回报的费用' },
    },
  });
  const other = makeMinimalRun(dir, {
    id: 'run_audit242',
    title: '对比基线运行',
    prompt: '对比基线',
    createdAt: new Date(at).toISOString(),
    endedAt: new Date(at + 5_000).toISOString(),
    budget: {
      policy: 'stop',
      limits: {},
      status: 'ok',
      unknown: [],
      tokens: { value: 1200, source: 'measured', note: 'Harness 回报的 token 用量' },
      cost: { value: 0.0123, source: 'measured', note: 'Harness 回报的费用' },
    },
    quality: { verdict: 'defective', reasons: [] },
  });
  run.quality = { verdict: 'ok', reasons: [] };
  const projects = {
    get: () => null,
    rootsFor: (_project, roots) => roots,
    list: () => [{ id: 'prj_default0000', name: '默认项目', cwd: dir, allowedRoots: [dir] }],
  };
  const core = minimalCore(dir, [run, other], {
    settings: { locale: 'zh' },
    projects,
    orchestrator: {
      start: async () => run,
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
      knowledgeOf: () => null,
    },
  });
  const token = 'e2e-audit241-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));

  const contextBodies = [];
  const contextState = { locks: [], pins: [], refs: [] };
  const contextEnvelope = () => ({
    threadId: run.id,
    latestTurn: 1,
    locks: contextState.locks,
    pins: contextState.pins,
    refs: contextState.refs,
    refsResolution: {
      mode: contextState.refs.length ? 'full' : 'none',
      items: contextState.refs.map((ref) => ({ ...ref, status: 'injected' })),
      maxChars: 6000,
      usedChars: 120,
      note: '',
      noteCode: '',
      noteParams: null,
    },
    context: {
      turns: [{ turn: 1, injected: true, truncated: false, locked: contextState.locks.includes(1) }],
      omittedTurns: 0,
    },
  });
  await page.route(/\/api\/runs\/run_audit241\/context$/, async (route) => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      contextBodies.push(body);
      contextState.locks = Array.isArray(body.locks) ? body.locks : contextState.locks;
      contextState.pins = Array.isArray(body.pins) ? body.pins : contextState.pins;
      contextState.refs = Array.isArray(body.refs) ? body.refs : contextState.refs;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(contextEnvelope()),
    });
  });

  const knowledgeGets = [];
  const knowledgePosts = [];
  let knowledgeEntry = {
    id: 'knowledge-001',
    type: 'fact',
    kind: 'claim',
    status: 'open',
    content: '构建命令是 npm run build',
    stage: 'draft',
    verification: 'pending',
    conflictState: 'open',
    conflictsWith: ['knowledge-002'],
    evidence: [{ kind: 'file', ref: 'src/a.js', range: 'L1-L5', note: '证据说明' }],
    authorRole: 'maker',
    taskId: 'task-1',
    round: 1,
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    origin: { runId: run.id, runTitle: '审计修复运行', workspace: dir },
  };
  await page.route(/\/api\/knowledge\?/, async (route) => {
    const url = route.request().url();
    knowledgeGets.push(url);
    const hasCursor = new URL(url).searchParams.has('cursor');
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        entries: hasCursor
          ? [{ ...knowledgeEntry, id: 'knowledge-002', content: '第二页知识条目' }]
          : [knowledgeEntry],
        nextCursor: hasCursor ? null : 'cur-page-2',
        total: hasCursor ? 2 : 1,
        scanned: 1,
        truncated: false,
        retention: { knowledgeRuns: 200, boardRuns: 20, note: 'x' },
      }),
    });
  });
  await page.route(/\/api\/runs\/run_audit241\/knowledge$/, async (route) => {
    // F3 黑板摘要会 GET 运行级知识；这里只拦截人工核验/裁决的 POST
    if (route.request().method() !== 'POST') return route.continue();
    const body = route.request().postDataJSON();
    knowledgePosts.push(body);
    if (body.action === 'confirm') knowledgeEntry = { ...knowledgeEntry, stage: 'confirmed' };
    if (body.action === 'dispute') knowledgeEntry = { ...knowledgeEntry, verification: 'disputed' };
    if (body.action === 'verify')
      knowledgeEntry = { ...knowledgeEntry, verification: 'verified', stage: 'confirmed' };
    if (body.action === 'edit') knowledgeEntry = { ...knowledgeEntry, content: body.content };
    if (body.action === 'resolve')
      knowledgeEntry = {
        ...knowledgeEntry,
        conflictState: 'resolved',
        status: 'resolved',
        resolution: { by: 'user', at: '2026-12-20T00:01:00.000Z', note: body.note || '' },
      };
    if (body.action === 'close')
      knowledgeEntry = { ...knowledgeEntry, status: 'resolved', conflictState: 'resolved' };
    if (body.action === 'supersede') knowledgeEntry = { ...knowledgeEntry, status: 'superseded' };
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ entry: knowledgeEntry, knowledge: { entries: [knowledgeEntry] } }),
    });
  });

  let eventsPersistPosts = 0;
  await page.route(/\/api\/runs\/run_audit241\/events\/persist$/, async (route) => {
    eventsPersistPosts += 1;
    const body = route.request().postDataJSON();
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        run: { ...publicRun(run), persistEvents: body.enabled === true },
        enabled: body.enabled === true,
        continued: true,
        persisted: true,
        spill: { available: true, truncated: false, firstSeq: 1, lastSeq: 2 },
      }),
    });
  });
  await page.route(/\/api\/runs\/run_audit241\/steps\/sny_audit1\/raw$/, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        raw: '汇总过滤前原文',
        stderr: '汇总 stderr',
        rawTruncated: false,
        stderrTruncated: false,
        filtering: { filteredLines: 0 },
      }),
    });
  });
  await page.route(/\/api\/runs\/run_audit241\/steps\/sny_audit1\/output\?/, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        output: '审计修复结论正文完整内容',
        pageOffset: 0,
        nextOffset: null,
        totalLength: 12,
        truncated: false,
        spilled: false,
        matchCount: 0,
      }),
    });
  });

  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#send-btn', { timeout: 10_000 });
  await page.waitForSelector('#history-list .history[data-run-id="run_audit241"]', { timeout: 10_000 });
  await page.click('#history-list .history[data-run-id="run_audit241"]');
  await page.waitForSelector('#run-overview:not([hidden])', { timeout: 10_000 });

  // P1-02 + P2-04 + P2-23：单轮话题面板可见且默认收起，可加带行范围的文件引用与带筛选的知识引用
  await page.waitForSelector('#thread-context:not([hidden])', { timeout: 10_000 });
  const contextInit = await page.evaluate(() => {
    const box = document.getElementById('thread-context');
    const details = box.querySelector('details');
    const label = box.querySelector('.thread-context-pins label');
    const input = box.querySelector('.thread-pins-input');
    return {
      open: details?.open,
      summary: box.querySelector('summary')?.innerText || '',
      labelFor: label?.htmlFor || '',
      inputId: input?.id || '',
      fileAria: box.querySelector('.thread-ref-file-input')?.getAttribute('aria-label') || '',
    };
  });
  assert.equal(contextInit.open, false, '单轮面板默认应收起');
  assert.match(contextInit.summary, /将注入 1\/1 轮/);
  assert.ok(
    contextInit.labelFor && contextInit.labelFor === contextInit.inputId,
    '固定约束 label 应与 textarea 关联',
  );
  assert.ok(contextInit.fileAria, '文件引用输入应有 aria-label');
  await page.click('#thread-context summary');
  await page.fill('#thread-context .thread-ref-file-input', 'docs/notes.md');
  await page.fill('#thread-context .thread-ref-file-from', '2');
  await page.fill('#thread-context .thread-ref-file-to', '4');
  await page.click('#thread-context .thread-ref-add button.btn-quiet');
  await page.waitForFunction(
    () => document.querySelectorAll('#thread-context .thread-ref-item').length === 1,
    null,
    { timeout: 5000 },
  );
  assert.equal(contextBodies.at(-1).refs.at(-1).from, 2);
  assert.equal(contextBodies.at(-1).refs.at(-1).to, 4);
  await page.selectOption('#thread-context .thread-ref-knowledge-verification', 'verified');
  await page.fill('#thread-context .thread-ref-knowledge-input', '构建命令');
  await page.locator('#thread-context .thread-ref-add button', { hasText: '添加知识引用' }).click();
  await page.waitForFunction(
    () => document.querySelectorAll('#thread-context .thread-ref-item').length === 2,
    null,
    { timeout: 5000 },
  );
  const lastKnowledge = contextBodies.at(-1).refs.at(-1);
  assert.equal(lastKnowledge.kind, 'knowledge');
  assert.equal(lastKnowledge.verification, 'verified');

  // P2-05：汇总步骤提供全文/原始输出入口
  await page.waitForSelector('#synthesis:not([hidden])', { timeout: 10_000 });
  await page.click('#synth-view');
  await page.waitForSelector('#output-viewer-dialog[open]', { timeout: 5000 });
  await page.waitForFunction(
    () =>
      (document.getElementById('output-viewer-dialog')?.innerText || '').includes('审计修复结论正文完整内容'),
    null,
    { timeout: 5000 },
  );
  assert.match(await page.locator('#output-viewer-dialog').innerText(), /审计修复结论正文完整内容/);
  await page.locator('#output-viewer-dialog .icon-btn').click();
  await page.click('#synth-raw');
  await page.waitForSelector('#raw-output-dialog[open]', { timeout: 5000 });
  await page.waitForFunction(
    () => (document.getElementById('raw-output-dialog')?.innerText || '').includes('汇总过滤前原文'),
    null,
    { timeout: 5000 },
  );
  const rawText = await page.locator('#raw-output-dialog').innerText();
  assert.match(rawText, /汇总过滤前原文/);
  assert.match(rawText, /汇总 stderr/);
  await page.locator('#raw-output-dialog .icon-btn').click();

  // P2-06：事件落盘返回 persisted/spill 结果回显
  await page.click('#run-more-btn');
  await page.click('#events-persist-btn');
  await page.waitForFunction(
    () => (document.getElementById('ro-events-persist')?.textContent || '').includes('已落盘'),
    null,
    { timeout: 5000 },
  );
  assert.equal(eventsPersistPosts, 1);
  assert.match(await page.locator('#ro-events-persist').innerText(), /已开启（本运行）.*已落盘/);

  // P2-18 + P2-13：对比负耗时/负费用格式正常，质量列中文化
  await page.click('#run-more-btn');
  await page.waitForSelector('#compare-btn:not([hidden])', { timeout: 5000 });
  await page.click('#compare-btn');
  await page.waitForSelector('#compare-dialog[open]', { timeout: 5000 });
  await page.waitForFunction(
    () => document.querySelectorAll('#compare-body .compare-table tbody tr').length >= 6,
    null,
    { timeout: 5000 },
  );
  const compareRows = await page.evaluate(() =>
    [...document.querySelectorAll('#compare-body .compare-table tbody tr')].map((tr) =>
      [...tr.children].map((td) => td.textContent || ''),
    ),
  );
  const durationRow = compareRows.find((row) => row[0].includes('耗时'));
  const costRow = compareRows.find((row) => row[0].includes('费用'));
  const qualityRow = compareRows.find((row) => row[0].includes('质量'));
  assert.ok(durationRow && durationRow[3].startsWith('-'), `负耗时差异应带负号：${durationRow?.[3]}`);
  assert.notEqual(durationRow[3], '未知');
  assert.match(costRow[3], /^-\$\d/);
  assert.match(qualityRow.join('|'), /正常/);
  assert.match(qualityRow.join('|'), /有问题/);
  await page.click('#compare-done');
  await page.waitForFunction(() => !document.querySelector('#compare-dialog')?.open);

  // P1-03 + P2-01：知识库筛选参数与人工核验动作
  await clickRail(page, '#knowledge-btn');
  await page.waitForSelector('#knowledge-drawer:not([hidden])', { timeout: 5000 });
  await page.waitForSelector('#knowledge-list .knowledge-row', { timeout: 5000 });
  // R5：常用两项（范围/类型）直接露出，其余高级筛选收进「筛选」popover。
  assert.equal(await page.locator('#knowledge-search').isVisible(), true);
  assert.equal(await page.locator('#knowledge-scope').isVisible(), true);
  assert.equal(await page.locator('#knowledge-type').isVisible(), true);
  assert.equal(await page.locator('#knowledge-advanced-pop').isVisible(), false, '高级筛选默认收起');
  await page.click('#knowledge-advanced-toggle');
  await page.waitForSelector('#knowledge-advanced-pop:not([hidden])', { timeout: 5000 });
  for (const id of ['knowledge-stage', 'knowledge-verification', 'knowledge-from', 'knowledge-to']) {
    assert.equal(await page.locator(`#${id}`).isVisible(), true, `缺少知识筛选控件 #${id}`);
  }
  for (const id of ['knowledge-kind', 'knowledge-status', 'knowledge-conflict']) {
    assert.equal(await page.locator(`#${id}`).isVisible(), true, `缺少交接黑板筛选控件 #${id}`);
  }
  assert.match(
    await page.locator('#knowledge-list .knowledge-conflict-badge').first().innerText(),
    /未决冲突/,
  );
  assert.match(await page.locator('#knowledge-conflicts').innerText(), /未决冲突/);
  assert.match(await page.locator('#knowledge-list .knowledge-evidence').first().innerText(), /src\/a\.js/);
  await page.selectOption('#knowledge-kind', 'claim');
  await page.waitForTimeout(150);
  assert.ok(knowledgeGets.some((url) => url.includes('kind=claim')));
  await page.selectOption('#knowledge-status', 'open');
  await page.waitForTimeout(150);
  assert.ok(knowledgeGets.some((url) => url.includes('status=open')));
  await page.selectOption('#knowledge-conflict', 'open');
  await page.waitForTimeout(150);
  assert.ok(knowledgeGets.some((url) => url.includes('conflict=open')));
  await page.selectOption('#knowledge-stage', 'confirmed');
  await page.waitForFunction(() => true, null, { timeout: 1000 });
  await page.waitForTimeout(150);
  assert.ok(knowledgeGets.some((url) => url.includes('stage=confirmed')));
  await page.selectOption('#knowledge-verification', 'disputed');
  await page.waitForTimeout(150);
  assert.ok(knowledgeGets.some((url) => url.includes('verification=disputed')));
  assert.equal(
    await page.locator('#knowledge-advanced-dot').isVisible(),
    true,
    '高级筛选生效时筛选按钮带状态点',
  );
  await page.click('#knowledge-advanced-done');
  await page.waitForFunction(() => document.getElementById('knowledge-advanced-pop')?.hidden === true);
  await page.waitForSelector('#knowledge-more:not([hidden])', { timeout: 5000 });
  await page.click('#knowledge-more');
  await page.waitForFunction(
    () => document.querySelectorAll('#knowledge-list .knowledge-row').length === 2,
    null,
    { timeout: 5000 },
  );
  assert.ok(
    knowledgeGets.some((url) => url.includes('cursor=cur-page-2')),
    '加载更多应带 cursor',
  );
  await page.locator('#knowledge-list .knowledge-actions button', { hasText: '确认条目' }).first().click();
  await page.waitForTimeout(250);
  assert.equal(knowledgePosts.at(-1).action, 'confirm');
  assert.equal(knowledgePosts.at(-1).id, 'knowledge-001');
  await page.locator('#knowledge-list .knowledge-actions button', { hasText: '解决冲突' }).first().click();
  await page.waitForTimeout(250);
  assert.equal(knowledgePosts.at(-1).action, 'resolve');
  await page.waitForSelector('#knowledge-list .knowledge-conflict-resolved', { timeout: 5000 });
  await page.locator('#knowledge-list .knowledge-foot button', { hasText: '打开来源运行' }).first().click();
  await page.waitForFunction(() => document.getElementById('knowledge-drawer')?.hidden === true, null, {
    timeout: 5000,
  });

  // P2-03：历史搜索结果显示命中片段（matches）
  await openSidebarSearch(page);
  await page.fill('#history-search', '审计修复');
  await page.press('#history-search', 'Enter');
  await page.waitForSelector('#history-list .h-match', { timeout: 5000 });
  assert.match(await page.locator('#history-list .h-match').first().innerText(), /审计修复/);

  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：总审计修复——英文预算条、启动不闪令牌失效、更新徽标初始化与体检动作', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-audit241-en-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const at = Date.parse('2026-12-20T10:00:00.000Z');
  const run = makeMinimalRun(dir, {
    id: 'run_audit243',
    title: 'English budget run',
    prompt: 'English budget check',
    createdAt: new Date(at).toISOString(),
    endedAt: new Date(at + 20_000).toISOString(),
    budget: {
      policy: 'stop',
      limits: {},
      status: 'ok',
      unknown: ['maxTokens'],
      tokens: { value: null, source: 'unknown', note: '该 CLI 没有回报 token 用量' },
      cost: { value: 0.0123, source: 'estimated', note: '按单价估算，不是账单金额' },
      usage: [
        {
          key: 'maxTokens',
          label: 'Token 用量',
          unit: 'token',
          limit: null,
          used: null,
          source: 'unknown',
          status: 'unset',
          note: '该 CLI 没有回报 token 用量',
          text: '未知',
        },
        {
          key: 'maxCostUsd',
          label: '费用',
          unit: 'USD',
          limit: 1.5,
          used: 0.0123,
          source: 'estimated',
          status: 'ok',
          note: '按单价估算，不是账单金额',
          text: 'n/a',
        },
      ],
    },
  });
  const projects = {
    get: () => null,
    rootsFor: (_project, roots) => roots,
    list: () => [{ id: 'prj_default0000', name: '默认项目', cwd: dir, allowedRoots: [dir] }],
  };
  const core = minimalCore(dir, [run], {
    settings: { locale: 'en' },
    projects,
    orchestrator: {
      start: async () => run,
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
      knowledgeOf: () => null,
    },
    updateChecker: {
      status: () => ({
        enabled: true,
        checking: false,
        hasUpdate: true,
        current: '2.4.1',
        latest: { version: '9.9.9' },
        checkedAt: '',
        nextCheckAt: '',
        error: '',
        autoInstall: false,
      }),
      start: () => {},
      stop: () => {},
    },
  });
  const token = 'e2e-audit241en-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  const updateRequests = [];
  page.on('request', (request) => {
    if (request.url().includes('/api/update/status')) {
      updateRequests.push(request.headers()['authorization'] || '');
    }
  });
  await page.addInitScript(() => {
    window.__bootTitles = [];
    document.addEventListener('DOMContentLoaded', () => {
      const el = document.getElementById('boot-title');
      if (!el) return;
      const record = () => {
        const text = el.textContent || '';
        if (text && !window.__bootTitles.includes(text)) window.__bootTitles.push(text);
      };
      record();
      new MutationObserver(record).observe(el, { childList: true, characterData: true, subtree: true });
    });
  });
  await page.route(/\/api\/doctor$/, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        checks: [
          {
            level: 'ok',
            title: 'Data directory',
            detail: 'Writable',
            actions: [{ type: 'open-settings' }],
          },
        ],
        failures: 0,
        warnings: 0,
      }),
    });
  });

  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#send-btn', { timeout: 10_000 });
  await page.waitForFunction(() => document.getElementById('boot')?.hidden === true, null, {
    timeout: 10_000,
  });

  // P2-19：启动期间不得出现「令牌已失效」遮罩，且 update/status 必须携带完整令牌
  const bootTitles = await page.evaluate(() => window.__bootTitles || []);
  assert.deepEqual(
    bootTitles.filter((text) => /令牌|token|invalid|失效/i.test(text)),
    [],
    `启动期间不应出现令牌失效遮罩：${bootTitles.join(' / ')}`,
  );
  assert.ok(updateRequests.length >= 1, '启动后应拉取一次更新状态');
  for (const auth of updateRequests) assert.equal(auth, `Bearer ${token}`);

  // P2-20：/api/state 的 update 字段在启动时直接点亮更新徽标（徽标收在「更多」菜单的「设置」项里）
  await page.waitForFunction(
    () => {
      const badge = document.getElementById('update-badge');
      return badge && badge.hidden === false;
    },
    null,
    { timeout: 5000 },
  );
  assert.equal((await page.locator('#update-badge').innerText()).trim(), 'v9.9.9');
  assert.equal(await page.locator('#update-badge').isVisible(), true, '图标栏设置按钮直接可见更新徽标');

  // P1-05：英文界面预算条标签/数值/单位/说明与三态后缀全英文
  await page.waitForSelector('#history-list .history[data-run-id="run_audit243"]', { timeout: 10_000 });
  await page.click('#history-list .history[data-run-id="run_audit243"]');
  await page.waitForSelector('#budget-strip:not([hidden])', { timeout: 10_000 });
  const budgetText = await page.locator('#budget-strip').innerText();
  assert.match(budgetText, /Token usage/);
  assert.match(budgetText, /Unknown/);
  assert.match(budgetText, /Cost/);
  assert.match(budgetText, /\$0\.0123 \/ \$1\.5000 \(estimated\)/);
  assert.doesNotMatch(budgetText, /[\u4e00-\u9fff]/, `英文预算条不应出现中文：${budgetText}`);
  const chipTitles = await page.evaluate(() =>
    [...document.querySelectorAll('#budget-strip .budget-chip')].map((chip) => chip.title || ''),
  );
  assert.ok(chipTitles.some((title) => /This CLI did not report token usage/.test(title)));
  assert.ok(chipTitles.some((title) => /Estimated from unit price/.test(title)));
  for (const title of chipTitles) assert.doesNotMatch(title, /[\u4e00-\u9fff]/);

  // P2-24：环境体检面板打开、渲染检查项并可执行动作
  await clickRail(page, '#open-doctor');
  await page.waitForSelector('#doctor-dialog[open]', { timeout: 5000 });
  await page.waitForSelector('#doctor-checks .doctor-check', { timeout: 5000 });
  assert.match(await page.locator('#doctor-checks').innerText(), /Data directory/);
  await page.locator('#doctor-checks .doctor-actions button').first().click();
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5000 });

  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

// eslint-disable-next-line max-lines-per-function -- GUI 旅程按步骤线性展开，便于逐段核对断言。
test('UI 冒烟：总审计修复——GUI 新建运行携带项目 projectId，项目导出入口走项目接口成功', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-audit241-proj-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const projectId = 'prj_aaaaaaaa11111111';
  const project = {
    id: projectId,
    name: '归属项目',
    cwd: dir,
    allowedRoots: [dir],
    defaultHarnessIds: [],
    defaultMode: 'broadcast',
    budget: { policy: 'stop', limits: {} },
    archivedAt: null,
  };
  const finishedRun = makeMinimalRun(dir, {
    id: 'run_audit244',
    projectId,
    title: 'GUI 归属运行',
    prompt: '检查项目归属',
  });
  const projects = {
    get: (id) => (id === projectId ? project : null),
    rootsFor: (_project, roots) => roots,
    list: () => [
      {
        id: 'prj_default0000',
        name: '默认项目',
        cwd: '',
        allowedRoots: [],
        budget: { policy: 'stop', limits: {} },
      },
      project,
    ],
  };
  const core = minimalCore(dir, [finishedRun], {
    settings: { locale: 'zh', workspaceRoots: [dir] },
    projects,
    orchestrator: {
      start: async () => finishedRun,
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
      knowledgeOf: () => null,
    },
  });
  const token = 'e2e-audit241prj-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  let runBody = null;
  let exportRequest = null;
  const draftFixture = {
    schema: 1,
    graphVersion: 1,
    id: 'drf_test0001',
    threadId: 'thr_test0001',
    turnId: 'trn_test0001',
    turn: 1,
    revision: 1,
    source: 'auto-plan',
    status: 'draft',
    title: '检查项目归属',
    prompt: '检查项目归属',
    graph: {
      tasks: [
        {
          id: 'm1_task',
          kind: 'agent',
          title: '检查项目归属',
          description: '检查项目归属',
          assignedHarness: 'workbuddy',
          dependencies: [],
        },
      ],
    },
    defaults: {
      harnesses: ['workbuddy'],
      mode: 'lead',
      rounds: 2,
      synthesize: true,
      timeoutSec: 0,
      budget: null,
    },
    params: [],
    promptTemplate: '',
    rationale: {
      summary: '单任务委托给 workbuddy',
      reasons: [],
      warnings: [],
      moduleId: 'mod_single_task',
      modules: ['mod_single_task'],
      assignment: [],
      estimates: { agentCalls: 1, minAgentCalls: 1, maxAgentCalls: 2, planningCalls: 0, note: '' },
    },
    planner: {
      mode: 'fast-path',
      ruleId: 'single',
      moduleIds: ['mod_single_task'],
      harnessId: null,
      usage: null,
      durationMs: 0,
      fallback: null,
      plannedAt: new Date().toISOString(),
    },
    confirmations: [],
    consumedByRunIds: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  await page.route(/\/api\/threads$/, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    runBody = route.request().postDataJSON();
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({
        thread: { id: 'thr_test0001', title: '检查项目归属', turns: [] },
        turn: { id: 'trn_test0001', turn: 1, status: 'draft', draftId: 'drf_test0001' },
        draft: draftFixture,
        graphView: { mode: 'draft', nodes: [], edges: [] },
        plan: {
          planner: draftFixture.planner,
          rationale: draftFixture.rationale,
          estimates: draftFixture.rationale.estimates,
          problems: [],
        },
      }),
    });
  });
  await page.route(/\/api\/drafts\/drf_test0001\/run$/, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({
        run: publicRun({ ...finishedRun, state: 'COMPLETED', outcome: 'ok' }),
        thread: null,
        turn: null,
        draft: { ...draftFixture, status: 'consumed' },
        confirmation: {
          revision: 1,
          hash: 'a'.repeat(64),
          confirmedAt: new Date().toISOString(),
          confirmedBy: 'local-user',
        },
      }),
    });
  });
  await page.route(/\/api\/runs\/run_audit244\/stream$/, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/x-ndjson',
      body: `${JSON.stringify({ t: 'end', run: publicRun(finishedRun) })}\n`,
    });
  });
  await page.route(/\/api\/projects\/prj_aaaaaaaa11111111\/export$/, async (route) => {
    exportRequest = { url: route.request().url(), body: route.request().postDataJSON() };
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({
        path: path.join(dir, 'icolink-project.zip'),
        bytes: 1024,
        manifest: { kind: 'project' },
      }),
    });
  });
  await page.route(/\/api\/budget\/usage\?/, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ usage: {}, budget: project.budget }),
    });
  });

  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#send-btn', { timeout: 10_000 });
  // GUI 新建运行：前端按当前 cwd 匹配项目并传 projectId
  await openHarnessPicker(page);
  await page.locator('#harness-list .harness input[type="checkbox"]').first().check();
  await closeHarnessPicker(page);
  await page.fill('#prompt', '检查项目归属');
  await page.waitForFunction(() => !document.getElementById('send-btn').disabled);
  await page.click('#send-btn');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 10_000 });
  await page.waitForTimeout(150);
  assert.ok(runBody, '应发出 POST /api/threads');
  assert.equal(runBody.projectId, projectId, 'GUI 新建计划请求应携带匹配到的项目 projectId');
  assert.equal(runBody.cwd, dir);
  await page.click('#plan-card [data-action="confirm-run"]');
  await page.waitForTimeout(250);

  // 项目对话框「导出项目」打开导出弹窗并请求项目导出接口
  await openProjectDialog(page, projectId);
  await page.click('#project-export');
  await page.waitForSelector('#export-dialog[open]', { timeout: 5000 });
  await page.click('#export-go');
  await page.waitForFunction(
    () => (document.getElementById('export-note')?.textContent || '').includes('已导出'),
    null,
    { timeout: 5000 },
  );
  assert.ok(exportRequest && exportRequest.url.endsWith(`/api/projects/${projectId}/export`));
  assert.ok(Array.isArray(exportRequest.body.include) && exportRequest.body.include.length > 0);

  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：Harness 评分卡标签、空数据、卡片与解释抽屉', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-scores-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const core = minimalCore(dir, null);
  const token = 'e2e-scores-token-0123456789';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  let scoreCalls = 0;
  await page.route(/\/api\/harness-scores\?/, async (route) => {
    scoreCalls += 1;
    const url = new URL(route.request().url());
    if (url.searchParams.get('role') === 'checker') {
      await route.fulfill({
        status: 200,
        json: {
          scores: {
            disabled: false,
            harnesses: [],
            buckets: [],
            facets: { taskTypes: ['coding'], roles: ['maker'], modes: ['lead'] },
            notes: ['评分仅作只读展示'],
            source: { aggregate: 'derived' },
            policyVersion: '1.0-batch1',
          },
        },
      });
      return;
    }
    await route.fulfill({
      status: 200,
      json: {
        scores: {
          disabled: false,
          harnesses: [
            {
              harnessId: 'workbuddy',
              score: 58.5,
              scoreLower: 40.2,
              scoreUpper: 75.1,
              confidence: 'preliminary',
              rankEligible: true,
              nTotal: 3,
              nEff: 2.4,
              coverage: 0.83,
              bucketUsed: 'coding|*|maker',
              fallbackFrom: '',
              dims: {
                reliability: { score: 0.62, ci: [0.4, 0.8], n: 3, nEff: 2.4 },
                quality: { score: 0.58, ci: [0.35, 0.8], n: 2, nEff: 1.5 },
                review: { score: null, reason: 'no_review_coverage' },
                efficiency: { score: 0.5, ci: [0.3, 0.7], n: 3, nEff: 2 },
                stability: { score: 0.7, ci: [0.5, 0.9], n: 3, nEff: 2 },
                collaboration: { score: null, reason: 'no_collaboration_coverage' },
              },
              trend: [{ week: '2026-W52', score: 57.2, nEff: 1.8 }],
              coverageNotes: ['暂无独立复核记录'],
            },
          ],
          buckets: [],
          facets: { taskTypes: ['coding'], roles: ['maker'], modes: ['lead'] },
          notes: ['评分仅作只读展示，不影响派活（assignInfluence=off）；未知维度不估算，小样本仅参考。'],
          source: { aggregate: 'derived' },
          policyVersion: '1.0-batch1',
        },
      },
    });
  });
  await page.route(/\/api\/harness-scores\/workbuddy\/explain\?/, async (route) => {
    await route.fulfill({
      status: 200,
      json: {
        explain: {
          schema: 1,
          generatedAt: new Date().toISOString(),
          disabled: false,
          harnessId: 'workbuddy',
          policyVersion: '1.0-batch1',
          policy: {
            dimensionLabels: {},
            weights: {},
            roleWeights: {},
            qualitySubWeights: {},
            collabSubWeights: {},
            alphas: {},
            thetaPrior: 4,
            halfLifeDays: 30,
            versionDriftWeight: 0.3,
            assignInfluence: 'off',
            formulas: {},
          },
          scope: {},
          source: {},
          bucketUsed: 'coding|*|maker',
          fallbackFrom: '',
          score: 58.5,
          scoreLower: 40.2,
          scoreUpper: 75.1,
          confidence: 'preliminary',
          nTotal: 3,
          nEff: 2.4,
          coverage: 0.83,
          dimensions: [
            {
              key: 'reliability',
              label: '完成可靠性',
              weight: 0.24,
              score: 0.62,
              ci: [0.4, 0.8],
              n: 3,
              nEff: 2.4,
              prior: 0.5,
              priorWeight: 0.62,
              empiricalWeight: 0.38,
              formula: '完成=1',
            },
            { key: 'review', label: '复核通过率', weight: 0.16, score: null, reason: 'no_review_coverage' },
          ],
          missing: [{ key: 'review', label: '复核通过率', reason: 'no_review_coverage' }],
          trend: [{ week: '2026-W52', score: 57.2, nEff: 1.8 }],
          samples: [
            {
              runId: 'run_score0001',
              taskId: 't1',
              result: 'ok',
              at: '2026-12-27T10:00:00.000Z',
              bucketKey: 'coding|lead|maker',
              role: 'maker',
              taskType: 'coding',
              mode: 'lead',
            },
          ],
          sampleCount: 1,
          rejectedReasons: [],
          rejectedNote: 'assignment_audit_not_available',
          coverageNotes: [],
          notes: ['评分仅作只读展示，不影响派活（assignInfluence=off）；未知维度不估算，小样本仅参考。'],
        },
      },
    });
  });
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#open-settings', { timeout: 10_000 });
  await clickRail(page, '#stats-btn');
  await page.waitForSelector('#stats-dialog[open]', { timeout: 5_000 });
  await page.click('#tab-scores');
  await page.waitForSelector('#scores-body .score-card', { timeout: 5_000 });
  assert.equal(await page.getAttribute('#tab-scores', 'aria-controls'), 'scores-panel');
  assert.equal(await page.evaluate(() => document.getElementById('scores-panel')?.hidden), false);
  const cardText = await page.locator('#scores-body').innerText();
  assert.match(cardText, /58\.5/);
  assert.match(await page.locator('#scores-note').innerText(), /诚实口径/);
  assert.match(cardText, /暂无独立复核记录|No independent review records/);
  await page.selectOption('#scores-role', 'checker');
  await page.waitForFunction(
    () => document.querySelector('#scores-body')?.textContent.includes('暂无数据'),
    null,
    { timeout: 5_000 },
  );
  assert.match(await page.locator('#scores-body').innerText(), /暂无数据/);
  await page.selectOption('#scores-role', '');
  await page.waitForSelector('#scores-body .score-explain-btn', { timeout: 5_000 });
  await page.click('#scores-body .score-explain-btn');
  await page.waitForSelector('#scores-explain:not([hidden]) .score-explain-table', { timeout: 5_000 });
  const drawer = await page.locator('#scores-explain').innerText();
  assert.match(drawer, /完成可靠性/);
  assert.match(drawer, /先验权重/);
  assert.match(drawer, /run_score0001/);
  await page.click('#scores-explain-close');
  await page.waitForFunction(() => document.getElementById('scores-explain')?.hidden === true);
  assert.ok(scoreCalls >= 2);
  assert.deepEqual(errors, []);
});
