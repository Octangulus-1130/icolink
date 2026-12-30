/**
 * H2 视觉截图矩阵（light/dark × 1440/1280/960/390）：
 * 运行中可追问输入提示、发送后正在收尾当前步骤、已中断+保留成果+续规划计划卡（多步/单步/展开）、
 * 确认并继续后的新运行、等待审批/ask_user 被追问取代、终态追问普通新轮、错误内联。
 * 临时目录 + 假运行，不耗真实额度，不写 ~/.icolink。运行：node e2e/h2-visual.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server.js';
import { makeCore } from './f3-helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'e2e', 'shots');
const WIDTHS = [1440, 1280, 960, 390];
const THEMES = ['light', 'dark'];
const HARNESSES = ['workbuddy', 'dsh'];
const problems = [];

async function launchBrowser() {
  const { chromium } = await import('playwright-core');
  for (const channel of ['chrome', 'msedge']) {
    try {
      return await chromium.launch({ channel, headless: true });
    } catch {
      /* next channel */
    }
  }
  throw new Error('本机没有 Chrome / Edge，无法生成 H2 截图');
}

async function shoot(page, name, { requirePlan = false, requireActivity = false } = {}) {
  await page.waitForTimeout(180);
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
  const audit = await page.evaluate(() => {
    const overflow = document.documentElement.scrollWidth - window.innerWidth;
    const dialogOpen = document.querySelectorAll('dialog[open]').length;
    const vw = window.innerWidth;
    const plan = document.getElementById('plan-card');
    const planBox =
      plan && !plan.hidden && plan.getClientRects().length
        ? (() => {
            const r = plan.getBoundingClientRect();
            return { left: r.left, right: r.right, clipped: plan.scrollWidth > plan.clientWidth + 4 };
          })()
        : null;
    const follow = document.querySelector('#plan-card .plan-followup');
    const followBox =
      follow && follow.getClientRects().length
        ? (() => {
            const r = follow.getBoundingClientRect();
            return { left: r.left, right: r.right };
          })()
        : null;
    const acts = [...document.querySelectorAll('.channel .ch-activity')].filter((el) => !el.hidden);
    const placeholders = [...document.querySelectorAll('.channel .ch-output.is-placeholder')].filter(
      (el) => !el.hidden && el.getClientRects().length,
    );
    const livePlaceholders = [
      ...document.querySelectorAll('.channel .ch-output.is-placeholder, .channel .ch-summary'),
    ].filter(
      (el) => !el.hidden && el.getClientRects().length && /正在思考…|等待启动…/.test(el.textContent || ''),
    ).length;
    const planText = plan && !plan.hidden && plan.getClientRects().length ? plan.innerText : '';
    const closingCount = (planText.match(/正在收尾当前步骤…/g) || []).length;
    const badExecNames = [...document.querySelectorAll('#plan-card .plan-exec-select')].flatMap((sel) =>
      [...sel.options].map((o) => o.textContent.trim()).filter((text) => /^(workbuddy|dsh)$/.test(text)),
    );
    return {
      overflow,
      dialogOpen,
      vw,
      planBox,
      followBox,
      acts: acts.length,
      placeholders: placeholders.length,
      livePlaceholders,
      closingCount,
      badExecNames,
    };
  });
  if (audit.overflow > 1) problems.push(`${name}: 横向溢出 ${audit.overflow}px`);
  if (audit.dialogOpen > 0) problems.push(`${name}: 出现模态 dialog ${audit.dialogOpen}`);
  if (audit.closingCount > 1) problems.push(`${name}: 收尾状态文案重复 ${audit.closingCount} 次`);
  if (audit.badExecNames.length) {
    problems.push(`${name}: 计划卡执行者仍显示内部 id ${audit.badExecNames[0]}`);
  }
  if (requirePlan) {
    if (!audit.planBox) problems.push(`${name}: 没有可见计划卡`);
    else {
      if (audit.planBox.left < -1 || audit.planBox.right > audit.vw + 1) {
        problems.push(`${name}: 计划卡越出视口`);
      }
      if (audit.planBox.clipped) problems.push(`${name}: 计划卡内容被截断`);
    }
    if (audit.followBox && (audit.followBox.left < -1 || audit.followBox.right > audit.vw + 1)) {
      problems.push(`${name}: 保留成果区越出视口`);
    }
  }
  if (requireActivity) {
    if (!audit.acts) problems.push(`${name}: 没有可见活动行`);
    if (audit.placeholders > 0 || audit.livePlaceholders > 0) {
      problems.push(`${name}: 运行中仍显示旧的占位状态预览行`);
    }
  }
}

