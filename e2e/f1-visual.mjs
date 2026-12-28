/**
 * Phase F1 视觉截图矩阵（light/dark × 1440/1280/960/390）：
 * 空态、简单计划卡、多节点计划卡、编辑执行者 popover、风险内联确认、
 * 运行结果简洁视图、旧运行紧凑视图、右侧草稿图、窄屏。
 * 使用临时目录 + 假 Harness，不消耗真实额度，不读写 ~/.icolink。
 * 用法：node e2e/f1-visual.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'e2e', 'shots');
const HARNESSES = ['workbuddy', 'dsh'];
const WIDTHS = [1440, 1280, 960, 390];
const THEMES = ['light', 'dark'];

async function launchBrowser() {
  const { chromium } = await import('playwright-core');
  for (const channel of ['chrome', 'msedge']) {
    try {
      return await chromium.launch({ channel, headless: true });
    } catch {
      /* next */
    }
  }
  throw new Error('本机没有 Chrome / Edge，无法生成 F1 截图');
}

function nameOf(id) {
  return id === 'dsh' ? 'DeepSeek Harness' : 'WorkBuddy';
}

function buildCore(dir) {
  const store = new Store(path.join(dir, 'sessions.json'));
  const core = {
    store,
    workflows: { list: () => [] },
    config: {
      settings: {
        workspaceRoots: [dir],
        sandbox: { mode: 'off' },
        budget: {},
        historyRetentionRuns: 40,
        planner: { llm: { enabled: 'off' } },
      },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: nameOf(id), detected: true } })),
      capabilityProfiles: () => ({}),
      listHarnessesAsync: async () =>
        HARNESSES.map((id) => ({
          id,
          name: nameOf(id),
          detected: true,
          authStatus: 'ready',
          version: '1.0.0',
        })),
      findHarness: (id) => ({ id, name: nameOf(id), detected: true, authStatus: 'ready' }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
    },
    projects: { get: () => null, rootsFor: (_p, roots) => roots || [dir], list: () => [] },
    orchestrator: {
      start: async (input, options = {}) => {
        const sourceTasks =
          Array.isArray(input.graph?.tasks) && input.graph.tasks.length
            ? input.graph.tasks
            : [{ id: 't1', title: '任务', assignedHarness: (input.harnessIds || HARNESSES)[0] }];
        const tasks = sourceTasks.map((task, index) => ({
          ...task,
          id: task.id || `t${index + 1}`,
          title: task.title || `节点 ${index + 1}`,
          status: 'RUNNING',
          dependencies: task.dependencies || [],
        }));
        const run = store.createRun(
          {
            prompt: input.prompt,
            mode: input.mode || 'lead',
            cwd: input.cwd,
            workspace: input.workspace,
            projectId: input.projectId || '',
            harnessIds: input.harnessIds || HARNESSES,
            threadId: input.thread?.id,
            turn: input.thread?.turn,
            draftId: input.draftId,
            draftRevision: input.draftRevision,
            confirmedBy: input.confirmedBy,
            confirmedAt: input.confirmedAt,
            confirmedHash: input.confirmedHash,
            graphVersion: input.graphVersion,
            origin: input.origin,
            graph: { tasks, nodeMap: input.graph?.nodeMap || {}, ok: true },
            design: input.design,
          },
          { id: options.runId || options.id },
        );
        for (const task of tasks.slice(0, 6)) {
          const harnessId = task.assignedHarness || (input.harnessIds || HARNESSES)[0] || 'workbuddy';
          const step = store.addStep(run.id, {
            harnessId,
            name: nameOf(harnessId),
            label: task.title,
            taskId: task.id,
          });
          store.updateStep(run.id, step.id, { state: 'RUNNING' });
        }
        store.updateRun(run.id, { state: 'RUNNING' });
        setTimeout(() => {
          const live = store.get(run.id);
          if (!live || live.state !== 'RUNNING') return;
          for (const task of tasks.slice(0, 6)) {
            const step = (live.steps || []).find((item) => item.taskId === task.id);
            if (!step) continue;
            store.appendOutput(
              run.id,
              step.id,
              `## ${task.title}\n\n- 结论：方案可行\n- 风险：需要验证\n\n${'补充说明。'.repeat(30)}`,
            );
            store.updateStep(run.id, step.id, { state: 'COMPLETED', durationMs: 120 });
          }
          store.finishRun(run.id, 'COMPLETED', '', 'ok');
        }, 140);
        return store.get(run.id);
      },
      cancel: (id) => store.get(id),
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
      knowledgeOf: () => null,
    },
    audit: { status: () => ({ writable: true }), append: () => {}, prune: () => null, retentionDays: 30 },
  };
  return core;
}

