/**
 * G1 视觉截图矩阵（light/dark × 1440/1280/960/390）：
 * 主界面、单/多节点计划卡、行内编辑、右栏有连线复杂流程图、运行设置、
 * 自动化总览（无表单）、设为自动化表单、知识库现状/主界面隐藏项、需要人工处理、窄屏。
 * 临时目录 + 假 Harness，不消耗真实额度，不读写 ~/.icolink。
 * 用法：node e2e/g1-visual.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { WorkflowStore } from '../src/workflows/store.js';
import { normalizeTemplate } from '../src/workflows/schema.js';
import { TriggerStore } from '../src/triggers/store.js';
import { TriggerManager } from '../src/triggers/manager.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'e2e', 'shots');
const HARNESSES = ['workbuddy', 'dsh', 'backup'];
const NAME = { workbuddy: 'WorkBuddy', dsh: 'DeepSeek Harness', backup: 'Backup Harness' };
const WIDTHS = [1440, 1280, 960, 390];
const THEMES = ['light', 'dark'];
const problems = [];

async function launchBrowser() {
  const { chromium } = await import('playwright-core');
  for (const channel of ['chrome', 'msedge']) {
    try {
      return await chromium.launch({ channel, headless: true });
    } catch {
      /* next */
    }
  }
  throw new Error('本机没有 Chrome / Edge，无法生成 G1 截图');
}

function makeCore(dir) {
  const store = new Store(path.join(dir, 'sessions.json'));
  const workflows = new WorkflowStore(path.join(dir, 'workflows.json'));
  const wf = workflows.create(
    normalizeTemplate({
      name: 'G1 巡检流',
      description: 'G1 视觉夹具',
      defaults: { harnesses: HARNESSES, mode: 'lead', rounds: 1, synthesize: true },
      graph: {
        tasks: [
          { id: 't1', kind: 'agent', title: '执行', description: '执行任务', assignedHarness: 'workbuddy' },
        ],
      },
    }),
    { harnessIds: HARNESSES },
  );
  if (!wf.ok) throw new Error(wf.error);
  const triggers = new TriggerStore(path.join(dir, 'triggers.json'));
  const core = {
    store,
    workflows,
    triggers,
    config: {
      settings: {
        workspaceRoots: [dir],
        sandbox: { mode: 'off' },
        budget: {},
        historyRetentionRuns: 40,
        planner: { llm: { enabled: 'off' } },
      },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: NAME[id], detected: true } })),
      capabilityProfiles: () => ({}),
      listHarnessesAsync: async () =>
        HARNESSES.map((id) => ({
          id,
          name: NAME[id],
          detected: true,
          authStatus: 'ready',
          version: '1.0.0',
        })),
      findHarness: (id) => ({ id, name: NAME[id], detected: true, authStatus: 'ready' }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
      updateSettings: (patch) => {
        Object.assign(core.config.settings, patch);
        return core.config.settings;
      },
    },
    projects: { get: () => null, rootsFor: (_p, roots) => roots || [dir], list: () => [] },
    orchestrator: {
      start: async (input, options = {}) => {
        const needsHuman = /人工|复核失败/.test(String(input.prompt || ''));
        const source =
          Array.isArray(input.graph?.tasks) && input.graph.tasks.length
            ? input.graph.tasks
            : [{ id: 't1', title: '任务', assignedHarness: 'workbuddy' }];
        const tasks = source.map((task, i) => ({
          ...task,
          id: task.id || `t${i + 1}`,
          title: task.title || `节点 ${i + 1}`,
          status: 'COMPLETED',
          dependencies: task.dependencies || [],
        }));
        if (needsHuman) {
          tasks[0].status = 'FAILED';
          tasks[0].needsHuman = true;
          tasks[0].error = '复核未通过：需要你决定怎么继续';
        }
        const run = store.createRun(
          {
            prompt: input.prompt,
            mode: input.mode || 'lead',
            cwd: input.cwd,
            workspace: input.workspace,
            harnessIds: input.harnessIds || HARNESSES,
            draftId: input.draftId,
            draftRevision: input.draftRevision,
            confirmedBy: input.confirmedBy,
            confirmedAt: input.confirmedAt,
            confirmedHash: input.confirmedHash,
            origin: input.origin,
            graph: { tasks, nodeMap: {}, ok: true },
            design: input.design,
          },
          { id: options.runId || options.id },
        );
        const step = store.addStep(run.id, {
          harnessId: tasks[0].assignedHarness || 'workbuddy',
          name: NAME[tasks[0].assignedHarness] || 'WorkBuddy',
          label: tasks[0].title,
          taskId: tasks[0].id,
        });
        store.updateStep(run.id, step.id, {
          state: needsHuman ? 'FAILED' : 'COMPLETED',
          error: needsHuman ? tasks[0].error : '',
          durationMs: 120,
        });
        store.appendOutput(run.id, step.id, '## 结果\n\n- 结论：方案可行\n- 风险：需要验证');
        store.finishRun(
          run.id,
          needsHuman ? 'FAILED' : 'COMPLETED',
          needsHuman ? tasks[0].error : '',
          needsHuman ? null : 'ok',
        );
        return store.get(run.id);
      },
      cancel: (id) => store.get(id),
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
      knowledgeOf: () => null,
    },
    audit: { status: () => ({ writable: true }), append: () => {}, prune: () => null, retentionDays: 30 },
  };
  core.triggerManager = new TriggerManager({ core, store: triggers });
  return core;
}