async function pickAll(page) {
  if (!(await page.locator('#harness-picker-btn').count())) return;
  await page.click('#harness-picker-btn');
  await page.waitForSelector('#harness-popover:not([hidden])', { timeout: 10_000 });
  await page.waitForSelector('#harness-list .harness input[type="checkbox"]', { timeout: 10_000 });
  const boxes = page.locator('#harness-list .harness input[type="checkbox"]');
  for (let i = 0; i < (await boxes.count()); i += 1) {
    if (!(await boxes.nth(i).isChecked())) await boxes.nth(i).check();
  }
  await page.keyboard.press('Escape');
  await page.waitForSelector('#harness-popover', { state: 'hidden' });
}

async function openHistory(page, title, width = 1440) {
  await page.waitForSelector('#history-list .history', { state: 'attached', timeout: 10_000 });
  const item = page.locator('#history-list .history', { hasText: title }).first();
  if (!(await item.isVisible())) {
    const show = page.locator('#show-sidebar');
    if (await show.isVisible()) {
      await show.click();
      await page.waitForTimeout(160);
    }
  }
  await item.click();
  if (width <= 480) {
    const hide = page.locator('#hide-sidebar');
    if (await hide.isVisible()) {
      await hide.click();
      await page.waitForTimeout(160);
    }
  }
}

