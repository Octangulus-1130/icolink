/* eslint-disable max-lines-per-function -- 检查器面板 DOM 装配与渲染集中一处。 */
/**
 * 节点检查器 / 抽屉（批次 1a）：懒加载节点详情，支持概要、输出、原始输出、
 * 产物、上下文、复核与发现、失败诊断与审批/预算入口。
 *
 * 明细按需读取 GET /api/runs/:runId（含 outputs/context）、可选 knowledge；
 * 原始输出复用现有 raw 查看器，全文复用 output viewer。缓存最近 3 个节点，
 * 过期在途响应按序号丢弃；不使用未授权路径或正文。
 */

import { t } from '../../i18n.js';
import { elem } from '../dom.js';
import { explainFailure } from '../../diagnostics.js';

const TABS = ['overview', 'output', 'raw', 'artifacts', 'context', 'reviews'];
const TAB_LABEL = {
  overview: '概要',
  output: '输出',
  raw: '原始输出',
  artifacts: '产物',
  context: '上下文',
  reviews: '复核',
};
const MAX_CACHE = 3;

export function createNodeInspector({
  host,
  request,
  errorText = (error) => String(error?.message || error || ''),
  rawViewer = null,
  outputViewer = null,
  onTabChange = () => {},
  onClose = () => {},
  onLocateStep = () => {},
  onBudget = () => {},
} = {}) {
  const root = elem('aside', 'node-inspector');
  root.id = 'node-inspector';
  root.hidden = true;
  root.setAttribute('aria-label', t('节点检查器'));

  const header = elem('header', 'inspector-head');
  const titleBox = elem('div', 'inspector-title-box');
  const title = elem('h3', 'inspector-title');
  title.id = 'inspector-title';
  const subtitle = elem('p', 'inspector-sub field-note');
  titleBox.append(title, subtitle);
  const closeBtn = elem('button', 'icon-btn', '×');
  closeBtn.id = 'inspector-close';
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', t('关闭检查器'));
  closeBtn.title = t('关闭检查器');
  header.append(titleBox, closeBtn);

  const tablist = elem('div', 'inspector-tabs');
  tablist.setAttribute('role', 'tablist');
  tablist.setAttribute('aria-label', t('检查器页签'));
  const tabButtons = new Map();
  for (const tab of TABS) {
    const button = elem('button', 'inspector-tab', t(TAB_LABEL[tab]));
    button.type = 'button';
    button.id = `inspector-tab-${tab}`;
    button.dataset.tab = tab;
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-controls', 'inspector-panel');
    button.setAttribute('aria-selected', String(tab === 'overview'));
    button.tabIndex = tab === 'overview' ? 0 : -1;
    button.addEventListener('click', () => setTab(tab));
    button.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
      event.preventDefault();
      const index = TABS.indexOf(currentTab);
      const next = TABS[(index + (event.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length];
      setTab(next);
      tabButtons.get(next)?.focus();
    });
    tabButtons.set(tab, button);
    tablist.append(button);
  }
  const panel = elem('div', 'inspector-panel');
  panel.id = 'inspector-panel';
  panel.setAttribute('role', 'tabpanel');
  panel.tabIndex = 0;
  root.append(header, tablist, panel);
  host.append(root);

  let current = null; // { runId, nodeId, node, graphView }
  let lastFocus = null;
  let detailVersion = 0;
  let renderKey = '';
  let currentTab = 'overview';
  let detail = null; // { outputs, steps, knowledge, loading, error }
  let loadSeq = 0;
  const cache = new Map();

  function setTab(tab) {
    if (!TABS.includes(tab) || tab === currentTab) {
      render();
      return;
    }
    currentTab = tab;
    onTabChange(tab);
    for (const [key, button] of tabButtons) {
      const active = key === tab;
      button.setAttribute('aria-selected', String(active));
      button.tabIndex = active ? 0 : -1;
    }
    render();
  }

  function nodeKey(runId, nodeId) {
    return `${runId}:${nodeId}`;
  }

  function detailSig(node) {
    if (!node) return '';
    return JSON.stringify([
      node.stepId || '',
      (node.stepIds || []).join(','),
      node.attempts || 0,
      node.status || '',
      node.reviews?.count || 0,
      node.reviews?.status || '',
      node.reviews?.issueCount || 0,
      Array.isArray(node.findings) ? node.findings.length : 0,
      node.artifacts?.count || 0,
      node.error || '',
      node.durationMs || 0,
    ]);
  }

  function isTerminalStatus(status) {
    return ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED', 'SKIPPED'].includes(String(status || ''));
  }

  function roleLabel(role) {
    const map = {
      lead: '规划',
      worker: '执行',
      member: '参与',
      maker: '执行角色',
      checker: '复核角色',
      verifier: '验证角色',
      synthesizer: '汇总角色',
    };
    return role && map[role] ? t(map[role]) : role || '';
  }

  function nodeSteps() {
    const steps = Array.isArray(detail?.steps) ? detail.steps : [];
    const ids = new Set(current?.node?.stepIds || []);
    if (current?.node?.stepId) ids.add(current.node.stepId);
    return steps.filter(
      (step) => ids.has(step?.id) || (current?.node?.taskId && step?.taskId === current.node.taskId),
    );
  }

  function currentStep() {
    const steps = nodeSteps();
    if (!steps.length) return null;
    const wanted = current?.node?.stepId;
    return steps.find((step) => step.id === wanted) || steps[steps.length - 1];
  }

  async function loadDetail(sig = detailSig(current?.node)) {
    if (!current) return;
    const seq = (loadSeq += 1);
    const { runId, nodeId } = current;
    const key = nodeKey(runId, nodeId);
    detailVersion += 1;
    detail = { loading: true, error: '', outputs: {}, steps: [], knowledge: [] };
    render(true);
    try {
      const data = await request(`/api/runs/${encodeURIComponent(runId)}`);
      if (seq !== loadSeq) return;
      const run = data?.run || {};
      let knowledge = [];
      try {
        const k = await request(`/api/runs/${encodeURIComponent(runId)}/knowledge`);
        if (seq !== loadSeq) return;
        knowledge = Array.isArray(k?.knowledge?.entries) ? k.knowledge.entries : [];
      } catch {
        /* 没有知识记录（404）不影响检查器 */
      }
      detailVersion += 1;
      detail = {
        usable: true,
        loading: false,
        error: '',
        sig,
        outputs: data?.outputs || {},
        thinking: data?.thinkingOutputs || {},
        steps: Array.isArray(run.steps) ? run.steps : [],
        knowledge,
      };
      const cacheKey = `${key}:${sig}`;
      cache.delete(cacheKey);
      cache.set(cacheKey, detail);
      while (cache.size > MAX_CACHE) {
        const oldest = cache.keys().next().value;
        cache.delete(oldest);
      }
      if (current?.runId === runId && current?.nodeId === nodeId) render(true);
    } catch (error) {
      if (seq !== loadSeq) return;
      detailVersion += 1;
      detail = {
        loading: false,
        error: errorText(error) || t('加载失败'),
        outputs: {},
        steps: [],
        knowledge: [],
      };
      render(true);
    }
  }

  function section(titleText, ...children) {
    const box = elem('section', 'inspector-section');
    if (titleText) box.append(elem('h4', 'inspector-section-title', t(titleText)));
    box.append(...children);
    return box;
  }

  function kv(rows) {
    const dl = elem('dl', 'inspector-kv');
    for (const [label, value] of rows) {
      if (value === '' || value === null || value === undefined) continue;
      dl.append(elem('dt', null, t(label)), elem('dd', null, String(value)));
    }
    return dl;
  }

  function statusLabel(status) {
    const map = {
      PENDING: '待启动',
      QUEUED: '排队中',
      RUNNING: '运行中',
      RETRYING: '重试中',
      COMPLETED: '已完成',
      FAILED: '失败',
      TIMED_OUT: '超时',
      CANCELLED: '已停止',
      BLOCKED: '阻塞',
      SKIPPED: '已跳过',
    };
    return t(map[String(status || '').toUpperCase()] || status || '');
  }

  const VERDICT_LABEL = {
    PASS: '通过',
    REQUEST_CHANGES: '需修改',
    REJECT: '拒绝',
    UNREVIEWED: '未复核',
  };
  const SEVERITY_LABEL = { high: '高', medium: '中', low: '低' };

  function verdictLabel(value) {
    const key = String(value || '').toUpperCase();
    return key ? t(VERDICT_LABEL[key] || '复核') : '';
  }

  function severityLabel(value) {
    const key = String(value || '').toLowerCase();
    return key && SEVERITY_LABEL[key] ? t(SEVERITY_LABEL[key]) : '';
  }

  function renderOverview() {
    const node = current.node;
    const step = currentStep();
    const rows = [
      ['尝试次数', Number(node.attempts) > 1 ? node.attempts : ''],
      [
        '耗时',
        node.durationMs !== null && node.durationMs !== undefined && Number.isFinite(Number(node.durationMs))
          ? t('{n} 毫秒', { n: node.durationMs })
          : '',
      ],
    ];
    const visibleRows = rows.filter(([, value]) => value !== '' && value !== null && value !== undefined);
    const children = [];
    if (visibleRows.length) children.push(kv(visibleRows));
    if (node.needsHuman) {
      children.push(elem('p', 'inspector-alert', t('需要人工处理')));
    }
    if (node.approval?.pending) {
      const approval = elem('div', 'inspector-action');
      approval.append(elem('p', null, t('等待批准')));
      const locate = elem('button', 'btn btn-quiet btn-sm', t('定位到对话'));
      locate.type = 'button';
      locate.id = 'inspector-locate-btn';
      locate.addEventListener('click', () => onLocateStep(node.stepId || ''));
      approval.append(locate);
      children.push(approval);
    }
    if (current.graphView?.budget?.paused) {
      const budget = elem('div', 'inspector-action');
      budget.append(elem('p', null, t('预算已暂停')));
      const button = elem('button', 'btn btn-quiet btn-sm', t('打开预算授权'));
      button.type = 'button';
      button.id = 'inspector-budget-btn';
      button.addEventListener('click', () => onBudget());
      budget.append(button);
      children.push(budget);
    }
    const tech = elem('details', 'inspector-tech');
    tech.append(
      elem('summary', null, t('技术信息')),
      kv([
        ['节点 ID', node.id],
        ['任务 ID', node.taskId || ''],
        ['对应步骤', node.stepId || ''],
        ['步骤历史', (node.stepIds || []).length > 1 ? (node.stepIds || []).join(' → ') : ''],
      ]),
    );
    children.push(tech);
    if (step?.label) children.push(elem('p', 'inspector-caption', step.label));
    return section('', ...children);
  }

  function renderOutput() {
    const step = currentStep();
    const stepId = current.node.stepId || step?.id || '';
    const output = stepId ? detail?.outputs?.[stepId] || '' : '';
    const think = stepId ? detail?.thinking?.[stepId] || '' : '';
    const tools = elem('div', 'inspector-toolbar');
    if (stepId && rawViewer) {
      const rawBtn = elem('button', 'btn btn-quiet btn-sm', t('查看原始输出'));
      rawBtn.type = 'button';
      rawBtn.id = 'inspector-open-raw';
      rawBtn.addEventListener('click', () =>
        rawViewer.open(current.runId, step || { id: stepId, label: current.node.title }),
      );
      tools.append(rawBtn);
    }
    if (stepId && outputViewer) {
      const fullBtn = elem('button', 'btn btn-quiet btn-sm', t('查看全文'));
      fullBtn.type = 'button';
      fullBtn.id = 'inspector-open-full';
      fullBtn.addEventListener('click', () =>
        outputViewer.open(current.runId, step || { id: stepId, label: current.node.title }),
      );
      tools.append(fullBtn);
    }
    const children = [];
    if (tools.childElementCount) children.push(tools);
    if (!stepId) {
      children.push(elem('p', 'field-note', t('节点尚未开始。')));
    } else if (!output && !think) {
      children.push(elem('p', 'field-note', t('还没有输出。')));
    } else {
      if (think) {
        const details = elem('details', 'inspector-think');
        details.append(elem('summary', null, t('思考过程')));
        const pre = elem('pre', 'inspector-pre');
        pre.textContent = think;
        details.append(pre);
        children.push(details);
      }
      if (output) {
        const pre = elem('pre', 'inspector-pre inspector-output');
        pre.id = 'inspector-output-text';
        pre.textContent = output;
        children.push(pre);
      }
    }
    return section('输出', ...children);
  }

  function renderRaw() {
    const step = currentStep();
    const stepId = current.node.stepId || step?.id || '';
    const children = [];
    if (!stepId) {
      children.push(elem('p', 'field-note', t('该节点还没有可查看的原始输出。')));
      return section('', ...children);
    }
    const rawBtn = elem('button', 'btn btn-quiet btn-sm', t('打开原始输出与 stderr'));
    rawBtn.type = 'button';
    rawBtn.id = 'inspector-raw-tab-open';
    rawBtn.addEventListener('click', () =>
      rawViewer?.open(current.runId, step || { id: stepId, label: current.node.title }),
    );
    children.push(rawBtn);
    return section('', ...children);
  }

  function renderArtifacts() {
    const items = Array.isArray(current.node.artifacts?.items) ? current.node.artifacts.items : [];
    const count = Number(current.node.artifacts?.count) || items.length;
    const children = [];
    if (!items.length) {
      children.push(elem('p', 'field-note', t('暂无产物。')));
    } else {
      const list = elem('ul', 'inspector-list');
      for (const path of items) list.append(elem('li', null, path));
      children.push(list);
      if (count > items.length) {
        children.push(
          elem(
            'p',
            'field-note',
            t('共 {n} 个产物，仅显示前 {shown} 个。', { n: count, shown: items.length }),
          ),
        );
      }
    }
    return section('产物', ...children);
  }

  function renderContext() {
    const step = currentStep();
    const children = [];
    const context = step?.context;
    if (context && typeof context === 'object') {
      const pre = elem('pre', 'inspector-pre');
      pre.id = 'inspector-context-text';
      let text = '';
      try {
        text = JSON.stringify(context, null, 2);
      } catch {
        text = '';
      }
      pre.textContent = text.length > 8000 ? `${text.slice(0, 8000)}\n…` : text;
      children.push(elem('p', 'field-note', t('上下文记录')));
      children.push(pre);
    } else {
      children.push(elem('p', 'field-note', t('没有上下文记录。')));
    }
    if (detail?.knowledge?.length) {
      const related = detail.knowledge.filter(
        (entry) =>
          entry &&
          (entry.taskId === current.node.taskId ||
            entry.taskId === current.node.id ||
            (current.node.stepIds || []).includes(entry.stepId)),
      );
      if (related.length) {
        const list = elem('ul', 'inspector-list');
        for (const entry of related.slice(0, 6)) {
          const text = String(entry.content || '').slice(0, 240);
          list.append(elem('li', null, `${entry.kind || entry.type || 'entry'}: ${text}`));
        }
        children.push(elem('h4', 'inspector-section-title', t('交接条目')), list);
      }
    }
    return section('上下文', ...children);
  }

  function renderReviews() {
    const node = current.node;
    const reviews = node.reviews || {};
    const findings = Array.isArray(node.findings) ? node.findings : [];
    const children = [];
    if (!reviews.count && !findings.length) {
      children.push(elem('p', 'field-note', t('暂无复核记录。')));
    } else {
      children.push(
        kv([
          ['复核次数', reviews.count || 0],
          ['最近结论', verdictLabel(reviews.status) || '—'],
          ['问题数', reviews.issueCount || 0],
          ['复核摘要', reviews.summary || ''],
        ]),
      );
      if (findings.length) {
        const list = elem('ul', 'inspector-list inspector-findings');
        for (const item of findings) {
          const li = elem('li', null);
          const source = item.source === 'knowledge' ? t('知识') : item.source === 'review' ? t('复核') : '';
          const severity = severityLabel(item.severity);
          const badgeText = [source, severity].filter(Boolean).join(' · ');
          const badge = elem('span', 'finding-badge', badgeText);
          li.append(badge, elem('span', null, item.text || ''));
          list.append(li);
        }
        children.push(elem('h4', 'inspector-section-title', t('发现')), list);
      }
      if (reviews.verdicts?.length) {
        children.push(
          elem(
            'p',
            'field-note',
            t('复核历史结论：{list}', {
              list: reviews.verdicts.map((item) => verdictLabel(item) || item).join(' → '),
            }),
          ),
        );
      }
    }
    const failed = node.status === 'FAILED' || node.status === 'TIMED_OUT';
    if (failed || node.error) {
      const info = explainFailure(currentStep()?.failure || null, node.error || '');
      children.push(
        elem('h4', 'inspector-section-title', t('失败诊断与下一步')),
        kv([
          ['分类', info.title || ''],
          ['原因', info.summary || ''],
          ['下一步', info.help || ''],
        ]),
      );
    }
    return section('', ...children);
  }

  function render(force = false) {
    if (!current) {
      root.hidden = true;
      renderKey = '';
      return;
    }
    root.hidden = false;
    const key = JSON.stringify([
      current.runId,
      current.nodeId,
      currentTab,
      current.node,
      detailVersion,
      detail?.loading === true,
      detail?.usable === true,
      detail?.error || '',
    ]);
    if (!force && key === renderKey) return;
    renderKey = key;
    title.textContent = current.node.title || current.node.id;
    subtitle.textContent = [
      current.node.harnessId,
      roleLabel(current.node.role),
      statusLabel(current.node.status),
    ]
      .filter(Boolean)
      .join(' · ');
    panel.setAttribute('aria-labelledby', `inspector-tab-${currentTab}`);
    panel.replaceChildren();
    if (!detail || (detail.loading && !detail.usable)) {
      panel.append(elem('p', 'field-note inspector-loading', t('正在加载节点明细…')));
    } else if (detail.error && !detail.usable) {
      const box = elem('div', 'inspector-error');
      box.append(elem('p', null, t('无法加载节点明细：{reason}', { reason: detail.error })));
      const retry = elem('button', 'btn btn-quiet btn-sm', t('重试'));
      retry.type = 'button';
      retry.addEventListener('click', () => {
        detail = null;
        loadDetail();
      });
      box.append(retry);
      panel.append(box);
    } else if (currentTab === 'overview') {
      panel.append(renderOverview());
    } else if (currentTab === 'output') {
      panel.append(renderOutput());
    } else if (currentTab === 'raw') {
      panel.append(renderRaw());
    } else if (currentTab === 'artifacts') {
      panel.append(renderArtifacts());
    } else if (currentTab === 'context') {
      panel.append(renderContext());
    } else {
      panel.append(renderReviews());
    }
  }

  function open({ runId, node, graphView, tab = 'overview' }) {
    if (!runId || !node) return;
    const changed = current?.runId !== runId || current?.nodeId !== node.id;
    if (!current) lastFocus = document.activeElement;
    if (!changed && detail?.loading) {
      current = { ...current, node, graphView: graphView || current.graphView };
      render();
      return;
    }
    current = { runId, nodeId: node.id, node, graphView };
    currentTab = TABS.includes(tab) ? tab : 'overview';
    for (const [key, button] of tabButtons) {
      const active = key === currentTab;
      button.setAttribute('aria-selected', String(active));
      button.tabIndex = active ? 0 : -1;
    }
    const sig = detailSig(node);
    const cached = cache.get(`${nodeKey(runId, node.id)}:${sig}`);
    if (changed) {
      loadSeq += 1;
      detail = null;
    }
    if (cached && cached.sig === sig && isTerminalStatus(node.status)) {
      detail = cached;
      render();
      return;
    }
    if (!changed && detail?.usable && detail.sig === sig) {
      render();
      return;
    }
    detail = null;
    loadDetail(sig);
    render();
  }

  function updateNode(node, graphView) {
    if (!current || !node || node.id !== current.nodeId) return;
    const before = detailSig(current.node);
    const after = detailSig(node);
    current = { ...current, node, graphView: graphView || current.graphView };
    if (before !== after) {
      detail = null;
      loadSeq += 1;
      loadDetail(after);
      return;
    }
    render();
  }

  function close() {
    if (!current) return;
    current = null;
    detail = null;
    renderKey = '';
    loadSeq += 1;
    root.hidden = true;
    const target = lastFocus;
    lastFocus = null;
    if (target && typeof target.focus === 'function' && document.contains(target)) target.focus();
    onClose();
  }

  function clear() {
    current = null;
    detail = null;
    renderKey = '';
    loadSeq += 1;
    cache.clear();
    root.hidden = true;
  }

  closeBtn.addEventListener('click', () => close());
  root.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }
    if (event.key !== 'Tab') return;
    // 抽屉焦点陷阱：Tab / Shift+Tab 在检查器内循环。
    const focusables = [
      ...root.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'),
    ].filter((el) => !el.hidden && !el.disabled && el.getClientRects().length > 0);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });
  root.hidden = true;

  return {
    root,
    open,
    updateNode,
    close,
    clear,
    setTab,
    isOpen: () => Boolean(current),
    getNodeId: () => current?.nodeId || null,
    getRunId: () => current?.runId || null,
  };
}
