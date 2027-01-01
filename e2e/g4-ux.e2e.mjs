/* G4 E2E：规划阶段/取消/回退提示、简单只读单栏运行、API Key 清除与换 host、工作目录清单/toast/输入框、
   引导卡与设置布局、计划卡长描述展开与 390 操作可见。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { boot, openPage, seedRun } from './f3-helpers.mjs';
import { normalizeTemplate } from '../src/workflows/schema.js';

async function pickAllHarnesses(page) {
  const btn = page.locator('#harness-picker-btn');
  if (!(await btn.count())) return;
  await btn.click();
  await page.waitForSelector('#harness-popover:not([hidden])', { timeout: 10_000 });
  const boxes = page.locator('#harness-list .harness input[type="checkbox"]');
  for (let i = 0; i < (await boxes.count()); i += 1) {
    if (!(await boxes.nth(i).isChecked())) await boxes.nth(i).check();
  }
  await page.keyboard.press('Escape');
  await page.waitForSelector('#harness-popover', { state: 'hidden' });
}

async function sendPrompt(page, text) {
  await page.fill('#prompt', text);
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled, null, {
    timeout: 5000,
  });
  await page.click('#send-btn');
}

function closeServer(server) {
  return new Promise((resolve) => {
    try {
      server.closeAllConnections?.();
    } catch {
      /* ignore */
    }
    server.close(() => resolve());
  });
}

function listenMock(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({ server, port, origin: `http://127.0.0.1:${port}` });
    });
  });
}

function attachPlannerSecret(ready) {
  const secret = { key: '' };
  ready.core.config.setSecret = (key, value) => {
    if (key !== 'ICOLINK_PLANNER_API_KEY') return null;
    secret.key = typeof value === 'string' ? value.trim() : '';
    return { key, configured: Boolean(secret.key) };
  };
  ready.core.config.plannerApiKey = () => secret.key;
  ready.core.config.secretsSummary = () => ({ ICOLINK_PLANNER_API_KEY: Boolean(secret.key) });
  return secret;
}

function planNodes(count = 5, longDesc = '') {
  return Array.from({ length: count }, (_, index) => ({
    id: `n${index + 1}`,
    kind: 'agent',
    title:
      ['梳理现有功能与痛点', '设计优化方案', '拆分实施任务', '独立复核风险', '整理交付说明'][index] ||
      `第${index + 1}步`,
    description:
      index === 0 && longDesc
        ? longDesc
        : `围绕软件优化目标完成第 ${index + 1} 项具体工作，说明交付结果与验收点。`,
    assignedHarness: ['workbuddy', 'dsh'][index % 2],
    dependencies: index === 0 ? [] : [`n${index}`],
  }));
}

test('G4.1 规划阶段状态/取消/不残留草稿/重发不重复，回退提示显示实际类别人话', async (t) => {
  const ready = await boot(t, {
    settings: {
      planner: { llm: { enabled: 'auto', timeoutMs: 45000 } },
      simpleAutoRun: false,
      onboarding: { plannerDone: true },
    },
  });
  ready.core.__plannerClassifierCall = async () => ({
    ok: true,
    text: '{"level":"complex","reason":"复杂任务"}',
  });
  let sawSignal = false;
  ready.core.__plannerLlmCall = (args) => {
    sawSignal = Boolean(args.signal);
    return new Promise((resolve) => {
      args.signal?.addEventListener('abort', () => resolve({ ok: false, code: 'cancelled' }));
      // 等测试点击取消后再结束；不自动 resolve 成功。
    });
  };
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await pickAllHarnesses(page);
  await sendPrompt(page, '优化软件');
  await page.waitForFunction(
    () => document.getElementById('plan-card')?.dataset.phase === 'submitting',
    null,
    { timeout: 8000 },
  );
  const stage1 = await page.evaluate(() => ({
    text: document.getElementById('plan-card')?.innerText || '',
    send: document.getElementById('send-label')?.textContent || '',
  }));
  assert.match(stage1.text, /正在理解你的需求/);
  assert.equal(stage1.send, '取消规划', '规划中发送位切换为取消');
  await page.waitForFunction(
    () => (document.getElementById('plan-card')?.innerText || '').includes('正在规划步骤'),
    null,
    { timeout: 5000 },
  );
  assert.equal(sawSignal, true, '前端把取消信号传给请求');
  await page.click('#send-btn');
  await page.waitForFunction(
    () => document.getElementById('plan-card')?.dataset.phase === 'cancelled',
    null,
    { timeout: 8000 },
  );
  const cancelled = await page.evaluate(() => ({
    text: document.getElementById('plan-card')?.innerText || '',
    send: document.getElementById('send-label')?.textContent || '',
    prompt: document.getElementById('prompt')?.value || '',
    confirm: Boolean(document.querySelector('#plan-card [data-action="confirm-run"]')),
  }));
  assert.match(cancelled.text, /已取消规划/);
  assert.equal(cancelled.send, '发送');
  assert.equal(cancelled.prompt, '优化软件', '取消后输入保留，可直接重发');
  assert.equal(cancelled.confirm, false);
  assert.equal(ready.core.drafts?.list?.().length || 0, 0, '取消不落半写草稿');
  assert.equal(ready.core.threads?.list?.().length || 0, 0, '取消不建线程');
  assert.equal(ready.store.list().length, 0, '取消不产生运行');

  // 取消后重新发送：只生成一份草稿，不重复
  ready.core.__plannerLlmCall = async () => ({
    ok: true,
    text: JSON.stringify({
      title: '软件优化方案设计',
      summary: '三步推进',
      rationale: '先梳理再设计并复核。',
      nodes: planNodes(3),
    }),
  });
  await page.click('#send-btn');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 15_000 });
  assert.equal(ready.core.drafts?.list?.().length || 0, 1, '重发只生成一份草稿');
  assert.equal(ready.core.threads?.list?.().length || 0, 1);
  assert.equal(ready.store.list().length, 0, '规划不自动产生 run');

  // 回退提示按实际失败类别显示人话（鉴权失败），不泄露技术码/正文
  await page.evaluate(() => document.getElementById('new-session-item')?.click());
  await page.waitForTimeout(200);
  await pickAllHarnesses(page);
  ready.core.__plannerLlmCall = async () => ({
    ok: false,
    code: 'unauthorized',
    message: 'bad key technical body',
  });
  await sendPrompt(page, '重构登录模块并修复发布脚本');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 15_000 });
  const fallback = await page.evaluate(() => {
    const box = document.getElementById('plan-card');
    return {
      warning: box.querySelector('.plan-warning-inline')?.textContent || '',
      full: box.innerText || '',
      count: box.querySelectorAll('.plan-node').length,
      actions: [...box.querySelectorAll('.plan-warning-actions button')].map((b) => b.textContent),
    };
  });
  assert.match(fallback.warning, /鉴权/);
  assert.match(fallback.warning, /通用多步/);
  assert.equal(fallback.warning.includes('unauthorized'), false);
  assert.equal(fallback.full.includes('bad key technical body'), false);
  assert.ok(fallback.count >= 2 && fallback.count <= 8);
  assert.deepEqual(fallback.actions, ['重试规划', '去设置规划模型']);
  assert.deepEqual(errors, [], `页面不应有未捕获异常：${errors.join('\n')}`);
});

