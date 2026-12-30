/**
 * G2 视觉截图矩阵（light/dark × 1440/1280/960/390）：
 * 知识库清爽列表/展开依据/更多菜单/筛选、自动化总览/编辑高级折叠/展开/设为自动化、
 * 输入区完全访问关闭态/开启勾选+风险+确认文案/计划卡提示+复位。
 * 临时目录 + 受控假数据，不耗真实额度，不写 ~/.icolink。运行：node e2e/g2-visual.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server.js';
import { createTrigger, makeCore, seedRun } from './f3-helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'e2e', 'shots');
const WIDTHS = [1440, 1280, 960, 390];
const THEMES = ['light', 'dark'];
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
  throw new Error('本机没有 Chrome / Edge，无法生成 G2 截图');
}

async function shoot(page, name, { requireDrawer = false, requirePlan = false } = {}) {
  await page.waitForTimeout(180);
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
  const audit = await page.evaluate(() => {
    const vis = (el) => el && !el.hidden && el.getClientRects().length > 0;
    const overflow = document.documentElement.scrollWidth - window.innerWidth;
    const dialogOpen = document.querySelectorAll('dialog[open]').length;
    const vw = window.innerWidth;
    const plan = document.getElementById('plan-card');
    const planBox = vis(plan)
      ? (() => {
          const r = plan.getBoundingClientRect();
          return { left: r.left, right: r.right, clipped: plan.scrollWidth > plan.clientWidth + 4 };
        })()
      : null;
    const drawer =
      document.getElementById('knowledge-drawer')?.hidden === false
        ? document.getElementById('knowledge-drawer')
        : document.getElementById('automation-drawer')?.hidden === false
          ? document.getElementById('automation-drawer')
          : null;
    const drawerBox = drawer
      ? (() => {
          const r = drawer.getBoundingClientRect();
          return {
            left: r.left,
            right: r.right,
            clipped: drawer.scrollWidth > drawer.clientWidth + 4,
            text: drawer.innerText || '',
          };
        })()
      : null;
    const anyPop = [
      ...document.querySelectorAll('.knowledge-advanced-pop, .knowledge-more-menu, .trg-row-menu'),
    ]
      .filter(vis)
      .map((el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
      });
    const badPop = anyPop.some(
      (r) => r.left < -1 || r.right > vw + 1 || r.top < -1 || r.bottom > window.innerHeight + 1,
    );
    const knowledgeRows =
      document.getElementById('knowledge-drawer')?.hidden === false
        ? [...document.querySelectorAll('#knowledge-list .knowledge-row')]
        : [];
    const knowledgeBad = knowledgeRows.some((row) => {
      const text = ['knowledge-head', 'knowledge-content', 'knowledge-meta']
        .map((cls) => row.querySelector(`.${cls}`)?.textContent || '')
        .join(' ');
      const primary = [...row.querySelectorAll('.knowledge-actions > .knowledge-primary')].filter(vis).length;
      return (
        /run_[A-Za-z0-9_-]{4,}/.test(text) || /来自\s+(workbuddy|dsh)(?![A-Za-z])/.test(text) || primary > 1
      );
    });
    const planText = vis(plan) ? plan.innerText || '' : '';
    const badExec = [...document.querySelectorAll('#plan-card .plan-exec-select')].flatMap((sel) =>
      [...sel.options].map((o) => o.textContent.trim()).filter((t) => /^(workbuddy|dsh)$/.test(t)),
    );
    const autoText =
      document.getElementById('automation-drawer')?.hidden === false
        ? document.getElementById('automation-drawer').innerText || ''
        : '';
    const forbiddenAuto =
      /触发器/.test(autoText) || /绑定 v\d/.test(autoText) || /fingerprint|sandboxMode|指纹/.test(autoText);
    return {
      overflow,
      dialogOpen,
      vw,
      planBox,
      drawerBox: drawerBox
        ? { left: drawerBox.left, right: drawerBox.right, clipped: drawerBox.clipped }
        : null,
      forbiddenAuto,
      badPop,
      knowledgeBad,
      badExec,
      planText,
    };
  });
  if (audit.overflow > 1) problems.push(`${name}: 横向溢出 ${audit.overflow}px`);
  if (audit.dialogOpen > 0) problems.push(`${name}: 出现模态 dialog ${audit.dialogOpen}`);
  if (audit.forbiddenAuto) problems.push(`${name}: 自动化界面出现触发器/版本号/指纹/sandboxMode 技术字样`);
  if (audit.badPop) problems.push(`${name}: 浮层越出视口`);
  if (audit.knowledgeBad) problems.push(`${name}: 知识卡片默认层泄露 run_id/内部 id 或出现多个主操作`);
  if (audit.badExec.length) problems.push(`${name}: 计划卡执行者显示内部 id ${audit.badExec[0]}`);
  if (requireDrawer && !audit.drawerBox) problems.push(`${name}: 没有可见抽屉`);
  if (audit.drawerBox) {
    if (audit.drawerBox.left < -1 || audit.drawerBox.right > audit.vw + 1) {
      problems.push(`${name}: 抽屉越出视口`);
    }
    if (audit.drawerBox.clipped) problems.push(`${name}: 抽屉内容被截断`);
  }
  if (requirePlan) {
    if (!audit.planBox) problems.push(`${name}: 没有可见计划卡`);
    else if (audit.planBox.left < -1 || audit.planBox.right > audit.vw + 1) {
      problems.push(`${name}: 计划卡越出视口`);
    } else if (audit.planBox.clipped) problems.push(`${name}: 计划卡内容被截断`);
  }
  return audit;
}

async function pickAll(page) {
  if (!(await page.locator('#harness-picker-btn').count())) return;
  await page.click('#harness-picker-btn');
  await page.waitForSelector('#harness-popover:not([hidden])', { timeout: 10_000 });
  const boxes = page.locator('#harness-list .harness input[type="checkbox"]');
  for (let i = 0; i < (await boxes.count()); i += 1) {
    if (!(await boxes.nth(i).isChecked())) await boxes.nth(i).check();
  }
  await page.keyboard.press('Escape');
  await page.waitForSelector('#harness-popover', { state: 'hidden' });
}

function knowledgeRoute(runId, state) {
  const base = {
    verification: 'pending',
    stage: 'draft',
    status: 'open',
    conflictState: 'none',
    conflictsWith: [],
    supersedes: [],
    relatesTo: [],
    resolution: null,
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
      content:
        '发布流程必须保留人工复核与回滚窗口；' +
        '在自动发布前先完成回归、灰度、监控与值守确认，并把每一步的证据写入黑板便于追溯。'.repeat(4),
    },
  ];
  return async (route) => {
    const body = route.request().method() === 'POST' ? route.request().postDataJSON() || {} : null;
    if (body) {
      const entry = state.entries.find((item) => item.id === body.id);
      if (entry && body.action === 'confirm') entry.stage = 'confirmed';
      return route.fulfill({ status: 200, json: { entry } });
    }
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

async function collectionShots(browser, dir, scheme, width) {
  const subDir = path.join(dir, `g2-${scheme}-${width}`);
  fs.mkdirSync(subDir, { recursive: true });
  const built = makeCore(subDir, {
    settings: { planner: { llm: { enabled: 'off' } }, allowFullAccess: false },
  });
  const core = built.core;
  const run = seedRun(built.store, built.dir, { title: '历史发布运行' });
  built.store.finishRun(run.id, 'COMPLETED', '', 'ok');
  const created = createTrigger(built, {
    name: '每半小时巡检',
    type: 'schedule',
    enabled: true,
    schedule: { everySec: 1800 },
    params: { target: 'release' },
    permissions: { fullAccess: false, sandboxMode: 'inherit' },
  });
  createTrigger(built, {
    name: '外部事件自动化',
    type: 'webhook',
    enabled: true,
    secret: 'super-secret-value',
    permissions: { fullAccess: false, sandboxMode: 'inherit' },
  });
  const token = `g2-${scheme}-${width}-0123456789abcdef`;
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
  const prefix = `${scheme}-g2`;
  try {
    const kState = { entries: [] };
    await page.route(/\/api\/knowledge\?/, knowledgeRoute(run.id, kState));
    await page.route(`**/api/runs/${run.id}/knowledge`, knowledgeRoute(run.id, kState));
    await page.goto(`${base}/#t=${token}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#window:not([hidden])', { timeout: 10_000 });
    await page.waitForSelector('#history-list', { state: 'attached', timeout: 10_000 });
    await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });
    await page.waitForTimeout(240);

    // 1) 知识库清爽列表 / 展开依据 / 更多菜单 / 筛选
    await page.click('#knowledge-btn');
    await page.waitForSelector('#knowledge-drawer:not([hidden])', { timeout: 10_000 });
    await page.waitForSelector('#knowledge-list .knowledge-row', { timeout: 10_000 });
    await shoot(page, `${prefix}-knowledge-list-${width}`, { requireDrawer: true });
    await page.click('#knowledge-list .knowledge-details summary');
    await shoot(page, `${prefix}-knowledge-details-${width}`, { requireDrawer: true });
    await page.click('#knowledge-list .knowledge-more-btn');
    await page.waitForSelector('#knowledge-list .knowledge-more-menu:not([hidden])', { timeout: 5000 });
    await shoot(page, `${prefix}-knowledge-more-${width}`, { requireDrawer: true });
    await page.keyboard.press('Escape');
    await page.click('#knowledge-advanced-toggle');
    await page.waitForSelector('#knowledge-advanced-pop:not([hidden])', { timeout: 5000 });
    await page.click('.knowledge-adv-more summary');
    await shoot(page, `${prefix}-knowledge-filter-${width}`, { requireDrawer: true });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.getElementById('knowledge-advanced-pop')?.hidden === true);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.getElementById('knowledge-drawer')?.hidden === true);

    // 2) 自动化总览 / 编辑基本+高级折叠 / 展开高级 / 计划卡设为自动化
    await page.click('#nav-triggers');
    await page.waitForSelector(`#trg-list .trg-item[data-id="${created.id}"]`, { timeout: 10_000 });
    await shoot(page, `${prefix}-automation-list-${width}`, { requireDrawer: true });
    await page
      .locator(`#trg-list .trg-item[data-id="${created.id}"]`)
      .locator('xpath=..')
      .locator('.trg-more-btn')
      .click();
    await page.locator('#trg-list .trg-row-menu:not([hidden]) .trg-menu-item', { hasText: '编辑' }).click();
    await page.waitForSelector('#trg-form:not([hidden])', { timeout: 10_000 });
    await shoot(page, `${prefix}-automation-editor-${width}`, { requireDrawer: true });
    await page.click('#trg-advanced summary');
    await shoot(page, `${prefix}-automation-advanced-${width}`, { requireDrawer: true });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.getElementById('automation-drawer')?.hidden === true);

    // 3) 完全访问关闭态
    await shoot(page, `${prefix}-fullaccess-off-${width}`);

    // 4) 开启全局允许后刷新：勾选完全访问（风险提示 + 确认文案）
    core.config.updateSettings({ allowFullAccess: true });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#window:not([hidden])', { timeout: 10_000 });
    await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });
    await pickAll(page);
    await page.check('#full-access-toggle');
    await page.fill('#prompt', '检查发布前的机器状态');
    await shoot(page, `${prefix}-fullaccess-checked-${width}`);

    // 5) 发送后计划卡可见提示 + 输入区复位
    await page.click('#send-btn');
    await page.waitForSelector('#plan-card .plan-full-access', { timeout: 15_000 });
    await shoot(page, `${prefix}-fullaccess-plan-${width}`, { requirePlan: true });

    // 6) 计划卡 更多 → 设为自动化人话表单
    await page.click('#plan-card [data-action="toggle-more"]');
    await page.click('#plan-card [data-action="open-automation"]');
    await page.waitForSelector('#plan-card .plan-inline-panel [data-auto-field="name"]', { timeout: 10_000 });
    await shoot(page, `${prefix}-automation-set-${width}`, { requirePlan: true });
  } catch (error) {
    console.error('G2_VISUAL_ERROR', prefix, width, String(error?.stack || error));
    throw error;
  } finally {
    if (errors.length) problems.push(`${prefix} ${width}: pageerror ${errors[0]}`);
    await page.close();
    await server.close();
  }
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-g2-visual-')));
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
    console.error('G2 视觉审计问题：');
    for (const item of problems) console.error(' -', item);
    process.exitCode = 1;
  } else {
    console.log('G2 视觉截图完成：light/dark × 1440/1280/960/390，审计无问题。');
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
