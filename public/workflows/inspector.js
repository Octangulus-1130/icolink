/* icolink · 节点检查器（属性面板）
   选中一个节点时右侧那一片：说明卡 + 按节点类型展开的字段。
   这里只管「长什么样、改哪个字段」，保存、撤销、删除仍由编辑器实例负责。

   迁移说明：函数体从 workflows.js 原样搬来，闭包依赖改成调用时传入的 ctx。 */

import { t } from '../i18n.js';
import { explainNode } from '../node-explain.js';
import {
  JOIN_MODES,
  KINDS,
  REVIEW_INDEPENDENCE,
  disconnect,
  removeNodes,
  reviewIndependenceLabel,
} from '../workflow-model.js';
import {
  field,
  h,
  harnessLabel,
  linesOf,
  listToText,
  numberInput,
  selectOf,
  textArea,
  textInput,
} from './fields.js';
import { renderTemplatePanel as renderTemplatePanelView } from './template-panel.js';

export const OP_TEXT = {
  contains: '包含',
  notContains: '不包含',
  equals: '等于',
  matches: '匹配',
};

/** 节点说明卡（UI-05）：先讲「它会怎么走」，再给参数，不让人从字段反推语义。 */
function renderNodeExplain(ctx, node) {
  const { nodeById } = ctx;
  const upstream = (node.dependencies || []).map((id) => nodeById(id)).filter(Boolean);
  const info = explainNode(node, { upstream });
  if (!info) return null;
  const box = h('div', 'wf-explain');
  box.append(h('strong', '', t('这个节点做什么')));
  const say = (text, cls = '') => box.append(h('p', cls, text));

  if (info.code === 'condition') {
    if (info.params.value) {
      say(
        t('当「{source}」的输出{op}「{value}」时，走「成立」一侧；否则走「不成立」一侧。', {
          source: info.params.source || t('上游任务'),
          op: t(OP_TEXT[info.params.op] || info.params.op),
          value: info.params.value,
        }),
      );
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

function markPrimary(element) {
  element.classList.add('wf-primary-field');
  return element;
}

function renderNodePanel(ctx, node) {
  const { inspector, updateNode, removeNode } = ctx;

  inspector.append(h('h3', '', `${t(KINDS[node.kind]?.label || '任务')} · ${node.id}`));
  const explain = renderNodeExplain(ctx, node);
  if (explain) inspector.append(explain);
  const section = (title) => inspector.append(h('h4', 'wf-section', t(title)));
  inspector.append(
    markPrimary(
      field(
        t('标题'),
        textInput(node.title, (value) => updateNode({ title: value })),
      ),
    ),
  );

  renderContentSections(ctx, node);
  renderExecutionSections(ctx, node, section);

  const actions = h('div', 'wf-actions');
  const remove = h('button', 'btn btn-danger', t('删除节点'));
  remove.type = 'button';
  remove.addEventListener('click', () => removeNode(node));
  actions.append(remove);
  inspector.append(actions);
}

/** 内容类节点：执行说明 / 条件 / 汇合 / 子流程。 */
function renderContentSections(ctx, node) {
  const { inspector, templates, currentTemplateId, updateNode, nodeById } = ctx;

  if (node.kind === 'agent') {
    inspector.append(
      markPrimary(
        field(
          t('任务说明'),
          textArea(node.description, (value) => updateNode({ description: value }), 7),
        ),
      ),
    );
  }
  if (node.kind === 'trigger') {
    renderTriggerProperties(ctx, node);
    return;
  }

  if (node.kind === 'condition') {
    inspector.append(
      markPrimary(
        field(
          t('判断方式'),
          selectOf(
            Object.entries(OP_TEXT).map(([value, label]) => ({ value, label: t(label) })),
            node.condition?.op || 'contains',
            (value) =>
              updateNode({ condition: { ...(node.condition || {}), op: value } }, { rerender: true }),
          ),
        ),
      ),
    );
    inspector.append(
      markPrimary(
        field(
          t('匹配内容'),
          textInput(
            node.condition?.value || '',
            (input) => updateNode({ condition: { ...(node.condition || {}), value: input } }),
            { placeholder: t('要匹配的文字') },
          ),
        ),
      ),
    );
    const source = nodeById(node.dependencies?.[0]);
    inspector.append(
      h(
        'p',
        'wf-hint',
        source
          ? t('检查的任务：{name}', { name: source.title || source.id })
          : t('还没有连接上游任务：从上游任务拉一条线到这个节点。'),
      ),
    );
  }

  if (node.kind === 'join') {
    inspector.append(
      markPrimary(
        field(
          t('汇合方式'),
          selectOf(
            Object.entries(JOIN_MODES).map(([value, meta]) => ({ value, label: t(meta.label) })),
            node.joinMode || 'all',
            (value) =>
              updateNode(
                {
                  joinMode: value,
                  joinCount: value === 'quorum' ? Math.max(2, node.joinCount || 2) : 0,
                },
                { rerender: true },
              ),
          ),
        ),
      ),
    );
    if (node.joinMode === 'quorum') {
      inspector.append(
        field(
          t('需要几条成功'),
          numberInput(
            node.joinCount || 2,
            (value) =>
              updateNode({
                joinCount: value == null ? 2 : Math.max(1, Math.min(32, value)),
              }),
            { min: 1, max: 32 },
          ),
        ),
      );
    }
    const ups = (node.dependencies || []).map((id) => nodeById(id)).filter(Boolean);
    inspector.append(
      h(
        'p',
        'wf-hint',
        ups.length
          ? t('汇合的上游：{list}', { list: ups.map((item) => item.title || item.id).join('、') })
          : t('还没有上游：从至少两个任务各拉一条线到这个节点。'),
      ),
    );
  }

  if (node.kind === 'subflow') {
    const options = [{ label: t('选择模板'), value: '' }];
    for (const item of templates) {
      if (currentTemplateId && item.id === currentTemplateId) continue;
      options.push({ label: item.name || item.id, value: item.id });
    }
    // 引用的模板被删了：仍然显示出来，别静默把选择改成空。
    if (node.templateId && !options.some((item) => item.value === node.templateId)) {
      options.push({ label: `${node.templateId}${t('（不存在）')}`, value: node.templateId });
    }
    inspector.append(
      markPrimary(
        field(
          t('引用的模板'),
          selectOf(options, node.templateId || '', (value) =>
            updateNode({ templateId: value }, { rerender: true }),
          ),
        ),
      ),
    );
  }
}

/** 节点级复核独立性：未显式设置时跟随模板默认；显式设置（含选回默认值）优先。 */
function independenceField(ctx, node, updateNode) {
  const templateIndependence = ctx.currentTemplate?.reviewPolicy?.independence || 'different-harness';
  const explicit = node.reviewPolicy?.independenceExplicit === true;
  const own = REVIEW_INDEPENDENCE.includes(node.reviewPolicy?.independence)
    ? node.reviewPolicy.independence
    : 'different-harness';
  const options = [
    {
      value: '',
      label: t('跟随模板（{value}）', {
        value: t(reviewIndependenceLabel(templateIndependence)),
      }),
    },
    ...REVIEW_INDEPENDENCE.map((value) => ({ value, label: t(reviewIndependenceLabel(value)) })),
  ];
  return field(
    t('复核独立性'),
    selectOf(options, explicit ? own : '', (value) => {
      const nextPolicy = { ...(node.reviewPolicy || {}) };
      if (value && REVIEW_INDEPENDENCE.includes(value)) {
        nextPolicy.independence = value;
        nextPolicy.independenceExplicit = true;
      } else {
        nextPolicy.independence = templateIndependence;
        nextPolicy.independenceExplicit = false;
      }
      updateNode({ reviewPolicy: nextPolicy }, { rerender: true });
    }),
    t('未显式设置时跟随模板的复核策略；节点显式选择优先。'),
  );
}

/** 执行与产物类节点：输入输出、超时重试、复核、产物清单。 */
function renderExecutionSections(ctx, node, section) {
  const { inspector, updateNode, harnessOptions } = ctx;

  if (node.kind === 'input' || node.kind === 'output') {
    section('文件');
    inspector.append(
      markPrimary(
        field(
          t('文件'),
          textArea(listToText(node.files), (value) => updateNode({ files: linesOf(value) }), 5),
        ),
      ),
    );
  }

  if (node.kind === 'agent' || node.kind === 'verify') {
    section('执行');
    inspector.append(
      markPrimary(
        field(
          node.kind === 'verify' ? t('验证者') : t('执行者'),
          selectOf(harnessOptions(node.assignedHarness), node.assignedHarness || '', (value) =>
            updateNode({ assignedHarness: value || null }, { rerender: true }),
          ),
        ),
      ),
    );
  }

  if (node.kind === 'agent') {
    section('重试与复核');
    inspector.append(
      field(
        t('最多尝试次数'),
        numberInput(
          node.retryPolicy?.maxAttempts ?? 2,
          (value) =>
            updateNode({
              retryPolicy: {
                ...(node.retryPolicy || {}),
                maxAttempts: value == null ? 1 : Math.max(1, Math.min(5, value)),
              },
            }),
          { min: 1, max: 5 },
        ),
      ),
    );
    inspector.append(
      field(
        t('备用执行者'),
        selectOf(
          harnessOptions(node.retryPolicy?.fallbackHarness),
          node.retryPolicy?.fallbackHarness || '',
          (value) =>
            updateNode(
              {
                retryPolicy: { ...(node.retryPolicy || {}), fallbackHarness: value || null },
              },
              { rerender: true },
            ),
        ),
      ),
    );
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
    inspector.append(safeLabel);
  }

  if (node.kind === 'agent' || node.kind === 'verify') {
    if (node.kind === 'verify') section('重试与复核');
    inspector.append(
      field(
        node.kind === 'verify' ? t('最多返工次数') : t('复核返工次数'),
        numberInput(
          node.reviewPolicy?.maxRevisions ?? 1,
          (value) =>
            updateNode({
              reviewPolicy: {
                ...(node.reviewPolicy || {}),
                maxRevisions: Math.max(0, Math.min(3, value ?? 0)),
              },
            }),
          { min: 0, max: 3 },
        ),
      ),
    );
    inspector.append(independenceField(ctx, node, updateNode));
  }

  if (node.kind === 'agent') {
    section('输入与产物');
    inspector.append(
      field(
        t('必须产出的文件'),
        textArea(
          listToText(node.expectedOutput),
          (value) => updateNode({ expectedOutput: linesOf(value) }),
          3,
        ),
      ),
    );
    inspector.append(
      field(
        t('需要读取的文件'),
        textArea(
          listToText(node.inputArtifacts),
          (value) => updateNode({ inputArtifacts: linesOf(value) }),
          3,
        ),
      ),
    );
  }

  renderConditionHints(ctx, node);
}

/** 触发器节点（Phase F3）：模板编辑器里查看与最小编辑类型/启用/间隔/路径。 */
function renderTriggerProperties(ctx, node) {
  const { inspector, updateNode } = ctx;
  const trigger = node.trigger && typeof node.trigger === 'object' ? node.trigger : { type: 'manual' };
  const patch = (next, rerender = false) =>
    updateNode(
      {
        trigger: {
          ...trigger,
          ...next,
          permissions: {
            ...(trigger.permissions || {}),
            ...(next.permissions || {}),
            fullAccess: false,
          },
        },
      },
      { rerender },
    );
  inspector.append(h('h4', 'wf-section', t('触发器')));
  const typeSelect = selectOf(
    [
      { value: 'manual', label: t('仅手动') },
      { value: 'schedule', label: t('定时') },
      { value: 'file', label: t('文件变化') },
      { value: 'webhook', label: t('外部事件') },
      { value: 'runComplete', label: t('运行完成') },
      { value: 'mcp', label: t('MCP 调用') },
      { value: 'github', label: t('GitHub（未启用）') },
    ],
    trigger.type || 'manual',
    (value) => patch({ type: value }, true),
  );
  for (const option of typeSelect.options) if (option.value === 'github') option.disabled = true;
  inspector.append(field(t('触发方式'), typeSelect));
  if (trigger.type === 'schedule') {
    inspector.append(
      field(
        t('定时间隔（秒）'),
        numberInput(
          trigger.schedule?.everySec ?? 900,
          (value) => patch({ schedule: { ...(trigger.schedule || {}), everySec: value } }),
          {
            min: 60,
            max: 604800,
            step: 60,
          },
        ),
      ),
    );
  }
  if (trigger.type === 'file') {
    inspector.append(
      field(
        t('监听路径'),
        textArea(
          listToText(trigger.files?.paths || []),
          (value) => patch({ files: { ...(trigger.files || {}), paths: linesOf(value) } }),
          3,
        ),
      ),
    );
  }
  if (trigger.type === 'webhook') {
    inspector.append(h('p', 'wf-hint', t('口令只能在自动化总览配置且不回显；草稿与模板不保存口令。')));
  }
  const enabled = h('input');
  enabled.type = 'checkbox';
  enabled.checked = trigger.enabled === true;
  enabled.addEventListener('change', () => patch({ enabled: enabled.checked }));
  inspector.append(field(t('启用'), enabled));
  inspector.append(h('p', 'wf-hint', t('自动化禁止完全访问权限；沙箱只继承全局或更严格。')));
}

/** 分支条件与直接执行条件：两条只读提示，不参与字段编辑。 */
function renderConditionHints(ctx, node) {
  const { inspector, nodeById } = ctx;

  if (node.branch) {
    const cond = nodeById(node.branch.ref);
    inspector.append(
      h(
        'p',
        'wf-hint',
        t('条件分支：走「{side}」一侧（条件节点「{name}」）。', {
          side: t(node.branch.matches ? '成立' : '不成立'),
          name: cond?.title || node.branch.ref,
        }),
      ),
    );
  }
  if (node.when) {
    inspector.append(
      h(
        'p',
        'wf-hint',
        t('这个任务带有直接执行条件（{ref} {op}「{value}」）。', {
          ref: node.when.ref,
          op: t(OP_TEXT[node.when.op] || node.when.op),
          value: node.when.value,
        }),
      ),
    );
  }
}

/**
 * 右侧面板的编排：有选中连线就画连线面板，选中节点就画节点表单，
 * 否则画模板设置。状态仍由编辑器实例持有，这里只读写传入的 state 与动作。
 */
export function createInspectorPanel(ctx) {
  const { dom, state, nodeById, pushHistory, markDirty, render, renderNodes, drawEdges } = ctx;

  /** 检查器模块拿到的能力：面板只读快照、只调这一组动作。 */
  const inspectorCtx = {
    inspector: dom.inspector,
    get multiSize() {
      return state.multi.size;
    },
    get templates() {
      return state.templates;
    },
    get currentTemplateId() {
      return state.current?.id || '';
    },
    get currentTemplate() {
      return state.current || null;
    },
    updateNode,
    harnessOptions,
    nodeById,
    removeNode(node) {
      pushHistory();
      state.nodes = removeNodes(state.nodes, [node.id]);
      state.selectedId = '';
      state.multi.delete(node.id);
      state.dirty = true;
      render();
    },
  };

  // 「节点 / 模板」两级页签：'' 表示自动（有选中节点看节点，否则看模板）。
  let inspectorTab = '';
  let lastNodeId = '';

  /** 简化模式：只留标题/任务说明/执行者等主字段，其余收进“更多设置”折叠。 */
  function simplifyNodeBody(body) {
    const children = [...body.children];
    const primary = children.filter((el) => el.classList?.contains('wf-primary-field'));
    if (!primary.length) return false;
    const rest = children.filter((el) => !el.classList?.contains('wf-primary-field'));
    const details = h('details', 'wf-more-settings');
    const summary = h('summary', '', t('更多设置'));
    const wrap = h('div', 'wf-more-body');
    details.append(summary, wrap);
    for (const el of rest) wrap.append(el);
    body.replaceChildren(...primary, details);
    return true;
  }

  function renderInspector() {
    dom.inspector.replaceChildren();
    if (state.selectedEdge) {
      renderEdgePanel();
      return;
    }
    const node = nodeById(state.selectedId);
    // 选了另一个节点就回到「节点」页；没有选中时回到「模板」页。
    if (node && node.id !== lastNodeId) inspectorTab = 'node';
    if (!node) inspectorTab = '';
    lastNodeId = node?.id || '';
    const showNode = Boolean(node) && inspectorTab !== 'template';

    const nodeTabId = 'wf-inspector-tab-node';
    const templateTabId = 'wf-inspector-tab-template';
    const panelId = 'wf-inspector-body';
    const tabs = h('div', 'wf-inspector-tabs');
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', t('配置面板'));
    const nodeTab = h('button', showNode ? 'wf-inspector-tab is-active' : 'wf-inspector-tab', t('节点'));
    nodeTab.type = 'button';
    nodeTab.id = nodeTabId;
    nodeTab.setAttribute('role', 'tab');
    nodeTab.setAttribute('aria-selected', showNode ? 'true' : 'false');
    nodeTab.setAttribute('aria-controls', panelId);
    nodeTab.tabIndex = showNode ? 0 : -1;
    nodeTab.disabled = !node;
    if (!node) nodeTab.title = t('先在画布上选择一个节点');
    const templateTab = h('button', showNode ? 'wf-inspector-tab' : 'wf-inspector-tab is-active', t('模板'));
    templateTab.type = 'button';
    templateTab.id = templateTabId;
    templateTab.setAttribute('role', 'tab');
    templateTab.setAttribute('aria-selected', showNode ? 'false' : 'true');
    templateTab.setAttribute('aria-controls', panelId);
    templateTab.tabIndex = showNode ? -1 : 0;

    // 页签切换后旧按钮会被整块替换：重新聚焦新页签，键盘用户不会把焦点丢在 body。
    const chooseTab = (tab, focus = false) => {
      if (tab === 'node' && !node) return;
      if (inspectorTab !== tab) {
        inspectorTab = tab;
        renderInspector();
      }
      if (focus) dom.inspector.querySelector(`#${tab === 'node' ? nodeTabId : templateTabId}`)?.focus();
    };
    nodeTab.addEventListener('click', () => chooseTab('node'));
    templateTab.addEventListener('click', () => chooseTab('template'));
    // 与其他页签同一套键位（A-06）：方向键换页签、Home/End 跳到首尾。
    tabs.addEventListener('keydown', (event) => {
      if (!node || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const current = showNode ? 'node' : 'template';
      let next = current;
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        next = current === 'node' ? 'template' : 'node';
      } else if (event.key === 'Home') next = 'node';
      else next = 'template';
      chooseTab(next, true);
    });
    tabs.append(nodeTab, templateTab);

    const body = h('div', 'wf-inspector-body');
    body.id = panelId;
    body.setAttribute('role', 'tabpanel');
    body.setAttribute('aria-labelledby', showNode ? nodeTabId : templateTabId);
    dom.inspector.append(tabs, body);
    if (showNode) {
      renderNodePanel({ ...inspectorCtx, inspector: body }, node);
      if (state.advanced === true) groupInspectorSections(body);
      else if (!simplifyNodeBody(body)) groupInspectorSections(body);
    } else {
      renderTemplatePanelView({
        inspector: body,
        current: state.current,
        harnesses: state.harnesses,
        markDirty,
        renderInspector,
        request: ctx.request,
        errorText: ctx.errorText,
        confirmDiscard: ctx.confirmDiscard,
        onRestored: ctx.onTemplateRestored,
      });
    }
  }

  function renderEdgePanel() {
    const { from, to } = state.selectedEdge;
    const source = nodeById(from);
    const target = nodeById(to);
    dom.inspector.append(h('h3', '', t('连线')));
    dom.inspector.append(h('p', 'wf-hint', `${source?.title || from} → ${target?.title || to}`));
    const actions = h('div', 'wf-actions');
    const remove = h('button', 'btn btn-danger', t('删除连线'));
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
    const ordered = [...state.harnesses].sort(
      (a, b) => Number(Boolean(b.detected)) - Number(Boolean(a.detected)),
    );
    for (const item of ordered) {
      known.add(item.id);
      options.push({ label: harnessLabel(item), value: item.id });
    }
    // 模板里引用了这台机器没有的 Harness：仍然显示出来，否则下拉框会
    // 静默把它改成第一个，用户以为权限被改了。
    if (value && !known.has(value)) options.push({ label: `${value}${t('（未检测到）')}`, value });
    return options;
  }

  /**
   * 把分段标题变成可折叠的 <details>（U04）：从标题开始，到下一个标题或
   * 底部动作区为止，都收进同一个折叠块。动作按钮留在外面，收起时也能删除。
   */
  function groupInspectorSections(container) {
    const headings = [...container.children].filter((el) => el.classList?.contains('wf-section'));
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
        if (
          sibling.nodeType === 1 &&
          (sibling.classList?.contains('wf-section') || sibling.classList?.contains('wf-actions'))
        )
          break;
        const next = sibling.nextSibling;
        details.append(sibling);
        sibling = next;
      }
    }
  }

  return { renderInspector };
}