test('G4.2 简单只读直跑：无计划卡/无右栏工作流/无技术工具条，结果正文可见且状态一致；复杂任务保留右栏', async (t) => {
  const ready = await boot(t, {
    settings: {
      planner: { llm: { enabled: 'auto', timeoutMs: 45000 } },
      simpleAutoRun: true,
      onboarding: { plannerDone: true },
    },
  });
  ready.core.__plannerClassifierCall = async (args) => ({
    ok: true,
    text: String(args?.user || '').includes('优化软件')
      ? '{"level":"simple","reason":"故意误判"}'
      : '{"level":"simple","reason":"纯问答"}',
  });
  ready.core.__plannerLlmCall = async () => ({
    ok: true,
    text: JSON.stringify({
      title: '软件优化方案设计',
      summary: '三步推进',
      rationale: '先梳理再设计并复核。',
      nodes: planNodes(5),
    }),
  });
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await pickAllHarnesses(page);
  await sendPrompt(page, '解释什么是递归');
  await page.waitForFunction(() => document.body.classList.contains('is-simple-run'), null, {
    timeout: 15_000,
  });
  await page.waitForFunction(
    () => {
      const out = document.querySelector('#channels .ch-output');
      return out && (out.innerText || '').trim().length > 0 && !out.classList.contains('is-placeholder');
    },
    null,
    { timeout: 15_000 },
  );
  await page.waitForFunction(
    () => (document.getElementById('run-subtitle')?.textContent || '').includes('已完成'),
    null,
    { timeout: 10_000 },
  );
  const simple = await page.evaluate(() => {
    const vis = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      const style = getComputedStyle(el);
      return (
        !el.hidden &&
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        el.getClientRects().length > 0
      );
    };
    const out = document.querySelector('#channels .ch-output');
    const status = document.querySelector('#channels .channel .status');
    return {
      bodyText: document.body.innerText || '',
      planConfirm: document.querySelectorAll('#plan-card [data-action="confirm-run"]').length,
      graphVisible: vis('#graph-pane'),
      splitterVisible: vis('#workbench-splitter'),
      toggleVisible: vis('#wb-toggle-canvas'),
      resultToolsVisible: vis('#run-result-actions'),
      evidenceVisible: vis('#evidence-btn'),
      workspaceVisible: vis('#workspace-btn'),
      boardVisible: vis('#board-btn'),
      overviewVisible: vis('#run-overview'),
      channelsVisible: vis('#channels'),
      output: (out?.innerText || '').trim(),
      subtitle: document.getElementById('run-subtitle')?.textContent || '',
      channelStatus: status?.textContent || '',
      runTitle: document.getElementById('run-title')?.textContent || '',
      promptVisible: vis('#prompt'),
      simpleClass: document.body.classList.contains('is-simple-run'),
      hasWfCanvas: Boolean(document.querySelector('#graph-canvas .graph-node')),
    };
  });
  assert.equal(simple.planConfirm, 0);
  assert.equal(simple.simpleClass, true);
  assert.equal(simple.graphVisible, false, '简单运行隐藏右栏工作流画布');
  assert.equal(simple.splitterVisible, false);
  assert.equal(simple.toggleVisible, false, '隐藏画布开关');
  assert.equal(simple.resultToolsVisible, false, '隐藏证据/运行工作空间/黑板等工具');
  assert.equal(simple.evidenceVisible, false);
  assert.equal(simple.workspaceVisible, false);
  assert.equal(simple.boardVisible, false);
  assert.equal(simple.overviewVisible, false, '简单运行不显示技术概况');
  assert.equal(simple.channelsVisible, true);
  assert.ok(simple.output.length >= 6, `简单运行结果正文非空：${simple.output}`);
  assert.match(simple.output, /递归|完成/);
  assert.match(simple.subtitle, /已完成/);
  assert.match(simple.channelStatus, /完成/);
  assert.equal(simple.subtitle.includes('进行中'), false);
  assert.equal(simple.bodyText.includes('未命名流程'), false);
  assert.equal(simple.promptVisible, true);
  assert.ok(simple.runTitle.length > 0);

  // 复杂任务：仍显示计划卡 + 右栏垂直流程图，标题不再叫「未命名流程」
  await page.evaluate(() => document.getElementById('new-session-item')?.click());
  await page.waitForTimeout(200);
  await pickAllHarnesses(page);
  await sendPrompt(page, '优化软件');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 15_000 });
  const complex = await page.evaluate(() => ({
    simpleClass: document.body.classList.contains('is-simple-run'),
    graphVisible:
      getComputedStyle(document.getElementById('graph-pane')).display !== 'none' &&
      document.getElementById('graph-pane').getClientRects().length > 0,
    graphNodes: document.querySelectorAll('#graph-canvas .graph-node').length,
    wfTitle: document.getElementById('wf-title')?.textContent || '',
  }));
  assert.equal(complex.simpleClass, false, '复杂任务不套用简单单栏');
  assert.equal(complex.graphVisible, true);
  assert.ok(complex.graphNodes >= 2, '复杂任务保留右栏流程图');
  assert.notEqual(complex.wfTitle, '未命名流程', '工作流标题使用计划/话题标题');
  assert.equal(ready.calls.starts.length, 1, '简单运行 1 次，复杂未确认未运行');
  assert.deepEqual(errors, [], `页面不应有未捕获异常：${errors.join('\n')}`);
});

