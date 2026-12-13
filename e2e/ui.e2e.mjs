/**
 * 真实浏览器冒烟（UI E2E）。
 *
 * 为什么单独放 e2e/ 而不是 test/：`npm test` 是「无外部依赖、任何机器都能跑」
 * 的底线，浏览器冒烟需要本机装了 Chrome 或 Edge。它放在这里由
 * `npm run test:e2e` 显式触发；本地没有浏览器时整体跳过，但 CI 会设
 * `ICOLINK_E2E_REQUIRED=1` 把「跳过」变成失败（跳过等于没验证）。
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
import { ConfigStore } from '../src/config.js';
import { ProjectShareStore } from '../src/projects/shares.js';
import { publicRun } from '../src/store.js';

const HARNESSES = ['workbuddy', 'dsh'];

function seedTemplates(dir) {
  const store = new WorkflowStore(path.join(dir, 'workflows.json'));
  const created = store.create(
    normalizeTemplate({
      name: '子流程：取数',
      defaults: { harnesses: ['workbuddy'] },
      graph: {
        tasks: [
          { id: 'x', kind: 'agent', title: '取数', description: '把数据取回来' },
          { id: 'y', kind: 'agent', title: '校验', description: '校验数据', dependencies: ['x'] },
        ],
      },
    }),
    { harnessIds: HARNESSES },
  );
  assert.equal(created.ok, true, created.error);
  const child = created.workflow;

  store.create(
    normalizeTemplate({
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
    }),
    { harnessIds: HARNESSES },
  );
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
        get: () => null,
        rootsFor: () => [dir],
        list: () => [],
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
      return { browser: await chromium.launch({ channel, headless: true }), reason: '' };
    } catch {
      // 换下一个渠道
    }
  }
  return { browser: null, reason: '本机没有 Chrome / Edge，跳过浏览器冒烟' };
}

/**
 * 没有浏览器时的处理。
 *
 * 本地开发机可以不装浏览器，跳过是合理的；但 CI 里「跳过」等于「没验证」——
 * 流水线全绿会让人以为 UI 已经测过了。`ICOLINK_E2E_REQUIRED=1` 时把跳过
 * 变成失败（CI 的 e2e 作业会设这个变量）。
 */
