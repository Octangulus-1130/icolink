/**
 * H2 运行中追问/断点续规划端到端场景按顺序断言。
 * H2 E2E：运行中追问/改要求 → 立刻收尾 → 保留已完成成果 → 续规划计划卡 → 确认只跑新步骤；
 * 放弃续规划、等待审批/ask_user 被取代、终态追问退回普通下一轮、刷新恢复与错误/重复点击。
 * 全部受控假运行，不消耗真实 Harness 额度。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { apiJson, boot, nowPlus, openPage, seedRun } from './f3-helpers.mjs';

const HARNESSES = ['workbuddy', 'dsh'];

function pickAllHarnesses(page) {
  return page.evaluate(async () => {
    const btn = document.getElementById('harness-picker-btn');
    if (!btn) return;
    btn.click();
    await new Promise((r) => setTimeout(r, 60));
    const boxes = [...document.querySelectorAll('#harness-popover input[type="checkbox"]')];
    for (let i = 0; i < boxes.length; i += 1) {
      if (!boxes[i].checked) boxes[i].click();
    }
    btn.click();
    await new Promise((r) => setTimeout(r, 40));
  });
}

async function waitFor(fn, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error('等待条件超时');
}

function seedRunningRun(ready, { title = '旧运行：写报告', outputs = '素材摘要：A、B' } = {}) {
  const run = seedRun(ready.store, ready.dir, {
    title,
    prompt: title,
    mode: 'lead',
    state: 'RUNNING',
    harnessIds: HARNESSES,
    graph: {
      tasks: [
        {
          id: 't1',
          kind: 'agent',
          title: '整理素材',
          description: '整理素材',
          status: 'COMPLETED',
          assignedHarness: 'workbuddy',
          dependencies: [],
          attempts: 1,
        },
        {
          id: 't2',
          kind: 'agent',
          title: '写长篇报告',
          description: '写长篇报告',
          status: 'RUNNING',
          assignedHarness: 'workbuddy',
          dependencies: ['t1'],
          attempts: 1,
        },
        {
          id: 't3',
          kind: 'agent',
          title: '校对',
          description: '校对',
          status: 'PENDING',
          assignedHarness: 'dsh',
          dependencies: ['t2'],
          attempts: 1,
        },
      ],
      nodeMap: {},
      ok: false,
    },
  });
  ready.store.updateRun(run.id, { state: 'RUNNING', startedAt: new Date().toISOString(), reason: 'started' });
  const s1 = ready.store.addStep(run.id, {
    harnessId: 'workbuddy',
    name: 'WorkBuddy',
    monogram: 'WB',
    label: '整理素材',
    taskId: 't1',
  });
  ready.store.updateStep(run.id, s1.id, {
    state: 'COMPLETED',
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    durationMs: 1200,
    output: outputs,
  });
  const s2 = ready.store.addStep(run.id, {
    harnessId: 'workbuddy',
    name: 'WorkBuddy',
    monogram: 'WB',
    label: '写长篇报告',
    taskId: 't2',
  });
  ready.store.updateStep(run.id, s2.id, { state: 'RUNNING', startedAt: new Date().toISOString() });
  ready.store.recordActivity(run.id, s2.id, { type: 'thinking' });
  return { run, completedStepId: s1.id, runningStepId: s2.id };
}

function seedWaitRun(ready, { title = '等待审批的旧运行' } = {}) {
  const now = new Date().toISOString();
  const run = seedRun(ready.store, ready.dir, {
    title,
    prompt: title,
    mode: 'lead',
    state: 'RUNNING',
    harnessIds: HARNESSES,
    graph: {
      tasks: [
        {
          id: 'ap1',
          kind: 'approval',
          title: '人工确认',
          description: '确认是否发布',
          status: 'RUNNING',
          approval: { when: 'before', prompt: '确认是否执行发布', timeoutMs: 600000, onTimeout: 'cancel' },
          approvalState: 'pending',
          dependencies: [],
        },
        {
          id: 'ask1',
          kind: 'ask_user',
          title: '向你提问：要哪个版本？',
          description: '要哪个版本？',
          status: 'RUNNING',
          question: '要哪个版本？',
          options: [
            { id: 'a', label: '简洁版' },
            { id: 'b', label: '完整版' },
          ],
          askUserState: 'pending',
          dependencies: ['ap1'],
        },
        {
          id: 'next',
          kind: 'agent',
          title: '后续发布',
          description: '后续发布',
          status: 'PENDING',
          assignedHarness: 'workbuddy',
          dependencies: ['ask1'],
        },
      ],
      nodeMap: {},
      ok: false,
    },
  });
  ready.store.updateRun(run.id, {
    state: 'RUNNING',
    startedAt: now,
    approvals: [
      {
        nodeId: 'ap1',
        when: 'before',
        prompt: '确认是否执行发布',
        status: 'pending',
        requestedAt: now,
        expiresAt: nowPlus(600_000),
        timeoutMs: 600000,
        timeoutAction: 'cancel',
        decision: '',
        note: '',
        decidedAt: '',
        decidedBy: '',
      },
    ],
    askUsers: [
      {
        nodeId: 'ask1',
        question: '要哪个版本？',
        options: [
          { id: 'a', label: '简洁版' },
          { id: 'b', label: '完整版' },
        ],
        allowMultiple: false,
        allowFreeText: true,
        recommendedId: 'a',
        status: 'pending',
        requestedAt: now,
        expiresAt: '',
        timeoutMs: 0,
        onTimeout: 'cancel',
        decision: '',
        answer: null,
        answeredAt: '',
        answeredBy: '',
        reminderCount: 0,
      },
    ],
  });
  return run;
}

test('H2 运行中追问：同输入框可追问→正在收尾→保留成果+续规划卡→确认并继续只跑新步骤', async (t) => {
  const ready = await boot(t, { settings: { planner: { llm: { enabled: 'off' } } } });
  const seeded = seedRunningRun(ready);
  const { run } = seeded;
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await pickAllHarnesses(page);
  await page.locator('#history-list .history', { hasText: '旧运行：写报告' }).first().click();
  await page.waitForSelector('#stop-btn:not([hidden])', { timeout: 10_000 });
  await page.waitForSelector('.channel .ch-activity:not([hidden])', { timeout: 10_000 });

  // H2 自审：运行中每张卡片只能有一条活动行，旧占位（“正在思考…/等待启动…”）不得在折叠摘要或正文里重复出现
  const runningDom = await page.evaluate(() => {
    const visible = (el) => !el.hidden && el.getClientRects().length > 0;
    const channels = [...document.querySelectorAll('#channels .channel')];
    return {
      activities: channels.flatMap((c) =>
        [...c.querySelectorAll('.ch-activity')].filter(visible).map((el) => el.textContent),
      ),
      placeholders: channels
        .flatMap((c) =>
          [...c.querySelectorAll('.ch-output.is-placeholder, .ch-summary')]
            .filter(visible)
            .map((el) => el.textContent || ''),
        )
        .filter((text) => /正在思考…|等待启动…/.test(text)),
      textHasOld: channels.some((c) => /正在思考…|等待启动…/.test(c.innerText || '')),
    };
  });
  assert.ok(
    runningDom.activities.some((text) => /已思考 \d+ 秒/.test(text)),
    `运行中应有活动行：${JSON.stringify(runningDom.activities)}`,
  );
  assert.deepEqual(runningDom.placeholders, [], '运行中不显示旧占位预览文本');
  assert.equal(runningDom.textHasOld, false, '运行中卡片只有一条活动行，无重复占位文本');

  const compose = await page.evaluate(() => ({
    placeholder: document.getElementById('prompt')?.placeholder || '',
    sendVisible: !document.getElementById('send-btn')?.hidden,
    stopVisible: !document.getElementById('stop-btn')?.hidden,
  }));
  assert.match(compose.placeholder, /可继续追问或调整要求/, '运行中输入框提示可追问/调整要求');
  assert.equal(compose.sendVisible, true, '运行中发送按钮保留');
  assert.equal(compose.stopVisible, true, '运行中停止按钮保留');

  let followupPosts = 0;
  await page.route(`**/api/runs/${run.id}/followup`, async (route) => {
    followupPosts += 1;
    await new Promise((r) => setTimeout(r, 260));
    await route.continue();
  });
  await page.fill('#prompt', '现在只要关键结论');
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
  await page.click('#send-btn');
  // 立刻显示克制状态，不弹模态
  await page.waitForFunction(
    () => (document.getElementById('plan-card')?.innerText || '').includes('正在收尾当前步骤…'),
    null,
    { timeout: 5000 },
  );
  assert.equal(await page.locator('dialog[open]').count(), 0, '追问收尾不弹模态');
  const closingState = await page.evaluate(() => {
    const box = document.getElementById('plan-card');
    const text = box?.innerText || '';
    return {
      count: (text.match(/正在收尾当前步骤…/g) || []).length,
      badge: Boolean(box?.querySelector('.plan-badge')),
    };
  });
  assert.equal(closingState.count, 1, '收尾状态只保留一条清晰标题');
  assert.equal(closingState.badge, false, '收尾状态不显示重复小 pill');
  assert.equal(
    await page.evaluate(() => Boolean(document.getElementById('send-btn')?.disabled)),
    true,
    '追问处理中禁用发送防连点',
  );
  await page.waitForSelector('#plan-card .plan-followup', { timeout: 15_000 });
  assert.equal(followupPosts, 1, '只提交一次追问请求');

  const card = await page.evaluate(() => {
    const box = document.getElementById('plan-card');
    const saved = box?.querySelector('.plan-followup');
    return {
      text: box?.innerText || '',
      nodeTitles: [...(box?.querySelectorAll('.plan-node-title') || [])].map((el) => el.textContent),
      savedSummary: saved?.querySelector('summary')?.textContent || '',
      savedOpen: saved ? saved.hasAttribute('open') : null,
      primary: box?.querySelector('.plan-confirm')?.textContent || '',
      modal: document.querySelectorAll('dialog[open]').length,
      hasV: /(?:^|\s)v\d+/i.test(box?.innerText || ''),
    };
  });
  assert.equal(card.savedSummary, '已保留 1 步成果', '计划卡克制说明保留成果数');
  assert.equal(card.savedOpen, false, '已完成成果默认折叠，可展开看结果摘要');
  assert.deepEqual(card.nodeTitles, ['写长篇报告', '校对'], '续规划只列接下来要做的步骤');
  assert.equal(card.primary, '确认并继续', '主按钮人话且唯一');
  assert.equal(card.modal, 0, '无模态');
  assert.equal(card.hasV, false, '不显示版本号 vN');
  // H2 自审：计划卡执行者节点行/下拉统一显示 roster 显示名，不出现内部小写 id（即使 roster 名就是 id）
  const execNames = await page.evaluate(() =>
    [...document.querySelectorAll('#plan-card .plan-node .plan-exec-select')].map((sel) => ({
      value: sel.value,
      text: sel.selectedOptions?.[0]?.textContent?.trim() || '',
      options: [...sel.options].map((o) => o.textContent.trim()),
    })),
  );
  assert.ok(execNames.length >= 1, '计划卡存在执行者下拉');
  for (const item of execNames) {
    assert.equal(/^(workbuddy|dsh)$/.test(item.text), false, `计划卡执行者显示名而非内部 id：${item.text}`);
    assert.equal(
      item.options.some((text) => /^(workbuddy|dsh)$/.test(text)),
      false,
      `下拉选项不出现内部 id：${item.options.join(',')}`,
    );
  }
  assert.ok(
    execNames.some((item) => item.options.includes('WorkBuddy') && item.options.includes('DeepSeek Harness')),
    '执行者下拉包含 roster 显示名 WorkBuddy / DeepSeek Harness',
  );
  await page.click('#plan-card .plan-followup summary');
  const savedText = await page.locator('#plan-card .plan-followup').innerText();
  assert.match(savedText, /整理素材/);
  assert.match(savedText, /素材摘要：A、B/, '展开能看到已完成成果摘要');

  // 左栏旧运行：已中断按新要求接续，已完成结果保留，等待/在途已取消
  const left = await page.evaluate(() => ({
    subtitle: document.getElementById('run-subtitle')?.textContent || '',
    channels: document.getElementById('channels')?.innerText || '',
    stopHidden: document.getElementById('stop-btn')?.hidden === true,
  }));
  assert.match(left.subtitle, /已中断 · 已按你的新要求接续/, '旧运行显示已中断·已按新要求接续而非失败');
  assert.match(left.channels, /素材摘要：A、B/, '已完成结果仍可读');
  assert.equal(/正在思考…|等待启动…/.test(left.channels), false, '收尾后卡片不残留运行中占位文本');
  assert.equal(left.stopHidden, true, '旧运行已收尾，无残留停止按钮');
  const afterFollowup = await apiJson(ready, 'GET', `/api/runs/${run.id}`);
  assert.equal(afterFollowup.body.run.state, 'CANCELLED');
  assert.equal(afterFollowup.body.run.followup.state, 'pending');
  assert.equal(afterFollowup.body.run.steps.find((s) => s.taskId === 't2').state, 'CANCELLED');

  // 右栏图切到续规划草稿，含“已完成成果”汇入后续步骤
  await page.waitForFunction(() => document.getElementById('graph-pane')?.dataset.mode === 'draft', null, {
    timeout: 10_000,
  });
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('#graph-canvas .graph-node')].some((n) =>
        n.textContent.includes('已完成成果'),
      ),
    null,
    { timeout: 10_000 },
  );
  const graph = await page.evaluate(() => ({
    nodes: [...document.querySelectorAll('#graph-canvas .graph-node')].map((n) => n.innerText),
    edges: document.querySelectorAll('#graph-canvas path').length,
  }));
  assert.ok(
    graph.nodes.some((text) => text.includes('已完成成果（1 步）')),
    '右栏图呈现已完成成果',
  );
  assert.ok(graph.nodes.some((text) => text.includes('写长篇报告')));
  assert.equal(
    graph.nodes.some((text) => /整理素材/.test(text) && /已完成成果/.test(text)),
    false,
  );

  // 确认并继续：只执行剩余步骤，不重跑已完成步骤
  await page.click('#plan-card [data-action="confirm-run"]');
  await waitFor(() => ready.calls.starts.length === 1, 8000);
  const startCall = ready.calls.starts[0];
  assert.deepEqual(startCall.taskIds, ['t2', 't3'], '确认后只执行剩余/新增步骤');
  assert.equal(startCall.continuation.completed[0].title, '整理素材');
  assert.equal(startCall.continuation.completed[0].summary.includes('素材摘要：A、B'), true);
  await waitFor(() => ready.store.list().length === 2, 8000);
  const runs = ready.store.list();
  const newRunId = startCall.runId;
  await waitFor(() => ready.store.get(newRunId)?.state === 'COMPLETED', 8000);
  const newRun = ready.store.get(newRunId);
  assert.equal(
    newRun.steps.some((s) => s.taskId === 't1'),
    false,
    '新运行不重跑已完成步骤',
  );
  assert.equal(newRun.continuedFrom, run.id, '新运行谱系续接旧运行');
  const old = ready.store.get(run.id);
  assert.equal(old.followup.state, 'continued');
  assert.equal(old.followup.newRunId, newRunId);
  await page.waitForFunction(() => document.getElementById('stop-btn')?.hidden === true, null, {
    timeout: 8000,
  });
  assert.ok(runs.some((item) => item.id === newRunId));
  assert.deepEqual(errors, [], `页面不应有脚本错误：${errors.join('\n')}`);
});

test('H2 续规划卡可编辑/可放弃：放弃后旧运行保持已中断且不创建新 run', async (t) => {
  const ready = await boot(t, { settings: { planner: { llm: { enabled: 'off' } } } });
  const { run } = seedRunningRun(ready, { title: '旧运行：可放弃' });
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await pickAllHarnesses(page);
  await page.locator('#history-list .history', { hasText: '旧运行：可放弃' }).first().click();
  await page.waitForSelector('#stop-btn:not([hidden])', { timeout: 10_000 });
  await page.fill('#prompt', '换个执行者继续');
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
  await page.click('#send-btn');
  await page.waitForSelector('#plan-card .plan-followup', { timeout: 15_000 });

  // 换执行者走既有 Draft API（续规划草稿 revision 递增）
  const beforeRev = await page.evaluate(() => document.getElementById('plan-card')?.dataset.revision || '');
  const firstSelect = page.locator('#plan-card .plan-exec-select').first();
  await firstSelect.selectOption('dsh');
  await page.waitForFunction(
    (before) => (document.getElementById('plan-card')?.dataset.revision || '') !== before,
    beforeRev,
    { timeout: 8000 },
  );
  const draftId = await page.evaluate(() => document.getElementById('plan-card')?.dataset.draftId || '');
  const edited = await apiJson(ready, 'GET', `/api/drafts/${draftId}`);
  assert.equal(edited.status, 200);
  assert.equal(edited.body.draft.revision >= 2, true, '编辑续规划走既有 Draft API');
  assert.equal(
    edited.body.draft.graph.tasks.some((n) => n.assignedHarness === 'dsh'),
    true,
    '执行者修改生效',
  );

  // 放弃续规划
  await page.click('#plan-card [data-action="toggle-more"]');
  await page.click('#plan-card .plan-more-menu [data-action="abandon"]');
  await page.click('#plan-card [data-action="abandon-confirm"]');
  await page.waitForFunction(
    () => document.getElementById('plan-card')?.dataset.phase === 'abandoned',
    null,
    {
      timeout: 8000,
    },
  );
  assert.match(await page.locator('#plan-card').innerText(), /已放弃/);
  assert.equal(ready.store.list().length, 1, '放弃续规划不创建新 run');
  const old = ready.store.get(run.id);
  assert.equal(old.state, 'CANCELLED');
  assert.equal(old.followup.state, 'abandoned');
  await page.waitForFunction(
    () => (document.getElementById('run-subtitle')?.textContent || '').includes('已中断 · 已放弃续规划'),
    null,
    { timeout: 8000 },
  );
  assert.deepEqual(errors, [], `页面不应有脚本错误：${errors.join('\n')}`);
});

test('H2 等待审批/ask_user 时追问：旧审批与提问被取代取消、不自动批准/回答、收件箱清理', async (t) => {
  const ready = await boot(t, { settings: { planner: { llm: { enabled: 'off' } } } });
  const run = seedWaitRun(ready);
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await pickAllHarnesses(page);
  await page.locator('#history-list .history', { hasText: '等待审批的旧运行' }).first().click();
  await page.waitForSelector('#approval-cards .approval-card[data-node-id="ap1"]', { timeout: 10_000 });
  await page.waitForSelector('#ask-user-cards .ask-user-card[data-status="pending"]', { timeout: 10_000 });
  const inboxBefore = await apiJson(ready, 'GET', '/api/inbox');
  assert.ok(
    inboxBefore.body.items.some(
      (it) => it.runId === run.id && (it.kind === 'approval' || it.kind === 'ask_user'),
    ),
    '收件箱最初有待处理审批/提问',
  );

  await page.fill('#prompt', '先不发布，改成写说明');
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
  await page.click('#send-btn');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 15_000 });
  await page.waitForFunction(() => document.getElementById('plan-card')?.dataset.phase === 'draft_ready');

  const old = ready.store.get(run.id);
  assert.equal(old.state, 'CANCELLED');
  assert.equal(old.approvals[0].status, 'cancelled');
  assert.notEqual(old.approvals[0].status, 'approved');
  assert.equal(old.askUsers[0].status, 'cancelled');
  assert.equal(old.askUsers[0].answer, null, '不自动回答旧提问');
  assert.equal(ready.calls.approve.length, 0, '不自动批准');
  assert.equal(ready.calls.askUser.length, 0, '不自动回答');
  // 被取代的审批/ask_user 卡置灰显示已取消/已取代，不可再操作
  await page.waitForSelector('#approval-cards .approval-card[data-node-id="ap1"][data-phase="cancelled"]', {
    timeout: 10_000,
  });
  const approvalText = await page.locator('#approval-cards .approval-card[data-node-id="ap1"]').innerText();
  assert.match(approvalText, /已取消|已取代/);
  assert.equal(await page.locator('#approval-cards .approval-approve').count(), 0, '被取代审批不可再批准');
  await page.waitForSelector('#ask-user-cards .ask-user-card[data-status="cancelled"]', { timeout: 10_000 });
  const askText = await page.locator('#ask-user-cards .ask-user-card').innerText();
  assert.match(askText, /已取消|已取代/);
  assert.equal(await page.locator('#ask-user-cards .ask-submit').count(), 0, '被取代提问不可再回答');
  const inboxAfter = await apiJson(ready, 'GET', '/api/inbox');
  assert.equal(
    inboxAfter.body.items.some(
      (it) => it.runId === run.id && (it.kind === 'approval' || it.kind === 'ask_user'),
    ),
    false,
    '收件箱同步清除旧运行待处理条目',
  );
  const plan = await page.evaluate(() => ({
    nodeTitles: [...document.querySelectorAll('#plan-card .plan-node-title')].map((el) => el.textContent),
    text: document.getElementById('plan-card')?.innerText || '',
  }));
  assert.equal(plan.nodeTitles.includes('人工确认'), false, '旧审批不进入续规划草稿');
  assert.equal(plan.text.includes('要哪个版本？'), false, '旧提问不进入续规划草稿');
  assert.deepEqual(plan.nodeTitles, ['后续发布']);
  assert.deepEqual(errors, [], `页面不应有脚本错误：${errors.join('\n')}`);
});

test('H2 终态追问自动退回普通下一轮；刷新恢复待确认续规划；错误与重复点击内联处理', async (t) => {
  // 1) 终态追问 → 普通下一轮
  const doneReady = await boot(t, { settings: { planner: { llm: { enabled: 'off' } } } });
  const doneRun = seedRun(doneReady.store, doneReady.dir, {
    title: '已完成旧运行',
    prompt: '已完成旧运行',
    mode: 'lead',
    harnessIds: HARNESSES,
    graph: {
      tasks: [
        { id: 't1', kind: 'agent', title: '写报告', status: 'COMPLETED', assignedHarness: 'workbuddy' },
      ],
      nodeMap: {},
      ok: true,
    },
  });
  doneReady.store.finishRun(doneRun.id, 'COMPLETED', '', 'ok');
  const opened1 = await openPage(t, doneReady);
  if (!opened1) return;
  const page1 = opened1.page;
  await pickAllHarnesses(page1);
  await page1.locator('#history-list .history', { hasText: '已完成旧运行' }).first().click();
  await page1.waitForFunction(() => document.getElementById('stop-btn')?.hidden === true, null, {
    timeout: 8000,
  });
  await page1.fill('#prompt', '再加一页总结');
  await page1.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
  await page1.click('#send-btn');
  await page1.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 15_000 });
  const nextCard = await page1.evaluate(() => {
    const box = document.getElementById('plan-card');
    return {
      text: box?.innerText || '',
      hasFollowup: Boolean(box?.querySelector('.plan-followup')),
      primary: box?.querySelector('.plan-confirm')?.textContent || '',
    };
  });
  assert.equal(nextCard.hasFollowup, false, '终态追问走普通下一轮，不显示已中断/保留成果区');
  assert.equal(nextCard.primary, '确认并运行');
  const doneOld = doneReady.store.get(doneRun.id);
  assert.equal(doneOld.followup ?? null, null, '已完成运行不伪装被中断');
  const doneDraftId = await page1.evaluate(() => document.getElementById('plan-card')?.dataset.draftId || '');
  const doneDraft = await apiCall(doneReady, 'GET', `/api/drafts/${doneDraftId}`);
  assert.equal(doneDraft.body.draft.turn, 2, '终态追问自动落到同话题下一轮草稿');
  assert.deepEqual(opened1.errors, [], `页面不应有脚本错误：${opened1.errors.join('\n')}`);

  // 2) 刷新恢复：被中断旧运行 + 待确认续规划计划卡
  const ready = await boot(t, { settings: { planner: { llm: { enabled: 'off' } } } });
  seedRunningRun(ready, { title: '旧运行：刷新恢复' });
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page } = opened;
  await pickAllHarnesses(page);
  await page.locator('#history-list .history', { hasText: '旧运行：刷新恢复' }).first().click();
  await page.waitForSelector('#stop-btn:not([hidden])', { timeout: 10_000 });
  await page.fill('#prompt', '现在只要关键结论');
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
  await page.click('#send-btn');
  await page.waitForSelector('#plan-card .plan-followup', { timeout: 15_000 });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#window:not([hidden])', { timeout: 10_000 });
  await page.waitForSelector('#plan-card .plan-followup', { timeout: 12_000 });
  await page.waitForFunction(
    () =>
      (document.getElementById('run-subtitle')?.textContent || '').includes('已中断 · 已按你的新要求接续'),
    null,
    { timeout: 10_000 },
  );
  const restored = await page.evaluate(() => ({
    saved: document.querySelector('#plan-card .plan-followup summary')?.textContent || '',
    nodes: [...document.querySelectorAll('#plan-card .plan-node-title')].map((el) => el.textContent),
    channels: document.getElementById('channels')?.innerText || '',
  }));
  assert.equal(restored.saved, '已保留 1 步成果');
  assert.deepEqual(restored.nodes, ['写长篇报告', '校对']);
  assert.match(restored.channels, /素材摘要：A、B/, '刷新后已完成结果仍在');

  // 3) 错误/重复点击：处理中禁用发送防重复；失败内联提示且输入保留可重试
  const errReady = await boot(t, { settings: { planner: { llm: { enabled: 'off' } } } });
  const { run: errRun } = seedRunningRun(errReady, { title: '旧运行：错误重试' });
  const opened3 = await openPage(t, errReady);
  if (!opened3) return;
  const page3 = opened3.page;
  await pickAllHarnesses(page3);
  await page3.locator('#history-list .history', { hasText: '旧运行：错误重试' }).first().click();
  await page3.waitForSelector('#stop-btn:not([hidden])', { timeout: 10_000 });
  let posts = 0;
  await page3.route(`**/api/runs/${errRun.id}/followup`, async (route) => {
    posts += 1;
    if (posts === 1) {
      await new Promise((r) => setTimeout(r, 120));
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: '模拟服务错误', code: 'internal' }),
      });
      return;
    }
    await route.continue();
  });
  await page3.fill('#prompt', '改成简短结论');
  await page3.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
  await page3.click('#send-btn');
  await page3.waitForSelector('#plan-card .plan-error', { timeout: 8000 });
  assert.equal(posts, 1, '处理中重复点击不会重复提交');
  assert.equal(await page3.inputValue('#prompt'), '改成简短结论', '失败后保留输入便于重试');
  assert.match(await page3.locator('#plan-card .plan-error').innerText(), /模拟服务错误/);
  assert.equal(await page3.locator('#stop-btn').isVisible(), true, '失败后旧运行仍在台上');
  // 重试成功
  await page3.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
  await page3.click('#send-btn');
  await page3.waitForSelector('#plan-card .plan-followup', { timeout: 15_000 });
  assert.equal(posts, 2);
  assert.deepEqual(opened3.errors, [], `页面不应有脚本错误：${opened3.errors.join('\n')}`);
});

async function apiCall(ready, method, pathname) {
  return apiJson(ready, method, pathname);
}
