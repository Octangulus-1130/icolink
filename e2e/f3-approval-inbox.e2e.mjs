/* eslint-disable max-lines-per-function -- F3 审批卡与收件箱端到端验收按旅程顺序断言。 */
/**
 * Phase F3 E2E：审批卡（内联/批准/拒绝二次确认/过期/刷新恢复/幂等）与
 * 收件箱抽屉（六类、过滤、内联处置、已读/忽略、409/过期、分页、跳转）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { apiJson, boot, createTrigger, nowPlus, openPage, seedRun } from './f3-helpers.mjs';

function pendingApproval(nodeId, overrides = {}) {
  return {
    nodeId,
    when: 'before',
    prompt: overrides.prompt || '确认发布到生产？',
    status: 'pending',
    requestedAt: new Date().toISOString(),
    expiresAt: overrides.expiresAt || nowPlus(10 * 60_000),
    timeoutMs: 600000,
    timeoutAction: overrides.timeoutAction || 'cancel',
    decision: '',
    note: '',
    decidedAt: '',
    decidedBy: '',
  };
}

test('F3 审批卡：内联批准/拒绝二次确认/过期禁用/刷新恢复/共享请求不重复', async (t) => {
  const ready = await boot(t);
  const run = seedRun(ready.store, ready.dir, {
    title: '审批卡测试运行',
    prompt: '审批卡测试运行',
    approvals: [
      pendingApproval('ap1', { prompt: '确认发布到生产？' }),
      pendingApproval('ap2', { prompt: '确认清理旧备份？' }),
      pendingApproval('ap3', {
        prompt: '这个确认已过期',
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    ],
    graph: {
      tasks: [
        { id: 'ap1', kind: 'approval', title: '发布审批', status: 'RUNNING', assignedHarness: 'workbuddy' },
        { id: 'ap2', kind: 'approval', title: '清理审批', status: 'RUNNING' },
      ],
      ok: true,
    },
  });
  ready.store.updateRun(run.id, { state: 'RUNNING' });
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;

  await page.locator('#history-list .history', { hasText: '审批卡测试运行' }).first().click();
  await page.waitForSelector('#approval-cards .approval-card', { timeout: 10_000 });
  const cards = page.locator('#approval-cards .approval-card');
  assert.equal(await cards.count(), 3, '三个审批记录都显示');
  const first = await page.evaluate(() => {
    const card = document.querySelector('#approval-cards .approval-card');
    return {
      text: card.innerText,
      phase: card.dataset.phase,
      modal: document.querySelectorAll('dialog[open]').length,
      role: card.getAttribute('role'),
      buttons: [...card.querySelectorAll('button')].map((b) => b.dataset.action),
    };
  });
  assert.equal(first.phase, 'pending');
  assert.equal(first.modal, 0, '内联审批卡不是模态');
  assert.equal(first.role, 'group');
  assert.match(first.text, /确认发布到生产？/);
  assert.match(first.text, /执行前确认/);
  assert.match(first.text, /剩余/);
  assert.match(first.text, /超时后取消/);
  assert.match(first.text, /批准后该节点会继续执行/);
  assert.ok(first.buttons.includes('approval-approve') && first.buttons.includes('approval-reject'));

  // 过期记录：本地到点禁用按钮，不伪造批准
  const expired = await page.evaluate(() => {
    const card = [...document.querySelectorAll('#approval-cards .approval-card')].find(
      (el) => el.dataset.nodeId === 'ap3',
    );
    return {
      phase: card?.dataset.phase,
      text: card?.innerText || '',
      buttons: [...(card?.querySelectorAll('button') || [])].map((b) => b.dataset.action),
    };
  });
  assert.equal(expired.phase, 'expired-clock');
  assert.match(expired.text, /等待服务端收尾/);
  assert.equal(expired.buttons.includes('approval-approve'), false, '过期不显示批准按钮');

  // 批准 ap1：拦截并延迟请求，验证在途期间按钮禁用且只发一次
  let approveCalls = 0;
  await page.route(`**/api/runs/${run.id}/nodes/ap1/approve`, async (route) => {
    approveCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 160));
    await route.continue();
  });
  const card1 = page.locator('#approval-cards .approval-card[data-node-id="ap1"]');
  await card1.locator('[data-action="approval-approve"]').click();
  await page.waitForFunction(
    () =>
      document.querySelector('#approval-cards .approval-card[data-node-id="ap1"] .approval-approve')
        ?.disabled === true,
  );
  await card1.locator('[data-action="approval-approve"]').evaluate((el) => el.click());
  await page.waitForFunction(
    () =>
      document.querySelector('#approval-cards .approval-card[data-node-id="ap1"]')?.dataset.phase ===
      'approved',
    null,
    { timeout: 5_000 },
  );
  assert.equal(approveCalls, 1, '共享审批服务只发一次请求');
  assert.equal(ready.calls.approve.length, 1);
  const approvedText = await card1.innerText();
  assert.match(approvedText, /已批准/);
  assert.equal(await card1.locator('[data-action="approval-approve"]').count(), 0, '已决定不再显示批准按钮');
  await page.unroute(`**/api/runs/${run.id}/nodes/ap1/approve`);

  // 拒绝二次确认（内联，无模态）：先取消，再确认拒绝
  const card2 = page.locator('#approval-cards .approval-card[data-node-id="ap2"]');
  await card2.locator('[data-action="approval-reject"]').click();
  await page.waitForSelector('#approval-cards .approval-card[data-node-id="ap2"] .approval-confirm-reject');
  assert.equal(await page.locator('dialog[open]').count(), 0, '拒绝确认也内联');
  assert.match(await card2.innerText(), /确认拒绝？/);
  await card2.locator('[data-action="approval-reject-cancel"]').click();
  await page.waitForFunction(
    () =>
      !document.querySelector('#approval-cards .approval-card[data-node-id="ap2"] .approval-confirm-reject'),
  );
  await card2.locator('[data-action="approval-reject"]').click();
  await card2.locator('[data-action="approval-reject-confirm"]').click();
  await page.waitForFunction(
    () =>
      document.querySelector('#approval-cards .approval-card[data-node-id="ap2"]')?.dataset.phase ===
      'rejected',
    null,
    { timeout: 5_000 },
  );
  assert.equal(ready.calls.reject.length, 1);
  assert.match(await card2.innerText(), /已拒绝/);

  // 直接 API 幂等/冲突：同动作重复 reused，不同动作 409；不写 userDecision
  const again = await apiJson(ready, 'POST', `/api/runs/${run.id}/nodes/ap1/approve`, {});
  assert.equal(again.status, 200);
  assert.equal(again.body.reused, true);
  const conflict = await apiJson(ready, 'POST', `/api/runs/${run.id}/nodes/ap1/reject`, {});
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error?.code || conflict.body.code, 'approval_already_decided');
  const expiredPost = await apiJson(ready, 'POST', `/api/runs/${run.id}/nodes/ap3/approve`, {});
  assert.equal(expiredPost.status, 409);
  assert.equal(expiredPost.body.error?.code || expiredPost.body.code, 'approval_expired');
  assert.equal(ready.store.get(run.id).userDecision ?? null, null, '审批绝不写 userDecision');

  // 刷新恢复：结果与等待状态从服务端快照恢复
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#window:not([hidden])', { timeout: 10_000 });
  await page.locator('#history-list .history', { hasText: '审批卡测试运行' }).first().click();
  await page.waitForSelector('#approval-cards .approval-card', { timeout: 10_000 });
  const restored = await page.evaluate(() => ({
    ap1: document.querySelector('#approval-cards .approval-card[data-node-id="ap1"]')?.dataset.phase,
    ap2: document.querySelector('#approval-cards .approval-card[data-node-id="ap2"]')?.dataset.phase,
    ap3: document.querySelector('#approval-cards .approval-card[data-node-id="ap3"]')?.dataset.phase,
  }));
  assert.deepEqual(restored, { ap1: 'approved', ap2: 'rejected', ap3: 'expired-clock' });

  // 错误内联：409 时卡片内显示提示并刷新
  const run2 = seedRun(ready.store, ready.dir, {
    title: '审批冲突运行',
    prompt: '审批冲突运行',
    approvals: [pendingApproval('ap1', { prompt: '冲突测试' })],
  });
  ready.store.updateRun(run2.id, { state: 'RUNNING' });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#window:not([hidden])', { timeout: 10_000 });
  await page.locator('#history-list .history', { hasText: '审批冲突运行' }).first().click();
  await page.waitForSelector('#approval-cards .approval-card[data-node-id="ap1"]:has-text("冲突测试")', {
    timeout: 10_000,
  });
  const conflictCard = page.locator('#approval-cards .approval-card', { hasText: '冲突测试' });
  // 模拟竞争：服务端返回 409 已被决定，前端内联提示且不崩
  await page.route(`**/api/runs/${run2.id}/nodes/ap1/approve`, async (route) => {
    await route.fulfill({
      status: 409,
      contentType: 'application/json',
      body: JSON.stringify({ error: '人工确认已被其它操作决定', code: 'approval_already_decided' }),
    });
  });
  await conflictCard.locator('[data-action="approval-approve"]').click();
  await conflictCard.locator('.approval-error').waitFor({ state: 'visible', timeout: 5_000 });
  const errorText = await conflictCard.locator('.approval-error').innerText();
  assert.match(errorText, /已被决定|已刷新|已处理/);
  assert.equal(await page.locator('dialog[open]').count(), 0, '409 内联显示而非弹窗');
  await page.unroute(`**/api/runs/${run2.id}/nodes/ap1/approve`);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('F3 收件箱：六类条目、过滤、内联处置、幂等/409/过期、已读/忽略与跳转', async (t) => {
  const ready = await boot(t);
  const decisionRun = seedRun(ready.store, ready.dir, {
    title: '决定等待运行',
    prompt: '决定等待运行',
    decisionGate: {
      pending: true,
      requestedAt: new Date().toISOString(),
      expiresAt: nowPlus(30 * 60_000),
      decision: null,
      cancelled: false,
    },
  });
  ready.store.updateRun(decisionRun.id, { state: 'RUNNING' });

  const budgetRun = seedRun(ready.store, ready.dir, { title: '预算等待运行', prompt: '预算等待运行' });
  ready.store.updateRun(budgetRun.id, {
    state: 'RUNNING',
    budget: { paused: true, policy: 'ask', limits: { maxTokens: 1000 }, usage: { tokens: 1000 } },
  });

  const approvalRun = seedRun(ready.store, ready.dir, {
    title: '收件箱审批运行',
    prompt: '收件箱审批运行',
    approvals: [
      pendingApproval('ap1', { prompt: '确认路径 C:\\Users\\me\\secret\\release.txt 发布？' }),
      pendingApproval('ap2', { prompt: '确认拒绝带备注' }),
    ],
  });
  ready.store.updateRun(approvalRun.id, { state: 'RUNNING' });

  seedRun(ready.store, ready.dir, {
    title: '人工复核运行',
    prompt: '人工复核运行',
    graph: {
      tasks: [
        {
          id: 't1',
          title: '需要复核的步骤',
          status: 'COMPLETED',
          assignedHarness: 'workbuddy',
          needsHuman: true,
        },
      ],
      ok: true,
    },
  });

  const conflictRun = seedRun(ready.store, ready.dir, { title: '冲突运行', prompt: '冲突运行' });
  ready.store.finishRun(conflictRun.id, 'COMPLETED', '', 'ok');
  ready.knowledgeByRun.set(conflictRun.id, {
    entries: [
      {
        id: 'knowledge-0001',
        kind: 'claim',
        content: '方案 A 更好',
        status: 'open',
        conflictState: 'open',
        conflictsWith: ['knowledge-0002'],
        sourceHarness: 'workbuddy',
        taskId: 't1',
        round: 1,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'knowledge-0002',
        kind: 'claim',
        content: '方案 B 更好',
        status: 'open',
        conflictState: 'open',
        conflictsWith: ['knowledge-0001'],
        sourceHarness: 'dsh',
        taskId: 't2',
        round: 1,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'knowledge-0003',
        kind: 'review_finding',
        content: '缺少回滚测试证据',
        status: 'open',
        conflictState: 'none',
        sourceHarness: 'dsh',
        taskId: 't2',
        round: 2,
        createdAt: new Date().toISOString(),
      },
    ],
    problems: ['无法解析的条目：{bad'],
  });

  const trigger = createTrigger(ready, {
    name: '失败通知自动化',
    type: 'schedule',
    enabled: true,
    schedule: { everySec: 900 },
    secret: 'top-secret-value',
  });
  ready.triggers.recordRun(trigger.id, { runId: 'run_fail0001', reason: '定时触发' });
  ready.triggers.recordOutcome(trigger.id, {
    runId: 'run_fail0001',
    state: 'FAILED',
    error: '执行失败',
  });

  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await page.waitForFunction(() => {
    const badge = document.getElementById('inbox-badge');
    return badge && badge.hidden === false && Number(badge.textContent) >= 6;
  });
  await page.click('#rail-inbox');
  await page.waitForSelector('#inbox-panel:not([hidden])', { timeout: 5_000 });
  await page.waitForSelector('#inbox-body .inbox-item', { timeout: 5_000 });
  const meta = await page.evaluate(() => {
    const drawer = document.getElementById('inbox-panel');
    const r = drawer.getBoundingClientRect();
    const items = [...document.querySelectorAll('#inbox-body .inbox-item')];
    return {
      modal: document.querySelectorAll('dialog[open]').length,
      role: drawer.getAttribute('role'),
      inViewport: r.left >= 0 && r.right <= innerWidth + 1 && r.top >= 0 && r.bottom <= innerHeight + 1,
      kinds: [...new Set(items.map((el) => el.dataset.kind))].sort(),
      text: document.getElementById('inbox-body')?.innerText || '',
      count: document.getElementById('inbox-count')?.textContent || '',
      filters: Boolean(document.getElementById('inbox-kind')),
      tabs: [...document.querySelectorAll('[data-inbox-tab]')].map((el) => el.dataset.inboxTab),
    };
  });
  assert.equal(meta.modal, 0, '收件箱非模态');
  assert.equal(meta.role, 'dialog');
  assert.equal(meta.inViewport, true);
  assert.deepEqual(meta.kinds, [
    'approval',
    'automation_failure',
    'budget',
    'decision',
    'knowledge_conflict',
    'review_human',
  ]);
  assert.deepEqual(meta.tabs, ['pending', 'read', 'ignored', 'all']);
  assert.equal(meta.filters, true);
  assert.match(meta.count, /条待处理/);
  assert.equal(meta.text.includes('C:\\Users'), false, '收件箱不暴露绝对路径');
  assert.equal(meta.text.includes('top-secret-value'), false, '收件箱不回显口令');

  // 类型过滤
  await page.selectOption('#inbox-kind', 'approval');
  await page.waitForFunction(
    () =>
      document.querySelectorAll('#inbox-body .inbox-item').length === 2 &&
      document.querySelector('#inbox-body .inbox-item')?.dataset.kind === 'approval',
  );
  // 搜索/切换全部类型
  await page.selectOption('#inbox-kind', '');

  // 审批：收件箱入口走共享审批服务（节点审批 API）
  let approveRequests = 0;
  await page.route(`**/api/runs/${approvalRun.id}/nodes/ap1/approve`, async (route) => {
    approveRequests += 1;
    await route.continue();
  });
  const approvalItem = page
    .locator('#inbox-body .inbox-item[data-kind="approval"]')
    .filter({ hasText: '确认路径' })
    .first();
  await approvalItem.locator('[data-action="inbox-resolve"][data-act="approve"]').click();
  await page.waitForFunction(
    () => document.querySelectorAll('#inbox-body .inbox-item[data-kind="approval"]').length === 1,
    null,
    { timeout: 5_000 },
  );
  assert.equal(approveRequests, 1);
  assert.equal(ready.calls.approve.length, 1);
  assert.equal(ready.store.get(approvalRun.id).approvals.find((a) => a.nodeId === 'ap1').status, 'approved');
  await page.unroute(`**/api/runs/${approvalRun.id}/nodes/ap1/approve`);

  // 审批拒绝：内联备注必须进入审批 API，不能被静默丢弃
  const rejectItem = page.locator('#inbox-body .inbox-item[data-kind="approval"]').first();
  await rejectItem.locator('[data-action="inbox-resolve"][data-act="reject"]').click();
  await page.waitForSelector(
    '#inbox-body .inbox-item[data-kind="approval"] .inbox-inline-editor .inbox-input',
  );
  await page.fill(
    '#inbox-body .inbox-item[data-kind="approval"] .inbox-inline-editor .inbox-input',
    '证据不足，退回补充',
  );
  await page.click('#inbox-body .inbox-inline-editor [data-action="inbox-confirm"]');
  await page.waitForFunction(
    () => !document.querySelector('#inbox-body .inbox-item[data-kind="approval"]'),
    null,
    { timeout: 5_000 },
  );
  const rejected = ready.store.get(approvalRun.id).approvals.find((a) => a.nodeId === 'ap2');
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.note, '证据不足，退回补充');
  assert.equal(ready.calls.reject.length, 1);
  assert.equal(ready.calls.reject[0].note, '证据不足，退回补充');

  // 决定：接受
  await page
    .locator('#inbox-body .inbox-item[data-kind="decision"] [data-action="inbox-resolve"][data-act="accept"]')
    .click();
  await page.waitForFunction(
    () => !document.querySelector('#inbox-body .inbox-item[data-kind="decision"]'),
    null,
    {
      timeout: 5_000,
    },
  );
  assert.equal(ready.calls.decision.length, 1);
  assert.equal(ready.store.get(decisionRun.id).decisionGate.decision, 'accepted');
  assert.equal(ready.store.get(decisionRun.id).userDecision ?? null, null, '决定闸门不是 userDecision');

  // 预算：追加额度
  await page
    .locator('#inbox-body .inbox-item[data-kind="budget"] [data-action="inbox-resolve"][data-act="grant"]')
    .click();
  await page.waitForFunction(
    () => !document.querySelector('#inbox-body .inbox-item[data-kind="budget"]'),
    null,
    {
      timeout: 5_000,
    },
  );
  assert.equal(ready.calls.grant.length, 1);
  assert.equal(ready.store.get(budgetRun.id).budget.paused, false);

  // 知识冲突：裁决需要内联说明（无模态）
  await page
    .locator(
      '#inbox-body .inbox-item[data-kind="knowledge_conflict"] [data-action="inbox-resolve"][data-act="resolve"]',
    )
    .first()
    .click();
  await page.waitForSelector('#inbox-body .inbox-inline-editor .inbox-input');
  assert.equal(await page.locator('dialog[open]').count(), 0);
  await page.fill('#inbox-body .inbox-inline-editor .inbox-input', '采纳方案 A');
  await page.click('#inbox-body .inbox-inline-editor [data-action="inbox-confirm"]');
  await page.waitForFunction(
    () => !document.querySelector('#inbox-body .inbox-item[data-kind="knowledge_conflict"]'),
    null,
    {
      timeout: 5_000,
    },
  );
  assert.equal(ready.calls.knowledge.at(-1).action, 'resolve');
  assert.equal(ready.calls.knowledge.at(-1).content, '采纳方案 A');
  assert.equal(ready.knowledgeByRun.get(conflictRun.id).entries[0].conflictState, 'resolved');

  // 人工复核：已处理（仅记录收件箱处置）
  const reviewButton = page.locator(
    '#inbox-body .inbox-item[data-kind="review_human"] [data-action="inbox-resolve"][data-act="acknowledge"]',
  );
  assert.ok((await reviewButton.count()) > 0, '人工复核条目仍在列表中');
  await reviewButton.click();
  await page.waitForFunction(
    () => !document.querySelector('#inbox-body .inbox-item[data-kind="review_human"]'),
    null,
    {
      timeout: 5_000,
    },
  );

  // 自动化失败通知：先标为已读，再忽略；切到已忽略页可见，且不回显口令
  const failure = page.locator('#inbox-body .inbox-item[data-kind="automation_failure"]');
  await failure.locator('.inbox-mark-read').click();
  await page.waitForSelector('#inbox-body .inbox-item[data-kind="automation_failure"] .inbox-state', {
    timeout: 5_000,
  });
  await page.waitForFunction(
    () =>
      document.querySelector('#inbox-body .inbox-item[data-kind="automation_failure"] .inbox-state')
        ?.textContent === '已读',
  );
  await page
    .locator(
      '#inbox-body .inbox-item[data-kind="automation_failure"] [data-action="inbox-resolve"][data-act="ignore"]',
    )
    .click();
  await page.waitForFunction(
    () => !document.querySelector('#inbox-body .inbox-item[data-kind="automation_failure"]'),
    null,
    { timeout: 5_000 },
  );
  await page.click('[data-inbox-tab="ignored"]');
  await page.waitForSelector('#inbox-body .inbox-item[data-kind="automation_failure"]', { timeout: 5_000 });
  assert.match(
    await page.locator('#inbox-body .inbox-item[data-kind="automation_failure"]').innerText(),
    /已处置/,
  );
  await page.click('[data-inbox-tab="pending"]');
  await page.waitForFunction(
    () => (document.querySelector('#inbox-body')?.innerText || '').includes('没有待处理事项'),
    null,
    { timeout: 5_000 },
  );
  assert.equal(await page.locator('#inbox-body .inbox-item').count(), 0);

  // 直接 API：幂等重放 / 不同动作 409 / 已过期 409 / 阻塞项不可忽略
  const budgetResolve = await apiJson(ready, 'POST', `/api/inbox/budget:${budgetRun.id}/resolve`, {
    action: 'grant',
  });
  assert.equal(budgetResolve.status, 200);
  assert.equal(budgetResolve.body.reused, true);
  const budgetConflict = await apiJson(ready, 'POST', `/api/inbox/budget:${budgetRun.id}/resolve`, {
    action: 'deny',
  });
  assert.equal(budgetConflict.status, 409);
  const expiredRun = seedRun(ready.store, ready.dir, { title: '过期决定', prompt: '过期决定' });
  ready.store.updateRun(expiredRun.id, {
    state: 'RUNNING',
    decisionGate: {
      pending: true,
      requestedAt: new Date(Date.now() - 120_000).toISOString(),
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
      decision: null,
      cancelled: false,
    },
  });
  const expiredResolve = await apiJson(ready, 'POST', `/api/inbox/decision:${expiredRun.id}/resolve`, {
    action: 'accept',
  });
  assert.equal(expiredResolve.status, 409);
  assert.equal(expiredResolve.body.error?.code || expiredResolve.body.code, 'inbox_item_expired');
  const ignoreBlocking = await apiJson(ready, 'POST', `/api/inbox/decision:${expiredRun.id}/resolve`, {
    action: 'ignore',
  });
  assert.equal(ignoreBlocking.status, 400);

  // 跳转：关联运行不存在时给清晰空态；自动化失败打开自动化总览
  const jumpRun = seedRun(ready.store, ready.dir, {
    title: '可跳转运行',
    prompt: '可跳转运行',
    decisionGate: {
      pending: true,
      requestedAt: new Date().toISOString(),
      expiresAt: nowPlus(30 * 60_000),
      decision: null,
      cancelled: false,
    },
  });
  ready.store.updateRun(jumpRun.id, { state: 'RUNNING' });
  await page
    .locator('#inbox-body .inbox-item[data-kind="review_human"]')
    .waitFor({ state: 'detached' })
    .catch(() => {});
  // 关掉再打开刷新列表
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.getElementById('inbox-panel')?.hidden === true);
  await page.click('#rail-inbox');
  await page.waitForSelector('#inbox-body .inbox-item[data-kind="decision"]', { timeout: 5_000 });
  await page.locator('#inbox-body .inbox-item[data-kind="decision"] .inbox-item-main').click();
  await page.waitForFunction(
    () =>
      document.getElementById('inbox-panel')?.hidden === true &&
      (document.getElementById('run-title')?.textContent || '').includes('可跳转运行'),
    null,
    { timeout: 8_000 },
  );
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('F3 收件箱：加载更多分页与自动化失败跳转总览', async (t) => {
  const ready = await boot(t);
  for (let index = 0; index < 32; index += 1) {
    const run = seedRun(ready.store, ready.dir, {
      title: `复核分页 ${index + 1}`,
      prompt: `复核分页 ${index + 1}`,
      graph: {
        tasks: [
          {
            id: 't1',
            title: `复核步骤 ${index + 1}`,
            status: 'COMPLETED',
            assignedHarness: 'workbuddy',
            needsHuman: true,
          },
        ],
        ok: true,
      },
    });
    ready.store.finishRun(run.id, 'COMPLETED', '', 'ok');
  }
  const trigger = createTrigger(ready, {
    name: '分页通知自动化',
    type: 'manual',
    enabled: true,
  });
  ready.triggers.recordSkip(trigger.id, {
    reason: '无可用沙箱',
    code: 'automation_sandbox_unavailable',
  });
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await page.click('#rail-inbox');
  await page.waitForSelector('#inbox-panel:not([hidden])', { timeout: 5_000 });
  await page.waitForSelector('#inbox-body .inbox-item', { timeout: 5_000 });
  const firstPage = await page.locator('#inbox-body .inbox-item').count();
  assert.equal(firstPage, 30, '首屏有界分页 30 条');
  assert.equal(await page.locator('#inbox-more').isVisible(), true, '加载更多可见');
  await page.click('#inbox-more');
  await page.waitForFunction(() => document.querySelectorAll('#inbox-body .inbox-item').length > 30, null, {
    timeout: 5_000,
  });
  assert.equal(await page.locator('#inbox-body .inbox-item').count(), 33);

  // 自动化失败通知点击打开自动化总览抽屉
  await page.selectOption('#inbox-kind', 'automation_failure');
  await page.waitForFunction(
    () => document.querySelectorAll('#inbox-body .inbox-item[data-kind="automation_failure"]').length === 1,
  );
  assert.match(await page.locator('#inbox-body .inbox-item').innerText(), /安全策略跳过/);
  await page.locator('#inbox-body .inbox-item .inbox-item-main').click();
  await page.waitForSelector('#automation-drawer:not([hidden])', { timeout: 5_000 });
  assert.equal(await page.locator('#inbox-panel').isHidden(), true);
  await page.waitForSelector('#trg-list .trg-item', { timeout: 5_000 });
  assert.match(await page.locator('#trg-list .trg-item').innerText(), /分页通知自动化/);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});
