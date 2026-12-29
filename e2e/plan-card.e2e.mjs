/**
 * Phase 1 最小纵向旅程（E2E）：
 * 发送需求 → 极简计划卡（绝不自动运行）→ 确认并运行 → 右栏实时运行图；
 * 单节点任务同样需要确认；旧 API 无 confirm 返回 202 草稿不启动；错误 revision 内联提示。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { publicRun } from '../src/store/public-shape.js';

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
  return {
    store,
    workflows: { list: () => [] },
    config: {
      settings: { workspaceRoots: [dir], sandbox: { mode: 'off' }, budget: {}, historyRetentionRuns: 40 },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      capabilityProfiles: () => ({}),
      listHarnessesAsync: async () =>
        HARNESSES.map((id) => ({ id, name: id, detected: true, authStatus: 'ready', version: '1.0.0' })),
      findHarness: (id) => ({ id, name: id, detected: true, authStatus: 'ready' }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
    },
    projects: { get: () => null, rootsFor: (_p, roots) => roots || [dir], list: () => [] },
    orchestrator: {
      start: async (input, options = {}) => {
        started.push({ input, options });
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
            graph: {
              tasks: (input.graph?.tasks || []).map((t, i) => ({
                ...t,
                id: t.id || `t${i + 1}`,
                title: t.title || `节点 ${i + 1}`,
                status: 'RUNNING',
                dependencies: t.dependencies || [],
              })),
              nodeMap: input.graph?.nodeMap || {},
              ok: true,
            },
            design: input.design,
          },
          { id: options.runId || options.id },
        );
        store.updateRun(run.id, { state: 'RUNNING' });
        const step = store.addStep(run.id, {
          harnessId: (input.harnessIds || HARNESSES)[0],
          name: 'WorkBuddy',
          label: '执行',
          taskId: input.graph?.tasks?.[0]?.id || 't1',
        });
        store.updateStep(run.id, step.id, { state: 'RUNNING' });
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

async function boot(t, { onStart } = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-pc-e2e-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const started = [];
  const core = makeCore(dir, started);
  if (onStart) core.orchestrator.start = async (input, options = {}) => onStart(input, options, started);
  const token = 'e2e-plancard-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.port}`, token, dir, core, started };
}

test('E2E 纵向旅程：新需求→极简计划卡（无自动运行）→确认并运行→右栏实时运行图', async (t) => {
  const ready = await boot(t);
  const { base, token, started } = ready;
  const { browser, reason } = await launchBrowser();
  if (!browser) return skipWithoutBrowser(t, reason);
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`${base}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });
  await page.click('#harness-picker-btn');
  await page.waitForSelector('#harness-popover:not([hidden])');
  await page.waitForSelector('#harness-list .harness input[type="checkbox"]', { timeout: 10_000 });
  const checks = page.locator('#harness-list .harness input[type="checkbox"]');
  if ((await checks.count()) > 1) {
    await checks.nth(0).check();
    await checks.nth(1).uncheck();
  }
  await page.keyboard.press('Escape');
  await page.waitForSelector('#harness-popover', { state: 'hidden' });

  // 简单单节点任务也必须先出计划卡，绝不自动运行。
  await page.fill('#prompt', '帮我写一份简短说明');
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
  await page.click('#send-btn');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 10_000 });
  const card = await page.evaluate(() => {
    const box = document.getElementById('plan-card');
    return {
      text: box?.innerText || '',
      hidden: box?.hidden === true,
      draftId: box?.dataset.draftId || '',
      revision: box?.dataset.revision || '',
      confirmLabel: box?.querySelector('[data-action="confirm-run"]')?.textContent?.trim() || '',
      primaryCount: box?.querySelectorAll('.btn-primary').length || 0,
      nodeCount: box?.querySelectorAll('.plan-node').length || 0,
    };
  });
  assert.equal(card.hidden, false);
  assert.match(card.draftId, /^drf_[a-z0-9]{12}$/);
  assert.equal(card.revision, '1');
  assert.ok(card.text.includes('待确认'), '只保留柔和状态「待确认」');
  assert.equal(/v\d+/.test(card.text), false, '计划卡不再显示版本号 vN');
  assert.equal(card.text.includes('预计调用'), false, '单节点极简卡片不显示预计调用');
  assert.equal(card.text.includes('确认之前不会运行'), false, '去掉多余小字');
  assert.equal(card.text.includes('触发器'), false, '可见文案不叫触发器');
  assert.equal(card.nodeCount, 1, '单节点简单任务同样出现在计划卡中');
  assert.equal(card.confirmLabel, '确认并运行');
  assert.equal(card.primaryCount, 1, '计划卡只有一个视觉主按钮');
  assert.equal(await page.locator('#plan-card .plan-node-menu').count(), 0, '不再有节点操作浮层按钮');
  assert.equal(await page.locator('#plan-card [data-action="toggle-add"]').count(), 1, '只有添加步骤入口');
  assert.equal(await page.locator('#plan-card [data-action="toggle-more"]').count(), 1, '次操作收进更多');
  // 等待 1.2s：未点击确认前没有任何运行启动。
  await page.waitForTimeout(1200);
  assert.equal(started.length, 0, '未确认前绝不启动运行');
  assert.equal(await page.locator('#stop-btn').isHidden(), true);

  // 点击唯一主按钮：确认并运行，右栏切到运行图。
  await page.click('#plan-card [data-action="confirm-run"]');
  await page.waitForFunction(() => document.getElementById('graph-pane')?.dataset.mode === 'run', null, {
    timeout: 10_000,
  });
  await page.waitForSelector('.graph-node[data-node-id]', { timeout: 10_000 });
  assert.equal(started.length, 1, '确认后只启动一次运行');
  const input = started[0].input;
  assert.equal(input.draftId, card.draftId);
  assert.equal(input.draftRevision, 1);
  assert.equal(input.confirmedBy, 'local-user');
  assert.match(input.confirmedHash, /^[a-f0-9]{64}$/);
  assert.equal(input.origin.kind, 'user');
  assert.equal(started[0].options.runId.startsWith('run_'), true);
  const runNode = await page.locator('.graph-node').count();
  assert.ok(runNode >= 1, '运行图显示节点');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('E2E：错误 revision 时计划卡内联提示，不启动运行', async (t) => {
  const ready = await boot(t);
  const { base, token, started } = ready;
  const { browser, reason } = await launchBrowser();
  if (!browser) return skipWithoutBrowser(t, reason);
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  await page.goto(`${base}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });
  await page.fill('#prompt', '写一个简单任务');
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
  await page.click('#send-btn');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 10_000 });
  const draftId = await page.evaluate(() => document.getElementById('plan-card')?.dataset.draftId || '');
  // 模拟另一窗口修改草稿：revision 1 → 2，旧确认失效。
  const patchRes = await fetch(`${base}/api/drafts/${draftId}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ baseRevision: 1, title: '写一个简单任务（已更新）' }),
  });
  assert.equal(patchRes.status, 200);
  await page.click('#plan-card [data-action="confirm-run"]');
  await page.waitForFunction(
    () => (document.querySelector('#plan-card .plan-error')?.textContent || '').includes('计划已有更新'),
    null,
    { timeout: 10_000 },
  );
  const state = await page.evaluate(() => ({
    error: document.querySelector('#plan-card .plan-error')?.textContent || '',
    revision: document.getElementById('plan-card')?.dataset.revision || '',
    mode: document.getElementById('graph-pane')?.dataset.mode || '',
    text: document.getElementById('plan-card')?.innerText || '',
  }));
  assert.match(state.error, /计划已有更新/);
  assert.equal(/v2/.test(state.text), false, '失效提示不暴露版本号');
  assert.equal(state.revision, '2');
  assert.equal(started.length, 0, '错误 revision 不启动运行');
});

test('E2E API 兼容：旧 /api/run 无 confirm 返回 202 草稿，不启动运行', async (t) => {
  const ready = await boot(t);
  const { base, token, dir, started } = ready;
  const res = await fetch(`${base}/api/run`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: '旧脚本任务', harnessIds: ['workbuddy'], mode: 'broadcast', cwd: dir }),
  });
  assert.equal(res.status, 202);
  assert.equal(res.headers.get('x-icolink-deprecated'), 'legacy-run-api');
  const body = await res.json();
  assert.equal(body.planned, true);
  assert.equal(body.confirmRequired, true);
  assert.equal(body.run, null);
  assert.match(body.draft.id, /^drf_/);
  assert.equal(started.length, 0, '旧 API 未确认不启动运行');
  // 草稿可确认后通过新唯一入口运行
  const runRes = await fetch(`${base}/api/drafts/${body.draft.id}/run`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirmedRevision: body.draft.revision, confirm: true }),
  });
  assert.equal(runRes.status, 201, await runRes.clone().text());
  const ran = await runRes.json();
  assert.equal(started.length, 1);
  assert.equal(ran.run.draftId, body.draft.id);
  assert.equal(publicRun(ready.core.store.get(ran.run.id)).draftId, body.draft.id);
});
