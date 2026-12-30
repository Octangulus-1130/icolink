/* eslint-disable max-lines-per-function -- R4 外壳验收按清单线性展开，便于逐项核对断言。 */
/**
 * R4 端到端验收：左侧极窄图标栏 + 单一会话侧栏 + 极简标签头 + 底部停靠输入面板 +
 * 简化 Workbench 头部与唯一入口清理。使用临时 Store / WorkflowStore 与假 core，
 * 不调用真实 Harness 额度。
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

const HARNESSES = ['workbuddy', 'dsh'];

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
      /* 换下一个渠道 */
    }
  }
  return { browser: null, reason: '本机没有 Chrome / Edge，跳过浏览器冒烟' };
}

function skipWithoutBrowser(t, reason) {
  if (process.env.ICOLINK_E2E_REQUIRED === '1') assert.fail(`浏览器冒烟是必需的：${reason}`);
  t.skip(reason);
}

function seedWorkflows(dir) {
  const workflows = new WorkflowStore(path.join(dir, 'workflows.json'));
  const result = workflows.create(
    normalizeTemplate({
      name: '方案评审流',
      description: '先分析需求，再整理交付。',
      defaults: { harnesses: HARNESSES, mode: 'lead', rounds: 1, synthesize: true },
      graph: {
        tasks: [
          {
            id: 't1',
            kind: 'agent',
            title: '分析',
            description: '分析需求并给出方案',
            assignedHarness: 'workbuddy',
          },
          {
            id: 't2',
            kind: 'agent',
            title: '交付',
            description: '整理结论并输出交付说明',
            assignedHarness: 'dsh',
            dependencies: ['t1'],
          },
        ],
      },
    }),
    { harnessIds: HARNESSES },
  );
  if (!result.ok) throw new Error(result.error);
  return { workflows };
}