async function shoot(page, name, extra = {}) {
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
  const audit = await page.evaluate(() => {
    const overflow = document.documentElement.scrollWidth - window.innerWidth;
    const dialogOpen = document.querySelectorAll('dialog[open]').length;
    const clipped = [];
    for (const node of document.querySelectorAll(
      '#plan-card button, #plan-card .plan-node-title, #automation-drawer button, .trg-item strong',
    )) {
      const style = getComputedStyle(node);
      if (style.display === 'none' || !node.getClientRects().length) continue;
      if (node.scrollWidth > node.clientWidth + 3 && style.overflow !== 'visible')
        clipped.push(node.textContent.trim().slice(0, 24));
    }
    const card = document.getElementById('plan-card');
    const cardBox = card && !card.hidden ? card.getBoundingClientRect() : null;
    return { overflow, dialogOpen, clipped: clipped.slice(0, 4), cardBox };
  });
  if (audit.overflow > 1) problems.push(`${name}: 横向溢出 ${audit.overflow}px`);
  if (audit.dialogOpen > 0) problems.push(`${name}: 出现模态 dialog ${audit.dialogOpen}`);
  if (audit.clipped.length) problems.push(`${name}: 文本截断 ${audit.clipped.join(' | ')}`);
  if (
    audit.cardBox &&
    (audit.cardBox.left < -1 || audit.cardBox.right > (await page.evaluate(() => window.innerWidth)) + 1)
  ) {
    problems.push(`${name}: 计划卡越出视口`);
  }
  if (extra.requireGraphEdges) {
    const graph = await page.evaluate(() => ({
      nodes: document.querySelectorAll('.graph-node[data-node-id]').length,
      edges: document.querySelectorAll('svg.graph-edges path.graph-edge').length,
      markers: document.querySelectorAll('svg.graph-edges path.graph-edge[marker-end]').length,
    }));
    if (graph.nodes >= 2 && (graph.edges < 2 || graph.markers < 2)) {
      problems.push(`${name}: 流程图边/箭头不足 ${JSON.stringify(graph)}`);
    }
  }
  if (extra.readableGraph) {
    const info = await page.evaluate(() => {
      const canvas = document.getElementById('graph-canvas');
      const viewport = document.getElementById('graph-viewport');
      const box = viewport?.getBoundingClientRect();
      const nodes = [...document.querySelectorAll('.graph-node[data-node-id]')].map((node) => {
        const r = node.getBoundingClientRect();
        const title = node.querySelector('.gn-title');
        return {
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom,
          fontSize: title ? parseFloat(getComputedStyle(title).fontSize) || 0 : 0,
        };
      });
      const edges = [...document.querySelectorAll('svg.graph-edges path.graph-edge')].map((p) => ({
        marker: p.getAttribute('marker-end') || '',
        d: p.getAttribute('d') || '',
      }));
      return {
        zoom: Number(canvas?.dataset.fitZoom || 0),
        box: box ? { left: box.left, right: box.right, top: box.top, bottom: box.bottom } : null,
        nodes,
        edges,
        vw: window.innerWidth,
      };
    });
    if (!info.box || info.nodes.length < 5) {
      problems.push(`${name}: 复杂图节点/视口缺失`);
    } else {
      if (info.zoom < 90) problems.push(`${name}: 默认分栏缩放 ${info.zoom}% 低于可读下限 90%`);
      const outsideX = info.nodes.filter(
        (node) =>
          node.left < Math.max(0, info.box.left) - 1 || node.right > Math.min(info.vw, info.box.right) + 1,
      ).length;
      if (outsideX) problems.push(`${name}: ${outsideX} 个节点横向超出右栏视口`);
      const visibleTop = info.nodes.some((node) => node.top < info.box.bottom && node.bottom > info.box.top);
      if (!visibleTop) problems.push(`${name}: 没有节点落在视口内`);
      if (!info.edges.every((edge) => edge.marker.includes('graph-arrow') && edge.d.includes('C'))) {
        problems.push(`${name}: 有向箭头/连线不完整`);
      }
    }
  }
}

