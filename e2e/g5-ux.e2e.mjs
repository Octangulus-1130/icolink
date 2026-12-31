/* eslint-disable max-lines-per-function -- G5 E2E 覆盖引导/表单/设置/用户视角主流程，集中核对。 */
/* G5 E2E：首次引导两选项/居中/再想想提示→去设置；同卡 API 表单预设折叠/自定义展开/错误内联/保存成功；
   设置规划模型预设简化与来源切换。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { boot, openPage } from './f3-helpers.mjs';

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

function planNodes(count = 5) {
  return Array.from({ length: count }, (_, index) => ({
    id: `n${index + 1}`,
    kind: index === count - 1 ? 'verify' : 'agent',
    title:
      ['梳理现有功能与痛点', '设计优化方案', '拆分实施任务', '独立复核风险', '整理交付说明'][index] ||
      `第${index + 1}步`,
    description: `围绕软件优化目标完成第 ${index + 1} 项具体工作，说明交付结果与验收点。`,
    assignedHarness: ['workbuddy', 'dsh'][index % 2],
    dependencies: index === 0 ? [] : [`n${index}`],
  }));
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
      resolve({ server, port, url: `http://127.0.0.1:${port}/v1` });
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

test('G5.1 首次引导两选项与居中：再想想后轻提示→去设置一步定位，390 可滚动不遮输入区，完成后不再弹', async (t) => {
  const ready = await boot(t, {
    settings: { planner: { llm: { enabled: 'off' } }, onboarding: { plannerDone: false } },
  });
  let opened = await openPage(t, ready);
  if (!opened) return;
  let page = opened.page;
  await page.waitForSelector('#planner-onboarding', { timeout: 10_000 });
  const intro = await page.evaluate(() => {
    const card = document.getElementById('planner-onboarding');
    const stage = document.querySelector('.main > .stage');
    const composer = document.getElementById('composer');
    const empty = document.getElementById('empty-state');
    const cr = card.getBoundingClientRect();
    const sr = stage.getBoundingClientRect();
    const mr = composer.getBoundingClientRect();
    const buttons = [...card.querySelectorAll('.po-actions .btn')].map((b) => ({
      text: (b.textContent || '').trim(),
      primary: b.classList.contains('btn-primary'),
      id: b.id,
    }));
    return {
      modal: document.querySelectorAll('dialog[open]').length,
      text: card.innerText || '',
      buttons,
      card: {
        left: cr.left,
        right: cr.right,
        top: cr.top,
        bottom: cr.bottom,
        cx: cr.left + cr.width / 2,
        cy: cr.top + cr.height / 2,
      },
      stage: {
        left: sr.left,
        right: sr.right,
        top: sr.top,
        bottom: sr.bottom,
        cx: sr.left + sr.width / 2,
        cy: sr.top + sr.height / 2,
      },
      composerTop: mr.top,
      stageBg: getComputedStyle(stage).backgroundColor,
      emptyBg: getComputedStyle(empty).backgroundColor,
      mainBg: getComputedStyle(document.querySelector('.main')).backgroundColor,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  assert.equal(intro.modal, 0, '首次引导不是模态');
  assert.deepEqual(
    intro.buttons.map((b) => b.text),
    ['接入', '再想想'],
    '初始只给接入与再想想两个选项',
  );
  assert.equal(intro.buttons[0].primary, true, '接入是主按钮');
  assert.equal(intro.buttons[1].primary, false, '再想想是次按钮');
  assert.match(intro.text, /拆解复杂任务/);
  assert.equal(intro.text.includes('DeepSeek'), false, '一上来不列多家 API');
  assert.ok(
    Math.abs(intro.card.cx - intro.stage.cx) <= 12,
    `水平居中（card ${intro.card.cx} stage ${intro.stage.cx}）`,
  );
  assert.ok(
    intro.card.cy >= intro.stage.top + 8 && intro.card.cy <= intro.stage.cy + 12,
    `垂直居中略偏上（card ${intro.card.cy} stage ${intro.stage.cy}）`,
  );
  assert.ok(intro.card.bottom <= intro.composerTop - 4, '引导卡不遮挡底部输入区');
  assert.ok(intro.card.top >= intro.stage.top - 1);
  assert.match(intro.stageBg, /rgba\(0, 0, 0, 0\)|transparent/, '舞台背景与主区统一无断层');
  assert.equal(intro.emptyBg === 'rgba(0, 0, 0, 0)' || intro.emptyBg === intro.mainBg, true);
  assert.ok(intro.overflow <= 1, `桌面不横向溢出（${intro.overflow}px）`);

  await page.click('#po-skip');
  await page.waitForFunction(() => !document.getElementById('planner-onboarding'), null, {
    timeout: 8000,
  });
  assert.equal(ready.core.config.settings.onboarding.plannerDone, true);
  await page.waitForSelector('#planner-skip-hint:not([hidden])');
  const hint = await page.evaluate(() => {
    const el = document.getElementById('planner-skip-hint');
    const box = document.querySelector('.composer-box');
    const r = el.getBoundingClientRect();
    const br = box.getBoundingClientRect();
    const go = document.getElementById('planner-skip-go-settings');
    const gr = go.getBoundingClientRect();
    const hit = document.elementFromPoint(
      Math.max(0, Math.min(window.innerWidth - 1, gr.left + gr.width / 2)),
      Math.max(0, Math.min(window.innerHeight - 1, gr.top + gr.height / 2)),
    );
    return {
      text: el.innerText || '',
      bottom: r.bottom,
      boxTop: br.top,
      clickable: Boolean(hit && (hit === go || go.contains(hit) || hit.closest('button') === go)),
    };
  });
  assert.match(hint.text, /已暂不接入 API/);
  assert.match(hint.text, /设置 → 运行与执行 → 规划模型/);
  assert.match(hint.text, /去设置/);
  assert.equal(hint.clickable, true, '去设置可点');
  assert.ok(hint.bottom <= hint.boxTop + 1, '轻提示在输入框上方不遮挡');
  await page.click('#planner-skip-go-settings');
  await page.waitForSelector('#settings-dialog[open]');
  await page.waitForFunction(
    () => {
      const grp = document.getElementById('settings-planner-group');
      const scroll = document.getElementById('settings-scroll');
      if (!grp || !scroll) return false;
      const r = grp.getBoundingClientRect();
      const s = scroll.getBoundingClientRect();
      return r.top < s.bottom && r.bottom > s.top;
    },
    null,
    { timeout: 8000 },
  );
  await page.waitForFunction(() => document.activeElement?.id === 'set-planner-source', null, {
    timeout: 5000,
  });
  const located = await page.evaluate(() => ({
    current: document.querySelector('#settings-nav .settings-nav-btn.is-current')?.dataset.settingsJump || '',
    highlighted:
      document.getElementById('settings-planner-group')?.classList.contains('is-highlight') === true,
    focused: document.activeElement?.id || '',
    hasSource: Boolean(document.getElementById('set-planner-source')),
    hasSimple: Boolean(document.getElementById('set-simple-auto-run')),
  }));
  assert.equal(located.current, 'settings-cat-run', '定位到运行与执行分类');
  assert.equal(located.focused, 'set-planner-source', '定位同时把键盘焦点带到规划模型来源');
  assert.equal(located.highlighted, true, '规划模型区域有克制高亮');
  assert.equal(located.hasSource && located.hasSimple, true);
  await page.locator('#settings-dialog .icon-btn[data-close]').click();
  await page.waitForFunction(() => !document.querySelector('#settings-dialog[open]'));
  assert.equal(await page.locator('#planner-skip-hint').isVisible(), true, '未配置前提示仍在');
  // 发送首条消息离开空会话后提示自然消失，且新开空会话不再反复出现
  await pickAllHarnesses(page);
  await sendPrompt(page, '优化软件');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 15_000 });
  assert.equal(await page.locator('#planner-skip-hint').isVisible(), false, '发送首条消息后提示自然消失');
  await page.evaluate(() => document.getElementById('new-session-item')?.click());
  await page.waitForTimeout(300);
  assert.equal(await page.locator('#planner-skip-hint').isVisible(), false, '新空会话不再反复提示');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#cwd-btn', { timeout: 10_000 });
  await page.waitForTimeout(200);
  assert.equal(await page.locator('#planner-onboarding').count(), 0, '再想想后不再反复弹');
  assert.equal(await page.locator('#planner-skip-hint').isVisible(), false, '提示不在新会话反复出现');
  assert.deepEqual(opened.errors, [], `页面不应有未捕获异常：${opened.errors.join('\n')}`);
  await opened.browser.close();

  // 390：居中不遮输入区，表单可滚动
  const narrow = await boot(t, {
    settings: { planner: { llm: { enabled: 'off' } }, onboarding: { plannerDone: false } },
  });
  opened = await openPage(t, narrow, { width: 390, height: 844 });
  if (!opened) return;
  page = opened.page;
  await page.waitForSelector('#planner-onboarding', { timeout: 10_000 });
  const narrowIntro = await page.evaluate(() => {
    const card = document.getElementById('planner-onboarding');
    const stage = document.querySelector('.main > .stage');
    const composer = document.getElementById('composer');
    const cr = card.getBoundingClientRect();
    const sr = stage.getBoundingClientRect();
    const mr = composer.getBoundingClientRect();
    return {
      left: cr.left,
      right: cr.right,
      bottom: cr.bottom,
      stageBottom: sr.bottom,
      stageOverflowY: getComputedStyle(stage).overflowY,
      composerTop: mr.top,
      vw: window.innerWidth,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      choices: [...card.querySelectorAll('.po-actions .btn')].map((b) => (b.textContent || '').trim()),
    };
  });
  assert.deepEqual(narrowIntro.choices, ['接入', '再想想']);
  assert.ok(narrowIntro.left >= -1 && narrowIntro.right <= narrowIntro.vw + 1, '390 卡片不横向越界');
  assert.ok(narrowIntro.bottom <= narrowIntro.composerTop - 2, '390 引导卡不遮挡输入区');
  assert.ok(narrowIntro.composerTop >= narrowIntro.stageBottom - 1, '390 舞台与输入区两行分离');
  assert.ok(narrowIntro.overflow <= 1, `390 不横向溢出（${narrowIntro.overflow}px）`);
  await page.click('#po-connect');
  await page.waitForSelector('#po-api-key');
  await page.click('#planner-onboarding .po-provider[data-provider="custom"]');
  const narrowForm = await page.evaluate(() => {
    const card = document.getElementById('planner-onboarding');
    const stage = document.querySelector('.main > .stage');
    const cr = card.getBoundingClientRect();
    const sr = stage.getBoundingClientRect();
    const composer = document.getElementById('composer');
    return {
      baseVisible: !document.getElementById('po-api-base-field').hidden,
      modelVisible: !document.getElementById('po-api-model-field').hidden,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      stageOverflowY: getComputedStyle(stage).overflowY,
      stageBottom: sr.bottom,
      composerTop: composer.getBoundingClientRect().top,
      cardBottom: cr.bottom,
      keyVisible: Boolean(document.getElementById('po-api-key')?.getClientRects().length),
    };
  });
  assert.equal(narrowForm.baseVisible && narrowForm.modelVisible, true, '自定义直接显示地址与模型');
  assert.equal(narrowForm.keyVisible, true);
  assert.equal(narrowForm.stageOverflowY, 'auto', '390 舞台可滚动');
  assert.ok(narrowForm.composerTop >= narrowForm.stageBottom - 1, '390 表单滚动不占用输入区');
  assert.ok(narrowForm.overflow <= 1, `390 表单不横向溢出（${narrowForm.overflow}px）`);
  assert.deepEqual(opened.errors, [], `页面不应有未捕获异常：${opened.errors.join('\n')}`);
  await opened.browser.close();

  // 已配置或已完成的旧用户不显示引导
  for (const settings of [
    {
      planner: {
        llm: {
          enabled: 'auto',
          source: 'api',
          api: { provider: 'deepseek', baseUrl: '', model: 'deepseek-chat' },
        },
      },
      onboarding: { plannerDone: false },
    },
    {
      planner: { llm: { enabled: 'auto', source: 'local', harnessId: 'dsh' } },
      onboarding: { plannerDone: false },
    },
    { planner: { llm: { enabled: 'off' } }, onboarding: { plannerDone: true } },
  ]) {
    const old = await boot(t, { settings });
    opened = await openPage(t, old, { width: 1280, height: 800 });
    if (!opened) return;
    await opened.page.waitForTimeout(300);
    assert.equal(await opened.page.locator('#planner-onboarding').count(), 0, '已配置/已完成旧用户不弹引导');
    await opened.browser.close();
  }
});

test('G5.1 接入表单：DeepSeek/OpenAI 预设默认收起高级、自定义直接展开、错误内联、测试并保存成功关闭并轻提示', async (t) => {
  const seenAuth = [];
  const mock = await listenMock((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      seenAuth.push(req.headers.authorization || '');
      if (req.headers.authorization !== 'Bearer sk-g5-good-key') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }));
    });
  });
  t.after(() => closeServer(mock.server));
  const ready = await boot(t, {
    settings: { planner: { llm: { enabled: 'off' } }, onboarding: { plannerDone: false } },
  });
  const secret = attachPlannerSecret(ready);
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await page.waitForSelector('#planner-onboarding', { timeout: 10_000 });
  await page.click('#po-connect');
  await page.waitForSelector('#po-api-key');
  const initial = await page.evaluate(() => {
    const active = [...document.querySelectorAll('#planner-onboarding .po-provider')].find((b) =>
      b.classList.contains('is-active'),
    );
    const key = document.getElementById('po-api-key');
    return {
      active: active?.dataset.provider || '',
      baseHidden: document.getElementById('po-api-base-field').hidden,
      modelHidden: document.getElementById('po-api-model-field').hidden,
      baseValue: document.getElementById('po-api-base').value,
      modelValue: document.getElementById('po-api-model').value,
      hint: document.getElementById('po-api-hint').textContent || '',
      keyType: key?.type || '',
      keyVisible: Boolean(key?.getClientRects().length),
      modal: document.querySelectorAll('dialog[open]').length,
    };
  });
  assert.equal(initial.active, 'deepseek');
  assert.equal(initial.baseHidden, true, 'DeepSeek 默认收起 Base URL');
  assert.equal(initial.modelHidden, true, 'DeepSeek 默认收起模型名');
  assert.equal(initial.baseValue, 'https://api.deepseek.com/v1', '预设自动填 Base URL');
  assert.equal(initial.modelValue, 'deepseek-chat', '预设自动填默认模型');
  assert.match(initial.hint, /DeepSeek 控制台/);
  assert.equal(initial.keyType, 'password');
  assert.equal(initial.keyVisible, true, '默认只露 API Key 输入');
  assert.equal(initial.modal, 0, '同卡展开不是模态');

  await page.click('#planner-onboarding .po-provider[data-provider="openai"]');
  const openai = await page.evaluate(() => ({
    active: [...document.querySelectorAll('#planner-onboarding .po-provider')].find((b) =>
      b.classList.contains('is-active'),
    )?.dataset.provider,
    baseHidden: document.getElementById('po-api-base-field').hidden,
    modelHidden: document.getElementById('po-api-model-field').hidden,
    baseValue: document.getElementById('po-api-base').value,
    modelValue: document.getElementById('po-api-model').value,
    hint: document.getElementById('po-api-hint').textContent || '',
  }));
  assert.equal(openai.active, 'openai');
  assert.equal(openai.baseHidden && openai.modelHidden, true, 'OpenAI 预设同样默认收起');
  assert.equal(openai.baseValue, 'https://api.openai.com/v1');
  assert.equal(openai.modelValue, 'gpt-4o-mini');
  assert.match(openai.hint, /OpenAI 控制台/);

  await page.click('#po-advanced-toggle');
  assert.equal(await page.locator('#po-api-base-field').isVisible(), true, '点高级展开地址');
  assert.equal(await page.locator('#po-api-model-field').isVisible(), true, '点高级展开模型');

  await page.click('#planner-onboarding .po-provider[data-provider="custom"]');
  const custom = await page.evaluate(() => ({
    baseVisible: !document.getElementById('po-api-base-field').hidden,
    modelVisible: !document.getElementById('po-api-model-field').hidden,
    baseValue: document.getElementById('po-api-base').value,
    modelValue: document.getElementById('po-api-model').value,
    modelPlaceholder: document.getElementById('po-api-model').placeholder,
    toggleHidden: document.getElementById('po-advanced-toggle').closest('.po-advanced-row').hidden,
  }));
  assert.equal(custom.baseVisible && custom.modelVisible, true, '自定义直接显示地址与模型');
  assert.equal(custom.baseValue, '');
  assert.equal(custom.modelValue, '');
  assert.equal(custom.modelPlaceholder, '模型名', '自定义占位不误导为某个预设模型');
  assert.equal(custom.toggleHidden, true, '自定义不显示高级折叠');

  // 空字段错误内联
  await page.fill('#po-api-key', 'sk-should-not-send');
  await page.click('#po-api-save');
  await page.waitForFunction(
    () => (document.getElementById('po-note')?.textContent || '').includes('请填写模型名'),
    null,
    { timeout: 5000 },
  );
  assert.equal(seenAuth.length, 0, '校验失败不发外部请求');
  assert.equal(await page.locator('#planner-onboarding').isVisible(), true);

  // 鉴权失败内联，不保存 Key
  await page.fill('#po-api-base', mock.url);
  await page.fill('#po-api-model', 'mock-model');
  await page.fill('#po-api-key', 'sk-g5-wrong-key');
  await page.click('#po-api-save');
  await page.waitForFunction(
    () => (document.getElementById('po-note')?.textContent || '').includes('鉴权失败'),
    null,
    { timeout: 8000 },
  );
  const failed = await page.evaluate(() => ({
    note: document.getElementById('po-note')?.textContent || '',
    body: document.body.innerText || '',
    card: Boolean(document.getElementById('planner-onboarding')),
  }));
  assert.equal(failed.card, true, '失败不关闭引导');
  assert.equal(failed.note.includes('sk-g5-wrong-key'), false);
  assert.equal(failed.body.includes('sk-g5-wrong-key'), false);
  assert.equal(secret.key, '', '失败不保存 Key');

  // 正确 Key：测试并保存成功，关闭引导并轻提示
  await page.fill('#po-api-key', 'sk-g5-good-key');
  await page.click('#po-api-save');
  await page.waitForFunction(() => !document.getElementById('planner-onboarding'), null, {
    timeout: 8000,
  });
  assert.equal(secret.key, 'sk-g5-good-key');
  assert.equal(ready.core.config.settings.onboarding.plannerDone, true);
  assert.equal(ready.core.config.settings.planner.llm.source, 'api');
  assert.equal(ready.core.config.settings.planner.llm.api.provider, 'custom');
  assert.equal(ready.core.config.settings.planner.llm.api.baseUrl, mock.url);
  assert.equal(ready.core.config.settings.planner.llm.api.model, 'mock-model');
  const toast = await page.evaluate(() =>
    [...document.querySelectorAll('.toasts .toast')].map((el) => el.textContent || '').join(' '),
  );
  assert.match(toast, /已接入规划模型/);
  assert.equal(await page.evaluate(() => document.body.innerText.includes('sk-g5-good-key')), false);
  const state = await page.evaluate(async (token) => {
    const res = await fetch('/api/state', { headers: { Authorization: `Bearer ${token}` } });
    return res.text();
  }, ready.token);
  assert.equal(state.includes('sk-g5-good-key'), false, '/api/state 不回显 Key');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#cwd-btn', { timeout: 10_000 });
  await page.waitForTimeout(200);
  assert.equal(await page.locator('#planner-onboarding').count(), 0, '完成后不再弹');
  assert.equal(await page.locator('#planner-skip-hint').isVisible(), false, '配置后不显示跳过提示');
  assert.deepEqual(errors, [], `页面不应有未捕获异常：${errors.join('\n')}`);
  await opened.browser.close();
});

test('G5.1/G5.2 设置规划模型：预设隐藏模型/地址可展开，来源切换/测试连接/清除 Key/超时/简单直跑完整可用', async (t) => {
  const ready = await boot(t, {
    settings: {
      planner: {
        llm: {
          enabled: 'auto',
          source: 'api',
          timeoutMs: 75000,
          api: { provider: 'deepseek', baseUrl: '', model: 'deepseek-chat', timeoutMs: 30000 },
        },
      },
      onboarding: { plannerDone: true },
    },
  });
  const secret = attachPlannerSecret(ready);
  secret.key = 'sk-g5-saved-key';
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await page.click('#open-settings');
  await page.waitForSelector('#settings-dialog[open]');
  await page.evaluate(() => {
    document.getElementById('settings-planner-group')?.scrollIntoView?.({ block: 'center' });
  });
  const preset = await page.evaluate(() => ({
    source: document.getElementById('set-planner-source').value,
    provider: document.getElementById('set-planner-api-provider').value,
    baseVisible: Boolean(document.getElementById('set-planner-api-base-field')?.getClientRects().length),
    modelVisible: Boolean(document.getElementById('set-planner-api-model-field')?.getClientRects().length),
    keyVisible: Boolean(document.getElementById('set-planner-api-key')?.getClientRects().length),
    keyValue: document.getElementById('set-planner-api-key')?.value || '',
    placeholder: document.getElementById('set-planner-api-key')?.placeholder || '',
    modelValue: document.getElementById('set-planner-api-model')?.value || '',
    toggleVisible: Boolean(document.getElementById('set-planner-advanced-toggle')?.getClientRects().length),
    clearVisible: Boolean(document.getElementById('planner-clear-key-btn')?.getClientRects().length),
    testVisible: Boolean(document.getElementById('planner-test-btn')?.getClientRects().length),
    simpleVisible: Boolean(document.getElementById('set-simple-auto-run')?.getClientRects().length),
  }));
  assert.equal(preset.source, 'api');
  assert.equal(preset.provider, 'deepseek');
  assert.equal(preset.baseVisible, false, '设置里 DeepSeek 预设默认隐藏 Base URL');
  assert.equal(preset.modelVisible, false, '设置里 DeepSeek 预设默认隐藏模型名');
  assert.equal(preset.keyVisible, true, '只露 API Key');
  assert.equal(preset.keyValue, '', '设置不回显 Key');
  assert.match(preset.placeholder, /已配置/);
  assert.equal(preset.modelValue, 'deepseek-chat');
  assert.equal(preset.toggleVisible, true);
  assert.equal(preset.clearVisible, true);
  assert.equal(preset.testVisible, true);
  assert.equal(preset.simpleVisible, true);

  await page.click('#set-planner-advanced-toggle');
  assert.equal(await page.locator('#set-planner-api-model-field').isVisible(), true);
  assert.equal(await page.locator('#set-planner-api-base-field').isVisible(), true);
  await page.selectOption('#set-planner-api-provider', 'openai');
  const openai = await page.evaluate(() => ({
    modelValue: document.getElementById('set-planner-api-model')?.value || '',
    baseVisible: Boolean(document.getElementById('set-planner-api-base-field')?.getClientRects().length),
  }));
  assert.equal(openai.modelValue, 'gpt-4o-mini', '切换 OpenAI 自动填默认模型');
  assert.equal(openai.baseVisible, true, '展开状态保持可见');
  await page.selectOption('#set-planner-api-provider', 'custom');
  assert.equal(await page.locator('#set-planner-advanced-row').isVisible(), false, '自定义不显示高级折叠');
  assert.equal(await page.locator('#set-planner-api-base-field').isVisible(), true);

  // 来源切到本机再切回：字段随之显隐，超时/简单直跑开关仍在
  await page.selectOption('#set-planner-source', 'local');
  const local = await page.evaluate(() => ({
    harnessVisible: Boolean(document.getElementById('set-planner-harness-field')?.getClientRects().length),
    apiVisible: Boolean(document.getElementById('set-planner-api-fields')?.getClientRects().length),
  }));
  assert.equal(local.harnessVisible, true);
  assert.equal(local.apiVisible, false);
  await page.selectOption('#set-planner-source', 'api');
  await page.selectOption('#set-planner-api-provider', 'deepseek');
  await page.click('#set-planner-advanced-toggle'); // 收起高级
  assert.equal(await page.locator('#set-planner-api-base-field').isVisible(), false);
  await page.selectOption('#set-planner-api-provider', 'openai');
  await page.fill('#set-planner-api-key', 'sk-g5-new-openai-key');
  await page.click('#save-settings');
  await page.waitForFunction(() => !document.querySelector('#settings-dialog[open]'), null, {
    timeout: 8000,
  });
  assert.equal(ready.core.config.settings.planner.llm.api.provider, 'openai');
  assert.equal(ready.core.config.settings.planner.llm.api.model, 'gpt-4o-mini');
  assert.equal(ready.core.config.settings.planner.llm.api.baseUrl, '', '预设留空走默认地址');
  assert.equal(ready.core.config.settings.planner.llm.timeoutMs, 75000);
  assert.equal(ready.core.config.settings.simpleAutoRun, true);
  assert.equal(secret.key, 'sk-g5-new-openai-key');
  assert.equal(await page.evaluate(() => document.body.innerText.includes('sk-g5-saved-key')), false);

  // 自检修复：保存了自定义 Base URL/模型的预设再次打开设置时自动展开高级，不把自定义配置藏起来
  await page.click('#open-settings');
  await page.waitForSelector('#settings-dialog[open]');
  await page.evaluate(() => {
    document.getElementById('settings-planner-group')?.scrollIntoView?.({ block: 'center' });
  });
  await page.selectOption('#set-planner-api-provider', 'deepseek');
  await page.click('#set-planner-advanced-toggle');
  await page.fill('#set-planner-api-base', 'https://api.deepseek.com/v1-alt');
  await page.fill('#set-planner-api-key', 'sk-g5-saved-key');
  await page.click('#save-settings');
  await page.waitForFunction(() => !document.querySelector('#settings-dialog[open]'), null, {
    timeout: 8000,
  });
  assert.equal(ready.core.config.settings.planner.llm.api.baseUrl, 'https://api.deepseek.com/v1-alt');
  assert.equal(ready.core.config.settings.planner.llm.api.model, 'deepseek-chat');
  await page.click('#open-settings');
  await page.waitForSelector('#settings-dialog[open]');
  const reopened = await page.evaluate(() => ({
    baseVisible: Boolean(document.getElementById('set-planner-api-base-field')?.getClientRects().length),
    modelVisible: Boolean(document.getElementById('set-planner-api-model-field')?.getClientRects().length),
    expanded: document.getElementById('set-planner-advanced-toggle')?.getAttribute('aria-expanded'),
    base: document.getElementById('set-planner-api-base')?.value || '',
    model: document.getElementById('set-planner-api-model')?.value || '',
  }));
  assert.equal(reopened.baseVisible, true, '仅自定义地址的预设自动展开高级');
  assert.equal(reopened.modelVisible, true);
  assert.equal(reopened.expanded, 'true');
  assert.equal(reopened.base, 'https://api.deepseek.com/v1-alt');
  assert.equal(reopened.model, 'deepseek-chat');
  await page.locator('#settings-dialog .icon-btn[data-close]').click();
  await page.waitForFunction(() => !document.querySelector('#settings-dialog[open]'));
  assert.deepEqual(errors, [], `页面不应有未捕获异常：${errors.join('\n')}`);
  await opened.browser.close();
});

test('G5.2 用户视角走查：空态/抽屉人话与出口、复杂运行工具栏按数据出现、无控制台错误/无请求风暴/390 无溢出', async (t) => {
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
  ready.core.__plannerLlmCall = async () => ({
    ok: true,
    text: JSON.stringify({
      title: '软件优化方案设计',
      summary: '五步推进软件优化',
      rationale: '先盘点再设计实施，最后复核交付。',
      nodes: planNodes(5),
    }),
  });
  const opened = await openPage(t, ready, { width: 1360, height: 900 });
  if (!opened) return;
  const { page, errors } = opened;
  const requests = [];
  const onReq = (req) => {
    if (req.url().includes('/api/')) requests.push(req.url());
  };
  page.on('request', onReq);

  // 空态：侧栏/空会话/三个抽屉都有清楚人话与关闭出口，不是空白无响应
  await page.waitForSelector('#cwd-btn', { timeout: 10_000 });
  await page.click('#rail-inbox');
  await page.waitForSelector('#inbox-panel:not([hidden])', { timeout: 8000 });
  const inbox = await page.evaluate(() => ({
    text: (document.getElementById('inbox-panel')?.innerText || '').trim(),
    closeVisible: Boolean(document.getElementById('inbox-close')?.getClientRects().length),
  }));
  assert.ok(inbox.text.length > 0, '收件箱空态有人话');
  assert.equal(inbox.closeVisible, true, '收件箱有关闭出口');
  await page.click('#inbox-close');
  await page.waitForFunction(() => document.getElementById('inbox-panel')?.hidden === true);

  await page.click('#nav-triggers');
  await page.waitForSelector('#automation-drawer:not([hidden])', { timeout: 8000 });
  const automation = await page.evaluate(() => ({
    text: (document.getElementById('automation-drawer')?.innerText || '').trim(),
    closeVisible: Boolean(document.getElementById('automation-close')?.getClientRects().length),
  }));
  assert.ok(automation.text.length > 20, '自动化抽屉有可理解内容');
  assert.equal(automation.closeVisible, true, '自动化抽屉有关闭出口');
  await page.click('#automation-close');
  await page.waitForFunction(() => document.getElementById('automation-drawer')?.hidden === true);

  await page.click('#knowledge-btn');
  await page.waitForSelector('#knowledge-drawer:not([hidden])', { timeout: 8000 });
  const knowledge = await page.evaluate(() => ({
    text: (document.getElementById('knowledge-drawer')?.innerText || '').trim(),
    closeVisible: Boolean(document.getElementById('close-knowledge')?.getClientRects().length),
  }));
  assert.ok(knowledge.text.length > 0, '知识库抽屉空态有人话');
  assert.equal(knowledge.closeVisible, true, '知识库抽屉有关闭出口');
  await page.click('#close-knowledge');
  await page.waitForFunction(() => document.getElementById('knowledge-drawer')?.hidden === true);

  // 复杂任务计划卡 → 确认运行 → 工具栏按数据/阶段出现，标题人话
  await pickAllHarnesses(page);
  await sendPrompt(page, '优化软件');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 15_000 });
  await page.click('#plan-card [data-action="confirm-run"]');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', {
    state: 'detached',
    timeout: 10_000,
  });
  await page.waitForFunction(
    () => (document.getElementById('run-subtitle')?.textContent || '').includes('完成'),
    null,
    { timeout: 15_000 },
  );
  await page.waitForTimeout(300);
  const run = await page.evaluate(() => {
    const vis = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return false;
      const cs = getComputedStyle(el);
      return !el.hidden && cs.display !== 'none' && el.getClientRects().length > 0;
    };
    const labels = [...document.querySelectorAll('#run-result-actions .btn')]
      .filter((b) => b.getClientRects().length > 0 && !b.hidden)
      .map((b) => (b.textContent || '').trim());
    return {
      title: document.getElementById('run-title')?.textContent || '',
      wfTitle: document.getElementById('wf-title')?.textContent || '',
      bodyText: document.body.innerText || '',
      resultLabels: labels,
      evidenceVisible: vis('#evidence-btn'),
      materialsVisible: vis('#materials-btn'),
      artifactsVisible: vis('#artifacts-btn'),
      qualityVisible: vis('#quality-btn'),
      decisionVisible: vis('#decision-btn'),
      moreVisible: vis('#run-more-btn'),
      stopVisible: vis('#stop-btn'),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      subtitle: document.getElementById('run-subtitle')?.textContent || '',
      outputExists: Boolean(document.querySelector('#channels .channel')),
    };
  });
  assert.match(run.subtitle, /完成/);
  assert.equal(run.bodyText.includes('未命名流程'), false, '不出现未命名流程类技术标题');
  assert.ok(run.wfTitle.length > 0 && run.wfTitle !== '未命名流程', '右栏标题人话');
  assert.ok(run.title.length > 0);
  assert.equal(run.qualityVisible, false, '无质量问题时隐藏质量入口');
  assert.equal(run.materialsVisible, false, '无材料时隐藏材料入口');
  assert.equal(run.artifactsVisible, false, '无产物时隐藏产出入口');
  assert.equal(run.moreVisible, true, '保留更多入口');
  assert.equal(run.stopVisible, false, '完成后隐藏停止');
  assert.equal(run.outputExists, true, '结果卡片可见');
  assert.ok(run.overflow <= 1, `主界面不横向溢出（${run.overflow}px）`);
  // 打开更多菜单有可读动作，点击空白/Escape 可收起
  await page.click('#run-more-btn');
  await page.waitForSelector('#run-more-menu:not([hidden])', { timeout: 5000 });
  const more = await page.evaluate(() =>
    [...document.querySelectorAll('#run-more-menu .btn')]
      .filter((b) => b.getClientRects().length > 0 && !b.hidden)
      .map((b) => (b.textContent || '').trim()),
  );
  assert.ok(more.length >= 1, '更多菜单有可见动作');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.getElementById('run-more-menu')?.hidden === true);

  // 停留 2 秒观察请求数：已完成运行无轮询风暴（不继续增长大量请求）
  const before = requests.length;
  await page.waitForTimeout(2000);
  const after = requests.length;
  assert.ok(after - before <= 2, `静止 2 秒无请求风暴（新增 ${after - before} 个）`);
  assert.deepEqual(errors, [], `页面不应有未捕获异常：${errors.join('\n')}`);
  page.off('request', onReq);
  await opened.browser.close();
});
