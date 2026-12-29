/* eslint-disable complexity -- F2 视觉审计/矩阵流程分支集中一处，便于按状态核对截图。 */
/**
 * Phase F2 视觉截图矩阵（light/dark × 1440/1280/960/390）：
 * 差异卡预览、高风险内联确认、已应用+撤销、歧义候选 chips、重规划预览、改图作用域 chip、
 * 右栏草稿节点编辑、版本历史抽屉/差异/回滚确认与窄屏；并做溢出/越界/小字审计。
 * 用法：node e2e/f2-visual.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startServer } from '../src/server.js';
import { makeCore } from './f1-helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'e2e', 'shots');
const WIDTHS = [1440, 1280, 960, 390];
const THEMES = ['light', 'dark'];
const shots = [];
const problems = [];

async function launchBrowser() {
  const { chromium } = await import('playwright-core');
  for (const channel of ['chrome', 'msedge']) {
    try {
      return await chromium.launch({ channel, headless: true });
    } catch {
      /* next */
    }
  }
  throw new Error('本机没有 Chrome / Edge，无法生成 F2 截图');
}

async function pickHarnesses(page, wanted) {
  await page.click('#harness-picker-btn');
  await page.waitForSelector('#harness-popover:not([hidden])');
  await page.waitForSelector('#harness-list .harness input[type="checkbox"]', { timeout: 10_000 });
  const boxes = page.locator('#harness-list .harness input[type="checkbox"]');
  const count = await boxes.count();
  for (let index = 0; index < count; index += 1) {
    const id = await boxes.nth(index).getAttribute('value');
    const should = wanted.includes(id);
    const checked = await boxes.nth(index).isChecked();
    if (should && !checked) await boxes.nth(index).check();
    if (!should && checked) await boxes.nth(index).uncheck();
  }
  await page.keyboard.press('Escape');
  await page.waitForSelector('#harness-popover', { state: 'hidden' });
}

async function sendPrompt(page, text) {
  await page.fill('#prompt', text);
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
  await page.click('#send-btn');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 15_000 });
}

async function sendEdit(page, text, status) {
  await page.fill('#prompt', text);
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
  await page.click('#send-btn');
  await page.waitForFunction(
    (wanted) => {
      const cards = [...document.querySelectorAll('#patch-cards .patch-card')];
      return cards.some((card) => card.dataset.status === wanted);
    },
    status,
    { timeout: 15_000 },
  );
}

async function audit(page) {
  return page.evaluate(() => {
    const vw = window.innerWidth;
    const issues = [];
    const overflow = document.documentElement.scrollWidth - vw;
    if (overflow > 1) issues.push(`page horizontal overflow ${overflow}px`);
    const roots = [
      '#stage',
      '#composer',
      '#patch-cards',
      '#graph-pane .graph-pane-head',
      '#draft-inspector',
      '#draft-history-drawer',
      '.toolbar',
    ];
    for (const sel of roots) {
      const root = document.querySelector(sel);
      if (!root || root.offsetParent === null || root.hidden) continue;
      if (root.id === 'draft-history-drawer') {
        const r = root.getBoundingClientRect();
        if (r.width > vw + 1 || r.right > vw + 1 || r.left < -1) {
          issues.push(
            `drawer out of viewport left=${Math.round(r.left)} right=${Math.round(r.right)} vw=${vw}`,
          );
        }
      }
      for (const node of root.querySelectorAll('*')) {
        const style = getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden' || style.position === 'fixed') continue;
        if (node.closest('.graph-world') || node.closest('.graph-canvas')) continue;
        const rect = node.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        if (rect.right > vw + 2 || rect.left < -2) {
          issues.push(
            `${sel} out of viewport: ${node.className || node.tagName} left=${Math.round(rect.left)} right=${Math.round(rect.right)} vw=${vw}`,
          );
          if (issues.length >= 10) break;
        }
        const hasText = [...node.childNodes].some(
          (child) => child.nodeType === 3 && child.textContent.trim(),
        );
        if (hasText && parseFloat(style.fontSize) < 11) {
          issues.push(`${sel} tiny text ${style.fontSize}: ${(node.textContent || '').trim().slice(0, 24)}`);
          if (issues.length >= 10) break;
        }
      }
    }
    const visibleCards = document.querySelectorAll('.patch-card:not([hidden])').length;
    if (visibleCards === 0 && document.querySelector('#patch-cards')?.hidden === false) {
      issues.push('patch-cards visible without cards');
    }
    return issues;
  });
}

async function capture(page, scheme, width, name) {
  await page.waitForTimeout(220);
  const issues = await audit(page);
  if (issues.length) problems.push(`${scheme} ${width} ${name}: ${issues.join('; ')}`);
  const file = path.join(OUT, `${scheme}-f2-${name}-${width}.png`);
  await page.screenshot({ path: file, fullPage: false });
  shots.push(path.basename(file));
}

async function ensureRightPane(page, width) {
  if (width < 900) {
    await page.click('#wb-tab-graph');
    await page.waitForTimeout(160);
    return;
  }
  const collapsed = await page.evaluate(() =>
    document.querySelector('.main')?.classList.contains('is-graph-collapsed'),
  );
  if (collapsed) {
    await page.click('#wb-toggle-canvas');
    await page.waitForTimeout(200);
  }
}

