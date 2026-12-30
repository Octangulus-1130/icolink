/* eslint-disable max-lines -- 端到端视觉截图矩阵：尺寸/主题/弹层/工作流画廊集中一处便于对照基线与复用夹具。 */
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

/** 多轮旧圆桌运行：GraphView 只读投影 + 轮次分组 + 联选。 */
function visualRoundRun(dir) {
  const baseAt = Date.parse('2026-12-09T00:00:00.000Z');
  const harnesses = ['workbuddy', 'dsh', 'codex'];
  const steps = [];
  for (let round = 1; round <= 3; round += 1) {
    for (const harnessId of harnesses) {
      steps.push({
        id: `r${round}_${harnessId}`,
        taskId: `t${round}_${harnessId}`,
        harnessId,
        state: 'COMPLETED',
        label: `${harnessId} · 第 ${round} 轮`,
        round,
        role: 'member',
        deliverable: true,
        attempt: 1,
        durationMs: 900 + round * 120,
        output: `第 ${round} 轮 ${harnessId} 观点摘要。`,
      });
    }
  }
  return {
    id: 'run_roundview01',
    prompt: '圆桌多轮：比较三个方案并达成共识',
    mode: 'roundtable',
    cwd: dir,
    harnessIds: harnesses,
    state: 'COMPLETED',
    outcome: 'ok',
    note: '',
    rounds: 3,
    synthesize: true,
    cancelled: false,
    timeoutMs: 0,
    createdAt: new Date(baseAt).toISOString(),
    endedAt: new Date(baseAt + 180_000).toISOString(),
    steps,
    synthesis: {
      id: 'syn_round',
      harnessId: 'workbuddy',
      name: 'WorkBuddy',
      state: 'COMPLETED',
      durationMs: 420,
      output: '三轮讨论共识：优先方案 B，保留方案 A 作为回退。',
    },
    graph: { tasks: [], nodeMap: {}, truncated: 0, ok: true, progress: {} },
    events: [],
    materials: [],
    citations: [],
    crossProject: [],
    failures: [],
  };
}