function makeCore(store, dir, { workflows, onStart, running = false }) {
  return {
    workflows,
    config: {
      settings: { workspaceRoots: [dir], sandbox: { mode: 'off' }, budget: {}, historyRetentionRuns: 40 },
      updateSettings(patch) {
        Object.assign(this.settings, patch);
        return this.settings;
      },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () =>
        HARNESSES.map((id) => ({ id, name: id, detected: true, authStatus: 'ready', version: '1.0.0' })),
      findHarness: (id) => ({ id, name: id, detected: true, authStatus: 'ready' }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
    },
    projects: { get: () => null, rootsFor: (_p, roots) => roots || [dir], list: () => [] },
    store,
    orchestrator: {
      start: async (input) => onStart(input),
      cancel: (runId) => {
        const run = store.get(runId);
        if (!run) return null;
        store.updateRun(runId, { state: 'CANCELLED', endedAt: new Date().toISOString() });
        return store.get(runId);
      },
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
      knowledgeOf: () => null,
      running,
    },
    audit: { status: () => ({ writable: true }), append: () => {}, prune: () => null, retentionDays: 30 },
  };
}

function finishedRun(store, input) {
  const tasks = Array.isArray(input.graph?.tasks) ? input.graph.tasks : [];
  const run = store.createRun({
    prompt: input.prompt,
    mode: input.mode || 'lead',
    cwd: input.cwd,
    harnessIds: input.harnessIds,
    workspace: input.cwd,
    graph: {
      ...(input.graph || {}),
      ok: true,
      tasks: tasks.map((task) => ({ ...task, status: 'COMPLETED' })),
    },
    design: input.design,
    workflowId: input.workflowId,
    workflowName: input.workflowName,
    workflowVersion: input.workflowVersion,
    workflowFingerprint: input.workflowFingerprint,
    workflowSnapshot: input.workflowSnapshot,
  });
  store.updateRun(run.id, { state: 'RUNNING' });
  for (const task of tasks.slice(0, 3)) {
    const step = store.addStep(run.id, {
      harnessId: task.assignedHarness || input.harnessIds?.[0] || 'workbuddy',
      name: task.assignedHarness || 'workbuddy',
      label: task.title || task.id,
      taskId: task.id,
    });
    store.appendOutput(run.id, step.id, `${task.title || task.id} 已完成`);
    store.updateStep(run.id, step.id, { state: 'COMPLETED', durationMs: 90 });
  }
  store.finishRun(run.id, 'COMPLETED', '', 'ok');
  return store.get(run.id);
}

function activeRun(store, input) {
  const tasks = Array.isArray(input.graph?.tasks) ? input.graph.tasks : [];
  const run = store.createRun({
    prompt: input.prompt,
    mode: input.mode || 'lead',
    cwd: input.cwd,
    harnessIds: input.harnessIds,
    workspace: input.cwd,
    graph: { ...(input.graph || {}), tasks },
    design: input.design,
    workflowId: input.workflowId,
    workflowName: input.workflowName,
    workflowVersion: input.workflowVersion,
    workflowSnapshot: input.workflowSnapshot,
  });
  store.updateRun(run.id, { state: 'RUNNING' });
  const task = tasks[0] || { id: 't0', title: '分析', assignedHarness: 'workbuddy' };
  store.addStep(run.id, {
    harnessId: task.assignedHarness || 'workbuddy',
    name: task.assignedHarness || 'workbuddy',
    label: task.title || task.id,
    taskId: task.id,
  });
  return store.get(run.id);
}

async function boot(t, { dir, workflows, store, onStart, running = false }) {
  const token = 'e2e-r4sh-0123456789abcdef';
  const core = makeCore(store, dir, {
    workflows,
    running,
    onStart: onStart || ((input) => finishedRun(store, input)),
  });
  const server = await startServer({ core, token, port: 0 });
  t.after(async () => {
    await server.close();
  });
  const base = `http://127.0.0.1:${server.port}`;
  const { browser, reason } = await launchBrowser();
  if (!browser) return { skip: reason };
  t.after(async () => {
    await browser.close();
  });
  return { base, token, browser, store };
}

function clippedNodes() {
  const canvas = document.getElementById('wf-canvas').getBoundingClientRect();
  const nodes = [...document.querySelectorAll('.wf-node')].map((n) => n.getBoundingClientRect());
  return nodes.filter(
    (r) =>
      r.left < canvas.left - 1 ||
      r.right > canvas.right + 1 ||
      r.top < canvas.top - 1 ||
      r.bottom > canvas.bottom + 1,
  ).length;
}

test('R4 外壳与唯一入口：图标栏/搜索侧栏/无更多菜单/模型 · 自动/头部精简/自动 fit/无重复操作', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-r4a-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(path.join(dir, 'sessions.json'));
  const { workflows } = seedWorkflows(dir);
  const ready = await boot(t, { dir, workflows, store });
  if (ready.skip) return skipWithoutBrowser(t, ready.skip);
  const { base, token, browser } = ready;
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`${base}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });

  // 1) 品牌/图标栏/侧栏：无「会话」大标题；品牌在图标栏；搜索常驻；无「更多」与旧 footer。
  const shell = await page.evaluate(() => {
    const rect = (sel) => {
      const r = document.querySelector(sel)?.getBoundingClientRect();
      return r ? { w: Math.round(r.width), h: Math.round(r.height), left: Math.round(r.left) } : null;
    };
    const main = document.querySelector('.main').getBoundingClientRect();
    const comp = document.getElementById('composer').getBoundingClientRect();
    const box = document.querySelector('.composer-box').getBoundingClientRect();
    const cwd = document.getElementById('cwd-btn').getBoundingClientRect();
    return {
      rail: rect('.rail'),
      railIds: [...document.querySelectorAll('.rail .rail-btn')].map((b) => b.id),
      brand: Boolean(document.querySelector('.rail .rail-brand-mark')),
      sideTitle: document.querySelectorAll('.side-title, #sidebar h1').length,
      sidebarText: document.getElementById('sidebar').innerText,
      searchPlaceholder: document.getElementById('history-search')?.getAttribute('placeholder') || '',
      searchVisible: document.getElementById('history-search').getBoundingClientRect().width >= 100,
      status: document.getElementById('sidebar-status')?.textContent || '',
      noMore: !document.getElementById('rail-more-btn') && !document.getElementById('rail-more-menu'),
      noFooter: !document.getElementById('sidebar-footer'),
      newCount: document.querySelectorAll('#new-btn').length,
      newInToolbar: Boolean(document.querySelector('.toolbar #new-btn')),
      newInSidebar: Boolean(document.querySelector('#sidebar #new-btn')),
      newMenuItems: [...document.querySelectorAll('#new-menu button')].map((b) => b.textContent.trim()),
      hideIcon: document.querySelector('#hide-sidebar use')?.getAttribute('href') || '',
      toggleIcon: document.querySelector('#wb-toggle-canvas use')?.getAttribute('href') || '',
      duplicateToggles: document.querySelectorAll(
        '#graph-collapse-btn, #graph-expand-btn, #graph-fullscreen-btn',
      ).length,
      toggleLabel: document.getElementById('wb-toggle-canvas')?.getAttribute('aria-label') || '',
      cwdInSidebar: Boolean(document.querySelector('#sidebar #cwd-btn')),
      cwdInComposer: Boolean(document.querySelector('.composer #cwd-btn')),
      cwdBelowBox: cwd.top >= box.bottom - 1 && cwd.left >= box.left - 8 && cwd.left <= box.left + 16,
      composerDocked: main.bottom - comp.bottom <= 24 && comp.top > 300,
      modelLabel: document.getElementById('harness-picker-label')?.textContent || '',
      pageHasHarnessN: /\bHarness\s+\d+/.test(document.body.innerText),
    };
  });
  assert.equal(shell.rail.w, 44, '左侧极窄图标栏 44px');
  assert.equal(shell.brand, true, '品牌标识在图标栏顶部');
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
  assert.equal(shell.sideTitle, 0, '侧栏不再有大号「会话」标题');
  assert.equal(shell.searchPlaceholder, '搜索');
  assert.equal(shell.searchVisible, true, '侧栏顶部搜索框常驻可见');
  assert.match(shell.status, /0 个工作区 · 0 个会话/, '侧栏底部一条静默状态行');
  assert.equal(shell.noMore, true, '无「更多」popover');
  assert.equal(shell.noFooter, true, '旧 slim footer 已删除');
  assert.equal(shell.newCount, 1, '新建入口唯一');
  assert.equal(shell.newInToolbar, true, '新建在主区顶部');
  assert.equal(shell.newInSidebar, false, '侧栏没有新建入口');
  assert.deepEqual(shell.newMenuItems, ['新建会话', '空白流程', '从模板开始']);
  assert.equal(shell.hideIcon, '#i-sidebar-collapse', '侧栏折叠按钮用双左箭头图标');
  assert.equal(shell.toggleIcon, '#i-panel-right', '画布开关用独立的面板+箭头图标');
  assert.notEqual(shell.hideIcon, shell.toggleIcon, '折叠侧栏与展开画布图标不再重合');
  assert.equal(shell.duplicateToggles, 0, '不存在重复的折叠/全屏图标按钮');
  assert.match(shell.toggleLabel, /画布/, '画布开关带 tooltip/aria-label');
  assert.equal(shell.cwdInSidebar, false, '侧栏不放工作目录');
  assert.equal(shell.cwdInComposer, true, '工作目录贴在输入框下沿');
  assert.equal(shell.cwdBelowBox, true, '工作目录紧贴输入框下沿左侧');
  assert.equal(shell.composerDocked, true, '空会话输入面板也底部停靠');
  assert.equal(shell.modelLabel, '模型 · 自动');
  assert.equal(shell.pageHasHarnessN, false, '页面不再出现裸 Harness N 文案');
  assert.equal(
    await page
      .locator('#sidebar')
      .innerText()
      .then((text) => /收件箱|自动化总览|设置/.test(text)),
    false,
    '功能入口已移到图标栏，不堆在侧栏',
  );

  // 2) 侧栏筛选 popover 只作用于会话列表，默认收起。
  assert.equal(await page.locator('#history-filter-pop').isVisible(), false);
  await page.click('#history-filter-toggle');
  await page.waitForSelector('#history-filter-pop:not([hidden])');
  assert.equal(await page.locator('#sidebar #history-filter-pop').count(), 1);
  await page.keyboard.press('Escape');
  await page.waitForSelector('#history-filter-pop', { state: 'hidden' });

  // 3) 模型选择器：默认「模型 · 自动」；popover 标题「选择模型」；列表只有名称+状态点；手动选择后明确显示数量/名称。
  await page.click('#harness-picker-btn');
  await page.waitForSelector('#harness-popover:not([hidden])');
  const picker = await page.evaluate(() => ({
    title: document.querySelector('#harness-popover .popover-head strong')?.textContent || '',
    rows: [...document.querySelectorAll('#harness-list .harness')].map((row) => ({
      name: row.querySelector('.h-name')?.textContent || '',
      dots: row.querySelectorAll('.dot').length,
      metas: row.querySelectorAll('.h-meta, .tag').length,
    })),
    hasHarness: /Harness/.test(document.getElementById('harness-popover').innerText),
  }));
  assert.equal(picker.title, '选择模型');
  assert.deepEqual(
    picker.rows.map((r) => [r.name, r.dots, r.metas]),
    [
      ['workbuddy', 1, 0],
      ['dsh', 1, 0],
    ],
    '列表只显示模型名+状态点，无版本标签',
  );
  assert.equal(picker.hasHarness, false, '模型弹层不再用 Harness 文案');
  await page.locator('#harness-list .harness input[type="checkbox"]').nth(1).uncheck();
  await page.waitForFunction(
    () => document.getElementById('harness-picker-label')?.textContent === '模型 · workbuddy',
    null,
    { timeout: 5_000 },
  );
  await page.locator('#harness-list .harness input[type="checkbox"]').nth(1).check();
  await page.waitForFunction(
    () => document.getElementById('harness-picker-label')?.textContent === '模型 · 已选 2',
    null,
    { timeout: 5_000 },
  );
  const aria = await page.evaluate(() => ({
    aria: document.getElementById('harness-picker-btn')?.getAttribute('aria-label') || '',
    title: document.getElementById('harness-picker-btn')?.getAttribute('title') || '',
  }));
  assert.match(aria.aria, /模型 · 已选 2/);
  assert.match(aria.title, /点击选择模型/);
  await page.keyboard.press('Escape');
  await page.waitForSelector('#harness-popover', { state: 'hidden' });

  // 4) 新建 → 空白流程：编辑态头部严格只有 添加/运行/⋯；无独立模板按钮/层叠图标/重复折叠。
  await page.click('#new-btn');
  await page.waitForSelector('#new-menu:not([hidden])');
  await page.click('#new-blank-item');
  await page.waitForFunction(() => document.getElementById('graph-pane')?.dataset.mode === 'edit', null, {
    timeout: 10_000,
  });
  await page.waitForSelector('.wf-node', { timeout: 10_000 });
  await page.waitForTimeout(700);
  const editHead = await page.evaluate(() => {
    const head = document.querySelector('.graph-pane-head');
    const main = document.querySelector('.main').getBoundingClientRect();
    const pane = document.getElementById('graph-pane').getBoundingClientRect();
    return {
      buttons: [...head.querySelectorAll('button')]
        .filter((b) => {
          const r = b.getBoundingClientRect();
          return getComputedStyle(b).display !== 'none' && r.width > 0 && r.height > 0;
        })
        .map((b) => b.id),
      text: head.innerText.replace(/\s+/g, ' ').trim(),
      ratio: pane.width / main.width,
      clipped: (() => {
        const canvas = document.getElementById('wf-canvas').getBoundingClientRect();
        return [...document.querySelectorAll('.wf-node')]
          .map((n) => n.getBoundingClientRect())
          .filter(
            (r) =>
              r.left < canvas.left - 1 ||
              r.right > canvas.right + 1 ||
              r.top < canvas.top - 1 ||
              r.bottom > canvas.bottom + 1,
          ).length;
      })(),
      templatesBtn: Boolean(document.getElementById('wb-templates-btn')),
      layersBtn: Boolean(document.getElementById('graph-fullscreen-btn')),
      collapseBtn: Boolean(document.getElementById('graph-collapse-btn')),
    };
  });
  assert.deepEqual(editHead.buttons, ['wb-add-btn', 'wf-run', 'wb-more-btn'], '编辑态头部只有 添加/运行/⋯');
  assert.equal(editHead.text.includes('执行图'), false);
  assert.ok(editHead.ratio >= 0.5 && editHead.ratio <= 0.62, `编辑态右栏约 55%：${editHead.ratio}`);
  assert.equal(editHead.clipped, 0, '打开编辑态自动 fit，节点不被左右/上下裁切');
  assert.equal(editHead.templatesBtn, false, '不再有独立模板按钮');
  assert.equal(editHead.layersBtn, false, '不再有层叠全屏图标');
  assert.equal(editHead.collapseBtn, false, '头部不再有折叠图标');

  // 5) ⋯ 菜单严格唯一：模板库/全屏画布/保存/历史/预演/测试/试运行/导入/导出/复制/删除/高级编辑；无重复编辑草稿/折叠画布/查看运行图。
  await page.click('#wb-more-btn');
  await page.waitForSelector('#wb-more-menu:not([hidden])');
  const moreItems = await page.locator('#wb-more-menu button:visible').allInnerTexts();
  assert.deepEqual(
    moreItems.map((s) => s.trim()),
    [
      '模板库',
      '全屏画布',
      '保存',
      '版本历史',
      '预演',
      '测试',
      '试运行',
      '导入模板',
      '导出模板',
      '复制模板',
      '删除',
      '高级编辑',
    ],
  );
  assert.equal(
    moreItems.some((s) => /折叠画布|查看运行图|编辑草稿/.test(s)),
    false,
    '⋯ 无重复项',
  );
  await page.keyboard.press('Escape');
  await page.waitForSelector('#wb-more-menu', { state: 'hidden' });

  // 6) 添加菜单高阶块仍可达。
  await page.click('#wb-add-btn');
  await page.waitForSelector('#wb-add-menu:not([hidden])');
  const addItems = await page.locator('#wb-add-menu .wb-menu-item').allInnerTexts();
  for (const label of ['任务', '并行组', '复核', '条件', '迭代', '汇总', '自动化']) {
    assert.ok(
      addItems.some((text) => text.includes(label)),
      `添加菜单包含 ${label}`,
    );
  }
  await page.keyboard.press('Escape');

  // 7) 折叠/展开右栏只由主区顶部唯一画布开关控制；展开后再次 fit 不裁切。
  await page.click('#wb-toggle-canvas');
  await page.waitForFunction(() => document.querySelector('.main')?.classList.contains('is-graph-collapsed'));
  assert.equal(await page.locator('#graph-pane').isVisible(), false);
  assert.equal(await page.locator('#graph-expand-btn').count(), 0, '折叠后不再有重复展开按钮');
  await page.click('#wb-toggle-canvas');
  await page.waitForFunction(
    () => !document.querySelector('.main')?.classList.contains('is-graph-collapsed'),
  );
  await page.waitForTimeout(520);
  assert.equal(await page.evaluate(clippedNodes), 0, '展开后自动 fit，无节点裁切');

  // 8) 窄屏 390：画布页签展开编辑态也自动 fit，不裁切。
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForSelector('#wb-tab-graph', { timeout: 5_000 });
  await page.click('#wb-tab-graph');
  await page.waitForFunction(() => document.getElementById('graph-pane')?.offsetParent !== null);
  await page.waitForTimeout(520);
  assert.equal(await page.evaluate(clippedNodes), 0, '窄屏展开画布自动 fit，无节点裁切');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, `窄屏无横向溢出：${overflow}`);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('R4 运行态头部/模型与停止/工作目录弹窗/活跃运行胶囊/暗色风格', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-r4b-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(path.join(dir, 'sessions.json'));
  const { workflows } = seedWorkflows(dir);
  const ready = await boot(t, {
    dir,
    workflows,
    store,
    running: true,
    onStart: (input) => activeRun(store, input),
  });
  if (ready.skip) return skipWithoutBrowser(t, ready.skip);
  const { base, token, browser } = ready;
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.emulateMedia({ colorScheme: 'dark' });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`${base}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });

  // 工作目录选择器：贴在输入框下沿左侧，带当前目录名与 tooltip，点击打开既有工作目录弹窗。
  const cwdBar = await page.evaluate(() => {
    const btn = document.getElementById('cwd-btn');
    const box = document.querySelector('.composer-box').getBoundingClientRect();
    const r = btn.getBoundingClientRect();
    return {
      visible: r.width > 0 && r.height > 0,
      belowBox: r.top >= box.bottom - 1,
      alignedLeft: Math.abs(r.left - box.left) <= 12,
      text: document.getElementById('cwd-label')?.textContent || '',
      title: btn.title || '',
    };
  });
  assert.equal(cwdBar.visible, true);
  assert.equal(cwdBar.belowBox, true, '工作目录贴在输入框下沿');
  assert.equal(cwdBar.alignedLeft, true, '工作目录靠输入框左边缘');
  assert.match(cwdBar.title, /工作目录/);
  await page.click('#cwd-btn');
  await page.waitForSelector('#workspace-pop:not([hidden])', { timeout: 5_000 });
  assert.equal(await page.locator('#workspace-pop').getAttribute('role'), 'dialog');
  assert.equal(await page.locator('dialog#workspace-dialog').count(), 0, '旧工作目录模态已移除');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelector('#workspace-pop')?.hidden === true);

  // 从主区顶部新建 → 空白流程 → 运行：运行态头部只有 编辑草稿/⋯。
  await page.click('#new-btn');
  await page.waitForSelector('#new-menu:not([hidden])');
  await page.click('#new-blank-item');
  await page.waitForFunction(() => document.getElementById('graph-pane')?.dataset.mode === 'edit', null, {
    timeout: 10_000,
  });
  await page.waitForSelector('.wf-node', { timeout: 10_000 });
  await page.click('#wf-run');
  await page.waitForFunction(() => document.getElementById('graph-pane')?.dataset.mode === 'run', null, {
    timeout: 10_000,
  });
  await page.waitForSelector('.graph-node[data-node-id]', { timeout: 10_000 });
  const runHead = await page.evaluate(() => {
    const head = document.querySelector('.graph-pane-head');
    const visible = [...head.querySelectorAll('button')]
      .filter((b) => {
        const r = b.getBoundingClientRect();
        return getComputedStyle(b).display !== 'none' && r.width > 0 && r.height > 0;
      })
      .map((b) => b.id);
    return {
      buttons: visible,
      editLabel: (document.getElementById('wb-mode-edit')?.textContent || '').trim(),
      title: (document.getElementById('wf-title')?.textContent || '').trim(),
    };
  });
  assert.deepEqual(runHead.buttons, ['wb-mode-edit', 'wb-more-btn'], '运行态头部只有 编辑草稿/⋯');
  assert.equal(runHead.editLabel, '编辑草稿');
  assert.notEqual(runHead.title, '流程', '不再显示泛化的「流程」标题');
  await page.click('#wb-more-btn');
  await page.waitForSelector('#wb-more-menu:not([hidden])');
  const runMenu = (await page.locator('#wb-more-menu button:visible').allInnerTexts()).map((s) => s.trim());
  assert.deepEqual(runMenu, ['模板库', '全屏画布'], '运行态 ⋯ 严格只有模板库与全屏画布');
  await page.keyboard.press('Escape');

  // R5：输入框上方不再有运行中胶囊；运行中只显示一个主按钮「停止」替换发送。
  await page.waitForSelector('#stop-btn:not([hidden])', { timeout: 5_000 });
  const live = await page.evaluate(() => {
    const stop = document.getElementById('stop-btn');
    const send = document.getElementById('send-btn');
    const stopBox = stop.getBoundingClientRect();
    const sendBox = send.getBoundingClientRect();
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      return getComputedStyle(el).display !== 'none' && r.width > 0 && r.height > 0;
    };
    const bar = document.querySelector('.composer-bar');
    const barRect = bar.getBoundingClientRect();
    return {
      noCapsule: !document.getElementById('active-runs') && !document.querySelector('.active-runs'),
      stopText: stop.innerText.trim(),
      stopVisible: visible(stop),
      stopPrimary: stop.classList.contains('btn-primary'),
      sendVisible: visible(send),
      sendHidden: send.hidden === true,
      stopInBar: stopBox.right <= barRect.right + 1 && stopBox.top >= barRect.top - 1,
      sendSameSlot: Math.abs(stopBox.top - sendBox.top) <= 8,
    };
  });
  assert.equal(live.noCapsule, true, '旧运行中胶囊已移除');
  assert.equal(live.stopText, '停止');
  assert.equal(live.stopVisible, true, '运行中显示唯一主按钮停止');
  assert.equal(live.stopPrimary, true, '停止使用主按钮样式');
  assert.equal(live.sendHidden, false, '运行中发送按钮保留用于追问');
  assert.equal(live.sendVisible, true, '运行中同一个输入框可继续追问或调整要求');
  assert.equal(live.stopInBar, true, '停止按钮位于输入区底栏');
  await page.click('#stop-btn');
  await page.waitForFunction(() => document.getElementById('stop-btn')?.hidden === true, null, {
    timeout: 8_000,
  });
  await page.waitForFunction(() => document.getElementById('send-btn')?.hidden === false, null, {
    timeout: 5_000,
  });

  // 暗色主题：外壳与画布保持深色冷峻基调，无高饱和背景。
  const dark = await page.evaluate(() => {
    const parse = (value) => (value.match(/[\d.]+/g) || []).map(Number).slice(0, 3);
    const lum = ([r, g, b]) => {
      const lin = [r, g, b].map((v) => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
    };
    return {
      rail: lum(parse(getComputedStyle(document.querySelector('.rail')).backgroundColor)),
      sidebar: lum(parse(getComputedStyle(document.getElementById('sidebar')).backgroundColor)),
      pane: lum(parse(getComputedStyle(document.getElementById('graph-pane')).backgroundColor)),
    };
  });
  assert.ok(
    dark.rail < 0.2 && dark.sidebar < 0.2 && dark.pane < 0.2,
    `暗色壳层保持深色：${JSON.stringify(dark)}`,
  );
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});
