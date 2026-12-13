/**
 * 视觉回归截图（VIS-07 用，也可在每个批次后手动跑）。
 *
 * 不是 `npm test` 的一部分：它需要本机 Chrome/Edge，且产物是图片而不是断言。
 * 目的只有一个——把「浅色/深色 × 中英 × 尺寸矩阵」固定成可反复对比的截图，
 * 顺便在每个尺寸上量一次横向溢出。
 *
 * 用法：
 *   node e2e/visual.mjs            # 输出到 e2e/shots/，问题只告警
 *   node e2e/visual.mjs --dark     # 只跑深色
 *   node e2e/visual.mjs --check    # 严格验收：任何审计问题都返回非零
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { WorkflowStore } from '../src/workflows/store.js';
import { normalizeTemplate } from '../src/workflows/schema.js';
import { ProjectStore } from '../src/projects.js';
import { TriggerStore } from '../src/triggers/store.js';
import { validateTrigger } from '../src/triggers/schema.js';
import { ConfigStore } from '../src/config.js';

const HARNESSES = ['workbuddy', 'dsh'];
const OUT = path.join(process.cwd(), 'e2e', 'shots');
const ONLY_DARK = process.argv.includes('--dark');
// 严格模式不是「多打印几行」，而是把审计结论变成退出码：
// 截图生成可以继续只告警，验收入口必须能真正失败。
const STRICT = process.argv.includes('--check') || process.env.VISUAL_STRICT === '1';
const problems = [];

function reportProblem(name, message) {
  problems.push(`${name}: ${message}`);
  console.warn(`  ! ${name} ${message}`);
}

/** 遮罩必须真的是「深色且可见」；只看颜色字符串会把 rgba(0,0,0,0) 放过去。 */
function backdropProblem(color) {
  const match = /rgba?\(([^)]+)\)/.exec(String(color || ''));
  if (!match) return `遮罩颜色无法解析：${color || '空'}`;
  const [r, g, b, alpha = 1] = match[1].split(/[\s,/]+/).map(Number);
  if (alpha < 0.2) return `遮罩透明度不足：${color}`;
  if (r > 8 || g > 8 || b > 8) return `遮罩不是深色：${color}`;
  return '';
}

