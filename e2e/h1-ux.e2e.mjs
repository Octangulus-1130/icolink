/**
 * H1 E2E：
 * 1) LLM 多节点计划卡（理由与说明默认折叠/人话/警告内联）+ 计划卡添加「向你提问」+ 右栏检查器编辑；
 * 2) 线程内联提问卡（单选/多选/自由输入/已答/刷新恢复/防连点/409 内联错误）；
 * 3) 收件箱 ask_user 条目（去回答定位/单选快捷选项/回答后清除）；
 * 4) 运行中活动行（思考/命令截断脱敏/文件/等待/降级/完成隐藏/计时停止）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { apiJson, boot, openPage, seedRun } from './f3-helpers.mjs';

const LLM_PLAN = JSON.stringify({
  title: '期末复习计划',
  summary: '先梳理范围，再安排节奏，最后检查可行性',
  rationale: '把复习拆成梳理、安排和检查三步，分别交给不同模型互相照看，避免自己漏掉重点。',
  warnings: ['如果时间只剩两周，可以把三步压缩成两轮'],
  nodes: [
    {
      id: 'n1',
      kind: 'agent',
      title: '梳理复习范围',
      description: '列出考试范围和薄弱点，输出一份清单。',
      assignedHarness: 'workbuddy',
      dependencies: [],
    },
    {
      id: 'n2',
      kind: 'agent',
      title: '制定复习节奏',
      description: '按清单排出每天可执行的复习安排。',
      assignedHarness: 'dsh',
      dependencies: ['n1'],
    },
    {
      id: 'n3',
      kind: 'agent',
      title: '检查计划可行性',
      description: '独立检查时间安排是否现实并指出风险。',
      assignedHarness: 'workbuddy',
      dependencies: ['n2'],
    },
  ],
});

async function pickAllHarnesses(page) {
  const picker = page.locator('#harness-picker-btn');
  if (!(await picker.count())) return;
  await page.click('#harness-picker-btn');
  const pop = page.locator('#harness-popover:not([hidden])');
  if (!(await pop.count())) return;
  const boxes = page.locator('#harness-list .harness input[type="checkbox"]');
  const count = await boxes.count();
  for (let i = 0; i < count; i += 1) {
    if (!(await boxes.nth(i).isChecked())) await boxes.nth(i).check();
  }
  await page.keyboard.press('Escape');
}

function pendingAsk(nodeId, overrides = {}) {
  return {
    nodeId,
    question: overrides.question || '先做哪一版？',
    options: overrides.options || [
      { id: 'simple', label: '简洁版', description: '更快交付' },
      { id: 'full', label: '完整版', description: '更全面' },
    ],
    allowMultiple: overrides.allowMultiple === true,
    allowFreeText: overrides.allowFreeText !== false,
    recommendedId: overrides.recommendedId ?? 'full',
    status: 'pending',
    requestedAt: new Date().toISOString(),
    expiresAt: '',
    timeoutMs: 0,
    onTimeout: 'cancel',
    decision: '',
    answer: null,
    answeredAt: '',
    answeredBy: '',
    reminderCount: 0,
  };
}

function seedAskRun(ready, { title, entries, taskState = 'RUNNING' }) {
  const tasks = entries.map((entry) => ({
    id: entry.nodeId,
    kind: 'ask_user',
    title: `向你提问：${entry.question}`,
    status: 'RUNNING',
    askUser: {
      question: entry.question,
      options: entry.options,
      allowMultiple: entry.allowMultiple === true,
      allowFreeText: entry.allowFreeText !== false,
      recommendedId: entry.recommendedId || '',
    },
    askUserState: 'pending',
    dependencies: [],
  }));
  const run = seedRun(ready.store, ready.dir, {
    title,
    prompt: title,
    state: taskState,
    graph: { tasks, ok: false },
  });
  ready.store.updateRun(run.id, { askUsers: entries });
  return run;
}

test('H1 计划卡：LLM 多节点计划卡（折叠人话理由/内联警告）+ 添加并向你提问 + 右栏可编辑', async (t) => {
  const ready = await boot(t, { settings: { planner: { llm: { enabled: 'auto', timeoutMs: 45000 } } } });
  ready.core.__plannerLlmCall = async () => ({
    ok: true,
    text: LLM_PLAN,
    usage: { tokens: 128, costUsd: 0.002, source: 'measured' },
    durationMs: 18,
  });
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await pickAllHarnesses(page);
  await page.fill('#prompt', '为我设计一份复习计划');
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
  await page.click('#send-btn');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 20_000 });

  const card = await page.evaluate(() => {
    const box = document.getElementById('plan-card');
    const settings = box?.querySelector('.plan-settings');
    return {
      text: box?.innerText || '',
      nodeCount: box?.querySelectorAll('.plan-node').length || 0,
      settingsCount: box?.querySelectorAll('.plan-settings').length || 0,
      settingsOpen: settings ? settings.hasAttribute('open') : null,
      summary: settings?.querySelector('summary')?.textContent || '',
      warnings: [...(box?.querySelectorAll('.plan-warning-inline') || [])].map((el) => el.textContent),
      modal: document.querySelectorAll('dialog[open]').length,
      hasV: /(?:^|\s)v\d+/i.test(box?.innerText || ''),
    };
  });
  assert.equal(card.nodeCount, 3, 'LLM 产出 3 个节点');
  assert.equal(card.modal, 0, '计划卡不是模态');
  assert.equal(card.hasV, false, '不显示版本号 vN');
  assert.equal(card.settingsCount, 1, '理由与说明只占一个默认折叠区');
  assert.equal(card.settingsOpen, false, '理由与说明默认折叠');
  assert.equal(card.summary, '理由与说明');
  assert.ok(
    card.warnings.some((w) => w.includes('时间只剩两周')),
    '警告内联人话显示',
  );
  assert.equal(card.text.includes('由规划执行者根据需求生成结构化计划'), false, '不暴露模板技术说明');
  // 展开理由：人话、无 JSON/内部 id
  await page.click('#plan-card .plan-settings summary');
  const rationale = await page.evaluate(() => {
    const box = document.querySelector('#plan-card .plan-settings');
    return box?.innerText || '';
  });
  assert.match(rationale, /把复习拆成梳理、安排和检查三步/);
  assert.equal(/[{}`]|n1|mod_/.test(rationale), false, '折叠理由不含 JSON/内部 id');

  // 右栏草稿图同步显示 3 个节点，无孤立节点
  await page.waitForSelector('.graph-node[data-node-id="n1"]', { timeout: 10_000 });
  assert.equal(await page.locator('.graph-node[data-node-id]').count(), 3);

  // 计划卡「+ 添加步骤 → 向你提问」人话小表单（无模态/无技术字段）
  await page.click('#plan-card [data-action="toggle-add"]');
  await page.waitForSelector('#plan-card [data-action="add-ask-user"]');
  await page.click('#plan-card [data-action="add-ask-user"]');
  await page.waitForSelector('#plan-card .plan-inline-panel [data-ask-field="question"]');
  const addPanel = await page.evaluate(() => {
    const panel = document.querySelector('#plan-card .plan-inline-panel');
    return {
      text: panel?.innerText || '',
      modal: document.querySelectorAll('dialog[open]').length,
      fields: [...(panel?.querySelectorAll('[data-ask-field]') || [])].map((el) => el.dataset.askField),
    };
  });
  assert.deepEqual(addPanel.fields.sort(), ['allowFreeText', 'allowMultiple', 'options', 'question']);
  assert.match(addPanel.text, /向你提问/);
  assert.equal(addPanel.modal, 0, '添加提问用小表单，不弹模态');
  assert.equal(/fullAccess|secret|harness/i.test(addPanel.text), false, '无技术字段');
  await page.fill('#plan-card .plan-inline-panel [data-ask-field="question"]', '先做哪一版？');
  await page.fill('#plan-card .plan-inline-panel [data-ask-field="options"]', '简洁版\n完整版');
  await page.click('#plan-card [data-action="submit-add-ask-user"]');
  await page.waitForFunction(() => document.querySelectorAll('#plan-card .plan-node').length === 4, null, {
    timeout: 10_000,
  });
  const askRow = page.locator('#plan-card .plan-node[data-kind="ask_user"]');
  assert.equal(await askRow.count(), 1);
  assert.match(await askRow.innerText(), /向你提问：先做哪一版？/);
  assert.equal(await askRow.locator('.plan-exec-select').count(), 0, '提问节点不显示执行者下拉');

  // 右栏检查器可编辑问句/选项/多选/补充文字，走同一 apply-patch 路径
  await askRow.locator('[data-action="select-node"]').click();
  await page.waitForSelector('#draft-inspector[data-node-id] [data-field="askQuestion"]', {
    timeout: 10_000,
  });
  const inspector = await page.evaluate(() => ({
    nodeId: document.getElementById('draft-inspector')?.dataset.nodeId || '',
    field: document.querySelector('#draft-inspector [data-field="askQuestion"]')?.value || '',
    options: document.querySelector('#draft-inspector [data-field="askOptionsText"]')?.value || '',
    flags: Boolean(
      document.querySelector('#draft-inspector [data-field="askAllowMultiple"]') &&
      document.querySelector('#draft-inspector [data-field="askAllowFreeText"]'),
    ),
  }));
  assert.match(inspector.nodeId, /^n\d+$|^ask/);
  assert.equal(inspector.field, '先做哪一版？');
  assert.equal(inspector.options, '简洁版\n完整版');
  assert.equal(inspector.flags, true);
  await page.fill('#draft-inspector [data-field="askQuestion"]', '先做哪一版？请补充');
  await page.selectOption('#draft-inspector [data-field="askAllowMultiple"]', 'true');
  await page.click('#draft-inspector [data-action="de-apply"]');
  await page.waitForFunction(
    () =>
      (document.querySelector('#plan-card .plan-node[data-kind="ask_user"]')?.innerText || '').includes(
        '请补充',
      ),
    null,
    { timeout: 10_000 },
  );
  const edited = await page.evaluate(() => ({
    question: document.querySelector('#draft-inspector [data-field="askQuestion"]')?.value || '',
    multi: document.querySelector('#draft-inspector [data-field="askAllowMultiple"]')?.value || '',
  }));
  assert.equal(edited.question, '先做哪一版？请补充');
  assert.equal(edited.multi, 'true');
  assert.deepEqual(errors, [], `页面不应有脚本错误：${errors.join('\n')}`);
});

test('H1 提问卡：线程内联单选/多选/自由输入/已答/刷新恢复/防连点/409 内联错误', async (t) => {
  const ready = await boot(t);
  const run = seedAskRun(ready, {
    title: '提问卡单选运行',
    entries: [pendingAsk('ask1', { question: '先做哪一版？', recommendedId: 'full' })],
  });
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await page.locator('#history-list .history', { hasText: '提问卡单选运行' }).first().click();
  await page.waitForSelector('#ask-user-cards .ask-user-card', { timeout: 10_000 });
  const cardInfo = await page.evaluate(() => {
    const box = document.getElementById('ask-user-cards');
    const card = box?.querySelector('.ask-user-card');
    return {
      live: box?.getAttribute('aria-live'),
      role: card?.getAttribute('role'),
      text: card?.innerText || '',
      modal: document.querySelectorAll('dialog[open]').length,
      options: [...(card?.querySelectorAll('.ask-option') || [])].map((b) => ({
        id: b.dataset.optionId,
        pressed: b.getAttribute('aria-pressed'),
      })),
      recommended: card?.querySelectorAll('.ask-recommended').length || 0,
      submitDisabled: card?.querySelector('.ask-submit')?.disabled,
      hasId: /ask1|run_/.test(card?.innerText || ''),
    };
  });
  assert.equal(cardInfo.live, 'polite');
  assert.equal(cardInfo.role, 'group');
  assert.equal(cardInfo.modal, 0, '提问卡内联非模态');
  assert.match(cardInfo.text, /先做哪一版？/);
  assert.equal(cardInfo.recommended, 1, '推荐项克制标注一次');
  assert.deepEqual(cardInfo.options, [
    { id: 'simple', pressed: 'false' },
    { id: 'full', pressed: 'false' },
  ]);
  assert.equal(cardInfo.submitDisabled, true, '未选择未输入时禁用提交');
  assert.equal(cardInfo.hasId, false, '不显示节点 id / run id');
  // 单选：点简洁版再点完整版，只保留一个
  await page.click('#ask-user-cards .ask-option[data-option-id="simple"]');
  await page.click('#ask-user-cards .ask-option[data-option-id="full"]');
  const pressed = await page.evaluate(() =>
    [...document.querySelectorAll('#ask-user-cards .ask-option')].map((b) => [
      b.dataset.optionId,
      b.getAttribute('aria-pressed'),
    ]),
  );
  assert.deepEqual(pressed, [
    ['simple', 'false'],
    ['full', 'true'],
  ]);
  await page.fill('#ask-user-cards .ask-free-input', '尽量今天完成');

  // 防连点：拦截延迟返回；在途期间按钮禁用且只发一次
  let answerCalls = 0;
  await page.route(`**/api/runs/${run.id}/ask-user/ask1/answer`, async (route) => {
    answerCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 160));
    await route.continue();
  });
  await page.click('#ask-user-cards [data-action="ask-submit"]');
  await page.waitForFunction(() => document.querySelector('#ask-user-cards .ask-submit')?.disabled === true);
  await page.locator('#ask-user-cards .ask-submit').evaluate((el) => el.click());
  await page.waitForFunction(
    () => document.querySelector('#ask-user-cards .ask-user-card')?.dataset.status === 'answered',
    null,
    { timeout: 5000 },
  );
  assert.equal(answerCalls, 1, '防连点只提交一次');
  const answeredText = await page.locator('#ask-user-cards .ask-user-card').innerText();
  assert.match(answeredText, /已回答/);
  assert.match(answeredText, /你选了：完整版/);
  assert.match(answeredText, /补充：尽量今天完成/);
  assert.equal(await page.locator('#ask-user-cards .ask-submit').count(), 0, '已答后不再显示提交');
  // 任务行等待态：提问节点不是执行步骤，不能显示“已工作 0 秒 · 正在执行”
  const rowText = await page.evaluate(() => document.getElementById('run-tasks')?.textContent || '');
  assert.match(rowText, /正在等待你的回答/, '提问任务行应说明在等用户回答');
  assert.equal(/已工作 0 秒|正在执行/.test(rowText), false, '等待中不显示正在执行');
  assert.equal(ready.calls.askUser.length, 1);
  assert.deepEqual(ready.calls.askUser[0].selected, ['full']);
  assert.equal(ready.calls.askUser[0].freeText, '尽量今天完成');
  await page.unroute(`**/api/runs/${run.id}/ask-user/ask1/answer`);

  // 刷新恢复已答结果
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#window:not([hidden])', { timeout: 10_000 });
  await page.locator('#history-list .history', { hasText: '提问卡单选运行' }).first().click();
  await page.waitForSelector('#ask-user-cards .ask-user-card[data-status="answered"]', { timeout: 10_000 });
  assert.match(await page.locator('#ask-user-cards .ask-user-card').innerText(), /你选了：完整版/);

  // 多选 + 自由输入 + 已答结果
  const multiRun = seedAskRun(ready, {
    title: '提问卡多选运行',
    entries: [
      pendingAsk('ask2', {
        question: '想包含哪些内容？',
        allowMultiple: true,
        allowFreeText: true,
        recommendedId: 'simple',
        options: [
          { id: 'simple', label: '基础题' },
          { id: 'full', label: '拔高题' },
          { id: 'mock', label: '模拟卷' },
        ],
      }),
    ],
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#window:not([hidden])', { timeout: 10_000 });
  await page.locator('#history-list .history', { hasText: '提问卡多选运行' }).first().click();
  await page.waitForSelector('#ask-user-cards .ask-user-card[data-status="pending"]', { timeout: 10_000 });
  await page.click('#ask-user-cards .ask-option[data-option-id="simple"]');
  await page.click('#ask-user-cards .ask-option[data-option-id="mock"]');
  const multiPressed = await page.evaluate(() =>
    [...document.querySelectorAll('#ask-user-cards .ask-option[aria-pressed="true"]')].map(
      (b) => b.dataset.optionId,
    ),
  );
  assert.deepEqual(multiPressed, ['simple', 'mock'], '多选可保留多项');
  await page.fill('#ask-user-cards .ask-free-input', '再加错题本');
  await page.click('#ask-user-cards [data-action="ask-submit"]');
  await page.waitForFunction(
    () => document.querySelector('#ask-user-cards .ask-user-card')?.dataset.status === 'answered',
    null,
    { timeout: 5000 },
  );
  const multiText = await page.locator('#ask-user-cards .ask-user-card').innerText();
  assert.match(multiText, /基础题、模拟卷/);
  assert.match(multiText, /再加错题本/);
  const multiCall = ready.calls.askUser.find((c) => c.runId === multiRun.id);
  assert.deepEqual(multiCall.selected, ['simple', 'mock']);

  // 409 内联错误：不发模态，卡片内显示并刷新
  const errorRun = seedAskRun(ready, {
    title: '提问卡冲突运行',
    entries: [pendingAsk('ask3', { question: '冲突问题？', recommendedId: '' })],
  });
  await page.route(`**/api/runs/${errorRun.id}/ask-user/ask3/answer`, async (route) => {
    await route.fulfill({
      status: 409,
      contentType: 'application/json',
      headers: { Authorization: '' },
      body: JSON.stringify({ error: '这个问题已经回答过了', code: 'ask_user_already_answered' }),
    });
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#window:not([hidden])', { timeout: 10_000 });
  await page.locator('#history-list .history', { hasText: '提问卡冲突运行' }).first().click();
  await page.waitForSelector('#ask-user-cards .ask-user-card[data-status="pending"]', { timeout: 10_000 });
  await page.click('#ask-user-cards .ask-option[data-option-id="simple"]');
  await page.click('#ask-user-cards [data-action="ask-submit"]');
  await page.waitForSelector('#ask-user-cards .ask-error', { timeout: 5000 });
  assert.match(await page.locator('#ask-user-cards .ask-error').innerText(), /已经回答过/);
  assert.equal(await page.locator('dialog[open]').count(), 0, '错误也内联显示');
  await page.unroute(`**/api/runs/${errorRun.id}/ask-user/ask3/answer`);
  assert.deepEqual(errors, [], `页面不应有脚本错误：${errors.join('\n')}`);
});

test('H1 收件箱：ask_user 问题条目、去回答定位、单选快捷选项、回答后同步清除', async (t) => {
  const ready = await boot(t);
  const quickRun = seedAskRun(ready, {
    title: '收件箱快捷回答运行',
    entries: [pendingAsk('ask1', { question: '收件箱快捷问题？' })],
  });
  const locateRun = seedAskRun(ready, {
    title: '收件箱定位回答运行',
    entries: [pendingAsk('ask2', { question: '收件箱定位问题？' })],
  });
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  const inbox = await apiJson(ready, 'GET', '/api/inbox');
  assert.equal(inbox.status, 200);
  const askItems = inbox.body.items.filter((item) => item.kind === 'ask_user');
  assert.equal(askItems.length, 2, `应派生 2 条提问收件箱项：${JSON.stringify(inbox.body.items)}`);
  assert.ok(askItems.some((item) => item.summary.includes('收件箱快捷问题？')));
  assert.equal(inbox.body.countsByKind.ask_user, 2);

  await page.click('#rail-inbox');
  await page.waitForSelector('#inbox-panel:not([hidden])');
  await page.waitForSelector('.inbox-item[data-kind="ask_user"]', { timeout: 10_000 });
  const itemInfo = await page.evaluate(() => {
    const item = document.querySelector('.inbox-item[data-kind="ask_user"]');
    return {
      text: item?.innerText || '',
      label: item?.querySelector('.inbox-kind-label')?.textContent || '',
      action: item?.querySelector('[data-action="inbox-resolve"]')?.textContent || '',
      quick: [...(item?.querySelectorAll('.inbox-ask-option') || [])].map((b) => b.textContent),
    };
  });
  assert.equal(itemInfo.label, '需要你回答');
  assert.equal(itemInfo.action, '去回答');
  assert.ok(itemInfo.quick.includes('简洁版') && itemInfo.quick.includes('完整版'), '单选问题有快捷选项');

  // 点快捷选项回答 → 收件箱条目清除
  const quickItem = page.locator(`.inbox-item[data-id="ask_user:${quickRun.id}:ask1"]`);
  await quickItem.locator('.inbox-ask-option', { hasText: '简洁版' }).click();
  await page.waitForFunction(
    (id) => !document.querySelector(`.inbox-item[data-id="${id}"]`),
    `ask_user:${quickRun.id}:ask1`,
    { timeout: 10_000 },
  );
  assert.equal(
    ready.calls.askUser.some((c) => c.runId === quickRun.id && c.selected.includes('simple')),
    true,
    '收件箱快捷选项直接提交了回答',
  );
  const afterQuick = ready.store.get(quickRun.id);
  assert.equal(afterQuick.askUsers[0].status, 'answered');
  const count = await apiJson(ready, 'GET', '/api/inbox/count');
  assert.equal(count.body.countsByKind.ask_user, 1);

  // 「去回答」定位到线程提问卡
  const locateItem = page.locator(`.inbox-item[data-id="ask_user:${locateRun.id}:ask2"]`);
  await locateItem.locator('[data-action="inbox-resolve"]').click();
  await page.waitForSelector('#ask-user-cards .ask-user-card[data-node-id="ask2"]', { timeout: 10_000 });
  assert.match(await page.locator('#ask-user-cards .ask-user-card').innerText(), /收件箱定位问题？/);
  assert.equal(await page.locator('#inbox-panel').isVisible(), false, '定位后关闭收件箱抽屉');
  assert.deepEqual(errors, [], `页面不应有脚本错误：${errors.join('\n')}`);
});

test('H1 活动行：思考/命令截断脱敏/文件/等待/降级/完成隐藏/计时停止/不刷日志', async (t) => {
  const ready = await boot(t);
  const run = seedRun(ready.store, ready.dir, {
    title: '活动行运行',
    prompt: '活动行运行',
    state: 'RUNNING',
  });
  const step1 = ready.store.addStep(run.id, {
    harnessId: 'workbuddy',
    name: 'WorkBuddy',
    label: '活跃步骤',
    taskId: 't1',
  });
  ready.store.updateStep(run.id, step1.id, {
    state: 'RUNNING',
    startedAt: new Date(Date.now() - 5000).toISOString(),
  });
  ready.store.updateStep(run.id, step1.id, {
    activity: {
      kind: 'thinking',
      startedAt: new Date(Date.now() - 5000).toISOString(),
      thoughtStartedAt: new Date(Date.now() - 5000).toISOString(),
    },
  });
  const step2 = ready.store.addStep(run.id, {
    harnessId: 'dsh',
    name: 'DeepSeek Harness',
    label: '降级步骤',
    taskId: 't2',
  });
  ready.store.updateStep(run.id, step2.id, {
    state: 'RUNNING',
    startedAt: new Date(Date.now() - 4000).toISOString(),
  });
  const step3 = ready.store.addStep(run.id, {
    harnessId: 'workbuddy',
    name: 'WorkBuddy',
    label: '排队步骤',
    taskId: 't3',
  });
  ready.store.updateStep(run.id, step3.id, { state: 'QUEUED', waitingOn: 'slot' });
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  const reqs = [];
  page.on('request', (req) => {
    if (req.url().includes('/api/')) reqs.push(req.url());
  });
  await page.locator('#history-list .history', { hasText: '活动行运行' }).first().click();
  await page.waitForSelector('.channel .ch-activity:not([hidden])', { timeout: 10_000 });
  const initial = await page.evaluate(() => {
    const acts = [...document.querySelectorAll('.channel .ch-activity')];
    const lives = [...document.querySelectorAll('.channel .ch-activity-live')];
    return {
      texts: acts.map((el) => el.textContent),
      kinds: acts.map((el) => el.dataset.kind),
      ariaHidden: acts.map((el) => el.getAttribute('aria-hidden')),
      live: lives.map((el) => el.getAttribute('aria-live')),
      role: lives.map((el) => el.getAttribute('role')),
      modal: document.querySelectorAll('dialog[open]').length,
    };
  });
  assert.equal(initial.modal, 0);
  assert.ok(
    initial.ariaHidden.every((v) => v === 'true'),
    '视觉行不直接进朗读区',
  );
  assert.ok(
    initial.live.every((v) => v === 'polite'),
    '离散动作区 aria-live=polite',
  );
  assert.ok(initial.role.every((v) => v === 'status'));
  assert.ok(
    initial.texts.some((text) => /已思考 \d+ 秒/.test(text)),
    `思考行：${JSON.stringify(initial.texts)}`,
  );
  assert.ok(
    initial.texts.some((text) => /已工作 \d+ 秒 · 正在执行/.test(text)),
    `无细粒度事件降级为正在执行：${JSON.stringify(initial.texts)}`,
  );
  assert.ok(
    initial.texts.some((text) => /已等待 \d+ 秒 · 等待全局并发槽/.test(text)),
    `排队说明等什么：${JSON.stringify(initial.texts)}`,
  );

  // 命令：截断 ≤60 字、密钥脱敏、家目录缩成 ~；不把原始命令铺到正文
  const fakeKey = `sk_live_${'c'.repeat(24)}`;
  ready.store.recordActivity(run.id, step1.id, {
    type: 'tool_start',
    name: 'Bash',
    kind: 'command',
    detail: `Get-Content C:\\Users\\Alice\\notes\\very-long-report-name.txt ${fakeKey} ${'x'.repeat(100)}`,
  });
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('.channel .ch-activity')].some((el) =>
        /已工作 \d+ 秒 · 已运行 1 条命令 · Get-Content/.test(el.textContent || ''),
      ),
    null,
    { timeout: 10_000 },
  );
  const commandLine = await page.evaluate(() => {
    const el = [...document.querySelectorAll('.channel .ch-activity')].find((x) =>
      /已运行 1 条命令/.test(x.textContent || ''),
    );
    return { text: el?.textContent || '', kind: el?.dataset.kind || '' };
  });
  assert.equal(commandLine.kind, 'command');
  assert.equal(commandLine.text.includes(fakeKey), false, '活动行不泄露密钥');
  assert.equal(commandLine.text.includes('Alice'), false, '家目录缩成 ~');
  assert.ok(commandLine.text.includes('~'), '显示 ~ 路径');
  assert.ok(commandLine.text.length <= 110, `命令摘要截断（≤60 字摘要），实际：${commandLine.text.length}`);
  const bodyText = await page.locator('.channel .ch-body').first().innerText();
  assert.equal(bodyText.includes(fakeKey), false, '正文不铺原始日志/命令');

  // 文件读写
  ready.store.recordActivity(run.id, step1.id, {
    type: 'tool_start',
    name: 'Read',
    kind: 'file_read',
    detail: 'src/app.js',
  });
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('.channel .ch-activity')].some((el) =>
        /正在读取文件 src\/app\.js/.test(el.textContent || ''),
      ),
    null,
    { timeout: 10_000 },
  );
  // 等待审批
  ready.store.recordActivity(run.id, step1.id, { type: 'waiting', reason: 'approval' });
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('.channel .ch-activity')].some((el) =>
        /正在等待审批/.test(el.textContent || ''),
      ),
    null,
    { timeout: 10_000 },
  );
  // 结束工具 → 正在执行
  ready.store.recordActivity(run.id, step1.id, { type: 'tool_end' });
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('.channel .ch-activity')].some(
        (el) => el.dataset.kind === 'running' && /正在执行/.test(el.textContent || ''),
      ),
    null,
    { timeout: 10_000 },
  );

  // 计时每秒本地更新（不需要请求风暴）；完成后计时停止、活动行隐藏
  const reqBefore = reqs.length;
  const textsBefore = await page.evaluate(() =>
    [...document.querySelectorAll('.channel .ch-activity')]
      .filter((el) => !el.hidden)
      .map((el) => el.textContent),
  );
  const liveBefore = await page.evaluate(() =>
    [...document.querySelectorAll('.channel .ch-activity-live')].map((el) => el.textContent),
  );
  await page.waitForFunction(
    (before) => {
      const now = [...document.querySelectorAll('.channel .ch-activity')]
        .filter((el) => !el.hidden)
        .map((el) => el.textContent)
        .join('|');
      return now !== before;
    },
    textsBefore.join('|'),
    { timeout: 5000 },
  );
  const liveAfter = await page.evaluate(() =>
    [...document.querySelectorAll('.channel .ch-activity-live')].map((el) => el.textContent),
  );
  assert.deepEqual(liveAfter, liveBefore, '纯秒数跳变不更新 aria-live，避免朗诵风暴');
  assert.ok(
    reqs.length - reqBefore <= 3,
    `本地计时不应产生请求风暴，实际新增 ${reqs.length - reqBefore} 个 /api 请求`,
  );

  ready.store.updateStep(run.id, step1.id, {
    state: 'COMPLETED',
    durationMs: 9000,
    endedAt: new Date().toISOString(),
  });
  ready.store.updateStep(run.id, step2.id, {
    state: 'COMPLETED',
    durationMs: 3000,
    endedAt: new Date().toISOString(),
  });
  ready.store.updateStep(run.id, step3.id, { state: 'CANCELLED', endedAt: new Date().toISOString() });
  ready.store.finishRun(run.id, 'COMPLETED', '', 'ok');
  await page.waitForFunction(
    () => [...document.querySelectorAll('.channel .ch-activity')].every((el) => el.hidden === true),
    null,
    { timeout: 10_000 },
  );
  const doneText = await page.locator('.channel').first().innerText();
  assert.equal(/已思考|已运行|正在执行/.test(doneText), false, '完成后任务/通道卡收起活动行');
  await page.waitForTimeout(1200);
  const stillHidden = await page.evaluate(() =>
    [...document.querySelectorAll('.channel .ch-activity')].every(
      (el) => el.hidden === true && !el.textContent,
    ),
  );
  assert.equal(stillHidden, true, '完成后计时停止、活动行保持收起');
  assert.deepEqual(errors, [], `页面不应有脚本错误：${errors.join('\n')}`);
});