/** 32 节点压力模板：8 层 × 4 并行分支，验证自动分层、LOD 与聚焦淡化。 */
function addStressTemplate(workflows, harnessIds) {
  const tasks = [];
  for (let layer = 0; layer < 8; layer += 1) {
    for (let index = 0; index < 4; index += 1) {
      const id = `s${layer}_${index}`;
      const task = {
        id,
        kind: 'agent',
        title: `节点 ${layer * 4 + index + 1}`,
        description: '压力夹具：并行分支、检查与汇总。',
        assignedHarness: harnessIds[index % harnessIds.length],
      };
      if (layer > 0) task.dependencies = [`s${layer - 1}_${index}`];
      tasks.push(task);
    }
  }
  const result = workflows.create(
    normalizeTemplate({
      name: '压力测试：32 节点并行流水线',
      description: '8 层 × 4 分支的通用图，仅用于视觉验收。',
      defaults: { harnesses: [harnessIds[0]], mode: 'lead', rounds: 1, synthesize: true },
      graph: { tasks },
    }),
    { harnessIds },
  );
  if (!result.ok) throw new Error(`32 节点夹具模板不合法：${result.error}`);
  return result.workflow;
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
    onboarding: { plannerDone: true },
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
  addStressTemplate(workflows, HARNESSES);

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
  const roundRun = visualRoundRun(dir);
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
      get: (id) => (id === run.id ? run : id === roundRun.id ? roundRun : null),
      storage: {
        readRun: (id) => (id === run.id ? run : id === roundRun.id ? roundRun : null),
      },
      list: () => [publicRun(run), publicRun(roundRun)],
      runsOfThread: (tid) => [run, roundRun].filter((item) => (item.threadId || item.id) === tid),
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

async function railClick(page, selector) {
  await page.click(selector);
}

async function openPopover(page, button, panel) {
  const open = await page.evaluate((sel) => document.getElementById(sel)?.hidden === false, panel);
  if (!open) await page.click(button);
  await page.waitForSelector(`#${panel}:not([hidden])`, { timeout: 5_000 });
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
  const polish = await page.evaluate(() => {
    const issues = [];
    const visible = (el) => {
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    };
    const checkRegion = (sel, label) => {
      const root = document.querySelector(sel);
      if (!root || !visible(root)) return;
      for (const node of root.querySelectorAll('*')) {
        if (!visible(node)) continue;
        const ownText = [...node.childNodes]
          .filter((n) => n.nodeType === 3)
          .map((n) => n.textContent.trim())
          .join(' ');
        if (!ownText) continue;
        const size = parseFloat(getComputedStyle(node).fontSize);
        if (size < 11) issues.push(`${label} 小字 ${size}px: ${ownText.slice(0, 16)}`);
        if (node.tagName === 'P' && size < 12 && ownText.length > 12) {
          issues.push(`${label} 说明段过小 ${size}px: ${ownText.slice(0, 16)}`);
        }
      }
      const controls = [
        ...root.querySelectorAll(
          'button:not([hidden]), select, input:not([type="hidden"]):not([type="file"])',
        ),
      ]
        .filter(visible)
        .map((el) => ({
          el,
          r: el.getBoundingClientRect(),
          id: el.id || el.className || el.tagName,
          overlay: Boolean(
            el.closest('.side-filter-pop, .popover, .side-menu, .inbox-panel, .wb-menu, .ws-pop'),
          ),
        }));
      for (let i = 0; i < controls.length; i += 1) {
        for (let j = i + 1; j < controls.length; j += 1) {
          const a = controls[i];
          const b = controls[j];
          if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
          if (a.overlay !== b.overlay) continue; // 浮层盖住列表是预期行为，只查同一层内重叠
          const ox = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
          const oy = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
          if (ox > 2 && oy > 2) issues.push(`${label} 控件重叠: ${a.id} / ${b.id}`);
        }
      }
    };
    checkRegion('.sidebar-status', '侧栏状态行');
    checkRegion('.rail', '图标栏');
    checkRegion('.toolbar-new', '顶部新建');
    checkRegion('#side-sessions', '会话侧栏');
    checkRegion('.composer', '输入区');
    checkRegion('.toolbar', '顶栏');
    checkRegion('#automation-drawer', '自动化总览抽屉');
    checkRegion('#knowledge-drawer', '知识库抽屉');
    checkRegion('.ws-pop', '工作目录 popover');
    for (const pop of document.querySelectorAll(
      '.popover:not([hidden]), .side-menu:not([hidden]), .r5-drawer:not([hidden]), .ws-pop:not([hidden])',
    )) {
      const r = pop.getBoundingClientRect();
      if (r.left < -1 || r.right > window.innerWidth + 1 || r.top < -1 || r.bottom > window.innerHeight + 1) {
        issues.push(
          `弹层越界: ${pop.id} ${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)}`,
        );
      }
    }
    // R3 冷峻低饱和审计：只允许 1 强调（钢蓝）+ 4 语义色相 + 中性灰；
    // 高饱和/强调色背景面积不得超过视口 5%。
    const parseRgb = (value) => {
      const m = /rgba?\(([^)]+)\)/.exec(String(value || ''));
      if (!m) return null;
      const parts = m[1].split(',').map((x) => parseFloat(x));
      return { r: parts[0], g: parts[1], b: parts[2], a: parts[3] ?? 1 };
    };
    const hueInfo = ({ r, g, b }) => {
      const rn = r / 255;
      const gn = g / 255;
      const bn = b / 255;
      const max = Math.max(rn, gn, bn);
      const min = Math.min(rn, gn, bn);
      const l = (max + min) / 2;
      const d = max - min;
      if (d < 0.03 || l < 0.06 || l > 0.94) return null;
      const s = d / Math.max(0.0001, 1 - Math.abs(2 * l - 1));
      if (s < 0.2) return null;
      let h = 0;
      if (max === rn) h = ((gn - bn) / d) % 6;
      else if (max === gn) h = (bn - rn) / d + 2;
      else h = (rn - gn) / d + 4;
      h *= 60;
      if (h < 0) h += 360;
      let hue = 'other';
      if (h >= 175 && h <= 235) hue = 'steel';
      else if (h >= 90 && h < 175) hue = 'ok';
      else if (h >= 25 && h < 70) hue = 'warn';
      else if (h >= 330 || h < 25) hue = 'err';
      return { hue, s, l };
    };
    const vw = window.innerWidth * window.innerHeight;
    const hues = new Set();
    let saturatedArea = 0;
    for (const el of document.querySelectorAll('body *')) {
      const r0 = el.getBoundingClientRect();
      if (r0.width <= 0 || r0.height <= 0) continue;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const bg = parseRgb(style.backgroundColor);
      const fg = parseRgb(style.color);
      const border = parseRgb(style.borderTopColor);
      for (const [col, isBg] of [
        [bg, true],
        [fg, false],
        [border, false],
      ]) {
        if (!col || col.a < 0.5) continue;
        const info = hueInfo(col);
        if (!info) continue;
        // 低饱和钢蓝浅染（选中行 / 语义细边）计入色相家族但不计作高饱和面积；
        // 「有彩背景面积」只统计真正高饱和（s≥0.5 且不透明）的实底。
        hues.add(info.hue);
        if (isBg && col.a >= 0.85 && info.s >= 0.5) saturatedArea += Math.min(r0.width * r0.height, vw);
      }
    }
    if (hues.has('other')) issues.push('配色审计: 出现预期之外的色相（应仅 钢蓝+4 语义+中性）');
    if (saturatedArea / vw > 0.05) {
      issues.push(
        `配色审计: 有彩背景面积 ${(Math.round((saturatedArea / vw) * 1000) / 10).toString()}% > 5%`,
      );
    }
    return [...new Set(issues)].slice(0, 4);
  });
  for (const issue of polish) reportProblem(name, issue);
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

/** R2：确保右侧工作台可见（桌面展开折叠栏；窄屏切到画布页签）。 */
async function showRightPane(page) {
  const narrow = await page.evaluate(() => window.matchMedia('(max-width: 899px)').matches);
  if (narrow) {
    const hidden = await page.evaluate(() => document.getElementById('graph-pane')?.offsetParent === null);
    if (hidden) await page.evaluate(() => document.getElementById('wb-tab-graph')?.click());
    await page.waitForFunction(() => document.getElementById('graph-pane')?.offsetParent !== null, null, {
      timeout: 5_000,
    });
    return;
  }
  const collapsed = await page.evaluate(() =>
    document.querySelector('.main')?.classList.contains('is-graph-collapsed'),
  );
  if (collapsed) {
    await page.evaluate(() => document.getElementById('wb-toggle-canvas')?.click());
    await page.waitForFunction(
      () => !document.querySelector('.main')?.classList.contains('is-graph-collapsed'),
      null,
      { timeout: 5_000 },
    );
  }
}

async function openWorkbenchLibrary(page) {
  const open = await page.evaluate(() =>
    document.getElementById('graph-pane')?.classList.contains('is-library-open'),
  );
  if (!open) {
    await page.evaluate(() => document.getElementById('wb-more-btn')?.click());
    await page.waitForSelector('#wb-more-menu:not([hidden])', { timeout: 5_000 });
    await page.evaluate(() => document.getElementById('wb-library-item')?.click());
  }
  await page.waitForFunction(
    () => document.getElementById('graph-pane')?.classList.contains('is-library-open'),
    null,
    { timeout: 10_000 },
  );
  await page.waitForSelector('#side-workflows', { state: 'visible', timeout: 10_000 });
}

async function pickWorkflowTemplate(page, matcherText = '') {
  // R3：空会话默认不显示右栏，用左侧「+ → 从模板开始」进入模板抽屉；已有线程时用右侧「模板」。
  const emptyCollapsed = await page.evaluate(
    () =>
      document.getElementById('window')?.classList.contains('is-empty-session') &&
      document.querySelector('.main')?.classList.contains('is-graph-collapsed'),
  );
  if (emptyCollapsed) {
    const narrowSide = await page.evaluate(
      () => document.querySelector('.window')?.classList.contains('is-sidebar-collapsed') === true,
    );
    if (narrowSide) {
      await page.keyboard.press('Control+b');
      await page.waitForTimeout(240);
    }
    await page.click('#new-btn');
    await page.waitForSelector('#new-menu:not([hidden])', { timeout: 5_000 });
    await page.click('#new-template-item');
    await page.waitForFunction(
      () => document.getElementById('graph-pane')?.classList.contains('is-library-open'),
      null,
      { timeout: 10_000 },
    );
    await page.waitForSelector('#side-workflows', { state: 'visible', timeout: 10_000 });
  } else {
    await showRightPane(page);
    await openWorkbenchLibrary(page);
  }
  if (matcherText) {
    await page.locator('.wf-template').filter({ hasText: matcherText }).first().click();
  } else {
    await page.evaluate(() => document.querySelector('.wf-template')?.click());
  }
  await page.waitForFunction(
    () =>
      document.getElementById('graph-pane')?.dataset.mode === 'edit' &&
      !document.getElementById('graph-pane')?.classList.contains('is-library-open'),
    null,
    { timeout: 10_000 },
  );
  await page.waitForSelector('.wf-node', { timeout: 10_000 });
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
  [960, 700],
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
      await page.waitForSelector('#nav-sessions', { state: 'attached', timeout: 10_000 });

      for (const [width, height] of SIZES) {
        await page.setViewportSize({ width, height });
        await page.waitForTimeout(280);
        await shoot(page, `${scheme}-sessions-${width}`);
      }

      await page.setViewportSize({ width: 1440, height: 900 });
      await ensureSidebar(page);
      await captureRunDetail(page, scheme);
      await ensureSidebar(page);
      await captureR1Shots(page, scheme);
      await ensureSidebar(page);
      await captureMultiRound(page, scheme);
      await ensureSidebar(page);
      await pickWorkflowTemplate(page, '并行评审');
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
      await showRightPane(page);
      await shoot(page, `${scheme}-workflows-760`);
      await page.evaluate(() => document.getElementById('wb-tab-chat')?.click());
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(220);

      await captureBigGraph(page, scheme);

      await ensureSidebar(page);
      await railClick(page, '#nav-triggers');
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
      await page.click('#automation-close');
      await page.waitForFunction(() => document.getElementById('automation-drawer')?.hidden === true);

      await ensureSidebar(page);
      await railClick(page, '#open-settings');
      await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
      await shoot(page, `${scheme}-settings`);
      await page.setViewportSize({ width: 760, height: 700 });
      await shoot(page, `${scheme}-settings-760`);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('#settings-dialog')?.open);
      // 从 760 拉回 1440 后侧栏会保持收起：先展开再截指南。
      await ensureSidebar(page);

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
      await page.waitForSelector('#nav-sessions', { state: 'attached', timeout: 10_000 });

      await showRightPane(page);
      await openWorkbenchLibrary(page);
      await page.evaluate(() => document.querySelector('.wf-template')?.click());
      await page.waitForFunction(
        () =>
          document.getElementById('graph-pane')?.dataset.mode === 'edit' &&
          !document.getElementById('graph-pane')?.classList.contains('is-library-open'),
        null,
        { timeout: 10_000 },
      );
      await page.waitForSelector('.wf-node', { timeout: 10_000 });
      await shoot(page, `light-workflows-${width}`);
      await page.evaluate(() => document.getElementById('wb-tab-chat')?.click());
      await page.waitForTimeout(160);

      await openView(page, 'triggers');
      await page.waitForSelector('#trg-list .trg-item', { state: 'attached', timeout: 10_000 });
      await page.evaluate(() => document.querySelector('#trg-list .trg-item')?.click());
      await shoot(page, `light-triggers-${width}`);
      await page.evaluate(() => document.getElementById('automation-close')?.click());
      await page.waitForTimeout(120);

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
        await page.waitForSelector('#workspace-pop:not([hidden])', { timeout: 5_000 });
        await shoot(page, `light-workspace-dialog-${width}`);
        await page.keyboard.press('Escape');
        await page.waitForTimeout(200);
        await openNewProjectDialog(page);
        await shoot(page, `light-project-dialog-${width}`);
        await page.keyboard.press('Escape');
      }
      await page.close();
    }

    // R4 截图矩阵（1440/1280/960/390 亮暗）：图标栏 + 侧栏搜索 + 底部停靠输入区 + 右侧工作台。
    for (const scheme of ONLY_DARK ? ['dark'] : ['light', 'dark']) {
      await captureR4Shots(browser, server, token, scheme);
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
  await page.waitForSelector('#workspace-pop:not([hidden])', { timeout: 5_000 });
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

/** 多轮旧圆桌场景：线程视图 + 右栏只读投影、轮次折叠摘要与聚焦淡化。 */
async function captureMultiRound(page, scheme) {
  await ensureSidebar(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(240);
  const item = page.locator('#history-list .history').nth(1);
  await item.click();
  await page.waitForSelector('.graph-node[data-node-id]', { timeout: 10_000 });
  await page.waitForSelector('#graph-legacy-badge:not([hidden])', { timeout: 5_000 });
  await page.waitForTimeout(320);
  await shoot(page, `${scheme}-r1-thread-rounds`);
  // 悬停一个节点：聚焦路径高亮上下游、其余淡化；并行/轮次分组可折叠。
  await page.locator('.graph-node').first().hover();
  await page.waitForTimeout(200);
  await shoot(page, `${scheme}-r1-graph-rounds-focus`);
  const group = page.locator('.graph-group-head').first();
  if (await group.count()) {
    const before = await page.locator('.graph-node:not([hidden])').count();
    await group.click();
    await page.waitForTimeout(160);
    const after = await page.locator('.graph-node:not([hidden])').count();
    if (after >= before) await group.click();
  }
  await page.click('#new-btn');
  await page.waitForSelector('#new-menu:not([hidden])', { timeout: 5_000 });
  await page.click('#new-session-item');
  await page.waitForFunction(
    () => document.getElementById('window')?.classList.contains('is-empty-session'),
    null,
    {
      timeout: 5_000,
    },
  );
}

/** 32 节点压力图：自动分层、LOD 远/中/近景、选中聚焦路径淡化其余、边标签默认隐藏。 */
async function captureBigGraph(page, scheme) {
  await ensureSidebar(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(220);
  await pickWorkflowTemplate(page, '32 节点');
  await page.waitForFunction(() => document.querySelectorAll('.wf-node').length === 32, null, {
    timeout: 10_000,
  });
  await page.waitForTimeout(260);
  if (await page.locator('#wf-inspector').isVisible()) {
    await page.evaluate(() => document.getElementById('wf-inspector-toggle')?.click());
    await page.waitForFunction(() => document.getElementById('wf-inspector')?.hidden === true);
  }
  await page.evaluate(() => document.getElementById('wf-fit')?.click());
  await page.waitForTimeout(200);
  // 默认状态：边标签隐藏（缩放未到 100% 且未选中边）。
  const labels = await page.evaluate(() =>
    [...document.querySelectorAll('.wf-edge-label')].slice(0, 3).map((el) => getComputedStyle(el).opacity),
  );
  if (labels.some((value) => Number(value) > 0.05))
    reportProblem(`${scheme}-r1-graph-32nodes`, '边标签应默认隐藏');
  // 选中一个当前视野内的节点：上下游保留、无关分支淡化（右侧 pane 较窄时部分节点在视野外）。
  const focusIndex = await page.evaluate(() => {
    const c = document.querySelector('.wf-canvas')?.getBoundingClientRect();
    if (!c) return 0;
    const nodes = [...document.querySelectorAll('.wf-node')];
    const inside = nodes.findIndex((node) => {
      const r = node.getBoundingClientRect();
      return r.left >= c.left && r.right <= c.right && r.top >= c.top && r.bottom <= c.bottom;
    });
    return inside >= 0 ? inside : Math.floor(nodes.length / 2);
  });
  await page.locator('.wf-node').nth(focusIndex).click();
  await page.waitForTimeout(220);
  await shoot(page, `${scheme}-r1-graph-32nodes-focus`);
  const dimmed = await page.locator('.wf-node.is-dimmed').count();
  if (!dimmed) reportProblem(`${scheme}-r1-graph-32nodes-focus`, '聚焦路径未淡化无关节点');
  // 远景 LOD（连续缩小到 45% 附近）：只留标题与状态点。
  for (let i = 0; i < 5; i += 1) await page.click('#wf-zoom-out');
  await page.waitForSelector('.wf-canvas.is-zoom-far', { timeout: 5_000 });
  await shoot(page, `${scheme}-r1-graph-32nodes-far`);
  await page.click('#wf-fit');
  await page.waitForTimeout(160);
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
  await page.setViewportSize({ width: 1280, height: 800 });
  await shoot(page, `${scheme}-r1-thread-1280`);
  await page.setViewportSize({ width: 760, height: 700 });
  await shoot(page, `${scheme}-run-failed-760`);
  await page.setViewportSize({ width: 1440, height: 900 });
  // 760px 那一步把侧栏自动收起了；恢复宽度不会自己弹回来，先确保侧栏可见。
  await ensureSidebar(page);
  // 回到新会话：+ → 新建会话（R3 空会话不显示右栏）。
  await page.click('#new-btn');
  await page.waitForSelector('#new-menu:not([hidden])');
  await page.click('#new-session-item');
  await page.waitForFunction(
    () => document.getElementById('window')?.classList.contains('is-empty-session'),
    null,
    {
      timeout: 5_000,
    },
  );
  await page.waitForFunction(() => document.getElementById('graph-pane')?.offsetParent === null, null, {
    timeout: 5_000,
  });
}

/** R4 外壳重点截图：模型弹层 / 侧栏搜索与筛选（常驻搜索框） / 窄屏。 */
async function captureR1Shots(page, scheme) {
  await ensureSidebar(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(240);
  await openPopover(page, '#harness-picker-btn', 'harness-popover');
  await shoot(page, `${scheme}-r1-model-popover`);
  await page.keyboard.press('Escape');
  await page.click('#history-filter-toggle');
  await page.waitForSelector('#history-filter-pop:not([hidden])');
  await shoot(page, `${scheme}-r1-sidebar-filter`);
  await page.keyboard.press('Escape');

  // 窄屏 390：空会话 + 侧栏抽屉 + 模型弹层。
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(320);
  await shoot(page, `${scheme}-r1-empty-390`);
  await openPopover(page, '#harness-picker-btn', 'harness-popover');
  await shoot(page, `${scheme}-r1-model-390`);
  await page.keyboard.press('Escape');
  if (
    await page.evaluate(() => document.querySelector('.window')?.classList.contains('is-sidebar-collapsed'))
  ) {
    await page.click('#show-sidebar');
    await page.waitForTimeout(260);
  }
  await shoot(page, `${scheme}-r1-sidebar-390`);
  await page.click('#hide-sidebar');
  await page.waitForTimeout(260);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(220);
}

/** R4 重点截图矩阵（亮暗 × 1440/1280/960/390）：空会话 / 新建菜单 / 模型弹层 /
 *  图标栏+侧栏+底部状态行 / 空白流程编辑态 / 添加菜单 / ⋯ 菜单 / 模板抽屉 /
 *  模板编辑态 / 检查器 / 运行态头部 / 窄屏侧栏抽屉。 */
async function captureR4Shots(browser, server, token, scheme) {
  const sizes = [
    [1440, 900],
    [1280, 800],
    [960, 620],
    [390, 844],
  ];
  for (const [width, height] of sizes) {
    const narrow = width <= 900;
    const page = await browser.newPage({ viewport: { width, height }, colorScheme: scheme });
    await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#nav-sessions', { state: 'attached', timeout: 10_000 });
    await page.waitForSelector('#history-list .history', { timeout: 10_000 }).catch(() => {});
    await page.waitForTimeout(360);
    // 空会话：无右栏、底部停靠输入区、图标栏 + 侧栏（搜索框/分组列表/底部状态行）。
    await shoot(page, `${scheme}-r4-empty-${width}`);

    await openPopover(page, '#harness-picker-btn', 'harness-popover');
    await shoot(page, `${scheme}-r4-model-popover-${width}`);
    await page.keyboard.press('Escape');
    await page.waitForSelector('#harness-popover', { state: 'hidden' });

    await page.click('#new-btn');
    await page.waitForSelector('#new-menu:not([hidden])', { timeout: 5_000 });
    await shoot(page, `${scheme}-r4-new-menu-${width}`);
    await page.keyboard.press('Escape');
    await page.waitForSelector('#new-menu', { state: 'hidden' });

    // 空白流程编辑态：新建 → 空白流程，展开右栏 Workbench。
    await page.click('#new-btn');
    await page.waitForSelector('#new-menu:not([hidden])', { timeout: 5_000 });
    await page.click('#new-blank-item');
    await page.waitForFunction(() => document.getElementById('graph-pane')?.dataset.mode === 'edit', null, {
      timeout: 10_000,
    });
    await page.waitForSelector('.wf-node', { timeout: 10_000 });
    await page.waitForTimeout(620);
    await shoot(page, `${scheme}-r4-blank-edit-${width}`);

    await page.click('#wb-add-btn');
    await page.waitForSelector('#wb-add-menu:not([hidden])', { timeout: 5_000 });
    await shoot(page, `${scheme}-r4-add-menu-${width}`);
    await page.keyboard.press('Escape');
    await page.waitForSelector('#wb-add-menu', { state: 'hidden' });

    await page.click('#wb-more-btn');
    await page.waitForSelector('#wb-more-menu:not([hidden])', { timeout: 5_000 });
    await shoot(page, `${scheme}-r4-more-menu-${width}`);
    await page.click('#wb-library-item');
    await page.waitForFunction(
      () => document.getElementById('graph-pane')?.classList.contains('is-library-open'),
      null,
      { timeout: 10_000 },
    );
    await page.waitForSelector('#side-workflows', { state: 'visible', timeout: 10_000 });
    await page.waitForTimeout(280);
    await shoot(page, `${scheme}-r4-templates-${width}`);

    // 打开模板 → 编辑态（自动 fit，不裁切节点）。
    await page.evaluate(() => {
      const items = [...document.querySelectorAll('.wf-template')];
      const pick = items.find((item) => !(item.textContent || '').includes('32 节点')) || items[0];
      pick?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await page.waitForFunction(
      () =>
        document.getElementById('graph-pane')?.dataset.mode === 'edit' &&
        !document.getElementById('graph-pane')?.classList.contains('is-library-open'),
      null,
      { timeout: 10_000 },
    );
    await page.waitForSelector('.wf-node', { timeout: 10_000 });
    await page.waitForTimeout(520);
    await shoot(page, `${scheme}-r4-edit-${width}`);

    // 选中节点 → 检查器抽屉。
    await page.evaluate(() => document.querySelector('.wf-node')?.click());
    await page.waitForSelector('#wf-inspector:not([hidden])', { timeout: 5_000 });
    await page.waitForTimeout(240);
    await shoot(page, `${scheme}-r4-inspector-${width}`);
    if (await page.locator('#wf-inspector').isVisible()) {
      await page.evaluate(() => document.getElementById('wf-inspector-toggle')?.click());
    }
    await page.waitForFunction(() => document.getElementById('wf-inspector')?.hidden === true);

    // 运行态：打开一条已完成运行，右栏显示只读运行图（960 默认折叠，先展开再等节点可见）。
    await page.evaluate(() => document.querySelector('#history-list .history')?.click());
    await page.waitForFunction(() => document.getElementById('graph-pane')?.offsetParent !== null, null, {
      timeout: 5_000,
    });
    await showRightPane(page);
    await page.waitForSelector('.graph-node[data-node-id]', { state: 'attached', timeout: 10_000 });
    await page.waitForTimeout(420);
    await shoot(page, `${scheme}-r4-run-${width}`);

    // 侧栏全貌 / 窄屏抽屉：图标栏 + 搜索框 + 分组列表 + 底部状态行。
    if (narrow) {
      await page.click('#show-sidebar');
      await page.waitForTimeout(300);
    }
    await shoot(page, `${scheme}-r4-sidebar-${width}`);
    await page.close();
  }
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
  await page.waitForSelector('#open-settings', { timeout: 10_000 });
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
  await page.click('#automation-close');
  await page.waitForFunction(() => document.getElementById('automation-drawer')?.hidden === true);
}

/** 英文界面关键页：用来抓文本截断与控件宽度异常（R2-36 矩阵的一部分）。 */
async function captureEnglish(browser, server, token) {
  // 英文：只截关键页，用来抓文本截断与控件宽度异常。
  const en = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
  await en.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await en.waitForSelector('#nav-sessions', { state: 'attached', timeout: 10_000 });
  await en.evaluate(async (value) => {
    await fetch('/api/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${value}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ locale: 'en' }),
    });
  }, token);
  await en.evaluate(() => window.localStorage.setItem('icolink.locale', 'en'));
  await en.reload({ waitUntil: 'domcontentloaded' });
  await en.waitForSelector('#nav-sessions', { state: 'attached', timeout: 10_000 });
  await shoot(en, 'en-sessions-1440');

  await en.setViewportSize({ width: 390, height: 844 });
  await shoot(en, 'en-sessions-390');
  await openView(en, 'triggers');
  await en.waitForSelector('#trg-list .trg-item', { state: 'attached', timeout: 10_000 });
  await en.evaluate(() => document.querySelector('#trg-list .trg-item')?.click());
  await shoot(en, 'en-triggers-390');
  await en.setViewportSize({ width: 1440, height: 900 });

  await openView(en, 'sessions');
  await ensureSidebar(en);
  await pickWorkflowTemplate(en);
  await shoot(en, 'en-workflows');

  await ensureSidebar(en);
  await railClick(en, '#nav-triggers');
  await en.waitForSelector('#trg-list .trg-item', { timeout: 10_000 });
  await en.click('#trg-list .trg-item');
  await shoot(en, 'en-triggers');
  await en.click('#automation-close');
  await en.waitForFunction(() => document.getElementById('automation-drawer')?.hidden === true);

  await ensureSidebar(en);
  await railClick(en, '#open-settings');
  await en.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  await shoot(en, 'en-settings');
  await en.keyboard.press('Escape');
  await en.waitForFunction(() => !document.querySelector('#settings-dialog')?.open);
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
