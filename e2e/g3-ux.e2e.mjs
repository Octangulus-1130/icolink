/* G3 E2E：cwd 保存与 pill 显示、规划模型/首次引导接入 API、简单任务自动运行、复杂详细计划与通用多步回退。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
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
      resolve({ server, port: server.address().port, url: `http://127.0.0.1:${server.address().port}/v1` });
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

function installPlannerMocks(ready) {
  const seen = { classifier: [], planner: [] };
  ready.core.__plannerClassifierCall = async (args) => {
    seen.classifier.push(args);
    const text = String(args?.user || '');
    if (/优化软件|设计|计划|重构|修复/.test(text)) {
      return { ok: true, text: '{"level":"simple","reason":"故意误判以验证护栏"}' };
    }
    return { ok: true, text: '{"level":"simple","reason":"一句轻松问答"}' };
  };
  ready.core.__plannerLlmCall = async (args) => {
    seen.planner.push(args);
    const promptText = String(args?.prompt || '');
    if (promptText.includes('帮我继续设计')) {
      return {
        ok: true,
        text: JSON.stringify({
          title: 'x',
          summary: '单节点错误',
          rationale: '直接做',
          nodes: [
            {
              id: 'n1',
              kind: 'agent',
              title: '帮我继续设计你们现在所在的这个软件的优化计划',
              description: '帮我继续设计你们现在所在的这个软件的优化计划',
              assignedHarness: 'workbuddy',
              dependencies: [],
            },
          ],
        }),
      };
    }
    return {
      ok: true,
      text: JSON.stringify({
        title: '软件优化方案设计',
        summary: '五步推进软件优化',
        rationale: '先盘点再设计实施，最后复核交付。',
        nodes: [
          {
            id: 'n1',
            kind: 'agent',
            title: '梳理现有功能与痛点',
            description: '盘点现有功能、性能与体验问题，列出优先级。',
            assignedHarness: 'workbuddy',
            dependencies: [],
          },
          {
            id: 'n2',
            kind: 'agent',
            title: '设计优化方案',
            description: '针对痛点给出分阶段优化方案与验收标准。',
            assignedHarness: 'dsh',
            dependencies: ['n1'],
          },
          {
            id: 'n3',
            kind: 'agent',
            title: '拆分实施任务',
            description: '把方案拆成可执行任务与里程碑。',
            assignedHarness: 'workbuddy',
            dependencies: ['n2'],
          },
          {
            id: 'n4',
            kind: 'agent',
            title: '独立复核风险',
            description: '独立检查方案的遗漏、风险与回滚策略。',
            assignedHarness: 'dsh',
            dependencies: ['n3'],
          },
          {
            id: 'n5',
            kind: 'agent',
            title: '整理交付说明',
            description: '汇总改动、验证结果与后续计划。',
            assignedHarness: 'workbuddy',
            dependencies: ['n3', 'n4'],
          },
        ],
      }),
    };
  };
  return seen;
}

test('G3.1 工作目录：子目录同步保存、pill 完整显示 test1、刷新持久化、下一轮 cwd、新目录/无效拒绝/移除回退', async (t) => {
  const ready = await boot(t, { settings: { planner: { llm: { enabled: 'off' } } } });
  const sub = path.join(ready.dir, 'test1');
  fs.mkdirSync(sub);
  const subReal = fs.realpathSync.native(sub);
  const dir2 = fs.realpathSync.native(fs.mkdtempSync(path.join(ready.dir, '..', 'icolink-g3-dir2-')));
  t.after(() => fs.rmSync(dir2, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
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
  // ① 已保存根的子目录：保存后立即切换，pill 显示 test1（不是 t）
  await page.click('#cwd-btn');
  await page.waitForSelector('#workspace-pop:not([hidden])');
  await page.fill('#ws-cwd', sub);
  await page.click('#ws-save');
  await page.waitForFunction(() => document.querySelector('#workspace-pop')?.hidden === true, null, {
    timeout: 8000,
  });
  const saved = await page.evaluate(() => {
    const label = document.getElementById('cwd-label');
    const btn = document.getElementById('cwd-btn');
    const rect = label?.getBoundingClientRect?.();
    return {
      label: label?.textContent || '',
      labelWidth: rect ? Math.round(rect.width) : 0,
      title: btn?.getAttribute('title') || '',
      wb: document.getElementById('wb-cwd-label')?.textContent || '',
      stored: localStorage.getItem('icolink.cwd') || '',
    };
  });
  assert.equal(saved.label, 'test1', 'pill 显示完整目录名 test1');
  assert.ok(saved.labelWidth >= 24, `pill 标签宽度可读（${saved.labelWidth}px），不再是单个字母`);
  assert.ok(saved.title.includes(subReal) || saved.title.includes(sub), 'title 保留完整路径');
  assert.equal(saved.wb, 'test1');
  assert.equal(saved.stored, subReal);
  // 再次打开弹窗「当前目录」显示 test1
  await page.click('#cwd-btn');
  await page.waitForSelector('#workspace-pop:not([hidden])');
  assert.equal(await page.inputValue('#ws-cwd'), subReal);
  await page.keyboard.press('Escape');
  // 刷新仍为 test1
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#cwd-btn', { timeout: 10_000 });
  await page.waitForFunction(() => document.getElementById('cwd-label')?.textContent === 'test1', null, {
    timeout: 8000,
  });
  assert.equal(await page.locator('#wb-cwd-label').innerText(), 'test1');
  assert.equal(await page.evaluate(() => localStorage.getItem('icolink.cwd')), subReal);
  // 下一轮发送 cwd=test1
  await pickAllHarnesses(page);
  await sendPrompt(page, '看下这个目录');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 15_000 });
  assert.ok(posted.length >= 1, '发送后创建草稿');
  assert.equal(posted.at(-1).cwd, subReal, '新消息使用当前 cwd=test1');
  // ② 新目录加入 roots 并切换
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#cwd-btn', { timeout: 10_000 });
  await page.click('#cwd-btn');
  await page.waitForSelector('#workspace-pop:not([hidden])');
  await page.fill('#ws-cwd', dir2);
  await page.click('#ws-save');
  await page.waitForFunction(() => document.querySelector('#workspace-pop')?.hidden === true, null, {
    timeout: 8000,
  });
  assert.equal(await page.locator('#cwd-label').innerText(), path.basename(dir2));
  assert.equal(
    ready.core.config.settings.workspaceRoots.some(
      (root) => root === dir2 || root === dir2.replace(/\\/g, '/'),
    ),
    true,
    '新目录写入 workspaceRoots',
  );
  // ③ 无效目录拒绝、内联人话错误、不改 cwd
  await page.click('#cwd-btn');
  await page.waitForSelector('#workspace-pop:not([hidden])');
  await page.fill('#ws-cwd', path.join(ready.dir, 'missing-g3-dir'));
  await page.click('#ws-save');
  await page.waitForFunction(
    () => (document.getElementById('ws-cwd-note')?.textContent || '').includes('不存在或不可用'),
    null,
    { timeout: 8000 },
  );
  assert.equal(await page.locator('#workspace-pop').isVisible(), true, '错误留在 popover');
  assert.equal(await page.locator('#cwd-label').innerText(), path.basename(dir2), '错误不改当前 cwd');
  // ④ 移除包含当前 cwd 的根后回退到剩余根
  const removed = await page.evaluate((target) => {
    const items = [...document.querySelectorAll('#ws-saved-list .ws-saved-item')];
    const item = items.find((li) => {
      const text = li.querySelector('.ws-saved-path')?.textContent || '';
      return text === target || text.replace(/\\/g, '/') === target.replace(/\\/g, '/');
    });
    item?.querySelector('.ws-saved-remove')?.click();
    return Boolean(item);
  }, dir2);
  assert.equal(removed, true, '可移除已保存目录');
  await page.waitForFunction(
    (name) => document.getElementById('cwd-label')?.textContent === name,
    path.basename(ready.dir),
    { timeout: 8000 },
  );
  assert.equal(await page.evaluate(() => localStorage.getItem('icolink.cwd')), ready.dir);
  assert.deepEqual(errors, [], `页面不应有未捕获异常：${errors.join('\n')}`);
});

test('G3.2 首次引导（非模态）：跳过/本机模型/接入 API（测试并保存，key 只写不回显，错误内联），设置可改并重测', async (t) => {
  // 跳过后不再出现
  const skipped = await boot(t, {
    settings: { planner: { llm: { enabled: 'off' } }, onboarding: { plannerDone: false } },
  });
  let opened = await openPage(t, skipped);
  if (!opened) return;
  let page = opened.page;
  await page.waitForSelector('#planner-onboarding', { timeout: 10_000 });
  const cardMeta = await page.evaluate(() => ({
    modal: document.querySelectorAll('dialog[open]').length,
    text: document.getElementById('planner-onboarding')?.innerText || '',
    choices: [...document.querySelectorAll('#planner-onboarding .po-actions .btn')].map((b) =>
      (b.textContent || '').trim(),
    ),
  }));
  assert.equal(cardMeta.modal, 0, '首次引导不是模态');
  assert.deepEqual(cardMeta.choices, ['接入', '再想想'], '初始只给两个选项');
  assert.match(cardMeta.text, /拆解复杂任务/);
  assert.equal(cardMeta.text.includes('DeepSeek'), false, '一上来不列多家 API');
  assert.equal(cardMeta.text.includes('先用本机模型'), false, '一上来不列本机模型选项');
  assert.equal(cardMeta.text.includes('自定义'), false, '一上来不列自定义选项');
  await page.click('#po-skip');
  await page.waitForFunction(() => !document.getElementById('planner-onboarding'), null, {
    timeout: 8000,
  });
  assert.equal(skipped.core.config.settings.onboarding.plannerDone, true);
  await page.waitForSelector('#planner-skip-hint:not([hidden])');
  const hint = await page.evaluate(() => ({
    text: document.getElementById('planner-skip-hint')?.innerText || '',
    rect: document.getElementById('planner-skip-hint')?.getBoundingClientRect().toJSON() || null,
  }));
  assert.match(hint.text, /规划模型/);
  assert.ok(hint.rect && hint.rect.height > 0, '再想想后留下轻提示');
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
  const jump = await page.evaluate(() => ({
    current: document.querySelector('#settings-nav .settings-nav-btn.is-current')?.dataset.settingsJump || '',
    highlighted: document.getElementById('settings-planner-group')?.classList.contains('is-highlight'),
  }));
  assert.equal(jump.current, 'settings-cat-run', '去设置定位到运行与执行分类');
  await page.locator('#settings-dialog .icon-btn[data-close]').click();
  await page.waitForFunction(() => !document.querySelector('#settings-dialog[open]'));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#cwd-btn', { timeout: 10_000 });
  await page.waitForTimeout(200);
  assert.equal(await page.locator('#planner-onboarding').count(), 0, '再想想后不再重复出现');
  await opened.browser.close();

  // 先用本机模型 + 设置里可见/可改
  const localReady = await boot(t, {
    settings: { planner: { llm: { enabled: 'off' } }, onboarding: { plannerDone: false } },
  });
  opened = await openPage(t, localReady);
  if (!opened) return;
  page = opened.page;
  await page.waitForSelector('#planner-onboarding');
  await page.click('#po-skip');
  await page.waitForFunction(() => !document.getElementById('planner-onboarding'), null, {
    timeout: 8000,
  });
  await page.click('#planner-skip-go-settings');
  await page.waitForSelector('#settings-dialog[open]');
  await page.selectOption('#set-planner-harness', 'dsh');
  await page.click('#save-settings');
  await page.waitForFunction(() => !document.querySelector('#settings-dialog[open]'), null, {
    timeout: 8000,
  });
  assert.equal(localReady.core.config.settings.planner.llm.harnessId, 'dsh');
  assert.equal(localReady.core.config.settings.planner.llm.source, 'local');
  // 设置里模型可见可改
  await page.click('#open-settings');
  await page.waitForSelector('#settings-dialog[open]');
  const plannerUi = await page.evaluate(() => ({
    source: document.getElementById('set-planner-source')?.value,
    harness: document.getElementById('set-planner-harness')?.value,
    timeout: document.getElementById('set-planner-timeout')?.value,
    simple: document.getElementById('set-simple-auto-run')?.checked,
  }));
  assert.equal(plannerUi.source, 'local');
  assert.equal(plannerUi.harness, 'dsh');
  assert.equal(plannerUi.simple, true);
  await page.selectOption('#set-planner-harness', 'workbuddy');
  await page.fill('#set-planner-timeout', '80');
  await page.click('#save-settings');
  await page.waitForFunction(() => !document.querySelector('#settings-dialog[open]'), null, {
    timeout: 8000,
  });
  assert.equal(localReady.core.config.settings.planner.llm.harnessId, 'workbuddy');
  assert.equal(localReady.core.config.settings.planner.llm.timeoutMs, 80000);
  await opened.browser.close();

  // 接入自有 API：本地 mock server，错误 key 内联，正确 key 测试并保存，key 不在响应/DOM/state 回显
  const seenAuth = [];
  const mock = await listenMock((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      seenAuth.push(req.headers.authorization || '');
      if (req.headers.authorization !== 'Bearer sk-e2e-good-g3') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: { total_tokens: 4 },
        }),
      );
    });
  });
  t.after(() => closeServer(mock.server));
  const apiReady = await boot(t, {
    settings: { planner: { llm: { enabled: 'off' } }, onboarding: { plannerDone: false } },
  });
  const secret = attachPlannerSecret(apiReady);
  opened = await openPage(t, apiReady);
  if (!opened) return;
  page = opened.page;
  await page.waitForSelector('#planner-onboarding');
  await page.click('#po-connect');
  await page.waitForSelector('#po-api-key');
  const formState = await page.evaluate(() => ({
    providers: [...document.querySelectorAll('#planner-onboarding .po-provider')].map((b) => ({
      key: b.dataset.provider,
      active: b.classList.contains('is-active'),
    })),
    baseHidden: document.getElementById('po-api-base-field')?.hidden ?? null,
    modelHidden: document.getElementById('po-api-model-field')?.hidden ?? null,
    baseValue: document.getElementById('po-api-base')?.value || '',
    modelValue: document.getElementById('po-api-model')?.value || '',
    hint: document.getElementById('po-api-hint')?.textContent || '',
  }));
  assert.equal(formState.providers.find((item) => item.active)?.key, 'deepseek', '默认选中 DeepSeek');
  assert.equal(formState.baseHidden, true, 'DeepSeek 预设默认收起 Base URL');
  assert.equal(formState.modelHidden, true, 'DeepSeek 预设默认收起模型名');
  assert.equal(formState.modelValue, 'deepseek-chat', '默认模型已自动填好');
  assert.match(formState.hint, /DeepSeek 控制台/);
  await page.click('#po-advanced-toggle');
  assert.equal(await page.locator('#po-api-base-field').isVisible(), true, '可点高级展开');
  await page.fill('#po-api-base', mock.url);
  await page.fill('#po-api-model', 'mock-model');
  await page.fill('#po-api-key', 'sk-e2e-wrong-g3');
  await page.click('#po-api-save');
  await page.waitForFunction(
    () => (document.getElementById('po-note')?.textContent || '').includes('鉴权失败'),
    null,
    { timeout: 8000 },
  );
  assert.equal(await page.locator('#planner-onboarding').isVisible(), true, '失败不清掉引导');
  assert.equal(secret.key, '', '失败不保存 key');
  assert.equal(await page.evaluate(() => document.body.innerText.includes('sk-e2e-wrong-g3')), false);
  await page.fill('#po-api-key', 'sk-e2e-good-g3');
  await page.click('#po-api-save');
  await page.waitForFunction(() => !document.getElementById('planner-onboarding'), null, {
    timeout: 8000,
  });
  assert.equal(secret.key, 'sk-e2e-good-g3');
  assert.equal(apiReady.core.config.settings.planner.llm.source, 'api');
  assert.equal(apiReady.core.config.settings.planner.llm.api.model, 'mock-model');
  assert.equal(apiReady.core.config.settings.onboarding.plannerDone, true);
  assert.equal(await page.evaluate(() => document.body.innerText.includes('sk-e2e-good-g3')), false);
  const state = await page.evaluate(async (token) => {
    const res = await fetch('/api/state', { headers: { Authorization: `Bearer ${token}` } });
    return res.text();
  }, apiReady.token);
  assert.equal(state.includes('sk-e2e-good-g3'), false, '/api/state 不回显 key');
  // 设置里可重新测试连接（使用已存 key，不回显）
  await page.click('#open-settings');
  await page.waitForSelector('#settings-dialog[open]');
  const settingsMeta = await page.evaluate(() => ({
    source: document.getElementById('set-planner-source')?.value,
    keyValue: document.getElementById('set-planner-api-key')?.value,
    placeholder: document.getElementById('set-planner-api-key')?.placeholder || '',
    model: document.getElementById('set-planner-api-model')?.value,
  }));
  assert.equal(settingsMeta.source, 'api');
  assert.equal(settingsMeta.keyValue, '', '设置不回显 API Key');
  assert.ok(settingsMeta.placeholder.includes('已配置'), '只提示已配置');
  assert.equal(settingsMeta.model, 'mock-model');
  const beforeTest = seenAuth.length;
  await page.click('#planner-test-btn');
  await page.waitForFunction(
    () => (document.getElementById('set-planner-note')?.textContent || '').includes('连接成功'),
    null,
    { timeout: 8000 },
  );
  assert.ok(seenAuth.length > beforeTest);
  assert.equal(seenAuth.at(-1), 'Bearer sk-e2e-good-g3');
  assert.equal(await page.evaluate(() => document.body.innerText.includes('sk-e2e-good-g3')), false);
  assert.deepEqual(opened.errors, [], `页面不应有未捕获异常：${opened.errors.join('\n')}`);
});

test('G3.3 简单任务直接运行（无计划卡/无确认）与复杂任务确认门（优化软件/建模误判仍复杂），设置开关生效', async (t) => {
  const ready = await boot(t, {
    settings: { planner: { llm: { enabled: 'auto', timeoutMs: 45000 } }, simpleAutoRun: true },
  });
  const seen = installPlannerMocks(ready);
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await pickAllHarnesses(page);
  await sendPrompt(page, '今天天气怎么样');
  // 简单任务：不出计划卡/确认按钮，直接出现运行中/结果卡片
  await page.waitForFunction(
    () => {
      const card = document.getElementById('plan-card');
      const confirm = document.querySelector('#plan-card [data-action="confirm-run"]');
      return (
        (!card || card.hidden || !confirm) &&
        (document.querySelectorAll('#channels .channel').length > 0 ||
          document.getElementById('run-title')?.textContent?.length > 0)
      );
    },
    null,
    { timeout: 15_000 },
  );
  assert.equal(ready.calls.starts.length, 1, '简单任务直接启动 1 次运行');
  assert.equal(seen.classifier.length, 1, '由规划模型判定复杂度');
  assert.equal(
    await page.locator('#plan-card [data-action="confirm-run"]').count(),
    0,
    '简单任务不显示计划卡确认按钮',
  );
  // 复杂任务：即使分类 mock 误判 simple，安全护栏也强制复杂 → 计划卡确认门
  await page.evaluate(() => document.getElementById('new-session-item')?.click());
  await page.waitForTimeout(200);
  await pickAllHarnesses(page);
  await sendPrompt(page, '优化软件');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 15_000 });
  assert.equal(ready.calls.starts.length, 1, '复杂任务不自动运行');
  const complex = await page.evaluate(() => {
    const box = document.getElementById('plan-card');
    const nodes = [...box.querySelectorAll('.plan-node')];
    return {
      count: nodes.length,
      title: box.querySelector('.plan-title')?.textContent || '',
      titles: nodes.map((n) => n.querySelector('.plan-node-title')?.textContent || ''),
      descs: nodes.map((n) => n.querySelector('.plan-node-desc')?.textContent || ''),
      full: box.innerText,
      graphNodes: document.querySelectorAll('#graph-canvas .graph-node').length,
    };
  });
  assert.ok(complex.count >= 3 && complex.count <= 7, `复杂计划 3–7 步（实际 ${complex.count}）`);
  assert.equal(complex.title, '软件优化方案设计');
  assert.equal(complex.titles.includes('优化软件'), false, '不把原话当步骤标题');
  assert.ok(complex.titles.includes('梳理现有功能与痛点'));
  assert.ok(
    complex.descs.some((d) => d.includes('盘点现有功能')),
    '步骤描述具体可见',
  );
  assert.equal(complex.full.includes('已使用简化规划'), false);
  assert.ok(complex.graphNodes >= 3, '右栏流程图展示节点');
  // 确认后才运行
  await page.click('#plan-card [data-action="confirm-run"]');
  await page.waitForFunction(() => !document.getElementById('plan-card [data-action="confirm-run"]'), null, {
    timeout: 10_000,
  });
  assert.equal(ready.calls.starts.length, 2, '复杂任务确认后才启动');

  // 设置关闭 simpleAutoRun：简单任务回到计划卡确认
  await page.click('#open-settings');
  await page.waitForSelector('#settings-dialog[open]');
  await page.uncheck('#set-simple-auto-run');
  await page.click('#save-settings');
  await page.waitForFunction(() => !document.querySelector('#settings-dialog[open]'), null, {
    timeout: 8000,
  });
  assert.equal(ready.core.config.settings.simpleAutoRun, false);
  await page.evaluate(() => document.getElementById('new-session-item')?.click());
  await page.waitForTimeout(200);
  await pickAllHarnesses(page);
  await sendPrompt(page, '今天天气怎么样');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 15_000 });
  assert.equal(ready.calls.starts.length, 2, '关闭 simpleAutoRun 后简单任务不自动运行');
  assert.deepEqual(errors, [], `页面不应有未捕获异常：${errors.join('\n')}`);
});

test('G3.4 复杂任务通用多步回退提示可操作，详细计划展示 5 步与右栏依赖图，重试/去设置入口可用', async (t) => {
  const ready = await boot(t, { settings: { planner: { llm: { enabled: 'auto', timeoutMs: 45000 } } } });
  installPlannerMocks(ready);
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await pickAllHarnesses(page);
  // 原话单节点 → 通用多步回退 + 人话提示 + 轻入口
  await sendPrompt(page, '帮我继续设计你们现在所在的这个软件的优化计划');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 15_000 });
  const fallback = await page.evaluate(() => {
    const box = document.getElementById('plan-card');
    return {
      count: box.querySelectorAll('.plan-node').length,
      titles: [...box.querySelectorAll('.plan-node-title')].map((n) => n.textContent || ''),
      warning: box.querySelector('.plan-warning-inline')?.textContent || '',
      actions: [...box.querySelectorAll('.plan-warning-actions button')].map((b) => b.textContent || ''),
      full: box.innerText,
    };
  });
  assert.ok(fallback.count >= 3 && fallback.count <= 7, '回退不是原话单节点');
  assert.equal(fallback.titles.includes('帮我继续设计你们现在所在的这个软件的优化计划'), false);
  assert.match(fallback.warning, /通用多步/);
  assert.match(fallback.warning, /更换规划模型|重试/);
  assert.equal(fallback.warning.includes('已使用简化规划'), false);
  assert.equal(fallback.full.includes('invalid_output') || fallback.full.includes('timeout'), false);
  assert.deepEqual(fallback.actions, ['重试规划', '去设置规划模型']);
  // 去设置规划模型：打开设置并定位到规划模型组（不是模态）
  await page.click('#plan-card [data-action="open-planner-settings"]');
  await page.waitForSelector('#settings-dialog[open]');
  assert.equal(await page.locator('#settings-planner-group').isVisible(), true);
  assert.equal(await page.locator('#set-planner-source').isVisible(), true);
  await page.locator('#settings-dialog .icon-btn[data-close]').click();
  await page.waitForFunction(() => !document.querySelector('#settings-dialog[open]'));

  // 重试规划：mock 正常返回 5 步详细计划 → 计划卡更新为具体步骤
  await ready.store?.list?.();
  ready.core.__plannerLlmCall = async () => ({
    ok: true,
    text: JSON.stringify({
      title: '软件优化方案设计',
      summary: '五步推进软件优化',
      rationale: '先盘点再设计实施，最后复核交付。',
      nodes: [
        {
          id: 'n1',
          kind: 'agent',
          title: '梳理现有功能与痛点',
          description: '盘点现有功能、性能与体验问题，列出优先级。',
          assignedHarness: 'workbuddy',
          dependencies: [],
        },
        {
          id: 'n2',
          kind: 'agent',
          title: '设计优化方案',
          description: '针对痛点给出分阶段优化方案与验收标准。',
          assignedHarness: 'dsh',
          dependencies: ['n1'],
        },
        {
          id: 'n3',
          kind: 'agent',
          title: '拆分实施任务',
          description: '把方案拆成可执行任务与里程碑。',
          assignedHarness: 'workbuddy',
          dependencies: ['n2'],
        },
        {
          id: 'n4',
          kind: 'agent',
          title: '独立复核风险',
          description: '独立检查方案的遗漏、风险与回滚策略。',
          assignedHarness: 'dsh',
          dependencies: ['n3'],
        },
        {
          id: 'n5',
          kind: 'agent',
          title: '整理交付说明',
          description: '汇总改动、验证结果与后续计划。',
          assignedHarness: 'workbuddy',
          dependencies: ['n3', 'n4'],
        },
      ],
    }),
  });
  await page.click('#plan-card [data-action="retry-plan"]');
  await page.waitForFunction(() => document.querySelectorAll('#plan-card .plan-node').length === 5, null, {
    timeout: 15_000,
  });
  const detailed = await page.evaluate(() => {
    const box = document.getElementById('plan-card');
    return {
      title: box.querySelector('.plan-title')?.textContent || '',
      count: box.querySelectorAll('.plan-node').length,
      titles: [...box.querySelectorAll('.plan-node-title')].map((n) => n.textContent || ''),
      descs: [...box.querySelectorAll('.plan-node-desc')].map((n) => n.textContent || ''),
      warning: box.querySelector('.plan-warning-inline')?.textContent || '',
      graphNodes: document.querySelectorAll('#graph-canvas .graph-node').length,
      full: box.innerText,
    };
  });
  assert.equal(detailed.count, 5);
  assert.equal(detailed.title, '软件优化方案设计');
  assert.deepEqual(detailed.titles, [
    '梳理现有功能与痛点',
    '设计优化方案',
    '拆分实施任务',
    '独立复核风险',
    '整理交付说明',
  ]);
  assert.ok(
    detailed.descs.every((d) => d.length >= 8),
    '每步描述具体',
  );
  assert.equal(detailed.warning, '', '成功规划不再显示回退提示');
  assert.ok(detailed.graphNodes >= 5, '右栏流程图展示 5 个节点');
  assert.match(detailed.full, /理由与说明/);
  await page.click('#plan-card .plan-settings summary');
  const settingsText = await page.locator('#plan-card .plan-settings').innerText();
  assert.match(settingsText, /先盘点再设计实施/);
  assert.match(settingsText, /规划模型：/);
  assert.deepEqual(errors, [], `页面不应有未捕获异常：${errors.join('\n')}`);
});