test('G4.3/G4.5 设置规划模型：两列布局、Key 状态完整、清除已保存 Key 内联二次确认、换 host 无 key 拒绝且不发旧 key', async (t) => {
  const callsA = [];
  const callsB = [];
  const handler = (log) => (req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      log.push({ url: req.url, auth: req.headers.authorization || '', body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: { total_tokens: 4 },
        }),
      );
    });
  };
  const A = await listenMock(handler(callsA));
  const B = await listenMock(handler(callsB));
  t.after(() => closeServer(A.server));
  t.after(() => closeServer(B.server));
  const ready = await boot(t, {
    settings: {
      planner: {
        llm: {
          enabled: 'auto',
          source: 'api',
          timeoutMs: 75000,
          api: { provider: 'custom', baseUrl: `${A.origin}/v1`, model: 'mock-model', timeoutMs: 30000 },
        },
      },
      onboarding: { plannerDone: true },
    },
  });
  const secret = attachPlannerSecret(ready);
  secret.key = 'sk-e2e-g4-saved-key';
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await page.click('#open-settings');
  await page.waitForSelector('#settings-dialog[open]');
  await page.evaluate(() => {
    document.getElementById('settings-planner-group')?.scrollIntoView?.({ block: 'center' });
  });
  const layout = await page.evaluate(() => {
    const group = document.getElementById('settings-planner-group');
    const sourceGrid = group.querySelector('.planner-grid');
    const apiGrid = document.getElementById('set-planner-api-fields');
    const base = document.getElementById('set-planner-api-base');
    const model = document.getElementById('set-planner-api-model');
    const key = document.getElementById('set-planner-api-key');
    const status = document.getElementById('set-planner-key-status');
    const clear = document.getElementById('planner-clear-key-btn');
    return {
      sourceCols: getComputedStyle(sourceGrid).gridTemplateColumns.split(' ').length,
      apiCols: getComputedStyle(apiGrid).gridTemplateColumns.split(' ').length,
      baseWidth: Math.round(base.getBoundingClientRect().width),
      keyWidth: Math.round(key.getBoundingClientRect().width),
      modelWidth: Math.round(model.getBoundingClientRect().width),
      keyValue: key.value,
      placeholder: key.placeholder,
      status: status?.textContent || '',
      clearVisible: Boolean(clear && !clear.hidden && clear.getClientRects().length > 0),
      clearText: clear?.textContent || '',
      model: model.value,
      base: base.value,
      bodyText: document.body.innerText || '',
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  assert.equal(layout.sourceCols, 2, '来源/模型/超时两列清晰分组');
  assert.equal(layout.apiCols, 2, 'API 表单两列网格');
  assert.ok(layout.baseWidth >= 150, `Base URL 不被截断（${layout.baseWidth}px）`);
  assert.ok(layout.keyWidth >= 150, `Key 输入不被截断（${layout.keyWidth}px）`);
  assert.ok(layout.modelWidth >= 120, `模型名不被截断（${layout.modelWidth}px）`);
  assert.equal(layout.keyValue, '', '设置不回显 Key');
  assert.ok(layout.placeholder.includes('已配置'), '占位提示已配置');
  assert.match(layout.status, /已配置/);
  assert.match(layout.status, /清除/);
  assert.equal(layout.clearVisible, true);
  assert.match(layout.clearText, /清除已保存的 Key/);
  assert.equal(layout.model, 'mock-model');
  assert.equal(layout.base, `${A.origin}/v1`);
  assert.equal(layout.bodyText.includes('sk-e2e-g4-saved-key'), false);
  assert.ok(layout.overflow <= 1, `设置弹窗不横向溢出（${layout.overflow}px）`);

  // 换 host 只点测试连接、不输入新 Key：前端显示人话，旧 Key 不发往 B
  await page.fill('#set-planner-api-base', `${B.origin}/new/v1`);
  await page.click('#planner-test-btn');
  await page.waitForFunction(
    () => (document.getElementById('set-planner-note')?.textContent || '').includes('重新输入 API Key'),
    null,
    { timeout: 8000 },
  );
  assert.equal(callsB.length, 0, '旧 Key 没有被发往新 host');
  assert.equal(await page.evaluate(() => document.body.innerText.includes('sk-e2e-g4-saved-key')), false);

  // 清除 Key：第一次点击内联确认，可取消；再次两次确认后清除，模型名/地址不变
  await page.click('#planner-clear-key-btn');
  assert.match(await page.locator('#planner-clear-key-btn').innerText(), /确认清除/);
  assert.equal(await page.locator('#planner-clear-key-cancel').isVisible(), true);
  await page.click('#planner-clear-key-cancel');
  assert.match(await page.locator('#planner-clear-key-btn').innerText(), /清除已保存的 Key/);
  assert.equal(secret.key, 'sk-e2e-g4-saved-key', '取消不会清除 Key');
  await page.click('#planner-clear-key-btn');
  await page.click('#planner-clear-key-btn');
  await page.waitForFunction(
    () => (document.getElementById('set-planner-key-status')?.textContent || '').includes('未配置'),
    null,
    { timeout: 8000 },
  );
  const cleared = await page.evaluate(() => ({
    status: document.getElementById('set-planner-key-status')?.textContent || '',
    clearHidden: document.getElementById('planner-clear-key-btn')?.hidden === true,
    model: document.getElementById('set-planner-api-model')?.value || '',
    keyInput: document.getElementById('set-planner-api-key')?.value || '',
    note: document.getElementById('set-planner-note')?.textContent || '',
    bodyText: document.body.innerText || '',
  }));
  assert.equal(secret.key, '', 'Key 已清除');
  assert.match(cleared.status, /未配置/);
  assert.equal(cleared.clearHidden, true);
  assert.equal(cleared.model, 'mock-model', '清除 Key 不影响已存模型名');
  assert.equal(cleared.keyInput, '');
  assert.match(cleared.note, /已清除已保存的 API Key/);
  assert.equal(cleared.bodyText.includes('sk-e2e-g4-saved-key'), false);
  assert.equal(ready.core.config.settings.planner.llm.api.model, 'mock-model');
  assert.equal(ready.core.config.settings.planner.llm.api.baseUrl, `${A.origin}/v1`);
  assert.deepEqual(errors, [], `页面不应有未捕获异常：${errors.join('\n')}`);
});

test('G4.3b 设置→评分与派活：默认 assist、可切换 off 保存生效并可切回', async (t) => {
  const ready = await boot(t, {
    settings: { onboarding: { plannerDone: true }, planner: { llm: { enabled: 'off' } } },
  });
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await page.click('#open-settings');
  await page.waitForSelector('#settings-dialog[open]');
  const initial = await page.evaluate(() => {
    const sel = document.getElementById('set-score-assign');
    const group = document.getElementById('settings-scoring-group');
    return {
      value: sel?.value || '',
      visible: Boolean(sel && sel.getClientRects().length),
      text: group?.innerText || '',
    };
  });
  assert.equal(initial.value, 'assist', '默认按评分低权重辅助派活');
  assert.equal(initial.visible, true, '设置中评分派活开关可见');
  assert.match(initial.text, /评分与派活/);
  await page.selectOption('#set-score-assign', 'off');
  await page.click('#save-settings');
  await page.waitForFunction(() => !document.getElementById('settings-dialog')?.open, null, {
    timeout: 8000,
  });
  assert.equal(ready.core.config.settings.empiricalScoring.assignInfluence, 'off');
  await page.click('#open-settings');
  await page.waitForSelector('#settings-dialog[open]');
  assert.equal(await page.locator('#set-score-assign').inputValue(), 'off', '保存后重开保持 off');
  await page.selectOption('#set-score-assign', 'assist');
  await page.click('#save-settings');
  await page.waitForFunction(() => !document.getElementById('settings-dialog')?.open, null, {
    timeout: 8000,
  });
  assert.equal(ready.core.config.settings.empiricalScoring.assignInfluence, 'assist');
  assert.deepEqual(errors, [], `页面不应有未捕获异常：${errors.join('\n')}`);
});

test('G4.4 工作目录：保存 test1 后 saved list 含 test1/当前项、输入框从头可读、toast 短名、刷新与下一轮 cwd 保持', async (t) => {
  const ready = await boot(t, {
    settings: { planner: { llm: { enabled: 'off' } }, onboarding: { plannerDone: true } },
  });
  const sub = path.join(ready.dir, 'test1');
  fs.mkdirSync(sub);
  const subReal = fs.realpathSync.native(sub);
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  const posted = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && /\/api\/threads$/.test(new URL(request.url()).pathname)) {
      try {
        posted.push(request.postDataJSON());
      } catch {
        /* ignore */
      }
    }
  });
  await page.click('#cwd-btn');
  await page.waitForSelector('#workspace-pop:not([hidden])');
  await page.fill('#ws-cwd', sub);
  const typed = await page.evaluate(() => ({
    title: document.getElementById('ws-cwd')?.title || '',
  }));
  assert.ok(typed.title === sub || typed.title === subReal, '输入框 title 保留完整路径');
  await page.click('#ws-save');
  await page.waitForFunction(() => document.querySelector('#workspace-pop')?.hidden === true, null, {
    timeout: 8000,
  });
  const saved = await page.evaluate(() => {
    const items = [...document.querySelectorAll('#ws-saved-list .ws-saved-item')].map((li) => ({
      path: li.querySelector('.ws-saved-path')?.textContent || '',
      active: li.classList.contains('is-active'),
      current: li.querySelector('.ws-saved-current')?.textContent || '',
    }));
    const toast =
      [...document.querySelectorAll('.toasts .toast')].map((el) => el.textContent || '').pop() || '';
    return {
      items,
      toast,
      label: document.getElementById('cwd-label')?.textContent || '',
      stored: localStorage.getItem('icolink.cwd') || '',
    };
  });
  assert.equal(saved.label, 'test1');
  assert.equal(saved.stored, subReal);
  assert.ok(
    saved.items.some((item) => item.path === subReal || item.path === sub),
    `saved list 应同步出现 test1：${JSON.stringify(saved.items)}`,
  );
  assert.ok(
    saved.items.some(
      (item) => (item.path === subReal || item.path === sub) && item.active && item.current === '当前',
    ),
    '当前 test1 在清单中标注当前项',
  );
  assert.match(saved.toast, /已切换工作目录：test1/);
  assert.equal(saved.toast.includes(ready.dir), false, 'toast 不弹一整条绝对路径');
  // 刷新后仍保持，重新打开弹窗输入框从头显示（scrollLeft=0）且 saved list 仍含 test1
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#cwd-btn', { timeout: 10_000 });
  await page.waitForFunction(() => document.getElementById('cwd-label')?.textContent === 'test1', null, {
    timeout: 8000,
  });
  await page.click('#cwd-btn');
  await page.waitForSelector('#workspace-pop:not([hidden])');
  const reopened = await page.evaluate(() => {
    const input = document.getElementById('ws-cwd');
    const items = [...document.querySelectorAll('#ws-saved-list .ws-saved-path')].map(
      (el) => el.textContent || '',
    );
    return {
      value: input?.value || '',
      title: input?.title || '',
      scrollLeft: input?.scrollLeft || 0,
      items,
    };
  });
  assert.equal(reopened.value, subReal);
  assert.ok(reopened.title.includes(subReal) || reopened.title === subReal);
  assert.equal(reopened.scrollLeft, 0, '弹窗输入框从路径开头显示，不因聚焦滚到尾部');
  assert.ok(reopened.items.includes(subReal) || reopened.items.includes(sub));
  await page.keyboard.press('Escape');
  // 下一轮发送 cwd=test1
  await pickAllHarnesses(page);
  await sendPrompt(page, '看下这个目录');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 15_000 });
  assert.ok(posted.length >= 1);
  assert.equal(posted.at(-1).cwd, subReal, '下一轮请求 cwd=test1');
  assert.deepEqual(errors, [], `页面不应有未捕获异常：${errors.join('\n')}`);
});

