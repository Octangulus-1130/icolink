/* icolink · 可视化工作流编辑器（A-404）
   零依赖、零构建。节点位置用绝对坐标，连线用一层 SVG；所有动态文本走
   textContent，不拼 HTML 字符串。 */

import { getLocale, t } from './i18n.js';
import { WORKFLOW_EXAMPLES, exampleText, prepareExampleGraph } from './examples.js';
import { explainNode } from './node-explain.js';
import { beginPointerGesture, cancelPointerGestures } from './pointer-gesture.js';
import { askUnsaved } from './unsaved.js';
import { askConfirm } from './confirm.js';
import {
  JOIN_MODES, KINDS, KIND_ORDER, autoLayout, connect, createNode, disconnect, ensurePositions,
  nextNodeId, nodesFromTemplate, nodesToTasks, removeNodes, validateDraft,
} from './workflow-model.js';
import { joinView, planView } from './workflow-preview.js';

const TERMINAL = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);
const NODE_W = 190;
// 网格吸附（U04）：与画布背景点阵同一步长。步长可按项目习惯切换（10/20/40），
// 存在 localStorage 里，下次打开还是同一档——但它只影响「拖动贴哪一格」，
// 不会把已经摆好的节点重排。
const GRID_STEPS = [10, 20, 40];
const GRID_DEFAULT = 20;
const GRID_KEY = 'icolink.wf.grid';
const MIN_ZOOM = 0.45;
const MAX_ZOOM = 1.6;
const WORKFLOW_KEY = 'icolink.workflow';

const STATUS_TEXT = {
  idle: '未运行',
  pending: '等待',
  running: '执行中',
  ok: '完成',
  failed: '失败',
  blocked: '未执行',
  skipped: '已跳过',
  human: '待人工',
};

const RUN_STATE_TEXT = {
  PENDING: '准备中',
  QUEUED: '已排队',
  RUNNING: '进行中',
  RETRYING: '正在重试',
  COMPLETED: '已完成',
  FAILED: '失败',
  TIMED_OUT: '超时',
  CANCELLED: '已停止',
};

const OP_TEXT = {
  contains: '包含',
  notContains: '不包含',
  equals: '等于',
  matches: '匹配',
};

function h(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}

/** 一行「标签 + 控件 + 说明」。控件是表单元素时用 label，否则用 div：
 *  把一组复选框包进 label 会形成嵌套标签，点空白处会误触第一个选项。 */
function field(label, control, note) {
  const tag = /^(INPUT|TEXTAREA|SELECT)$/.test(control.tagName) ? 'label' : 'div';
  const wrap = h(tag, 'field');
  wrap.append(h('span', '', label));
  wrap.append(control);
  if (note) wrap.append(h('span', 'field-note', note));
  return wrap;
}

function textInput(value, onInput, attrs = {}) {
  const input = h('input');
  input.type = 'text';
  input.value = value == null ? '' : String(value);
  input.spellcheck = false;
  if (attrs.placeholder) input.placeholder = attrs.placeholder;
  if (attrs.maxLength) input.maxLength = attrs.maxLength;
  input.addEventListener('input', () => onInput(input.value));
  return input;
}

function numberInput(value, onInput, { min = 0, max = 9999, step = 1 } = {}) {
  const input = h('input');
  input.type = 'number';
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = value == null ? '' : String(value);
  input.inputMode = 'numeric';
  input.addEventListener('input', () => {
    const n = Number(input.value);
    onInput(Number.isFinite(n) ? n : null);
  });
  return input;
}

function textArea(value, onInput, rows = 4) {
  const area = h('textarea');
  area.rows = rows;
  area.spellcheck = false;
  area.value = value == null ? '' : String(value);
  area.addEventListener('input', () => onInput(area.value));
  return area;
}

function selectOf(options, value, onChange) {
  const select = h('select');
  for (const item of options) select.append(new Option(item.label, item.value));
  select.value = value == null ? '' : String(value);
  select.addEventListener('change', () => onChange(select.value));
  return select;
}

function linesOf(value) {
  return String(value || '')
    .split('\n')
    .map((item) => item.trim())
    .filter(Boolean);
}

function listToText(list) {
  return Array.isArray(list) ? list.join('\n') : '';
}

function harnessLabel(item) {
  return item.detected ? item.id : `${item.id}${t('（未检测到）')}`;
}

/** 网格步长只接受 10/20/40：别的值会让吸附与背景点阵对不上。 */
function normalizeGrid(value) {
  const step = Number(value);
  return GRID_STEPS.includes(step) ? step : GRID_DEFAULT;
}

/** 读上次选的步长。localStorage 在隐私模式下会抛，回落默认值即可。 */
function readStoredGrid() {
  try {
    return normalizeGrid(window.localStorage.getItem(GRID_KEY));
  } catch {
    return GRID_DEFAULT;
  }
}