async function runMatrix(browser, scheme) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-f2-visual-')));
  const started = [];
  const core = makeCore(dir, started);
  const token = `f2-visual-${scheme}-0123456789abcd`;
  const server = await startServer({ core, token, port: 0 });
  try {
    for (const width of WIDTHS) {
      const context = await browser.newContext({
        viewport: { width, height: width === 390 ? 844 : 900 },
        colorScheme: scheme,
        deviceScaleFactor: 1,
      });
      const page = await context.newPage();
      page.on('pageerror', (error) => console.error('F2 visual pageerror:', String(error)));
      await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#window:not([hidden])', { timeout: 10_000 });
      await page.waitForSelector('#send-btn', { timeout: 10_000 });
      await pickHarnesses(page, ['workbuddy', 'dsh']);
      await sendPrompt(page, '先计划，WorkBuddy 和 DeepSeek Harness 并行实现，独立复核后汇总');
      await page.waitForFunction(
        () => document.querySelectorAll('#graph-canvas .graph-node').length >= 4,
        null,
        {
          timeout: 10_000,
        },
      );
      await page.waitForTimeout(300);

      // 1) 改图预览差异卡（真实执行者变更）
      await sendEdit(page, '把执行 2 换成 WorkBuddy', 'preview');
      await capture(page, scheme, width, 'diff-preview');
      await page.click('#patch-cards .patch-card:last-child [data-action="patch-apply"]');
      await page.waitForFunction(() => document.getElementById('plan-card')?.dataset.revision === '2');
      await page.waitForFunction(
        () => document.querySelector('#patch-cards .patch-card:last-child')?.dataset.status === 'applied',
      );
      await capture(page, scheme, width, 'applied-undo');

      // 2) 高风险预算内联确认
      await sendEdit(page, '把预算改成 1000 tokens', 'preview');
      await page.click('#patch-cards .patch-card:last-child [data-action="patch-apply"]');
      await page.waitForFunction(() => document.getElementById('plan-card')?.dataset.revision === '3');
      await sendEdit(page, '把预算改成 5000 tokens', 'preview');
      await page.click('#patch-cards .patch-card:last-child [data-action="patch-apply"]');
      await page.waitForSelector('#patch-cards .patch-card:last-child .patch-risk');
      await capture(page, scheme, width, 'risk-confirm');
      await page.click('#patch-cards .patch-card:last-child [data-action="patch-risk-cancel"]');
      await page.click('#patch-cards .patch-card:last-child [data-action="patch-cancel"]');
      await page.waitForFunction(
        () => !document.querySelector('#patch-cards .patch-card[data-status="preview"]'),
      );

      // 3) 歧义候选 chips（未选中节点时“把它换成 DeepSeek Harness”）
      await sendEdit(page, '把它换成 DeepSeek Harness', 'ambiguous');
      await capture(page, scheme, width, 'ambiguous-chips');
      await page.click('#patch-cards .patch-card:last-child [data-action="patch-cancel"]');
      await page.waitForFunction(
        () => !document.querySelector('#patch-cards .patch-card[data-status="ambiguous"]'),
      );

      // 4) 重规划预览
      await sendEdit(page, '/replan', 'preview');
      await capture(page, scheme, width, 'replan-preview');
      await page.click('#patch-cards .patch-card:last-child [data-action="patch-cancel"]');
      await page.waitForFunction(
        () => !document.querySelector('#patch-cards .patch-card[data-status="preview"]'),
      );

      // 5) 改图作用域 chip（计划卡点选节点）
      const nodeId = await page.locator('#plan-card .plan-node').first().getAttribute('data-node-id');
      await page.click(`#plan-card .plan-node[data-node-id="${nodeId}"] .plan-node-title`);
      await page.waitForFunction(() => document.getElementById('composer-scope')?.hidden === false);
      await capture(page, scheme, width, 'scope-chip');

      // 6) 右栏草稿节点编辑
      await ensureRightPane(page, width);
      if (!(await page.locator('#draft-inspector').isVisible())) {
        await page.click(`#graph-canvas .graph-node[data-node-id="${nodeId}"]`);
      }
      await page.waitForFunction(
        (id) => document.getElementById('draft-inspector')?.dataset.nodeId === id,
        nodeId,
        { timeout: 10_000 },
      );
      await page.waitForSelector('#draft-inspector:not([hidden])');
      await capture(page, scheme, width, 'workbench-edit');

      // 7) 版本历史抽屉 → 差异 → 回滚确认
      await page.click('#wb-more-btn');
      await page.waitForSelector('#wb-more-menu:not([hidden])');
      await page.click('#draft-history-btn');
      await page.waitForSelector('#draft-history-drawer .dh-item', { timeout: 10_000 });
      const revs = await page.evaluate(() =>
        [...document.querySelectorAll('#draft-history-drawer .dh-item')].map((n) => n.dataset.rev),
      );
      await page.click(`#draft-history-drawer .dh-item[data-rev="${revs[revs.length - 1]}"]`);
      await page.waitForSelector('#draft-history-drawer .dh-diff .patch-change', { timeout: 10_000 });
      await capture(page, scheme, width, 'history-diff');
      await page.click('#draft-history-drawer [data-action="dh-rollback"]');
      await page.waitForSelector('#draft-history-drawer .dh-confirm');
      await capture(page, scheme, width, 'history-rollback-confirm');
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => document.getElementById('draft-history-drawer')?.hidden === true);
      if (width === 390) await capture(page, scheme, width, 'narrow');
      await context.close();
    }
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await launchBrowser();
  try {
    for (const scheme of THEMES) await runMatrix(browser, scheme);
  } finally {
    await browser.close();
  }
  console.log(`F2 截图 ${shots.length} 张已写入 e2e/shots`);
  if (problems.length) {
    console.error('F2 视觉审计问题：');
    for (const item of problems) console.error('  ! ' + item);
    process.exitCode = 1;
  } else {
    console.log('F2 视觉审计通过：无横向溢出/越界/小于 11px 文本');
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
