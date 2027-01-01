/**
 * 批次 6B E2E：运行中「插话（下一步生效）」入口——
 * 默认折叠 → 提交排队 → 状态与队列展示 → 已应用状态 → 390 不溢出 → 终态隐藏、无控制台错误。
 * 全程受控假运行，不消耗真实 Harness 额度。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { boot, openPage, seedRun } from './f3-helpers.mjs';

const HARNESSES = ['workbuddy', 'dsh'];

function seedRunningRun(ready, { title = '正在运行：插话场景' } = {}) {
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
  ready.store.updateRun(run.id, { state: 'RUNNING', startedAt: new Date().toISOString() });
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
    durationMs: 900,
    output: '素材完成',
  });
  const s2 = ready.store.addStep(run.id, {
    harnessId: 'workbuddy',
    name: 'WorkBuddy',
    monogram: 'WB',
    label: '写长篇报告',
    taskId: 't2',
  });
  ready.store.updateStep(run.id, s2.id, { state: 'RUNNING', startedAt: new Date().toISOString() });
  return { run, runningStepId: s2.id };
}

function installSteerMock(ready) {
  ready.core.orchestrator.queueSteer = (runId, input = {}) => {
    const run = ready.store.get(runId);
    if (!run) throw new Error('run missing');
    const target = typeof input.target === 'string' && input.target.trim() ? input.target.trim() : 'run';
    const text = String(input.text || '')
      .trim()
      .slice(0, 2000);
    const entry = {
      id: `steer_e2e_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      at: new Date().toISOString(),
      target,
      text,
      status: 'queued',
    };
    const steerLog = [...(Array.isArray(run.steerLog) ? run.steerLog : []), entry].slice(-20);
    ready.store.updateRun(runId, { steerLog });
    const latest = ready.store.get(runId);
    return { run: latest, steer: entry, steerLog: latest.steerLog };
  };
}

test('6B 受控插话 UI：默认折叠、提交排队、状态展示、390 不溢出、终态隐藏', async (t) => {
  const ready = await boot(t, { settings: { planner: { llm: { enabled: 'off' } } } });
  installSteerMock(ready);
  // 夹具里没有真实知识空间；给空知识快照避免与本功能无关的 404 噪声。
  ready.core.orchestrator.knowledgeOf = () => ({ entries: [], counts: { total: 0 } });
  const { run, runningStepId } = seedRunningRun(ready);
  const doneSeed = seedRun(ready.store, ready.dir, {
    title: '已结束的运行',
    prompt: '已结束的运行',
    graph: {
      tasks: [{ id: 'done', title: '已完成', status: 'COMPLETED', assignedHarness: 'workbuddy' }],
      nodeMap: {},
      ok: true,
    },
  });
  ready.store.finishRun(doneSeed.id, 'COMPLETED', '', 'ok');

  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  const consoleErrors = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });

  await page.locator('#history-list .history', { hasText: '正在运行：插话场景' }).first().click();
  await page.waitForSelector('#stop-btn:not([hidden])', { timeout: 10_000 });
  await page.waitForSelector('#steer-box:not([hidden])', { timeout: 10_000 });

  const collapsed = await page.evaluate(() => {
    const box = document.getElementById('steer-box');
    return {
      open: box?.open === true,
      line: box?.querySelector('.steer-box-line')?.innerText || '',
    };
  });
  assert.equal(collapsed.open, false, '插话入口默认折叠');
  assert.match(collapsed.line, /插话（下一步生效）/);

  await page.click('#steer-box .steer-box-line');
  await page.waitForSelector('#steer-form', { state: 'visible', timeout: 5_000 });
  const expanded = await page.evaluate(() => {
    const box = document.getElementById('steer-box');
    const options = [...(document.getElementById('steer-target')?.options || [])].map((item) => ({
      value: item.value,
      label: item.textContent || '',
    }));
    return {
      open: box?.open === true,
      note: box?.querySelector('.steer-box-note')?.textContent || '',
      options,
      placeholder: document.getElementById('steer-text')?.placeholder || '',
    };
  });
  assert.equal(expanded.open, true);
  assert.match(expanded.note, /只在下一步开始时生效，不会打断当前步骤/);
  assert.match(expanded.placeholder, /最多 2000 字/);
  assert.ok(
    expanded.options.some((item) => item.value === 'run' && /接下来的步骤/.test(item.label)),
    '默认目标为接下来的步骤',
  );
  assert.ok(
    expanded.options.some((item) => item.value === 't3' && /校对/.test(item.label)),
    '未开始的节点可作为目标',
  );
  assert.equal(
    expanded.options.some((item) => item.value === 't2' || item.value === 't1'),
    false,
    `已运行/已完成的节点不出现在可选目标里 ${JSON.stringify(expanded.options)}`,
  );

  await page.fill('#steer-text', '下一步请用表格输出');
  await page.click('#steer-submit');
  await page.waitForSelector('#steer-list .steer-item', { timeout: 10_000 });
  const queued = await page.evaluate(() => {
    const box = document.getElementById('steer-box');
    const item = box?.querySelector('.steer-item');
    return {
      meta: document.getElementById('steer-meta')?.textContent || '',
      status: document.getElementById('steer-status')?.textContent || '',
      itemStatus: item?.querySelector('.steer-item-status')?.textContent || '',
      itemTarget: item?.querySelector('.steer-item-target')?.textContent || '',
      itemText: item?.querySelector('.steer-item-text')?.textContent || '',
      inputValue: document.getElementById('steer-text')?.value || '',
    };
  });
  assert.match(queued.meta, /排队 1 条/);
  assert.match(queued.status, /已排队，将在下一步开始时生效/);
  assert.equal(queued.itemStatus, '排队中');
  assert.equal(queued.itemTarget, '接下来的步骤');
  assert.equal(queued.itemText, '下一步请用表格输出');
  assert.equal(queued.inputValue, '', '提交成功后清空输入框');

  const stored = ready.store.get(run.id).steerLog || [];
  assert.equal(stored.length, 1);
  assert.equal(stored[0].status, 'queued');

  // 模拟服务端在下一步检查点应用：SSE 推送后列表状态变为已应用
  ready.store.updateRun(run.id, {
    steerLog: stored.map((item) => ({
      ...item,
      status: 'applied',
      appliedAt: new Date().toISOString(),
      appliedStepId: runningStepId,
    })),
  });
  await page.waitForFunction(
    () => (document.getElementById('steer-meta')?.textContent || '').includes('已应用 1 条'),
    null,
    { timeout: 10_000 },
  );
  const appliedState = await page.evaluate(() => ({
    itemStatus: document.querySelector('#steer-list .steer-item .steer-item-status')?.textContent || '',
  }));
  assert.equal(appliedState.itemStatus, '已应用');

  // 390 窄屏：入口与表单不横向溢出
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  const narrow = await page.evaluate(() => {
    const box = document.getElementById('steer-box');
    const submit = document.getElementById('steer-submit');
    const input = document.getElementById('steer-text');
    return {
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      boxRight: box?.getBoundingClientRect().right || 0,
      inputRight: input?.getBoundingClientRect().right || 0,
      submitRight: submit?.getBoundingClientRect().right || 0,
      viewport: window.innerWidth,
    };
  });
  assert.ok(narrow.overflow <= 1, `390 不应横向溢出（${narrow.overflow}px）`);
  assert.ok(narrow.boxRight <= narrow.viewport + 1, '插话入口在 390 视口内');
  assert.ok(narrow.inputRight <= narrow.viewport + 1, '输入框在 390 视口内');
  assert.ok(narrow.submitRight <= narrow.viewport + 1, '提交按钮在 390 视口内');

  // 终态运行：插话入口隐藏
  await page.setViewportSize({ width: 1360, height: 900 });
  await page.evaluate(() => {
    const button = [...document.querySelectorAll('#history-list .history')].find(
      (item) =>
        (item.textContent || '').includes('已结束的运行') || (item.title || '').includes('已结束的运行'),
    );
    button?.click();
  });
  await page.waitForFunction(
    () => (document.getElementById('run-title')?.textContent || '').includes('已结束的运行'),
    null,
    { timeout: 8_000 },
  );
  const terminalState = await page.evaluate(() => {
    const box = document.getElementById('steer-box');
    return { hidden: box?.hidden === true, rects: box?.getClientRects().length || 0 };
  });
  assert.equal(terminalState.hidden, true, '终态运行隐藏插话入口');
  assert.equal(terminalState.rects, 0);

  assert.deepEqual(errors, [], '页面不应有未捕获异常');
  assert.deepEqual(consoleErrors, [], '页面不应有控制台错误');
});