export function createWorkflowEditor({ request, notify = () => {}, onClose = null } = {}) {
  const dom = {
    // 工作流现在是主区里的视图，不再是 <dialog>。
    view: document.getElementById('view-workflows'),
    sub: document.getElementById('wf-sub'),
    templates: document.getElementById('wf-templates'),
    sideEmpty: document.getElementById('wf-side-empty'),
    count: document.getElementById('wf-count'),
    add: document.getElementById('wf-add'),
    canvas: document.getElementById('wf-canvas'),
    canvasEmpty: document.getElementById('wf-canvas-empty'),
    world: document.getElementById('wf-world'),
    edges: document.getElementById('wf-edges'),
    nodes: document.getElementById('wf-nodes'),
    minimap: document.getElementById('wf-minimap'),
    minimapSvg: document.getElementById('wf-minimap-svg'),
    search: document.getElementById('wf-search'),
    searchCount: document.getElementById('wf-search-count'),
    grid: document.getElementById('wf-grid'),
    problems: document.getElementById('wf-problems'),
    inspector: document.getElementById('wf-inspector'),
    zoom: document.getElementById('wf-zoom'),
    runState: document.getElementById('wf-run-state'),
    locate: document.getElementById('wf-locate'),
    rerun: document.getElementById('wf-rerun'),
    save: document.getElementById('wf-save'),
    del: document.getElementById('wf-delete'),
    preview: document.getElementById('wf-preview'),
    previewDialog: document.getElementById('wf-preview-dialog'),
    previewSub: document.getElementById('wf-preview-sub'),
    previewBody: document.getElementById('wf-preview-body'),
    previewNote: document.getElementById('wf-preview-note'),
    previewRun: document.getElementById('wf-preview-run'),
    previewCancel: document.getElementById('wf-preview-cancel'),
    closePreview: document.getElementById('close-wf-preview'),
    run: document.getElementById('wf-run'),
    newBtn: document.getElementById('wf-new'),
    // 示例模板（UI-06）
    examplesBtn: document.getElementById('wf-examples'),
    exampleDialog: document.getElementById('wf-example-dialog'),
    exampleList: document.getElementById('wf-example-list'),
    exampleNote: document.getElementById('wf-example-note'),
    exampleClose: document.getElementById('wf-example-close'),
    close: document.getElementById('wf-close'),
    layout: document.getElementById('wf-layout'),
    zoomIn: document.getElementById('wf-zoom-in'),
    zoomOut: document.getElementById('wf-zoom-out'),
    fit: document.getElementById('wf-fit'),
  };

  const state = {
    ready: false,
    harnesses: [],
    templates: [],
    current: null,
    nodes: [],
    selectedId: '',
    selectedEdge: null,
    dirty: false,
    problems: [],
    status: {},
    run: null,
    runId: '',
    runTimer: 0,
    rerunning: false,
    zoom: 1,
    pan: { x: 24, y: 24 },
    connecting: null,
    // 键盘连线（C04-1）：在端口上按 Enter 进入，选目标节点再按 Enter。
    keyboardConnect: null,
    // 撤销/重做（C04-2）：只存节点与选择，不存运行状态。
    history: [],
    future: [],
    dragging: false,
    // 拖动时的对齐辅助线（U04）：{ x, y } 是世界坐标里的线位置。
    guides: null,
    // 小地图的当前映射：点击时把屏幕坐标换回世界坐标。
    minimap: null,
    // 多选（U04）：Shift 点选；selectedId 仍是主选，属性面板只显示它。
    multi: new Set(),
    // 网格步长（U04 尾项）：吸附与背景点阵共用；只影响拖动落点。
    grid: readStoredGrid(),
  };

  const nodeById = (id) => state.nodes.find((node) => node.id === id) || null;

  function snapshot() {
    return JSON.stringify({ nodes: state.nodes, selectedId: state.selectedId });
  }

  /** 在**改变之前**调用：撤销回到的是这一步操作之前的样子。 */
  function pushHistory() {
    const snap = snapshot();
    // 点来点去、聚焦字段不该算一步：状态没变就不入栈，也别把 redo 清掉
    // （属性面板每次 focusin 都会调到这里，不去重就会攒出一串空历史）。
    if (state.history[state.history.length - 1] === snap) return;
    state.history.push(snap);
    if (state.history.length > 50) state.history.shift();
    state.future.length = 0;
  }

  function restoreSnapshot(raw) {
    if (!raw) return;
    const data = JSON.parse(raw);
    state.nodes = Array.isArray(data.nodes) ? data.nodes : [];
    state.selectedId = typeof data.selectedId === 'string' ? data.selectedId : '';
    state.multi = new Set(state.selectedId ? [state.selectedId] : []);
    state.selectedEdge = null;
    state.connecting = null;
    state.keyboardConnect = null;
    state.dirty = true;
    render();
  }

  function undo() {
    if (!state.history.length) return;
    state.future.push(snapshot());
    restoreSnapshot(state.history.pop());
    notify(t('已撤销'));
  }

  function redo() {
    if (!state.future.length) return;
    state.history.push(snapshot());
    restoreSnapshot(state.future.pop());
    notify(t('已重做'));
  }

  function markDirty() {
    state.dirty = true;
    if (dom.sub && !dom.sub.textContent.includes(t('未保存'))) {
      dom.sub.textContent = `${dom.sub.textContent} · ${t('未保存')}`;
    }
  }

  /* ── 开关 ────────────────────────────────────────────── */

  async function open() {
    if (!dom.view) return;
    // 已经加载过就别重来：再走一遍 loadTemplates → selectTemplate 会把
    // 画布上未保存的改动悄悄换掉。切走再切回来应该还是原来那张图。
    if (state.ready && state.current) {
      dom.canvas?.focus();
      return;
    }
    try {
      if (!state.ready) await loadContext();
      await loadTemplates();
      const remembered = (() => {
        try {
          return window.localStorage.getItem(WORKFLOW_KEY) || '';
        } catch {
          return '';
        }
      })();
      const pick = state.current?.id
        || state.templates.find((item) => item.id === remembered)?.id
        || state.templates[0]?.id
        || '';
      if (pick) await selectTemplate(pick);
      else newDraft();
      dom.canvas.focus();
    } catch (error) {
      notify(error.message, 'error');
    }
  }

  /** 离开工作流：清理放到 suspend()，未保存的确认统一由外层 setView 做。 */
  function close() {
    suspend();
    onClose?.();
    return true;
  }

  /** 真正离开视图时收掉手势与轮询；用户取消切换时不能调用。 */
  function suspend() {
    // 监听器留在 window 上，下一次打开会拿旧节点继续拖。
    cancelPointerGestures('view-close');
    stopPolling();
    state.connecting = null;
  }

  async function loadContext() {
    const data = await request('/api/state');
    state.harnesses = Array.isArray(data.harnesses) ? data.harnesses : [];
    // 预演要说清「本机到底能不能隔离」：只读沙箱能力，不在这里改设置。
    state.sandbox = data.sandbox || null;
    state.settings = data.settings || {};
    state.maxConcurrent = Number(data.settings?.maxConcurrent) || 6;
    state.ready = true;
    renderAddButtons();
  }

  async function loadTemplates() {
    const data = await request('/api/workflows');
    state.templates = Array.isArray(data.workflows) ? data.workflows : [];
    renderTemplateList();
  }

  /* ── 模板 ────────────────────────────────────────────── */

  function defaultHarnesses() {
    return state.harnesses.filter((item) => item.detected).map((item) => item.id).slice(0, 2);
  }

  function newDraft() {
    // 换模板前先收掉拖动：旧节点马上要从 DOM 移除，手势不能继续改它。
    cancelPointerGestures('template-switch');
    stopPolling();
    const first = createNode('agent', { x: 80, y: 80 });
    first.id = nextNodeId([]);
    first.title = t('任务 1');
    state.current = {
      id: '',
      name: t('未命名工作流'),
      description: '',
      version: 1,
      params: [],
      defaults: {
        harnesses: defaultHarnesses(),
        mode: 'lead',
        rounds: 3,
        synthesize: true,
        timeoutSec: 0,
        budget: null,
      },
      promptTemplate: '',
    };
    state.nodes = [first];
    state.selectedId = first.id;
    state.selectedEdge = null;
    // 空白草稿不算「未保存」：刚打开工作流视图时自动建的那一个节点，
    // 不该让「使用示例 / 离开视图」弹一句「修改会丢失」。
    state.dirty = false;
    state.history = [];
    state.future = [];
    state.keyboardConnect = null;
    state.problems = [];
    state.status = {};
    state.run = null;
    state.runId = '';
    state.zoom = 1;
    state.pan = { x: 24, y: 24 };
    render();
  }

  async function selectTemplate(id) {
    const data = await request(`/api/workflows/${id}`);
    cancelPointerGestures('template-switch');
    stopPolling();
    state.current = data.workflow;
    state.nodes = ensurePositions(nodesFromTemplate(data.workflow));
    state.selectedId = '';
    state.selectedEdge = null;
    state.dirty = false;
    state.history = [];
    state.future = [];
    state.keyboardConnect = null;
    state.problems = [];
    state.status = {};
    state.run = null;
    state.runId = '';
    state.zoom = 1;
    state.pan = { x: 24, y: 24 };
    try {
      window.localStorage.setItem(WORKFLOW_KEY, id);
    } catch {
      /* 隐私模式下写不了，不影响使用 */
    }
    render();
    // 打开模板先看全貌：7 个节点在 1080px 宽里默认会有一半在视野外。
    fitView();
  }

  function renderTemplateList() {
    dom.templates.replaceChildren();
    dom.count.textContent = state.templates.length ? String(state.templates.length) : '';
    dom.sideEmpty.hidden = state.templates.length > 0;
    for (const item of state.templates) {
      const li = h('li');
      const button = h('button', 'wf-template');
      button.type = 'button';
      if (state.current?.id === item.id) button.classList.add('is-current');
      button.append(h('strong', '', item.name || item.id));
      button.append(h('span', '', `v${item.version} · ${t('{n} 个节点', { n: item.tasks })}`));
      button.addEventListener('click', () => {
        switchTemplate(item.id).catch((error) => notify(error.message, 'error'));
      });
      li.append(button);
      dom.templates.append(li);
    }
  }

  /* ── 示例模板（UI-06） ───────────────────────────────── */

  /** 验证节点必须指定审查者；示例不绑定机器，取本机第一个真正可用的。 */
  function firstUsableHarnessId() {
    const item = state.harnesses.find(
      (harness) => harness.detected && harness.probeOk !== false && harness.authStatus !== 'missing',
    );
    return item?.id || '';
  }

  function renderExamples() {
    if (!dom.exampleList) return;
    dom.exampleList.replaceChildren();
    for (const example of WORKFLOW_EXAMPLES) {
      const text = exampleText(example, getLocale());
      const card = h('div', 'wf-example');
      const body = h('div', 'wf-example-text');
      body.append(h('strong', '', text.name));
      body.append(h('p', '', text.description));
      body.append(h('small', 'wf-example-meta', t('{n} 个节点', {
        n: example.graph.tasks.length,
      })));
      const use = h('button', 'btn btn-primary btn-sm', t('使用这个示例'));
      use.type = 'button';
      use.addEventListener('click', () => {
        createFromExample(example, use).catch((error) => notify(error.message, 'error'));
      });
      card.append(body, use);
      dom.exampleList.append(card);
    }
    dom.exampleNote.classList.remove('is-error');
    dom.exampleNote.textContent = t('示例会建成新模板，不会改动现有模板。');
  }

  /**
   * 视图内的「未保存」守卫（UI-01）：换模板 / 新建 / 用示例 / 清空都走同一套
   * 三选一，不再用 confirm 把「取消」和「放弃」混成一个按钮。
   * @returns {Promise<boolean>} 是否可以继续
   */
  async function confirmDiscard(message) {
    if (!state.dirty) return true;
    const choice = await askUnsaved({ message, saveLabel: t('保存并继续') });
    if (choice === 'cancel') return false;
    if (choice === 'save') return save({ silent: true });
    return true;
  }

  async function switchTemplate(id) {
    if (!(await confirmDiscard(t('当前修改还没保存，切换会丢失。')))) return;
    await selectTemplate(id);
  }

  async function createFromExample(example, button) {
    if (!(await confirmDiscard(t('当前修改还没保存，使用示例会丢失。')))) return;    const harness = firstUsableHarnessId();
    if (!harness) {
      dom.exampleNote.classList.add('is-error');
      dom.exampleNote.textContent = t('还没有可用的执行者：先在 Harness 详情页登录或添加，再回来使用示例。');
      return;
    }
    const locale = getLocale();
    const text = exampleText(example, locale);
    button.disabled = true;
    try {
      // 与服务端同一个创建入口：示例不是特殊格式，只是一份合法的设计图。
      const data = await request('/api/workflows', {
        method: 'POST',
        body: {
          name: text.name,
          description: text.description,
          graph: prepareExampleGraph(example, harness, locale),
        },
      });
      await loadTemplates();
      await selectTemplate(data.workflow.id);
      closeExamples();
      notify(t('已从示例创建「{name}」', { name: text.name }));
    } catch (error) {
      dom.exampleNote.classList.add('is-error');
      dom.exampleNote.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  }

  function openExamples() {
    renderExamples();
    if (typeof dom.exampleDialog?.showModal === 'function') dom.exampleDialog.showModal();
    else dom.exampleDialog?.setAttribute('open', '');
  }

  function closeExamples() {
    if (!dom.exampleDialog) return;
    if (typeof dom.exampleDialog.close === 'function') dom.exampleDialog.close();
    else dom.exampleDialog.removeAttribute('open');
  }

  /* ── 画布 ────────────────────────────────────────────── */

  function render() {
    renderTemplateList();
    renderCanvas();
    renderInspector();
    renderFooter();
    dom.sub.textContent = [
      state.current ? `v${state.current.version}` : '',
      t('{n} 个节点', { n: state.nodes.length }),
      state.dirty ? t('未保存') : '',
    ].filter(Boolean).join(' · ');
    applyTransform();
  }

  function renderCanvas() {
    renderNodes();
    drawEdges();
    renderProblems();
    dom.canvasEmpty.hidden = state.nodes.length > 0;
    // 有节点在跑/在等时进入 live：连线按「已走到 / 未走到」分层。
    const live = Object.values(state.status || {}).some(
      (item) => item?.state === 'running' || item?.state === 'pending',
    );
    dom.canvas.classList.toggle('is-live', live);
  }

  function nodeStatus(node) {
    return state.status[node.id] || { state: 'idle' };
  }

  function statusBadge(node) {
    const info = nodeStatus(node);
    const span = h('span', 'wf-node-status');
    span.append(h('span', 'dot'));
    span.append(h('span', '', t(STATUS_TEXT[info.state] || '未运行')));
    return span;
  }

  function nodeBody(node) {
    // 汇合节点的信息是策略与依赖数，正文没有第二条可读内容；
    // 留一句「还没有任务说明」只会占地方。
    if (node.kind === 'join') return '';
    if (node.kind === 'condition') {
      const op = OP_TEXT[node.condition?.op] || '包含';
      return t('上游输出{op}「{value}」时走成立一侧', { op, value: node.condition?.value || '' });
    }
    if (node.kind === 'input' || node.kind === 'output') {
      return (node.files || []).length ? node.files.join('、') : t('还没有填写文件');
    }
    if (node.kind === 'verify') {
      return t('由 {who} 复核，最多改 {n} 版', {
        who: node.assignedHarness || t('未指定'),
        n: node.reviewPolicy?.maxRevisions ?? 1,
      });
    }
    return node.description || t('还没有任务说明');
  }

  function applyStatusClass(el, node) {
    const info = nodeStatus(node);
    const map = {
      pending: 'is-pending',
      running: 'is-running',
      ok: 'is-ok',
      failed: 'is-failed',
      blocked: 'is-blocked',
      skipped: 'is-skipped',
      human: 'is-human',
    };
    el.dataset.state = info.state;
    if (map[info.state]) el.classList.add(map[info.state]);
  }


  /** 键盘连线：端口上 Enter 选起点，目标节点上 Enter 落点。 */
  function connectByKeyboard(targetId) {
    const from = state.keyboardConnect;
    state.keyboardConnect = null;
    if (!from || !targetId || from.fromId === targetId) return;
    const result = connect(state.nodes, from.fromId, targetId, { matches: from.matches });
    if (!result.ok) {
      notify(t(result.error), 'error');
      return;
    }
    pushHistory();
    state.nodes = result.nodes;
    state.selectedId = targetId;
    state.selectedEdge = null;
    state.dirty = true;
    render();
  }

  function onNodeKeydown(event, node) {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    // 空格留给滚动，只有 Enter 触发；role=button 的语义仍然成立。
    if (event.key === ' ') return;
    event.preventDefault();
    if (state.keyboardConnect) {
      connectByKeyboard(node.id);
      return;
    }
    state.selectedId = node.id;
    state.selectedEdge = null;
    render();
    focusInspector();
  }

  function focusInspector() {
    const first = dom.inspector?.querySelector('input, textarea, select, button');
    first?.focus();
  }

  /** 方向键在画布上换选中节点：按几何方向找最近的一个。 */
  function moveSelection(direction) {
    const current = nodeById(state.selectedId);
    if (!current) return;
    const cx = (current.position?.x || 0) + 95;
    const cy = (current.position?.y || 0) + 30;
    const horizontal = direction === 'ArrowLeft' || direction === 'ArrowRight';
    const candidates = state.nodes
      .filter((node) => node.id !== current.id)
      .map((node) => ({
        node,
        dx: (node.position?.x || 0) + 95 - cx,
        dy: (node.position?.y || 0) + 30 - cy,
      }))
      .filter(({ dx, dy }) => {
        if (direction === 'ArrowRight') return dx > 20;
        if (direction === 'ArrowLeft') return dx < -20;
        if (direction === 'ArrowDown') return dy > 20;
        return dy < -20;
      })
      .sort((a, b) => {
        const primary = (item) => Math.abs(horizontal ? item.dx : item.dy);
        const secondary = (item) => Math.abs(horizontal ? item.dy : item.dx);
        return primary(a) - primary(b) || secondary(a) - secondary(b);
      });
    if (!candidates.length) return;
    state.selectedId = candidates[0].node.id;
    state.selectedEdge = null;
    render();
    dom.nodes.querySelector(`[data-id="${state.selectedId}"]`)?.focus();
  }

  /**
   * 节点搜索（U04）：按标题 / id / 类型过滤，命中高亮、其余变淡。
   * 返回命中的节点 id 列表，供 Enter 定位第一个匹配。
   */
  function searchNodes(query) {
    const text = String(query || '').trim().toLowerCase();
    const matches = [];
    if (text) {
      for (const node of state.nodes) {
        const haystack = `${node.title || ''} ${node.id || ''} ${KINDS[node.kind]?.label || ''}`.toLowerCase();
        if (haystack.includes(text)) matches.push(node.id);
      }
    }
    const hit = new Set(matches);
    for (const el of dom.nodes.querySelectorAll('.wf-node')) {
      el.classList.toggle('is-search-hit', Boolean(text) && hit.has(el.dataset.id));
      el.classList.toggle('is-search-dim', Boolean(text) && !hit.has(el.dataset.id));
    }
    if (dom.searchCount) {
      dom.searchCount.textContent = text ? t('{n} 个匹配', { n: matches.length }) : '';
    }
    return matches;
  }

  /** 把节点挪到画布中央：搜索定位与「定位失败节点」共用。 */
  function centerNode(node) {
    if (!node?.position) return;
    const rect = dom.canvas.getBoundingClientRect();
    state.pan = {
      x: rect.width / 2 - (node.position.x + NODE_W / 2) * state.zoom,
      y: rect.height / 2 - (node.position.y + 30) * state.zoom,
    };
    applyTransform();
  }

  /**
   * 拖动落点（U04）：先贴 20px 网格，再与其它节点的左/中/右、上/中/下
   * 在 6px 内对齐。返回吸附后的位置与需要画出来的辅助线（世界坐标）。
   */
  function snapNode(node, position, el, exclude = null) {
    let x = Math.round(position.x / state.grid) * state.grid;
    let y = Math.round(position.y / state.grid) * state.grid;
    const height = el?.offsetHeight || 64;
    const others = state.nodes
      .filter((item) => item.id !== node.id && item.position && !(exclude && exclude.has(item.id)))
      .map((item) => {
        const otherEl = dom.nodes.querySelector(`[data-id="${item.id}"]`);
        return {
          x: item.position.x,
          y: item.position.y,
          width: NODE_W,
          height: otherEl?.offsetHeight || 64,
        };
      });
    const threshold = 6;
    const guides = { x: null, y: null };
    const axes = [
      { values: [x, x + NODE_W / 2, x + NODE_W], targets: (box) => [box.x, box.x + box.width / 2, box.x + box.width] },
      { values: [y, y + height / 2, y + height], targets: (box) => [box.y, box.y + box.height / 2, box.y + box.height] },
    ];
    const best = [null, null];
    for (const box of others) {
      for (let axis = 0; axis < 2; axis += 1) {
        for (const value of axes[axis].values) {
          for (const target of axes[axis].targets(box)) {
            const delta = target - value;
            if (Math.abs(delta) > threshold) continue;
            if (!best[axis] || Math.abs(delta) < Math.abs(best[axis].delta)) {
              best[axis] = { delta, target };
            }
          }
        }
      }
    }
    if (best[0]) {
      x += best[0].delta;
      guides.x = best[0].target;
    }
    if (best[1]) {
      y += best[1].delta;
      guides.y = best[1].target;
    }
    return { position: { x: Math.round(x), y: Math.round(y) }, guides };
  }

  /**
   * 小地图（U04）：节点矩形 + 当前视口，点击/拖到某处就把画布移过去。
   * 它是纯辅助视图（aria-hidden），键盘与读屏仍以画布节点为准。
   */
  function renderMinimap() {
    if (!dom.minimap || !dom.minimapSvg) return;
    const nodes = state.nodes.filter((node) => node.position);
    dom.minimap.hidden = !nodes.length;
    if (!nodes.length) {
      dom.minimapSvg.replaceChildren();
      state.minimap = null;
      return;
    }
    const rect = dom.canvas.getBoundingClientRect();
    const view = {
      x: -state.pan.x / state.zoom,
      y: -state.pan.y / state.zoom,
      width: Math.max(200, rect.width / state.zoom),
      height: Math.max(120, rect.height / state.zoom),
    };
    const minX = Math.min(view.x, ...nodes.map((node) => node.position.x)) - 30;
    const minY = Math.min(view.y, ...nodes.map((node) => node.position.y)) - 30;
    const maxX = Math.max(view.x + view.width, ...nodes.map((node) => node.position.x + NODE_W)) + 30;
    const maxY = Math.max(view.y + view.height, ...nodes.map((node) => node.position.y + 90)) + 30;
    const width = Math.max(1, maxX - minX);
    const height = Math.max(1, maxY - minY);
    const scale = Math.min(160 / width, 110 / height);
    const ox = (160 - width * scale) / 2;
    const oy = (110 - height * scale) / 2;
    const tx = (value) => ox + (value - minX) * scale;
    const ty = (value) => oy + (value - minY) * scale;
    const frag = document.createDocumentFragment();
    for (const node of nodes) {
      frag.append(svgEl('rect', {
        x: tx(node.position.x),
        y: ty(node.position.y),
        width: Math.max(3, NODE_W * scale),
        height: Math.max(3, 52 * scale),
        rx: 2,
        class: `mm-node kind-${KINDS[node.kind] ? node.kind : 'agent'}${
          node.id === state.selectedId ? ' is-selected' : ''}`,
      }));
    }
    frag.append(svgEl('rect', {
      x: tx(view.x),
      y: ty(view.y),
      width: Math.max(4, view.width * scale),
      height: Math.max(4, view.height * scale),
      rx: 2,
      class: 'mm-view',
    }));
    dom.minimapSvg.replaceChildren(frag);
    state.minimap = { minX, minY, scale, ox, oy };
  }

  function renderNodes() {
    dom.nodes.replaceChildren();
    // 多选集合只保留还存在的节点；主选换了（方向键、搜索、撤销）时收起多选。
    if (state.multi.size && !state.multi.has(state.selectedId)) {
      state.multi = new Set(state.selectedId ? [state.selectedId] : []);
    }
    state.multi = new Set([...state.multi].filter((id) => nodeById(id)));
    for (const node of state.nodes) {
      const el = h('div', `wf-node kind-${node.kind}`);
      el.dataset.id = node.id;
      // 键盘可达（C04-1）：Tab 进来、方向键换节点、Enter 编辑属性。
      el.tabIndex = 0;
      el.setAttribute('role', 'button');
      el.setAttribute('aria-label', `${node.title || node.id}，${t(KINDS[node.kind]?.label || '任务')}，${
        t(STATUS_TEXT[nodeStatus(node).state] || '未运行')}`);
      el.addEventListener('keydown', (event) => onNodeKeydown(event, node));
      if (node.id === state.selectedId) el.classList.add('is-selected');
      else if (state.multi.has(node.id)) el.classList.add('is-multi');
      applyStatusClass(el, node);
      const pos = node.position || { x: 40, y: 40 };
      el.style.left = `${pos.x}px`;
      el.style.top = `${pos.y}px`;

      const head = h('div', 'wf-node-head');
      const icon = h('span', 'wf-node-icon');
      const glyph = svgEl('svg', { 'aria-hidden': 'true' });
      glyph.append(svgEl('use', { href: `#i-kind-${KINDS[node.kind] ? node.kind : 'agent'}` }));
      icon.append(glyph);
      head.append(icon);
      head.append(h('span', 'wf-node-kind', t(KINDS[node.kind]?.label || '任务')));
      // 状态放在标题行右侧，与类型徽标分离：颜色只表达状态，类型由色轨/图标承担。
      head.append(statusBadge(node));
      el.append(head);
      el.append(h('div', 'wf-node-title', node.title || node.id));
      const body = nodeBody(node);
      if (body) el.append(h('div', 'wf-node-body', body));

      const meta = h('div', 'wf-node-meta');
      // verify 的正文已经写了「由谁复核」，meta 再写一遍是重复。
      if (node.kind === 'agent') {
        meta.append(h('span', '', node.assignedHarness || t('自动分配')));
      }
      if (node.kind === 'join') {
        // 汇合策略是「下游什么时候开始」的关键信息，直接挂在节点上。
        const mode = JOIN_MODES[node.joinMode] || JOIN_MODES.all;
        const need = node.joinMode === 'quorum'
          ? ` ${Number(node.joinCount) || 0}/${(node.dependencies || []).length}`
          : '';
        meta.append(h('span', 'wf-node-join', `${t(mode.label)}${need}`));
      }
      if (node.kind === 'subflow') {
        const template = (state.templates || []).find((item) => item.id === node.templateId);
        const count = Number(template?.tasks);
        meta.append(h('span', 'wf-node-tpl', template
          ? `${template.name} · v${template.version}${Number.isFinite(count) ? ` · ${t('{n} 个节点', { n: count })}` : ''}`
          : t('未选择模板')));
      }
      if ((node.dependencies || []).length) {
        meta.append(h('span', '', t('依赖 {n}', { n: node.dependencies.length })));
      }
      if (meta.childElementCount) el.append(meta);

      const metaInfo = KINDS[node.kind] || KINDS.agent;
      if (metaInfo.inputs) {
        const port = h('span', 'wf-port in');
        port.title = t('入口');
        el.append(port);
      }
      if (metaInfo.outputs) {
        if (node.kind === 'condition') {
          for (const matches of [true, false]) {
            const port = h('span', `wf-port out ${matches ? 'true' : 'false'}`);
            port.dataset.matches = matches ? 'true' : 'false';
            port.title = t(matches ? '连到「成立」一侧' : '连到「不成立」一侧');
            el.append(port);
            el.append(h('span', `wf-port-label ${matches ? 'is-true' : 'is-false'}`, t(matches ? '成立' : '不成立')));
          }
        } else {
          const port = h('span', 'wf-port out');
          port.dataset.matches = 'true';
          port.title = t('从入口拖到另一个节点');
          el.append(port);
        }
      }

      bindNode(el, node);
      dom.nodes.append(el);
    }
    // 重绘会重建节点元素：搜索高亮要按当前关键词重新贴回去。
    searchNodes(dom.search?.value || '');
    renderMinimap();
  }

  function bindNode(el, node) {
    el.addEventListener('click', (event) => {
      if (event.target.closest('.wf-port')) return;
      state.selectedEdge = null;
      if (event.shiftKey) {
        // Shift 点选：切换这一项；主选跟着点到的那一项走。
        const next = new Set(state.multi);
        if (next.has(node.id)) next.delete(node.id);
        else next.add(node.id);
        state.multi = next;
        state.selectedId = next.has(node.id) ? node.id : ([...next][0] || '');
      } else {
        state.multi = new Set([node.id]);
        state.selectedId = node.id;
      }
      render();
    });

    el.addEventListener('pointerdown', (event) => {
      if (event.target.closest('.wf-port')) return;
      if (event.button !== 0) return;
      event.preventDefault();
      const start = { x: event.clientX, y: event.clientY };
      const origin = { ...(node.position || { x: 40, y: 40 }) };
      // 多选组拖动（U04）：按下的节点在多选里就整组一起动，保持相对位置。
      const groupIds = state.multi.has(node.id) && state.multi.size > 1
        ? [...state.multi]
        : [node.id];
      const groupOrigins = new Map(groupIds.map((id) => {
        const item = nodeById(id);
        return [id, { ...(item?.position || { x: 40, y: 40 }) }];
      }));
      const groupSet = new Set(groupIds);
      let moved = false;
      state.dragging = true;
      el.classList.add('is-dragging');
      el.style.zIndex = '2';
      const cleanup = () => {
        state.dragging = false;
        el.classList.remove('is-dragging');
        el.style.zIndex = '';
        // 辅助线只在拖动过程中有意义：结束/取消时一并擦掉并重画。
        if (state.guides) {
          state.guides = null;
          drawEdges();
        }
      };
      const placeGroup = (primaryPosition) => {
        const delta = {
          x: primaryPosition.x - origin.x,
          y: primaryPosition.y - origin.y,
        };
        for (const [id, startPosition] of groupOrigins) {
          const item = nodeById(id);
          if (!item) continue;
          item.position = { x: startPosition.x + delta.x, y: startPosition.y + delta.y };
          const nodeEl = dom.nodes.querySelector(`[data-id="${id}"]`);
          if (nodeEl) {
            nodeEl.style.left = `${item.position.x}px`;
            nodeEl.style.top = `${item.position.y}px`;
          }
        }
        drawEdges();
      };
      // pointerup 只是结束方式之一：系统手势打断（pointercancel）、元素在
      // 拖动中被重渲染（lostpointercapture）、用户按 Escape 都要复位，
      // 否则 window 上会留着监听器继续改旧节点。
      beginPointerGesture({
        moveTarget: window,
        keyTarget: window,
        captureTarget: el,
        onMove: (ev) => {
          const dx = (ev.clientX - start.x) / state.zoom;
          const dy = (ev.clientY - start.y) / state.zoom;
          if (!moved && Math.abs(dx) + Math.abs(dy) < 3) return;
          if (!moved) pushHistory();
          moved = true;
          // 吸附只对主选节点算；组内其它节点跟随同样的位移，不各自贴边。
          const snapped = snapNode(node, { x: origin.x + dx, y: origin.y + dy }, el, groupSet);
          state.guides = snapped.guides;
          placeGroup(snapped.position);
        },
        onEnd: () => {
          cleanup();
          if (moved) markDirty();
        },
        onCancel: () => {
          cleanup();
          placeGroup(origin);
        },
      });
    });

    for (const port of el.querySelectorAll('.wf-port.out')) {
      port.tabIndex = 0;
      port.setAttribute('role', 'button');
      port.setAttribute('aria-label', t('从这个出口开始连线'));
      port.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        event.stopPropagation();
        state.keyboardConnect = { fromId: node.id, matches: port.dataset.matches !== 'false' };
        notify(t('已选起点：切到目标节点按 Enter 连接，Escape 取消'));
      });
      port.addEventListener('pointerdown', (event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        startConnecting(node.id, port.dataset.matches !== 'false', port);
      });
    }
  }

  function nodeHeight(id) {
    const el = dom.nodes.querySelector(`[data-id="${id}"]`);
    return el ? el.offsetHeight : 62;
  }

  function outPoint(node, matches = null) {
    const height = nodeHeight(node.id);
    // 与 styles.css 里条件节点两个出端口的偏移保持一致（50% ∓ 16/18px），
    // 否则连线会落在端口旁边几个像素处。
    const y = matches === null ? height / 2 : (matches ? height / 2 - 16 : height / 2 + 18);
    return { x: (node.position?.x || 0) + NODE_W + 2, y: (node.position?.y || 0) + y };
  }

  function inPoint(node) {
    return {
      x: node.position?.x || 0,
      y: (node.position?.y || 0) + nodeHeight(node.id) / 2,
    };
  }

  function edgePath(a, b) {
    const dx = Math.max(40, Math.abs(b.x - a.x) * 0.45);
    return `M ${a.x} ${a.y} C ${a.x + dx} ${a.y}, ${b.x - dx} ${b.y}, ${b.x} ${b.y}`;
  }

  function drawEdges() {
    const svg = dom.edges;
    svg.replaceChildren();
    const defs = svgEl('defs');
    const marker = svgEl('marker', {
      id: 'wf-arrow', markerWidth: 8, markerHeight: 8, refX: 7, refY: 4, orient: 'auto',
    });
    marker.append(svgEl('path', { d: 'M0,0 L8,4 L0,8 z', fill: 'context-stroke' }));
    defs.append(marker);
    svg.append(defs);

    for (const node of state.nodes) {
      for (const depId of node.dependencies || []) {
        const from = nodeById(depId);
        if (!from) continue;
        const branch = node.branch?.ref === depId ? node.branch.matches !== false : null;
        const a = outPoint(from, from.kind === 'condition' ? branch : null);
        const b = inPoint(node);
        const d = edgePath(a, b);
        const selected = state.selectedEdge
          && state.selectedEdge.from === depId
          && state.selectedEdge.to === node.id;
        const info = state.status[node.id];
        const classes = ['wf-edge'];
        if (branch === true) classes.push('is-true');
        if (branch === false) classes.push('is-false');
        if (info?.state === 'ok') classes.push('is-done');
        if (info?.state === 'running') classes.push('is-running');
        if (info?.state === 'failed' || info?.state === 'human') classes.push('is-failed');
        if (info?.state === 'skipped') classes.push('is-skip');
        if (info?.state === 'blocked') classes.push('is-blocked');

        const hit = svgEl('path', {
          d, class: 'wf-edge-hit', 'data-from': depId, 'data-to': node.id,
        });
        hit.addEventListener('click', (event) => {
          event.stopPropagation();
          state.selectedId = '';
          state.selectedEdge = { from: depId, to: node.id };
          render();
        });
        svg.append(hit);

        svg.append(svgEl('path', {
          d,
          class: `${classes.join(' ')}${selected ? ' is-selected' : ''}`,
          'marker-end': 'url(#wf-arrow)',
        }));

        if (branch !== null) {
          const label = svgEl('text', {
            x: (a.x + b.x) / 2,
            y: (a.y + b.y) / 2 - 6,
            class: `wf-edge-label ${branch ? 'is-true' : 'is-false'}`,
            'text-anchor': 'middle',
          });
          label.textContent = t(branch ? '成立' : '不成立');
          svg.append(label);
        }
      }
    }

    // 对齐辅助线（U04）：拖动时把对齐到的那条边延长成参考线。
    if (state.guides?.x != null) {
      svg.append(svgEl('line', {
        x1: state.guides.x, y1: 0, x2: state.guides.x, y2: 3000, class: 'wf-guide',
      }));
    }
    if (state.guides?.y != null) {
      svg.append(svgEl('line', {
        x1: 0, y1: state.guides.y, x2: 4000, y2: state.guides.y, class: 'wf-guide',
      }));
    }

    if (state.connecting) {
      const from = nodeById(state.connecting.fromId);
      if (from) {
        const a = outPoint(from, from.kind === 'condition' ? state.connecting.matches : null);
        svg.append(svgEl('path', {
          d: edgePath(a, { x: state.connecting.x, y: state.connecting.y }),
          class: 'wf-connecting-line',
        }));
      }
    }
  }

  function startConnecting(fromId, matches, port) {
    const rect = dom.canvas.getBoundingClientRect();
    state.connecting = { fromId, matches, x: 0, y: 0 };
    port.classList.add('is-active');
    const cleanup = () => port.classList.remove('is-active');
    // 拖线同样要处理 pointercancel / Escape：只摘 pointerup 的话，画布上会
    // 留一条跟着鼠标走的虚线，下一次 pointermove 还在改它。
    beginPointerGesture({
      moveTarget: window,
      keyTarget: window,
      captureTarget: port,
      onMove: (event) => {
        // 拖线途中按 Esc 会关闭面板并把 connecting 置空；后续 pointermove
        // 仍然绑在 window 上，不判空会在这里抛 TypeError。
        if (!state.connecting) return;
        state.connecting.x = (event.clientX - rect.left - state.pan.x) / state.zoom;
        state.connecting.y = (event.clientY - rect.top - state.pan.y) / state.zoom;
        drawEdges();
      },
      onEnd: (event) => {
        cleanup();
        // 用 elementFromPoint 找落点：拖拽期间指针被 window 捕获，
        // event.target 永远是起点那个端口。
        const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('.wf-node');
        state.connecting = null;
        if (!target || target.dataset.id === fromId) {
          drawEdges();
          return;
        }
        const result = connect(state.nodes, fromId, target.dataset.id, { matches });
        if (!result.ok) {
          drawEdges();
          notify(t(result.error), 'error');
          return;
        }
        pushHistory();
        state.nodes = result.nodes;
        state.dirty = true;
        state.selectedId = target.dataset.id;
        state.selectedEdge = null;
        render();
      },
      onCancel: () => {
        cleanup();
        state.connecting = null;
        drawEdges();
      },
    });
  }

  function applyTransform() {
    dom.world.style.transform = `translate(${state.pan.x}px, ${state.pan.y}px) scale(${state.zoom})`;
    dom.zoom.textContent = `${Math.round(state.zoom * 100)}%`;
    // 45% 只留标题与状态点，70% 收成一行说明；100% 以上完整。
    // 折叠会改变节点高度：跨档时必须重画连线，否则端口还对在旧的中线。
    const far = state.zoom < 0.6;
    const mid = state.zoom >= 0.6 && state.zoom < 0.85;
    const bucketChanged = dom.canvas.classList.contains('is-zoom-far') !== far
      || dom.canvas.classList.contains('is-zoom-mid') !== mid;
    dom.canvas.classList.toggle('is-zoom-far', far);
    dom.canvas.classList.toggle('is-zoom-mid', mid);
    if (bucketChanged) drawEdges();
    renderMinimap();
  }

  /** 背景点阵与吸附共用同一步长；只改这一处，CSS 与拖拽就不会各走一套。 */
  function applyGrid() {
    dom.canvas.style.setProperty('--wf-grid', `${state.grid}px`);
    if (dom.grid) dom.grid.value = String(state.grid);
  }

  function zoomBy(factor) {
    const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, state.zoom * factor));
    const rect = dom.canvas.getBoundingClientRect();
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    // 以视口中心为锚点缩放：否则放大后想看的节点会跑到屏幕外。
    const worldX = (cx - state.pan.x) / state.zoom;
    const worldY = (cy - state.pan.y) / state.zoom;
    state.zoom = next;
    state.pan.x = cx - worldX * next;
    state.pan.y = cy - worldY * next;
    applyTransform();
  }

  function fitView() {
    if (!state.nodes.length) return;
    const rect = dom.canvas.getBoundingClientRect();
    let minX = Infinity;
    let minY = Infinity;
    let maxX = 0;
    let maxY = 0;
    for (const node of state.nodes) {
      const x = node.position?.x || 0;
      const y = node.position?.y || 0;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x + NODE_W);
      maxY = Math.max(maxY, y + nodeHeight(node.id));
    }
    const width = Math.max(1, maxX - minX);
    const height = Math.max(1, maxY - minY);
    const zoom = Math.min(1.2, Math.max(MIN_ZOOM, Math.min((rect.width - 80) / width, (rect.height - 80) / height)));
    state.zoom = zoom;
    state.pan = {
      x: (rect.width - width * zoom) / 2 - minX * zoom,
      y: (rect.height - height * zoom) / 2 - minY * zoom,
    };
    applyTransform();
  }

  function centerNode(node) {
    if (!node.position) return;
    const rect = dom.canvas.getBoundingClientRect();
    const height = nodeHeight(node.id);
    state.pan = {
      x: rect.width / 2 - (node.position.x + NODE_W / 2) * state.zoom,
      y: rect.height / 2 - (node.position.y + height / 2) * state.zoom,
    };
    applyTransform();
  }

  /* ── 配置面板 ────────────────────────────────────────── */

  function renderInspector() {
    dom.inspector.replaceChildren();
    if (state.selectedEdge) {
      renderEdgePanel();
      return;
    }
    const node = nodeById(state.selectedId);
    if (node) renderNodePanel(node);
    else renderTemplatePanel();
  }

  function renderEdgePanel() {
    const { from, to } = state.selectedEdge;
    const source = nodeById(from);
    const target = nodeById(to);
    dom.inspector.append(h('h3', '', t('连线')));
    dom.inspector.append(h('p', 'wf-hint', `${source?.title || from} → ${target?.title || to}`));
    dom.inspector.append(h('p', 'wf-hint', t('删除这条连线不会删除节点。')));
    const actions = h('div', 'wf-actions');
    const remove = h('button', 'btn btn-quiet', t('删除连线'));
    remove.type = 'button';
    remove.addEventListener('click', () => {
      pushHistory();
      state.nodes = disconnect(state.nodes, from, to).nodes;
      state.selectedEdge = null;
      state.dirty = true;
      render();
    });
    actions.append(remove);
    dom.inspector.append(actions);
  }

  function updateNode(patch, { rerender = false } = {}) {
    const node = nodeById(state.selectedId);
    if (!node) return;
    Object.assign(node, patch);
    state.dirty = true;
    // 输入框正在编辑时只重画节点卡片与连线，不重建配置面板——
    // 重建会让光标跳出输入框。
    renderNodes();
    drawEdges();
    if (rerender) renderInspector();
    markDirty();
  }

  function harnessOptions(value) {
    const options = [{ label: t('不指定（自动分配）'), value: '' }];
    const known = new Set();
    // 已安装的排前面：10 个 Harness 里通常只有 2 个可用，按注册表顺序排
    // 会让用户先看到一屏「未检测到」。
    const ordered = [...state.harnesses].sort((a, b) => Number(Boolean(b.detected)) - Number(Boolean(a.detected)));
    for (const item of ordered) {
      known.add(item.id);
      options.push({ label: harnessLabel(item), value: item.id });
    }
    // 模板里引用了这台机器没有的 Harness：仍然显示出来，否则下拉框会
    // 静默把它改成第一个，用户以为权限被改了。
    if (value && !known.has(value)) options.push({ label: `${value}${t('（未检测到）')}`, value });
    return options;
  }

  /** 节点说明卡（UI-05）：先讲「它会怎么走」，再给参数，不让人从字段反推语义。 */
  function renderNodeExplain(node) {
    const upstream = (node.dependencies || []).map((id) => nodeById(id)).filter(Boolean);
    const info = explainNode(node, { upstream });
    if (!info) return null;
    const box = h('div', 'wf-explain');
    box.append(h('strong', '', t('这个节点做什么')));
    const say = (text, cls = '') => box.append(h('p', cls, text));

    if (info.code === 'condition') {
      if (info.params.value) {
        say(t('当「{source}」的输出{op}「{value}」时，走「成立」一侧；否则走「不成立」一侧。', {
          source: info.params.source || t('上游任务'),
          op: t(OP_TEXT[info.params.op] || info.params.op),
          value: info.params.value,
        }));
      } else {
        say(t('还没有填匹配内容：填上之后，才能判断该走「成立」还是「不成立」。'));
      }
    } else if (info.code.startsWith('join-')) {
      if (info.code === 'join-any') {
        say(t('任意一个上游成功就继续；其余分支失败不影响下游。'));
      } else if (info.code === 'join-quorum') {
        say(t('至少 {n} 个上游成功才继续。', { n: info.params.count }));
      } else {
        say(t('全部 {n} 个上游都成功才继续。', { n: info.params.count }));
      }
      if (info.params.upstream.length) {
        say(t('上游：{list}', { list: info.params.upstream.join('、') }), 'wf-explain-hint');
      }
      say(t('被条件跳过的分支不算成功。'), 'wf-explain-hint');
    } else {
      say(t(KINDS[node.kind]?.hint || ''));
    }
    return box;
  }

  function renderNodePanel(node) {
    dom.inspector.append(h('h3', '', `${t(KINDS[node.kind]?.label || '任务')} · ${node.id}`));
    const explain = renderNodeExplain(node);
    if (explain) dom.inspector.append(explain);
    const section = (title) => dom.inspector.append(h('h4', 'wf-section', t(title)));
    if (state.multi.size > 1) {
      dom.inspector.append(h('p', 'wf-hint', t('已选 {n} 个节点；拖动任一选中节点会一起移动，Delete 会一起删除。', { n: state.multi.size })));
    }
    dom.inspector.append(field(t('标题'), textInput(node.title, (value) => updateNode({ title: value }))));

    if (node.kind === 'agent') {
      dom.inspector.append(field(
        t('任务说明'),
        textArea(node.description, (value) => updateNode({ description: value }), 7),
        t('这是执行者真正看到的指令。可以用 {{参数名}} 引用启动参数。'),
      ));
    }

    if (node.kind === 'condition') {
      dom.inspector.append(field(
        t('判断方式'),
        selectOf(
          Object.entries(OP_TEXT).map(([value, label]) => ({ value, label: t(label) })),
          node.condition?.op || 'contains',
          (value) => updateNode({ condition: { ...(node.condition || {}), op: value } }, { rerender: true }),
        ),
      ));
      dom.inspector.append(field(
        t('匹配内容'),
        textInput(
          node.condition?.value || '',
          (input) => updateNode({ condition: { ...(node.condition || {}), value: input } }),
          { placeholder: t('要匹配的文字') },
        ),
        t('只看上游任务的输出文本，不读文件。'),
      ));
      const source = nodeById(node.dependencies?.[0]);
      dom.inspector.append(h('p', 'wf-hint', source
        ? t('检查的任务：{name}', { name: source.title || source.id })
        : t('还没有连接上游任务：从上游任务拉一条线到这个节点。')));
    }

    if (node.kind === 'join') {
      dom.inspector.append(field(
        t('汇合方式'),
        selectOf(
          Object.entries(JOIN_MODES).map(([value, meta]) => ({ value, label: t(meta.label) })),
          node.joinMode || 'all',
          (value) => updateNode({
            joinMode: value,
            joinCount: value === 'quorum' ? Math.max(2, node.joinCount || 2) : 0,
          }, { rerender: true }),
        ),
        t('决定下游什么时候开始；被条件跳过的分支不算成功。'),
      ));
      if (node.joinMode === 'quorum') {
        dom.inspector.append(field(
          t('需要几条成功'),
          numberInput(node.joinCount || 2, (value) => updateNode({
            joinCount: value == null ? 2 : Math.max(1, Math.min(32, value)),
          }), { min: 1, max: 32 }),
          t('不能超过上游数量，否则永远等不齐。'),
        ));
      }
      const ups = (node.dependencies || []).map((id) => nodeById(id)).filter(Boolean);
      dom.inspector.append(h('p', 'wf-hint', ups.length
        ? t('汇合的上游：{list}', { list: ups.map((item) => item.title || item.id).join('、') })
        : t('还没有上游：从至少两个任务各拉一条线到这个节点。')));
    }

    if (node.kind === 'subflow') {
      const options = [{ label: t('选择模板'), value: '' }];
      for (const item of state.templates) {
        if (state.current?.id && item.id === state.current.id) continue;
        options.push({ label: item.name || item.id, value: item.id });
      }
      // 引用的模板被删了：仍然显示出来，别静默把选择改成空。
      if (node.templateId && !options.some((item) => item.value === node.templateId)) {
        options.push({ label: `${node.templateId}${t('（不存在）')}`, value: node.templateId });
      }
      dom.inspector.append(field(
        t('引用的模板'),
        selectOf(options, node.templateId || '', (value) => updateNode({ templateId: value }, { rerender: true })),
        t('启动前会把它的任务展开到这里；参数按名字沿用，只支持一层。'),
      ));
    }

    if (node.kind === 'input' || node.kind === 'output') {
      section('文件');
      dom.inspector.append(field(
        t('文件'),
        textArea(listToText(node.files), (value) => updateNode({ files: linesOf(value) }), 5),
        t('一行一个，相对工作目录。'),
      ));
    }

    if (node.kind === 'agent' || node.kind === 'verify') {
      section('执行');
      dom.inspector.append(field(
        node.kind === 'verify' ? t('验证者') : t('执行者'),
        selectOf(
          harnessOptions(node.assignedHarness),
          node.assignedHarness || '',
          (value) => updateNode({ assignedHarness: value || null }, { rerender: true }),
        ),
        node.kind === 'verify' ? t('验证者最好不是执行者本人。') : '',
      ));
    }

    if (node.kind === 'agent') {
      section('重试与复核');
      dom.inspector.append(field(
        t('最多尝试次数'),
        numberInput(node.retryPolicy?.maxAttempts ?? 2, (value) => updateNode({
          retryPolicy: { ...(node.retryPolicy || {}), maxAttempts: value == null ? 1 : Math.max(1, Math.min(5, value)) },
        }), { min: 1, max: 5 }),
        t('含第一次。失败后换备用执行者再试。'),
      ));
      dom.inspector.append(field(
        t('备用执行者'),
        selectOf(
          harnessOptions(node.retryPolicy?.fallbackHarness),
          node.retryPolicy?.fallbackHarness || '',
          (value) => updateNode({
            retryPolicy: { ...(node.retryPolicy || {}), fallbackHarness: value || null },
          }, { rerender: true }),
        ),
      ));
    }

    if (node.kind === 'agent') {
      // 崩溃恢复（A-406）：默认不勾。勾上等于承诺「这一步重跑不会重复写坏文件」，
      // 恢复时才允许自动重跑它。
      const safeLabel = h('label', 'wf-checkline');
      const safeBox = h('input');
      safeBox.type = 'checkbox';
      safeBox.checked = node.recoverySafe === true;
      safeBox.addEventListener('change', () => updateNode({ recoverySafe: safeBox.checked }));
      safeLabel.append(safeBox, h('span', '', t('可安全重跑（崩溃恢复时自动重试）')));
      dom.inspector.append(safeLabel);
      dom.inspector.append(h('p', 'wf-hint', t('只读或天然幂等的步骤才勾。没勾的步骤在中断后需要人确认。')));
    }

    if (node.kind === 'agent' || node.kind === 'verify') {
      dom.inspector.append(field(
        node.kind === 'verify' ? t('最多返工次数') : t('复核返工次数'),
        numberInput(node.reviewPolicy?.maxRevisions ?? 1, (value) => updateNode({
          reviewPolicy: { ...(node.reviewPolicy || {}), maxRevisions: Math.max(0, Math.min(3, value ?? 0)) },
        }), { min: 0, max: 3 }),
        t('0 表示不改，直接接受第一次结果。'),
      ));
    }

    if (node.kind === 'agent') {
      section('输入与产物');
      dom.inspector.append(field(
        t('必须产出的文件'),
        textArea(listToText(node.expectedOutput), (value) => updateNode({ expectedOutput: linesOf(value) }), 3),
        t('一行一个。留空表示不约定文件名。'),
      ));
      dom.inspector.append(field(
        t('需要读取的文件'),
        textArea(listToText(node.inputArtifacts), (value) => updateNode({ inputArtifacts: linesOf(value) }), 3),
        t('会写进任务说明；文件节点的清单也会自动并进来。'),
      ));
    }

    if (node.branch) {
      const cond = nodeById(node.branch.ref);
      dom.inspector.append(h('p', 'wf-hint', t('条件分支：走「{side}」一侧（条件节点「{name}」）。', {
        side: t(node.branch.matches ? '成立' : '不成立'),
        name: cond?.title || node.branch.ref,
      })));
    }
    if (node.when) {
      dom.inspector.append(h('p', 'wf-hint', t('这个任务带有直接执行条件（{ref} {op}「{value}」）。', {
        ref: node.when.ref,
        op: t(OP_TEXT[node.when.op] || node.when.op),
        value: node.when.value,
      })));
    }

    dom.inspector.append(h('p', 'wf-hint', t('修改会立即反映在画布上；保存前不会影响已有运行。')));

    const actions = h('div', 'wf-actions');
    const remove = h('button', 'btn btn-quiet', t('删除节点'));
    remove.type = 'button';
    remove.addEventListener('click', async () => {
      const ok = await askConfirm({
        title: t('删除节点'),
        message: t('删除节点「{name}」？', { name: node.title || node.id }),
        detail: t('与它相连的线会一起删除；这一步已经产生的产物与运行记录不会回滚。'),
        confirmLabel: t('删除节点'),
        danger: true,
      });
      if (!ok) return;
      pushHistory();
      state.nodes = removeNodes(state.nodes, [node.id]);
      state.selectedId = '';
      state.dirty = true;
      render();
    });
    actions.append(remove);
    dom.inspector.append(actions);
    groupInspectorSections();
  }

  /**
   * 把分段标题变成可折叠的 <details>（U04）：从标题开始，到下一个标题或
   * 底部动作区为止，都收进同一个折叠块。动作按钮留在外面，收起时也能删除。
   */
  function groupInspectorSections() {
    const headings = [...dom.inspector.children].filter((el) => el.classList?.contains('wf-section'));
    for (const heading of headings) {
      if (!heading.isConnected) continue;
      const details = document.createElement('details');
      details.className = 'wf-inspector-section';
      details.open = true;
      const summary = document.createElement('summary');
      summary.className = 'wf-section';
      summary.textContent = heading.textContent;
      heading.replaceWith(details);
      details.append(summary);
      let sibling = details.nextSibling;
      while (sibling) {
        if (sibling.nodeType === 1
          && (sibling.classList?.contains('wf-section') || sibling.classList?.contains('wf-actions'))) break;
        const next = sibling.nextSibling;
        details.append(sibling);
        sibling = next;
      }
    }
  }

  function renderTemplatePanel() {
    dom.inspector.append(h('h3', '', state.current?.id ? t('模板设置') : t('新建模板')));

    dom.inspector.append(field(t('名称'), textInput(state.current.name, (value) => {
      state.current.name = value;
      markDirty();
    })));

    dom.inspector.append(field(t('说明'), textArea(state.current.description, (value) => {
      state.current.description = value;
      markDirty();
    }, 2)));

    dom.inspector.append(field(
      t('整体目标'),
      textArea(state.current.promptTemplate, (value) => {
        state.current.promptTemplate = value;
        markDirty();
      }, 3),
      t('任务说明之外的整体背景，会交给每个执行者对齐方向。'),
    ));

    /* 执行默认值 */
    const defaults = state.current.defaults || (state.current.defaults = {});
    const section = h('div', 'wf-section');
    section.append(h('h3', '', t('执行默认值')));
    // 有任务图的模板启动时固定按图执行：这条限制写在设置里，别让用户以为
    // 改了默认模式就能生效。
    section.append(h('p', 'wf-hint', t('这个模板有任务图：启动时固定按图执行（lead 模式），默认模式不生效。')));

    const harnessBox = h('div');
    const orderedHarnesses = [...state.harnesses]
      .sort((a, b) => Number(Boolean(b.detected)) - Number(Boolean(a.detected)));
    for (const item of orderedHarnesses) {
      const label = h('label', 'wf-checkline');
      const box = h('input');
      box.type = 'checkbox';
      box.checked = (defaults.harnesses || []).includes(item.id);
      box.addEventListener('change', () => {
        const set = new Set(defaults.harnesses || []);
        if (box.checked) set.add(item.id);
        else set.delete(item.id);
        defaults.harnesses = [...set];
        markDirty();
      });
      label.append(box, h('span', '', harnessLabel(item)));
      harnessBox.append(label);
    }
    section.append(field(t('默认 Harness'), harnessBox, t('模板启动时默认用这些；运行时可以临时改。')));

    const grid = h('div', 'wf-row');
    grid.append(field(t('轮数'), numberInput(defaults.rounds ?? 3, (value) => {
      defaults.rounds = Math.max(1, Math.min(12, value ?? 3));
      markDirty();
    }, { min: 1, max: 12 })));
    grid.append(field(t('单步超时（秒）'), numberInput(defaults.timeoutSec ?? 0, (value) => {
      defaults.timeoutSec = Math.max(0, Math.min(3600, value ?? 0));
      markDirty();
    }, { min: 0, max: 3600, step: 10 })));
    section.append(grid);

    const synth = h('label', 'wf-checkline');
    const synthBox = h('input');
    synthBox.type = 'checkbox';
    synthBox.checked = defaults.synthesize !== false;
    synthBox.addEventListener('change', () => {
      defaults.synthesize = synthBox.checked;
      markDirty();
    });
    synth.append(synthBox, h('span', '', t('结束后汇总')));
    section.append(synth);

    const budgetRow = h('div', 'wf-row');
    budgetRow.append(field(t('预算用尽时'), selectOf([
      { value: 'stop', label: t('停止') },
      { value: 'ask', label: t('等授权') },
      { value: 'degrade', label: t('降级继续') },
    ], defaults.budget?.policy || 'stop', (value) => {
      defaults.budget = { ...(defaults.budget || { limits: {} }), policy: value };
      markDirty();
    })));
    const minutes = defaults.budget?.limits?.maxDurationMs
      ? Math.round(defaults.budget.limits.maxDurationMs / 60000)
      : 0;
    budgetRow.append(field(t('最长运行（分钟）'), numberInput(minutes, (value) => {
      const next = Math.max(0, Math.min(1440, value ?? 0));
      const limits = { ...(defaults.budget?.limits || {}) };
      if (next > 0) limits.maxDurationMs = next * 60000;
      else delete limits.maxDurationMs;
      defaults.budget = next > 0 || Object.keys(limits).length || defaults.budget
        ? { policy: defaults.budget?.policy || 'stop', limits }
        : null;
      markDirty();
    }, { min: 0, max: 1440, step: 5 }), t('0 表示用全局设置。')));
    section.append(budgetRow);
    dom.inspector.append(section);

    /* 参数 */
    const paramSection = h('div', 'wf-section');
    paramSection.append(h('h3', '', t('启动参数')));
    const table = h('table', 'wf-params-table');
    const thead = h('thead');
    const headRow = h('tr');
    for (const label of [t('名称'), t('类型'), t('必填'), t('默认值'), '']) headRow.append(h('th', '', label));
    thead.append(headRow);
    table.append(thead);
    const tbody = h('tbody');
    (state.current.params || []).forEach((param, index) => {
      const row = h('tr');

      const nameCell = h('td');
      nameCell.append(textInput(param.name, (value) => {
        param.name = value;
        if (!param.label) param.label = value;
        markDirty();
      }, { placeholder: 'target', maxLength: 32 }));
      row.append(nameCell);

      const typeCell = h('td');
      typeCell.append(selectOf(
        ['string', 'number', 'boolean', 'enum'].map((value) => ({ value, label: value })),
        param.type || 'string',
        (value) => {
          param.type = value;
          if (value === 'enum' && !(param.options || []).length) param.options = [''];
          param.default = null;
          markDirty();
          renderInspector();
        },
      ));
      row.append(typeCell);

      const requiredCell = h('td');
      const required = h('input');
      required.type = 'checkbox';
      required.checked = param.required === true;
      required.addEventListener('change', () => {
        param.required = required.checked;
        markDirty();
      });
      requiredCell.append(required);
      row.append(requiredCell);

      const defaultCell = h('td');
      if (param.type === 'boolean') {
        defaultCell.append(selectOf([
          { value: '', label: '—' },
          { value: 'true', label: 'true' },
          { value: 'false', label: 'false' },
        ], param.default === true ? 'true' : (param.default === false ? 'false' : ''), (value) => {
          param.default = value === '' ? null : value === 'true';
          markDirty();
        }));
      } else if (param.type === 'enum') {
        defaultCell.append(selectOf(
          [{ value: '', label: '—' }, ...(param.options || []).map((value) => ({ value, label: value }))],
          param.default == null ? '' : String(param.default),
          (value) => {
            param.default = value === '' ? null : value;
            markDirty();
          },
        ));
      } else {
        defaultCell.append(textInput(param.default == null ? '' : param.default, (value) => {
          param.default = value === '' ? null : value;
          markDirty();
        }));
      }
      row.append(defaultCell);

      const actionCell = h('td');
      const remove = h('button', 'wf-param-row-remove', '×');
      remove.type = 'button';
      remove.title = t('删除参数');
      remove.addEventListener('click', () => {
        state.current.params.splice(index, 1);
        markDirty();
        renderInspector();
      });
      actionCell.append(remove);
      row.append(actionCell);
      tbody.append(row);

      if (param.type === 'enum') {
        const optionsRow = h('tr');
        const cell = h('td');
        cell.colSpan = 5;
        const optionsField = field(t('可选值（逗号分隔）'), textInput((param.options || []).join(','), (value) => {
          param.options = value.split(',').map((item) => item.trim()).filter(Boolean);
          markDirty();
        }));
        optionsField.style.marginBottom = '4px';
        cell.append(optionsField);
        optionsRow.append(cell);
        tbody.append(optionsRow);
      }
    });
    table.append(tbody);
    paramSection.append(table);

    const add = h('button', 'btn btn-quiet btn-compact', t('添加参数'));
    add.type = 'button';
    add.addEventListener('click', () => {
      const params = state.current.params || (state.current.params = []);
      let index = params.length + 1;
      while (params.some((item) => item.name === `p${index}`)) index += 1;
      params.push({
        name: `p${index}`,
        label: '',
        type: 'string',
        required: false,
        default: null,
        options: [],
        pattern: '',
        maxLength: 200,
      });
      markDirty();
      renderInspector();
    });
    paramSection.append(add);
    dom.inspector.append(paramSection);

    dom.inspector.append(h('p', 'wf-hint', t('保存后，带任务图的模板会按「主管模式」的现成图执行：不再请模型重新拆解。')));
  }

  /* ── 运行状态 ────────────────────────────────────────── */

  function worstState(tasks) {
    if (!tasks.length) return 'idle';
    if (tasks.every((task) => task.skipped === true)) return 'skipped';
    if (tasks.some((task) => task.status === 'FAILED' || task.status === 'TIMED_OUT')) return 'failed';
    if (tasks.some((task) => task.status === 'BLOCKED' || task.status === 'CANCELLED')) return 'blocked';
    if (tasks.some((task) => task.status === 'RUNNING')) return 'running';
    if (tasks.every((task) => task.status === 'COMPLETED')) return 'ok';
    return 'pending';
  }

  function computeStatus(nodes, run) {
    const tasks = new Map((run?.graph?.tasks || []).map((task) => [task.id, task]));
    const map = run?.graph?.nodeMap || {};
    const out = {};
    for (const node of nodes) {
      const ids = Array.isArray(map[node.id]) ? map[node.id] : (tasks.has(node.id) ? [node.id] : []);
      const list = ids.map((id) => tasks.get(id)).filter(Boolean);
      if (!list.length) {
        out[node.id] = { state: 'idle' };
        continue;
      }
      if (node.kind === 'verify') {
        const task = list[0];
        const last = Array.isArray(task.reviews) && task.reviews.length ? task.reviews.at(-1) : null;
        if (task.skipped === true) out[node.id] = { state: 'skipped' };
        else if (task.needsHuman === true) out[node.id] = { state: 'human' };
        else if (task.status === 'FAILED' || last?.status === 'REQUEST_CHANGES' || last?.status === 'REJECT') {
          out[node.id] = { state: 'failed' };
        } else if (last?.status === 'PASS') out[node.id] = { state: 'ok' };
        else if (last?.status === 'UNREVIEWED') out[node.id] = { state: 'blocked' };
        else if (task.status === 'RUNNING') out[node.id] = { state: 'running' };
        else if (task.status === 'BLOCKED' || task.status === 'CANCELLED') out[node.id] = { state: 'blocked' };
        else out[node.id] = { state: task.status === 'COMPLETED' ? 'ok' : 'pending' };
        continue;
      }
      if (node.kind === 'condition') {
        if (list.some((task) => task.status === 'RUNNING')) out[node.id] = { state: 'running' };
        else if (list.every((task) => TERMINAL.has(task.status))) {
          out[node.id] = { state: list.every((task) => task.skipped === true) ? 'skipped' : 'ok' };
        } else out[node.id] = { state: 'pending' };
        continue;
      }
      out[node.id] = list.some((task) => task.needsHuman === true)
        ? { state: 'human' }
        : { state: worstState(list) };
    }
    return out;
  }

  function startPolling(runId) {
    stopPolling();
    const tick = async () => {
      try {
        const data = await request(`/api/runs/${runId}`);
        state.run = data.run;
        state.status = computeStatus(state.nodes, data.run);
        if (!state.dragging) renderCanvas();
        renderFooter();
        if (TERMINAL.has(data.run.state)) {
          stopPolling();
          await loadTemplates();
        }
      } catch (error) {
        stopPolling();
        // 服务端的错误文本始终是中文，不随界面语言变；用文本判断「运行被清理」
        // 比拿本地的「找不到」文案去比更可靠。
        if (!String(error.message || '').includes('找不到')) notify(error.message, 'error');
      }
    };
    tick();
    state.runTimer = window.setInterval(tick, 1400);
  }

  function stopPolling() {
    if (state.runTimer) window.clearInterval(state.runTimer);
    state.runTimer = 0;
  }

  function renderFooter() {
    const run = state.run;
    dom.runState.className = 'wf-run-state';
    if (!run) {
      dom.runState.textContent = state.current?.id ? t('未运行') : t('保存后才能运行');
    } else {
      const tasks = run.graph?.tasks || [];
      const failed = tasks.filter((task) => task.status === 'FAILED' || task.status === 'BLOCKED').length;
      dom.runState.textContent = `${run.id} · ${t(RUN_STATE_TEXT[run.state] || run.state)}`
        + (failed ? ` · ${t('{n} 个节点未成功', { n: failed })}` : '');
      if (run.state === 'RUNNING' || run.state === 'QUEUED' || run.state === 'PENDING') {
        dom.runState.classList.add('is-running');
      } else if (failed) dom.runState.classList.add('is-failed');
      else dom.runState.classList.add('is-ok');
    }
    const node = nodeById(state.selectedId);
    const mapped = node && run
      ? (run.graph?.nodeMap?.[node.id] || (node.kind === 'agent' ? [node.id] : []))
      : [];
    // 条件跳过的节点不能单独重跑：那等于绕过条件。要跑就重跑条件的上游。
    const skippedNode = node ? nodeStatus(node).state === 'skipped' : false;
    dom.rerun.hidden = !(node && run && TERMINAL.has(run.state) && mapped.length && !skippedNode
      && (node.kind === 'agent' || node.kind === 'verify'));
    dom.rerun.disabled = state.rerunning;
    dom.locate.hidden = !(run && (run.graph?.tasks || [])
      .some((task) => task.status === 'FAILED' || task.status === 'BLOCKED'));
  }

  function locateFailed() {
    for (const wanted of ['failed', 'blocked']) {
      for (const node of state.nodes) {
        if (state.status[node.id]?.state === wanted) {
          state.selectedId = node.id;
          state.selectedEdge = null;
          render();
          centerNode(node);
          return;
        }
      }
    }
    notify(t('这次运行没有失败的节点。'));
  }

  async function rerunSelected() {
    const node = nodeById(state.selectedId);
    const run = state.run;
    if (!node || !run) return;
    const mapped = run.graph?.nodeMap?.[node.id] || (node.kind === 'agent' ? [node.id] : []);
    if (!mapped.length) {
      notify(t('这个节点没有对应的任务，不能单独重跑。'), 'error');
      return;
    }
    const taskId = mapped[0];
    const label = node.kind === 'verify' ? t('重跑被验证的任务') : t('重跑节点');
    const ok = await askConfirm({
      title: label,
      message: t('{label}「{name}」以及它下游的所有节点？', { label, name: node.title || node.id }),
      detail: t('下游会重新执行，可能重复写入文件；已完成的上游会直接复用。'),
      confirmLabel: label,
      danger: true,
    });
    if (!ok) return;
    state.rerunning = true;
    renderFooter();
    try {
      const data = await request(`/api/runs/${run.id}/tasks/${encodeURIComponent(taskId)}/rerun`, {
        method: 'POST',
        body: {},
      });
      state.run = data.run;
      state.runId = data.run.id;
      state.status = computeStatus(state.nodes, data.run);
      renderCanvas();
      renderFooter();
      startPolling(data.run.id);
    } catch (error) {
      notify(error.message, 'error');
    } finally {
      state.rerunning = false;
      renderFooter();
    }
  }

  /* ── 保存与运行 ──────────────────────────────────────── */

  async function save({ silent = false } = {}) {
    if (!state.current) return false;
    if (!String(state.current.name || '').trim()) {
      notify(t('模板需要一个名字'), 'error');
      return false;
    }
    const problems = validateDraft(state.nodes);
    if (problems.length) {
      state.problems = problems;
      renderProblems();
      notify(t(problems[0].message), 'error');
      return false;
    }
    const payload = {
      name: state.current.name,
      description: state.current.description || '',
      params: state.current.params || [],
      defaults: state.current.defaults || {},
      promptTemplate: state.current.promptTemplate || '',
      graph: { tasks: nodesToTasks(state.nodes) },
    };
    try {
      const data = state.current.id
        ? await request(`/api/workflows/${state.current.id}`, { method: 'PATCH', body: payload })
        : await request('/api/workflows', { method: 'POST', body: payload });
      state.current = data.workflow;
      state.dirty = false;
      state.problems = [];
      await loadTemplates();
      render();
      if (!silent) notify(t('已保存'));
      return true;
    } catch (error) {
      notify(error.message, 'error');
      return false;
    }
  }

  function askParams(params) {
    return new Promise((resolve) => {
      const dialog = h('dialog', 'sheet wf-param-dialog');
      const inner = h('div', 'sheet-inner');
      const head = h('header', 'sheet-head');
      const headText = h('div', 'sheet-head-text');
      headText.append(h('h2', '', t('运行参数')));
      headText.append(h('p', 'sheet-sub', t('这些值会替换模板里的 {{参数名}}。')));
      head.append(headText);
      const closeBtn = h('button', 'icon-btn', '×');
      closeBtn.type = 'button';
      closeBtn.setAttribute('aria-label', t('取消'));
      closeBtn.addEventListener('click', () => dialog.close());
      head.append(closeBtn);
      inner.append(head);

      const body = h('div', 'sheet-body');
      const controls = new Map();
      for (const param of params) {
        let control;
        if (param.type === 'boolean') {
          control = h('input');
          control.type = 'checkbox';
          control.checked = param.default === true;
        } else if (param.type === 'enum') {
          control = selectOf(
            [{ value: '', label: '—' }, ...(param.options || []).map((value) => ({ value, label: value }))],
            param.default == null ? '' : String(param.default),
            () => {},
          );
        } else if (param.type === 'number') {
          control = h('input');
          control.type = 'number';
          control.value = param.default == null ? '' : String(param.default);
        } else {
          control = h('input');
          control.type = 'text';
          control.value = param.default == null ? '' : String(param.default);
          control.spellcheck = false;
        }
        controls.set(param, control);
        body.append(field(param.label || param.name, control, param.required ? t('必填') : ''));
      }
      inner.append(body);

      const foot = h('footer', 'sheet-foot');
      let result = null;
      const cancel = h('button', 'btn btn-quiet', t('取消'));
      cancel.type = 'button';
      cancel.addEventListener('click', () => {
        result = null;
        dialog.close();
      });
      const start = h('button', 'btn btn-primary', t('开始运行'));
      start.type = 'button';
      start.addEventListener('click', () => {
        const values = {};
        for (const [param, control] of controls) {
          if (param.type === 'boolean') values[param.name] = control.checked;
          else if (control.value !== '') values[param.name] = control.value;
        }
        result = values;
        dialog.close();
      });
      foot.append(cancel, start);
      inner.append(foot);
      dialog.append(inner);
      dialog.addEventListener('close', () => {
        dialog.remove();
        resolve(result);
      });
      document.body.append(dialog);
      dialog.showModal();
    });
  }

  /* ── 运行预演（C04-1） ───────────────────────────────── */

  function closePreview() {
    if (typeof dom.previewDialog?.close === 'function') dom.previewDialog.close();
    else dom.previewDialog?.removeAttribute('open');
  }

  function previewProblems(data) {
    const list = document.createElement('ul');
    list.className = 'wf-preview-list';
    const problems = Array.isArray(data?.problems) && data.problems.length
      ? data.problems
      : [t('原因未知')];
    for (const problem of problems) {
      const li = document.createElement('li');
      li.textContent = problem;
      list.append(li);
    }
    return list;
  }

  function renderPreview(data) {
    // 预演失败时「去运行」置灰：那份计划启动必然失败，别让人再点一次。
    if (dom.previewRun) dom.previewRun.disabled = !data?.ok;
    if (!data?.ok) {
      dom.previewSub.textContent = t('预演失败：这份流程现在不能启动');
      dom.previewBody.replaceChildren(previewProblems(data));
      dom.previewNote.textContent = data?.code ? String(data.code) : '';
      return;
    }

    const view = planView(data.plan);
    const { summary } = view;
    dom.previewSub.textContent = t('{n} 个任务 · {c} 个条件 · {j} 个汇合', {
      n: summary.total, c: summary.conditional, j: summary.joins,
    });
    const frag = document.createDocumentFragment();
    const facts = document.createElement('ul');
    facts.className = 'wf-preview-facts';
    const fact = (label, value) => {
      const li = document.createElement('li');
      const strong = document.createElement('span');
      strong.textContent = `${label}：`;
      li.append(strong, document.createTextNode(value));
      facts.append(li);
    };
    // 有任务图时启动固定按图执行（lead）；这一条由服务端计划给出，不是猜的。
    fact(t('模式'), summary.mode === 'lead' ? t('按任务图执行（lead 模式）') : (summary.mode || t('未指定')));
    if (summary.harnessIds.length) fact(t('候选执行者'), summary.harnessIds.join('、'));
    if (summary.autoAssigned) {
      fact(t('自动分配'), t('{n} 个任务没有指定执行者，由编排层在候选里分配', { n: summary.autoAssigned }));
    }
    if (summary.cwd) fact(t('工作目录'), summary.cwd);
    if (summary.projectId) fact(t('项目'), summary.projectId);
    fact(t('预算'), summary.budget ? t('已设置') : t('不限'));
    const sandbox = summary.sandbox;
    if (sandbox) {
      // 「用户选了什么」与「本机实际能做到什么」分开说：required 也只是要求，
      // 界面不能因为用户选了 required 就显示成「已隔离」。
      fact(t('实际隔离'), sandbox.ok === false
        ? t('要求隔离但本机做不到：{reason}', { reason: sandbox.reason || t('未知原因') })
        : sandbox.mode === 'enforced'
          ? t('已隔离（{mechanism}）', { mechanism: sandbox.mechanism || 'sandbox' })
          : t('未隔离'));
      if (sandbox.mode === 'enforced') {
        fact(t('读取范围'), sandbox.readScope === 'unrestricted' ? t('读取不受限') : t('读取受限'));
      }
    }
    frag.append(facts);

    const list = document.createElement('ul');
    list.className = 'wf-preview-list';
    for (const task of view.tasks) {
      const li = document.createElement('li');
      const badge = document.createElement('span');
      badge.className = 'wf-preview-kind';
      badge.textContent = task.autoAssign ? t('自动分配') : task.harness;
      const title = document.createElement('strong');
      title.textContent = task.title || task.id;
      const meta = document.createElement('span');
      meta.className = 'wf-preview-meta';
      const bits = [];
      if (task.dependencies.length) bits.push(t('依赖 {list}', { list: task.dependencies.join('、') }));
      if (task.join) {
        const join = joinView(task.join);
        bits.push(t('汇合：{label}', { label: t(join.label) + (join.count ? ` ${join.count}` : '') }));
      }
      if (task.when) {
        bits.push(t('条件：{ref} {op} {value}', {
          ref: task.when.ref, op: task.when.op, value: task.when.value,
        }));
      }
      meta.textContent = bits.join(' · ');
      li.append(badge, title, meta);
      list.append(li);
    }
    frag.append(list);
    dom.previewBody.replaceChildren(frag);
    const notes = [t('条件分支的真实走向要等上游输出后才能确定；这里只标出可能路径。')];
    if (summary.subflows) notes.push(t('子工作流已展开为普通任务。'));
    dom.previewNote.textContent = notes.join(' ');
  }

  async function openPreview() {
    const problems = validateDraft(state.nodes);
    if (problems.length) {
      state.problems = problems;
      renderProblems();
      notify(t(problems[0].message), 'error');
      return;
    }
    // 预览与运行一样要参数：子工作流的必填参数、参数联动都在同一处校验。
    const templateParams = state.current?.params || [];
    let values = {};
    if (templateParams.length) {
      const asked = await askParams(templateParams);
      if (asked === null) return;
      values = asked;
    }
    let data = null;
    try {
      data = await request('/api/workflows/preview', {
        method: 'POST',
        body: {
          // 已保存过的模板带上 id：子工作流自引用与模板名才说得准。
          templateId: state.current?.id || '',
          design: {
            name: state.current?.name || '',
            description: state.current?.description || '',
            defaults: state.current?.defaults || {},
            params: templateParams,
            graph: { tasks: nodesToTasks(state.nodes) },
          },
          params: values,
        },
      });
    } catch (error) {
      notify(error.message, 'error');
      return;
    }
    renderPreview(data);
    if (typeof dom.previewDialog?.showModal === 'function') dom.previewDialog.showModal();
    else dom.previewDialog?.setAttribute('open', '');
  }

  async function runTemplate() {
    if (state.dirty || !state.current?.id) {
      const wasDirty = state.dirty;
      const ok = await save({ silent: true });
      if (!ok) return;
      // 运行前会先保存：必须说出来，否则用户不知道实际跑的是刚保存的版本。
      if (wasDirty) notify(t('已保存当前修改，正在启动'));
    }
    if (!state.current?.id) return;
    const params = state.current.params || [];
    let values = {};
    if (params.length) {
      const asked = await askParams(params);
      if (asked === null) return;
      values = asked;
    }
    try {
      const data = await request(`/api/workflows/${state.current.id}/run`, {
        method: 'POST',
        body: { params: values },
      });
      state.run = data.run;
      state.runId = data.run.id;
      state.status = computeStatus(state.nodes, data.run);
      state.selectedEdge = null;
      renderCanvas();
      renderFooter();
      startPolling(data.run.id);
    } catch (error) {
      notify(error.message, 'error');
    }
  }

  async function removeTemplate() {
    if (!state.current?.id) {
      if (!(await confirmDiscard(t('当前修改还没保存，清空会丢失。')))) return;
      newDraft();
      return;
    }
    const okDelete = await askConfirm({
      title: t('删除模板'),
      message: t('删除模板「{name}」？', { name: state.current.name }),
      detail: t('模板删除后不可恢复；已有的运行记录与产物会保留。'),
      confirmLabel: t('删除模板'),
      danger: true,
    });
    if (!okDelete) return;
    try {
      await request(`/api/workflows/${state.current.id}`, { method: 'DELETE' });
      state.current = null;
      state.dirty = false;
      await loadTemplates();
      if (state.templates.length) await selectTemplate(state.templates[0].id);
      else newDraft();
      notify(t('已删除'));
    } catch (error) {
      notify(error.message, 'error');
    }
  }

  /* ── 问题列表 ────────────────────────────────────────── */

  function renderProblems() {
    const problems = state.problems;
    dom.problems.replaceChildren();
    dom.problems.hidden = !problems.length;
    if (!problems.length) return;
    for (const item of problems.slice(0, 8)) {
      const line = h('p');
      if (item.nodeId) {
        const button = h('button', '', t(item.message));
        button.type = 'button';
        button.addEventListener('click', () => {
          state.selectedId = item.nodeId;
          state.selectedEdge = null;
          render();
          const node = nodeById(item.nodeId);
          if (node) {
            centerNode(node);
            // 点错误直接进属性面板：定位到节点后再多一步点击没有意义。
            focusInspector();
          }
        });
        line.append(button);
      } else {
        line.append(h('span', '', item.message));
      }
      dom.problems.append(line);
    }
  }

  /* ── 顶部按钮 ────────────────────────────────────────── */

  // 调色板文案在渲染时取 t()。编辑器是在 boot 设定语言之前构造的，
  // 若在模块初始化时就把按钮拼好，英文界面会一直留着中文节点类型。
  function renderAddButtons() {
    dom.add.replaceChildren();
    for (const kind of KIND_ORDER) {
      const button = h('button', 'btn btn-quiet btn-compact', t(KINDS[kind].label));
      button.type = 'button';
      button.title = t(KINDS[kind].hint);
      button.addEventListener('click', () => {
        const node = createNode(kind);
        node.id = nextNodeId(state.nodes);
        node.title = `${t(KINDS[kind].label)} ${state.nodes.length + 1}`;
        // 新节点放在视口中心附近，避免落在已有节点正下方看不见。
        const rect = dom.canvas.getBoundingClientRect();
        node.position = {
          x: Math.round((rect.width / 2 - state.pan.x) / state.zoom - NODE_W / 2),
          y: Math.round((rect.height / 2 - state.pan.y) / state.zoom - 30) + state.nodes.length * 8,
        };
        pushHistory();
        state.nodes = [...state.nodes, node];
        state.selectedId = node.id;
        state.selectedEdge = null;
        state.dirty = true;
        render();
      });
      dom.add.append(button);
    }
  }

  dom.newBtn.addEventListener('click', () => {
    confirmDiscard(t('当前修改还没保存，新建会丢失。'))
      .then((ok) => { if (ok) newDraft(); })
      .catch((error) => notify(error.message, 'error'));
  });
  dom.examplesBtn?.addEventListener('click', openExamples);
  dom.exampleClose?.addEventListener('click', closeExamples);
  dom.save.addEventListener('click', () => save());
  // 节点搜索（U04）：实时高亮；Enter 选中并居中第一个匹配，Escape 清空。
  dom.search?.addEventListener('input', () => searchNodes(dom.search.value));
  dom.search?.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      dom.search.value = '';
      searchNodes('');
      return;
    }
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const [firstId] = searchNodes(dom.search.value);
    if (!firstId) return;
    state.selectedId = firstId;
    state.selectedEdge = null;
    render();
    centerNode(nodeById(firstId));
    dom.nodes.querySelector(`[data-id="${firstId}"]`)?.focus();
  });

  // 小地图（U04）：点哪儿画布就移到哪儿；stopPropagation 防止触发画布平移。
  dom.minimap?.addEventListener('pointerdown', (event) => {
    if (!state.minimap) return;
    event.preventDefault();
    event.stopPropagation();
    const box = dom.minimap.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const px = ((event.clientX - box.left) / box.width) * 160;
    const py = ((event.clientY - box.top) / box.height) * 110;
    const {
      minX, minY, scale, ox, oy,
    } = state.minimap;
    const worldX = minX + (px - ox) / scale;
    const worldY = minY + (py - oy) / scale;
    const rect = dom.canvas.getBoundingClientRect();
    state.pan = {
      x: rect.width / 2 - worldX * state.zoom,
      y: rect.height / 2 - worldY * state.zoom,
    };
    applyTransform();
  });
  dom.preview?.addEventListener('click', () => {
    openPreview().catch((error) => notify(error.message, 'error'));
  });
  dom.previewCancel?.addEventListener('click', closePreview);
  dom.closePreview?.addEventListener('click', closePreview);
  dom.previewRun?.addEventListener('click', () => {
    closePreview();
    runTemplate();
  });
  dom.del.addEventListener('click', removeTemplate);
  dom.run.addEventListener('click', runTemplate);
  dom.close?.addEventListener('click', () => close());
  dom.locate.addEventListener('click', locateFailed);
  dom.rerun.addEventListener('click', rerunSelected);
  dom.layout.addEventListener('click', () => {
    pushHistory();
    state.nodes = autoLayout(state.nodes);
    state.dirty = true;
    render();
    fitView();
  });
  dom.zoomIn.addEventListener('click', () => zoomBy(1.15));
  dom.zoomOut.addEventListener('click', () => zoomBy(1 / 1.15));
  dom.fit.addEventListener('click', fitView);
  // 网格步长：背景点阵与吸附一起换档，已经摆好的节点不动。
  dom.grid?.addEventListener('change', () => {
    state.grid = normalizeGrid(dom.grid.value);
    try {
      window.localStorage.setItem(GRID_KEY, String(state.grid));
    } catch {
      // 隐私模式写不进去：本次会话仍然生效。
    }
    applyGrid();
  });
  applyGrid();

  // 画布：空白处拖动平移；点空白取消选择。
  dom.canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    if (event.target.closest('.wf-node') || event.target.closest('.wf-edge-hit')) return;
    const start = { x: event.clientX, y: event.clientY };
    const origin = { ...state.pan };
    let moved = false;
    dom.canvas.classList.add('is-panning');
    const cleanup = () => dom.canvas.classList.remove('is-panning');
    beginPointerGesture({
      moveTarget: window,
      keyTarget: window,
      captureTarget: dom.canvas,
      onMove: (ev) => {
        const dx = ev.clientX - start.x;
        const dy = ev.clientY - start.y;
        if (!moved && Math.abs(dx) + Math.abs(dy) < 3) return;
        moved = true;
        state.pan = { x: origin.x + dx, y: origin.y + dy };
        applyTransform();
      },
      onEnd: () => {
        cleanup();
        if (!moved) {
          state.selectedId = '';
          state.selectedEdge = null;
          state.multi = new Set();
          render();
        }
      },
      onCancel: () => {
        cleanup();
        // 被打断的平移回到按下时的位置：停在半路会让人以为画布自己动了。
        state.pan = { ...origin };
        applyTransform();
      },
    });
  });

  dom.canvas.addEventListener('keydown', async (event) => {
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName)) return;
    const mod = event.ctrlKey || event.metaKey;
    // 撤销/重做（C04-2）：输入框里交给浏览器的原生撤销，不在这里抢。
    if (mod && event.key.toLowerCase() === 'z') {
      event.preventDefault();
      if (event.shiftKey) redo();
      else undo();
      return;
    }
    if (mod && event.key.toLowerCase() === 'y') {
      event.preventDefault();
      redo();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      state.keyboardConnect = null;
      state.selectedId = '';
      state.selectedEdge = null;
      state.multi = new Set();
      render();
      return;
    }
    if (event.key === 'Enter' && state.selectedId) {
      event.preventDefault();
      focusInspector();
      return;
    }
    if (event.key.startsWith('Arrow') && state.selectedId) {
      event.preventDefault();
      moveSelection(event.key);
      return;
    }
    if (event.key !== 'Delete' && event.key !== 'Backspace') return;
    const targets = state.multi.size > 1
      ? [...state.multi]
      : (state.selectedId ? [state.selectedId] : []);
    if (targets.length) {
      event.preventDefault();
      const ok = await askConfirm({
        title: targets.length > 1 ? t('删除选中的节点') : t('删除节点'),
        message: targets.length > 1
          ? t('删除选中的 {n} 个节点？', { n: targets.length })
          : t('删除节点「{name}」？', { name: nodeById(targets[0])?.title || targets[0] }),
        detail: t('与它们相连的线会一起删除；产物与运行记录不会回滚。'),
        confirmLabel: targets.length > 1 ? t('删除 {n} 个节点', { n: targets.length }) : t('删除节点'),
        danger: true,
      });
      if (!ok) return;
      pushHistory();
      state.nodes = removeNodes(state.nodes, targets);
      state.selectedId = '';
      state.multi = new Set();
      state.dirty = true;
      render();
    } else if (state.selectedEdge) {
      event.preventDefault();
      pushHistory();
      state.nodes = disconnect(state.nodes, state.selectedEdge.from, state.selectedEdge.to).nodes;
      state.selectedEdge = null;
      state.dirty = true;
      render();
    }
  });

  // 属性面板的编辑也要能撤销：聚焦时先压一次栈（一次编辑会话一条）。
  dom.inspector?.addEventListener('focusin', (event) => {
    if (!event.target.matches('input, textarea, select')) return;
    pushHistory();
  });

  return {
    open,
    close,
    suspend,
    // UI-01：外层离开守卫用这四个回答「有没有改动、要不要保存、放弃怎么恢复」。
    isDirty: () => state.dirty,
    saveNow: () => save({ silent: true }),
    discard: async () => {
      state.dirty = false;
      if (state.current?.id) await selectTemplate(state.current.id);
      else newDraft();
    },
    describeDirty: () => t('你修改了工作流画布或设置，离开后这些修改会丢失。'),
  };
}
