/* eslint-disable max-lines, max-lines-per-function -- R3 端到端旅程按阶段线性展开，便于逐段核对断言与截图语义。 */
/**
 * R3 端到端验收：删减后的极简外壳 + 右侧按需工作流画布。
 * 覆盖：空会话无右栏/无大标题/无第二输入；顶部 + 菜单（新建会话/空白流程/从模板开始）；
 * 空白流程与模板打开右侧 Workbench；编辑态默认宽右栏；头部无「执行图」三重标签；
 * 运行/编辑切换与旧运行快照隔离；自然语言最小改图；窄屏/暗色/键盘。
 * 使用临时 Store / WorkflowStore 与假 core，不调用真实 Harness 额度。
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
  const create = (payload) => {
    const result = workflows.create(normalizeTemplate(payload), { harnessIds: HARNESSES });
    if (!result.ok) throw new Error(result.error);
    return result.workflow;
  };
  const review = create({
    name: '方案评审流',
    description: '先分析需求，再整理交付。',
    domain: '产品',
    tags: ['评审', '方案'],
    riskLevel: 'medium',
    defaults: { harnesses: HARNESSES, mode: 'lead', rounds: 1, synthesize: true },
    graph: {
      tasks: [
        {
          id: 't1',
          kind: 'agent',
          title: '分析',
          description: '分析需求并给出方案',
          assignedHarness: 'workbuddy',
          dependencies: [],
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
  });
  const quick = create({
    name: '快速交付',
    description: '一个任务直接交付。',
    domain: '工程',
    tags: ['快速'],
    riskLevel: 'low',
    defaults: { harnesses: HARNESSES, mode: 'lead', rounds: 1, synthesize: true },
    graph: {
      tasks: [
        {
          id: 'q1',
          kind: 'agent',
          title: '直接交付',
          description: '按要求完成任务并给出结果',
          assignedHarness: 'workbuddy',
          dependencies: [],
        },
      ],
    },
  });
  return { workflows, review, quick };
}

function makeRunStarter(store) {
  return (input) => {
    const baseGraph = Array.isArray(input.graph?.tasks) ? input.graph.tasks : [];
    const graph = {
      ...(input.graph || {}),
      tasks: baseGraph.map((task) => ({ ...task, status: 'COMPLETED' })),
      ok: true,
    };
    const run = store.createRun({
      prompt: input.prompt,
      mode: input.mode || 'lead',
      cwd: input.cwd,
      harnessIds: input.harnessIds,
      projectId: input.projectId || '',
      workspace: input.cwd,
      graph,
      design: input.design,
      workflowId: input.workflowId,
      workflowName: input.workflowName,
      workflowVersion: input.workflowVersion,
      workflowFingerprint: input.workflowFingerprint,
      workflowSnapshot: input.workflowSnapshot,
    });
    store.updateRun(run.id, { state: 'RUNNING' });
    for (const task of baseGraph.slice(0, 4)) {
      const step = store.addStep(run.id, {
        harnessId: task.assignedHarness || input.harnessIds?.[0] || 'workbuddy',
        name: task.assignedHarness || 'WorkBuddy',
        label: task.title || task.id,
        taskId: task.id,
      });
      store.appendOutput(run.id, step.id, `${task.title || task.id} 已完成`);
      store.updateStep(run.id, step.id, { state: 'COMPLETED', durationMs: 120 });
    }
    store.finishRun(run.id, 'COMPLETED', '', 'ok');
    return store.get(run.id);
  };
}

function makeCore(store, dir, { workflows, onStart }) {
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
        HARNESSES.map((id) => ({
          id,
          name: id,
          detected: true,
          authStatus: 'ready',
          version: '1.0.0',
          model: id === 'dsh' ? 'deepseek' : '',
        })),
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
    },
    audit: { status: () => ({ writable: true }), append: () => {}, prune: () => null, retentionDays: 30 },
  };
}

async function boot(t, { dir, workflows, store, onStart }) {
  const token = 'e2e-r3wb-0123456789abcdef';
  const core = makeCore(store, dir, { workflows, onStart: onStart || makeRunStarter(store) });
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
  return { base, token, browser, core, store };
}

async function openMore(page) {
  const visible = await page.evaluate(() => document.getElementById('wb-more-menu')?.hidden === false);
  if (!visible) await page.click('#wb-more-btn');
  await page.waitForSelector('#wb-more-menu:not([hidden])', { timeout: 5_000 });
}

async function openAdd(page) {
  const visible = await page.evaluate(() => document.getElementById('wb-add-menu')?.hidden === false);
  if (!visible) await page.click('#wb-add-btn');
  await page.waitForSelector('#wb-add-menu:not([hidden])', { timeout: 5_000 });
}

async function openLibrary(page) {
  const open = await page.evaluate(() =>
    document.getElementById('graph-pane')?.classList.contains('is-library-open'),
  );
  if (!open) {
    // 从「+ → 从模板开始」进入时模板库可能在异步加载中：先等它自己打开，避免重复点击把它又切回关闭。
    const opened = await page
      .waitForFunction(
        () => document.getElementById('graph-pane')?.classList.contains('is-library-open'),
        null,
        {
          timeout: 1_500,
        },
      )
      .then(() => true)
      .catch(() => false);
    if (!opened) {
      await page.click('#wb-more-btn');
      await page.waitForSelector('#wb-more-menu:not([hidden])', { timeout: 5_000 });
      await page.click('#wb-library-item');
      await page.waitForFunction(
        () => document.getElementById('graph-pane')?.classList.contains('is-library-open'),
        null,
        { timeout: 10_000 },
      );
    }
  }
  await page.waitForSelector('#wf-templates .wf-template', { state: 'attached', timeout: 10_000 });
}

async function pickTemplate(page, name) {
  await openLibrary(page);
  const item = page.locator('#wf-templates .wf-template').filter({ hasText: name }).first();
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

test('R4 空会话→保存校验→运行绑定线程 全流程 + 头部精简', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-r3a-')));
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

  // 1) 空会话：44px 图标栏 + 单一侧栏（顶部搜索框/底部状态行）；无「更多」与旧 footer；右栏不显示。
  const shell = await page.evaluate(() => {
    const side = document.getElementById('sidebar').getBoundingClientRect();
    const rail = document.querySelector('.rail').getBoundingClientRect();
    return {
      railWidth: Math.round(rail.width),
      railBrand: Boolean(document.querySelector('.rail .rail-brand-mark')),
      railIds: [...document.querySelectorAll('.rail .rail-btn')].map((b) => b.id),
      sideWidth: Math.round(side.width),
      searchBox: Boolean(document.querySelector('.side-top #history-search')),
      newInToolbar: Boolean(document.querySelector('.toolbar #new-btn')),
      newInSidebar: Boolean(document.querySelector('#sidebar #new-btn')),
      bigNewCards: document.querySelectorAll('.side-new-session').length,
      sidebarFooter: Boolean(document.getElementById('sidebar-footer')),
      moreMenu: Boolean(
        document.getElementById('rail-more-btn') || document.getElementById('rail-more-menu'),
      ),
      statusLine: Boolean(document.getElementById('sidebar-status')),
      cwdInSidebar: Boolean(document.querySelector('#sidebar #cwd-btn')),
      cwdInComposer: Boolean(document.querySelector('.composer #cwd-btn')),
      paneVisible: document.getElementById('graph-pane')?.offsetParent !== null,
      splitterVisible: document.getElementById('workbench-splitter')?.offsetParent !== null,
      welcome: Boolean(document.getElementById('composer-welcome')),
      emptyEntry: Boolean(
        document.getElementById('graph-empty-blank') ||
        document.getElementById('graph-empty-templates') ||
        document.getElementById('graph-empty-input'),
      ),
      barControls: [...document.querySelectorAll('.composer-bar button')]
        .filter((b) => b.offsetParent !== null)
        .map((b) => b.id),
    };
  });
  assert.equal(shell.railWidth, 44, '左侧极窄图标栏 44px');
  assert.equal(shell.railBrand, true, '图标栏顶部有品牌标识');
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
  assert.ok(shell.sideWidth >= 260 && shell.sideWidth <= 280, '单一侧栏 260–280px');
  assert.equal(shell.searchBox, true, '侧栏顶部常驻搜索框');
  assert.equal(shell.newInToolbar, true, '新建只从主区顶部入口触发');
  assert.equal(shell.newInSidebar, false, '侧栏没有第二份新建入口');
  assert.equal(shell.bigNewCards, 0, '没有大号新建会话卡片');
  assert.equal(shell.sidebarFooter, false, '旧 slim footer 已删除');
  assert.equal(shell.moreMenu, false, '「更多」popover 已删除');
  assert.equal(shell.statusLine, true, '侧栏底部静默状态行存在');
  assert.equal(shell.cwdInSidebar, false, '侧栏不放工作目录');
  assert.equal(shell.cwdInComposer, true, '工作目录贴在输入框下沿');
  assert.equal(shell.paneVisible, false, '空会话默认不显示右栏');
  assert.equal(shell.splitterVisible, false);
  assert.equal(shell.welcome, false, '无「开始做什么?」大标题');
  assert.equal(shell.emptyEntry, false, '无第二套输入/模板/空白画布 CTA');
  assert.deepEqual(shell.barControls, ['attach-btn', 'harness-picker-btn', 'send-btn']);

  // 2) 顶部 + 菜单：空白流程 → 展开右栏进入编辑态。
  await page.click('#new-btn');
  await page.waitForSelector('#new-menu:not([hidden])');
  const menu = await page.locator('#new-menu button').allInnerTexts();
  assert.deepEqual(
    menu.map((text) => text.trim()),
    ['新建会话', '空白流程', '从模板开始'],
  );
  await page.click('#new-blank-item');
  await page.waitForFunction(() => document.getElementById('graph-pane')?.dataset.mode === 'edit', null, {
    timeout: 10_000,
  });
  await page.waitForSelector('#view-workflows:not([hidden])');
  await page.waitForSelector('.wf-node', { timeout: 10_000 });
  assert.equal(await page.locator('.wf-node').count(), 1);
  await page.waitForFunction(() =>
    (document.getElementById('thread-system')?.innerText || '').includes('已打开空白流程图'),
  );

  // 3) 头部精简：编辑态只有流程名 + 添加/运行/⋯；无「执行图」/分段控/副标题小字/独立模板按钮。
  const header = await page.evaluate(() => {
    const main = document.querySelector('.main').getBoundingClientRect();
    const pane = document.getElementById('graph-pane').getBoundingClientRect();
    const head = document.querySelector('.graph-pane-head');
    const visible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return getComputedStyle(el).display !== 'none' && r.width > 0 && r.height > 0;
    };
    return {
      headText: head.innerText.replace(/\s+/g, ' ').trim(),
      flowTitle: document.getElementById('wf-title')?.textContent || '',
      titleSize: parseFloat(getComputedStyle(document.getElementById('wf-title')).fontSize),
      add: visible(document.getElementById('wb-add-btn')),
      run: visible(document.getElementById('wf-run')),
      templates: visible(document.getElementById('wb-templates-btn')),
      libraryInMore: Boolean(document.querySelector('#wb-more-menu #wb-library-item')),
      more: visible(document.getElementById('wb-more-btn')),
      editToggle: visible(document.getElementById('wb-mode-edit')),
      legacyTitle: Boolean(document.getElementById('graph-pane-title')),
      modeSwitch: Boolean(document.getElementById('wb-mode-switch')),
      subTitle: Boolean(document.getElementById('wf-sub')),
      paneRatio: pane.width / main.width,
      paneVisible: pane.width > 200,
    };
  });
  assert.equal(header.legacyTitle, false, '不再有「执行图」标题');
  assert.equal(header.modeSwitch, false, '不再有「运行|编辑」描边分段控');
  assert.equal(header.headText.includes('执行图'), false);
  assert.equal(header.subTitle, false, '头部没有副标题小字');
  assert.ok(header.titleSize >= 14 && header.titleSize <= 16, `流程名字号 14–16：${header.titleSize}`);
  assert.equal(header.flowTitle.length > 0, true, '显示流程名');
  assert.equal(header.add, true, '编辑态有「添加」');
  assert.equal(header.templates, false, '编辑态不再有独立「模板」按钮');
  assert.equal(header.libraryInMore, true, '模板库统一收在 ⋯ 菜单');
  assert.equal(header.run, true, '编辑态有「运行」主按钮');
  assert.equal(header.more, true, '有「⋯」');
  assert.equal(header.editToggle, false, '编辑态不出现「编辑」');
  assert.equal(header.paneVisible, true, '空白流程自动展开右栏');
  assert.ok(
    header.paneRatio >= 0.5 && header.paneRatio <= 0.62,
    `编辑态右栏默认约 50–55%：${header.paneRatio}`,
  );

  // 4) 选中节点 ↔ 左栏联动 + 简化检查器（默认最少字段，“更多设置”折叠）。
  await page.locator('.wf-node').first().click();
  await page.waitForSelector('#wf-inspector:not([hidden])', { timeout: 5_000 });
  const inspector = await page.evaluate(() => ({
    primary: document.querySelectorAll('#wf-inspector .wf-primary-field').length,
    more: Boolean(document.querySelector('#wf-inspector .wf-more-settings')),
    moreOpen: document.querySelector('#wf-inspector .wf-more-settings')?.open === true,
    fields: [...document.querySelectorAll('#wf-inspector .wf-primary-field > span')].map((el) =>
      el.textContent.trim(),
    ),
  }));
  assert.ok(inspector.primary >= 2, '简化检查器显示最少字段');
  assert.ok(inspector.fields.includes('标题') && inspector.fields.includes('任务说明'));
  assert.ok(inspector.fields.includes('执行者'));
  assert.equal(inspector.more, true, '其余字段收进更多设置');
  assert.equal(inspector.moreOpen, false, '更多设置默认折叠');
  await page.waitForFunction(() =>
    (document.querySelector('.thread-sys-selection')?.innerText || '').includes('画布选中：任务 1'),
  );
  await page.locator('#wf-inspector .wf-primary-field input').first().fill('需求分析');
  await page.locator('#wf-inspector .wf-primary-field textarea').first().fill('整理需求并给出方案');
  await page.waitForFunction(() =>
    (document.querySelector('.thread-sys-selection')?.innerText || '').includes('画布选中：需求分析'),
  );

  // 5) ＋ 添加：复核自动接在选中节点后（无需拖线/填字段）。
  await openAdd(page);
  const ops = await page.locator('#wb-add-menu .wb-menu-item').allInnerTexts();
  for (const label of ['任务', '并行组', '复核', '条件', '迭代', '汇总', '触发器']) {
    assert.ok(
      ops.some((text) => text.includes(label)),
      `添加菜单应包含 ${label}`,
    );
  }
  await page.click('#wb-add-review');
  await page.waitForFunction(() => document.querySelectorAll('.wf-node').length === 2, null, {
    timeout: 5_000,
  });
  await page.waitForFunction(() =>
    (document.getElementById('thread-system')?.innerText || '').includes('已添加：复核'),
  );
  const verifyNode = page.locator('.wf-node').filter({ hasText: '独立复核' });
  assert.equal(await verifyNode.count(), 1);
  assert.equal((await page.locator('.wf-edge').count()) >= 1, true, '自动连线');
  await verifyNode.click();
  await page.waitForFunction(() =>
    (document.getElementById('wf-inspector')?.innerText || '').includes('验证者'),
  );

  // 6) 校验错误同步到左侧（清空标题触发保存校验失败），恢复后保存。
  await page.locator('#wf-inspector .wf-primary-field input').first().fill('');
  await openMore(page);
  await page.click('#wf-save');
  await page.waitForFunction(
    () => (document.getElementById('thread-system')?.innerText || '').includes('校验未通过'),
    null,
    { timeout: 5_000 },
  );
  await page.locator('#wf-inspector .wf-primary-field input').first().fill('独立复核');
  await openMore(page);
  await page.click('#wf-save');
  await page.waitForFunction(() =>
    (document.getElementById('thread-system')?.innerText || '').includes('已保存模板'),
  );
  const savedSummary = workflows.list().find((item) => item.name === '未命名工作流');
  assert.ok(savedSummary && savedSummary.id, '保存后服务端存在模板');
  const saved = workflows.get(savedSummary.id);
  assert.equal(saved.graph.tasks.length, 2);
  assert.equal(saved.graph.tasks[0].title, '需求分析');

  // 7) 运行：右侧切到实时运行图，头部为流程名 + 轻量「编辑」/「模板」/⋯，无「执行图」。
  await page.click('#wf-run');
  await page.waitForFunction(() => document.getElementById('graph-pane')?.dataset.mode === 'run', null, {
    timeout: 10_000,
  });
  await page.waitForSelector('.graph-node[data-node-id]', { timeout: 10_000 });
  assert.equal(await page.locator('.graph-node').count(), 2);
  await page.waitForSelector('#channels .channel[data-step-id]', { timeout: 10_000 });
  await page.waitForFunction(() =>
    (document.getElementById('thread-system')?.innerText || '').includes('已从工作流启动运行'),
  );
  await page.waitForFunction(
    () => (document.getElementById('history-list')?.innerText || '').includes('未命名工作流'),
    null,
    { timeout: 10_000 },
  );
  const runHeader = await page.evaluate(() => {
    const hidden = (id) => {
      const el = document.getElementById(id);
      if (!el) return true;
      const r = el.getBoundingClientRect();
      return getComputedStyle(el).display === 'none' || r.width === 0;
    };
    const head = document.querySelector('.graph-pane-head');
    return {
      text: head.innerText.replace(/\s+/g, ' ').trim(),
      flowTitle: document.getElementById('wf-title')?.textContent || '',
      editVisible: !hidden('wb-mode-edit'),
      templatesVisible: !hidden('wb-templates-btn'),
      libraryInMore: Boolean(document.querySelector('#wb-more-menu #wb-library-item')),
      duplicateCollapseInMenu: Boolean(document.getElementById('wb-run-collapse-item')),
      duplicateEditInMenu: Boolean(document.getElementById('wb-run-edit-item')),
      editLabel: (document.getElementById('wb-mode-edit')?.textContent || '').trim(),
      moreVisible: !hidden('wb-more-btn'),
      addHidden: hidden('wb-add-btn'),
      runHidden: hidden('wf-run'),
      edgeMode: document.getElementById('graph-pane')?.dataset.mode,
    };
  });
  assert.equal(runHeader.edgeMode, 'run');
  assert.equal(runHeader.text.includes('执行图'), false, '运行态头部也没有「执行图」');
  assert.equal(runHeader.flowTitle.includes('未命名工作流') || runHeader.flowTitle === '未命名流程', true);
  assert.equal(runHeader.editVisible, true, '运行态保留轻量「编辑草稿」切换');
  assert.equal(runHeader.editLabel, '编辑草稿', '运行态入口文案为「编辑草稿」');
  assert.equal(runHeader.templatesVisible, false, '运行态不再有独立模板按钮');
  assert.equal(runHeader.libraryInMore, true, '模板库唯一收在 ⋯ 菜单');
  assert.equal(runHeader.duplicateCollapseInMenu, false, '⋯ 里没有重复的折叠画布');
  assert.equal(runHeader.duplicateEditInMenu, false, '⋯ 里没有重复的编辑草稿');
  assert.equal(runHeader.moreVisible, true, '运行态保留「⋯」');
  assert.equal(runHeader.addHidden, true, '运行态不显示「添加」');
  assert.equal(runHeader.runHidden, true, '运行态不显示「运行」');
  assert.equal(
    await page.evaluate(() => {
      const el = document.getElementById('wb-toolbar-canvas');
      return Boolean(el);
    }),
    false,
  );
  // 运行态节点 ↔ 左栏消息联选保持。
  await page.locator('.graph-node').first().click();
  await page.waitForSelector('#node-inspector:not([hidden])', { timeout: 5_000 });
  await page.waitForFunction(() => document.querySelector('#channels .channel.is-linked') !== null);
  await page.click('#inspector-close');
  await page.waitForFunction(() => document.getElementById('node-inspector')?.hidden === true);
  await page.evaluate(() => document.querySelector('#channels .channel .ch-body')?.click());
  await page.waitForFunction(() => document.querySelector('.graph-node.is-selected') !== null, null, {
    timeout: 5_000,
  });

  // 8) 顶部 + → 新建会话：清空舞台并收起右栏，回到极简空会话；footer 仍可用。
  await page.click('#new-btn');
  await page.waitForSelector('#new-menu:not([hidden])');
  await page.click('#new-session-item');
  await page.waitForFunction(() => document.getElementById('window')?.classList.contains('is-empty-session'));
  await page.waitForFunction(() => document.getElementById('graph-pane')?.offsetParent === null, null, {
    timeout: 5_000,
  });
  assert.equal(await page.locator('#graph-pane').getAttribute('data-mode'), 'run');
  assert.equal(await page.locator('.composer #cwd-btn').isVisible(), true, '输入框下沿的工作目录仍在');
  assert.equal(await page.locator('#sidebar #cwd-btn').count(), 0, '侧栏没有工作目录');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('R4 主区「新建 → 从模板开始」→ 模板抽屉→改一处→运行；模板操作在 ⋯ 可达', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-r3b-')));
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

  // 1) 空会话 → + → 从模板开始：展开右栏并打开模板库抽屉。
  assert.equal(await page.locator('#graph-pane').isVisible(), false, '空会话默认没有右栏');
  await page.click('#new-btn');
  await page.waitForSelector('#new-menu:not([hidden])');
  await page.click('#new-template-item');
  await page.waitForFunction(
    () => document.getElementById('graph-pane')?.classList.contains('is-library-open'),
    null,
    { timeout: 10_000 },
  );
  await page.waitForSelector('#wf-templates .wf-template', { state: 'attached', timeout: 10_000 });
  assert.equal(await page.locator('#graph-pane').isVisible(), true, '从模板开始后展开右栏');
  assert.equal(await page.locator('#side-workflows').isVisible(), true);
  const lib = await page.evaluate(() => ({
    insidePane: Boolean(document.querySelector('#graph-pane #side-workflows')),
    search: Boolean(document.getElementById('wf-template-search')),
    domain: Boolean(document.getElementById('wf-template-domain')),
    risk: Boolean(document.getElementById('wf-template-risk')),
    tag: Boolean(document.getElementById('wf-template-tag')),
    examples: Boolean(document.getElementById('wf-examples')),
    blank: Boolean(document.getElementById('wf-new')),
    actions: ['wb-lib-import', 'wb-lib-export', 'wb-lib-copy', 'wb-lib-delete'].every((id) =>
      Boolean(document.getElementById(id)),
    ),
    libraryInMore: Boolean(document.querySelector('#wb-more-menu #wb-library-item')),
  }));
  assert.deepEqual(lib, {
    insidePane: true,
    search: true,
    domain: true,
    risk: true,
    tag: true,
    examples: true,
    blank: false,
    actions: false,
    libraryInMore: true,
  });

  // 搜索 + 标签筛选。
  await page.fill('#wf-template-search', '快速');
  await page.waitForFunction(() => document.querySelectorAll('#wf-templates .wf-template').length === 1);
  assert.match(await page.locator('#wf-templates .wf-template').innerText(), /快速交付/);
  await page.fill('#wf-template-search', '');
  await page.waitForFunction(() => document.querySelectorAll('#wf-templates .wf-template').length === 2);
  await page.selectOption('#wf-template-tag', '评审');
  await page.waitForFunction(() => document.querySelectorAll('#wf-templates .wf-template').length === 1);
  await page.selectOption('#wf-template-tag', '');
  await page.waitForFunction(() => document.querySelectorAll('#wf-templates .wf-template').length === 2);
  // 示例入口仍在模板库抽屉内。
  await page.click('#wf-examples');
  await page.waitForSelector('#wf-example-dialog[open]', { timeout: 5_000 });
  assert.match(await page.locator('#wf-example-dialog').innerText(), /并行评审/);
  await page.click('#wf-example-close');
  await page.waitForFunction(() => !document.querySelector('#wf-example-dialog')?.open);

  // 2) 打开模板 → 改一处 → 运行（3 个动作）。
  await page.locator('#wf-templates .wf-template').filter({ hasText: '方案评审流' }).first().click();
  await page.waitForFunction(
    () =>
      document.getElementById('graph-pane')?.dataset.mode === 'edit' &&
      !document.getElementById('graph-pane')?.classList.contains('is-library-open'),
    null,
    { timeout: 10_000 },
  );
  await page.waitForSelector('.wf-node', { timeout: 10_000 });
  assert.equal(await page.locator('.wf-node').count(), 2);
  await page.waitForFunction(() =>
    (document.getElementById('thread-system')?.innerText || '').includes('已打开模板「方案评审流」'),
  );
  assert.equal(await page.locator('#wf-title').innerText(), '方案评审流');
  await page.locator('.wf-node').first().click();
  await page.waitForSelector('#wf-inspector:not([hidden])', { timeout: 5_000 });
  await page.locator('#wf-inspector .wf-primary-field input').first().fill('需求分析（改）');
  await page.click('#wf-run');
  await page.waitForFunction(() => document.getElementById('graph-pane')?.dataset.mode === 'run', null, {
    timeout: 10_000,
  });
  await page.waitForSelector('.graph-node[data-node-id]', { timeout: 10_000 });
  await page.waitForFunction(
    () => (document.querySelector('.graph-node .gn-title')?.textContent || '').includes('需求分析（改）'),
    null,
    { timeout: 10_000 },
  );
  const updated = workflows.get(workflows.list().find((item) => item.name === '方案评审流').id);
  assert.equal(updated.graph.tasks[0].title, '需求分析（改）', '运行前自动保存了修改');
  assert.ok(updated.version >= 2, '模板生成新版本');

  // 3) 模板库里的复制动作可达。
  await openLibrary(page);
  await page.locator('#wf-templates .wf-template').filter({ hasText: '快速交付' }).first().click();
  await page.waitForFunction(
    () =>
      document.getElementById('graph-pane')?.dataset.mode === 'edit' &&
      !document.getElementById('graph-pane')?.classList.contains('is-library-open'),
    null,
    { timeout: 10_000 },
  );
  await openMore(page);
  await page.click('#wf-copy');
  await page.waitForFunction(
    () => document.querySelectorAll('#wf-templates .wf-template').length === 3,
    null,
    {
      timeout: 10_000,
    },
  );
  assert.equal(
    workflows.list().some((item) => item.name.includes('快速交付') && item.id !== workflows.list()[0].id),
    true,
  );
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('R4 运行态↔编辑态切换不覆盖旧运行快照，版本历史/高级编辑可达', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-r3c-')));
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
  await page.click('#new-btn');
  await page.waitForSelector('#new-menu:not([hidden])');
  await page.click('#new-template-item');
  await pickTemplate(page, '方案评审流');
  assert.equal(await page.locator('.wf-node').count(), 2);

  await page.locator('.wf-node').first().click();
  await page.waitForSelector('#wf-inspector:not([hidden])', { timeout: 5_000 });
  await page.locator('#wf-inspector .wf-primary-field input').first().fill('第一版标题');
  await page.click('#wf-run');
  await page.waitForFunction(() => document.getElementById('graph-pane')?.dataset.mode === 'run', null, {
    timeout: 10_000,
  });
  await page.waitForSelector('.graph-node[data-node-id]', { timeout: 10_000 });
  const runId = store.list()[0].id;
  const oldRun = store.get(runId);
  assert.equal(oldRun.workflowVersion, 2, '运行记录冻结在启动时的模板版本');
  assert.equal(oldRun.design.tasks[0].title, '第一版标题');
  const oldRunTitle = oldRun.design.tasks[0].title;
  const oldTaskCount = oldRun.design.tasks.length;

  // 切回编辑：点击头部轻量「编辑」文字按钮恢复同一线程草稿，不读取/不覆盖旧运行快照。
  await page.click('#wb-mode-edit');
  await page.waitForFunction(() => document.getElementById('graph-pane')?.dataset.mode === 'edit', null, {
    timeout: 10_000,
  });
  await page.waitForSelector('.wf-node', { timeout: 10_000 });
  assert.equal(await page.locator('.wf-node').count(), 2);
  await page.locator('.wf-node').first().click();
  await page.waitForSelector('#wf-inspector:not([hidden])', { timeout: 5_000 });
  assert.equal(
    await page.locator('#wf-inspector .wf-primary-field input').first().inputValue(),
    '第一版标题',
  );
  await page.locator('#wf-inspector .wf-primary-field input').first().fill('第二版标题');
  await openMore(page);
  await page.click('#wf-save');
  await page.waitForTimeout(400);
  const currentSummary = workflows.list().find((item) => item.id === oldRun.workflowId);
  const currentTemplate = workflows.get(currentSummary.id);
  assert.equal(currentTemplate.graph.tasks[0].title, '第二版标题');
  assert.ok(currentTemplate.version > oldRun.workflowVersion, '模板生成新版本');
  assert.equal(store.get(runId).design.tasks[0].title, oldRunTitle, '旧运行快照不被覆盖');
  assert.equal(store.get(runId).design.tasks.length, oldTaskCount);

  // 运行态只读：点回历史里的旧运行仍展示旧运行图（第一版标题），不改写快照。
  await page.evaluate(() => document.querySelector('#history-list .history')?.click());
  await page.waitForFunction(() => document.getElementById('graph-pane')?.dataset.mode === 'run', null, {
    timeout: 10_000,
  });
  await page.waitForSelector('.graph-node[data-node-id]', { timeout: 10_000 });
  assert.match(await page.locator('.graph-node .gn-title').first().innerText(), /第一版标题/);

  // 运行态 ⋯ 严格唯一：只有模板库/全屏画布，不再有重复的编辑草稿/折叠画布/保存。
  await openMore(page);
  const runMenu = await page.locator('#wb-more-menu button:visible').allInnerTexts();
  assert.deepEqual(
    runMenu.map((text) => text.trim()),
    ['模板库', '全屏画布'],
    '运行态 ⋯ 只保留模板库与全屏画布',
  );
  assert.equal(
    runMenu.some((text) => text.includes('编辑草稿')),
    false,
    '运行态 ⋯ 不再重复编辑草稿',
  );
  assert.equal(
    runMenu.some((text) => text.includes('折叠画布')),
    false,
    '运行态 ⋯ 不再重复折叠画布',
  );
  await page.keyboard.press('Escape');
  await page.waitForSelector('#wb-more-menu', { state: 'hidden' });
  // 运行态唯一「编辑草稿」入口在头部。
  assert.equal((await page.locator('#wb-mode-edit').innerText()).trim(), '编辑草稿');
  await page.click('#wb-mode-edit');
  await page.waitForFunction(() => document.getElementById('graph-pane')?.dataset.mode === 'edit', null, {
    timeout: 10_000,
  });
  await page.waitForSelector('.wf-node', { timeout: 10_000 });
  await page.locator('.wf-node').first().click();
  await page.waitForSelector('#wf-inspector:not([hidden])', { timeout: 5_000 });
  assert.equal(
    await page.locator('#wf-inspector .wf-primary-field input').first().inputValue(),
    '第二版标题',
  );

  // 版本历史入口在 ⋯ → 版本历史，打开检查器模板页签。
  await openMore(page);
  await page.click('#wb-history-btn');
  await page.waitForSelector('#wf-inspector .wf-history-row', { timeout: 10_000 });
  assert.match(await page.locator('#wf-inspector').innerText(), /版本/);
  // 高级编辑开关：可展开全部节点类型与完整字段。
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#wf-inspector').isVisible(), false, 'Esc 关闭节点检查器抽屉');
  await openMore(page);
  await page.click('#wb-advanced-toggle');
  await page.waitForFunction(() => document.getElementById('graph-pane')?.dataset.advanced === 'true');
  assert.equal(await page.locator('#wf-add').isVisible(), true, '高级编辑显示全部节点类型');
  assert.equal(await page.locator('#wf-grid').isVisible(), true);
  // 进入运行态后用顶部唯一画布开关折叠/展开右栏，不再保留重复竖条按钮。
  await page.click('#wf-run');
  await page.waitForFunction(() => document.getElementById('graph-pane')?.dataset.mode === 'run', null, {
    timeout: 10_000,
  });
  await page.click('#wb-toggle-canvas');
  await page.waitForFunction(() => document.querySelector('.main')?.classList.contains('is-graph-collapsed'));
  assert.equal(await page.locator('#wb-toggle-canvas').isVisible(), true, '折叠后顶部唯一画布开关可见');
  assert.equal(await page.locator('#graph-expand-btn').count(), 0, '不再有重复的竖条展开按钮');
  assert.equal(await page.locator('#graph-collapse-btn').count(), 0, '不再有重复的头部折叠按钮');
  await page.click('#wb-toggle-canvas');
  await page.waitForFunction(
    () => !document.querySelector('.main')?.classList.contains('is-graph-collapsed'),
  );
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('R4 旧深链重定向、自然语言改图、窄屏 390、暗色与键盘', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-r3d-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(path.join(dir, 'sessions.json'));
  const { workflows } = seedWorkflows(dir);
  const ready = await boot(t, { dir, workflows, store });
  if (ready.skip) return skipWithoutBrowser(t, ready.skip);
  const { base, token, browser } = ready;
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.emulateMedia({ colorScheme: 'dark' });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.addInitScript(() => {
    try {
      localStorage.setItem('icolink.view', 'workflows');
    } catch {
      /* 隐私模式下忽略 */
    }
  });
  await page.goto(`${base}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });

  // 1) 旧 `icolink.view='workflows'` 深链重定向到会话 + 右侧模板库抽屉（空会话也展开右栏）。
  await page.waitForFunction(
    () => document.getElementById('graph-pane')?.classList.contains('is-library-open'),
    null,
    { timeout: 10_000 },
  );
  assert.equal(await page.evaluate(() => document.body.dataset.view), 'sessions');
  await page.waitForSelector('#wf-templates .wf-template', { state: 'attached', timeout: 10_000 });
  assert.equal(await page.locator('#side-workflows').isVisible(), true);

  // 2) 选模板 → 编辑态 → 对话最小改图。
  await page.locator('#wf-templates .wf-template').filter({ hasText: '方案评审流' }).first().click();
  await page.waitForFunction(
    () =>
      document.getElementById('graph-pane')?.dataset.mode === 'edit' &&
      !document.getElementById('graph-pane')?.classList.contains('is-library-open'),
    null,
    { timeout: 10_000 },
  );
  await page.waitForSelector('.wf-node', { timeout: 10_000 });
  await page.locator('.wf-node.kind-agent').first().click();
  await page.waitForSelector('#wf-inspector:not([hidden])', { timeout: 5_000 });
  await page.fill('#prompt', '加复核');
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
  await page.click('#send-btn');
  await page.waitForFunction(() => document.querySelectorAll('.wf-node').length === 3, null, {
    timeout: 5_000,
  });
  await page.waitForFunction(() =>
    (document.getElementById('thread-system')?.innerText || '').includes(
      '已按对话更新草稿：加了一步独立复核',
    ),
  );
  assert.equal(await page.inputValue('#prompt'), '', '改图成功后清空输入');
  if (await page.locator('#wf-inspector').isVisible()) await page.keyboard.press('Escape');
  await page.locator('.wf-node.kind-agent').first().click();
  await page.waitForSelector('#wf-inspector:not([hidden])', { timeout: 5_000 });
  await page.fill('#prompt', '把执行者换成 dsh');
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
  await page.click('#send-btn');
  await page.waitForFunction(() =>
    (document.getElementById('thread-system')?.innerText || '').includes('已把「分析」的执行者改为 dsh'),
  );
  const harnessValue = await page.locator('#wf-inspector .wf-primary-field select').first().inputValue();
  assert.equal(harnessValue, 'dsh');
  await page.fill('#prompt', '把执行者换成不存在的模型');
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
  await page.click('#send-btn');
  await page.waitForFunction(() =>
    (document.getElementById('thread-system')?.innerText || '').includes('没有找到执行者'),
  );
  assert.equal(await page.inputValue('#prompt'), '把执行者换成不存在的模型', '失败不吞原文');
  await page.fill('#prompt', '');
  if (await page.locator('#wf-inspector').isVisible()) await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.getElementById('wf-inspector')?.hidden === true);

  // 3) 键盘：Esc 关闭菜单并归还焦点；Ctrl+K 命令面板仍可用。
  await openMore(page);
  await page.keyboard.press('Escape');
  await page.waitForSelector('#wb-more-menu', { state: 'hidden' });
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'wb-more-btn');
  await page.keyboard.press('Control+k');
  await page.waitForSelector('#command-palette[open]', { timeout: 5_000 });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.getElementById('command-palette')?.open);

  // 暗色冷峻石墨：画布容器背景较暗。
  const dark = await page.evaluate(() => {
    const parse = (value) => (value.match(/[\d.]+/g) || []).map(Number).slice(0, 3);
    const lum = ([r, g, b]) => {
      const lin = [r, g, b].map((v) => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
    };
    const pane = document.getElementById('graph-pane');
    const canvas = document.querySelector('.wf-canvas');
    return {
      paneLum: lum(parse(getComputedStyle(pane).backgroundColor)),
      canvasLum: lum(parse(getComputedStyle(canvas).backgroundColor)),
    };
  });
  assert.ok(dark.paneLum < 0.2 && dark.canvasLum < 0.2, `暗色画布应保持深色：${JSON.stringify(dark)}`);

  // 4) 窄屏 390：单栏 + 画布页签全屏，模板抽屉/编辑态/检查器不横向溢出。
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForSelector('#wb-tab-graph', { timeout: 5_000 });
  await page.click('#wb-tab-graph');
  await page.waitForFunction(() => document.getElementById('graph-pane')?.offsetParent !== null, null, {
    timeout: 5_000,
  });
  const overflow = async () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok((await overflow()) <= 1, '窄屏编辑态无横向溢出');
  await page.locator('.wf-node').first().click();
  await page.waitForSelector('#wf-inspector:not([hidden])', { timeout: 5_000 });
  const drawer = await page.evaluate(() => {
    const r = document.getElementById('wf-inspector').getBoundingClientRect();
    return { left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width) };
  });
  assert.ok(
    drawer.width >= 300 && drawer.right <= 391 && drawer.left >= 0,
    `检查器窄屏全宽抽屉：${JSON.stringify(drawer)}`,
  );
  assert.ok((await overflow()) <= 1, '窄屏检查器抽屉无横向溢出');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.getElementById('wf-inspector')?.hidden === true);
  await openLibrary(page);
  assert.ok((await overflow()) <= 1, '窄屏模板库无横向溢出');
  await page.keyboard.press('Escape');
  await page.waitForFunction(
    () => !document.getElementById('graph-pane')?.classList.contains('is-library-open'),
  );
  await page.click('#wb-tab-chat');
  await page.waitForFunction(() => document.getElementById('stage')?.offsetParent !== null);
  await page.click('#wb-tab-graph');
  await page.waitForFunction(() => document.getElementById('graph-pane')?.offsetParent !== null);
  const narrowWidth = await page.evaluate(() =>
    Math.round(document.getElementById('graph-pane').getBoundingClientRect().width),
  );
  assert.ok(narrowWidth >= 300, `窄屏画布页签应全屏可用：${narrowWidth}`);
  assert.ok((await overflow()) <= 1, '窄屏全屏画布无横向溢出');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});