function seedLegacy(core, dir) {
  const outputs = [
    `## 方案一\n\n事件驱动架构，吞吐更高。\n\n- 优点：解耦\n- 风险：复杂度上升\n\n${'论证说明。'.repeat(40)}`,
    '## 方案二\n\n批处理架构，运维简单。\n\n- 优点：稳定\n- 风险：延迟',
    '## 方案三\n\n混合架构，先批后流。',
    '## 方案四\n\n无服务器架构，按量计费。',
  ];
  const ids = HARNESSES.concat(['codex', 'gemini']);
  const run = core.store.createRun({
    prompt: '比较四个方案并给出建议',
    title: '比较四个方案',
    mode: 'broadcast',
    cwd: dir,
    harnessIds: ids,
    synthesize: true,
    synthesis: {
      id: 'syn_f1vis',
      harnessId: 'workbuddy',
      name: 'WorkBuddy',
      state: 'COMPLETED',
      durationMs: 400,
      output: '综合建议：先采用方案二，保留方案一作为优化方向。',
    },
  });
  ids.forEach((harnessId, index) => {
    const step = core.store.addStep(run.id, {
      harnessId,
      name:
        harnessId === 'dsh'
          ? 'DeepSeek Harness'
          : harnessId === 'codex'
            ? 'Codex'
            : harnessId === 'gemini'
              ? 'Gemini'
              : 'WorkBuddy',
      state: 'COMPLETED',
      label: '独立作答',
      round: 1,
      role: 'member',
      deliverable: true,
      attempt: 1,
      durationMs: 900,
      output: outputs[index],
    });
    core.store.updateStep(run.id, step.id, { state: 'COMPLETED', output: outputs[index], durationMs: 900 });
  });
  core.store.updateRun(run.id, {
    state: 'COMPLETED',
    outcome: 'ok',
    endedAt: new Date(Date.now() + 5000).toISOString(),
  });
  core.store.finishRun(run.id, 'COMPLETED', '', 'ok');
  return run.id;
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

async function newSession(page) {
  await page.click('#new-btn');
  await page.waitForSelector('#new-menu:not([hidden])');
  await page.click('#new-session-item');
  await page.waitForFunction(() => document.getElementById('plan-card')?.hidden === true);
  await page.waitForTimeout(80);
}

async function sendPrompt(page, text) {
  await page.fill('#prompt', text);
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
  await page.click('#send-btn');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 10_000 });
  await page.waitForTimeout(320);
}

async function setBudget(page, tokens) {
  await page.click('#plan-card [data-action="edit-budget"]');
  await page.waitForSelector('#plan-card .plan-pop [data-field="maxTokens"]');
  await page.fill('#plan-card .plan-pop [data-field="maxTokens"]', String(tokens));
  await page.click('#plan-card .plan-pop [data-action="apply-budget"]');
  await page.waitForFunction(
    () =>
      !document.querySelector('#plan-card .plan-pop') ||
      Boolean(document.querySelector('#plan-card .plan-risk')),
    null,
    { timeout: 10_000 },
  );
  if (await page.locator('#plan-card .plan-risk').isVisible()) {
    await page.click('#plan-card [data-action="risk-ack"]');
    await page.waitForFunction(() => !document.querySelector('#plan-card .plan-risk'), null, {
      timeout: 10_000,
    });
  }
  await page.waitForTimeout(120);
}

async function audit(page) {
  return page.evaluate(() => {
    const vw = window.innerWidth;
    const issues = [];
    const overflow = document.documentElement.scrollWidth - vw;
    if (overflow > 1) issues.push(`page horizontal overflow ${overflow}px`);
    const roots = ['#stage', '#composer', '#graph-pane .graph-pane-head', '.toolbar'];
    for (const sel of roots) {
      const root = document.querySelector(sel);
      if (!root || root.offsetParent === null) continue;
      for (const node of root.querySelectorAll('*')) {
        const style = getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden' || style.position === 'fixed') continue;
        if (node.closest('.graph-world') || node.closest('.graph-canvas')) continue;
        const rect = node.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) continue;
        if (rect.right > vw + 2 || rect.left < -2) {
          issues.push(
            `${sel} out of viewport: ${node.className || node.tagName} right=${Math.round(rect.right)} vw=${vw}`,
          );
          if (issues.length >= 12) break;
        }
        const hasText = [...node.childNodes].some(
          (child) => child.nodeType === 3 && child.textContent.trim(),
        );
        if (hasText && parseFloat(style.fontSize) < 11) {
          issues.push(`${sel} tiny text ${style.fontSize}: ${(node.textContent || '').trim().slice(0, 24)}`);
          if (issues.length >= 12) break;
        }
      }
    }
    return issues;
  });
}

const shots = [];
const problems = [];

