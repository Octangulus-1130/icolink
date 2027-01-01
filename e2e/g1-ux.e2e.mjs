/* eslint-disable max-lines-per-function -- G1 端到端旅程按步骤顺序断言完整链路。 */
/**
 * G1 体验重做 E2E：计划卡精简/行内编辑/单一主按钮、右栏有向连线与添加步骤连线、
 * 主题单一入口、话题上下文与对比运行隐藏、自动化总览无创建表单、从草稿设为自动化、
 * 需要人工处理的可操作入口与收件箱同步。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { WorkflowStore } from '../src/workflows/store.js';
import { normalizeTemplate } from '../src/workflows/schema.js';
import { TriggerStore } from '../src/triggers/store.js';
import { TriggerManager } from '../src/triggers/manager.js';

const HARNESSES = ['workbuddy', 'dsh', 'backup'];
const NAME = { workbuddy: 'WorkBuddy', dsh: 'DeepSeek Harness', backup: 'Backup Harness' };

async function launchBrowser() {
  let chromium = null;
  try {
    ({ chromium } = await import('playwright-core'));
  } catch {
    return { browser: null, reason: '没有安装 playwright-core' };
  }
  for (const channel of ['chrome', 'msedge']) {
    try {
      return { browser: await chromium.launch({ channel, headless: true }), reason: '' };
    } catch {
      /* next channel */
    }
  }
  return { browser: null, reason: '本机没有 Chrome / Edge，跳过浏览器冒烟' };
}

function makeCore(dir, started, { needsHuman = false } = {}) {
  const store = new Store(path.join(dir, 'sessions.json'));
  const workflows = new WorkflowStore(path.join(dir, 'workflows.json'));
  const createdWf = workflows.create(
    normalizeTemplate({
      name: 'G1 巡检流',
      description: 'G1 夹具模板',
      defaults: { harnesses: HARNESSES, mode: 'lead', rounds: 1, synthesize: true },
      graph: {
        tasks: [
          {
            id: 't1',
            kind: 'agent',
            title: '执行',
            description: '执行任务',
            assignedHarness: 'workbuddy',
          },
        ],
      },
    }),
    { harnessIds: HARNESSES },
  );
  if (!createdWf.ok) throw new Error(createdWf.error);
  const triggers = new TriggerStore(path.join(dir, 'triggers.json'));
  let rerunCalls = 0;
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
        started.push({ input, options });
        const sourceTasks =
          Array.isArray(input.graph?.tasks) && input.graph.tasks.length
            ? input.graph.tasks
            : [{ id: 't1', title: '任务', assignedHarness: (input.harnessIds || HARNESSES)[0] }];
        const tasks = sourceTasks.map((task, index) => ({
          ...task,
          id: task.id || `t${index + 1}`,
          title: task.title || `节点 ${index + 1}`,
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
            projectId: input.projectId || '',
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
        const first = tasks[0];
        const step = store.addStep(run.id, {
          harnessId: first.assignedHarness || 'workbuddy',
          name: NAME[first.assignedHarness] || 'WorkBuddy',
          label: first.title,
          taskId: first.id,
        });
        store.updateStep(run.id, step.id, {
          state: needsHuman ? 'FAILED' : 'COMPLETED',
          error: needsHuman ? first.error : '',
          durationMs: 120,
        });
        store.appendOutput(run.id, step.id, '## 结果\n\n完成。');
        store.finishRun(
          run.id,
          needsHuman ? 'FAILED' : 'COMPLETED',
          needsHuman ? first.error : '',
          needsHuman ? null : 'ok',
        );
        return store.get(run.id);
      },
      cancel: (id) => {
        const run = store.get(id);
        if (!run) return null;
        store.finishRun(id, 'CANCELLED', '取消', null);
        return store.get(id);
      },
      rerunTask: async (runId, taskId) => {
        rerunCalls += 1;
        const child = store.createRun(
          {
            prompt: `重跑 ${taskId}`,
            mode: 'broadcast',
            harnessIds: ['workbuddy'],
            parentRunId: runId,
            graph: { tasks: [] },
          },
          {},
        );
        store.updateRun(child.id, { state: 'RUNNING' });
        return store.get(child.id);
      },
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
      knowledgeOf: () => null,
    },
    audit: { status: () => ({ writable: true }), append: () => {}, prune: () => null, retentionDays: 30 },
  };
  core.triggerManager = new TriggerManager({ core, store: triggers });
  return { core, getRerunCalls: () => rerunCalls };
}

async function boot(t, options = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-g1-e2e-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const started = [];
  const { core, getRerunCalls } = makeCore(dir, started, options);
  const token = 'e2e-g1-ux-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.port}`, token, dir, core, started, getRerunCalls };
}