test('G4.5 首次引导卡无背景色带断层/API 两列表单/主次按钮，计划卡长描述可展开且 390 长回退操作始终可见', async (t) => {
  const onboardingReady = await boot(t, {
    settings: { planner: { llm: { enabled: 'off' } }, onboarding: { plannerDone: false } },
  });
  let opened = await openPage(t, onboardingReady);
  if (!opened) return;
  let page = opened.page;
  await page.waitForSelector('#planner-onboarding', { timeout: 10_000 });
  const cardDefault = await page.evaluate(() => {
    const stage = document.querySelector('.main > .stage');
    const main = document.querySelector('.main');
    const win = document.querySelector('.window');
    const empty = document.getElementById('empty-state');
    const card = document.getElementById('planner-onboarding');
    const cs = (el) => getComputedStyle(el);
    return {
      stageBg: cs(stage).backgroundColor,
      mainBg: cs(main).backgroundColor,
      windowBg: cs(win).backgroundColor,
      emptyBg: cs(empty).backgroundColor,
      cardBg: cs(card).backgroundColor,
      cardWidth: Math.round(card.getBoundingClientRect().width),
      choices: [...card.querySelectorAll('.po-actions .btn')].map((b) => (b.textContent || '').trim()),
    };
  });
  assert.match(
    cardDefault.stageBg,
    /rgba\(0, 0, 0, 0\)|transparent/,
    '引导卡区域背景透明，与主区/下方统一无线条色带',
  );
  assert.equal(
    cardDefault.emptyBg === 'rgba(0, 0, 0, 0)' || cardDefault.emptyBg === cardDefault.mainBg,
    true,
  );
  assert.ok(cardDefault.cardWidth >= 480, `引导卡宽度从容（${cardDefault.cardWidth}px）`);
  assert.deepEqual(cardDefault.choices, ['接入', '再想想']);
  await page.click('#po-connect');
  await page.waitForSelector('#po-api-key');
  const apiForm = await page.evaluate(() => {
    const base = document.getElementById('po-api-base');
    const model = document.getElementById('po-api-model');
    const key = document.getElementById('po-api-key');
    const baseField = document.getElementById('po-api-base-field');
    const modelField = document.getElementById('po-api-model-field');
    return {
      baseHidden: baseField.hidden,
      modelHidden: modelField.hidden,
      baseValue: base.value,
      modelValue: model.value,
      keyPlaceholder: key.placeholder,
      text: document.getElementById('planner-onboarding').innerText || '',
      buttons: [...document.querySelectorAll('#planner-onboarding .po-actions button')].map((b) => ({
        text: b.textContent || '',
        primary: b.classList.contains('btn-primary'),
      })),
    };
  });
  assert.equal(apiForm.baseHidden, true, 'DeepSeek 预设默认收起 Base URL');
  assert.equal(apiForm.modelHidden, true, 'DeepSeek 预设默认收起模型名');
  assert.equal(apiForm.baseValue, 'https://api.deepseek.com/v1');
  assert.equal(apiForm.modelValue, 'deepseek-chat');
  assert.equal(apiForm.keyPlaceholder, '输入 API Key（保存后不再显示）');
  assert.match(apiForm.text, /在 DeepSeek 控制台创建 API Key 后粘贴到这里/);
  assert.deepEqual(
    apiForm.buttons.map((b) => b.text),
    ['仅测试连接', '测试并保存'],
  );
  assert.equal(apiForm.buttons[1].primary, true);
  await page.click('#po-advanced-toggle');
  assert.equal(await page.locator('#po-api-base-field').isVisible(), true, '高级可展开');
  await page.click('#planner-onboarding .po-provider[data-provider="custom"]');
  assert.equal(await page.locator('#po-api-base-field').isVisible(), true, '自定义直接显示地址/模型');
  assert.equal(await page.locator('#po-advanced-toggle').isVisible(), false);
  await opened.browser.close();

  // 计划卡：长描述不硬截断、默认 3 行 + 展开描述；390 长回退操作区可见
  const longDesc =
    '先把现有软件的入口、核心流程、报错点和性能瓶颈逐项盘点清楚，按影响范围与实现成本排出优先级，再写出每一步的负责人、交付物和验收标准，确保后续实施和复核都有明确依据，避免只停留在泛泛而谈的口号上。'.repeat(
      2,
    );
  const ready = await boot(t, {
    settings: {
      planner: { llm: { enabled: 'auto', timeoutMs: 45000 } },
      onboarding: { plannerDone: true },
    },
  });
  ready.core.__plannerClassifierCall = async () => ({
    ok: true,
    text: '{"level":"complex","reason":"复杂"}',
  });
  ready.core.__plannerLlmCall = async () => ({
    ok: true,
    text: JSON.stringify({
      title: '软件优化方案设计',
      summary: '五步推进',
      rationale: '先盘点再设计实施，最后复核交付。',
      nodes: planNodes(5, longDesc),
    }),
  });
  opened = await openPage(t, ready);
  if (!opened) return;
  page = opened.page;
  await pickAllHarnesses(page);
  await sendPrompt(page, '优化软件');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 15_000 });
  const descState = await page.evaluate(() => {
    const desc = document.querySelector('#plan-card .plan-node-desc');
    const toggle = document.querySelector('#plan-card .plan-node-desc-toggle');
    return {
      text: desc?.textContent || '',
      title: desc?.title || '',
      clamped: desc?.classList.contains('is-clamped') === true,
      expanded: desc?.classList.contains('is-expanded') === true,
      toggle: toggle?.textContent || '',
      descHeight: Math.round(desc?.getBoundingClientRect().height || 0),
    };
  });
  assert.equal(descState.text, longDesc, '描述正文完整，不 160 字硬截断');
  assert.equal(descState.title, longDesc, 'title 保留全文');
  assert.equal(descState.clamped, true);
  assert.equal(descState.expanded, false);
  assert.equal(descState.toggle, '展开描述');
  await page.click('#plan-card .plan-node-desc-toggle');
  const expanded = await page.evaluate(() => {
    const desc = document.querySelector('#plan-card .plan-node-desc');
    const toggle = document.querySelector('#plan-card .plan-node-desc-toggle');
    return {
      expanded: desc?.classList.contains('is-expanded') === true,
      toggle: toggle?.textContent || '',
      height: Math.round(desc?.getBoundingClientRect().height || 0),
      scrollHeight: Math.round(desc?.scrollHeight || 0),
    };
  });
  assert.equal(expanded.expanded, true);
  assert.equal(expanded.toggle, '收起描述');
  assert.ok(expanded.height > descState.descHeight, '展开后显示全文');
  assert.ok(expanded.scrollHeight <= expanded.height + 2);
  await opened.browser.close();

  // 390 长回退计划：动作区/确认按钮在视口内且可点击，不横向溢出
  const fallbackReady = await boot(t, {
    settings: {
      planner: { llm: { enabled: 'auto', timeoutMs: 45000 } },
      onboarding: { plannerDone: true },
    },
  });
  fallbackReady.core.__plannerClassifierCall = async () => ({
    ok: true,
    text: '{"level":"complex","reason":"复杂"}',
  });
  fallbackReady.core.__plannerLlmCall = async () => ({
    ok: true,
    text: JSON.stringify({
      title: '软件优化方案设计',
      summary: '五步推进',
      rationale: '先盘点再设计实施，最后复核交付。',
      nodes: planNodes(5, longDesc),
    }),
  });
  opened = await openPage(t, fallbackReady, { width: 390, height: 844 });
  if (!opened) return;
  page = opened.page;
  await pickAllHarnesses(page);
  await sendPrompt(page, '优化软件');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 15_000 });
  // 展开所有长描述让卡片足够长，确认操作区仍可见可点
  for (let i = 0; i < (await page.locator('#plan-card .plan-node-desc-toggle').count()); i += 1) {
    await page.locator('#plan-card .plan-node-desc-toggle').nth(i).click();
  }
  const small = await page.evaluate(() => {
    const confirm = document.querySelector('#plan-card [data-action="confirm-run"]');
    const r = confirm.getBoundingClientRect();
    const hit = document.elementFromPoint(
      Math.max(0, Math.min(window.innerWidth - 1, r.left + r.width / 2)),
      Math.max(0, Math.min(window.innerHeight - 1, r.top + r.height / 2)),
    );
    return {
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      visible: r.width > 0 && r.height > 0 && r.top >= -1 && r.bottom <= window.innerHeight + 1,
      clickable: Boolean(
        hit && (hit === confirm || confirm.contains(hit) || hit.closest('button') === confirm),
      ),
      left: Math.round(r.left),
      right: Math.round(r.right),
      vw: window.innerWidth,
      cardHeight: Math.round(document.getElementById('plan-card').getBoundingClientRect().height),
    };
  });
  assert.ok(small.overflow <= 1, `390 不横向溢出（${small.overflow}px）`);
  assert.equal(small.visible, true, `390 长计划确认按钮仍在视口内：${JSON.stringify(small)}`);
  assert.equal(small.clickable, true, '确认按钮未被遮挡');
  assert.ok(small.left >= -1 && small.right <= small.vw + 1);
  assert.deepEqual(opened.errors, [], `页面不应有未捕获异常：${opened.errors.join('\n')}`);
});

