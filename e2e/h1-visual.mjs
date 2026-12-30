/**
 * H1 视觉截图矩阵（light/dark × 1440/1280/960/390）：
 * LLM 多节点计划卡（折叠人话理由/警告）、计划卡添加「向你提问」、提问卡未答单/多选/自由输入/已答、
 * 收件箱问题条目、运行中活动行（思考/命令/文件/等待/降级）。
 * 临时目录 + 假数据，不消耗真实额度，不读写 ~/.icolink。用法：node e2e/h1-visual.mjs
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
const problems = [];

const LLM_PLAN = JSON.stringify({
  title: '期末复习计划',
  summary: '先梳理范围，再安排节奏，最后检查可行性',
  rationale: '把复习拆成梳理、安排和检查三步，分别交给不同模型互相照看，避免自己漏掉重点。',
  warnings: ['如果时间只剩两周，可以把三步压缩成两轮'],
  nodes: [
    {
      id: 'n1',
      kind: 'agent',
      title: '梳理复习范围',
      description: '列出考试范围和薄弱点，输出一份清单。',
      assignedHarness: 'workbuddy',
      dependencies: [],
    },
    {
      id: 'n2',
      kind: 'agent',
      title: '制定复习节奏',
      description: '按清单排出每天可执行的复习安排。',
      assignedHarness: 'dsh',
      dependencies: ['n1'],
    },
    {
      id: 'n3',
      kind: 'agent',
      title: '检查计划可行性',
      description: '独立检查时间安排是否现实并指出风险。',
      assignedHarness: 'workbuddy',
      dependencies: ['n2'],
    },
  ],
});

async function launchBrowser() {
  const { chromium } = await import('playwright-core');
  for (const channel of ['chrome', 'msedge']) {
    try {
      return await chromium.launch({ channel, headless: true });
    } catch {
      /* next channel */
    }
  }
  throw new Error('本机没有 Chrome / Edge，无法生成 H1 截图');
}

function askEntry(nodeId, overrides = {}) {
  return {
    nodeId,
    question: overrides.question || '先做哪一版？',
    options: overrides.options || [
      { id: 'simple', label: '简洁版', description: '更快交付' },
      { id: 'full', label: '完整版', description: '更全面' },
    ],
    allowMultiple: overrides.allowMultiple === true,
    allowFreeText: overrides.allowFreeText !== false,
    recommendedId: overrides.recommendedId ?? 'full',
    status: overrides.status || 'pending',
    requestedAt: new Date().toISOString(),
    expiresAt: '',
    timeoutMs: 0,
    onTimeout: 'cancel',
    decision: overrides.status === 'answered' ? 'answered' : '',
    answer: overrides.answer || null,
    answeredAt: '',
    answeredBy: '',
    reminderCount: 0,
  };
}

function seedAskRun(store, dir, title, entries) {
  const run = store.createRun({
    prompt: title,
    title,
    mode: 'lead',
    cwd: dir,
    workspace: dir,
    harnessIds: ['workbuddy', 'dsh'],
    state: 'RUNNING',
    graph: {
      tasks: entries.map((entry) => ({
        id: entry.nodeId,
        kind: 'ask_user',
        title: `向你提问：${entry.question}`,
        status: 'RUNNING',
        askUser: {
          question: entry.question,
          options: entry.options,
          allowMultiple: entry.allowMultiple === true,
          allowFreeText: entry.allowFreeText !== false,
          recommendedId: entry.recommendedId || '',
        },
        askUserState: entry.status,
        dependencies: [],
      })),
      ok: false,
    },
  });
  store.updateRun(run.id, { askUsers: entries });
  return run;
}