async function openPage(t, ready, viewport = { width: 1440, height: 900 }) {
  const { browser, reason } = await launchBrowser();
  if (!browser) {
    if (process.env.ICOLINK_E2E_REQUIRED === '1') assert.fail(reason);
    t.skip(reason);
    return null;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`${ready.base}/#t=${ready.token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });
  return { page, errors };
}

async function pickAllHarnesses(page) {
  await page.click('#harness-picker-btn');
  await page.waitForSelector('#harness-popover:not([hidden])');
  await page.waitForSelector('#harness-list .harness input[type="checkbox"]', { timeout: 10_000 });
  const boxes = page.locator('#harness-list .harness input[type="checkbox"]');
  const count = await boxes.count();
  for (let i = 0; i < count; i += 1) {
    if (!(await boxes.nth(i).isChecked())) await boxes.nth(i).check();
  }
  await page.keyboard.press('Escape');
  await page.waitForSelector('#harness-popover', { state: 'hidden' });
}

async function sendPrompt(page, text) {
  await page.fill('#prompt', text);
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled);
  await page.click('#send-btn');
  await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 15_000 });
}

test('G1 计划卡重做 + 右栏有向流程图：复杂计划 5 节点 6 边、行内编辑、添加步骤连线更新', async (t) => {
  const ready = await boot(t);
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await pickAllHarnesses(page);
  await sendPrompt(page, '先计划，两个模型并行分析，再独立复核，最后总结');

  const card = await page.evaluate(() => {
    const box = document.getElementById('plan-card');
    return {
      text: box?.innerText || '',
      nodeCount: box?.querySelectorAll('.plan-node').length || 0,
      primaryCount: box?.querySelectorAll('.btn-primary').length || 0,
      hasPopover: Boolean(box?.querySelector('.plan-pop')),
      popovers: box?.querySelectorAll('[role="dialog"]').length || 0,
      hasV: /(?:^|\s)v\d+/i.test(box?.innerText || ''),
      hasTriggerWord: (box?.innerText || '').includes('触发器'),
    };
  });
  assert.equal(card.nodeCount, 5, '计划→两模型并行→复核→总结 生成 5 个步骤');
  assert.equal(card.primaryCount, 1, '只有一个视觉主按钮');
  assert.equal(card.hasPopover, false);
  assert.equal(card.popovers, 0, '计划卡不再有独立浮层');
  assert.equal(card.hasV, false, '不显示版本号 vN');
  assert.equal(card.hasTriggerWord, false, '不再出现触发器字样');

  // 右栏流程图：有向边 + 箭头标记，节点不再孤立
  await page.waitForSelector('.graph-node[data-node-id]', { timeout: 10_000 });
  const graph = await page.evaluate(() => {
    const paths = [...document.querySelectorAll('svg.graph-edges path.graph-edge')];
    const nodes = [...document.querySelectorAll('.graph-node[data-node-id]')];
    const endpoints = new Set();
    for (const path of paths) {
      endpoints.add(path.dataset.from);
      endpoints.add(path.dataset.to);
    }
    return {
      nodeCount: nodes.length,
      edgeCount: paths.length,
      withMarkers: paths.filter((p) => (p.getAttribute('marker-end') || '').includes('graph-arrow')).length,
      withPath: paths.filter((p) => (p.getAttribute('d') || '').length > 10).length,
      isolated: nodes.map((n) => n.dataset.nodeId).filter((id) => !endpoints.has(id)),
      draftBadgeHidden: document.getElementById('graph-draft-badge')?.hidden !== false,
    };
  });
  assert.equal(graph.nodeCount, 5);
  assert.ok(graph.edgeCount >= 6, `复杂图应有 6 条依赖边，实际 ${graph.edgeCount}`);
  assert.equal(graph.withMarkers, graph.edgeCount, '每条边都有箭头');
  assert.equal(graph.withPath, graph.edgeCount, '每条边都有可视路径');
  assert.deepEqual(graph.isolated, [], '不允许出现孤立节点');
  assert.equal(graph.draftBadgeHidden, true, '右栏头部不重复草稿 badge');

  // 右栏自上而下垂直流程：源在上 → 并行同层左右并排 → 复核/汇总在下方；默认分栏保持可读缩放
  const layout = await page.evaluate(() => {
    const pane = document.getElementById('graph-pane').getBoundingClientRect();
    const viewportBox = document.getElementById('graph-viewport').getBoundingClientRect();
    const canvas = document.getElementById('graph-canvas');
    const nodes = [...document.querySelectorAll('.graph-node[data-node-id]')].map((node) => {
      const rect = node.getBoundingClientRect();
      return {
        id: node.dataset.nodeId,
        title: node.querySelector('.gn-title')?.textContent || '',
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        height: rect.height,
        width: rect.width,
      };
    });
    const edges = [...document.querySelectorAll('svg.graph-edges path.graph-edge')].map((path) => {
      const d = path.getAttribute('d') || '';
      const nums = d.match(/-?\d+(?:\.\d+)?/g)?.map(Number) || [];
      return { from: path.dataset.from, to: path.dataset.to, d, nums };
    });
    return {
      paneWidth: pane.width,
      viewportLeft: viewportBox.left,
      viewportWidth: viewportBox.width,
      viewportHeight: viewportBox.height,
      zoom: Number(canvas?.dataset.fitZoom || 0),
      nodes,
      edges,
      titleFont: parseFloat(getComputedStyle(document.querySelector('.graph-node .gn-title')).fontSize) || 0,
    };
  });
  const byId = new Map(layout.nodes.map((node) => [node.id, node]));
  const planNode = layout.nodes.find((node) => node.id === 'm1_plan');
  const execNodes = layout.nodes.filter((node) => /^m1_exec/.test(node.id));
  const reviewNode = layout.nodes.find((node) => node.id === 'm1_review');
  const summaryNode = layout.nodes.find((node) => node.id === 'm1_summary' || node.id.startsWith('m1_sum'));
  assert.equal(execNodes.length, 2);
  assert.ok(planNode && reviewNode && summaryNode);
  assert.ok(planNode.bottom <= Math.min(...execNodes.map((node) => node.top)) + 1, '计划在上，执行在下方');
  assert.ok(Math.abs(execNodes[0].top - execNodes[1].top) <= 1, '并行分支同一层');
  const execByX = [...execNodes].sort((a, b) => a.left - b.left);
  assert.ok(
    execByX[0].right <= execByX[1].left,
    `并行分支左右并排不重叠 ${JSON.stringify(execByX.map((n) => ({ id: n.id, left: n.left, right: n.right })))}`,
  );
  assert.ok(Math.max(...execNodes.map((node) => node.bottom)) <= reviewNode.top + 1, '复核在并行执行下方');
  assert.ok(reviewNode.bottom <= summaryNode.top + 1, '总结/汇总在复核下方');
  assert.ok(layout.zoom >= 90, `默认分栏缩放应 ≥90% 保持可读，实际 ${layout.zoom}%`);
  assert.ok(
    layout.viewportWidth >= 360 && layout.viewportWidth <= 500,
    `默认分栏右栏约 400px：${layout.viewportWidth}`,
  );
  assert.ok(layout.titleFont >= 12, '节点标题字号可读');
  for (const node of layout.nodes) {
    assert.ok(
      node.left >= layout.viewportLeft - 1 && node.right <= layout.viewportLeft + layout.viewportWidth + 1,
      `节点水平不出右栏：${node.title} ${node.left}-${node.right}`,
    );
  }
  const verticalEdges = layout.edges.filter((edge) => byId.has(edge.from) && byId.has(edge.to));
  assert.ok(verticalEdges.length >= 6);
  for (const edge of verticalEdges) {
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    assert.ok(to.top > from.top, '依赖边从上游指向下游');
    assert.match(edge.d, / C /, '有向边为可见贝塞尔路径');
  }

  // 行内编辑：点「编辑」在行下方展开，不弹层；改执行者与名称
  const firstNode = page.locator('#plan-card .plan-node').first();
  const nodeId = await firstNode.getAttribute('data-node-id');
  await firstNode.locator('[data-action="toggle-node-edit"]').click();
  await page.waitForSelector(`#plan-card .plan-node[data-node-id="${nodeId}"] .plan-node-editor`);
  const editorInfo = await page.evaluate((id) => {
    const row = document.querySelector(`#plan-card .plan-node[data-node-id="${id}"]`);
    return {
      hasEditorBelow: Boolean(row?.querySelector('.plan-node-editor')),
      hasDialog: Boolean(document.querySelector('#plan-card [role="dialog"]')),
      overlayCount: document.querySelectorAll('.plan-pop').length,
    };
  }, nodeId);
  assert.equal(editorInfo.hasEditorBelow, true);
  assert.equal(editorInfo.hasDialog, false);
  assert.equal(editorInfo.overlayCount, 0);

  // 同一节点只能有一个编辑面：计划卡行内编辑期间，右栏同节点只读并给「在右栏编辑」入口
  const editConflict = await page.evaluate((id) => {
    const row = document.querySelector(`#plan-card .plan-node[data-node-id="${id}"]`);
    const insp = document.getElementById('draft-inspector');
    return {
      inlineEditor: Boolean(row?.querySelector('.plan-node-editor')),
      rightConflict: insp?.dataset.inlineConflict || '',
      rightNodeId: insp?.dataset.nodeId || '',
      rightTitleInputs: insp?.querySelectorAll('[data-field="title"]').length || 0,
      rightFields: insp?.querySelectorAll('input, textarea, select').length || 0,
      rightText: insp?.innerText || '',
      takeover: Boolean(insp?.querySelector('[data-action="de-takeover"]')),
    };
  }, nodeId);
  assert.equal(editConflict.inlineEditor, true);
  assert.equal(editConflict.rightConflict, 'true', '右栏标记为同节点只读冲突态');
  assert.equal(editConflict.rightNodeId, nodeId);
  assert.equal(editConflict.rightTitleInputs, 0, '右栏不再同时出现标题输入框');
  assert.equal(editConflict.rightFields, 0, '右栏不出现任何重复表单控件');
  assert.match(editConflict.rightText, /计划卡正在编辑这个节点/);
  assert.equal(editConflict.takeover, true, '右栏保留用户主动点开的详情/编辑按钮');

  // 计划卡里有未应用修改时点「在右栏编辑」：草稿转移到右栏为未保存修改，不静默丢失
  await page.fill(
    `#plan-card .plan-node[data-node-id="${nodeId}"] .plan-node-editor [data-field="nodeTitle"]`,
    '计划卡草稿标题',
  );
  await page.click('#draft-inspector [data-action="de-takeover"]');
  await page.waitForFunction(
    (id) => !document.querySelector(`#plan-card .plan-node[data-node-id="${id}"] .plan-node-editor`),
    nodeId,
  );
  await page.waitForSelector('#draft-inspector [data-field="title"]');
  assert.equal(
    await page.locator(`#plan-card .plan-node[data-node-id="${nodeId}"] .plan-node-editor`).count(),
    0,
    '切到右栏编辑时计划卡行内表单收起',
  );
  assert.equal(
    await page.inputValue('#draft-inspector [data-field="title"]'),
    '计划卡草稿标题',
    '计划卡未应用修改转移到右栏编辑草稿，不丢失',
  );
  assert.equal(
    await page.locator('#draft-inspector').getAttribute('data-dirty'),
    'true',
    '转移后的右栏修改标记为未保存',
  );

  // 反过来：右栏有未保存编辑时，计划卡行内不再开第二套表单，也不丢右栏草稿
  await page.fill('#draft-inspector [data-field="title"]', '右栏草稿标题');
  await page.click(`#plan-card .plan-node[data-node-id="${nodeId}"] [data-action="toggle-node-edit"]`);
  await page.waitForTimeout(120);
  assert.equal(
    await page.locator(`#plan-card .plan-node[data-node-id="${nodeId}"] .plan-node-editor`).count(),
    0,
    '右栏编辑期间计划卡行内不重复开表单',
  );
  assert.equal(await page.inputValue('#draft-inspector [data-field="title"]'), '右栏草稿标题');

  // 右栏有未保存修改时，切到另一个节点也不静默丢草稿（行内/右栏都不换目标）
  const otherGuardId = await page
    .locator(`#plan-card .plan-node:not([data-node-id="${nodeId}"])`)
    .first()
    .getAttribute('data-node-id');
  await page.click(`#plan-card .plan-node[data-node-id="${otherGuardId}"] [data-action="toggle-node-edit"]`);
  await page.waitForTimeout(120);
  const rightGuard = await page.evaluate(() => ({
    editors: [...document.querySelectorAll('#plan-card .plan-node-editor')].map(
      (el) => el.closest('.plan-node')?.dataset.nodeId || '',
    ),
    rightNodeId: document.getElementById('draft-inspector')?.dataset.nodeId || '',
    rightTitle: document.querySelector('#draft-inspector [data-field="title"]')?.value || '',
    notice: document.getElementById('draft-inspector')?.innerText || '',
  }));
  assert.deepEqual(rightGuard.editors, [], '右栏未保存时不会开计划卡行内表单');
  assert.equal(rightGuard.rightNodeId, nodeId, '右栏仍停在有未保存修改的节点');
  assert.equal(rightGuard.rightTitle, '右栏草稿标题');
  assert.match(rightGuard.notice, /右栏有未保存的修改/);
  await page.click('#draft-inspector [data-action="de-close"]');
  assert.equal(await page.locator('#draft-inspector').isVisible(), true, '脏草稿时关闭按钮不静默丢弃');
  await page.click('#draft-inspector [data-action="de-cancel"]');
  await page.waitForFunction(
    () => document.querySelector('#draft-inspector [data-field="title"]')?.value !== '右栏草稿标题',
  );

  // 再回到计划卡行内编辑：仍只有左边可编辑，右栏同节点保持只读
  await page.click(`#plan-card .plan-node[data-node-id="${nodeId}"] [data-action="toggle-node-edit"]`);
  await page.waitForSelector(`#plan-card .plan-node[data-node-id="${nodeId}"] .plan-node-editor`);
  const conflictAgain = await page.evaluate(() => {
    const insp = document.getElementById('draft-inspector');
    return {
      rightConflict: insp?.dataset.inlineConflict || '',
      fields: insp?.querySelectorAll('input, textarea, select').length || 0,
    };
  });
  assert.equal(conflictAgain.rightConflict, 'true');
  assert.equal(conflictAgain.fields, 0);

  // 计划卡行内有未应用修改时点另一个节点的「编辑」：不静默丢弃，先内联确认
  await page.fill(
    `#plan-card .plan-node[data-node-id="${nodeId}"] .plan-node-editor [data-field="nodeTitle"]`,
    '未应用标题',
  );
  const otherNodeId = await page
    .locator(`#plan-card .plan-node:not([data-node-id="${nodeId}"])`)
    .first()
    .getAttribute('data-node-id');
  await page.click(`#plan-card .plan-node[data-node-id="${otherNodeId}"] [data-action="toggle-node-edit"]`);
  await page.waitForSelector('#plan-card .plan-node-editor .plan-inline-warn');
  const guardInfo = await page.evaluate(
    (id) => ({
      editors: document.querySelectorAll('#plan-card .plan-node-editor').length,
      editingId:
        document.querySelector('#plan-card .plan-node-editor')?.closest('.plan-node')?.dataset.nodeId || '',
      titleValue: document.querySelector(
        `#plan-card .plan-node[data-node-id="${id}"] .plan-node-editor [data-field="nodeTitle"]`,
      )?.value,
      warn: document.querySelector('#plan-card .plan-inline-warn')?.textContent || '',
    }),
    nodeId,
  );
  assert.equal(guardInfo.editors, 1, '同一时间仍只有一个计划卡行内编辑区');
  assert.equal(guardInfo.editingId, nodeId);
  assert.equal(guardInfo.titleValue, '未应用标题', '未应用修改不被静默清空');
  assert.match(guardInfo.warn, /未应用的修改/);
  await page.click('#plan-card .plan-node-editor [data-action="cancel-close-node-edit"]');
  await page.waitForFunction(() => !document.querySelector('#plan-card .plan-inline-warn'));
  assert.equal(
    await page.inputValue(
      `#plan-card .plan-node[data-node-id="${nodeId}"] .plan-node-editor [data-field="nodeTitle"]`,
    ),
    '未应用标题',
  );
  await page.click(`#plan-card .plan-node[data-node-id="${otherNodeId}"] [data-action="toggle-node-edit"]`);
  await page.waitForSelector('#plan-card .plan-node-editor .plan-inline-warn');
  await page.click('#plan-card .plan-node-editor [data-action="confirm-close-node-edit"]');
  await page.waitForFunction(() => !document.querySelector(`#plan-card .plan-node-editor`));
  await page.click(`#plan-card .plan-node[data-node-id="${nodeId}"] [data-action="toggle-node-edit"]`);
  await page.waitForSelector(`#plan-card .plan-node[data-node-id="${nodeId}"] .plan-node-editor`);

  const titleInput = page.locator(
    `#plan-card .plan-node[data-node-id="${nodeId}"] .plan-node-editor [data-field="nodeTitle"]`,
  );
  await titleInput.fill('我的计划名称');
  await page.click(
    `#plan-card .plan-node[data-node-id="${nodeId}"] .plan-node-editor [data-action="apply-node-edit"]`,
  );
  await page.waitForFunction(
    (id) =>
      document.querySelector(`#plan-card .plan-node[data-node-id="${id}"] .plan-node-title`)?.textContent ===
      '我的计划名称',
    nodeId,
    { timeout: 10_000 },
  );
  const afterApply = await page.evaluate(() => ({
    planEditor: Boolean(document.querySelector('#plan-card .plan-node-editor')),
    rightConflict: document.getElementById('draft-inspector')?.dataset.inlineConflict || '',
  }));
  assert.equal(afterApply.planEditor, false, '应用后计划卡行内表单收起');
  assert.equal(afterApply.rightConflict, 'false');
  // 执行者改用下拉直接选择（人话模型名）
  const execSelect = page
    .locator(`#plan-card .plan-node[data-node-id="${nodeId}"] .plan-exec-select`)
    .first();
  const options = await execSelect.locator('option').allTextContents();
  assert.ok(
    options.some((text) => /WorkBuddy|DeepSeek|Backup/.test(text)),
    '执行者显示模型名',
  );
  const nodeCountBefore = await page.locator('#plan-card .plan-node').count();
  const edgesBefore = await page.locator('svg.graph-edges path.graph-edge').count();

  // 添加步骤：只有一个入口，选项里叫「自动运行」不叫触发器
  await page.click('#plan-card [data-action="toggle-add"]');
  await page.waitForSelector('#plan-card .plan-add-choices');
  const addText = await page.locator('#plan-card .plan-add-choices').innerText();
  assert.ok(addText.includes('自动运行'));
  assert.equal(addText.includes('触发器'), false);
  assert.ok(addText.includes('满足条件时自动运行'));
  await page.click('#plan-card .plan-add-choices [data-action="add-task"]');
  await page.waitForFunction(
    (n) => document.querySelectorAll('#plan-card .plan-node').length === n + 1,
    nodeCountBefore,
    { timeout: 10_000 },
  );
  await page.waitForFunction(
    (n) => document.querySelectorAll('svg.graph-edges path.graph-edge').length > n,
    edgesBefore,
    { timeout: 10_000 },
  );
  const afterGraph = await page.evaluate(() => {
    const paths = [...document.querySelectorAll('svg.graph-edges path.graph-edge')];
    const nodes = [...document.querySelectorAll('.graph-node[data-node-id]')];
    const endpoints = new Set();
    for (const p of paths) {
      endpoints.add(p.dataset.from);
      endpoints.add(p.dataset.to);
    }
    return {
      edges: paths.length,
      isolated: nodes.map((n) => n.dataset.nodeId).filter((id) => !endpoints.has(id)),
    };
  });
  assert.equal(afterGraph.isolated.length, 0, '新增步骤后仍无孤立节点，有依赖连线');
  assert.ok(afterGraph.edges > edgesBefore, '添加步骤后图连线增加');

  // 新增无连线的自动运行节点：层布局/节点位置变化后，既有依赖边必须同步重画不脱节
  await page.click('#plan-card [data-action="toggle-add"]');
  await page.waitForSelector('#plan-card .plan-add-choices [data-action="add-trigger"]');
  await page.click('#plan-card .plan-add-choices [data-action="add-trigger"]');
  await page.waitForSelector('#plan-card [data-action="risk-ack"]', { timeout: 10_000 });
  await page.click('#plan-card [data-action="risk-ack"]');
  await page.waitForSelector('#plan-card .plan-node[data-kind="trigger"]', { timeout: 10_000 });
  await page.waitForSelector('#graph-canvas .graph-node.is-trigger', { timeout: 10_000 });
  await page.waitForFunction(
    () => {
      const paths = [...document.querySelectorAll('svg.graph-edges path.graph-edge')];
      if (!paths.length) return false;
      return paths.every((path) => {
        const from = document.querySelector(`.graph-node[data-node-id="${path.dataset.from}"]`);
        const to = document.querySelector(`.graph-node[data-node-id="${path.dataset.to}"]`);
        if (!from || !to) return false;
        const fx = parseFloat(from.style.left);
        const fy = parseFloat(from.style.top);
        const tx = parseFloat(to.style.left);
        const ty = parseFloat(to.style.top);
        if (!(ty > fy + 10)) return true;
        const nums = (path.getAttribute('d') || '').match(/-?\d+(?:\.\d+)?/g)?.map(Number) || [];
        if (nums.length < 8) return false;
        const startX = nums[0];
        const startY = nums[1];
        const endX = nums[nums.length - 2];
        const endY = nums[nums.length - 1];
        return (
          Math.abs(startX - (fx + 92)) <= 1.5 &&
          Math.abs(startY - (fy + 88)) <= 1.5 &&
          Math.abs(endX - (tx + 92)) <= 1.5 &&
          Math.abs(endY - ty) <= 1.5
        );
      });
    },
    null,
    { timeout: 10_000 },
  );
  const alignedEdges = await page.locator('svg.graph-edges path.graph-edge').count();
  assert.ok(alignedEdges >= 7, '新增自动运行节点后依赖边仍与移动后的节点坐标对齐');

  // 删除节点内联二次确认
  await page.click(`#plan-card .plan-node[data-node-id="${nodeId}"] [data-action="toggle-node-edit"]`);
  await page.waitForSelector(`#plan-card .plan-node[data-node-id="${nodeId}"] .plan-node-editor`);
  await page.click(`#plan-card .plan-node[data-node-id="${nodeId}"] [data-action="ask-delete-node"]`);
  await page.waitForSelector(`#plan-card .plan-node[data-node-id="${nodeId}"] .plan-delete-confirm`);
  const confirmText = await page
    .locator(`#plan-card .plan-node[data-node-id="${nodeId}"] .plan-delete-confirm`)
    .innerText();
  assert.ok(confirmText.includes('删除这一步'));
  await page.click(`#plan-card .plan-node[data-node-id="${nodeId}"] [data-action="cancel-delete-node"]`);

  // 更多菜单：重新规划 / 放弃 / 设为自动化 / 撤销；无平铺预算按钮
  await page.click('#plan-card [data-action="toggle-more"]');
  await page.waitForSelector('#plan-card .plan-more-menu');
  const moreText = await page.locator('#plan-card .plan-more-menu').innerText();
  assert.ok(moreText.includes('设为自动化'));
  assert.ok(moreText.includes('重新规划'));
  assert.ok(moreText.includes('放弃'));
  assert.equal(await page.locator('#plan-card [data-action="edit-budget"]').count(), 0, '预算不再占底部按钮');
  assert.equal(await page.locator('#plan-card .plan-settings').count(), 1, '预算收进默认折叠的运行设置');
  assert.equal(
    await page.locator('#plan-card .plan-settings').getAttribute('open'),
    null,
    '运行设置默认折叠',
  );

  // 高度超出右栏时保持可读缩放并支持纵向滚动（不把整图缩到看不清）
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1440, height: 460 });
  await page.waitForFunction(
    () => document.getElementById('graph-canvas')?.dataset.overflowY === 'true',
    null,
    { timeout: 10_000 },
  );
  const scrollBefore = await page.evaluate(() => {
    const canvas = document.getElementById('graph-canvas');
    const node = document.querySelector('.graph-node[data-node-id]');
    return {
      zoom: Number(canvas?.dataset.fitZoom || 0),
      top: node?.getBoundingClientRect().top || 0,
    };
  });
  assert.ok(scrollBefore.zoom >= 90, `纵向滚动场景仍保持 ≥90% 可读缩放：${scrollBefore.zoom}`);
  const viewportRect = await page.locator('#graph-viewport').boundingBox();
  await page.mouse.move(viewportRect.x + 32, viewportRect.y + 32);
  await page.mouse.wheel(0, 180);
  await page.waitForFunction(
    (prior) => {
      const top = document.querySelector('.graph-node[data-node-id]')?.getBoundingClientRect().top || 0;
      return top < prior - 5;
    },
    scrollBefore.top,
    { timeout: 5_000 },
  );
  const scrollAfter = await page.evaluate(() => {
    const canvas = document.getElementById('graph-canvas');
    return Number(canvas?.dataset.fitZoom || 0);
  });
  assert.ok(scrollAfter >= 90, '纵向滚动后缩放不被改小');

  // PageDown 向下滚（节点上移）、PageUp 向上滚（节点下移）
  await page.locator('#graph-viewport').focus();
  const topBeforePage = await page.evaluate(
    () => document.querySelector('.graph-node[data-node-id]')?.getBoundingClientRect().top || 0,
  );
  await page.keyboard.press('PageDown');
  await page.waitForFunction(
    (prior) => {
      const top = document.querySelector('.graph-node[data-node-id]')?.getBoundingClientRect().top || 0;
      return top < prior - 5;
    },
    topBeforePage,
    { timeout: 5_000 },
  );
  const topAfterPageDown = await page.evaluate(
    () => document.querySelector('.graph-node[data-node-id]')?.getBoundingClientRect().top || 0,
  );
  await page.keyboard.press('PageUp');
  await page.waitForFunction(
    (prior) => {
      const top = document.querySelector('.graph-node[data-node-id]')?.getBoundingClientRect().top || 0;
      return top > prior + 5;
    },
    topAfterPageDown,
    { timeout: 5_000 },
  );
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('G1 主题单一入口 + 隐藏技术面板 + 自动化总览无创建表单，从草稿设为自动化', async (t) => {
  const ready = await boot(t);
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;

  // 主题只有一个入口：左侧栏按钮；设置里没有主题下拉
  assert.equal(await page.locator('#rail-theme').count(), 1);
  assert.equal(await page.locator('#set-theme').count(), 0, '设置不再重复主题控件');
  const before = await page.evaluate(() => document.documentElement.dataset.theme || '');
  await page.click('#rail-theme');
  await page.waitForFunction((prior) => (document.documentElement.dataset.theme || '') !== prior, before, {
    timeout: 5000,
  });
  const afterClick = await page.evaluate(() => document.documentElement.dataset.theme || '');
  assert.ok(['light', 'dark'].includes(afterClick));
  const stored = await page.evaluate(() => window.localStorage.getItem('icolink.theme'));
  assert.equal(stored, afterClick, '主题持久化到 localStorage');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#harness-picker-btn', { timeout: 10_000 });
  const afterReload = await page.evaluate(() => document.documentElement.dataset.theme || '');
  assert.equal(afterReload, afterClick, '刷新后主题保持');

  // 隐藏技术面板：话题上下文与对比运行不再出现在主界面
  const hidden = await page.evaluate(() => ({
    threadContextHidden: document.getElementById('thread-context')?.hidden === true,
    threadContextEmpty: (document.getElementById('thread-context')?.childElementCount || 0) === 0,
    compareBtn: document.getElementById('compare-btn'),
    compareDialog: document.getElementById('compare-dialog'),
  }));
  assert.equal(hidden.threadContextHidden, true);
  assert.equal(hidden.threadContextEmpty, true);
  assert.equal(hidden.compareBtn, null, '对比运行入口已移除');
  assert.equal(hidden.compareDialog, null, '对比运行技术对话框已移除');

  // 自动化总览：没有新建大表单、没有触发器字样、空态引导从计划更多创建
  await page.click('#nav-triggers');
  await page.waitForSelector('#automation-drawer:not([hidden])', { timeout: 10_000 });
  const overview = await page.evaluate(() => ({
    newBtn: document.getElementById('trg-new'),
    editorHidden: document.getElementById('trg-form')?.hidden === true,
    text: document.getElementById('automation-drawer')?.innerText || '',
    listText: document.getElementById('trg-note')?.textContent || '',
  }));
  assert.equal(overview.newBtn, null, '总览不再有大表单新建入口');
  assert.equal(overview.editorHidden, true, '自动化编辑器在总览隐藏');
  assert.equal(overview.listText.includes('设为自动化'), true, '空态引导从计划更多设为自动化');
  await page.click('#automation-close');

  // 从草稿更多 → 设为自动化（人话 2-3 项）→ 保存后出现在总览
  await pickAllHarnesses(page);
  await sendPrompt(page, '写一份简短说明');
  await page.click('#plan-card [data-action="toggle-more"]');
  await page.click('#plan-card [data-action="open-automation"]');
  await page.waitForSelector('#plan-card .plan-inline-panel [data-auto-field="name"]');
  const autoPanel = await page.locator('#plan-card .plan-inline-panel').innerText();
  assert.ok(autoPanel.includes('名称'));
  assert.ok(autoPanel.includes('何时自动运行'));
  assert.equal(autoPanel.includes('触发器'), false);
  await page.fill('#plan-card .plan-inline-panel [data-auto-field="name"]', '每半小时巡检');
  await page.selectOption('#plan-card .plan-inline-panel [data-auto-field="type"]', 'schedule');
  await page.fill('#plan-card .plan-inline-panel [data-auto-field="everyMin"]', '30');
  await page.click('#plan-card [data-action="save-automation"]');
  await page.waitForFunction(
    () =>
      (document.querySelector('#plan-card .plan-static-note')?.textContent || '').includes(
        '已保存到自动化总览',
      ),
    null,
    { timeout: 10_000 },
  );
  const noteColorClass = await page.locator('#plan-card .plan-static-note').getAttribute('class');
  assert.ok(noteColorClass.includes('plan-static-note'));
  await page.click('#nav-triggers');
  await page.waitForSelector('#automation-drawer:not([hidden])');
  await page.waitForFunction(
    () => (document.getElementById('trg-list')?.innerText || '').includes('每半小时巡检'),
    null,
    { timeout: 10_000 },
  );
  const listText = await page.locator('#trg-list').innerText();
  assert.ok(listText.includes('每 30 分钟'), '何时运行用人话展示');
  assert.equal(listText.includes('触发器'), false);
  assert.equal(await page.evaluate(() => document.getElementById('trg-new') === null), true);
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('G1 需要人工处理：结果卡与检查器给出可操作入口，处理后在收件箱同步', async (t) => {
  const ready = await boot(t, { needsHuman: true });
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await pickAllHarnesses(page);
  await sendPrompt(page, '帮我写一份简短说明');
  await page.click('#plan-card [data-action="confirm-run"]');
  await page.waitForFunction(() => document.getElementById('graph-pane')?.dataset.mode === 'run', null, {
    timeout: 10_000,
  });
  // 收件箱先有 review_human 待处理
  const inboxBefore = await fetch(`${ready.base}/api/inbox/count`, {
    headers: { Authorization: `Bearer ${ready.token}` },
  }).then((r) => r.json());
  assert.ok(inboxBefore.pending >= 1, 'needsHuman 产生收件箱待处理项');

  // 结果卡：运行概况里直接出现明确提示 + 去处理主操作
  await page.waitForSelector('#ro-human .ro-human-btn', { timeout: 10_000 });
  const overviewText = await page.locator('#ro-human').innerText();
  assert.ok(overviewText.includes('需要你决定怎么继续'));
  assert.ok(overviewText.includes('去处理'));
  await page.click('#ro-human .ro-human-btn');
  // 展开任务明细也能看到逐行提示与入口
  await page.click('#ro-details summary');
  await page.waitForSelector('.run-task.is-needs-human .rt-human-btn', { timeout: 10_000 });
  const rowText = await page.locator('.run-task.is-needs-human').innerText();
  assert.ok(rowText.includes('需要你决定'));
  assert.ok(rowText.includes('去处理'));
  await page.waitForSelector('#node-inspector .inspector-human', { timeout: 10_000 });
  const panel = await page.evaluate(() => ({
    text: document.querySelector('#node-inspector .inspector-human')?.innerText || '',
    rerun: Boolean(document.querySelector('#inspector-human-rerun')),
    resolve: Boolean(document.querySelector('#inspector-human-resolve')),
    ignore: Boolean(document.querySelector('#inspector-human-ignore')),
  }));
  assert.ok(panel.text.includes('需要你决定怎么继续'));
  assert.equal(panel.rerun, true);
  assert.equal(panel.resolve, true);
  assert.equal(panel.ignore, true);

  // 标记已处理：内联状态更新 + 收件箱待处理减少
  await page.click('#inspector-human-resolve');
  await page.waitForFunction(
    () =>
      (document.querySelector('#node-inspector .inspector-human-note')?.textContent || '').includes(
        '已标记为已处理',
      ),
    null,
    { timeout: 10_000 },
  );
  const inboxAfter = await fetch(`${ready.base}/api/inbox/count`, {
    headers: { Authorization: `Bearer ${ready.token}` },
  }).then((r) => r.json());
  assert.ok(inboxAfter.pending < inboxBefore.pending, '处理后在收件箱待处理数减少');

  // 重跑入口：调用现有节点重跑接口（不需要真实 Harness）
  await page.click('#inspector-human-rerun');
  for (let i = 0; i < 60 && ready.getRerunCalls() < 1; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(ready.getRerunCalls(), 1, '重跑走现有 rerun 接口只调用一次');
  assert.equal(
    await page.locator('#inspector-human-rerun').isDisabled(),
    true,
    '重跑后状态已切换/关闭检查器',
  );
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});