test('批次5 分支高级分工/角色与预演自动分配依据：默认折叠、可提交、390 不溢出', async (t) => {
  const ready = await boot(t);
  ready.core.config.updateSettings({ empiricalScoring: { enabled: false } });
  ready.core.config.capabilityProfiles = () => ({
    workbuddy: { entries: { tools: { value: true, source: 'probe' } } },
    dsh: { entries: { tools: { value: false, source: 'preset' } } },
  });
  const created = ready.workflows.create(
    normalizeTemplate({
      name: '批次5 预演建议模板',
      description: '自动分配建议夹具',
      domain: 'coding',
      requiredCapabilities: ['tools'],
      defaults: { harnesses: ['workbuddy', 'dsh'], mode: 'lead', rounds: 1, synthesize: true },
      graph: {
        tasks: [{ id: 'a', kind: 'agent', title: '自动任务', description: '完成编码任务' }],
      },
    }),
    { harnessIds: ['workbuddy', 'dsh'] },
  );
  assert.equal(created.ok, true, created.error);
  const run = seedRun(ready.store, ready.dir, {
    title: '批次5 分支表单',
    prompt: '批次5 分支表单',
    mode: 'relay',
    graph: { tasks: [], nodeMap: {}, ok: true },
  });
  ready.store.finishRun(run.id, 'COMPLETED', '', 'ok');

  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await page.locator('#history-list .history', { hasText: '批次5 分支表单' }).first().click();
  await page.waitForSelector('#run-more-btn:not([hidden])', { timeout: 10_000 });
  await page.click('#run-more-btn');
  await page.waitForFunction(() => document.getElementById('run-more-menu')?.hidden === false);
  await page.click('#branch-btn');
  await page.waitForSelector('#branch-dialog[open]', { timeout: 5_000 });

  const before = await page.evaluate(() => {
    const box = document.getElementById('branch-advanced');
    return { hidden: box.hidden, open: box.open };
  });
  assert.equal(before.hidden, false, '原模式为接力时显示高级区');
  assert.equal(before.open, false, '高级区默认折叠');

  await page.selectOption('#branch-mode', 'relay');
  await page.waitForFunction(() => document.getElementById('branch-advanced')?.hidden === false);
  const relayForm = await page.evaluate(() => {
    const box = document.getElementById('branch-advanced');
    const rows = [...document.querySelectorAll('#branch-slots .branch-slot')];
    return {
      open: box.open,
      count: rows.length,
      fields: [...(rows[0]?.querySelectorAll('[data-field]') || [])].map((el) => el.dataset.field),
    };
  });
  assert.equal(relayForm.open, false, '切到接力后仍默认折叠');
  assert.equal(relayForm.count, 2);
  assert.deepEqual(relayForm.fields, ['role', 'objective', 'deliverable', 'boundaries', 'handoffContract']);

  const bodies = [];
  await page.route(/\/api\/runs\/.+\/branch$/, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    bodies.push(route.request().postDataJSON());
    await route.fulfill({ status: 409, json: { error: '测试拦截', code: 'run_missing' } });
  });
  await page.evaluate(() => {
    const box = document.getElementById('branch-advanced');
    box.open = true;
    const row = document.querySelector('#branch-slots .branch-slot');
    const set = (field, value) => {
      const input = row.querySelector(`[data-field="${field}"]`);
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    set('role', '调研者');
    set('objective', '摸清现状');
    set('boundaries', '只读不改文件');
  });
  await page.click('#branch-go');
  await page.waitForFunction(() => document.getElementById('branch-go')?.disabled === false, null, {
    timeout: 5_000,
  });
  assert.equal(bodies.length, 1, '应提交一次分支请求');
  assert.deepEqual(bodies[0].relaySegments, [
    {
      harnessId: 'workbuddy',
      role: '调研者',
      objective: '摸清现状',
      deliverable: '',
      boundaries: '只读不改文件',
      handoffContract: '',
    },
  ]);

  await page.selectOption('#branch-mode', 'roundtable');
  await page.waitForFunction(
    () => document.querySelector('#branch-slots .branch-slot')?.dataset.harnessId === 'workbuddy',
  );
  const roleForm = await page.evaluate(() =>
    [...document.querySelectorAll('#branch-slots .branch-slot')].map((row) =>
      [...row.querySelectorAll('[data-field]')].map((el) => el.dataset.field),
    ),
  );
  assert.deepEqual(roleForm[0], ['role', 'stance', 'focus']);
  await page.evaluate(() => {
    const box = document.getElementById('branch-advanced');
    box.open = true;
    const row = document.querySelector('#branch-slots .branch-slot');
    const set = (field, value) => {
      const input = row.querySelector(`[data-field="${field}"]`);
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    };
    set('role', 'red-team');
    set('stance', '偏怀疑');
    set('focus', '安全与回滚');
  });
  await page.click('#branch-go');
  await page.waitForFunction(() => document.getElementById('branch-go')?.disabled === false, null, {
    timeout: 5_000,
  });
  assert.equal(bodies.length, 2);
  assert.deepEqual(bodies[1].roundtableRoles, [
    { harnessId: 'workbuddy', role: 'red-team', stance: '偏怀疑', focus: '安全与回滚' },
  ]);

  // 390 窄屏：高级区展开后不横向溢出
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => {
    const box = document.getElementById('branch-advanced');
    box.open = true;
  });
  const narrow = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    slotsRight: Math.round(document.getElementById('branch-slots')?.getBoundingClientRect().right || 0),
    vw: window.innerWidth,
  }));
  assert.ok(narrow.overflow <= 1, `390 分支高级区不横向溢出（${narrow.overflow}px）`);
  assert.ok(narrow.slotsRight <= narrow.vw + 1);
  await page.click('#branch-cancel');
  await page.waitForFunction(() => !document.querySelector('#branch-dialog')?.open);

  // 预演：留空执行者显示「自动分配」+ 一句依据，展开区看完整理由
  await page.setViewportSize({ width: 1360, height: 900 });
  const openLibrary = async () => {
    const open = await page.evaluate(() =>
      document.getElementById('graph-pane')?.classList.contains('is-library-open'),
    );
    if (!open) {
      await page.click('#wb-more-btn');
      await page.waitForSelector('#wb-more-menu:not([hidden])', { timeout: 5_000 });
      await page.click('#wb-library-item');
    }
    await page.waitForSelector('#wf-templates .wf-template', { state: 'attached', timeout: 10_000 });
  };
  await openLibrary();
  await page.locator('#wf-templates .wf-template').filter({ hasText: '批次5 预演建议模板' }).first().click();
  await page.waitForSelector('.wf-node', { timeout: 10_000 });
  const menuOpen = await page.evaluate(() => document.getElementById('wb-more-menu')?.hidden === false);
  if (!menuOpen) await page.click('#wb-more-btn');
  await page.waitForSelector('#wb-more-menu:not([hidden])', { timeout: 5_000 });
  await page.click('#wf-preview');
  await page.waitForSelector('#wf-preview-dialog[open]', { timeout: 10_000 });
  await page.waitForSelector('#wf-preview-body .wf-preview-list li', { timeout: 10_000 });
  const preview = await page.evaluate(() => {
    const row = document.querySelector('#wf-preview-body .wf-preview-list li');
    const details = row?.querySelector('details.wf-preview-reasons');
    return {
      badge: row?.querySelector('.wf-preview-kind')?.textContent || '',
      meta: row?.querySelector('.wf-preview-meta')?.textContent || '',
      hasDetails: Boolean(details),
      detailsOpen: details?.open === true,
      summary: details?.querySelector('summary')?.textContent || '',
      reasons: [...(details?.querySelectorAll('li') || [])].map((el) => el.textContent || ''),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  assert.equal(preview.badge, '自动分配');
  assert.match(preview.meta, /建议 workbuddy/);
  assert.match(preview.meta, /本机已实测确认|所需能力都有依据/);
  assert.equal(preview.hasDetails, true, '理由可在展开区查看');
  assert.equal(preview.detailsOpen, false, '理由默认折叠');
  assert.match(preview.summary, /查看分配依据/);
  assert.ok(preview.reasons.length >= 1);
  assert.ok(preview.overflow <= 1, `预演对话框不横向溢出（${preview.overflow}px）`);
  await page.setViewportSize({ width: 390, height: 844 });
  const previewNarrow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(previewNarrow <= 1, `390 预演对话框不横向溢出（${previewNarrow}px）`);
  assert.deepEqual(errors, [], `页面不应有未捕获异常：${errors.join('\n')}`);
});