async function shoot(page, name, { requireAsk = false, requireActivity = false } = {}) {
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
  const audit = await page.evaluate(() => {
    const overflow = document.documentElement.scrollWidth - window.innerWidth;
    const dialogOpen = document.querySelectorAll('dialog[open]').length;
    const vw = window.innerWidth;
    const askBoxes = [...document.querySelectorAll('.ask-user-card')]
      .filter((el) => el.getClientRects().length)
      .map((el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, vw, clipped: el.scrollWidth > el.clientWidth + 3 };
      });
    const acts = [...document.querySelectorAll('.channel .ch-activity')]
      .filter((el) => !el.hidden)
      .map((el) => ({ text: el.textContent, right: el.getBoundingClientRect().right, vw }));
    const livePlaceholders = [
      ...document.querySelectorAll('.channel .ch-output.is-placeholder, .channel .ch-summary'),
    ].filter(
      (el) => !el.hidden && el.getClientRects().length && /正在思考…|等待启动…/.test(el.textContent || ''),
    ).length;
    const inboxItem = document.querySelector('.inbox-item[data-kind="ask_user"]');
    const inboxBox = inboxItem
      ? (() => {
          const r = inboxItem.getBoundingClientRect();
          return { left: r.left, right: r.right, vw };
        })()
      : null;
    return { overflow, dialogOpen, askBoxes, acts, livePlaceholders, inboxBox };
  });
  if (audit.overflow > 1) problems.push(`${name}: 横向溢出 ${audit.overflow}px`);
  if (audit.dialogOpen > 0) problems.push(`${name}: 出现模态 dialog ${audit.dialogOpen}`);
  if (requireAsk) {
    if (!audit.askBoxes.length) problems.push(`${name}: 没有可见提问卡`);
    for (const box of audit.askBoxes) {
      if (box.left < -1 || box.right > box.vw + 1) problems.push(`${name}: 提问卡越出视口`);
      if (box.clipped) problems.push(`${name}: 提问卡内容被截断`);
    }
  }
  if (requireActivity) {
    if (!audit.acts.length) problems.push(`${name}: 没有可见活动行`);
    if (audit.livePlaceholders > 0) problems.push(`${name}: 运行中仍显示旧的占位状态预览行`);
    for (const act of audit.acts) {
      if (act.right > act.vw + 1) problems.push(`${name}: 活动行横向越界`);
    }
  }
  if (audit.inboxBox && (audit.inboxBox.left < -1 || audit.inboxBox.right > audit.inboxBox.vw + 1)) {
    problems.push(`${name}: 收件箱提问条目越界`);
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
      await page.waitForTimeout(180);
    }
  }
  await item.click();
  if (width <= 480) {
    const hide = page.locator('#hide-sidebar');
    if (await hide.isVisible()) {
      await hide.click();
      await page.waitForTimeout(180);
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
  await page.goto(`${base}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#window:not([hidden])', { timeout: 10_000 });
  await page.waitForSelector('#history-list', { state: 'attached', timeout: 10_000 });
  await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });
  await page.waitForTimeout(300);
  return { server, page, errors };
}

async function planShots(browser, dir, scheme, width) {
  const subDir = path.join(dir, `plan-${scheme}-${width}`);
  fs.mkdirSync(subDir, { recursive: true });
  const built = makeCore(subDir, {
    settings: { planner: { llm: { enabled: 'auto', timeoutMs: 45000 } } },
  });
  const core = built.core;
  core.__plannerLlmCall = async () => ({
    ok: true,
    text: LLM_PLAN,
    usage: { tokens: 120, costUsd: 0.002, source: 'measured' },
    durationMs: 16,
  });
  const token = `h1-plan-${scheme}-${width}`;
  const { server, page, errors } = await bootPage(browser, core, token, scheme, width);
  const prefix = `${scheme}-h1`;
  try {
    await pickAll(page);
    await page.fill('#prompt', '为我设计一份复习计划');
    await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled, null, {
      timeout: 15_000,
    });
    await page.click('#send-btn');
    await page.waitForFunction(() => document.querySelectorAll('#plan-card .plan-node').length >= 3, null, {
      timeout: 15_000,
    });
    await page.waitForSelector('.graph-node[data-node-id]', { state: 'attached', timeout: 10_000 });
    await page.waitForTimeout(350);
    const planInfo = await page.evaluate(() => {
      const box = document.getElementById('plan-card');
      const settings = box?.querySelector('.plan-settings');
      return {
        nodes: box?.querySelectorAll('.plan-node').length || 0,
        settingsOpen: settings?.hasAttribute('open') || false,
        summary: settings?.querySelector('summary')?.textContent || '',
        warnings: box?.querySelectorAll('.plan-warning-inline').length || 0,
      };
    });
    if (
      planInfo.nodes < 3 ||
      planInfo.settingsOpen ||
      planInfo.summary !== '理由与说明' ||
      !planInfo.warnings
    ) {
      problems.push(
        `${prefix}-plan-llm-${width}: 计划卡默认层/折叠理由/警告异常 ${JSON.stringify(planInfo)}`,
      );
    }
    await shoot(page, `${prefix}-plan-llm-${width}`);

    await page.click('#plan-card [data-action="toggle-add"]');
    await page.waitForSelector('#plan-card [data-action="add-ask-user"]');
    await page.click('#plan-card [data-action="add-ask-user"]');
    await page.waitForSelector('#plan-card .plan-inline-panel [data-ask-field="question"]');
    await page.fill('#plan-card .plan-inline-panel [data-ask-field="question"]', '先做哪一版？');
    await page.fill('#plan-card .plan-inline-panel [data-ask-field="options"]', '简洁版\n完整版');
    await page.waitForTimeout(150);
    await shoot(page, `${prefix}-plan-add-ask-${width}`);
  } finally {
    if (errors.length) problems.push(`${prefix} plan ${width}: pageerror ${errors[0]}`);
    await page.close();
    await server.close();
  }
}

async function runShots(browser, dir, scheme, width) {
  const subDir = path.join(dir, `runs-${scheme}-${width}`);
  fs.mkdirSync(subDir, { recursive: true });
  const built = makeCore(subDir);
  const core = built.core;
  const seedDir = built.dir;
  seedAskRun(core.store, seedDir, 'H1 提问卡单选', [
    askEntry('ask1', { question: '先做哪一版？', recommendedId: 'full' }),
  ]);
  seedAskRun(core.store, seedDir, 'H1 提问卡多选', [
    askEntry('ask2', {
      question: '想包含哪些内容？',
      allowMultiple: true,
      recommendedId: 'simple',
      options: [
        { id: 'simple', label: '基础题' },
        { id: 'full', label: '拔高题' },
        { id: 'mock', label: '模拟卷' },
      ],
    }),
  ]);
  seedAskRun(core.store, seedDir, 'H1 提问卡已答', [
    askEntry('ask3', {
      question: '先做哪一版？',
      status: 'answered',
      answer: {
        selected: ['full'],
        freeText: '尽量今天完成',
        text: '已选：完整版\n补充：尽量今天完成',
        at: new Date().toISOString(),
        by: 'local-user',
      },
    }),
  ]);
  const activityRun = core.store.createRun({
    prompt: 'H1 活动行',
    title: 'H1 活动行',
    mode: 'lead',
    cwd: seedDir,
    workspace: seedDir,
    harnessIds: ['workbuddy', 'dsh'],
    state: 'RUNNING',
    graph: {
      tasks: [
        { id: 't1', title: '活跃步骤', status: 'RUNNING', assignedHarness: 'workbuddy' },
        { id: 't2', title: '等待步骤', status: 'RUNNING', assignedHarness: 'dsh', askUserState: 'pending' },
      ],
      ok: false,
    },
  });
  core.store.updateRun(activityRun.id, {
    askUsers: [askEntry('waitask', { question: '继续执行吗？', recommendedId: '' })],
  });
  const startedAt = new Date(Date.now() - 25_000).toISOString();
  const stepActive = core.store.addStep(activityRun.id, {
    harnessId: 'workbuddy',
    name: 'WorkBuddy',
    label: '活跃步骤',
    taskId: 't1',
  });
  core.store.updateStep(activityRun.id, stepActive.id, {
    state: 'RUNNING',
    startedAt,
    activity: { kind: 'thinking', startedAt, thoughtStartedAt: new Date(Date.now() - 4000).toISOString() },
  });
  const stepDegraded = core.store.addStep(activityRun.id, {
    harnessId: 'dsh',
    name: 'DeepSeek Harness',
    label: '降级步骤',
    taskId: 't2',
  });
  core.store.updateStep(activityRun.id, stepDegraded.id, {
    state: 'RUNNING',
    startedAt: new Date(Date.now() - 9000).toISOString(),
  });

  const token = `h1-runs-${scheme}-${width}`;
  const { server, page, errors } = await bootPage(browser, core, token, scheme, width);
  const prefix = `${scheme}-h1`;
  try {
    await openHistory(page, 'H1 提问卡单选', width);
    await page.waitForSelector('#ask-user-cards .ask-user-card[data-status="pending"]', { timeout: 10_000 });
    await page.fill('#ask-user-cards .ask-free-input', '尽量今天完成');
    await page.waitForTimeout(200);
    await shoot(page, `${prefix}-ask-single-${width}`, { requireAsk: true });

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#window:not([hidden])', { timeout: 10_000 });
    await openHistory(page, 'H1 提问卡多选', width);
    await page.waitForSelector('#ask-user-cards .ask-user-card[data-status="pending"]', { timeout: 10_000 });
    await page.click('#ask-user-cards .ask-option[data-option-id="simple"]');
    await page.click('#ask-user-cards .ask-option[data-option-id="mock"]');
    await page.waitForTimeout(200);
    await shoot(page, `${prefix}-ask-multi-${width}`, { requireAsk: true });

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#window:not([hidden])', { timeout: 10_000 });
    await openHistory(page, 'H1 提问卡已答', width);
    await page.waitForSelector('#ask-user-cards .ask-user-card[data-status="answered"]', { timeout: 10_000 });
    await page.waitForTimeout(200);
    await shoot(page, `${prefix}-ask-answered-${width}`, { requireAsk: true });

    await page.click('#rail-inbox');
    await page.waitForSelector('#inbox-panel:not([hidden])');
    await page.waitForSelector('.inbox-item[data-kind="ask_user"]', { timeout: 10_000 });
    await page.waitForTimeout(250);
    await shoot(page, `${prefix}-inbox-ask-${width}`);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.getElementById('inbox-panel')?.hidden === true);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#window:not([hidden])', { timeout: 10_000 });
    await openHistory(page, 'H1 活动行', width);
    await page.waitForSelector('.channel .ch-activity:not([hidden])', { timeout: 10_000 });
    core.store.updateStep(activityRun.id, stepActive.id, {
      activity: {
        kind: 'thinking',
        startedAt,
        thoughtStartedAt: new Date(Date.now() - 4000).toISOString(),
      },
    });
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll('.channel .ch-activity')].some((el) =>
          /已思考 \d+ 秒/.test(el.textContent || ''),
        ),
      null,
      { timeout: 10_000 },
    );
    await page.waitForTimeout(180);
    await shoot(page, `${prefix}-activity-thinking-${width}`, { requireActivity: true });

    core.store.recordActivity(activityRun.id, stepActive.id, {
      type: 'tool_start',
      name: 'Bash',
      kind: 'command',
      detail: 'Get-Content C:\\Users\\Alice\\notes\\review-plan.md',
    });
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll('.channel .ch-activity')].some((el) =>
          /已运行 1 条命令 · Get-Content/.test(el.textContent || ''),
        ),
      null,
      { timeout: 10_000 },
    );
    await page.waitForTimeout(180);
    await shoot(page, `${prefix}-activity-command-${width}`, { requireActivity: true });

    core.store.recordActivity(activityRun.id, stepActive.id, {
      type: 'tool_start',
      name: 'Read',
      kind: 'file_read',
      detail: 'src/plan.js',
    });
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll('.channel .ch-activity')].some((el) =>
          /正在读取文件 src\/plan\.js/.test(el.textContent || ''),
        ),
      null,
      { timeout: 10_000 },
    );
    await page.waitForTimeout(180);
    await shoot(page, `${prefix}-activity-file-${width}`, { requireActivity: true });

    core.store.recordActivity(activityRun.id, stepActive.id, { type: 'waiting', reason: 'approval' });
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll('.channel .ch-activity')].some((el) =>
          /正在等待审批/.test(el.textContent || ''),
        ),
      null,
      { timeout: 10_000 },
    );
    await page.waitForTimeout(180);
    await shoot(page, `${prefix}-activity-wait-${width}`, { requireActivity: true });

    core.store.recordActivity(activityRun.id, stepActive.id, { type: 'tool_end' });
    await page.waitForFunction(
      () =>
        [...document.querySelectorAll('.channel .ch-activity')].some(
          (el) => el.dataset.kind === 'running' && /正在执行/.test(el.textContent || ''),
        ),
      null,
      { timeout: 10_000 },
    );
    await page.waitForTimeout(180);
    await shoot(page, `${prefix}-activity-degraded-${width}`, { requireActivity: true });
  } finally {
    if (errors.length) problems.push(`${prefix} runs ${width}: pageerror ${errors[0]}`);
    await page.close();
    await server.close();
  }
}

async function main() {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-h1-visual-')));
  const browser = await launchBrowser();
  try {
    for (const scheme of THEMES) {
      for (const width of WIDTHS) {
        await planShots(browser, dir, scheme, width);
        await runShots(browser, dir, scheme, width);
      }
    }
  } finally {
    await browser.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
  if (problems.length) {
    console.error('H1 视觉审计问题：');
    for (const item of problems) console.error(' -', item);
    process.exitCode = 1;
  } else {
    console.log('H1 视觉截图完成：light/dark × 1440/1280/960/390，审计无问题。');
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