function skipWithoutBrowser(t, reason) {
  if (process.env.ICOLINK_E2E_REQUIRED === '1') {
    assert.fail(`浏览器冒烟是必需的，但当前环境起不了浏览器：${reason}`);
  }
  t.skip(reason);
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
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());

  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });

  // 执行环境摘要（UI-04）：运行前就能看到这次实际生效的隔离与权限。
  await page.waitForSelector('#env-summary', { timeout: 10_000 });
  await page.locator('#env-summary summary').click();
  const envText = await page.locator('#env-summary').innerText();
  assert.match(envText, /本次执行环境/);
  assert.match(envText, /系统级沙箱/);
  assert.match(envText, /工作区限制/);
  assert.match(envText, /任务预算/);

  // VIS-07 边界：禁用按钮不再靠整体透明度，文字对比度要真的可读。
  const disabledState = await page.evaluate(() => {
    const el = document.querySelector('#send-btn');
    const style = getComputedStyle(el);
    const parse = (value) => {
      const nums = (value.match(/[\d.]+/g) || []).map(Number);
      // color(srgb 0.92 0.95 0.98) 的分量是 0..1，rgb() 是 0..255。
      return nums.length === 3 && nums.every((n) => n <= 1) ? nums.map((n) => n * 255) : nums;
    };
    const lum = ([r, g, b]) => {
      const [R, G, B] = [r, g, b].map((v) => {
        const c = v / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * R + 0.7152 * G + 0.0722 * B;
    };
    const [r, g, b] = parse(style.color);
    const [br, bg, bb] = parse(style.backgroundColor);
    const [light, dark] = [lum([r, g, b]), lum([br, bg, bb])].sort((x, y) => y - x);
    return {
      disabled: el.disabled,
      opacity: style.opacity,
      ratio: (light + 0.05) / (dark + 0.05),
    };
  });
  assert.equal(disabledState.disabled, true, '未输入时发送按钮应禁用');
  assert.equal(disabledState.opacity, '1', '禁用按钮不应再整体降透明度');
  assert.ok(disabledState.ratio >= 4.5, `禁用按钮文字对比度应 ≥ 4.5，实际 ${disabledState.ratio.toFixed(2)}`);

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

  // VIS-03：统一节点结构（类型图标 + 状态徽标），且打开模板会自动适应画布。
  const nodeCount = await page.locator('.wf-node').count();
  assert.equal(await page.locator('.wf-node .wf-node-icon svg use').count(), nodeCount);
  assert.equal(await page.locator('.wf-node .wf-node-status').count(), nodeCount);

  // 检查器（Batch 4d）：点一个节点，右侧必须真的画出标题字段与说明卡，
  // 而不是只有面板容器。节点面板迁到 workflows/inspector.js 后，这条是唯一回归。
  await page.locator('.wf-node.kind-join').click();
  await page.waitForFunction(
    () => (document.querySelector('#wf-inspector')?.innerText || '').includes('标题'),
    null,
    { timeout: 5_000 },
  );
  const inspectorText = await page.locator('#wf-inspector').innerText();
  assert.match(inspectorText, /这个节点做什么/, '说明卡应渲染');
  assert.match(inspectorText, /汇合|全部|上游/, '汇合节点应说明判定方式');
  const canvasBox = await page.locator('#wf-canvas').boundingBox();
  const nodeBoxes = await page
    .locator('.wf-node')
    .evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().toJSON()));
  for (const box of nodeBoxes) {
    assert.ok(box.left >= canvasBox.x - 2, '节点应在画布内（左）');
    assert.ok(box.right <= canvasBox.x + canvasBox.width + 2, '节点应在画布内（右）');
    assert.ok(box.top >= canvasBox.y - 2, '节点应在画布内（上）');
    assert.ok(box.bottom <= canvasBox.y + canvasBox.height + 2, '节点应在画布内（下）');
  }

  // 远景（<60%）只留图标/标题/状态点；中景保留一行说明。
  for (let index = 0; index < 7; index += 1) await page.click('#wf-zoom-out');
  await page.waitForSelector('.wf-canvas.is-zoom-far', { timeout: 5_000 });
  assert.equal(
    await page
      .locator('.wf-node.kind-agent .wf-node-body')
      .first()
      .evaluate((node) => getComputedStyle(node).display),
    'none',
    '远景应隐藏节点说明',
  );
  await page.click('#wf-fit');
  await page.waitForFunction(() => !document.querySelector('.wf-canvas')?.classList.contains('is-zoom-far'));

  // 连线选中：加粗 + 强调色，且不影响之后的节点操作。
  await page.locator('#wf-edges .wf-edge-hit').first().click({ force: true });
  await page.waitForSelector('#wf-edges .wf-edge.is-selected', { timeout: 5_000 });
  assert.equal(await page.locator('#wf-edges .wf-edge.is-selected').count(), 1);

  // 节点上直接显示汇合策略与引用的模板（U04），不必点开属性面板。
  assert.match(await page.locator('.wf-node.kind-join').innerText(), /任一成功/);
  assert.match(await page.locator('.wf-node.kind-subflow').innerText(), /子流程：取数/);

  // 节点说明（UI-05）：点开汇合，先用一句话说清「任一成功」与上游是谁，
  // 而不是让人从 joinMode=any 反推。
  await page.locator('.wf-node.kind-join').click();
  await page.waitForSelector('.wf-explain', { timeout: 5_000 });
  const joinExplain = await page.locator('.wf-explain').innerText();
  assert.match(joinExplain, /任意一个上游成功就继续/);
  assert.match(joinExplain, /上游：方案 A、方案 B/);
  assert.match(joinExplain, /被条件跳过的分支不算成功/);

  // 小地图（U04）：节点矩形 + 视口矩形；点一下会平移画布。
  await page.waitForSelector('#wf-minimap:not([hidden])');
  assert.equal(await page.locator('#wf-minimap .mm-node').count(), 6);
  assert.equal(await page.locator('#wf-minimap .mm-view').count(), 1);

  // 节点搜索（U04）：命中高亮 + 计数；清空后恢复。
  await page.fill('#wf-search', '方案 A');
  await page.waitForFunction(() => document.querySelectorAll('.wf-node.is-search-hit').length === 1);
  assert.match(await page.locator('#wf-search-count').innerText(), /1/);
  await page.fill('#wf-search', '');
  await page.waitForFunction(() => document.querySelectorAll('.wf-node.is-search-hit').length === 0);

  // 键盘连线（C04-1）：出口 Enter 选起点，目标节点 Enter 落点。
  const edgeCount = await page.locator('#wf-edges path.wf-edge').count();
  await page.locator('.wf-node[data-id="b"] .wf-port.out').focus();
  await page.keyboard.press('Enter');
  await page.locator('.wf-node[data-id="d"]').focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(
    (before) => document.querySelectorAll('#wf-edges path.wf-edge').length === before + 1,
    edgeCount,
  );
  assert.match(await page.locator('.wf-node[data-id="d"]').innerText(), /依赖 2/);

  // 拖动中断（C01-3）：pointercancel 后节点回到按下时的位置，不留拖动态。
  const beforeDrag = await page.evaluate(() => {
    const node = document.querySelector('.wf-node[data-id="a"]');
    return { left: node.style.left, top: node.style.top };
  });
  await page.evaluate(() => {
    const node = document.querySelector('.wf-node[data-id="a"]');
    const rect = node.getBoundingClientRect();
    node.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: rect.left + 10,
        clientY: rect.top + 10,
      }),
    );
    window.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        cancelable: true,
        clientX: rect.left + 120,
        clientY: rect.top + 120,
      }),
    );
    window.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true }));
  });
  const afterDrag = await page.evaluate(() => {
    const node = document.querySelector('.wf-node[data-id="a"]');
    return {
      left: node.style.left,
      top: node.style.top,
      dragging: node.classList.contains('is-dragging'),
    };
  });
  assert.deepEqual({ left: afterDrag.left, top: afterDrag.top }, beforeDrag, '取消拖动要回到原位');
  assert.equal(afterDrag.dragging, false, '拖动状态必须复位');

  // 网格步长（U04 尾项）：换档后背景点阵立刻跟着变，并记住选择。
  await page.selectOption('#wf-grid', '40');
  const gridState = await page.evaluate(() => ({
    css: getComputedStyle(document.getElementById('wf-canvas')).getPropertyValue('--wf-grid').trim(),
    background: getComputedStyle(document.getElementById('wf-canvas')).backgroundSize,
    stored: localStorage.getItem('icolink.wf.grid'),
  }));
  assert.equal(gridState.css, '40px');
  assert.equal(gridState.background, '40px 40px');
  assert.equal(gridState.stored, '40');
  await page.selectOption('#wf-grid', '20');

  // 多选（U04）：Shift 点选两个节点 → 标 is-multi；Delete 批量删除后撤销回来。
  await page.locator('.wf-node[data-id="a"]').click();
  await page.locator('.wf-node[data-id="b"]').click({ modifiers: ['Shift'] });
  assert.equal(await page.locator('.wf-node.is-multi').count(), 1, '主选之外的节点标 is-multi');
  await page.locator('.wf-node[data-id="b"]').press('Delete');
  await page.waitForSelector('#confirm-dialog[open]');
  assert.match(await page.locator('#confirm-detail').innerText(), /相连的线/);
  await page.click('#confirm-ok');
  await page.waitForFunction(() => document.querySelectorAll('.wf-node').length === 4);
  await page.locator('#wf-canvas').focus();
  await page.keyboard.press('Control+z');
  await page.waitForFunction(() => document.querySelectorAll('.wf-node').length === 6, null, {
    timeout: 5_000,
  });

  // 属性分组折叠（U04）：点节点后按段折叠，再展开。
  await page.locator('.wf-node[data-id="a"]').click();
  await page.waitForSelector('#wf-inspector details.wf-inspector-section');
  const sectionCount = await page.locator('#wf-inspector details.wf-inspector-section').count();
  assert.ok(sectionCount >= 2, `属性面板应有可折叠分组，实际 ${sectionCount}`);
  const firstSection = page.locator('#wf-inspector details.wf-inspector-section').first();
  await firstSection.locator('summary').click();
  assert.equal(await firstSection.evaluate((el) => el.open), false, '点标题应折叠');
  await firstSection.locator('summary').click();
  assert.equal(await firstSection.evaluate((el) => el.open), true, '再点应展开');

  // 小地图点击定位：世界层的 transform 会变（放在最后，平移可能把节点挪到
  // 小地图下面，影响后续点击）。
  const beforePan = await page.evaluate(() => document.getElementById('wf-world').style.transform);
  const mapBox = await page.locator('#wf-minimap').boundingBox();
  await page.mouse.click(mapBox.x + 6, mapBox.y + 6);
  const afterPan = await page.evaluate(() => document.getElementById('wf-world').style.transform);
  assert.notEqual(afterPan, beforePan, '点小地图应当平移画布');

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

  // 视图内换模板也要走三选一（UI-01），不能悄悄丢掉草稿。
  await page.locator('.wf-template').filter({ hasText: '子流程：取数' }).click();
  await page.waitForSelector('#unsaved-dialog[open]', { timeout: 5_000 });
  assert.match(await page.locator('#unsaved-save').innerText(), /保存并继续/);
  await page.click('#unsaved-cancel');
  assert.equal(await page.locator('#unsaved-dialog[open]').count(), 0);
  assert.equal(await page.locator('.wf-node.kind-join').count(), 1, '取消后应留在原模板');

  // 示例对话框：列表渲染与关闭（模板生命周期迁到 workflows/templates.js 后的回归）。
  await page.click('#wf-examples');
  await page.waitForSelector('#wf-example-dialog[open]', { timeout: 5_000 });
  assert.ok((await page.locator('#wf-example-list .wf-example').count()) > 0, '示例列表应有卡片');
  await page.click('#wf-example-close');
  assert.equal(await page.locator('#wf-example-dialog[open]').count(), 0);

  // 未保存修改（UI-01）：自动布局会改节点位置 → dirty；切视图必须询问。
  await page.click('#wf-layout');
  await page.click('#nav-sessions');
  await page.waitForSelector('#unsaved-dialog[open]', { timeout: 5_000 });
  await page.click('#unsaved-cancel');
  assert.equal(await page.locator('#view-workflows').isVisible(), true, '取消后应留在画布');

  // 设置页：C02 加的「隔离与权限」不能因为一次改动被整块吞掉；
  // MCP 客户端表单要能看到工作区根与配额（U01 补齐的字段）。
  await page.click('#open-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  const settings = await page.locator('#settings-dialog').innerText();
  assert.match(settings, /隔离与权限/);
  assert.equal(await page.locator('#mcp-client-id').isVisible(), false, '默认只显示基础设置');
  // 搜索优先于层级：还没开高级，搜 mcp 也能看到。
  await page.fill('#set-search', 'mcp');
  assert.equal(await page.locator('#mcp-client-id').isVisible(), true, '搜索命中不受层级限制');
  await page.fill('#set-search', '');
  await page.check('#set-advanced');
  assert.equal(await page.locator('#set-search-note').isHidden(), true);
  const advancedText = await page.locator('#settings-dialog').innerText();
  assert.match(advancedText, /允许的工作区根/);
  assert.match(advancedText, /配额：活跃任务/);

  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：触发器测试对话框只校验、不启动', async (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-trg-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const alpha = path.join(base, 'alpha');
  const beta = path.join(base, 'beta');
  fs.mkdirSync(path.join(alpha, 'docs'), { recursive: true });
  fs.mkdirSync(beta, { recursive: true });
  fs.writeFileSync(path.join(alpha, 'watch.txt'), 'x');
  fs.writeFileSync(path.join(alpha, 'docs', 'report.md'), '# 报告');
  // 目录里有疑似凭据：预检必须让人显式确认，不能只给一条警告。
  fs.writeFileSync(path.join(alpha, 'docs', '.env'), 'TOKEN=do-not-share');

  const globalRoots = [alpha, beta];
  const workflows = seedTemplates(alpha);
  const workflow = workflows.list()[0];
  const projects = new ProjectStore(path.join(base, 'projects.json'), { globalRoots: () => globalRoots });
  const created = projects.create({ name: 'A 项目', cwd: alpha, allowedRoots: [alpha] }, { globalRoots });
  assert.equal(created.ok, true, created.error);
  const target = projects.create({ name: 'B 项目', cwd: beta, allowedRoots: [beta] }, { globalRoots });
  assert.equal(target.ok, true, target.error);
  // 预置一条 A → B 的共享，供撤销用例使用。
  const projectShares = new ProjectShareStore(path.join(base, 'shares.json'), {
    projects,
    globalRoots: () => globalRoots,
  });
  projectShares.create({
    fromProjectId: created.project.id,
    toProjectId: target.project.id,
    paths: ['docs'],
    allowSensitive: true,
  });

  const runs = new Map();
  const orchestrator = {
    started: [],
    async start(input) {
      this.started.push(input);
      // publicRun() 会读 harnessIds：缺了它路由会在运行已启动之后抛 500，
      // 界面上就是「跑起来了但弹出服务内部错误」。夹具按真实形状给。
      return {
        id: 'run_e2e0002',
        state: 'RUNNING',
        harnessIds: ['claude'],
        tasks: [],
        steps: [],
      };
    },
  };
  const core = {
    workflows,
    projects,
    projectShares,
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
    orchestrator,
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
    skipWithoutBrowser(t, reason);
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
  // VIS-05：表单分区与「仅手动」健康标题；分区不是新字段，原有控件都还在。
  assert.equal((await page.locator('.trg-section-title').count()) >= 4, true);
  assert.match(await page.locator('#trg-status').innerText(), /仅手动触发/);
  assert.match(await page.locator('#trg-list .trg-item').first().innerText(), /仅手动/);
  await page.click('#trg-test');
  await page.waitForSelector('#trg-test-dialog[open]', { timeout: 5_000 });

  const sub = await page.locator('#trg-test-sub').innerText();
  assert.match(sub, /可以启动|Can start/);
  const body = await page.locator('#trg-test-body').innerText();
  assert.match(body, /权限与模板/);
  // 测试不启动运行：编排层一次都不该被调用。
  assert.equal(orchestrator.started.length, 0);
  assert.match(await page.locator('#trg-test-note').innerText(), /不会创建运行/);

  // 未保存修改（UI-01）：切视图必须三选一，不能悄悄丢草稿，也不能悄悄离开。
  await page.click('#trg-test-close');
  await page.fill('#trg-name', '草稿-未保存');
  await page.waitForSelector('#trg-form-hint:not([hidden])');
  await page.click('#nav-sessions');
  await page.waitForSelector('#unsaved-dialog[open]', { timeout: 5_000 });
  // 取消：留在触发器视图，草稿还在。
  await page.click('#unsaved-cancel');
  assert.equal(await page.locator('#view-triggers').isVisible(), true);
  assert.equal(await page.locator('#trg-name').inputValue(), '草稿-未保存');

  // 放弃修改：离开并丢掉草稿；再回来看到的是已保存的配置。
  await page.click('#nav-sessions');
  await page.waitForSelector('#unsaved-dialog[open]');
  await page.click('#unsaved-discard');
  await page.waitForFunction(() => document.body.dataset.view === 'sessions');
  const refreshed = page.waitForResponse(
    (resp) => resp.url().includes('/api/triggers') && resp.request().method() === 'GET',
  );
  await page.click('#nav-triggers');
  await refreshed;
  await page.waitForTimeout(150);
  assert.notEqual(
    await page.locator('#trg-name').inputValue(),
    '草稿-未保存',
    '放弃修改后不能再把草稿带回来',
  );

  // 口令只写 + 人工触发（复审 P1/P2）：编辑不能清空口令，界面也必须点得动。
  const secured = core.triggers.create(
    {
      name: 'E2E 口令',
      workflowId: workflow.id,
      type: 'webhook',
      secret: 's3cret',
      limits: { minIntervalSec: 0, maxRunsPerHour: 10 },
    },
    { workflow, harnessIds: HARNESSES, validate: validateTrigger },
  );
  assert.equal(secured.ok, true, secured.error);
  // 已经切走过一次，这里没有脏标记：回会话再进触发器，强制刷新列表。
  await page.click('#nav-sessions');
  await page.click('#nav-triggers');
  await page.waitForSelector(`#trg-list .trg-item[data-id="${secured.trigger.id}"]`);
  await page.click(`#trg-list .trg-item[data-id="${secured.trigger.id}"]`);
  assert.equal(await page.locator('#trg-secret').inputValue(), '', '编辑时不能回填明文口令');
  assert.match(await page.locator('#trg-secret-state').innerText(), /已设置口令/);
  assert.equal(await page.locator('#trg-secret-clear').isVisible(), true);
  assert.match(await page.locator('.trg-health-text strong').innerText(), /等待外部调用/);

  // Webhook 接入信息（UI-03）：路径、两个头、去重窗口要直接写出来，
  // 不能让人去翻 README；口令仍然是只写字段，界面上只出现占位符。
  const webhookText = await page.locator('#trg-status').innerText();
  assert.match(webhookText, /Webhook 接入信息/);
  assert.match(webhookText, /\/api\/triggers\/trg_[a-z0-9]+\/fire/);
  assert.match(webhookText, /Authorization/);
  assert.match(webhookText, /Bearer/);
  assert.match(webhookText, /x-icolink-trigger-secret/);
  assert.match(webhookText, /600 秒/);
  assert.equal(webhookText.includes('s3cret'), false, '界面上不能出现口令明文');

  await page.fill('#trg-name', 'E2E 口令改名');
  // 有未保存修改：测试/触发必须禁用，否则跑的是磁盘上的旧配置。
  assert.equal(await page.locator('#trg-fire').isDisabled(), true);
  assert.equal(await page.locator('#trg-test').isDisabled(), true);
  await page.click('#trg-save');
  await page.waitForFunction(() => document.querySelector('#trg-form-hint')?.hidden === true);
  assert.equal(core.triggers.get(secured.trigger.id).name, 'E2E 口令改名');
  assert.equal(core.triggers.get(secured.trigger.id).secret, 's3cret', '保存不能清掉口令');

  const beforeFire = orchestrator.started.length;
  await page.click('#trg-fire');
  await page.waitForTimeout(300);
  assert.equal(orchestrator.started.length, beforeFire + 1, '设了口令也要能从界面手动触发');

  // 停用后人工触发仍可跑一次，但不会重新启用。用界面停用：既验证开关本身，
  // 也验证健康块会立刻从「正在监听」变成「已停用」，而不是只写一句「已启用」。
  await page.uncheck('#trg-enabled');
  await page.click('#trg-save');
  await page.waitForFunction(() => document.querySelector('#trg-form-hint')?.hidden === true);
  await page.waitForFunction(
    () => document.querySelector('.trg-health')?.textContent.includes('已停用'),
    null,
    { timeout: 5_000 },
  );
  assert.equal(core.triggers.get(secured.trigger.id).enabled, false);
  const beforeManual = orchestrator.started.length;
  await page.click('#trg-fire');
  await page.waitForTimeout(300);
  assert.equal(orchestrator.started.length, beforeManual + 1);
  assert.equal(core.triggers.get(secured.trigger.id).enabled, false);

  // 文件监听默认递归：测试结果要能看见「递归」，不是旧文案的「不递归」。
  const fileTrigger = core.triggers.create(
    {
      name: 'E2E 监听',
      workflowId: workflow.id,
      type: 'file',
      files: { paths: ['docs'], debounceSec: 30 },
    },
    { workflow, harnessIds: HARNESSES, validate: validateTrigger },
  );
  assert.equal(fileTrigger.ok, true, fileTrigger.error);
  await page.click('#nav-sessions');
  await page.click('#nav-triggers');
  await page.click(`#trg-list .trg-item[data-id="${fileTrigger.trigger.id}"]`);
  assert.equal(await page.locator('#trg-recursive').isChecked(), true);
  const fileStatus = await page.locator('#trg-status').innerText();
  assert.match(fileStatus, /文件监听/);
  assert.match(fileStatus, /递归子目录/);
  // 未保存时测试/触发是禁用的：服务端只有旧配置，不能拿它冒充新配置。
  await page.fill('#trg-name', 'E2E 监听改名');
  assert.equal(await page.locator('#trg-test').isDisabled(), true, '未保存时不能测试旧配置');
  await page.click('#trg-save');
  await page.waitForSelector('#trg-test:not([disabled])');
  assert.equal(core.triggers.get(fileTrigger.trigger.id).name, 'E2E 监听改名');
  await page.click('#trg-test');
  await page.waitForSelector('#trg-test-dialog[open]');
  assert.match(await page.locator('#trg-test-body').innerText(), /递归/);
  await page.click('#trg-test-close');

  // 新建向导（UI-03）：四步走完再保存，保存后立刻测试一次。
  // 触发方式用卡片选，不必先理解「schedule」是什么。
  await page.click('#trg-new');
  await page.waitForSelector('#trg-wizard[open]', { timeout: 5_000 });
  assert.match(await page.locator('#trg-wizard-progress').innerText(), /第 1 \/ 4 步/);
  await page.locator('.wiz-card').filter({ hasText: '定时执行' }).click();
  await page.click('#trg-wizard-next');
  assert.match(await page.locator('#trg-wizard-progress').innerText(), /第 2 \/ 4 步/);
  await page.fill('#trg-wiz-name', 'E2E 向导');
  await page.selectOption('#trg-wiz-workflow', workflow.id);
  await page.click('#trg-wizard-next');
  await page.fill('#trg-wiz-every', '600');
  await page.click('#trg-wizard-next');
  const wizardSummary = await page.locator('#trg-wiz-summary').innerText();
  assert.match(wizardSummary, /E2E 向导/);
  assert.match(wizardSummary, /10 分钟/);
  await page.click('#trg-wizard-finish');
  // 「保存并测试」不能只保存：测试对话框要自己弹出来。
  await page.waitForSelector('#trg-test-dialog[open]', { timeout: 10_000 });
  await page.click('#trg-test-close');
  const wizCreated = core.triggers.list().find((item) => item.name === 'E2E 向导');
  assert.ok(wizCreated, '向导保存后应该有一条触发器');
  assert.equal(wizCreated.schedule.everySec, 600);
  assert.equal(wizCreated.workflowId, workflow.id);
  // 状态面板先回答「在不在监听」，而不是只写「已启用」。
  assert.match(await page.locator('.trg-health').innerText(), /正在监听/);

  // 跨项目共享（U03/U05）：预检规范化路径 + 目录类型；撤销后列表与后端都清空。
  await page.click('#nav-sessions');
  await page.selectOption('#project-select', created.project.id);
  await page.click('#project-edit');
  await page.waitForSelector('#project-dialog[open]', { timeout: 5_000 });
  await page.waitForSelector('#share-outgoing li', { timeout: 5_000 });

  // 共享表单改竖排后，字段仍应全在；滚到底时标题与关闭按钮不能跟着滚走。
  assert.equal(await page.locator('#project-shares .share-compose .field').count(), 2);
  const sheetBody = page.locator('#project-dialog .sheet-body');
  await sheetBody.evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  const headPinned = await page.locator('#project-dialog .sheet-head').evaluate((head) => {
    const rect = head.getBoundingClientRect();
    const dialog = head.closest('dialog').getBoundingClientRect();
    return rect.top >= dialog.top - 1 && rect.bottom <= dialog.bottom + 1;
  });
  assert.equal(headPinned, true, '对话框滚到底后标题不应滚出视口');
  await sheetBody.evaluate((node) => {
    node.scrollTop = 0;
  });

  // 只读目录浏览（U04 尾项）：打开浏览器 → 进入 docs → 把目录加入共享路径。
  // 纯 Web 没有原生选择器，这里验证服务端列目录与前端写回是同一条链。
  await page.click('#share-browse');
  await page.waitForSelector('#share-picker:not([hidden])', { timeout: 5_000 });
  await page.waitForSelector('#share-picker-list .share-picker-item', { timeout: 5_000 });
  const pickerRoot = await page.locator('#share-picker-list').innerText();
  assert.match(pickerRoot, /docs/);
  assert.equal(pickerRoot.includes('.icolink'), false, '内部目录不该出现在选择器里');
  await page.locator('#share-picker-list .share-picker-name').filter({ hasText: 'docs' }).click();
  await page.waitForFunction(
    () => document.querySelector('#share-picker-path')?.textContent.includes('docs'),
    null,
    { timeout: 5_000 },
  );
  assert.match(await page.locator('#share-picker-list').innerText(), /report\.md/);
  await page.click('#share-picker-add-dir');
  assert.equal(await page.locator('#share-paths').inputValue(), 'docs');
  await page.click('#share-picker-close');
  assert.equal(await page.locator('#share-picker').isHidden(), true);

  await page.fill('#share-paths', 'docs');
  await page.selectOption('#share-target', target.project.id);
  await page.click('#share-preview');
  await page.waitForSelector('#share-preview-result:not([hidden])', { timeout: 5_000 });
  const previewText = await page.locator('#share-preview-result').innerText();
  const docsReal = fs.realpathSync.native(path.join(alpha, 'docs'));
  assert.ok(previewText.includes(docsReal), `预检要显示规范化路径，实际：${previewText}`);
  assert.match(previewText, /目录/);
  // 目录里有 .env：默认不允许直接创建，必须勾选确认。
  assert.equal(await page.locator('#share-allow-wrap').isVisible(), true);
  assert.equal(await page.locator('#share-create').isDisabled(), true);
  await page.check('#share-allow-sensitive');
  assert.equal(await page.locator('#share-create').isDisabled(), false);

  await page
    .locator('#share-outgoing li')
    .filter({ hasText: 'B 项目' })
    .getByRole('button', { name: '撤销' })
    .click();
  await page.waitForSelector('#confirm-dialog[open]');
  assert.match(await page.locator('#confirm-message').innerText(), /B 项目/);
  await page.click('#confirm-ok');
  await page.waitForFunction(() =>
    document.querySelector('#share-outgoing')?.innerText.includes('还没有共享'),
  );
  assert.equal(projectShares.list({ fromProjectId: created.project.id }).length, 0);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：MCP 客户端权限可编辑（工作区根与配额）', async (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-mcp-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const configFile = path.join(base, 'config.json');
  fs.writeFileSync(configFile, '{}');
  const configStore = new ConfigStore(
    configFile,
    path.join(base, 'capabilities.json'),
    path.join(base, 'mcp-clients.json'),
  );
  configStore.updateSettings({ workspaceRoots: [base], sandbox: { mode: 'off' }, budget: {} });

  const core = {
    config: {
      get settings() {
        return configStore.settings;
      },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () => HARNESSES.map((id) => ({ id, name: id, detected: true })),
      findHarness: (id) => ({ id, name: id, detected: true }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
      get mcpClients() {
        return configStore.mcpClients;
      },
      upsertMcpClient: (raw) => configStore.upsertMcpClient(raw),
      removeMcpClient: (id) => configStore.removeMcpClient(id),
    },
    workflows: new WorkflowStore(path.join(base, 'workflows.json')),
    projects: { get: () => null, rootsFor: (_project, roots) => roots, list: () => [] },
    store: {
      file: path.join(base, 'runs.json'),
      get: () => null,
      storage: { readRun: () => null },
      list: () => [],
    },
    orchestrator: { start: async () => ({ id: 'run_e2e0003', state: 'RUNNING' }), knowledgeOf: () => null },
  };
  const token = 'e2e-mcp-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.click('#open-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  // UI-02：MCP 属于高级设置，先展开。
  await page.check('#set-advanced');
  await page.waitForSelector('#mcp-client-list li', { timeout: 10_000 });

  // 新建一个最小权限客户端：只勾读取，显式配工作区根与配额。
  await page.fill('#mcp-client-id', 'work');
  await page.fill('#mcp-client-name', 'Work');
  // UI-05：Harness 不再手打 ID，用可搜索的勾选列表；结果仍写回原输入框。
  await page.click('#mcp-client-harnesses-pick');
  await page.waitForSelector('#scope-picker[open]', { timeout: 5_000 });
  await page.fill('#scope-picker-search', 'work');
  await page.waitForFunction(
    () => document.querySelectorAll('#scope-picker-list .scope-picker-item').length === 1,
  );
  await page.locator('#scope-picker-list .scope-picker-item').first().click();
  await page.fill('#scope-picker-search', 'dsh');
  await page.waitForFunction(
    () => document.querySelectorAll('#scope-picker-list .scope-picker-item').length === 1,
  );
  await page.locator('#scope-picker-list .scope-picker-item').first().click();
  // 「允许全部」与具体名单互斥：勾上后单项应不可再编辑。
  await page.check('#scope-picker-all');
  assert.equal(
    await page.locator('#scope-picker-list input[type="checkbox"]').first().isDisabled(),
    true,
    '允许全部时单项不能再勾',
  );
  await page.uncheck('#scope-picker-all');
  await page.click('#scope-picker-apply');
  assert.equal(await page.locator('#mcp-client-harnesses').inputValue(), 'workbuddy,dsh');
  await page.fill('#mcp-client-workspace-roots', base);
  await page.fill('#mcp-client-max-active', '3');
  await page.fill('#mcp-client-max-per-minute', '20');
  await page.click('#mcp-client-save');
  await page.waitForFunction(() =>
    document.querySelector('#mcp-client-list')?.innerText.includes('Work（work）'),
  );

  const listText = await page.locator('#mcp-client-list').innerText();
  assert.match(listText, /活跃 3 \/ 每分钟 20/);
  assert.match(listText, /工作区根:/);
  // 内置 default 按真实权限表展示：现在是只读，不能再写「全权限」。
  assert.match(listText, /default（内置，只读）/);

  // 编辑：字段要回填，改完能保存。
  await page
    .locator('#mcp-client-list li')
    .filter({ hasText: 'Work（work）' })
    .getByRole('button', { name: '编辑' })
    .click();
  assert.equal(await page.locator('#mcp-client-max-active').inputValue(), '3');
  assert.equal(await page.locator('#mcp-client-workspace-roots').inputValue(), base);
  await page.fill('#mcp-client-name', 'Work 2');
  await page.click('#mcp-client-save');
  await page.waitForFunction(() =>
    document.querySelector('#mcp-client-list')?.innerText.includes('Work 2（work）'),
  );
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：任务视图与时间线（含向前翻页）', async (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-run-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const baseAt = Date.parse('2026-12-10T00:00:00.000Z');
  const run = {
    id: 'run_view01',
    prompt: '查看任务视图',
    mode: 'lead',
    cwd: base,
    harnessIds: ['workbuddy'],
    state: 'COMPLETED',
    outcome: 'partial',
    note: '',
    rounds: 1,
    synthesize: false,
    cancelled: false,
    timeoutMs: 0,
    createdAt: new Date(baseAt).toISOString(),
    endedAt: new Date(baseAt + 60_000).toISOString(),
    steps: [
      {
        id: 's1',
        taskId: 't1',
        harnessId: 'workbuddy',
        state: 'COMPLETED',
        label: '分析',
        deliverable: true,
        attempt: 1,
        durationMs: 1200,
        output: 'ok',
      },
      {
        id: 's2',
        taskId: 't2',
        harnessId: 'workbuddy',
        state: 'FAILED',
        label: '实现',
        deliverable: true,
        attempt: 2,
        error: '命令失败',
        output: '',
      },
    ],
    graph: {
      tasks: [
        {
          id: 't1',
          title: '分析',
          status: 'COMPLETED',
          assignedHarness: 'workbuddy',
          dependencies: [],
          attempts: 1,
          artifacts: [],
        },
        {
          id: 't2',
          title: '实现',
          status: 'FAILED',
          assignedHarness: 'workbuddy',
          dependencies: ['t1'],
          attempts: 2,
          needsHuman: true,
          artifacts: [],
        },
        {
          id: 't3',
          title: '汇合',
          status: 'PENDING',
          dependencies: ['t2'],
          join: { mode: 'quorum', count: 2 },
          artifacts: [],
        },
      ],
      nodeMap: {},
      truncated: 0,
      ok: false,
      progress: {},
    },
    events: Array.from({ length: 30 }, (_, index) => ({
      seq: index + 1,
      at: new Date(baseAt + index * 1000).toISOString(),
      kind: 'step',
      id: `e${index + 1}`,
      name: `事件 ${index + 1}`,
      harnessId: 'workbuddy',
      state: 'RUNNING',
      reason: '',
    })),
    materials: [],
    citations: [],
    crossProject: [],
    failures: [],
  };
  const jobs = {
    global: { active: 0, waiting: 0, limit: 6 },
    lanes: [],
  };
  const core = {
    workflows: new WorkflowStore(path.join(base, 'workflows.json')),
    projects: { get: () => null, rootsFor: (_project, roots) => roots, list: () => [] },
    config: {
      settings: { workspaceRoots: [base], sandbox: { mode: 'off' }, budget: {} },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () => [],
      findHarness: (id) => ({ id, name: id, detected: true }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
    },
    store: {
      file: path.join(base, 'runs.json'),
      get: (id) => (id === run.id ? run : null),
      storage: { readRun: (id) => (id === run.id ? run : null) },
      list: () => [publicRun(run)],
    },
    orchestrator: {
      start: async () => ({ id: run.id, state: 'COMPLETED' }),
      queueStats: () => jobs,
      knowledgeOf: () => null,
    },
  };
  const token = 'e2e-run-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('button[data-run-view="tasks"]', { timeout: 10_000 });

  // 任务视图：3 行；失败且有 needsHuman 的一行标红；没有 step 的行不是按钮。
  await page.click('button[data-run-view="tasks"]');
  await page.waitForSelector('.run-task');
  assert.equal(await page.locator('.run-task').count(), 3);
  assert.equal(await page.locator('.run-task.is-needs-human').count(), 1);
  assert.equal(await page.locator('.run-task.is-static').count(), 1, '没有输出卡片的行不应是按钮');
  const taskText = await page.locator('.run-task').allInnerTexts();
  assert.ok(
    taskText.some((line) => line.includes('汇合') && line.includes('够数即可')),
    '任务行要显示汇合策略',
  );
  // 错误诊断（UI-04）：任务行不再只甩原文，先给「标题 · 原因」。
  assert.ok(
    taskText.some((line) => line.includes('执行失败 · 命令失败')),
    `错误应可读，实际：${taskText.join(' | ')}`,
  );

  // 运行概况（UI-04）：完成/失败/总任务分开计数，主要问题与技术详情可见。
  await page.waitForSelector('#run-overview:not([hidden])');
  const overview = await page.locator('#run-overview').innerText();
  assert.match(overview, /本次运行概况/);
  assert.match(overview, /失败/);
  assert.match(overview, /总任务/);
  assert.match(overview, /主要问题/);
  assert.match(await page.locator('#ro-technical-text').evaluate((el) => el.textContent), /kind: /);
  // VIS-04：堆叠条按状态分段；待人工只作为附注，不单独占一段。
  assert.equal(await page.locator('#ro-progress .ro-seg').count(), 3);
  const segmentLabels = await page
    .locator('#ro-progress .ro-seg')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label')));
  assert.ok(
    segmentLabels.every((label) => /^.+ \d+ \/ 3（\d+%）$/.test(label)),
    segmentLabels.join(' | '),
  );
  assert.match(await page.locator('#ro-progress-note').innerText(), /共 3 个任务/);
  assert.match(await page.locator('#ro-human').innerText(), /其中 1 个任务需要人工处理/);
  assert.match(await page.locator('#ro-problem-kind').innerText(), /执行失败/);
  // 任务行状态固定在右侧，不再混在 meta 文本里。
  assert.equal(await page.locator('.run-task .rt-aside').count(), 3);
  assert.match(await page.locator('.run-task.is-needs-human .rt-state').innerText(), /待人工/);

  // 时间线：快照 24 条；点「加载更早」补到 30 条，游标用完按钮隐藏。
  await page.click('button[data-run-view="timeline"]');
  await page.waitForSelector('#run-timeline li');
  assert.equal(await page.locator('#run-timeline li').count(), 24);
  assert.match(await page.locator('#run-timeline-note').innerText(), /已加载 24 条/);
  await page.click('#run-timeline-more');
  await page.waitForFunction(() => document.querySelectorAll('#run-timeline li').length === 30, null, {
    timeout: 5_000,
  });
  assert.match(await page.locator('#run-timeline-note').innerText(), /已加载 30 条/);
  assert.match(await page.locator('#run-timeline').innerText(), /事件 1/);
  assert.equal(await page.locator('#run-timeline-more').isHidden(), true, '翻到头后按钮应隐藏');
  // VIS-06：减少动态效果时，过渡被压到接近 0，但状态仍由文字/颜色表达。
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const reduced = await page
    .locator('#send-btn')
    .evaluate((node) => getComputedStyle(node).transitionDuration);
  assert.ok(Number.parseFloat(reduced) < 0.01, `reduced motion 应关闭过渡，实际 ${reduced}`);
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // VIS-07：390px 下工具条只留图标，不能被挤出视口。
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(320);
  const toolbarRight = await page
    .locator('.toolbar-actions')
    .evaluate((node) => node.getBoundingClientRect().right);
  assert.ok(toolbarRight <= 391, `工具条不应超出 390px，实际 ${toolbarRight}`);
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth <= 1),
    true,
  );

  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：首次使用向导四步可走完，也能从设置重新打开', async (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-onboard-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const work = path.join(base, 'work');
  fs.mkdirSync(work, { recursive: true });
  const configFile = path.join(base, 'config.json');
  fs.writeFileSync(configFile, '{}');
  const configStore = new ConfigStore(
    configFile,
    path.join(base, 'capabilities.json'),
    path.join(base, 'mcp-clients.json'),
  );
  configStore.updateSettings({ workspaceRoots: [work], sandbox: { mode: 'off' }, budget: {} });

  const core = {
    config: {
      get settings() {
        return configStore.settings;
      },
      updateSettings: (patch) => configStore.updateSettings(patch),
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      // 向导第二步要真的看到执行者：返回完整状态，而不是空列表。
      listHarnessesAsync: async () =>
        HARNESSES.map((id) => ({
          id,
          name: id,
          detected: true,
          authStatus: 'ready',
        })),
      findHarness: (id) => ({ id, name: id, detected: true, authStatus: 'ready' }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
    },
    // 全新安装：没有项目、没有历史，向导入口才该出现。
    workflows: new WorkflowStore(path.join(base, 'workflows.json')),
    triggers: new TriggerStore(path.join(base, 'triggers.json')),
    // 触发器列表要问「现在能不能跑」；没有这个桩，/api/triggers 会 500。
    triggerManager: {
      running: false,
      statusOf: () => ({
        armed: false,
        templateMissing: false,
        missingHarness: [],
        label: '',
      }),
    },
    projects: { get: () => null, rootsFor: (_project, roots) => roots, list: () => [] },
    store: {
      file: path.join(base, 'runs.json'),
      get: () => null,
      storage: { readRun: () => null },
      list: () => [],
    },
    orchestrator: {
      start: async () => ({
        id: 'run_e2e0004',
        state: 'RUNNING',
        harnessIds: ['workbuddy'],
        steps: [],
      }),
    },
  };

  const token = 'e2e-onboard-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());

  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });

  // 首次进入只出现卡片，不自动弹模态。
  await page.waitForSelector('#onboard-card:not([hidden])', { timeout: 10_000 });
  assert.equal(await page.locator('#onboard[open]').count(), 0, '首次进入不该自动弹模态');

  await page.click('#onboard-start');
  await page.waitForSelector('#onboard[open]', { timeout: 5_000 });
  assert.match(await page.locator('#onboard-progress').innerText(), /第 1 \/ 4 步/);
  assert.equal(await page.locator('#onboard-cwd').inputValue(), work);

  await page.click('#onboard-next');
  assert.match(await page.locator('#onboard-progress').innerText(), /第 2 \/ 4 步/);
  assert.match(await page.locator('#onboard-harness-list').innerText(), /workbuddy/);
  assert.match(await page.locator('#onboard-harness-note').innerText(), /2 个可用/);

  await page.click('#onboard-next');
  assert.match(await page.locator('#onboard-progress').innerText(), /第 3 \/ 4 步/);
  // 选「优先隔离」：保存后设置里应是 prefer，而不是悄悄留在 off。
  await page.locator('.onboard-sandbox .wiz-card').filter({ hasText: '优先隔离' }).click();

  await page.click('#onboard-next');
  assert.match(await page.locator('#onboard-progress').innerText(), /第 4 \/ 4 步/);
  await page.locator('.onboard-sample').filter({ hasText: '多执行者协作' }).click();
  await page.click('#onboard-finish');
  await page.waitForFunction(() => !document.querySelector('#onboard')?.open, null, { timeout: 5_000 });

  // 示例只填进输入框，不替用户发送。
  assert.match(await page.locator('#prompt').inputValue(), /两个执行者/);
  assert.equal(await page.locator('#onboard-card').isHidden(), true, '完成后入口卡片应消失');
  assert.equal(await page.evaluate(() => window.localStorage.getItem('icolink.onboarded')), 'done');
  assert.equal(configStore.settings.sandbox.mode, 'prefer');
  assert.equal(await page.evaluate(() => window.localStorage.getItem('icolink.cwd')), work);

  // 设置 → 关于：随时可以重新打开；这次跳过，不改变已有配置。
  await page.click('#open-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  await page.click('#onboard-reopen');
  await page.waitForSelector('#onboard[open]', { timeout: 5_000 });
  assert.equal(await page.locator('#settings-dialog[open]').count(), 0, '重新打开时应先收起设置');
  assert.match(await page.locator('#onboard-progress').innerText(), /第 1 \/ 4 步/);
  await page.click('#onboard-skip');
  await page.waitForFunction(() => !document.querySelector('#onboard')?.open, null, { timeout: 5_000 });

  // 示例模板（UI-06）：从侧栏「书」按钮创建一份，POST 成真模板并直接打开。
  await page.click('#nav-workflows');
  await page.waitForSelector('#wf-examples', { timeout: 5_000 });
  await page.click('#wf-examples');
  await page.waitForSelector('#wf-example-dialog[open]', { timeout: 5_000 });
  assert.match(await page.locator('#wf-example-dialog').innerText(), /并行评审/);
  await page
    .locator('.wf-example')
    .filter({ hasText: '并行评审' })
    .getByRole('button', { name: '使用这个示例' })
    .click();
  await page.waitForFunction(() => !document.querySelector('#wf-example-dialog')?.open, null, {
    timeout: 10_000,
  });
  const created = core.workflows.list().find((item) => item.name === '并行评审');
  assert.ok(created, '示例应建成一份真模板');
  assert.equal(core.workflows.get(created.id).graph.tasks.length, 4);

  // 帮助（UI-06）：F1 打开，能从帮助直接跳到设置。
  await page.keyboard.press('F1');
  await page.waitForSelector('#help-dialog[open]', { timeout: 5_000 });
  assert.match(await page.locator('#help-dialog').innerText(), /三个词/);
  await page.click('#help-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  assert.equal(await page.locator('#help-dialog[open]').count(), 0);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#settings-dialog')?.open, null, {
    timeout: 5_000,
  });

  // UI-07 窄屏：两栏改为上下堆叠，状态/配置落到下方，页面不横向溢出。
  await page.click('#nav-triggers');
  await page.waitForSelector('#trg-form', { timeout: 5_000 });
  await page.setViewportSize({ width: 760, height: 900 });
  // 侧栏收起有 220ms 过渡：等它走完再量，否则会量到动画中的位置。
  await page.waitForTimeout(320);
  assert.equal(
    await page.locator('.trg-body').evaluate((el) => getComputedStyle(el).flexDirection),
    'column',
  );
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, `窄屏不应横向溢出，实际多出 ${overflow}px`);
  const formBox = await page.locator('#trg-form').boundingBox();
  const statusBox = await page.locator('#trg-status').boundingBox();
  assert.ok(statusBox.y >= formBox.y + 120, '状态面板应落在表单下方');
  assert.ok(statusBox.width >= 700, '状态面板应占满可用宽度');

  await page.setViewportSize({ width: 1360, height: 900 });
  await page.click('#nav-workflows');
  await page.waitForSelector('.wf-body');
  await page.setViewportSize({ width: 760, height: 900 });
  await page.waitForTimeout(320);
  assert.equal(await page.locator('.wf-body').evaluate((el) => getComputedStyle(el).flexDirection), 'column');
  const canvasBox = await page.locator('#wf-canvas').boundingBox();
  const inspectorBox = await page.locator('#wf-inspector').boundingBox();
  assert.ok(inspectorBox.y >= canvasBox.y + 100, '配置面板应落在画布下方');
  await page.setViewportSize({ width: 1360, height: 900 });

  // VIS-07 主题矩阵：显式深色 / 浅色都要落到 <html data-theme>。
  await page.click('#open-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  await page.selectOption('#set-theme', 'dark');
  // 主题预览会改 CSS 变量；用 DOM 点击避开 Playwright 的稳定性重试。
  await page.evaluate(() => document.querySelector('#save-settings')?.click());
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark', null, {
    timeout: 5_000,
  });
  await page.selectOption('#set-theme', 'light');
  await page.evaluate(() => document.querySelector('#save-settings')?.click());
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light', null, {
    timeout: 5_000,
  });
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#settings-dialog')?.open);

  // UI-07 全语言：切到英文后，新加的三块界面不应残留中文。
  await page.click('#open-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  await page.selectOption('#set-locale', 'en');
  const reloaded = page.waitForEvent('load');
  await page.click('#save-settings');
  await reloaded;
  await page.waitForSelector('#nav-sessions', { timeout: 10_000 });
  assert.equal(await page.evaluate(() => document.documentElement.lang), 'en');

  await page.keyboard.press('F1');
  await page.waitForSelector('#help-dialog[open]', { timeout: 5_000 });
  const helpEn = await page.locator('#help-dialog').innerText();
  assert.equal(/[\u4e00-\u9fff]/.test(helpEn), false, `帮助仍有中文：${helpEn}`);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('#help-dialog')?.open);

  await page.click('#open-settings');
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  await page.click('#onboard-reopen');
  await page.waitForSelector('#onboard[open]', { timeout: 5_000 });
  const onboardEn = await page.locator('#onboard').innerText();
  assert.equal(/[\u4e00-\u9fff]/.test(onboardEn), false, `快速开始仍有中文：${onboardEn}`);
  await page.click('#onboard-skip');
  await page.waitForFunction(() => !document.querySelector('#onboard')?.open);

  await page.click('#nav-workflows');
  await page.waitForSelector('#wf-examples', { timeout: 5_000 });
  await page.click('#wf-examples');
  await page.waitForSelector('#wf-example-dialog[open]', { timeout: 5_000 });
  const examplesEn = await page.locator('#wf-example-dialog').innerText();
  assert.equal(/[\u4e00-\u9fff]/.test(examplesEn), false, `示例对话框仍有中文：${examplesEn}`);
  await page.click('#wf-example-close');

  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：产物 / 工作空间 / 统计审计三个面板各自打开', async (t) => {
  // Batch 4a 的控制器回归：入口、对话框、页签必须仍然由各自的控制器接住。
  // 这里只给最小的成功路径（空统计、空审计、快照里的产物），不验证业务计算。
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-panels-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const baseAt = Date.parse('2026-12-10T00:00:00.000Z');
  const run = {
    id: 'run_panel0001',
    prompt: '三个面板都打得开',
    mode: 'broadcast',
    cwd: base,
    harnessIds: ['workbuddy'],
    state: 'COMPLETED',
    outcome: 'ok',
    rounds: 1,
    synthesize: false,
    createdAt: new Date(baseAt).toISOString(),
    endedAt: new Date(baseAt + 30_000).toISOString(),
    steps: [
      {
        id: 's1',
        taskId: 't1',
        harnessId: 'workbuddy',
        state: 'COMPLETED',
        label: '产出',
        deliverable: true,
        attempt: 1,
        durationMs: 800,
        output: 'ok',
      },
    ],
    graph: {
      tasks: [
        {
          id: 't1',
          title: '产出',
          status: 'COMPLETED',
          assignedHarness: 'workbuddy',
          dependencies: [],
          attempts: 1,
          artifacts: ['out/report.md', 'out/data.csv'],
          sharedArtifacts: ['out/data.csv'],
        },
      ],
      nodeMap: {},
      truncated: 0,
      ok: true,
      progress: {},
    },
    events: [],
    materials: [],
    citations: [],
    failures: [],
    progress: {},
  };
  const core = {
    workflows: new WorkflowStore(path.join(base, 'workflows.json')),
    projects: { get: () => null, rootsFor: (_project, roots) => roots, list: () => [] },
    config: {
      settings: { workspaceRoots: [base], sandbox: { mode: 'off' }, budget: {} },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () => [],
      findHarness: (id) => ({ id, name: id, detected: true }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
    },
    store: {
      file: path.join(base, 'runs.json'),
      get: (id) => (id === run.id ? run : null),
      storage: { readRun: (id) => (id === run.id ? run : null) },
      list: () => [publicRun(run)],
      historyRuns: () => ({ runs: [], degraded: false, reason: '' }),
    },
    artifacts: { indexRun: async () => {}, list: () => [], stats: () => ({}) },
    workspaces: {
      read: () => null,
      // 与 WorkspaceStore.freeze 的返回形状一致：{ snapshot, created }。
      freeze: (_id, snapshot) => ({ snapshot, created: true }),
    },
    board: { snapshot: () => null },
    audit: { dir: '' },
    orchestrator: {
      start: async () => ({ id: run.id, state: 'COMPLETED' }),
      knowledgeOf: () => null,
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
    },
  };
  const token = 'e2e-panels-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.click('#history-list .history');
  await page.waitForSelector('button[data-run-view="tasks"]', { timeout: 10_000 });

  // 产物（Batch 4a）：快照里的路径先出，索引不可用也不该变成空面板。
  await page.click('#artifacts-btn');
  await page.waitForSelector('#artifacts-dialog[open]', { timeout: 5_000 });
  assert.equal(await page.locator('#artifact-list .artifact').count(), 2);
  const artifactsText = await page.locator('#artifact-list').innerText();
  assert.match(artifactsText, /report\.md/);
  assert.match(artifactsText, /共享/);
  await page.click('#artifacts-done');
  await page.waitForFunction(() => !document.querySelector('#artifacts-dialog')?.open);

  // 工作空间（Batch 4a）：空数据也要给出确定的状态，而不是空白。
  await page.click('#workspace-btn');
  await page.waitForSelector('#shared-workspace-dialog[open]', { timeout: 5_000 });
  await page.waitForFunction(
    () => !(document.querySelector('#ws-stats')?.textContent || '').includes('正在读取'),
    null,
    { timeout: 5_000 },
  );
  assert.match(await page.locator('#ws-stats').innerText(), /1\/1 个任务完成/);
  assert.match(await page.locator('#ws-tasks').innerText(), /产出/);
  await page.click('#ws-done');
  await page.waitForFunction(() => !document.querySelector('#shared-workspace-dialog')?.open);

  // 统计与审计（Batch 4a）：同一个 sheet 的两个页签。
  await page.click('#stats-btn');
  await page.waitForSelector('#stats-dialog[open]', { timeout: 5_000 });
  await page.waitForFunction(
    () => !(document.querySelector('#stats-body')?.textContent || '').includes('正在统计'),
    null,
    { timeout: 5_000 },
  );
  assert.match(await page.locator('#stats-body').innerText(), /没有运行记录/);
  await page.click('#tab-audit');
  await page.waitForFunction(() => !document.querySelector('#audit-panel')?.hidden);
  await page.waitForFunction(
    () => !(document.querySelector('#audit-body')?.textContent || '').includes('正在读取审计'),
    null,
    { timeout: 5_000 },
  );
  assert.match(await page.locator('#audit-body').innerText(), /还没有审计记录/);
  assert.equal(await page.locator('#stats-panel').isHidden(), true);
  await page.click('#tab-stats');
  await page.waitForFunction(() => !document.querySelector('#stats-panel')?.hidden);
  await page.click('#stats-done');
  await page.waitForFunction(() => !document.querySelector('#stats-dialog')?.open);

  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('UI 冒烟：发送后流式输出落进频道卡片，结束后控件复位', async (t) => {
  // Batch 4c 的最后一格回归：send / followRun / handleEvent / appendChunk 迁移后，
  // 点击发送仍然要建立 SSE、把增量画进卡片，并在 end 事件后收起「停止」。
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-e2e-send-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const at = Date.parse('2026-12-10T02:00:00.000Z');
  const run = {
    id: 'run_stream0001',
    prompt: '请把结论写出来',
    mode: 'broadcast',
    cwd: base,
    harnessIds: ['workbuddy'],
    state: 'RUNNING',
    rounds: 1,
    synthesize: false,
    createdAt: new Date(at).toISOString(),
    steps: [
      {
        id: 's1',
        harnessId: 'workbuddy',
        state: 'RUNNING',
        label: '输出',
        attempt: 1,
      },
    ],
    graph: { tasks: [], nodeMap: {}, truncated: 0, ok: true, progress: {} },
    events: [],
    materials: [],
    citations: [],
    failures: [],
    progress: {},
  };
  let received = null;
  const harness = {
    id: 'workbuddy',
    name: 'WorkBuddy',
    monogram: 'WB',
    detected: true,
    version: '1.0.0',
    authStatus: 'ready',
    authMode: 'none',
  };
  const core = {
    workflows: new WorkflowStore(path.join(base, 'workflows.json')),
    projects: { get: () => null, rootsFor: (_project, roots) => roots, list: () => [] },
    config: {
      settings: { workspaceRoots: [base], sandbox: { mode: 'off' }, budget: {} },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () => [harness],
      findHarness: (id) => (id === harness.id ? harness : null),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
    },
    store: {
      file: path.join(base, 'runs.json'),
      get: (id) => (id === run.id ? run : null),
      storage: { readRun: (id) => (id === run.id ? run : null) },
      list: () => [],
      historyRuns: () => ({ runs: [], degraded: false, reason: '' }),
      subscribe: (id, send) => {
        if (id !== run.id) return () => {};
        // 先推一段增量，再收尾。用定时器让这两帧真的走过 SSE 解析路径。
        const chunk = setTimeout(() => {
          send({ t: 'chunk', stepId: 's1', d: '第一段输出。' });
        }, 150);
        const end = setTimeout(() => {
          run.state = 'COMPLETED';
          run.outcome = 'ok';
          run.endedAt = new Date(at + 5_000).toISOString();
          run.steps[0].state = 'COMPLETED';
          run.steps[0].durationMs = 5_000;
          send({ t: 'end', run: publicRun(run) });
        }, 600);
        return () => {
          clearTimeout(chunk);
          clearTimeout(end);
        };
      },
    },
    artifacts: { indexRun: async () => {}, list: () => [], stats: () => ({}) },
    workspaces: { read: () => null, freeze: (_id, snapshot) => ({ snapshot, created: true }) },
    board: { snapshot: () => null },
    audit: { dir: '' },
    orchestrator: {
      start: async (input) => {
        received = input;
        run.state = 'RUNNING';
        run.steps[0].state = 'RUNNING';
        delete run.endedAt;
        return run;
      },
      knowledgeOf: () => null,
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
    },
  };
  const token = 'e2e-send-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());

  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#harness-list .harness input[type="checkbox"]', { timeout: 10_000 });

  const sendBtn = page.locator('#send-btn');
  assert.equal(await sendBtn.isDisabled(), true, '未输入时发送按钮应禁用');

  await page.locator('#harness-list .harness input[type="checkbox"]').first().check();
  await page.fill('#prompt', '请把结论写出来');
  await page.waitForFunction(() => !document.querySelector('#send-btn').disabled);
  await sendBtn.click();

  // 第一帧 run 事件就要画出参与者卡片；chunk 到达后正文里有内容。
  await page.waitForSelector('#channels .channel', { timeout: 10_000 });
  assert.equal(await page.locator('#channels .channel').count(), 1);
  // 运行中：「停止」可见、发送不可用。这两条要赶在增量到达之前断言。
  assert.equal(await page.locator('#stop-btn').isHidden(), false, '运行中应显示停止');
  assert.equal(await sendBtn.isDisabled(), true, '运行中不应能再发一条');
  await page.waitForFunction(
    () => (document.querySelector('#channels .channel .ch-body')?.innerText || '').includes('第一段输出'),
    null,
    { timeout: 10_000 },
  );

  // end 之后：停止收起，输入框已清空，卡片保留最终内容。
  await page.waitForFunction(() => document.querySelector('#stop-btn')?.hidden === true, null, {
    timeout: 10_000,
  });
  await page.waitForFunction(
    () => (document.querySelector('#channels .channel .ch-body')?.innerText || '').includes('第一段输出'),
    null,
    { timeout: 5_000 },
  );
  assert.equal(received?.prompt, '请把结论写出来', '请求体应带上输入框里的指令');
  assert.equal(received?.cwd, base, '请求体应带上工作目录');

  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});