async function main() {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-g1-visual-')));
  const core = makeCore(dir);
  const token = 'g1-visual-0123456789abcdef';
  const browser = await launchBrowser();
  try {
    for (const scheme of THEMES) {
      for (const width of WIDTHS) {
        const server = await startServer({ core, token, port: 0 });
        const base = `http://127.0.0.1:${server.port}`;
        const height = width <= 390 ? 844 : width >= 1440 ? 900 : width >= 1280 ? 800 : 720;
        const page = await browser.newPage({ viewport: { width, height }, colorScheme: scheme });
        const errors = [];
        page.on('pageerror', (error) => errors.push(String(error)));
        await page.addInitScript((theme) => {
          try {
            window.localStorage.setItem('icolink.theme', theme);
          } catch {
            /* ignore */
          }
        }, scheme);
        await page.goto(`${base}/#t=${token}`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });
        await page.waitForFunction(() => document.getElementById('boot')?.hidden === true, null, {
          timeout: 10_000,
        });
        await page.waitForTimeout(350);
        const prefix = `${scheme}-g1`;

        // 主界面 + 隐藏的技术面板检查
        const hidden = await page.evaluate(() => ({
          threadHidden: document.getElementById('thread-context')?.hidden === true,
          compare: document.getElementById('compare-btn') || document.getElementById('compare-dialog'),
        }));
        if (!hidden.threadHidden || hidden.compare) problems.push(`${prefix}-main-${width}: 技术面板未隐藏`);
        await shoot(page, `${prefix}-main-${width}`);

        // 选全部模型
        await page.click('#harness-picker-btn');
        await page.waitForSelector('#harness-popover:not([hidden])');
        const boxes = page.locator('#harness-list .harness input[type="checkbox"]');
        for (let i = 0; i < (await boxes.count()); i += 1) {
          if (!(await boxes.nth(i).isChecked())) await boxes.nth(i).check();
        }
        await page.keyboard.press('Escape');
        await page.waitForSelector('#harness-popover', { state: 'hidden' });

        // 单节点极简计划卡
        await page.fill('#prompt', '帮我写一份简短说明');
        await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
        await page.click('#send-btn');
        await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 15_000 });
        await page.waitForSelector('.graph-node[data-node-id]', { state: 'attached', timeout: 10_000 });
        await page.waitForTimeout(350);
        await shoot(page, `${prefix}-plan-single-${width}`);

        // 多节点复杂计划卡 + 右栏有连线流程图（新会话，避免把第二条当改图指令）
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });
        await page.click('#harness-picker-btn');
        await page.waitForSelector('#harness-popover:not([hidden])');
        const boxes2 = page.locator('#harness-list .harness input[type="checkbox"]');
        for (let i = 0; i < (await boxes2.count()); i += 1) {
          if (!(await boxes2.nth(i).isChecked())) await boxes2.nth(i).check();
        }
        await page.keyboard.press('Escape');
        await page.waitForSelector('#harness-popover', { state: 'hidden' });
        await page.fill('#prompt', '先计划，两个模型并行分析，再独立复核，最后总结');
        await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
        await page.click('#send-btn');
        await page.waitForFunction(
          () => document.querySelectorAll('#plan-card .plan-node').length >= 5,
          null,
          { timeout: 15_000 },
        );
        await page.waitForFunction(
          () => document.querySelectorAll('svg.graph-edges path.graph-edge').length >= 6,
          null,
          { timeout: 10_000 },
        );
        await page.waitForTimeout(450);
        await shoot(page, `${prefix}-plan-multi-${width}`, {
          requireGraphEdges: true,
          readableGraph: width >= 1280,
        });

        // 运行设置展开
        await page.click('#plan-card .plan-settings summary');
        await page.waitForTimeout(100);
        await shoot(page, `${prefix}-plan-settings-${width}`);

        // 节点就地编辑（行下方展开，不弹层）
        const firstNode = page.locator('#plan-card .plan-node').first();
        const nodeId = await firstNode.getAttribute('data-node-id');
        await firstNode.locator('[data-action="toggle-node-edit"]').click();
        await page.waitForSelector(`#plan-card .plan-node[data-node-id="${nodeId}"] .plan-node-editor`);
        await page.waitForTimeout(150);
        await shoot(page, `${prefix}-node-inline-edit-${width}`, { readableGraph: width >= 1280 });

        // 添加步骤菜单（自动运行不叫触发器）
        await page.click('#plan-card [data-action="toggle-node-edit"]');
        await page.click('#plan-card [data-action="toggle-add"]');
        await page.waitForSelector('#plan-card .plan-add-choices');
        await page.waitForTimeout(120);
        await shoot(page, `${prefix}-add-step-${width}`);
        await page.click('#plan-card [data-action="toggle-add"]');

        // 设为自动化表单
        await page.click('#plan-card [data-action="toggle-more"]');
        await page.click('#plan-card [data-action="open-automation"]');
        await page.waitForSelector('#plan-card .plan-inline-panel [data-auto-field="name"]');
        await page.waitForTimeout(120);
        await shoot(page, `${prefix}-set-automation-${width}`);
        if (width === 1440) {
          await page.fill('#plan-card .plan-inline-panel [data-auto-field="name"]', '每半小时巡检');
          await page.click('#plan-card [data-action="save-automation"]');
          await page.waitForFunction(
            () =>
              (document.querySelector('#plan-card .plan-static-note')?.textContent || '').includes('已保存'),
            null,
            { timeout: 10_000 },
          );
        } else {
          await page.click('#plan-card [data-action="close-panel"]');
        }

        // 自动化总览（仅列表与管理，无技术表单）
        await page.click('#nav-triggers');
        await page.waitForSelector('#automation-drawer:not([hidden])', { timeout: 10_000 });
        await page.waitForSelector('#side-triggers', { timeout: 5_000 });
        await page.waitForTimeout(250);
        const overviewHidden = await page.evaluate(
          () => document.getElementById('trg-form')?.hidden === true,
        );
        if (!overviewHidden) problems.push(`${prefix}-automations-${width}: 总览默认显示了技术表单`);
        await shoot(page, `${prefix}-automations-${width}`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => document.getElementById('automation-drawer')?.hidden === true);

        // 知识库现状（主界面隐藏项）
        await page.click('#knowledge-btn');
        await page.waitForSelector('#knowledge-drawer:not([hidden])', { timeout: 5_000 });
        await page.waitForTimeout(200);
        await shoot(page, `${prefix}-knowledge-${width}`);
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => document.getElementById('knowledge-drawer')?.hidden === true);

        // 需要人工处理（结果卡 + 检查器入口）
        if (width === 1440 || width === 390) {
          await page.reload({ waitUntil: 'domcontentloaded' });
          await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });
          await page.click('#harness-picker-btn');
          await page.waitForSelector('#harness-popover:not([hidden])');
          const boxes3 = page.locator('#harness-list .harness input[type="checkbox"]');
          for (let i = 0; i < (await boxes3.count()); i += 1) {
            if (!(await boxes3.nth(i).isChecked())) await boxes3.nth(i).check();
          }
          await page.keyboard.press('Escape');
          await page.waitForSelector('#harness-popover', { state: 'hidden' });
          await page.fill('#prompt', '复核失败，需要人工处理');
          await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
          await page.click('#send-btn');
          await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 15_000 });
          await page.click('#plan-card [data-action="confirm-run"]');
          await page.waitForFunction(
            () => document.getElementById('graph-pane')?.dataset.mode === 'run',
            null,
            {
              timeout: 10_000,
            },
          );
          await page.waitForSelector('#ro-human .ro-human-btn', { timeout: 10_000 });
          await page.waitForTimeout(250);
          await shoot(page, `${prefix}-needs-human-${width}`);
          await page.click('#ro-human .ro-human-btn');
          if (width <= 399) {
            await page.click('#wb-tab-graph');
            await page.waitForFunction(
              () => document.getElementById('graph-pane')?.offsetParent !== null,
              null,
              {
                timeout: 10_000,
              },
            );
          }
          await page.waitForSelector('#node-inspector .inspector-human', { timeout: 10_000 });
          await page.waitForTimeout(200);
          await shoot(page, `${prefix}-needs-human-inspector-${width}`);
        }
        if (errors.length) problems.push(`${prefix} ${width}: pageerror ${errors[0]}`);
        await page.close();
        await server.close();
      }
    }
  } finally {
    await browser.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
  if (problems.length) {
    console.error('G1 视觉审计问题：');
    for (const item of problems) console.error(' -', item);
    process.exitCode = 1;
  } else {
    console.log('G1 视觉截图完成：light/dark × 1440/1280/960/390，审计无问题。');
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
