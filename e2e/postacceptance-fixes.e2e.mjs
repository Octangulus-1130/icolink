/**
 * 真机验收后修复 E2E：
 * 1) 勾选子集自动规划不越界 + 计划卡内联警告可见（中英文映射由单测覆盖）+ 手动改派集合外仍可用；
 * 2) 计划-执行-复核子集只有 1 个时省略独立复核并给出警告，不自审；
 * 3) 改图负例 422 不产生 JS pageerror / unhandledrejection / 重复 toast；
 * 4) 审批卡/决定/预算/人工复核出现时收件箱徽标及时刷新且不产生请求风暴。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { boot as bootF1, openPage as openF1, pickHarnesses, sendPrompt } from './f1-helpers.mjs';
import { boot as bootF3, launchBrowser, nowPlus, seedRun, skipWithoutBrowser } from './f3-helpers.mjs';

const SHOTS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'shots');

async function saveShot(page, name) {
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, name), fullPage: false });
}

async function sendEdit(page, text) {
  await page.fill('#prompt', text);
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
  await page.click('#send-btn');
}

function pendingApproval(nodeId, overrides = {}) {
  return {
    nodeId,
    when: 'before',
    prompt: overrides.prompt || '确认发布到生产？',
    status: 'pending',
    requestedAt: new Date().toISOString(),
    expiresAt: nowPlus(10 * 60_000),
    timeoutMs: 600000,
    timeoutAction: 'cancel',
    decision: '',
    note: '',
    decidedAt: '',
    decidedBy: '',
  };
}

test('计划卡：勾选子集自动规划不越界、内联警告可见、手动改派集合外仍可用', async (t) => {
  const ready = await bootF1(t);
  const opened = await openF1(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await pickHarnesses(page, ['workbuddy']);
  await sendPrompt(page, '并行对比两版实现方案');
  await page.waitForSelector('#plan-card .plan-warnings-inline .plan-warning-inline', { timeout: 10_000 });
  const initial = await page.evaluate(() => {
    const warning = document.querySelector('#plan-card .plan-warnings-inline .plan-warning-inline');
    const plan = document.getElementById('plan-card');
    return {
      nodes: plan.querySelectorAll('.plan-node').length,
      exec: plan.querySelector('.plan-node .plan-exec-btn')?.textContent?.trim() || '',
      graphMeta: document.querySelector('#graph-canvas .graph-node .gn-meta')?.textContent || '',
      warningText: warning?.textContent || '',
      warningVisible: warning ? warning.offsetParent !== null : false,
      warningInDetails: Boolean(warning?.closest('details')),
      detailsOpen: Boolean(plan.querySelector('details.plan-rationale')?.open),
      modal: Boolean(document.querySelector('dialog[open]')),
    };
  });
  assert.equal(initial.nodes, 1, '子集只有 1 个时并行对比降级为单任务');
  assert.equal(initial.exec, 'WorkBuddy');
  assert.ok(initial.graphMeta.includes('workbuddy'));
  assert.match(initial.warningText, /已选模型集合不足以组成并行\/讨论/);
  assert.equal(initial.warningVisible, true, '警告内联可见，不藏在折叠详情里');
  assert.equal(initial.warningInDetails, false);
  assert.equal(initial.detailsOpen, false, '理由详情仍默认折叠');
  assert.equal(initial.modal, false, '不新增模态');
  await saveShot(page, 'plan-card-inline-warning-fix-01.png');

  // 手动改派到未勾选但已安装的 dsh：允许并可见，不改变自动规划约束。
  await page.click('#plan-card .plan-node .plan-exec-btn');
  await page.waitForSelector('#plan-card .plan-pop [data-action="choose-executor"]');
  assert.equal(
    await page.locator('#plan-card .plan-pop [data-action="choose-executor"][data-harness-id="dsh"]').count(),
    1,
  );
  await page.click('#plan-card .plan-pop [data-action="choose-executor"][data-harness-id="dsh"]');
  await page.waitForFunction(() => document.getElementById('plan-card')?.dataset.revision === '2', null, {
    timeout: 10_000,
  });
  await page.waitForFunction(
    () => (document.querySelector('#graph-canvas .graph-node .gn-meta')?.textContent || '').includes('dsh'),
    null,
    { timeout: 5000 },
  );
  const after = await page.evaluate(() => ({
    exec: document.querySelector('#plan-card .plan-node .plan-exec-btn')?.textContent?.trim() || '',
    warningText: document.querySelector('#plan-card .plan-warning-inline')?.textContent || '',
  }));
  assert.equal(after.exec, 'DeepSeek Harness', '手动改派到集合外成功并可见');
  assert.match(after.warningText, /已选模型集合不足以组成并行\/讨论/);
  await page.setViewportSize({ width: 430, height: 900 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => document.querySelector('#plan-card')?.offsetWidth > 0);
  await saveShot(page, 'plan-card-inline-warning-narrow-dark-fix-03.png');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 1360, height: 900 });
  assert.deepEqual(errors, [], '页面无未捕获异常');
});

test('计划卡：勾选子集只有 1 个时省略独立复核并内联警告，不自审', async (t) => {
  const ready = await bootF1(t);
  const opened = await openF1(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await pickHarnesses(page, ['workbuddy']);
  await sendPrompt(page, '先计划，然后并行实现，独立复核后总结');
  await page.waitForSelector('#plan-card .plan-warnings-inline .plan-warning-inline', { timeout: 10_000 });
  const info = await page.evaluate(() => ({
    kinds: [...document.querySelectorAll('#plan-card .plan-node')].map((n) => n.dataset.kind),
    execs: [...document.querySelectorAll('#plan-card .plan-node .plan-exec-btn')].map((b) =>
      b.textContent.trim(),
    ),
    warnings: [...document.querySelectorAll('#plan-card .plan-warnings-inline .plan-warning-inline')].map(
      (n) => ({
        text: n.textContent || '',
        visible: n.offsetParent !== null,
      }),
    ),
    graphNodes: document.querySelectorAll('#graph-canvas .graph-node').length,
    modal: Boolean(document.querySelector('dialog[open]')),
  }));
  assert.equal(info.kinds.includes('review'), false, '不会生成同 Harness 自审的复核节点');
  assert.ok(info.kinds.includes('agent'));
  assert.ok(info.kinds.every((kind) => kind === 'agent' || kind === 'aggregate'));
  assert.ok(info.execs.length >= 1);
  assert.ok(
    info.execs.every((label) => label === 'WorkBuddy'),
    `执行者越界：${info.execs.join(',')}`,
  );
  assert.ok(
    info.warnings.some((w) => w.visible && /缺少独立复核所需的其他 Harness/.test(w.text)),
    JSON.stringify(info.warnings),
  );
  assert.equal(info.graphNodes, info.kinds.length);
  assert.equal(info.modal, false);
  await saveShot(page, 'plan-card-missing-reviewer-fix-02.png');
  assert.deepEqual(errors, []);
});

test('改图负例 422：无 JS pageerror / unhandledrejection / 重复 toast（仅浏览器原生资源日志）', async (t) => {
  const ready = await bootF1(t);
  const opened = await openF1(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await page.evaluate(() => {
    window.__unhandled = 0;
    window.addEventListener('unhandledrejection', () => {
      window.__unhandled += 1;
    });
  });
  await pickHarnesses(page, ['workbuddy']);
  await sendPrompt(page, '执行 1：只回复甲');
  const responses = [];
  page.on('response', (res) => {
    if (res.url().includes('/apply-patch')) responses.push(res.status());
  });
  await sendEdit(page, '把这条改得更好看一点');
  await page.waitForSelector('#patch-cards .patch-card[data-status="unsupported"]', { timeout: 10_000 });
  await page.waitForTimeout(250);
  const info = await page.evaluate(() => ({
    toasts: document.querySelectorAll('.toasts .toast').length,
    unhandled: window.__unhandled,
    cardText: document.querySelector('#patch-cards .patch-card[data-status="unsupported"]')?.innerText || '',
    applyBtn: Boolean(document.querySelector('#patch-cards [data-action="patch-apply"]')),
  }));
  assert.deepEqual(responses, [422], '后端契约保持：不支持指令仍返回 422');
  assert.equal(info.toasts, 0, '负例由内联差异卡呈现，不额外弹 toast');
  assert.equal(info.unhandled, 0, '不产生未处理 rejection');
  assert.ok(info.cardText.includes('暂不支持'));
  assert.equal(info.applyBtn, false);
  assert.deepEqual(errors, [], '无 JS pageerror');
});

async function openWithDelayedCount(t, ready, seed) {
  const run = seed(ready);
  const dummy = seedRun(ready.store, ready.dir, {
    title: 'dummy-completed',
    prompt: 'dummy-completed',
  });
  ready.store.updateRun(dummy.id, { state: 'COMPLETED' });
  const launched = await launchBrowser();
  if (!launched.browser) {
    skipWithoutBrowser(t, launched.reason);
    return null;
  }
  const browser = launched.browser;
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  let allowCount = false;
  let countRequests = 0;
  await page.route('**/api/inbox/count', async (route) => {
    countRequests += 1;
    if (!allowCount) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ pending: 0 }),
      });
      return;
    }
    await route.continue();
  });
  await page.goto(`${ready.base}/#t=${ready.token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#window:not([hidden])', { timeout: 10_000 });
  await page.waitForSelector('#history-list', { state: 'attached', timeout: 10_000 });
  await page.waitForFunction(() => {
    const badge = document.getElementById('inbox-badge');
    return badge && badge.hidden === true;
  });
  return {
    run,
    page,
    errors,
    countStats: () => countRequests,
    allowCount: () => {
      allowCount = true;
    },
  };
}

test('收件箱徽标：审批卡首次出现、决定/预算/人工复核运行打开时及时刷新且无请求风暴', async (t) => {
  const scenarios = [
    {
      title: 'badge-approval',
      seed: (ready) => {
        const run = seedRun(ready.store, ready.dir, {
          title: 'badge-approval',
          prompt: 'badge-approval',
          approvals: [pendingApproval('ap1', { prompt: '确认发布？' })],
          graph: {
            tasks: [{ id: 'ap1', kind: 'approval', title: '发布审批', status: 'RUNNING' }],
            ok: true,
          },
        });
        ready.store.updateRun(run.id, { state: 'RUNNING' });
        return run;
      },
      waitCard: '#approval-cards .approval-card[data-node-id="ap1"]',
      expected: 1,
    },
    {
      title: 'badge-decision',
      seed: (ready) => {
        const run = seedRun(ready.store, ready.dir, {
          title: 'badge-decision',
          prompt: 'badge-decision',
          decisionGate: {
            pending: true,
            requestedAt: new Date().toISOString(),
            expiresAt: nowPlus(30 * 60_000),
            decision: null,
            cancelled: false,
          },
        });
        ready.store.updateRun(run.id, { state: 'RUNNING' });
        return run;
      },
      waitCard: null,
      expected: 1,
    },
    {
      title: 'badge-budget',
      seed: (ready) => {
        const run = seedRun(ready.store, ready.dir, { title: 'badge-budget', prompt: 'badge-budget' });
        ready.store.updateRun(run.id, {
          state: 'RUNNING',
          budget: { paused: true, policy: 'ask', limits: { maxTokens: 1000 }, usage: { tokens: 1000 } },
        });
        return run;
      },
      waitCard: null,
      expected: 1,
    },
    {
      title: 'badge-review',
      seed: (ready) =>
        seedRun(ready.store, ready.dir, {
          title: 'badge-review',
          prompt: 'badge-review',
          graph: {
            tasks: [{ id: 't1', title: '需要复核', status: 'COMPLETED', needsHuman: true }],
            ok: true,
          },
        }),
      waitCard: null,
      expected: 1,
    },
  ];
  for (const scenario of scenarios) {
    const ready = await bootF3(t);
    const opened = await openWithDelayedCount(t, ready, scenario.seed);
    if (!opened) return;
    const { page, errors } = opened;
    const beforeClick = opened.countStats();
    opened.allowCount();
    // 先切到无待办的已完成运行，保证页面启动恢复活跃运行后仍会触发一次新的运行变更事件。
    await page.locator('#history-list .history', { hasText: 'dummy-completed' }).first().click();
    await page.waitForFunction(
      () => (document.getElementById('run-title')?.textContent || '').includes('dummy-completed'),
      null,
      { timeout: 10_000 },
    );
    await page.locator('#history-list .history', { hasText: scenario.title }).first().click();
    if (scenario.waitCard) {
      await page.waitForSelector(scenario.waitCard, { timeout: 10_000 });
    }
    await page.waitForFunction(
      (title) => (document.getElementById('run-title')?.textContent || '').includes(title),
      scenario.title,
      { timeout: 10_000 },
    );
    try {
      await page.waitForFunction(
        (wanted) => {
          const badge = document.getElementById('inbox-badge');
          return badge && badge.hidden === false && Number(badge.textContent) === wanted;
        },
        scenario.expected,
        { timeout: 5000 },
      );
    } catch (error) {
      const state = await page.evaluate(() => ({
        badge: document.getElementById('inbox-badge')?.textContent || '',
        hidden: document.getElementById('inbox-badge')?.hidden,
        title: document.getElementById('run-title')?.textContent || '',
      }));
      throw new Error(
        `${scenario.title} 徽标未刷新：${JSON.stringify(state)} counts=${opened.countStats()} errors=${JSON.stringify(errors)}`,
      );
    }
    await page.waitForTimeout(300);
    const atBadge = opened.countStats();
    // 审批卡每秒倒计时重绘与运行轮询不应重复触发计数请求。
    await page.waitForTimeout(1300);
    const later = opened.countStats();
    assert.ok(
      atBadge - beforeClick <= 2,
      `${scenario.title}: 徽标刷新请求应合并（${atBadge - beforeClick} 次）`,
    );
    assert.equal(later - atBadge, 0, `${scenario.title}: 后续倒计时/重绘不产生请求风暴`);
    assert.deepEqual(errors, [], `${scenario.title}: 无 pageerror`);
  }
});
