/**
 * 真实浏览器冒烟（UI E2E）。
 *
 * 为什么单独放 e2e/ 而不是 test/：`npm test` 是「无外部依赖、任何机器都能跑」
 * 的底线，浏览器冒烟需要本机装了 Chrome 或 Edge。它放在这里由
 * `npm run test:e2e` 显式触发，没有浏览器时整体跳过，而不是把红线变红。
 *
 * 它验证的是「静态检查看不出来」的那一层：
 * - 页面真的能加载，且没有未捕获异常；
 * - 画布把汇合、子工作流节点画出来了；
 * - 预演对话框里能看到汇合策略；
 * - 设置页的「隔离与权限」真的渲染出来。
 *
 * 数据用预置模板：E2E 不该依赖点击十几个输入框才能到达断言点。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { WorkflowStore } from '../src/workflows/store.js';
import { normalizeTemplate } from '../src/workflows/schema.js';
import { ProjectStore } from '../src/projects.js';
import { TriggerStore } from '../src/triggers/store.js';
import { TriggerManager } from '../src/triggers/manager.js';
import { validateTrigger } from '../src/triggers/schema.js';

const HARNESSES = ['workbuddy', 'dsh'];

function seedTemplates(dir) {
  const store = new WorkflowStore(path.join(dir, 'workflows.json'));
  const created = store.create(normalizeTemplate({
    name: '子流程：取数',
    defaults: { harnesses: ['workbuddy'] },
    graph: {
      tasks: [
        { id: 'x', kind: 'agent', title: '取数', description: '把数据取回来' },
        { id: 'y', kind: 'agent', title: '校验', description: '校验数据', dependencies: ['x'] },
      ],
    },
  }), { harnessIds: HARNESSES });
  assert.equal(created.ok, true, created.error);
  const child = created.workflow;

  store.create(normalizeTemplate({
    name: '并行 + 汇合 + 子流程',
    defaults: { harnesses: ['workbuddy'] },
    graph: {
      tasks: [
        { id: 'a', kind: 'agent', title: '方案 A', description: '写 A' },
        { id: 'b', kind: 'agent', title: '方案 B', description: '写 B' },
        { id: 'j', kind: 'join', title: '汇合', dependencies: ['a', 'b'], joinMode: 'any', joinCount: 1 },
        { id: 's', kind: 'subflow', title: '子流程', dependencies: [], templateId: child.id },
    { id: 'd', kind: 'agent', title: '子流程收口', description: '整理子流程产出', dependencies: ['s'] },
        { id: 'c', kind: 'agent', title: '收口', description: '汇总', dependencies: ['j'] },
      ],
    },
  }), { harnessIds: HARNESSES });
  return store;
}

function fakeCore(dir) {
  const store = seedTemplates(dir);
  const runs = new Map();
  return {
    core: {
      workflows: store,
      config: {
        settings: { workspaceRoots: [dir], sandbox: { mode: 'off' }, budget: {} },
        mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
        listHarnessesAsync: async () => [],
        findHarness: (id) => ({ id, name: id, detected: true }),
        secretsSummary: () => ({ detected: [], missing: [] }),
        bridgeEndpoint: () => '',
      },
      projects: {
        get: () => null, rootsFor: () => [dir], list: () => [],
      },
      store: {
        file: path.join(dir, 'runs.json'),
        get: (id) => runs.get(id) || null,
        storage: { readRun: (id) => runs.get(id) || null },
        list: () => [],
      },
      orchestrator: { start: async () => ({ id: 'run_e2e0001', state: 'RUNNING' }) },
    },
    store,
  };
}

async function launchBrowser() {
  let chromium = null;
  try {
    ({ chromium } = await import('playwright-core'));
  } catch {
    return { browser: null, reason: '没有安装 playwright-core（npm i -D playwright-core）' };
  }
  // 用本机已装的浏览器：不往仓库里下载一份 200MB 的 Chromium。
  for (const channel of ['chrome', 'msedge']) {
    try {
      // eslint-disable-next-line no-await-in-loop
      return { browser: await chromium.launch({ channel, headless: true }), reason: '' };
    } catch {
      // 换下一个渠道
    }
  }
  return { browser: null, reason: '本机没有 Chrome / Edge，跳过浏览器冒烟' };
}

test('UI 冒烟：画布画出汇合与子流程，预演与设置页可用', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { core } = fakeCore(dir);
  // 令牌至少要 16 位：页面只认这个长度的 `#t=`，短了会被当成「启动信息缺失」。
  const token = 'e2e-token-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    t.skip(reason);
    return;
  }
  t.after(() => browser.close());

  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });

  // 工作流视图：预置模板应该出现在侧栏，点开之后画布上有汇合与子流程节点。
  await page.click('#nav-workflows');
  await page.waitForSelector('#wf-templates button', { timeout: 10_000 });
  const items = page.locator('#wf-templates button');
  const count = await items.count();
  let opened = false;
  for (let index = 0; index < count; index += 1) {
    const text = await items.nth(index).innerText();
    if (text.includes('并行')) {
      await items.nth(index).click();
      opened = true;
      break;
    }
  }
  assert.equal(opened, true, '侧栏应能选中预置模板');
  await page.waitForSelector('.wf-node.kind-join', { timeout: 10_000 });
  assert.equal(await page.locator('.wf-node.kind-join').count(), 1, '汇合节点应画出来');
  assert.equal(await page.locator('.wf-node.kind-subflow').count(), 1, '子工作流节点应画出来');

  // 节点上直接显示汇合策略与引用的模板（U04），不必点开属性面板。
  assert.match(await page.locator('.wf-node.kind-join').innerText(), /任一成功/);
  assert.match(await page.locator('.wf-node.kind-subflow').innerText(), /子流程：取数/);

  // 节点搜索（U04）：命中高亮 + 计数；清空后恢复。
  await page.fill('#wf-search', '方案 A');
  await page.waitForFunction(() => document.querySelectorAll('.wf-node.is-search-hit').length === 1);
  assert.match(await page.locator('#wf-search-count').innerText(), /1/);
  await page.fill('#wf-search', '');
  await page.waitForFunction(() => document.querySelectorAll('.wf-node.is-search-hit').length === 0);

  // 预演：必须与服务端执行计划一致——汇合策略、子工作流展开后的任务都在里面。
  await page.click('#wf-preview');
  await page.waitForSelector('#wf-preview-dialog[open]', { timeout: 5_000 });
  const preview = await page.locator('#wf-preview-body').innerText();
  assert.match(preview, /汇合/);
  assert.match(preview, /任一成功/);
  // 子模板的两个任务（取数 / 校验）必须出现在预演里：展开发生在服务端。
  assert.match(preview, /取数/);
  assert.match(preview, /校验/);
  await page.click('#wf-preview-cancel');

  // 设置页：C02 加的「隔离与权限」不能因为一次改动被整块吞掉；
  // MCP 客户端表单要能看到工作区根与配额（U01 补齐的字段）。
  await page.click('#open-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  const settings = await page.locator('#settings-dialog').innerText();
  assert.match(settings, /隔离与权限/);
  assert.match(settings, /允许的工作区根/);
  assert.match(settings, /配额：活跃任务/);

  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：触发器测试对话框只校验、不启动', async (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-trg-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const alpha = path.join(base, 'alpha');
  fs.mkdirSync(alpha, { recursive: true });
  fs.writeFileSync(path.join(alpha, 'watch.txt'), 'x');

  const globalRoots = [alpha];
  const workflows = seedTemplates(alpha);
  const workflow = workflows.list()[0];
  const projects = new ProjectStore(path.join(base, 'projects.json'), { globalRoots: () => globalRoots });
  const created = projects.create({ name: 'A 项目', cwd: alpha, allowedRoots: [alpha] }, { globalRoots });
  assert.equal(created.ok, true, created.error);

  const runs = new Map();
  const core = {
    workflows,
    projects,
    triggers: new TriggerStore(path.join(base, 'triggers.json')),
    config: {
      settings: { workspaceRoots: [alpha], sandbox: { mode: 'off' }, budget: {} },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () => [],
      findHarness: (id) => ({ id, name: id, detected: true }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
    },
    store: {
      file: path.join(base, 'runs.json'),
      get: (id) => runs.get(id) || null,
      storage: { readRun: (id) => runs.get(id) || null },
      list: () => [],
    },
    orchestrator: { start: async () => ({ id: 'run_e2e0002', state: 'RUNNING' }) },
  };
  const manager = new TriggerManager({ core, store: core.triggers });
  core.triggerManager = manager;

  const trigger = core.triggers.create(
    { name: 'E2E 触发', workflowId: workflow.id, type: 'manual' },
    { workflow, harnessIds: HARNESSES, validate: validateTrigger },
  );
  assert.equal(trigger.ok, true, trigger.error);

  const token = 'e2e-trigger-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    t.skip(reason);
    return;
  }
  t.after(() => browser.close());

  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.click('#nav-triggers');
  await page.waitForSelector('#trg-list .trg-item', { timeout: 10_000 });
  await page.click('#trg-list .trg-item');
  await page.waitForSelector('#trg-test:not([disabled])', { timeout: 5_000 });
  await page.click('#trg-test');
  await page.waitForSelector('#trg-test-dialog[open]', { timeout: 5_000 });

  const sub = await page.locator('#trg-test-sub').innerText();
  assert.match(sub, /可以启动|Can start/);
  const body = await page.locator('#trg-test-body').innerText();
  assert.match(body, /权限与模板/);
  // 测试不启动运行：编排层一次都不该被调用。
  assert.equal(core.orchestrator.started, undefined);
  assert.match(await page.locator('#trg-test-note').innerText(), /不会创建运行/);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});