function makeCore(dir) {
  const configFile = path.join(dir, 'config.json');
  fs.writeFileSync(configFile, '{}');
  const configStore = new ConfigStore(
    configFile,
    path.join(dir, 'capabilities.json'),
    path.join(dir, 'mcp-clients.json'),
  );
  configStore.updateSettings({
    workspaceRoots: [dir],
    sandbox: { mode: 'off' },
    budget: {},
    theme: 'system',
    locale: 'zh',
  });

  const workflows = new WorkflowStore(path.join(dir, 'workflows.json'));
  const created = workflows.create(
    normalizeTemplate({
      name: '并行评审',
      description: '两个执行者各写一版，汇合后合并结论。',
      defaults: { harnesses: ['workbuddy'], mode: 'lead', rounds: 2, synthesize: true },
      graph: {
        tasks: [
          { id: 'a', kind: 'agent', title: '方案 A', description: '独立写一版方案，说明取舍与风险。' },
          { id: 'b', kind: 'agent', title: '方案 B', description: '换一种思路再写一版。' },
          { id: 'j', kind: 'join', title: '两版都完成', dependencies: ['a', 'b'], joinMode: 'all' },
          {
            id: 'c',
            kind: 'agent',
            title: '合并结论',
            description: '对比两版，最后一行写「通过」或「不通过」。',
            dependencies: ['j'],
          },
          {
            id: 'k',
            kind: 'condition',
            title: '是否通过',
            dependencies: ['c'],
            condition: { op: 'contains', value: '通过' },
          },
          {
            id: 'p',
            kind: 'agent',
            title: '发布',
            description: '完成发布前检查。',
            dependencies: ['k'],
            branch: { ref: 'k', matches: true },
          },
          {
            id: 'f',
            kind: 'agent',
            title: '返工',
            description: '按意见修正。',
            dependencies: ['k'],
            branch: { ref: 'k', matches: false },
          },
        ],
      },
    }),
    { harnessIds: HARNESSES },
  );
  if (!created.ok) throw new Error(`视觉夹具模板不合法：${created.error}`);

  const projects = new ProjectStore(path.join(dir, 'projects.json'), { globalRoots: () => [dir] });
  projects.create({ name: '示例项目', cwd: dir, allowedRoots: [dir] }, { globalRoots: [dir] });

  const triggers = new TriggerStore(path.join(dir, 'triggers.json'));
  const trigger = triggers.create(
    {
      name: '每半小时巡检',
      workflowId: created.workflow.id,
      type: 'schedule',
      schedule: { everySec: 1800 },
      limits: { minIntervalSec: 60, maxRunsPerHour: 6 },
    },
    { workflow: created.workflow, harnessIds: HARNESSES, validate: validateTrigger },
  );
  if (!trigger.ok) throw new Error(`视觉夹具触发器不合法：${trigger.error}`);
  triggers.recordRun(trigger.trigger.id, { runId: 'run_visual', reason: '定时' });
  triggers.recordOutcome(trigger.trigger.id, { runId: 'run_visual', state: 'COMPLETED' });

  const webhook = triggers.create(
    {
      name: '构建完成回调',
      workflowId: created.workflow.id,
      type: 'webhook',
      secret: 'visual-secret',
    },
    { workflow: created.workflow, harnessIds: HARNESSES, validate: validateTrigger },
  );
  if (!webhook.ok) throw new Error(`Webhook 夹具不合法：${webhook.error}`);
  triggers.recordRun(webhook.trigger.id, { runId: 'run_wh', reason: '外部调用' });
  triggers.recordOutcome(webhook.trigger.id, {
    runId: 'run_wh',
    state: 'FAILED',
    error: '连接超时',
  });

  const file = triggers.create(
    {
      name: '文档变更巡检',
      workflowId: created.workflow.id,
      type: 'file',
      files: { paths: ['src/', 'package.json'], recursive: true, debounceSec: 30 },
    },
    { workflow: created.workflow, harnessIds: HARNESSES, validate: validateTrigger },
  );
  if (!file.ok) throw new Error(`文件触发夹具不合法：${file.error}`);
  triggers.recordSkip(file.trigger.id, { reason: '同一事件在去抖窗口内，已跳过' });

  const core = {
    config: {
      get settings() {
        return configStore.settings;
      },
      updateSettings: (patch) => configStore.updateSettings(patch),
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () =>
        HARNESSES.map((id) => ({
          id,
          name: id,
          detected: true,
          authStatus: 'ready',
          version: '1.0.0',
        })),
      findHarness: (id) => ({ id, name: id, detected: true }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
      get mcpClients() {
        return configStore.mcpClients;
      },
      upsertMcpClient: (raw) => configStore.upsertMcpClient(raw),
    },
    workflows,
    projects,
    triggers,
    triggerManager: {
      running: true,
      statusOf: (item) => ({
        armed: item?.enabled !== false,
        templateMissing: false,
        missingHarness: [],
        label: '',
      }),
    },
    store: {
      file: path.join(dir, 'runs.json'),
      get: () => null,
      storage: { readRun: () => null },
      list: () => [],
    },
    orchestrator: {
      start: async () => ({ id: 'run_visual', state: 'RUNNING', harnessIds: ['workbuddy'], steps: [] }),
    },
  };
  return {
    core,
    trigger: trigger.trigger,
    webhook: webhook.trigger,
    file: file.trigger,
    workflow: created.workflow,
  };
}

async function launch() {
  let chromium = null;
  try {
    ({ chromium } = await import('playwright-core'));
  } catch {
    return null;
  }
  for (const channel of ['chrome', 'msedge']) {
    try {
      return await chromium.launch({ channel, headless: true });
    } catch {
      // 换下一个渠道
    }
  }
  return null;
}

async function ensureSidebar(page) {
  const collapsed = await page.evaluate(
    () => document.querySelector('.window')?.classList.contains('is-sidebar-collapsed') === true,
  );
  if (collapsed) {
    await page.keyboard.press('Control+b');
    await page.waitForTimeout(240);
  }
}

async function shoot(page, name) {
  await page.waitForTimeout(420);
  const audit = await page.evaluate(() => {
    const overflow = document.documentElement.scrollWidth - window.innerWidth;
    const dialog = document.querySelector('dialog[open] .sheet-inner');
    let dialogOutside = '';
    if (dialog) {
      const rect = dialog.getBoundingClientRect();
      if (
        rect.left < -1 ||
        rect.right > window.innerWidth + 1 ||
        rect.top < -1 ||
        rect.bottom > window.innerHeight + 1
      ) {
        dialogOutside = `${Math.round(rect.left)},${Math.round(rect.top)} ${Math.round(rect.width)}x${Math.round(rect.height)}`;
      }
    }
    const dlg = document.querySelector('dialog[open]');
    const bd = dlg ? getComputedStyle(dlg, '::backdrop') : null;
    return {
      overflow,
      dialogOutside,
      backdrop: bd ? bd.backgroundColor : '',
      modal: dlg ? dlg.matches(':modal') : null,
    };
  });
  if (audit.overflow > 1) reportProblem(name, `横向溢出 ${audit.overflow}px`);
  if (audit.dialogOutside) reportProblem(name, `弹窗越界 ${audit.dialogOutside}`);
  if (audit.backdrop) {
    const issue = backdropProblem(audit.backdrop);
    if (issue) reportProblem(name, issue);
  }
  if (audit.modal === false) reportProblem(name, '对话框不是模态');
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
}

/** 窄屏下侧栏可能收起；审计用 JS 触发导航，避免把「点不到」当成布局问题。 */
async function openView(page, view) {
  await page.evaluate((target) => document.querySelector(`#nav-${target}`)?.click(), view);
  await page.waitForTimeout(220);
}

/** 视觉画廊：用真实节点类拼出七种类型与七种状态，只用于 CSS 走查。 */
async function captureGalleries(page, scheme) {
  await page.evaluate(() => {
    const kinds = [
      ['agent', '任务', '方案评审', '独立写一版方案，说明取舍与风险。'],
      ['verify', '验证', '独立复核', '由 dsh 复核，最多改 2 版'],
      ['condition', '条件', '是否通过', '上游输出包含「通过」时走成立一侧'],
      ['join', '汇合', '两版都完成', ''],
      ['input', '文件输入', '需求文档', 'spec.md、notes.md'],
      ['output', '文件产出', '交付报告', 'report.md'],
      ['subflow', '子工作流', '复用评审流', '并行评审 · v3 · 7 个节点'],
    ];
    const canvas = document.querySelector('.wf-canvas');
    const host = document.createElement('div');
    host.id = 'visual-gallery';
    host.style.cssText =
      'position:absolute;left:16px;top:16px;z-index:9999;background:var(--surface);display:grid;grid-template-columns:repeat(4,190px);gap:14px;padding:16px;border:1px solid var(--separator);border-radius:10px;';
    for (const [kind, label, title, body] of kinds) {
      const el = document.createElement('div');
      el.className = `wf-node kind-${kind}`;
      el.style.cssText = 'position:static;width:190px;';
      el.innerHTML = `<div class="wf-node-head"><span class="wf-node-icon"><svg><use href="#i-kind-${kind}"/></svg></span><span class="wf-node-kind">${label}</span><span class="wf-node-status"><span class="dot"></span><span>未运行</span></span></div><div class="wf-node-title">${title}</div>${body ? `<div class="wf-node-body">${body}</div>` : ''}<div class="wf-node-meta"><span>workbuddy</span><span>依赖 2</span></div>`;
      host.append(el);
    }
    canvas.append(host);
  });
  await page.locator('#visual-gallery').screenshot({ path: path.join(OUT, `${scheme}-kind-gallery.png`) });
  await page.evaluate(() => document.querySelector('#visual-gallery')?.remove());

  await page.evaluate(() => {
    const states = [
      ['is-pending', '等待'],
      ['is-running', '执行中'],
      ['is-ok', '完成'],
      ['is-failed', '失败'],
      ['is-human', '待人工'],
      ['is-blocked', '未执行'],
      ['is-skipped', '已跳过'],
    ];
    const canvas = document.querySelector('.wf-canvas');
    const host = document.createElement('div');
    host.id = 'visual-gallery';
    host.style.cssText =
      'position:absolute;left:16px;top:16px;z-index:9999;background:var(--surface);display:grid;grid-template-columns:repeat(4,190px);gap:14px;padding:16px;border:1px solid var(--separator);border-radius:10px;';
    for (const [cls, text] of states) {
      const el = document.createElement('div');
      el.className = `wf-node kind-agent ${cls}`;
      el.style.cssText = 'position:static;width:190px;';
      el.innerHTML = `<div class="wf-node-head"><span class="wf-node-icon"><svg><use href="#i-kind-agent"/></svg></span><span class="wf-node-kind">任务</span><span class="wf-node-status"><span class="dot"></span><span>${text}</span></span></div><div class="wf-node-title">方案评审</div><div class="wf-node-body">独立写一版方案，说明取舍与风险。</div><div class="wf-node-meta"><span>workbuddy</span><span>依赖 2</span></div>`;
      host.append(el);
    }
    canvas.append(host);
  });
  await page.locator('#visual-gallery').screenshot({ path: path.join(OUT, `${scheme}-status-gallery.png`) });
  await page.evaluate(() => document.querySelector('#visual-gallery')?.remove());
}

/** 用界面上的加减按钮把缩放调到目标附近，顺便验证按钮本身。 */
async function zoomTo(page, target) {
  for (let step = 0; step < 16; step += 1) {
    const current = Number((await page.locator('#wf-zoom').innerText()).replace('%', ''));
    if (Math.abs(current - target) <= 4) return current;
    await page.click(current < target ? '#wf-zoom-in' : '#wf-zoom-out');
    await page.waitForTimeout(40);
  }
  return Number((await page.locator('#wf-zoom').innerText()).replace('%', ''));
}

const SIZES = [
  [1440, 900],
  [1280, 800],
  [1024, 768],
  [900, 700],
  [760, 700],
  [560, 700],
  [390, 844],
];

async function main() {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-visual-')));
  fs.mkdirSync(OUT, { recursive: true });
  const { core, trigger, webhook, file } = makeCore(dir);
  const token = 'visual-token-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  const browser = await launch();
  if (!browser) {
    console.error(
      STRICT ? '没有可用的 Chrome / Edge，严格视觉验收失败。' : '没有可用的 Chrome / Edge，跳过视觉截图。',
    );
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
    process.exit(STRICT ? 1 : 0);
  }

  try {
    for (const scheme of ONLY_DARK ? ['dark'] : ['light', 'dark']) {
      const page = await browser.newPage({
        viewport: { width: 1440, height: 900 },
        colorScheme: scheme,
      });
      await page.addInitScript(() => {
        window.localStorage.setItem('icolink.onboarded', 'done');
      });
      await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#nav-sessions', { timeout: 10_000 });

      for (const [width, height] of SIZES) {
        await page.setViewportSize({ width, height });
        await page.waitForTimeout(280);
        await shoot(page, `${scheme}-sessions-${width}`);
      }

      await page.setViewportSize({ width: 1440, height: 900 });
      await ensureSidebar(page);
      await page.click('#nav-workflows');
      await page.waitForSelector('.wf-template', { timeout: 10_000 });
      await page.locator('.wf-template').first().click();
      await page.waitForSelector('.wf-node', { timeout: 10_000 });
      await shoot(page, `${scheme}-workflows`);

      // 缩放矩阵：45 / 70 / 100 / 130 / 160。浅色全跑，深色只留 100%。
      // 按钮按 1.15 倍步进，落点不一定正好是整数档；文件名用实际百分比，
      // 矩阵覆盖 45%（远景）/ 70%（中景）/ 100% 左右 / 130% 左右 / 最大 160%。
      for (const zoom of scheme === 'light' ? [45, 70, 100, 130, 160] : [100]) {
        const actual = await zoomTo(page, zoom);
        await shoot(page, `${scheme}-workflows-z${actual}`);
      }

      // 选中态与运行时连线：只验视觉，不改数据。
      await zoomTo(page, 100);
      await page.evaluate(() => document.querySelector('.wf-node.kind-condition')?.click());
      await shoot(page, `${scheme}-workflows-selected`);
      await page.evaluate(() => {
        const canvas = document.querySelector('.wf-canvas');
        canvas.classList.add('is-live');
        const edges = [...document.querySelectorAll('.wf-edge')];
        edges.forEach((edge, index) => {
          edge.classList.add(['is-done', 'is-running', 'is-failed'][index % 3]);
        });
      });
      await shoot(page, `${scheme}-edges-live`);
      await page.evaluate(() => {
        document.querySelector('.wf-canvas')?.classList.remove('is-live');
        for (const edge of document.querySelectorAll('.wf-edge')) {
          edge.classList.remove('is-done', 'is-running', 'is-failed');
        }
      });

      await captureGalleries(page, scheme);

      await page.setViewportSize({ width: 760, height: 700 });
      await shoot(page, `${scheme}-workflows-760`);
      await page.setViewportSize({ width: 1440, height: 900 });

      await ensureSidebar(page);
      await page.click('#nav-triggers');
      await page.waitForSelector(`#trg-list .trg-item[data-id="${trigger.id}"]`, { timeout: 10_000 });
      await page.click(`#trg-list .trg-item[data-id="${trigger.id}"]`);
      await shoot(page, `${scheme}-triggers`);

      await page.click(`#trg-list .trg-item[data-id="${webhook.id}"]`);
      await shoot(page, `${scheme}-triggers-webhook`);

      await page.click(`#trg-list .trg-item[data-id="${file.id}"]`);
      await shoot(page, `${scheme}-triggers-file`);

      await page.setViewportSize({ width: 760, height: 700 });
      await shoot(page, `${scheme}-triggers-760`);
      await page.setViewportSize({ width: 1440, height: 900 });

      await ensureSidebar(page);
      await page.click('#open-settings');
      await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
      await shoot(page, `${scheme}-settings`);
      await page.setViewportSize({ width: 760, height: 700 });
      await shoot(page, `${scheme}-settings-760`);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.keyboard.press('Escape');

      await page.keyboard.press('F1');
      await page.waitForSelector('#help-dialog[open]', { timeout: 5_000 });
      await shoot(page, `${scheme}-help`);
      await page.keyboard.press('Escape');

      // 夹具里已有项目与触发器，首次卡片不会出现；从设置 → 关于重新打开。
      await ensureSidebar(page);
      await page.click('#open-settings');
      await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
      await page.click('#onboard-reopen');
      await page.waitForSelector('#onboard[open]', { timeout: 5_000 });
      await shoot(page, `${scheme}-onboard`);
      await page.setViewportSize({ width: 390, height: 844 });
      await shoot(page, `${scheme}-onboard-390`);

      console.log(`完成 ${scheme}`);
      await page.close();
    }

    // 尺寸矩阵补充：工作流 / 触发器 / 设置在 560 与 390 下的表现（浅色）。
    for (const width of [560, 390]) {
      const page = await browser.newPage({
        viewport: { width, height: width === 390 ? 844 : 700 },
        colorScheme: 'light',
      });
      await page.addInitScript(() => window.localStorage.setItem('icolink.onboarded', 'done'));
      await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#nav-sessions', { timeout: 10_000 });

      await openView(page, 'workflows');
      await page.waitForSelector('.wf-template', { state: 'attached', timeout: 10_000 });
      await page.evaluate(() => document.querySelector('.wf-template')?.click());
      await page.waitForSelector('.wf-node', { timeout: 10_000 });
      await shoot(page, `light-workflows-${width}`);

      await openView(page, 'triggers');
      await page.waitForSelector('#trg-list .trg-item', { state: 'attached', timeout: 10_000 });
      await page.evaluate(() => document.querySelector('#trg-list .trg-item')?.click());
      await shoot(page, `light-triggers-${width}`);

      await page.evaluate(() => document.querySelector('#open-settings')?.click());
      await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
      await shoot(page, `light-settings-${width}`);
      await page.keyboard.press('Escape');

      await openView(page, 'sessions');
      await page.evaluate(() => document.querySelector('#open-help')?.click());
      await page.waitForSelector('#help-dialog[open]', { timeout: 5_000 });
      await shoot(page, `light-help-${width}`);
      await page.keyboard.press('Escape');
      await page.close();
    }

    // 英文：只截关键页，用来抓文本截断与控件宽度异常。
    const en = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
    await en.addInitScript(() => window.localStorage.setItem('icolink.onboarded', 'done'));
    await en.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
    await en.waitForSelector('#nav-sessions', { timeout: 10_000 });
    await en.evaluate(async (value) => {
      await fetch('/api/settings', {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${value}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ locale: 'en' }),
      });
    }, token);
    await en.evaluate(() => window.localStorage.setItem('icolink.locale', 'en'));
    await en.reload({ waitUntil: 'domcontentloaded' });
    await en.waitForSelector('#nav-sessions', { timeout: 10_000 });
    await shoot(en, 'en-sessions-1440');

    await en.setViewportSize({ width: 390, height: 844 });
    await shoot(en, 'en-sessions-390');
    await openView(en, 'triggers');
    await en.waitForSelector('#trg-list .trg-item', { state: 'attached', timeout: 10_000 });
    await en.evaluate(() => document.querySelector('#trg-list .trg-item')?.click());
    await shoot(en, 'en-triggers-390');
    await en.setViewportSize({ width: 1440, height: 900 });

    await ensureSidebar(en);
    await en.click('#nav-workflows');
    await en.waitForSelector('.wf-template', { timeout: 10_000 });
    await en.locator('.wf-template').first().click();
    await en.waitForSelector('.wf-node', { timeout: 10_000 });
    await shoot(en, 'en-workflows');

    await ensureSidebar(en);
    await en.click('#nav-triggers');
    await en.waitForSelector('#trg-list .trg-item', { timeout: 10_000 });
    await en.click('#trg-list .trg-item');
    await shoot(en, 'en-triggers');

    await ensureSidebar(en);
    await en.click('#open-settings');
    await en.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
    await shoot(en, 'en-settings');
    await en.keyboard.press('Escape');

    await en.keyboard.press('F1');
    await en.waitForSelector('#help-dialog[open]', { timeout: 5_000 });
    await shoot(en, 'en-help');
    await en.keyboard.press('Escape');

    await ensureSidebar(en);
    await en.click('#open-settings');
    await en.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
    await en.click('#onboard-reopen');
    await en.waitForSelector('#onboard[open]', { timeout: 5_000 });
    await shoot(en, 'en-onboard');
    console.log('完成 en');
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  if (problems.length) {
    console.error(`\n视觉审计发现 ${problems.length} 项问题：`);
    for (const item of problems) console.error(`  - ${item}`);
    if (STRICT) process.exitCode = 1;
  } else {
    console.log(STRICT ? '视觉审计通过：没有溢出、越界或遮罩问题。' : '视觉截图完成，未发现问题。');
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