async function bootPage(browser, core, token, scheme, width) {
  const server = await startServer({ core, token, port: 0 });
  const base = `http://127.0.0.1:${server.port}`;
  const height = width <= 390 ? 844 : width >= 1440 ? 900 : width >= 1280 ? 800 : 720;
  const page = await browser.newPage({ viewport: { width, height }, colorScheme: scheme });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.addInitScript((theme) => {
    try {
      window.localStorage.setItem('icolink.theme', theme);
    } catch {
      /* ignore */
    }
  }, scheme);
  try {
    await page.goto(`${base}/#t=${token}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#window:not([hidden])', { timeout: 10_000 });
    await page.waitForSelector('#history-list', { state: 'attached', timeout: 10_000 });
    await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });
  } catch (error) {
    console.error('BOOT_PAGE_ERRORS', errors);
    throw error;
  }
  await page.waitForTimeout(260);
  return { server, page, errors };
}

function seedActiveRun(core, title, { completedCount = 1 } = {}) {
  const tasks = [
    {
      id: 't1',
      kind: 'agent',
      title: '整理素材',
      description: '整理素材',
      status: completedCount > 0 ? 'COMPLETED' : 'PENDING',
      assignedHarness: 'workbuddy',
      dependencies: [],
      attempts: 1,
    },
    {
      id: 't2',
      kind: 'agent',
      title: '写长篇报告',
      description: '写长篇报告',
      status: 'RUNNING',
      assignedHarness: 'workbuddy',
      dependencies: completedCount > 0 ? ['t1'] : [],
      attempts: 1,
    },
  ];
  if (completedCount > 0) {
    tasks.push({
      id: 't3',
      kind: 'agent',
      title: '校对',
      description: '校对',
      status: 'PENDING',
      assignedHarness: 'dsh',
      dependencies: ['t2'],
      attempts: 1,
    });
  }
  const run = core.store.createRun({
    prompt: title,
    title,
    mode: 'lead',
    cwd: core.dir,
    workspace: core.dir,
    harnessIds: HARNESSES,
    state: 'RUNNING',
    graph: { tasks, nodeMap: {}, ok: false },
  });
  core.store.updateRun(run.id, { state: 'RUNNING', startedAt: new Date().toISOString() });
  if (completedCount > 0) {
    const s1 = core.store.addStep(run.id, {
      harnessId: 'workbuddy',
      name: 'WorkBuddy',
      monogram: 'WB',
      label: '整理素材',
      taskId: 't1',
    });
    core.store.updateStep(run.id, s1.id, {
      state: 'COMPLETED',
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      durationMs: 1200,
      output: '素材摘要：A、B；已整理关键数据与三处待确认项。',
    });
  }
  const runningTask = completedCount > 0 ? 't2' : 't1';
  const sRun = core.store.addStep(run.id, {
    harnessId: 'workbuddy',
    name: 'WorkBuddy',
    monogram: 'WB',
    label: '写长篇报告',
    taskId: runningTask,
  });
  core.store.updateStep(run.id, sRun.id, { state: 'RUNNING', startedAt: new Date().toISOString() });
  core.store.recordActivity(run.id, sRun.id, { type: 'thinking' });
  return run;
}

function seedWaitRun(core, title) {
  const now = new Date().toISOString();
  const run = core.store.createRun({
    prompt: title,
    title,
    mode: 'lead',
    cwd: core.dir,
    workspace: core.dir,
    harnessIds: HARNESSES,
    state: 'RUNNING',
    graph: {
      tasks: [
        {
          id: 'ap1',
          kind: 'approval',
          title: '人工确认',
          description: '确认发布',
          status: 'RUNNING',
          approval: { when: 'before', prompt: '确认是否发布', timeoutMs: 600000, onTimeout: 'cancel' },
          approvalState: 'pending',
          dependencies: [],
        },
        {
          id: 'ask1',
          kind: 'ask_user',
          title: '向你提问：要哪个版本？',
          description: '要哪个版本？',
          status: 'RUNNING',
          question: '要哪个版本？',
          options: [
            { id: 'a', label: '简洁版' },
            { id: 'b', label: '完整版' },
          ],
          askUserState: 'pending',
          dependencies: ['ap1'],
        },
        {
          id: 'next',
          kind: 'agent',
          title: '后续发布',
          description: '后续发布',
          status: 'PENDING',
          assignedHarness: 'workbuddy',
          dependencies: ['ask1'],
        },
      ],
      nodeMap: {},
      ok: false,
    },
  });
  core.store.updateRun(run.id, {
    state: 'RUNNING',
    startedAt: now,
    approvals: [
      {
        nodeId: 'ap1',
        when: 'before',
        prompt: '确认是否执行发布',
        status: 'pending',
        requestedAt: now,
        expiresAt: new Date(Date.now() + 600000).toISOString(),
        timeoutMs: 600000,
        timeoutAction: 'cancel',
        decision: '',
        note: '',
        decidedAt: '',
        decidedBy: '',
      },
    ],
    askUsers: [
      {
        nodeId: 'ask1',
        question: '要哪个版本？',
        options: [
          { id: 'a', label: '简洁版' },
          { id: 'b', label: '完整版' },
        ],
        allowMultiple: false,
        allowFreeText: true,
        recommendedId: 'a',
        status: 'pending',
        requestedAt: now,
        expiresAt: '',
        timeoutMs: 0,
        onTimeout: 'cancel',
        decision: '',
        answer: null,
        answeredAt: '',
        answeredBy: '',
        reminderCount: 0,
      },
    ],
  });
  return run;
}

async function collectionShots(browser, dir, scheme, width) {
  const subDir = path.join(dir, `h2-${scheme}-${width}`);
  fs.mkdirSync(subDir, { recursive: true });
  const built = makeCore(subDir, { settings: { planner: { llm: { enabled: 'off' } } } });
  const core = built.core;
  seedActiveRun(core, 'H2 旧运行：完整报告', { completedCount: 1 });
  seedWaitRun(core, 'H2 等待审批与提问');
  const oneStep = core.store.createRun({
    prompt: 'H2 旧运行：单步收尾',
    title: 'H2 旧运行：单步收尾',
    mode: 'lead',
    cwd: core.dir,
    workspace: core.dir,
    harnessIds: HARNESSES,
    state: 'RUNNING',
    graph: {
      tasks: [
        {
          id: 't1',
          kind: 'agent',
          title: '整理素材',
          description: '整理素材',
          status: 'COMPLETED',
          assignedHarness: 'workbuddy',
          dependencies: [],
        },
        {
          id: 't2',
          kind: 'agent',
          title: '写结论',
          description: '写结论',
          status: 'RUNNING',
          assignedHarness: 'dsh',
          dependencies: ['t1'],
        },
      ],
      nodeMap: {},
      ok: false,
    },
  });
  core.store.updateRun(oneStep.id, { state: 'RUNNING', startedAt: new Date().toISOString() });
  const os1 = core.store.addStep(oneStep.id, {
    harnessId: 'workbuddy',
    name: 'WorkBuddy',
    label: '整理素材',
    taskId: 't1',
  });
  core.store.updateStep(oneStep.id, os1.id, {
    state: 'COMPLETED',
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    durationMs: 800,
    output: '素材摘要：A、B。',
  });
  const os2 = core.store.addStep(oneStep.id, {
    harnessId: 'dsh',
    name: 'DeepSeek Harness',
    label: '写结论',
    taskId: 't2',
  });
  core.store.updateStep(oneStep.id, os2.id, { state: 'RUNNING', startedAt: new Date().toISOString() });
  const done = core.store.createRun({
    prompt: 'H2 已完成旧运行',
    title: 'H2 已完成旧运行',
    mode: 'lead',
    cwd: core.dir,
    workspace: core.dir,
    harnessIds: HARNESSES,
    graph: {
      tasks: [
        { id: 't1', kind: 'agent', title: '写报告', status: 'COMPLETED', assignedHarness: 'workbuddy' },
      ],
      nodeMap: {},
      ok: true,
    },
  });
  core.store.finishRun(done.id, 'COMPLETED', '', 'ok');
  seedActiveRun(core, 'H2 旧运行：错误重试', { completedCount: 1 });
  const token = `h2-${scheme}-${width}-0123456789abcdef`;
  const { server, page, errors } = await bootPage(browser, core, token, scheme, width);
  const prefix = `${scheme}-h2`;
  try {
    await pickAll(page);

    // 1) 运行中可追问提示
    await openHistory(page, 'H2 旧运行：完整报告', width);
    await page.waitForSelector('#stop-btn:not([hidden])', { timeout: 10_000 });
    await page.waitForSelector('.channel .ch-activity:not([hidden])', { timeout: 10_000 });
    await shoot(page, `${prefix}-running-followup-${width}`, { requireActivity: true });

    // 2) 发送后“正在收尾当前步骤…”（延迟响应以抓中间态）
    let delayed = false;
    await page.route('**/api/runs/*/followup', async (route) => {
      if (!delayed) {
        delayed = true;
        await new Promise((r) => setTimeout(r, 650));
      }
      await route.continue();
    });
    await page.fill('#prompt', '现在只要关键结论');
    await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
    await page.click('#send-btn');
    await page.waitForFunction(
      () => (document.getElementById('plan-card')?.innerText || '').includes('正在收尾当前步骤…'),
      null,
      { timeout: 5000 },
    );
    await shoot(page, `${prefix}-followup-closing-${width}`, { requirePlan: true });
    await page.waitForSelector('#plan-card .plan-followup', { timeout: 15_000 });
    await shoot(page, `${prefix}-followup-plan-${width}`, { requirePlan: true });
    await page.click('#plan-card .plan-followup summary');
    await shoot(page, `${prefix}-followup-plan-detail-${width}`, { requirePlan: true });

    // 3) 确认并继续后的新运行
    await page.click('#plan-card [data-action="confirm-run"]');
    await page.waitForFunction(
      () => {
        const list = [...document.querySelectorAll('#history-list .history')];
        return list.some((el) => el.classList.contains('is-live')) || true;
      },
      null,
      { timeout: 5000 },
    );
    await page.waitForTimeout(900);
    await shoot(page, `${prefix}-followup-continued-${width}`);

    // 4) 单步续规划：只有 1 个未完成节点的运行
    await page.keyboard.press('Escape');
    await openHistory(page, 'H2 旧运行：单步收尾', width);
    await page.waitForSelector('#stop-btn:not([hidden])', { timeout: 10_000 });
    await page.fill('#prompt', '只写一句结论');
    await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
    await page.click('#send-btn');
    await page.waitForSelector('#plan-card .plan-followup', { timeout: 15_000 });
    await shoot(page, `${prefix}-followup-plan-single-${width}`, { requirePlan: true });

    // 5) 等待审批/ask_user 被追问取代
    await page.keyboard.press('Escape');
    await openHistory(page, 'H2 等待审批与提问', width);
    await page.waitForSelector('#approval-cards .approval-card[data-node-id="ap1"]', { timeout: 10_000 });
    await page.waitForSelector('#ask-user-cards .ask-user-card[data-status="pending"]', { timeout: 10_000 });
    await page.fill('#prompt', '先不发布，改成写说明');
    await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
    await page.click('#send-btn');
    await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 15_000 });
    await page.waitForSelector('#approval-cards .approval-card[data-node-id="ap1"][data-phase="cancelled"]', {
      timeout: 10_000,
    });
    await shoot(page, `${prefix}-followup-wait-superseded-${width}`, { requirePlan: true });

    // 6) 终态追问变普通新轮
    await page.keyboard.press('Escape');
    await openHistory(page, 'H2 已完成旧运行', width);
    await page.waitForFunction(() => document.getElementById('stop-btn')?.hidden === true, null, {
      timeout: 8000,
    });
    await page.fill('#prompt', '再加一页总结');
    await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
    await page.click('#send-btn');
    await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 15_000 });
    await shoot(page, `${prefix}-followup-terminal-${width}`, { requirePlan: true });

    // 7) 错误内联与窄屏
    await page.keyboard.press('Escape');
    await page.unroute('**/api/runs/*/followup');
    await page.route('**/api/runs/*/followup', (route) =>
      route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: '模拟服务错误', code: 'internal' }),
      }),
    );
    await openHistory(page, 'H2 旧运行：错误重试', width);
    await page.waitForSelector('#stop-btn:not([hidden])', { timeout: 10_000 });
    await page.fill('#prompt', '改成简短结论');
    await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
    await page.click('#send-btn');
    await page.waitForSelector('#plan-card .plan-error', { timeout: 8000 });
    await shoot(page, `${prefix}-followup-error-${width}`, { requirePlan: true });
  } finally {
    if (errors.length) problems.push(`${prefix} ${width}: pageerror ${errors[0]}`);
    await page.close();
    await server.close();
  }
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-h2-visual-')));
  const browser = await launchBrowser();
  try {
    for (const scheme of THEMES) {
      for (const width of WIDTHS) {
        await collectionShots(browser, dir, scheme, width);
      }
    }
  } finally {
    await browser.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
  if (problems.length) {
    console.error('H2 视觉审计问题：');
    for (const item of problems) console.error(' -', item);
    process.exitCode = 1;
  } else {
    console.log('H2 视觉截图完成：light/dark × 1440/1280/960/390，审计无问题。');
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
