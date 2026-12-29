/* eslint-disable max-lines-per-function, complexity -- F3 视觉矩阵：多场景截图与溢出/小字/越界审计集中便于逐张核对。 */
/**
 * Phase F3 视觉截图矩阵（light/dark × 1440/1280/960/390）：
 * trigger 节点草稿、审批卡、收件箱抽屉、黑板 finding 摘要、黑板检查器、自动化总览；
 * 每张截图同时做横向溢出/越界/小字/模态审计。
 * 用法：node e2e/f3-visual.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startServer } from '../src/server.js';
import { makeCore, seedRun, nowPlus, createTrigger } from './f3-helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'e2e', 'shots');
const WIDTHS = [1440, 1280, 960, 390];
const THEMES = ['light', 'dark'];
const shots = [];
const problems = [];

function auditPage() {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const issues = [];
  const overflow = document.documentElement.scrollWidth - vw;
  if (overflow > 1) issues.push(`page horizontal overflow ${overflow}px`);
  if (document.querySelectorAll('dialog[open]').length > 0) issues.push('unexpected modal dialog open');
  const roots = [
    '#approval-cards',
    '#inbox-panel',
    '#finding-summary',
    '#automation-drawer',
    '#trg-list',
    '#draft-inspector',
    '#node-inspector',
    '#inspector-blackboard',
    '#graph-pane .graph-pane-head',
    '#stage',
  ];
  for (const sel of roots) {
    const root = document.querySelector(sel);
    if (!root || root.hidden || root.offsetParent === null) continue;
    if (sel === '#inbox-panel' || sel === '#automation-drawer') {
      const r = root.getBoundingClientRect();
      if (r.left < -1 || r.right > vw + 1 || r.top < -1 || r.bottom > vh + 1) {
        issues.push(
          `${sel} out of viewport left=${Math.round(r.left)} right=${Math.round(r.right)} vw=${vw}`,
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
      const hasText = [...node.childNodes].some((child) => child.nodeType === 3 && child.textContent.trim());
      if (hasText && parseFloat(style.fontSize) < 11) {
        issues.push(`${sel} tiny text ${style.fontSize}: ${(node.textContent || '').trim().slice(0, 24)}`);
        if (issues.length >= 10) break;
      }
    }
  }
  return issues;
}

async function audit(page) {
  return page.evaluate(auditPage);
}

async function capture(page, scheme, width, name) {
  await page.waitForTimeout(240);
  const issues = await audit(page);
  if (issues.length) problems.push(`${scheme} ${width} ${name}: ${issues.join('; ')}`);
  const file = path.join(OUT, `${scheme}-f3-${name}-${width}.png`);
  await page.screenshot({ path: file, fullPage: false });
  shots.push(path.basename(file));
}

async function openHistoryRun(page, label) {
  await page.evaluate((text) => {
    const button = [...document.querySelectorAll('#history-list .history')].find(
      (item) => (item.textContent || '').includes(text) || (item.title || '').includes(text),
    );
    button?.click();
  }, label);
}

async function ensureChatTab(page, width) {
  if (width < 900) {
    const selected = await page.evaluate(
      () => document.getElementById('wb-tab-chat')?.getAttribute('aria-selected') === 'true',
    );
    if (!selected) {
      await page.click('#wb-tab-chat');
      await page.waitForTimeout(150);
    }
  }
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

function seedSceneData(built) {
  const { store, dir, core, knowledgeByRun } = built;
  const approvalRun = seedRun(store, dir, {
    title: 'F3 视觉审批',
    prompt: 'F3 视觉审批',
    approvals: [
      {
        nodeId: 'ap1',
        when: 'before',
        prompt: '确认把版本发布到生产环境？',
        status: 'pending',
        requestedAt: new Date().toISOString(),
        expiresAt: nowPlus(8 * 60_000),
        timeoutMs: 1800000,
        timeoutAction: 'cancel',
      },
    ],
    graph: {
      tasks: [
        { id: 'ap1', kind: 'approval', title: '发布审批', status: 'RUNNING', assignedHarness: 'workbuddy' },
        { id: 't2', kind: 'agent', title: '发布', status: 'PENDING', assignedHarness: 'dsh' },
      ],
      ok: true,
    },
  });
  store.updateRun(approvalRun.id, { state: 'RUNNING' });

  const budgetRun = seedRun(store, dir, { title: 'F3 视觉预算', prompt: 'F3 视觉预算' });
  store.updateRun(budgetRun.id, {
    state: 'RUNNING',
    budget: { paused: true, policy: 'ask', limits: { maxTokens: 2000 }, usage: { tokens: 2000 } },
  });

  const conflictRun = seedRun(store, dir, { title: 'F3 视觉冲突', prompt: 'F3 视觉冲突' });
  store.finishRun(conflictRun.id, 'COMPLETED', '', 'ok');
  knowledgeByRun.set(conflictRun.id, {
    entries: [
      {
        id: 'knowledge-0001',
        kind: 'claim',
        content: '采用方案 B 作为主架构，吞吐更高',
        status: 'open',
        conflictState: 'open',
        conflictsWith: ['knowledge-0002'],
        sourceHarness: 'workbuddy',
        sourceTask: 'discuss_r1_p1',
        round: 1,
        createdAt: '2026-12-29T10:00:00.000Z',
        evidence: [{ kind: 'file', ref: 'C:\\Users\\me\\secret\\design.md', note: '设计文档' }],
      },
      {
        id: 'knowledge-0002',
        kind: 'review_finding',
        content: '方案 B 的成本证据不足，需要补充压测',
        status: 'pending',
        conflictState: 'open',
        conflictsWith: ['knowledge-0001'],
        sourceHarness: 'dsh',
        sourceTask: 'discuss_r1_p2',
        round: 1,
        createdAt: '2026-12-29T10:01:00.000Z',
      },
      {
        id: 'knowledge-0003',
        kind: 'decision',
        content: '先做方案 B 的最小可用版本',
        status: 'resolved',
        sourceHarness: 'workbuddy',
        sourceTask: 'discuss_r1_h',
        round: 1,
      },
      {
        id: 'knowledge-0004',
        kind: 'open_question',
        content: '是否需要兼容旧数据格式？',
        status: 'open',
        sourceTask: 'discuss_r1_p1',
        round: 1,
      },
    ],
    problems: [],
  });

  const bbRun = seedRun(store, dir, {
    title: 'F3 视觉黑板',
    prompt: 'F3 视觉黑板',
    graph: {
      tasks: [
        { id: 'discuss_r1_p1', title: '第1轮 proposer', status: 'COMPLETED', assignedHarness: 'workbuddy' },
        { id: 'discuss_r1_p2', title: '第1轮 red-team', status: 'COMPLETED', assignedHarness: 'dsh' },
        { id: 'discuss_r1_h', title: '第1轮 主持人', status: 'COMPLETED', assignedHarness: 'workbuddy' },
        { id: 'discuss_r2_h', title: '第2轮 主持人', status: 'SKIPPED', assignedHarness: 'workbuddy' },
      ],
      ok: true,
    },
  });
  const step = store.addStep(bbRun.id, {
    harnessId: 'workbuddy',
    name: 'WorkBuddy',
    label: '第1轮 主持人',
    taskId: 'discuss_r1_h',
  });
  store.appendOutput(
    bbRun.id,
    step.id,
    '本轮汇总。\n{"consensus":["先做最小可用版本"],"disagreements":["成本估算"],"unresolved":["回滚方案"],"continue":false}\nCONTINUE: false',
  );
  store.updateStep(bbRun.id, step.id, { state: 'COMPLETED' });
  store.finishRun(bbRun.id, 'COMPLETED', '', 'ok');
  knowledgeByRun.set(bbRun.id, {
    entries: [
      {
        id: 'knowledge-0001',
        kind: 'claim',
        content: '采用方案 B 作为主架构，吞吐更高，需要补充压测与回滚演练计划',
        status: 'open',
        conflictState: 'open',
        conflictsWith: ['knowledge-0002'],
        sourceHarness: 'workbuddy',
        sourceTask: 'discuss_r1_p1',
        authorRole: 'proposer',
        round: 1,
        createdAt: '2026-12-29T10:00:00.000Z',
        evidence: [
          {
            kind: 'file',
            ref: 'C:\\Users\\me\\secret\\design.md',
            note: '设计文档',
          },
        ],
      },
      {
        id: 'knowledge-0002',
        kind: 'review_finding',
        content: '方案 B 的成本证据不足',
        status: 'pending',
        conflictState: 'resolved',
        conflictsWith: ['knowledge-0001'],
        sourceHarness: 'dsh',
        sourceTask: 'discuss_r1_p2',
        authorRole: 'red-team',
        round: 1,
      },
      {
        id: 'knowledge-0003',
        kind: 'decision',
        content: '决定先做方案 B 的最小可用版本',
        status: 'resolved',
        sourceHarness: 'workbuddy',
        sourceTask: 'discuss_r1_h',
        round: 1,
      },
      {
        id: 'knowledge-0004',
        kind: 'evidence',
        content: '基准测试显示吞吐提升 30%',
        status: 'supported',
        sourceHarness: 'dsh',
        sourceTask: 'discuss_r1_h',
        round: 1,
        evidence: [{ kind: 'citation', ref: 'https://example.invalid/bench', note: '基准' }],
      },
      {
        id: 'knowledge-0005',
        kind: 'todo',
        content: '补充回滚演练脚本',
        status: 'open',
        sourceTask: 'discuss_r1_h',
        round: 1,
      },
      {
        id: 'knowledge-0006',
        kind: 'open_question',
        content: '是否兼容旧数据格式？',
        status: 'open',
        sourceTask: 'discuss_r1_p1',
        round: 1,
      },
    ],
    problems: [],
  });

  const failedTrigger = createTrigger(built, {
    name: '定时巡检自动化',
    type: 'schedule',
    enabled: true,
    schedule: { everySec: 300 },
    params: { target: 'release' },
    join: { minIntervalSec: 60, maxRunsPerHour: 6 },
  });
  built.triggers.recordRun(failedTrigger.id, { runId: 'run_visual01', reason: '定时触发' });
  built.triggers.recordOutcome(failedTrigger.id, {
    runId: 'run_visual01',
    state: 'FAILED',
    error: '执行失败：模板校验未通过',
  });
  createTrigger(built, {
    name: '外部事件自动化',
    type: 'webhook',
    enabled: true,
    secret: 'visual-secret-value',
  });
  createTrigger(built, {
    name: '文件监听自动化',
    type: 'file',
    enabled: false,
    files: { paths: ['C:\\Users\\me\\secret\\docs', 'src/'], debounceSec: 30, recursive: true },
  });
  void core;
}

async function captureMatrix(browser, scheme) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-f3-visual-')));
  const built = makeCore(dir, {
    settings: { sandbox: { mode: 'prefer' }, budget: { limits: { maxTokens: 1000, maxCostUsd: 5 } } },
  });
  seedSceneData(built);
  const token = `f3-visual-${scheme}-0123456789abcd`;
  const server = await startServer({ core: built.core, token, port: 0 });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    for (const width of WIDTHS) {
      const context = await browser.newContext({
        viewport: { width, height: width === 390 ? 844 : 900 },
        colorScheme: scheme,
        deviceScaleFactor: 1,
      });
      const page = await context.newPage();
      page.on('pageerror', (error) => problems.push(`${scheme} ${width} pageerror: ${String(error)}`));
      await page.goto(`${base}/#t=${token}`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#window:not([hidden])', { timeout: 10_000 });
      await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });

      // 1) trigger 节点草稿 + 右栏检查器（高风险内联确认后编辑）
      await page.click('#new-btn');
      await page.waitForSelector('#new-session-item:not([hidden])');
      await page.click('#new-session-item');
      await page.waitForSelector('#send-btn:not([hidden])', { timeout: 10_000 });
      await pickHarnesses(page, ['workbuddy', 'dsh']);
      await page.fill('#prompt', '帮我写一份设计方案');
      await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
      await page.click('#send-btn');
      await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 15_000 });
      await page.click('#plan-card [data-action="add-node"]');
      await page.waitForSelector('#plan-card .plan-pop [data-action="add-trigger"]');
      await page.click('#plan-card .plan-pop [data-action="add-trigger"]');
      await page.waitForSelector('#plan-card [data-action="risk-ack"]', { timeout: 10_000 });
      await page.click('#plan-card [data-action="risk-ack"]');
      await page.waitForSelector('#plan-card .plan-node[data-kind="trigger"]', { timeout: 10_000 });
      await page.click('#plan-card .plan-node[data-kind="trigger"] .plan-node-title');
      if (width < 900) {
        await page.click('#wb-tab-graph');
        await page.waitForTimeout(200);
      }
      await page.waitForSelector('#draft-inspector[data-kind="trigger"]:not([hidden])', { timeout: 10_000 });
      await capture(page, scheme, width, 'trigger');
      if (width < 900) {
        await page.click('#wb-tab-chat');
        await page.waitForTimeout(120);
      }

      // 2) 审批卡内联
      await openHistoryRun(page, 'F3 视觉审批');
      await page.waitForSelector('#approval-cards .approval-card', { timeout: 10_000 });
      await ensureChatTab(page, width);
      await capture(page, scheme, width, 'approval');

      // 3) 收件箱抽屉（六类派生）
      await page.click('#rail-inbox');
      await page.waitForSelector('#inbox-panel:not([hidden])', { timeout: 5_000 });
      await page.waitForSelector('#inbox-body .inbox-item', { timeout: 5_000 });
      await capture(page, scheme, width, 'inbox');
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => document.getElementById('inbox-panel')?.hidden === true);

      // 4) 黑板 finding 摘要（折叠展开）+ 右栏黑板检查器
      await openHistoryRun(page, 'F3 视觉黑板');
      await ensureChatTab(page, width);
      await page.waitForSelector('#finding-summary:not([hidden])', { timeout: 10_000 });
      await page.waitForSelector('#finding-summary .finding-summary-line', { timeout: 10_000 });
      await ensureChatTab(page, width);
      await page.click('#finding-summary .finding-summary-line');
      await page.waitForFunction(
        () => document.querySelector('#finding-summary details.finding-box')?.open === true,
      );
      await capture(page, scheme, width, 'blackboard-summary');
      await page.click('#finding-summary .finding-open');
      await page.waitForSelector('#inspector-blackboard', { timeout: 10_000 });
      await capture(page, scheme, width, 'blackboard-inspector');

      // 5) 自动化总览抽屉
      await page.click('#nav-triggers');
      await page.waitForSelector('#automation-drawer:not([hidden])', { timeout: 5_000 });
      await page.waitForSelector('#trg-list .trg-item', { timeout: 8_000 });
      await capture(page, scheme, width, 'automations');
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => document.getElementById('automation-drawer')?.hidden === true);
      await context.close();
    }
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const { chromium } = await import('playwright-core');
  let browser = null;
  for (const channel of ['chrome', 'msedge']) {
    try {
      browser = await chromium.launch({ channel, headless: true });
      break;
    } catch {
      /* next */
    }
  }
  if (!browser) throw new Error('本机没有 Chrome / Edge，无法生成 F3 截图');
  try {
    for (const scheme of THEMES) await captureMatrix(browser, scheme);
  } finally {
    await browser.close();
  }
  console.log(`F3 visual shots: ${shots.length}`);
  if (problems.length) {
    console.error(`F3 visual problems (${problems.length}):`);
    for (const item of problems.slice(0, 60)) console.error(`  ! ${item}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
