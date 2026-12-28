/**
 * Phase F1 E2E 共用夹具：临时目录 + 假 Harness + 真本地服务；不消耗真实额度，不读写真 ~/.icolink。
 */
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

function makeCore(dir, started) {
  const store = new Store(path.join(dir, 'sessions.json'));
  const nameOf = (id) => (id === 'dsh' ? 'DeepSeek Harness' : 'WorkBuddy');
  return {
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
        started.push({ input, options });
        const sourceTasks =
          Array.isArray(input.graph?.tasks) && input.graph.tasks.length
            ? input.graph.tasks
            : [{ id: 't1', title: '任务', assignedHarness: (input.harnessIds || HARNESSES)[0] }];
        const tasks = sourceTasks.map((task, index) => ({
          ...task,
          id: task.id || `t${index + 1}`,
          title: task.title || `节点 ${index + 1}`,
          status: 'COMPLETED',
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
            continuedFrom: input.thread?.previousRunId,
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
        // 模拟真实流式运行：先返回 RUNNING 快照，随后推增量并收尾。
        setTimeout(() => {
          const live = store.get(run.id);
          if (!live || live.state !== 'RUNNING') return;
          for (const task of tasks.slice(0, 6)) {
            const step = (live.steps || []).find((item) => item.taskId === task.id);
            if (!step) continue;
            store.appendOutput(
              run.id,
              step.id,
              `## ${task.title}\n\n- 结论一：方案可行\n- 结论二：风险可控\n\n${'补充说明。'.repeat(70)}`,
            );
            store.updateStep(run.id, step.id, { state: 'COMPLETED', durationMs: 120 });
          }
          store.finishRun(run.id, 'COMPLETED', '', 'ok');
        }, 180);
        return store.get(run.id);
      },
      cancel: (id) => {
        const run = store.get(id);
        if (!run) return null;
        store.finishRun(id, 'CANCELLED', '取消', null);
        return store.get(id);
      },
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
      knowledgeOf: () => null,
    },
    audit: { status: () => ({ writable: true }), append: () => {}, prune: () => null, retentionDays: 30 },
  };
}

async function boot(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-f1-e2e-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const started = [];
  const core = makeCore(dir, started);
  const token = 'e2e-f1-plancard-0123456789ab';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.port}`, token, dir, core, started };
}

async function openPage(t, ready, viewport = { width: 1360, height: 900 }) {
  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return null;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`${ready.base}/#t=${ready.token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });
  return { page, errors };
}
async function pickHarnesses(page, wanted) {
  await page.click('#harness-picker-btn');
  await page.waitForSelector('#harness-popover:not([hidden])');
  await page.waitForSelector('#harness-list .harness input[type="checkbox"]', { timeout: 10_000 });
  const boxes = page.locator('#harness-list .harness input[type="checkbox"]');
  const count = await boxes.count();
  for (let index = 0; index < count; index += 1) {
    const id = await boxes.nth(index).getAttribute('value');
    const shouldCheck = wanted.includes(id);
    const checked = await boxes.nth(index).isChecked();
    if (shouldCheck && !checked) await boxes.nth(index).check();
    if (!shouldCheck && checked) await boxes.nth(index).uncheck();
  }
  await page.keyboard.press('Escape');
  await page.waitForSelector('#harness-popover', { state: 'hidden' });
}

async function sendPrompt(page, text) {
  await page.fill('#prompt', text);
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
  await page.click('#send-btn');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 10_000 });
}

async function chooseExecutor(page, nodeId, harnessId) {
  await page.click(`#plan-card .plan-node[data-node-id="${nodeId}"] .plan-exec-btn`);
  await page.waitForSelector('#plan-card .plan-pop [data-action="choose-executor"]');
  await page.click(`#plan-card .plan-pop [data-action="choose-executor"][data-harness-id="${harnessId}"]`);
  await page.waitForFunction(() => !document.querySelector('#plan-card .plan-pop'));
}

export { HARNESSES, makeCore, boot, openPage, pickHarnesses, sendPrompt, chooseExecutor };
