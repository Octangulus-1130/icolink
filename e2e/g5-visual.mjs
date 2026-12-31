/* eslint-disable complexity -- G5 视觉夹具与审计集中一处便于对照。 */
/* G5 视觉截图与审计：light/dark × 1440/1280/960/390。
   覆盖首次引导初始两选项、接入 DeepSeek 默认折叠高级、自定义展开、API 错误内联、
   再想想后的提示 + 去设置可点、设置定位到规划模型（预设折叠）。
   只用临时目录 + 受控 mock 数据，不碰真实额度，不写 ~/.icolink。 */
import fs from 'node:fs';
import http from 'node:http';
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
const SECRET = 'sk-visual-g5-secret';

async function launchBrowser() {
  const { chromium } = await import('playwright-core');
  for (const channel of ['chrome', 'msedge']) {
    try {
      return await chromium.launch({ channel, headless: true });
    } catch {
      /* next channel */
    }
  }
  throw new Error('本机没有 Chrome / Edge，无法生成 G5 截图');
}

function listenMock(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        url: `http://127.0.0.1:${server.address().port}/v1`,
      });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    try {
      server.closeAllConnections?.();
    } catch {
      /* ignore */
    }
    server.close(() => resolve());
  });
}

async function openScenario(browser, rootDir, scheme, width, suffix, settings) {
  const dir = path.join(rootDir, `g5-${scheme}-${width}-${suffix}`);
  const built = makeCore(dir, { settings: { ...settings } });
  const token = `g5-${scheme}-${width}-${suffix}-0123456789abcdef`;
  const server = await startServer({ core: built.core, token, port: 0 });
  const page = await browser.newPage({
    viewport: { width, height: width <= 430 ? 844 : 900 },
    colorScheme: scheme,
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#window:not([hidden])', { timeout: 10_000 });
  await page.waitForSelector('#send-btn', { state: 'attached', timeout: 10_000 });
  return { built, server, page, errors };
}

async function shoot(page, name) {
  await page.waitForTimeout(180);
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
}

async function onboardingShots(browser, rootDir, scheme, width, mockUrl) {
  const { server, page, errors } = await openScenario(browser, rootDir, scheme, width, 'onb', {
    planner: { llm: { enabled: 'off' } },
    onboarding: { plannerDone: false },
  });
  const prefix = `${scheme}-g5-onboarding`;
  try {
    await page.waitForSelector('#planner-onboarding', { timeout: 10_000 });
    await shoot(page, `${prefix}-${width}`);
    const intro = await page.evaluate(auditBaseSource, {});
    if (intro.modal !== 0) problems.push(`${prefix}-${width}: 引导出现模态`);
    if (JSON.stringify(intro.buttons) !== JSON.stringify(['接入', '再想想'])) {
      problems.push(`${prefix}-${width}: 初始按钮不是两选项（${intro.buttons.join('/')}）`);
    }
    if (!intro.introHierarchy) problems.push(`${prefix}-${width}: 接入不是主按钮`);
    if (intro.overflow > 1) problems.push(`${prefix}-${width}: 横向溢出 ${intro.overflow}px`);
    if (Math.abs(intro.card.cx - intro.stage.cx) > 12) {
      problems.push(`${prefix}-${width}: 引导卡未水平居中`);
    }
    if (intro.card.cy < intro.stage.top + 4 || intro.card.cy > intro.stage.cy + 14) {
      problems.push(`${prefix}-${width}: 引导卡未垂直居中略偏上`);
    }
    if (intro.card.bottom > intro.composerTop - 2) {
      problems.push(`${prefix}-${width}: 引导卡与输入区重叠`);
    }
    if (!intro.transparentStage) problems.push(`${prefix}-${width}: 舞台背景断层`);
    if (intro.smallText) problems.push(`${prefix}-${width}: 引导出现 <11px 小字`);

    await page.click('#po-connect');
    await page.waitForSelector('#po-api-key');
    await shoot(page, `${prefix}-deepseek-${width}`);
    const ds = await page.evaluate(auditBaseSource, {});
    if (ds.baseHidden !== true || ds.modelHidden !== true) {
      problems.push(`${prefix}-deepseek-${width}: 预设未默认收起模型/地址`);
    }
    if (!ds.keyVisible) problems.push(`${prefix}-deepseek-${width}: API Key 不可见`);
    if (ds.overflow > 1) problems.push(`${prefix}-deepseek-${width}: 横向溢出`);
    if (!ds.stageScrollable && ds.card.bottom > ds.composerTop - 2) {
      problems.push(`${prefix}-deepseek-${width}: 表单与输入区重叠`);
    }

    await page.click('#planner-onboarding .po-provider[data-provider="custom"]');
    await shoot(page, `${prefix}-custom-${width}`);
    const custom = await page.evaluate(auditBaseSource, {});
    if (!custom.baseVisible || !custom.modelVisible) {
      problems.push(`${prefix}-custom-${width}: 自定义未直接显示模型/地址`);
    }
    if (custom.toggleVisible) problems.push(`${prefix}-custom-${width}: 自定义仍显示高级折叠`);
    if (custom.overflow > 1) problems.push(`${prefix}-custom-${width}: 横向溢出`);

    await page.click('#planner-onboarding .po-provider[data-provider="deepseek"]');
    await page.click('#po-advanced-toggle');
    await page.fill('#po-api-base', mockUrl);
    await page.fill('#po-api-model', 'mock-model');
    await page.fill('#po-api-key', SECRET);
    await page.click('#po-api-save');
    await page.waitForFunction(
      () => (document.getElementById('po-note')?.textContent || '').includes('鉴权失败'),
      null,
      { timeout: 8000 },
    );
    await shoot(page, `${prefix}-error-${width}`);
    const err = await page.evaluate(auditBaseSource, {});
    if (!err.errorInline) problems.push(`${prefix}-error-${width}: 错误未内联显示`);
    if (err.text.includes(SECRET)) problems.push(`${prefix}-error-${width}: 页面正文泄露 Key`);
    if (err.text.includes('unauthorized') || err.text.includes('Error:')) {
      problems.push(`${prefix}-error-${width}: 错误暴露技术堆码`);
    }
    if (err.overflow > 1) problems.push(`${prefix}-error-${width}: 横向溢出`);
  } finally {
    if (errors.length) problems.push(`${prefix}-${width}: pageerror ${errors[0]}`);
    await page.close();
    await server.close();
  }
}

async function skippedShots(browser, rootDir, scheme, width) {
  const { server, page, errors } = await openScenario(browser, rootDir, scheme, width, 'skip', {
    planner: { llm: { enabled: 'off' } },
    onboarding: { plannerDone: false },
  });
  const prefix = `${scheme}-g5-onboarding`;
  try {
    await page.waitForSelector('#planner-onboarding', { timeout: 10_000 });
    await page.click('#po-skip');
    await page.waitForFunction(() => !document.getElementById('planner-onboarding'), null, {
      timeout: 8000,
    });
    await page.waitForSelector('#planner-skip-hint:not([hidden])');
    await shoot(page, `${prefix}-skipped-${width}`);
    const skipped = await page.evaluate(auditBaseSource, {});
    if (!skipped.hintVisible) problems.push(`${prefix}-skipped-${width}: 再想想后提示不可见`);
    if (!/设置 → 运行与执行 → 规划模型/.test(skipped.text)) {
      problems.push(`${prefix}-skipped-${width}: 提示缺少设置路径`);
    }
    if (!skipped.goClickable) problems.push(`${prefix}-skipped-${width}: 去设置不可点`);
    if (skipped.hintOverlap) problems.push(`${prefix}-skipped-${width}: 提示遮挡输入框`);
    if (skipped.overflow > 1) problems.push(`${prefix}-skipped-${width}: 横向溢出`);

    await page.click('#planner-skip-go-settings');
    await page.waitForSelector('#settings-dialog[open]');
    await page.waitForFunction(
      () => {
        const grp = document.getElementById('settings-planner-group');
        const scroll = document.getElementById('settings-scroll');
        if (!grp || !scroll) return false;
        const r = grp.getBoundingClientRect();
        const s = scroll.getBoundingClientRect();
        return r.top < s.bottom && r.bottom > s.top;
      },
      null,
      { timeout: 8000 },
    );
    await page.selectOption('#set-planner-source', 'api');
    await page.evaluate(() => {
      const grp = document.getElementById('settings-planner-group');
      const sc = document.getElementById('settings-scroll');
      if (!grp || !sc) return;
      const taller = grp.getBoundingClientRect().height > sc.getBoundingClientRect().height - 16;
      grp.scrollIntoView?.({ block: taller ? 'start' : 'center' });
    });
    await shoot(page, `${prefix}-settings-${width}`);
    const settings = await page.evaluate(auditBaseSource, {});
    if (!settings.dialogOpen) problems.push(`${prefix}-settings-${width}: 设置未打开`);
    if (settings.currentCat !== 'settings-cat-run') {
      problems.push(`${prefix}-settings-${width}: 未定位运行与执行分类`);
    }
    if (!settings.groupVisible) problems.push(`${prefix}-settings-${width}: 规划模型组不在视区`);
    if (!settings.groupHeadingVisible) {
      problems.push(`${prefix}-settings-${width}: 规划模型标题被裁切`);
    }
    if (settings.settingsBaseHidden !== true || settings.settingsModelHidden !== true) {
      problems.push(`${prefix}-settings-${width}: 设置预设未收起模型/地址`);
    }
    if (settings.overflow > 1) problems.push(`${prefix}-settings-${width}: 设置横向溢出`);
  } finally {
    if (errors.length) problems.push(`${prefix}-skipped-${width}: pageerror ${errors[0]}`);
    await page.close();
    await server.close();
  }
}

// 在浏览器上下文里执行的审计函数（序列化后传入 page.evaluate）。
function auditBaseSource() {
  const vis = (el) => {
    if (!el || el.hidden) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && el.getClientRects().length > 0;
  };
  const rect = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return {
      left: r.left,
      right: r.right,
      top: r.top,
      bottom: r.bottom,
      width: r.width,
      height: r.height,
      cx: r.left + r.width / 2,
      cy: r.top + r.height / 2,
    };
  };
  const clickable = (el) => {
    if (!vis(el)) return false;
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(
      Math.max(0, Math.min(window.innerWidth - 1, r.left + r.width / 2)),
      Math.max(0, Math.min(window.innerHeight - 1, r.top + r.height / 2)),
    );
    return Boolean(hit && (hit === el || el.contains(hit) || hit.closest('button') === el));
  };
  const card = document.getElementById('planner-onboarding');
  const stage = document.querySelector('.main > .stage');
  const composer = document.getElementById('planner-onboarding') ? document.getElementById('composer') : null;
  const cr = rect(card);
  const sr = rect(stage);
  const composerTop = composer ? rect(composer).top : 0;
  const stageStyle = stage ? getComputedStyle(stage) : null;
  const smallText = [...(card?.querySelectorAll('*') || [])].some((el) => {
    if (!el.textContent?.trim() || el.children.length > 0) return false;
    return parseFloat(getComputedStyle(el).fontSize) < 11;
  });
  const hint = document.getElementById('planner-skip-hint');
  const hintRect = rect(hint);
  const boxRect = rect(document.querySelector('.composer-box'));
  const buttons = [...(card?.querySelectorAll('.po-actions .btn') || [])].map((b) =>
    (b.textContent || '').trim(),
  );
  const primaryBtn = card?.querySelector('.po-actions .btn-primary');
  const provider =
    document.getElementById('po-api-provider') || document.getElementById('set-planner-api-provider');
  const group = document.getElementById('settings-planner-group');
  const scroll = document.getElementById('settings-scroll');
  const gr = rect(group);
  const sc = rect(scroll);
  const heading = group?.querySelector('h3');
  const hr = rect(heading);
  const active = [...document.querySelectorAll('#settings-nav .settings-nav-btn.is-current')][0];
  return {
    modal: document.querySelectorAll('dialog[open]').length,
    text: document.getElementById('planner-onboarding')?.innerText || document.body.innerText || '',
    buttons,
    introHierarchy: Boolean(primaryBtn && buttons[0] === '接入'),
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    card: cr,
    stage: sr,
    composerTop,
    transparentStage:
      stageStyle &&
      (stageStyle.backgroundColor === 'rgba(0, 0, 0, 0)' || stageStyle.backgroundColor === 'transparent'),
    smallText,
    baseHidden: document.getElementById('po-api-base-field')?.hidden ?? null,
    modelHidden: document.getElementById('po-api-model-field')?.hidden ?? null,
    settingsBaseHidden: document.getElementById('set-planner-api-base-field')?.hidden ?? null,
    settingsModelHidden: document.getElementById('set-planner-api-model-field')?.hidden ?? null,
    baseVisible: !document.getElementById('po-api-base-field')?.hidden,
    modelVisible: !document.getElementById('po-api-model-field')?.hidden,
    keyVisible: vis(document.getElementById('po-api-key')),
    toggleVisible: vis(document.getElementById('po-advanced-toggle')),
    stageScrollable: stageStyle?.overflowY === 'auto' || stageStyle?.overflowY === 'scroll',
    errorInline: Boolean(
      document.getElementById('po-note')?.classList.contains('is-error') &&
      (document.getElementById('po-note')?.textContent || '').trim(),
    ),
    hintVisible: vis(hint),
    goClickable: clickable(document.getElementById('planner-skip-go-settings')),
    hintOverlap: Boolean(hintRect && boxRect && hintRect.bottom > boxRect.top + 1),
    dialogOpen: Boolean(document.getElementById('settings-dialog')?.open),
    currentCat: active?.dataset?.settingsJump || '',
    groupVisible: Boolean(gr && sc && gr.top < sc.bottom && gr.bottom > sc.top),
    groupHeadingVisible: Boolean(hr && sc && hr.top >= sc.top - 1 && hr.bottom <= sc.bottom + 1),
    provider: provider?.value || '',
  };
}

async function main() {
  const rootDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-g5-visual-')));
  const mock = await listenMock((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
    });
  });
  let browser = null;
  try {
    browser = await launchBrowser();
    for (const scheme of THEMES) {
      for (const width of WIDTHS) {
        await onboardingShots(browser, rootDir, scheme, width, mock.url);
        await skippedShots(browser, rootDir, scheme, width);
      }
      console.log(`  ${scheme} done`);
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    await closeServer(mock.server);
    fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
  if (problems.length) {
    console.error(`G5_VISUAL_PROBLEMS ${problems.length}`);
    for (const item of problems) console.error('  -', item);
    process.exitCode = 1;
    return;
  }
  console.log(
    `G5 视觉审计通过：${THEMES.length * WIDTHS.length} 组 × 6 张 = ${THEMES.length * WIDTHS.length * 6} 张截图`,
  );
}

await main();