async function capture(page, scheme, width, name) {
  await page.waitForTimeout(220);
  const issues = await audit(page);
  if (issues.length) problems.push(`${scheme} ${width} ${name}: ${issues.join('; ')}`);
  const file = path.join(OUT, `${scheme}-f1-${name}-${width}.png`);
  await page.screenshot({ path: file, fullPage: false });
  shots.push(path.basename(file));
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await launchBrowser();
  try {
    for (const scheme of THEMES) {
      const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-f1-visual-')));
      const core = buildCore(dir);
      const legacyRunId = seedLegacy(core, dir);
      const token = `f1-visual-${scheme}-0123456789abcd`;
      const server = await startServer({ core, token, port: 0 });
      try {
        for (const width of WIDTHS) {
          const context = await browser.newContext({
            viewport: { width, height: width === 390 ? 844 : 900 },
            colorScheme: scheme,
            deviceScaleFactor: 1,
          });
          const page = await context.newPage();
          await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, {
            waitUntil: 'domcontentloaded',
          });
          await page.waitForSelector('#window:not([hidden])', { timeout: 10_000 });
          await page.waitForSelector('#send-btn', { timeout: 10_000 });
          await capture(page, scheme, width, 'empty');

          // 简单任务：极简计划卡 + 右侧草稿图（单节点）。
          await pickHarnesses(page, ['workbuddy']);
          await sendPrompt(page, '帮我写一份简洁方案');
          await capture(page, scheme, width, 'plan-simple');

          // 多节点计划卡 + 右侧草稿图 + 编辑执行者 popover。
          await newSession(page);
          await pickHarnesses(page, ['workbuddy', 'dsh']);
          await sendPrompt(page, '先计划，WorkBuddy 和 DeepSeek Harness 并行实现，独立复核后汇总');
          await page.waitForFunction(
            () => document.querySelectorAll('#graph-canvas .graph-node').length >= 4,
            null,
            { timeout: 10_000 },
          );
          await capture(page, scheme, width, 'plan-multi');
          await capture(page, scheme, width, 'draft-graph');
          if (width === 390) await capture(page, scheme, width, 'narrow');
          await page.click('#plan-card .plan-node .plan-exec-btn');
          await page.waitForSelector('#plan-card .plan-pop[role="dialog"]');
          await capture(page, scheme, width, 'edit-model-popover');
          await page.locator('#plan-card .plan-pop [data-action="close-panel"]').click();
          await page.waitForFunction(() => !document.querySelector('#plan-card .plan-pop'));

          // 风险确认内联：先设 1000 tokens，再改到 5000 触发高风险。
          await setBudget(page, 1000);
          await page.click('#plan-card [data-action="edit-budget"]');
          await page.waitForSelector('#plan-card .plan-pop [data-field="maxTokens"]');
          await page.fill('#plan-card .plan-pop [data-field="maxTokens"]', '5000');
          await page.click('#plan-card .plan-pop [data-action="apply-budget"]');
          await page.waitForSelector('#plan-card .plan-risk', { timeout: 10_000 });
          await capture(page, scheme, width, 'risk-confirm');
          await page.locator('#plan-card .plan-risk [data-action="risk-cancel"]').click();
          await page.waitForFunction(() => !document.querySelector('#plan-card .plan-risk'));

          // 运行结果简洁视图：两参与者运行 → 紧凑可折叠摘要行。
          await newSession(page);
          await pickHarnesses(page, ['workbuddy', 'dsh']);
          await sendPrompt(page, '帮我写一份简短说明');
          await page.click('#plan-card [data-action="confirm-run"]');
          await page.waitForFunction(
            () => document.getElementById('graph-pane')?.dataset.mode === 'run',
            null,
            {
              timeout: 10_000,
            },
          );
          await page.waitForFunction(() => document.getElementById('stop-btn')?.hidden === true, null, {
            timeout: 10_000,
          });
          await page.waitForTimeout(260);
          await capture(page, scheme, width, 'run-result');

          // 旧运行紧凑视图：4 参与者旧广播只读投影。
          await page.evaluate((id) => {
            document.querySelector(`#history-list .history[data-run-id="${id}"]`)?.click();
          }, legacyRunId);
          await page.waitForSelector('#channels .channel .ch-summary', { timeout: 10_000 });
          await page.waitForTimeout(260);
          await capture(page, scheme, width, 'legacy-run');
          await context.close();
        }
      } finally {
        await server.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`F1 截图 ${shots.length} 张已写入 e2e/shots`);
  if (problems.length) {
    console.error('F1 视觉审计问题：');
    for (const item of problems) console.error('  ! ' + item);
    process.exitCode = 1;
  } else {
    console.log('F1 视觉审计通过：无横向溢出/越界/小于 11px 文本');
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
