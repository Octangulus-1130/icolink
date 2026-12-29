/* eslint-disable max-lines-per-function -- 端到端旅程按阶段线性展开，便于逐段核对断言与截图语义。 */
/**
 * R3 极简外壳端到端验收：无 48px 图标栏、空会话无右栏/无大标题/无第二输入、
 * 输入区仅 Harness + 附件 + 发送、侧栏 footer（cwd/收件箱/更多）、顶部 + 菜单、
 * 侧栏搜索/筛选、窄屏抽屉、命令面板、主题切换、收件箱与自动化入口。
 * 使用临时 Store 与假 core，不调用真实 Harness 额度。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';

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

function makeCore(store, dir, { onStart = null, recovery = [] } = {}) {
  return {
    workflows: { list: () => [] },
    ...(recovery.length ? { recovery: { scan: () => recovery } } : {}),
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
      start: async (input) => {
        if (onStart) return onStart(input);
        throw new Error('unexpected start');
      },
      cancel: () => null,
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
      knowledgeOf: () => null,
    },
    audit: {
      status: () => ({ writable: true }),
      append: () => {},
      prune: () => null,
      retentionDays: 30,
    },
  };
}

async function boot(t, options) {
  const { store, dir, recovery = [] } = options;
  const token = 'e2e-redesign-0123456789ab';
  const core = makeCore(store, dir, { ...options, recovery });
  if (Array.isArray(options.runs)) {
    core.store = {
      ...core.store,
      list: () => options.runs,
      get: (id) => options.runs.find((item) => item.id === id) || null,
      storage: { readRun: (id) => options.runs.find((item) => item.id === id) || null },
      setRetention: () => null,
    };
  }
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
  return { base, token, browser, store, dir };
}

function seek(dir, index, extra = {}) {
  const at = new Date(Date.parse('2026-12-10T02:00:00.000Z') - index * 60_000).toISOString();
  return {
    id: `run_r3side${String(index).padStart(4, '0')}`,
    prompt: `会话标题 ${index}`,
    mode: index % 2 ? 'broadcast' : 'roundtable',
    cwd: dir,
    workspace: dir,
    harnessIds: ['workbuddy'],
    state: 'COMPLETED',
    outcome: 'ok',
    rounds: 1,
    synthesize: false,
    createdAt: at,
    startedAt: at,
    endedAt: at,
    archivedAt: null,
    steps: [],
    events: [],
    materials: [],
    citations: [],
    failures: [],
    ...extra,
  };
}

test('R4 空会话外壳：44px 图标栏/无右栏/无大标题/底部停靠输入区，输入区只留必需控件', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-r3a-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(path.join(dir, 'sessions.json'));
  let startedRunId = '';
  const ready = await boot(t, {
    store,
    dir,
    onStart: (input) => {
      const run = store.createRun({
        prompt: input.prompt,
        mode: 'lead',
        cwd: dir,
        harnessIds: input.harnessIds,
        workspace: input.workspace || dir,
        graph: {
          tasks: [
            {
              id: 't1',
              title: '回答',
              status: 'RUNNING',
              assignedHarness: input.harnessIds[0],
              dependencies: [],
              artifacts: [],
              reviews: [],
            },
          ],
        },
      });
      startedRunId = run.id;
      store.updateRun(run.id, { state: 'RUNNING' });
      const step = store.addStep(run.id, {
        harnessId: input.harnessIds[0],
        name: 'WorkBuddy',
        label: '回答',
        taskId: 't1',
      });
      store.updateStep(run.id, step.id, { state: 'RUNNING' });
      return store.get(run.id);
    },
  });
  if (ready.skip) return skipWithoutBrowser(t, ready.skip);
  const { base, token, browser } = ready;
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.route('**/api/budget/preflight', (route) =>
    route.fulfill({
      status: 200,
      json: {
        budget: { limits: { maxTokens: 200000, maxCostUsd: 6.25 }, policy: 'ask' },
        usageSupport: [
          { harnessId: 'workbuddy', name: 'WorkBuddy', controllable: { tokens: false, cost: false } },
        ],
        usageSupportControllable: { tokens: 'none', cost: 'none' },
        usage: {
          week: {
            runs: 2,
            tokens: { value: 1200, source: 'measured' },
            costUsd: { value: 0.02, source: 'measured' },
          },
          month: {
            runs: 5,
            tokens: { value: 4000, source: 'measured' },
            costUsd: { value: 0.08, source: 'measured' },
          },
          remaining: { week: {}, month: {} },
        },
        history: { sampleCount: 2, durationMs: { min: 1000, max: 2000 } },
      },
    }),
  );
  await page.goto(`${base}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });

  // 1) 外壳：44px 极窄图标栏 + 260–280px 会话侧栏 + 主区顶部极简标签头 + 底部停靠输入区。
  const shell = await page.evaluate(() => {
    const side = document.getElementById('sidebar').getBoundingClientRect();
    const rail = document.querySelector('.rail').getBoundingClientRect();
    const main = document.querySelector('.main').getBoundingClientRect();
    const win = document.getElementById('window').getBoundingClientRect();
    const btn = (id) => {
      const el = document.getElementById(id);
      const r = el?.getBoundingClientRect();
      return { w: Math.round(r?.width || 0), h: Math.round(r?.height || 0) };
    };
    const comp = document.getElementById('composer').getBoundingClientRect();
    const box = document.querySelector('.composer-box').getBoundingClientRect();
    const cwd = document.getElementById('cwd-btn').getBoundingClientRect();
    const toolbar = document.querySelector('.toolbar').getBoundingClientRect();
    return {
      rail: btn('rail'),
      sideWidth: Math.round(side.width),
      mainLeft: Math.round(main.left),
      railAtWindowLeft: Math.abs(rail.left - win.left) <= 1,
      railIds: [...document.querySelectorAll('.rail .rail-btn')].map((b) => b.id),
      sideAtRail: Math.abs(side.left - rail.right) <= 1,
      sideTopSearch: Boolean(document.querySelector('.side-top #history-search')),
      searchBox: btn('history-search'),
      filterBtn: btn('history-filter-toggle'),
      hideBtn: btn('hide-sidebar'),
      newBtn: btn('new-btn'),
      newBtnInToolbar: Boolean(document.querySelector('.toolbar #new-btn')),
      newBtnInSidebar: Boolean(document.querySelector('#sidebar #new-btn')),
      newBtnSize: { h: Math.round(document.querySelector('#new-btn').getBoundingClientRect().height) },
      modalTitle: [...document.querySelectorAll('#sidebar h1, #sidebar .side-title')].length,
      brandInRail: Boolean(document.querySelector('.rail .rail-brand-mark')),
      noMore: !document.getElementById('rail-more-btn') && !document.getElementById('rail-more-menu'),
      noSidebarFooter: !document.getElementById('sidebar-footer'),
      statusLine: Boolean(document.getElementById('sidebar-status')),
      cwdInSidebar: Boolean(document.querySelector('#sidebar #cwd-btn')),
      cwdInComposer: Boolean(document.querySelector('.composer #cwd-btn')),
      cwdBelowBox: cwd.top >= box.bottom - 1 && cwd.bottom <= comp.bottom + 1,
      cwdLeftAligned: Math.abs(cwd.left - box.left) <= 12,
      welcome: Boolean(document.getElementById('composer-welcome')),
      welcomeText: document.body.innerText.includes('开始做什么'),
      paneVisible: document.getElementById('graph-pane')?.offsetParent !== null,
      splitterVisible: document.getElementById('workbench-splitter')?.offsetParent !== null,
      emptyClass: document.getElementById('window').classList.contains('is-empty-session'),
      composerCentered: Math.abs((comp.left + comp.right) / 2 - (main.left + main.right) / 2) < 8,
      composerDocked: main.bottom - comp.bottom <= 24 && comp.top > toolbar.bottom + 200,
      placeholder: document.getElementById('prompt')?.getAttribute('placeholder') || '',
      barText: document.querySelector('.composer-bar')?.innerText || '',
      barControls: [...document.querySelectorAll('.composer-bar button')]
        .filter((b) => b.offsetParent !== null)
        .map((b) => b.id),
      pageText: document.body.innerText,
    };
  });
  assert.equal(shell.rail.w, 44, `左侧极窄图标栏应为 44px：${JSON.stringify(shell.rail)}`);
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
  assert.ok(shell.sideWidth >= 260 && shell.sideWidth <= 280, `侧栏宽 260–280：${shell.sideWidth}`);
  const winLeft = await page.evaluate(() =>
    Math.round(document.getElementById('window').getBoundingClientRect().left),
  );
  assert.equal(shell.railAtWindowLeft, true, '图标栏从窗口最左开始');
  assert.equal(shell.sideAtRail, true, '侧栏紧贴图标栏右侧');
  assert.ok(Math.abs(shell.mainLeft - (winLeft + 44 + shell.sideWidth)) <= 2, '主区紧贴侧栏右侧');
  assert.equal(shell.modalTitle, 0, '侧栏没有大号「会话」标题');
  assert.equal(shell.brandInRail, true, '品牌标识在图标栏顶部');
  for (const [name, box] of [
    ['筛选', shell.filterBtn],
    ['折叠侧栏', shell.hideBtn],
  ]) {
    assert.ok(box.w === 28 && box.h === 28, `${name} 按钮应为 28px 纯图标：${JSON.stringify(box)}`);
  }
  assert.ok(
    shell.searchBox.w >= 120 && shell.searchBox.h >= 26,
    `侧栏顶部常驻搜索框：${JSON.stringify(shell.searchBox)}`,
  );
  assert.equal(shell.sideTopSearch, true, '搜索框位于侧栏顶部');
  assert.equal(shell.newBtnInToolbar, true, '新建唯一入口在主区顶部');
  assert.equal(shell.newBtnInSidebar, false, '侧栏不放第二份新建入口');
  assert.ok(shell.newBtnSize.h >= 26 && shell.newBtnSize.h <= 34, '新建按钮紧凑');
  assert.equal(shell.noMore, true, '「更多」popover 已删除');
  assert.equal(shell.noSidebarFooter, true, '旧 slim footer 已删除');
  assert.equal(shell.statusLine, true, '侧栏底部静默状态行存在');
  assert.equal(shell.cwdInSidebar, false, '侧栏不放工作目录');
  assert.equal(shell.cwdInComposer, true, '工作目录贴在输入框下沿');
  assert.equal(shell.cwdBelowBox, true, '工作目录紧贴输入框下沿');
  assert.equal(shell.cwdLeftAligned, true, '工作目录与输入框左边缘对齐');
  assert.equal(shell.welcome, false, '大标题「开始做什么?」已删除');
  assert.equal(shell.welcomeText, false, '页面不出现「开始做什么」');
  assert.equal(shell.emptyClass, true);
  assert.equal(shell.paneVisible, false, '空会话不显示右栏');
  assert.equal(shell.splitterVisible, false, '空会话不显示分隔条');
  assert.equal(shell.composerCentered, true, '输入面板水平居中');
  assert.equal(shell.composerDocked, true, '输入面板底部停靠，不居中漂浮');
  assert.equal(shell.placeholder, '描述任务…');

  // 输入区只留：附件 + / 模型 · 自动 ▾ / 发送；无第二套输入/空画布文案/并行发送句/旧选项。
  assert.deepEqual(shell.barControls, ['attach-btn', 'harness-picker-btn', 'send-btn']);
  assert.equal(shell.barText.includes('模型 · 自动'), true, '模型触发器默认显示「模型 · 自动」');
  assert.equal(shell.barText.includes('Harness 2'), false, '不再显示裸 Harness N');
  assert.equal(shell.barText.includes('将并行发送给'), false, '不再出现「将并行发送给 N 个 Harness」');
  for (const banned of [
    '执行图会出现在这里',
    '空白画布',
    '从模板开始',
    '描述流程',
    '执行选项',
    '结束后汇总',
    '汇总者',
    '本次完全访问',
    '选项',
  ]) {
    assert.equal(shell.pageText.includes(banned), false, `页面不应出现冗余文案「${banned}」`);
  }
  for (const id of [
    'composer-welcome',
    'options-btn',
    'composer-options',
    'cost-btn',
    'cost-popover',
    'send-scope',
    'selection-chip',
    'graph-empty-blank',
    'graph-empty-templates',
    'graph-empty-input',
    'graph-empty-generate',
    'rail-more-btn',
    'rail-more-menu',
  ]) {
    const info = await page.evaluate((target) => {
      const el = document.getElementById(target);
      return el ? { text: el.innerText.trim(), tag: el.tagName } : null;
    }, id);
    assert.equal(info, null, `#${id} 不应存在`);
  }
  const toggleInfo = await page.evaluate(() => {
    const el = document.getElementById('wb-toggle-canvas');
    return el ? { text: el.innerText.trim(), label: el.getAttribute('aria-label') } : null;
  });
  assert.ok(toggleInfo && toggleInfo.text === '', '画布开关是纯图标按钮（无「隐藏画布」文字）');
  assert.match(toggleInfo.label, /画布/, '画布开关有 tooltip/aria-label');

  // 2) 主区顶部「新建」菜单：新建会话 / 空白流程 / 从模板开始。
  await page.click('#new-btn');
  await page.waitForSelector('#new-menu:not([hidden])');
  const menuItems = await page.locator('#new-menu button').allInnerTexts();
  assert.deepEqual(
    menuItems.map((text) => text.trim()),
    ['新建会话', '空白流程', '从模板开始'],
  );
  const menuBox = await page.evaluate(() => {
    const r = document.getElementById('new-menu').getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, vw: innerWidth, vh: innerHeight };
  });
  assert.ok(
    menuBox.left >= 0 && menuBox.right <= menuBox.vw && menuBox.top >= 0 && menuBox.bottom <= menuBox.vh,
    `+ 菜单不越出视口：${JSON.stringify(menuBox)}`,
  );
  await page.keyboard.press('Escape');
  await page.waitForSelector('#new-menu', { state: 'hidden' });
  assert.equal(await page.evaluate(() => document.activeElement?.id || ''), 'new-btn');

  // 3) 模型弹层：标题「选择模型」，干净（名称 + 状态点），无版本标签/重叠，不越界。
  await page.click('#harness-picker-btn');
  await page.waitForSelector('#harness-popover:not([hidden])');
  const harness = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('#harness-list .harness')].map((row) => {
      const r = row.getBoundingClientRect();
      const main = row.querySelector('.harness-main');
      return {
        id: row.dataset.id,
        top: r.top,
        bottom: r.bottom,
        height: r.height,
        name: row.querySelector('.h-name')?.textContent || '',
        meta: row.querySelectorAll('.h-meta').length,
        tile: row.querySelectorAll('.tile').length,
        tags: row.querySelectorAll('.h-name .tag').length,
        mainRight: main.getBoundingClientRect().right,
        rowRight: r.right,
        dot: Boolean(row.querySelector('.dot')),
      };
    });
    const pop = document.getElementById('harness-popover').getBoundingClientRect();
    return {
      rows,
      pop: { left: pop.left, right: pop.right, top: pop.top, bottom: pop.bottom },
      vw: window.innerWidth,
      vh: window.innerHeight,
    };
  });
  assert.equal(harness.rows.length, 2);
  assert.match(await page.locator('#harness-popover .popover-head').innerText(), /选择模型/);
  assert.doesNotMatch(await page.locator('#harness-popover').innerText(), /版本|v\d+\.\d+/);
  assert.ok(harness.rows[1].top >= harness.rows[0].bottom - 1, 'Harness 行不重叠');
  for (const row of harness.rows) {
    assert.ok(row.height <= 48, `模型行紧凑（名称+状态点）：${JSON.stringify(row)}`);
    assert.equal(row.meta, 0, '不再有模型副行');
    assert.equal(row.tile, 0, '不再有字母图标块');
    assert.equal(row.tags, 0, '不再挂兼容标签/本地探测版本');
    assert.ok(row.mainRight <= row.rowRight + 1, '名称不溢出弹层行');
    assert.equal(row.dot, true, '每行保留状态点');
  }
  assert.ok(
    harness.pop.left >= 0 &&
      harness.pop.right <= harness.vw + 1 &&
      harness.pop.top >= 0 &&
      harness.pop.bottom <= harness.vh + 1,
    `Harness 弹层不越出视口：${JSON.stringify(harness.pop)}`,
  );
  const checks = page.locator('#harness-list .harness input[type="checkbox"]');
  if ((await checks.count()) > 1) await checks.nth(1).uncheck();
  await page.waitForFunction(
    () => document.getElementById('harness-picker-label')?.textContent === '模型 · workbuddy',
    null,
    { timeout: 5_000 },
  );
  await page.keyboard.press('Escape');
  await page.waitForSelector('#harness-popover', { state: 'hidden' });
  assert.equal(await page.evaluate(() => document.activeElement?.id || ''), 'harness-picker-btn');
  await checks
    .nth(1)
    .check()
    .catch(() => {});
  await page.keyboard.press('Escape').catch(() => {});

  // 4) 预算上限仍只显示一行极简提示，没有成本/选项按钮。
  await page.waitForFunction(
    () => {
      const strip = document.getElementById('preflight-strip');
      return strip && strip.hidden === false && (strip.innerText || '').includes('200,000 token');
    },
    null,
    { timeout: 10_000 },
  );
  const notice = await page.locator('#preflight-strip').innerText();
  assert.match(notice, /预算上限/);
  assert.ok(notice.split('\n').length === 1 && notice.length < 160, '主界面只保留一行极简预算提示');

  // 5) 空状态发送 → 进入线程视图，默认双视窗保留约 40% 运行画布；右栏头部无「执行图」标题。
  await page.fill('#prompt', '帮我总结这份变更');
  await page.waitForFunction(() => !document.getElementById('send-btn').disabled);
  await page.click('#send-btn');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 10_000 });
  await page.click('#plan-card [data-action="confirm-run"]');
  await page.waitForSelector('#channels .channel[data-step-id]', { timeout: 10_000 });
  await page.waitForSelector('.graph-node[data-node-id]', { timeout: 10_000 });
  assert.ok(startedRunId.startsWith('run_'), '发送应真的发起运行');
  await page.waitForFunction(() => !document.getElementById('window').classList.contains('is-empty-session'));
  const thread = await page.evaluate(() => {
    const main = document.querySelector('.main').getBoundingClientRect();
    const pane = document.getElementById('graph-pane').getBoundingClientRect();
    const title = document.getElementById('run-title');
    const head = document.querySelector('.graph-pane-head');
    return {
      ratio: pane.width / main.width,
      paneVisible: pane.width > 200,
      titleFont: parseFloat(getComputedStyle(title).fontSize),
      headText: head?.innerText || '',
      headTitle: document.getElementById('wf-title')?.textContent || '',
      legacyTitle: Boolean(document.getElementById('graph-pane-title')),
      modeSwitch: Boolean(document.getElementById('wb-mode-switch')),
      hasEditBtn: Boolean(document.querySelector('.graph-pane-head #wb-mode-edit')),
      hasTemplates: Boolean(document.querySelector('.graph-pane-head #wb-templates-btn')),
      hasLibraryInMore: Boolean(document.querySelector('#wb-more-menu #wb-library-item')),
      hasDuplicateCollapse: Boolean(
        document.querySelector('.graph-pane-head #graph-collapse-btn') ||
        document.getElementById('graph-fullscreen-btn') ||
        document.getElementById('graph-expand-btn'),
      ),
    };
  });
  assert.ok(thread.ratio >= 0.3 && thread.ratio <= 0.48, `右栏默认约 40%：${thread.ratio}`);
  assert.equal(thread.paneVisible, true);
  assert.ok(thread.titleFont >= 14 && thread.titleFont <= 16, `线程标题字号 14–16：${thread.titleFont}`);
  assert.equal(thread.legacyTitle, false, '不再有「执行图」标题');
  assert.equal(thread.modeSwitch, false, '不再有描边分段模式控件');
  assert.equal(thread.headText.includes('执行图'), false);
  assert.equal(thread.hasEditBtn, true, '运行态保留轻量「编辑草稿」入口');
  assert.equal(
    (await page.locator('#wb-mode-edit').innerText()).trim(),
    '编辑草稿',
    '运行态入口文案为「编辑草稿」',
  );
  assert.equal(thread.hasTemplates, false, '头部不再有独立模板按钮');
  assert.equal(thread.hasLibraryInMore, true, '模板库唯一收在 ⋯ 菜单');
  assert.equal(thread.hasDuplicateCollapse, false, '右栏头部无重复折叠/全屏图标');
  assert.equal(
    await page.locator('#budget-strip').isHidden(),
    true,
    '未配置预算上限的运行不在顶栏常驻预算/累计胶囊',
  );

  // 6) 双视窗联选：点节点 → 检查器打开；点左侧消息 → 节点选中。
  await page.click('.graph-node');
  await page.waitForSelector('#node-inspector:not([hidden])', { timeout: 5_000 });
  assert.match(await page.locator('#inspector-title').innerText(), /回答/);
  await page.click('#inspector-close');
  await page.waitForFunction(() => document.getElementById('node-inspector')?.hidden === true);
  await page.evaluate(() => document.querySelector('#channels .channel .ch-body')?.click());
  await page.waitForFunction(
    () => document.querySelector('.graph-node')?.classList.contains('is-selected'),
    null,
    { timeout: 5_000 },
  );
  await page.waitForFunction(() => document.querySelector('#channels .channel.is-linked') !== null);

  // 7) 命令面板与「更多」主题切换仍在。
  await page.keyboard.press('Control+k');
  await page.waitForSelector('#command-palette[open]', { timeout: 5_000 });
  assert.ok((await page.locator('.palette-item').count()) >= 10);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.getElementById('command-palette')?.open);
  assert.equal(await page.locator('#rail-more-btn').count(), 0, '主题不再收在「更多」菜单');
  await page.click('#rail-theme');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  assert.equal(await page.evaluate(() => localStorage.getItem('icolink.theme')), 'dark');
  await page.click('#rail-theme');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('R4 侧栏与窄屏：常驻搜索/筛选/收件箱/390 抽屉/图标栏入口', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-r3b-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runs = Array.from({ length: 5 }, (_, i) => seek(dir, i + 1));
  const store = new Store(path.join(dir, 'sessions.json'));
  const recovery = [
    {
      runId: 'run_recover01',
      prompt: '被中断的会话',
      action: 'auto',
      counts: { reuse: 1, pending: 1, interrupted: 0, failed: 0 },
    },
  ];
  const ready = await boot(t, {
    store,
    dir,
    runs,
    recovery,
    onStart: async () => {
      throw new Error('unexpected');
    },
  });
  if (ready.skip) return skipWithoutBrowser(t, ready.skip);
  const { base, token, browser } = ready;
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`${base}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.querySelectorAll('#history-list .history').length === 5, null, {
    timeout: 10_000,
  });

  // 1) 侧栏只放会话列表：顶部常驻搜索框；筛选默认收起；无说明小字。
  assert.equal(await page.locator('#history-search').isVisible(), true, '搜索框常驻可见');
  assert.equal(await page.locator('#history-filter-pop').isVisible(), false, '筛选默认收起');
  assert.equal(await page.locator('#history-note').isVisible(), false, '默认不挂说明小字');
  assert.equal(await page.locator('#history-search-toggle').count(), 0, '搜索不再收成图标');
  const sidebarText = await page.locator('#sidebar').innerText();
  assert.doesNotMatch(sidebarText, /会话配置|协作模式|Harness/, '侧栏不再堆放配置/模式/Harness');

  // 2) 直接在常驻搜索框输入搜索；Esc 清空并恢复完整列表。
  await page.click('#history-search');
  await page.fill('#history-search', '会话标题 3');
  await page.press('#history-search', 'Enter');
  await page.waitForFunction(
    () => {
      const items = [...document.querySelectorAll('#history-list .history')];
      return items.length === 1 && items[0].innerText.includes('会话标题 3');
    },
    null,
    { timeout: 10_000 },
  );
  await page.press('#history-search', 'Escape');
  await page.waitForFunction(() => document.querySelectorAll('#history-list .history').length === 5, null, {
    timeout: 10_000,
  });
  assert.equal(await page.inputValue('#history-search'), '', 'Esc 清空查询并恢复列表');

  // 3) 筛选合并为一个 popover：类型/项目/日期 + 清除，激活时图标带圆点。
  await page.click('#history-filter-toggle');
  await page.waitForSelector('#history-filter-pop:not([hidden])');
  const fields = await page.evaluate(() => ({
    mode: Boolean(document.querySelector('#history-filter-pop #mode-filter')),
    project: Boolean(document.querySelector('#history-filter-pop #history-project')),
    from: Boolean(document.querySelector('#history-filter-pop #history-from')),
    to: Boolean(document.querySelector('#history-filter-pop #history-to')),
    inSidebar: Boolean(document.querySelector('#sidebar #history-filter-pop')),
  }));
  assert.deepEqual(fields, { mode: true, project: true, from: true, to: true, inSidebar: true });
  await page.selectOption('#mode-filter', 'roundtable');
  await page.waitForFunction(() => document.querySelectorAll('#history-list .history').length === 2, null, {
    timeout: 5_000,
  });
  assert.equal(await page.locator('#history-filter-dot').isVisible(), true, '筛选生效时图标带状态点');
  await page.click('#history-filter-clear');
  await page.waitForFunction(() => document.querySelectorAll('#history-list .history').length === 5, null, {
    timeout: 5_000,
  });
  assert.equal(await page.locator('#history-filter-dot').isVisible(), false);
  await page.keyboard.press('Escape');
  await page.waitForSelector('#history-filter-pop', { state: 'hidden' });
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'history-filter-toggle');

  // 4) 收件箱：角标同步可恢复数，点开可见待处理项与下一步按钮。
  await page.waitForFunction(() => {
    const badge = document.getElementById('inbox-badge');
    return badge && badge.hidden === false && badge.textContent === '1';
  });
  await page.click('#rail-inbox');
  await page.waitForSelector('#inbox-panel:not([hidden])');
  const inboxText = await page.locator('#inbox-body').innerText();
  assert.match(inboxText, /可以恢复/);
  assert.match(inboxText, /被中断的会话/);
  assert.equal(await page.locator('#inbox-body button').count(), 2, '收件箱给出继续执行/忽略两个动作');
  const inboxBox = await page.evaluate(() => {
    const r = document.getElementById('inbox-panel').getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, vw: innerWidth, vh: innerHeight };
  });
  assert.ok(
    inboxBox.left >= 0 &&
      inboxBox.right <= inboxBox.vw &&
      inboxBox.top >= 0 &&
      inboxBox.bottom <= inboxBox.vh,
    `收件箱面板不越出视口：${JSON.stringify(inboxBox)}`,
  );
  await page.keyboard.press('Escape');
  await page.waitForSelector('#inbox-panel', { state: 'hidden' });
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'rail-inbox');

  // 5) 窄屏 390：图标栏保留、侧栏为抽屉、单栏无横向溢出；底部状态行仍可见。
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() =>
    document.querySelector('.window')?.classList.contains('is-sidebar-collapsed'),
  );
  await page.waitForTimeout(280);
  const narrow = await page.evaluate(() => {
    const side = document.getElementById('sidebar').getBoundingClientRect();
    const rail = document.querySelector('.rail').getBoundingClientRect();
    const main = document.querySelector('.main').getBoundingClientRect();
    return {
      sideRight: Math.round(side.right),
      railWidth: Math.round(rail.width),
      mainLeft: Math.round(main.left),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      showBtn: !document.getElementById('show-sidebar').hidden,
      promptVisible: document.getElementById('prompt').getBoundingClientRect().width > 100,
      paneVisible: document.getElementById('graph-pane')?.offsetParent !== null,
      railVisible: rail.width >= 40 && rail.left >= 0,
    };
  });
  assert.ok(narrow.sideRight <= 60, '窄屏默认把侧栏抽屉移出画面');
  assert.ok(narrow.railWidth >= 40 && narrow.railWidth <= 48, '窄屏仍保留 44px 图标栏');
  assert.ok(narrow.mainLeft >= narrow.railWidth - 1, '主区紧贴图标栏右侧');
  assert.equal(narrow.overflow <= 1, true, '窄屏无横向溢出');
  assert.equal(narrow.showBtn, true);
  assert.equal(narrow.railVisible, true);
  assert.equal(narrow.promptVisible, true, '空会话输入区在窄屏仍可用');
  assert.equal(narrow.paneVisible, false, '窄屏空会话也不显示右栏');

  await page.click('#show-sidebar');
  await page.waitForTimeout(280);
  const drawer = await page.evaluate(() => {
    const side = document.getElementById('sidebar').getBoundingClientRect();
    const status = document.getElementById('sidebar-status').getBoundingClientRect();
    const scrim = document.getElementById('scrim');
    return {
      left: Math.round(side.left),
      width: Math.round(side.width),
      statusVisible: status.height > 16 && status.bottom <= innerHeight + 1,
      scrimShown: getComputedStyle(scrim).display !== 'none',
    };
  });
  assert.equal(drawer.left, 44, '抽屉从图标栏右侧展开');
  assert.ok(drawer.width > 200 && drawer.width <= 300, `抽屉宽度合理：${drawer.width}`);
  assert.equal(drawer.statusVisible, true, '窄屏抽屉里底部状态行仍可见');
  assert.equal(drawer.scrimShown, true, '抽屉展开时遮罩可点掉');

  // 6) 窄屏命令面板可用、Esc 关闭。
  await page.keyboard.press('Control+k');
  await page.waitForSelector('#command-palette[open]', { timeout: 5_000 });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.getElementById('command-palette')?.open);

  // 7) 「更多」popover 已删除：低层级入口直接摆在图标栏（主功能 + 底部指南/主题/设置）；自动化总览仍可达。
  await page.evaluate(() => document.getElementById('scrim')?.click());
  await page.waitForTimeout(220);
  assert.equal(await page.locator('#rail-more-btn').count(), 0, '无「更多」入口');
  assert.equal(await page.locator('#rail-more-menu').count(), 0, '无「更多」菜单');
  const railInfo = await page.evaluate(() => ({
    main: [...document.querySelectorAll('.rail-main .rail-btn')].map((b) => b.getAttribute('aria-label')),
    bottom: [...document.querySelectorAll('.rail-bottom .rail-btn')].map((b) => b.getAttribute('aria-label')),
  }));
  assert.deepEqual(railInfo.main, ['会话', '收件箱', '自动化总览', '知识库', '统计与评分', '环境体检']);
  assert.deepEqual(railInfo.bottom, ['使用指南', '切换主题', '设置']);
  await page.click('#nav-triggers');
  await page.waitForSelector('#automation-drawer:not([hidden])', { timeout: 5_000 });
  await page.waitForSelector('#trg-note:not([hidden])', { timeout: 5_000 });
  assert.equal(await page.locator('#trg-form').isHidden(), true, '总览不显示技术表单');
  assert.equal(await page.locator('#trg-new').count(), 0, '总览无「新建」大表单入口');
  assert.equal(await page.locator('#view-triggers').count(), 0, '旧独立触发器整页已移除');
  assert.equal(await page.locator('#nav-workflows').count(), 0, '流程独立导航已移除');
  assert.equal(await page.locator('#side-triggers').isVisible(), true, '自动化列表位于总览抽屉内');
  assert.equal(await page.locator('#sidebar #side-triggers').count(), 0, '左侧栏只放会话列表');
  assert.equal(await page.evaluate(() => document.body.dataset.view), 'sessions', '打开总览抽屉不换页');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('R4 宽屏折叠侧栏后，右侧工作台模板库与自动化总览仍有可见入口', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-r3c-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(path.join(dir, 'sessions.json'));
  const runs = [seek(dir, 1)];
  const ready = await boot(t, { store, dir, runs });
  if (ready.skip) return skipWithoutBrowser(t, ready.skip);
  const { base, token, browser } = ready;
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`${base}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });

  const sideWidth = () =>
    page.evaluate(() => Math.round(document.getElementById('sidebar').getBoundingClientRect().width));
  const drawerVisible = (sel) =>
    page.evaluate((selector) => {
      const el = document.querySelector(selector);
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return style.display !== 'none' && style.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    }, sel);

  // 打开一条运行，右栏有画布区域；再折叠侧栏，工作台模板入口仍可见。
  await page.click('#history-list .history');
  await page.waitForFunction(() => document.getElementById('graph-pane')?.offsetParent !== null, null, {
    timeout: 5_000,
  });
  await page.click('#hide-sidebar');
  await page.waitForFunction(() =>
    document.querySelector('.window')?.classList.contains('is-sidebar-collapsed'),
  );
  assert.ok((await sideWidth()) <= 1);
  assert.equal(await page.locator('#show-sidebar').isVisible(), true, '折叠侧栏后顶栏露出展开入口');
  assert.equal(await page.locator('#wb-more-btn').isVisible(), true, '折叠侧栏后右侧 ⋯ 入口可用');
  await page.click('#wb-more-btn');
  await page.waitForSelector('#wb-more-menu:not([hidden])');
  assert.equal(await page.locator('#wb-templates-btn').count(), 0, '不再有独立模板按钮');
  await page.click('#wb-library-item');
  await page.waitForFunction(
    () => document.getElementById('graph-pane')?.classList.contains('is-library-open'),
    null,
    {
      timeout: 10_000,
    },
  );
  assert.equal(await page.locator('#side-workflows').isVisible(), true, '模板库抽屉在右侧展开');
  await page.keyboard.press('Escape');
  await page.waitForFunction(
    () => !document.getElementById('graph-pane')?.classList.contains('is-library-open'),
  );

  // 恢复侧栏后再折叠（Ctrl+B）→ 从「更多」进入自动化总览：页头展开入口仍可恢复会话侧栏。
  await page.click('#show-sidebar');
  await page.waitForFunction(
    () => !document.querySelector('.window')?.classList.contains('is-sidebar-collapsed'),
  );
  assert.equal(await page.locator('#rail-more-btn').count(), 0, '自动化总览直接从图标栏进入');
  await page.click('#nav-triggers');
  await page.waitForSelector('#automation-drawer:not([hidden])', { timeout: 5_000 });
  await page.waitForSelector('#trg-note:not([hidden])', { timeout: 5_000 });
  await page.evaluate(() => document.getElementById('hide-sidebar')?.click());
  await page.waitForFunction(() =>
    document.querySelector('.window')?.classList.contains('is-sidebar-collapsed'),
  );
  // 抽屉独立于侧栏：折叠侧栏后抽屉与关闭按钮仍然可见可点，Esc 关闭后焦点回到图标栏入口。
  assert.equal(
    await drawerVisible('#automation-drawer .r5-drawer-close'),
    true,
    '折叠侧栏后自动化总览抽屉关闭按钮仍可见',
  );
  await page.click('#automation-close');
  await page.waitForFunction(() => document.getElementById('automation-drawer')?.hidden === true);
  await page.click('#show-sidebar');
  await page.waitForFunction(
    () => !document.querySelector('.window')?.classList.contains('is-sidebar-collapsed'),
  );
  await page.waitForTimeout(240);
  assert.ok((await sideWidth()) > 200, '点击展开入口应恢复会话侧栏');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});
