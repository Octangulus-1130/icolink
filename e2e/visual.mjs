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
import { publicRun } from '../src/store.js';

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

/** 视觉夹具里那条已完成、带失败/待人工节点的运行记录。 */
function visualRun(dir) {
  const baseAt = Date.parse('2026-12-10T00:00:00.000Z');
  return {
    id: 'run_view01',
    prompt: '查看任务视图',
    mode: 'lead',
    cwd: dir,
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

  const run = visualRun(dir);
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
      get: (id) => (id === run.id ? run : null),
      storage: { readRun: (id) => (id === run.id ? run : null) },
      list: () => [publicRun(run)],
    },
    orchestrator: {
      start: async () => ({ id: 'run_visual', state: 'RUNNING', harnessIds: ['workbuddy'], steps: [] }),
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
      knowledgeOf: () => null,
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
  [1920, 1080],
  [1440, 900],
  [1280, 800],
  [1280, 600],
  [1024, 768],
  [900, 700],
  [760, 700],
  // 1440×900 在 200% 页面缩放下的等效 CSS 视口（R2-36）。
  [720, 450],
  [560, 700],
  [390, 844],
  [360, 800],
  [320, 640],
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
      await page.addInitScript(() => {});
      await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#nav-sessions', { timeout: 10_000 });

      for (const [width, height] of SIZES) {
        await page.setViewportSize({ width, height });
        await page.waitForTimeout(280);
        await shoot(page, `${scheme}-sessions-${width}`);
      }

      await page.setViewportSize({ width: 1440, height: 900 });
      await ensureSidebar(page);
      await captureRunDetail(page, scheme);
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

      // 从 760 拉回 1440 后侧栏会停在上次收起的窄条：展开它再截指南，聚光才对的是侧栏正文。
      await ensureSidebar(page);
      await page.waitForTimeout(280);
      await page.keyboard.press('F1');
      await page.waitForSelector('#help-dialog[open]', { timeout: 5_000 });
      await shoot(page, `${scheme}-help`);
      // 第 2 步：框出侧栏会话配置，卡片贴近摆到右侧（r5 目标聚光）。
      await page.click('#tour-next');
      await shoot(page, `${scheme}-help-spot`);
      await page.keyboard.press('Escape');

      await captureFormDialogs(page, scheme);

      // 使用指南最后一步：整合后的快速开始面板（宽屏与窄屏）。
      await page.keyboard.press('F1');
      await page.waitForSelector('#help-dialog[open]', { timeout: 5_000 });
      for (let index = 0; index < 10; index += 1) await page.click('#tour-next');
      await shoot(page, `${scheme}-help-quick`);
      await page.setViewportSize({ width: 390, height: 844 });
      await shoot(page, `${scheme}-help-quick-390`);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('#help-dialog')?.open);

      await captureStates(page, scheme);
      await captureStress(page, scheme);

      console.log(`完成 ${scheme}`);
      await page.close();
    }

    // 尺寸矩阵补充：工作流 / 触发器 / 设置 / 弹窗在 560、390 与 320 下的表现（浅色）。
    for (const width of [560, 390, 320]) {
      const page = await browser.newPage({
        viewport: { width, height: width === 560 ? 700 : width === 390 ? 844 : 640 },
        colorScheme: 'light',
      });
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
      // 窄屏第 2 步改框输入区（侧栏已收起），卡片上方就位。
      await page.click('#tour-next');
      await shoot(page, `light-help-spot-${width}`);
      await page.keyboard.press('Escape');

      // 窄屏下的高密度表单弹窗（R2-36）：工作目录与项目编辑。
      if (width !== 560) {
        await page.waitForTimeout(200);
        await page.evaluate(() => document.querySelector('#cwd-btn')?.click());
        await page.waitForSelector('#workspace-dialog[open]', { timeout: 5_000 });
        await shoot(page, `light-workspace-dialog-${width}`);
        await page.keyboard.press('Escape');
        await page.waitForTimeout(200);
        await openNewProjectDialog(page);
        await shoot(page, `light-project-dialog-${width}`);
        await page.keyboard.press('Escape');
      }
      await page.close();
    }

    await captureEnglish(browser, server, token);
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

/** 工作目录弹窗与项目弹窗：字段最密的两个表单，单独验溢出与滚动。 */
async function captureFormDialogs(page, scheme) {
  await ensureSidebar(page);
  await page.click('#nav-sessions');
  await page.waitForSelector('#cwd-btn:not([hidden])', { timeout: 5_000 });
  await page.click('#cwd-btn');
  await page.waitForSelector('#workspace-dialog[open]', { timeout: 5_000 });
  await shoot(page, `${scheme}-workspace-dialog`);
  await page.keyboard.press('Escape');

  await ensureSidebar(page);
  await openNewProjectDialog(page);
  await shoot(page, `${scheme}-project-dialog`);
  await page.keyboard.press('Escape');
}

/** 项目弹窗入口整合进设置 → 工作目录与权限 → 项目与共享。 */
async function openNewProjectDialog(page) {
  await page.evaluate(() => document.querySelector('#open-settings')?.click());
  await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  await page.check('#set-advanced');
  await page.waitForSelector('#settings-projects-group:not([hidden])', { timeout: 5_000 });
  await page.click('#settings-project-new');
  await page.waitForSelector('#project-dialog[open]', { timeout: 5_000 });
}

