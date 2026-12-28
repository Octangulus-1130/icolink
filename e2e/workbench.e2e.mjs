/**
 * 常驻双视窗只读联动 MVP（批次 1a）端到端旅程：
 * - 旅程 1：首次普通对话（无模式术语、双视窗单节点、窄屏切换、节点↔消息↔检查器）；
 * - 旅程 5：旧广播模式（无 graph）只读投影 + 历史回合切换 + 联选；
 * - 布局/键盘/命令面板/暗色与偏好持久化。
 * 不调用真实 Harness：使用临时 Store 与假 core/本地 fixture。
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

function makeCore(store, dir, { onStart = null } = {}) {
  return {
    workflows: { list: () => [] },
    config: {
      settings: { workspaceRoots: [dir], sandbox: { mode: 'off' }, budget: {}, historyRetentionRuns: 40 },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () =>
        HARNESSES.map((id) => ({ id, name: id, detected: true, authStatus: 'ready' })),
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
    audit: { status: () => ({ writable: true }) },
  };
}

async function boot(t, { store, dir, onStart }) {
  const token = 'e2e-workbench-0123456789abcdef';
  const server = await startServer({ core: makeCore(store, dir, { onStart }), token, port: 0 });
  t.after(async () => {
    await server.close();
  });
  const base = `http://127.0.0.1:${server.port}`;
  const { browser, reason } = await launchBrowser();
  if (!browser) return { skip: reason };
  t.after(async () => {
    await browser.close();
  });
  return { base, token, browser };
}

function seedLegacyThread(store, dir) {
  const first = store.createRun({
    prompt: '旧广播运行：比较两个方案',
    mode: 'broadcast',
    cwd: dir,
    harnessIds: ['workbuddy', 'dsh'],
    synthesize: true,
  });
  const s1 = store.addStep(first.id, { harnessId: 'workbuddy', name: 'WorkBuddy', label: '方案 A' });
  const s2 = store.addStep(first.id, { harnessId: 'dsh', name: 'DSH', label: '方案 B' });
  store.appendOutput(first.id, s1.id, '方案 A 输出');
  store.appendOutput(first.id, s2.id, '方案 B 输出');
  const syn = store.setSynthesis(first.id, { harnessId: 'workbuddy', name: 'WorkBuddy' });
  store.appendOutput(first.id, syn.id, '汇总结论', 'out');
  store.updateSynthesis(first.id, { state: 'COMPLETED', durationMs: 100 });
  store.updateStep(first.id, s1.id, { state: 'COMPLETED', durationMs: 100 });
  store.updateStep(first.id, s2.id, { state: 'COMPLETED', durationMs: 200 });
  store.finishRun(first.id, 'COMPLETED', '', 'ok');

  const second = store.createRun({
    prompt: '第二轮追问：展开方案 A',
    mode: 'broadcast',
    cwd: dir,
    harnessIds: ['workbuddy'],
    synthesize: true,
    threadId: first.id,
    turn: 2,
    continuedFrom: first.id,
  });
  const s3 = store.addStep(second.id, { harnessId: 'workbuddy', name: 'WorkBuddy', label: '追问回答' });
  store.appendOutput(second.id, s3.id, '第二轮回答');
  store.setSynthesis(second.id, { harnessId: 'workbuddy', name: 'WorkBuddy' });
  store.updateSynthesis(second.id, { state: 'COMPLETED', durationMs: 80 });
  store.updateStep(second.id, s3.id, { state: 'COMPLETED', durationMs: 80 });
  store.finishRun(second.id, 'COMPLETED', '', 'ok');
  return { first, second };
}

test('双视窗旅程 1：普通对话无模式术语、单节点实时更新、检查器与联选、窄屏切换', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-wb1-')));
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
        projectId: input.projectId || '',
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
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`${base}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });
  await page.click('#harness-picker-btn');
  await page.waitForSelector('#harness-popover:not([hidden])');
  await page.waitForSelector('#harness-list .harness input[type="checkbox"]', { timeout: 10_000 });

  // 首次打开空会话：R3 不显示空右栏，没有「执行图会出现在这里」之类的空画布文案。
  const visibleText = () =>
    page.evaluate(() =>
      ['#stage', '#composer', '#graph-pane', '.toolbar', '#mode-list', '#history-list', '.sidebar-new']
        .map((sel) => document.querySelector(sel)?.innerText || '')
        .join('\n'),
    );
  const initial = await page.evaluate(() => {
    const pane = document.getElementById('graph-pane');
    return {
      paneVisible: pane?.offsetParent !== null,
      emptyText: document.getElementById('graph-empty')?.innerText.trim() || '',
      hasEmptyCta: Boolean(
        document.getElementById('graph-empty-blank') ||
        document.getElementById('graph-empty-templates') ||
        document.getElementById('graph-empty-input'),
      ),
    };
  });
  assert.equal(initial.paneVisible, false, '空会话默认不显示右栏');
  assert.equal(initial.emptyText, '', '空画布不再放说明文案');
  assert.equal(initial.hasEmptyCta, false, '空画布没有第二套输入/模板 CTA');
  assert.equal(/广播|接力|圆桌|主管/.test(await visibleText()), false, '默认界面不应出现旧四模式术语');

  // 选一个 Harness，发送普通对话。
  const checks = page.locator('#harness-list .harness input[type="checkbox"]');
  if ((await checks.count()) > 1) await checks.nth(1).uncheck();
  await page.keyboard.press('Escape');
  await page.waitForSelector('#harness-popover', { state: 'hidden' });
  await page.fill('#prompt', '帮我总结这份变更');
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
  await page.click('#send-btn');
  // Phase 1：发送只生成草稿计划卡；显式点击「确认并运行」后才启动运行。
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 10_000 });
  assert.equal(startedRunId, '', '未确认前不应自动启动运行');
  await page.waitForTimeout(600);
  assert.equal(startedRunId, '', '等待后仍未自动运行');
  await page.click('#plan-card [data-action="confirm-run"]');
  await page.waitForSelector('.graph-node[data-node-id]', { timeout: 10_000 });
  assert.ok(startedRunId.startsWith('run_'));
  // 发起运行后按默认布局展开右栏（≥1280 桌面约 40%）。
  await page.waitForFunction(() => document.getElementById('graph-pane')?.offsetParent !== null, null, {
    timeout: 5_000,
  });
  const runLayout = await page.evaluate(() => {
    const main = document.querySelector('.main').getBoundingClientRect();
    const pane = document.getElementById('graph-pane').getBoundingClientRect();
    return pane.width / main.width;
  });
  assert.ok(runLayout >= 0.3 && runLayout <= 0.48, `运行态右栏默认约 40%：${runLayout}`);
  await page.waitForFunction(
    () => document.querySelector('.graph-node')?.getAttribute('data-node-status') === 'RUNNING',
    null,
    { timeout: 5_000 },
  );
  // 左栏通道卡片出现，且不出现旧模式术语。
  await page.waitForSelector('#channels .channel[data-step-id]', { timeout: 10_000 });
  assert.equal(
    /广播|接力|圆桌|主管/.test(await visibleText()),
    false,
    '发送后普通对话界面仍不应出现旧模式术语',
  );

  // 服务端推进步骤/运行完成：SSE 增量驱动节点与左栏同步。
  const run = store.get(startedRunId);
  const stepId = run.steps[0].id;
  store.appendOutput(run.id, stepId, '这是单节点输出正文');
  store.updateRun(run.id, {
    graph: {
      tasks: [
        {
          id: 't1',
          title: '回答',
          status: 'COMPLETED',
          assignedHarness: 'workbuddy',
          dependencies: [],
          artifacts: [],
          reviews: [],
        },
      ],
      ok: true,
    },
  });
  store.updateStep(run.id, stepId, { state: 'COMPLETED', durationMs: 120 });
  store.finishRun(run.id, 'COMPLETED', '', 'ok');
  await page.waitForFunction(
    () => document.querySelector('.graph-node')?.getAttribute('data-node-status') === 'COMPLETED',
    null,
    { timeout: 5_000 },
  );
  await page.waitForFunction(
    () => /已完成/.test(document.getElementById('run-subtitle')?.textContent || ''),
    null,
    { timeout: 5_000 },
  );

  // 点节点 → 检查器懒加载显示概要/输出；关闭后点左侧消息 → 节点选中。
  await page.click('.graph-node');
  await page.waitForSelector('#node-inspector:not([hidden])', { timeout: 5_000 });
  assert.match(await page.locator('#inspector-title').innerText(), /回答/);
  await page.click('#inspector-tab-output');
  await page.waitForFunction(
    () =>
      (document.getElementById('inspector-output-text')?.textContent || '').includes('这是单节点输出正文'),
    null,
    { timeout: 5_000 },
  );
  assert.equal(await page.locator('#inspector-open-raw').count(), 1);
  await page.click('#inspector-close');
  await page.waitForFunction(() => document.getElementById('node-inspector')?.hidden === true);
  await page.evaluate(() => document.querySelector('#channels .channel .ch-body')?.click());
  await page.waitForFunction(
    () => document.querySelector('.graph-node')?.classList.contains('is-selected'),
    null,
    { timeout: 5_000 },
  );
  await page.waitForFunction(() => document.querySelector('#channels .channel.is-linked') !== null, null, {
    timeout: 5_000,
  });

  // 窄屏（<900）：单栏 + 对话/画布页签，默认对话优先；切换画布不横向溢出。
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => document.getElementById('graph-pane')?.offsetParent === null, null, {
    timeout: 5_000,
  });
  assert.equal(await page.locator('#wb-tab-chat').getAttribute('aria-selected'), 'true');
  await page.click('#wb-tab-graph');
  await page.waitForFunction(() => document.getElementById('graph-pane')?.offsetParent !== null);
  assert.equal(await page.locator('#wb-tab-graph').getAttribute('aria-selected'), 'true');
  assert.equal(await page.locator('#stage').isVisible(), false, '画布页签下左栏对话隐藏');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, `窄屏不应横向溢出：${overflow}`);
  await page.click('#wb-tab-chat');
  await page.waitForFunction(() => document.getElementById('stage')?.offsetParent !== null);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('双视窗布局与键盘：拖拽分隔/折叠/全屏/命令面板/暗色与偏好持久化', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-wb2-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(path.join(dir, 'sessions.json'));
  const ready = await boot(t, { store, dir, onStart: () => null });
  if (ready.skip) return skipWithoutBrowser(t, ready.skip);
  const { base, token, browser } = ready;
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  await page.emulateMedia({ colorScheme: 'dark' });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`${base}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });

  // 空会话没有右栏；从顶部 + → 空白流程 打开右侧工作台（编辑态默认约 55%）。
  assert.equal(await page.locator('#graph-pane').isVisible(), false, '空会话默认没有右栏');
  await page.click('#new-btn');
  await page.waitForSelector('#new-menu:not([hidden])');
  await page.click('#new-blank-item');
  await page.waitForFunction(() => document.getElementById('graph-pane')?.dataset.mode === 'edit', null, {
    timeout: 10_000,
  });
  await page.waitForFunction(() => document.getElementById('graph-pane')?.offsetParent !== null, null, {
    timeout: 5_000,
  });

  // 分隔条可访问性 + 键盘调整 + 持久化（编辑态默认右栏约 55%，即左 45）。
  const sep = page.locator('#workbench-splitter');
  assert.equal(await sep.getAttribute('role'), 'separator');
  assert.equal(await sep.getAttribute('aria-orientation'), 'vertical');
  assert.equal(await sep.getAttribute('aria-valuenow'), '45');
  await sep.focus();
  await page.keyboard.press('ArrowLeft');
  assert.equal(await sep.getAttribute('aria-valuenow'), '43');
  assert.equal(await page.evaluate(() => localStorage.getItem('icolink.split')), '0.43');

  // 折叠/展开：唯一画布开关在主区顶部右侧；删除 ⋯/头部/竖条里的重复折叠按钮。
  assert.equal(
    await page.locator('#graph-collapse-btn, #graph-expand-btn, #graph-fullscreen-btn').count(),
    0,
    '不再渲染重复的画布折叠/全屏图标',
  );
  assert.equal(await page.locator('#wb-more-menu #wb-run-collapse-item').count(), 0, '⋯ 里不再有折叠画布');
  await page.click('#wb-toggle-canvas');
  await page.waitForFunction(() => document.querySelector('.main')?.classList.contains('is-graph-collapsed'));
  assert.equal(await page.locator('#graph-pane').isVisible(), false, '空会话编辑态折叠后不保留右栏');
  assert.equal(await page.evaluate(() => localStorage.getItem('icolink.canvas')), 'collapsed');
  assert.equal(await page.locator('#wb-toggle-canvas').isVisible(), true, '顶栏保留画布图标开关');
  assert.equal((await page.locator('#wb-toggle-canvas').innerText()).trim(), '', '画布开关无文字');
  await page.click('#wb-toggle-canvas');
  await page.waitForFunction(
    () => !document.querySelector('.main')?.classList.contains('is-graph-collapsed'),
  );
  assert.equal(await page.evaluate(() => localStorage.getItem('icolink.canvas')), 'open');

  // 全屏画布快捷键 Ctrl+\ 与 Esc 退出。
  await page.keyboard.press('Control+Backslash');
  await page.waitForFunction(() => document.querySelector('.main')?.classList.contains('is-graph-full'));
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.main')?.classList.contains('is-graph-full'));

  // 命令面板：Ctrl+K 打开、过滤、Enter 执行（聚焦输入）。
  await page.keyboard.press('Control+k');
  await page.waitForSelector('#command-palette[open]', { timeout: 5_000 });
  assert.ok((await page.locator('.palette-item').count()) >= 10, '命令面板至少应有 10 个动作');
  await page.fill('#palette-input', '聚焦输入框');
  await page.waitForFunction(() => document.querySelectorAll('.palette-item').length === 1);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => !document.getElementById('command-palette')?.open);
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'prompt');
  await page.keyboard.press('Control+k');
  await page.waitForSelector('#command-palette[open]', { timeout: 5_000 });
  await page.fill('#palette-input', '不存在的命令xyz');
  await page.waitForFunction(
    () => document.getElementById('command-palette')?.querySelector('.palette-empty')?.hidden === false,
  );
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.getElementById('command-palette')?.open);

  // 暗色主题：画布容器使用暗色背景，节点文字对比度 ≥ 4.5。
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
    const bg = getComputedStyle(pane).backgroundColor;
    return { bg, luminance: lum(parse(bg)) };
  });
  assert.ok(dark.luminance < 0.2, `暗色下画布背景应较暗：${dark.bg}`);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');

  // 旧视图兜底 ?legacy=1：隐藏新画布，Ctrl/Cmd+K 仍聚焦输入框。
  const legacyPage = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  await legacyPage.goto(`${base}/?legacy=1#t=${token}`, { waitUntil: 'domcontentloaded' });
  await legacyPage.waitForSelector('#harness-picker-btn', { timeout: 10_000 });
  assert.equal(await legacyPage.evaluate(() => document.body.classList.contains('legacy-workbench')), true);
  assert.equal(await legacyPage.locator('#graph-pane').isVisible(), false);
  await legacyPage.keyboard.press('Control+k');
  await legacyPage.waitForFunction(() => document.activeElement?.id === 'prompt');
});

test('双视窗窄屏首次加载：默认对话页签，点「画布」可见空态', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-wb4-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(path.join(dir, 'sessions.json'));
  const ready = await boot(t, { store, dir, onStart: () => null });
  if (ready.skip) return skipWithoutBrowser(t, ready.skip);
  const { base, token, browser } = ready;
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`${base}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#window:not([hidden])', { timeout: 10_000 });
  await page.waitForSelector('#wb-tab-chat', { timeout: 10_000 });
  // 首次加载即窄屏：默认对话页签，画布隐藏。
  assert.equal(await page.locator('#graph-pane').isVisible(), false);
  await page.click('#wb-tab-graph');
  await page.waitForSelector('#graph-pane:not([hidden])', { timeout: 5_000 });
  await page.waitForFunction(() => document.getElementById('graph-pane')?.offsetParent !== null);
  assert.equal(await page.locator('#stage').isVisible(), false);
  assert.equal(await page.locator('#graph-empty').isVisible(), false, '空画布不显示文案/入口，只保留空点阵');
  assert.equal((await page.locator('.graph-viewport').innerText()).trim(), '', '空画布没有第二套输入/CTA');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, `窄屏不应横向溢出：${overflow}`);
  await page.click('#wb-tab-chat');
  await page.waitForFunction(() => document.getElementById('stage')?.offsetParent !== null);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('双视窗旅程 5：旧广播模式只读投影、历史回合切换、节点↔消息↔检查器联选', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-wb3-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(path.join(dir, 'sessions.json'));
  const { first, second } = seedLegacyThread(store, dir);
  const ready = await boot(t, {
    store,
    dir,
    onStart: () => {
      throw new Error('legacy test should not start a run');
    },
  });
  if (ready.skip) return skipWithoutBrowser(t, ready.skip);
  const { base, token, browser } = ready;
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`${base}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('.graph-node', { timeout: 10_000 });

  // 最新回合（第 2 轮）投影：1 成员 + 汇总，带旧模式推导徽标。
  await page.waitForSelector('#graph-legacy-badge:not([hidden])', { timeout: 5_000 });
  assert.match(await page.locator('#graph-legacy-badge').innerText(), /旧模式推导视图/);
  const latestNodes = await page.locator('.graph-node').count();
  assert.equal(latestNodes, 2, '第 2 轮旧广播投影应有成员 + 汇总两个节点');
  // 回合下拉出现并允许切换历史回合（只读查看）。
  await page.waitForFunction(() => document.getElementById('graph-turn-picker')?.hidden === false, null, {
    timeout: 5_000,
  });
  await page.selectOption('#graph-turn-select', first.id);
  await page.waitForFunction(() => document.querySelectorAll('.graph-node').length === 3, null, {
    timeout: 5_000,
  });
  assert.equal(await page.locator('#graph-turn-badge').isVisible(), true, '查看历史回合应显示只读徽标');
  assert.match(await page.locator('#wf-title').innerText(), /历史回合图/);
  // 旧广播并行成员显示分组摘要，可折叠/展开（组/迭代折叠摘要）。
  await page.waitForSelector('.graph-group-head', { timeout: 5_000 });
  const groupText = await page.locator('.graph-group-head').innerText();
  assert.match(groupText, /并行组 2 · 2\/2 完成/);
  await page.click('.graph-group-head');
  await page.waitForFunction(() => document.querySelectorAll('.graph-node:not([hidden])').length === 1);
  assert.equal(await page.locator('.graph-group-head').getAttribute('aria-expanded'), 'false');
  await page.click('.graph-group-head');
  await page.waitForFunction(() => document.querySelectorAll('.graph-node:not([hidden])').length === 3);
  // 切回最新回合：左栏对话对应第 2 轮，可以联选。
  await page.selectOption('#graph-turn-select', second.id);
  await page.waitForFunction(() => document.querySelectorAll('.graph-node').length === 2, null, {
    timeout: 5_000,
  });
  assert.equal(await page.locator('#graph-turn-badge').isHidden(), true, '最新回合不显示历史徽标');

  // 点右栏节点 → 左栏对应频道高亮并打开检查器。
  await page.locator('.graph-node').first().click();
  await page.waitForSelector('#node-inspector:not([hidden])', { timeout: 5_000 });
  await page.waitForFunction(() => document.querySelector('#channels .channel.is-linked') !== null);
  assert.match(
    await page.locator('#node-inspector').innerText(),
    /对应步骤|技术信息|已完成/,
    '检查器应显示节点概要',
  );
  // 检查器打开时切到另一个节点：抽屉内容必须跟随选中节点，而不是停在旧节点。
  const firstInspectorTitle = await page.locator('#inspector-title').innerText();
  await page.evaluate(() => document.querySelectorAll('.graph-node')[1]?.click());
  await page.waitForFunction(
    (before) => {
      const title = document.getElementById('inspector-title')?.textContent || '';
      const selected = document.querySelector('.graph-node.is-selected')?.getAttribute('aria-label') || '';
      return title && title !== before && selected.includes(title);
    },
    firstInspectorTitle,
    { timeout: 5_000 },
  );
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.getElementById('node-inspector')?.hidden === true);
  await page.waitForFunction(() => !document.querySelector('.graph-node.is-selected'));

  // 点左栏消息卡片 → 右栏节点选中。
  await page.evaluate(() => document.querySelector('#channels .channel .ch-body')?.click());
  await page.waitForFunction(() => document.querySelector('.graph-node.is-selected') !== null, null, {
    timeout: 5_000,
  });
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});