/** 已完成但部分失败的运行详情：概况 + 任务行（失败 / 待人工）的视觉状态。 */
async function captureRunDetail(page, scheme) {
  await page.click('#history-list .history');
  await page.waitForSelector('#run-overview:not([hidden])', { timeout: 10_000 });
  // 任务明细已并入运行概况：展开折叠块再截图。
  await page.evaluate(() => {
    const details = document.getElementById('ro-details');
    if (details) details.open = true;
  });
  await page.waitForSelector('.run-task', { timeout: 10_000 });
  await shoot(page, `${scheme}-run-failed`);
  await page.setViewportSize({ width: 760, height: 700 });
  await shoot(page, `${scheme}-run-failed-760`);
  await page.setViewportSize({ width: 1440, height: 900 });
  // 760px 那一步把侧栏自动收起了；恢复宽度不会自己弹回来，先确保侧栏可见。
  await ensureSidebar(page);
  // 回到新会话，后续截图流程继续按原假设走。
  await page.click('#new-btn');
  await page.waitForSelector('#empty-state:not([hidden])', { timeout: 5_000 });
}

/** 加载态（R2-36）：拦住统计请求，让弹窗停在「正在统计…」时截图审计。 */
async function captureStates(page, scheme) {
  if (await page.evaluate(() => Boolean(document.querySelector('dialog[open]')))) {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await openView(page, 'sessions');
  await ensureSidebar(page);
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.evaluate(() => document.querySelector('#history-list .history')?.click());
  await page.waitForSelector('#stats-btn', { timeout: 10_000 });
  const statsPattern = new RegExp('/api/stats[?]');
  // 用一个闸门把响应挂住：截完加载态再放行并等处理器收尾，避免 unroute 时请求被继续。
  let releaseStats;
  const gate = new Promise((resolve) => {
    releaseStats = resolve;
  });
  let statsHandled;
  const handled = new Promise((resolve) => {
    statsHandled = resolve;
  });
  await page.route(statsPattern, async (route) => {
    await gate;
    try {
      await route.fulfill({ status: 200, json: { stats: { insufficient: true } } });
    } catch (error) {
      console.warn('stats 路由已完成：', error.message);
    } finally {
      statsHandled();
    }
  });
  await page.evaluate(() => document.querySelector('#stats-btn')?.click());
  await page.waitForSelector('#stats-dialog[open]', { timeout: 5_000 });
  await shoot(page, `${scheme}-stats-loading`);
  releaseStats();
  await handled;
  await page.unroute(statsPattern);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
}

/** 超长文本压力夹具（R2-36）：不改服务端数据，只拉长已渲染的可见文案。 */
async function captureStress(page, scheme) {
  await ensureSidebar(page);
  await openView(page, 'sessions');
  await page.waitForSelector('#history-list .history', { timeout: 10_000 });
  await page.evaluate(() => document.querySelector('#history-list .history')?.click());
  await page.waitForSelector('#run-overview:not([hidden])', { timeout: 10_000 });
  await page.evaluate(() => {
    const long =
      '超长文本压力测试：这条标题故意写得很长，用来检查截断、换行与操作按钮是否被挤出视口，而不是假设短文案总是成立。';
    const set = (selector, text) => {
      document.querySelectorAll(selector).forEach((node) => {
        node.textContent = text;
      });
    };
    set('#run-title', long);
    set('#run-subtitle', long + ' · 广播 · 2 个参与者 · 已完成');
    set('#history-list .history .h-prompt', long);
    set('.run-task .rt-title', long);
    set('.trg-item strong', long);
  });
  await page.evaluate(() => {
    const details = document.getElementById('ro-details');
    if (details) details.open = true;
  });
  await page.waitForTimeout(220);
  await shoot(page, `${scheme}-stress-long-text`);
  await page.setViewportSize({ width: 390, height: 844 });
  await shoot(page, `${scheme}-stress-long-text-390`);
  await page.setViewportSize({ width: 1440, height: 900 });
  await ensureSidebar(page);
  await openView(page, 'triggers');
  await page.waitForSelector('#trg-list .trg-item', { timeout: 10_000 });
  await page.evaluate(() => {
    const long =
      '超长触发器名称压力测试：用来确认侧栏列表与状态区不会把失败的徽标挤出屏幕，也不会产生横向滚动条。';
    document.querySelectorAll('#trg-list .trg-item strong').forEach((node) => {
      node.textContent = long;
    });
  });
  await shoot(page, `${scheme}-stress-triggers-long`);
}

/** 英文界面关键页：用来抓文本截断与控件宽度异常（R2-36 矩阵的一部分）。 */
async function captureEnglish(browser, server, token) {
  // 英文：只截关键页，用来抓文本截断与控件宽度异常。
  const en = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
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

  await en.keyboard.press('F1');
  await en.waitForSelector('#help-dialog[open]', { timeout: 5_000 });
  await en.click('#tour-next');
  await en.click('#tour-next');
  await shoot(en, 'en-help-quick');
  await en.keyboard.press('Escape');
  console.log('完成 en');
}
