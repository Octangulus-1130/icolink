/* eslint-disable max-lines, max-lines-per-function -- 检查器面板 DOM 装配与渲染集中一处。 */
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
import { findingStatusLabel, isOpenFindingStatus } from '../finding-status.js';
import { explainFailure } from '../../diagnostics.js';
import {
  STATUS_LABEL as BB_STATUS_LABEL,
  KIND_LABEL as BB_KIND_LABEL,
  blackboardKindsPresent,
  blackboardProblems,
  buildConflicts,
  filterBlackboardEntries,
  normalizeBlackboard,
} from '../blackboard-model.js';

const TABS = ['overview', 'output', 'raw', 'artifacts', 'context', 'reviews', 'blackboard'];
const TAB_LABEL = {
  overview: '概要',
  output: '输出',
  raw: '原始输出',
  artifacts: '产物',
  context: '上下文',
  reviews: '复核',
  blackboard: '黑板',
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
  onRerunNode = null,
  onResolveHuman = null,
  harnessName = (id) => id,
} = {}) {
  const root = elem('aside', 'node-inspector');
  root.id = 'node-inspector';
  root.hidden = true;
  root.setAttribute('aria-label', t('节点检查器'));

  // 桌面宽度下把画布让出一列给检查器，避免浮层盖住下游/汇总节点；
  // 窄屏由 CSS 回退为覆盖式全宽抽屉。
  function syncLayoutClass(open) {
    root.parentElement?.classList.toggle('has-node-inspector', open);
  }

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
      const visibleTabs = TABS.filter((tab) => !tabButtons.get(tab)?.hidden);
      const list = visibleTabs.length ? visibleTabs : TABS;
      const index = list.indexOf(currentTab);
      const next =
        list[(Math.max(0, index) + (event.key === 'ArrowRight' ? 1 : list.length - 1)) % list.length];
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
  const bbFilter = { kind: '', status: '', query: '' };
  const humanState = { busy: '', note: '', error: '' };
  const findingState = { busy: '', error: '', overrides: new Map() };

  async function runFindingAction(node, finding, action) {
    if (findingState.busy) return;
    const runId = current?.runId || '';
    const taskId = String(node?.taskId || node?.id || '');
    const findingId = String(finding?.id || '');
    if (!runId || !taskId || !findingId) return;
    findingState.busy = `${taskId}:${findingId}:${action}`;
    findingState.error = '';
    render(true);
    try {
      const data = await request(`/api/runs/${encodeURIComponent(runId)}/findings`, {
        method: 'POST',
        body: { taskId, findingId, action },
      });
      const rows = Array.isArray(data?.findings) ? data.findings : [];
      const updated = rows.find((row) => row.taskId === taskId && row.id === findingId);
      const status = updated?.status || (action === 'accept-risk' ? 'accepted-risk' : 'waived');
      findingState.overrides.set(`${taskId}:${findingId}`, status);
    } catch (error) {
      findingState.error = errorText(error) || t('操作失败');
    } finally {
      findingState.busy = '';
      render(true);
    }
  }

  async function runHumanAction(kind, node, action) {
    if (humanState.busy) return;
    const runId = current?.runId || '';
    if (!node || !runId) return;
    humanState.busy = kind;
    humanState.note = '';
    humanState.error = '';
    render(true);
    try {
      if (kind === 'rerun' && typeof onRerunNode === 'function') {
        await onRerunNode({ ...node, id: node.id, taskId: node.taskId || node.id }, { runId });
        humanState.note = t('已开始重新运行这一步。');
      } else if (kind === 'resolve' && typeof onResolveHuman === 'function') {
        await onResolveHuman({ ...node, id: node.id, taskId: node.taskId || node.id }, action, { runId });
        humanState.note = action === 'ignore' ? t('已忽略这条提醒。') : t('已标记为已处理。');
      }
    } catch (error) {
      humanState.error = errorText(error) || t('操作失败');
    } finally {
      humanState.busy = '';
      render(true);
    }
  }

  function knowledgeRaw() {
    return detail?.knowledge && typeof detail.knowledge === 'object' ? detail.knowledge : null;
  }

  function knowledgeEntries() {
    const raw = knowledgeRaw();
    if (Array.isArray(raw)) return raw;
    return Array.isArray(raw?.entries) ? raw.entries : [];
  }

  function blackboardHasData() {
    const normalized = normalizeBlackboard(knowledgeRaw());
    return normalized.entries.length > 0 || normalized.problems.length > 0;
  }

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
    detail = { loading: true, error: '', outputs: {}, steps: [], knowledge: null };
    render(true);
    try {
      const data = await request(`/api/runs/${encodeURIComponent(runId)}`);
      if (seq !== loadSeq) return;
      const run = data?.run || {};
      let knowledge = null;
      try {
        const k = await request(`/api/runs/${encodeURIComponent(runId)}/knowledge`);
        if (seq !== loadSeq) return;
        knowledge = k?.knowledge && typeof k.knowledge === 'object' ? k.knowledge : null;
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
        knowledge: null,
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

  // eslint-disable-next-line complexity -- 概要区按节点状态给出人工处置入口，分支集中一处。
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
    const usage = step?.usage && typeof step.usage === 'object' ? step.usage : null;
    if (usage) {
      const tokensKnown =
        usage.tokens !== null &&
        usage.tokens !== undefined &&
        usage.tokensSource !== 'unknown' &&
        Number.isFinite(Number(usage.tokens));
      const costKnown =
        usage.costUsd !== null &&
        usage.costUsd !== undefined &&
        usage.costSource !== 'unknown' &&
        Number.isFinite(Number(usage.costUsd));
      rows.push(
        [
          'Token 用量',
          tokensKnown
            ? `${Math.round(Number(usage.tokens)).toLocaleString('en-US')}${
                usage.tokensSource === 'estimated' ? t('（估算）') : t('（实测）')
              }`
            : t('未知'),
        ],
        [
          '费用',
          costKnown
            ? `$${Number(usage.costUsd).toFixed(4)}${
                usage.costSource === 'estimated' ? t('（估算）') : t('（实测）')
              }`
            : t('未知（API 未返回计价）'),
        ],
      );
    }
    const visibleRows = rows.filter(([, value]) => value !== '' && value !== null && value !== undefined);
    const children = [];
    if (visibleRows.length) children.push(kv(visibleRows));
    if (node.needsHuman) {
      const human = elem('div', 'inspector-human');
      human.dataset.nodeId = node.id || '';
      human.append(elem('p', 'inspector-alert', t('这一步没有顺利完成，需要你决定怎么继续。')));
      const reason = String(step?.error || node.error || '').trim();
      if (reason) human.append(elem('p', 'inspector-human-reason', reason.slice(0, 240)));
      const actions = elem('div', 'inspector-human-actions');
      if (typeof onRerunNode === 'function') {
        const rerun = elem(
          'button',
          'btn btn-primary btn-sm',
          humanState.busy === 'rerun' ? t('正在重新运行…') : t('重新运行这一步'),
        );
        rerun.type = 'button';
        rerun.id = 'inspector-human-rerun';
        rerun.disabled = Boolean(humanState.busy);
        rerun.setAttribute('aria-busy', String(humanState.busy === 'rerun'));
        rerun.addEventListener('click', () => void runHumanAction('rerun', node));
        actions.append(rerun);
      }
      if (typeof onResolveHuman === 'function') {
        const done = elem(
          'button',
          'btn btn-quiet btn-sm',
          humanState.busy === 'resolve' ? t('正在处理…') : t('标记已处理'),
        );
        done.type = 'button';
        done.id = 'inspector-human-resolve';
        done.disabled = Boolean(humanState.busy);
        done.addEventListener('click', () => void runHumanAction('resolve', node, 'acknowledge'));
        const ignore = elem('button', 'btn btn-quiet btn-sm', t('忽略'));
        ignore.type = 'button';
        ignore.id = 'inspector-human-ignore';
        ignore.disabled = Boolean(humanState.busy);
        ignore.addEventListener('click', () => void runHumanAction('resolve', node, 'ignore'));
        actions.append(done, ignore);
      }
      human.append(actions);
      if (humanState.note) {
        const note = elem('p', 'inspector-human-note', humanState.note);
        note.setAttribute('role', 'status');
        human.append(note);
      }
      if (humanState.error) {
        const err = elem('p', 'inspector-human-error', humanState.error);
        err.setAttribute('role', 'alert');
        human.append(err);
      }
      children.push(human);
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
    const assignmentReasons = Array.isArray(node.assignmentReasons) ? node.assignmentReasons : [];
    if (assignmentReasons.length) {
      const why = elem('div', 'inspector-decision');
      why.append(elem('p', 'inspector-decision-title', t('为什么选择这个执行者')));
      const list = elem('ul', 'inspector-reasons');
      for (const reason of assignmentReasons.slice(0, 6)) {
        list.append(elem('li', null, t(String(reason))));
      }
      why.append(list);
      children.push(why);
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

  const SLICE_SOURCE_LABEL = {
    task: '任务要求',
    directDeps: '直接依赖',
    handoffBrief: '交接摘要',
    materialIndex: '材料清单',
    artifacts: '产物清单',
    threadSlice: '话题上下文',
    previousReview: '复核意见',
    writeGuard: '写保护提示',
    overview: '整体目标与约束',
    expectedOutput: '预期产出',
    outputDigest: '输出摘要',
    rules: '验收标准与规则',
    commands: '命令约束',
    sources: '来源索引',
    source: '来源摘要',
    knowledge: '知识交接',
  };
  const SLICE_REASON_LABEL = {
    required: '必须保留',
    direct_dependency: '直接依赖',
    verification_priority: '验证条目优先',
    handoff: '相关交接',
    material_index: '材料索引（不含正文）',
    reference_only: '只给引用路径',
    budget_limited: '预算不足，已压缩',
    task_original: '任务原文',
    acceptance: '验收要求',
    deliverable_list: '产物清单',
    output_digest: '输出摘要',
    acceptance_rules: '验收标准/规则',
    command_constraints: '命令约束',
    source_index: '来源索引',
    source_digest: '每来源摘要',
    task_summary: '任务摘要',
    global_constraints: '整体约束',
    review_feedback: '复核意见',
    write_guard: '写保护',
    continuation: '续跑上下文',
    duplicate: '重复内容',
  };
  const SLICE_OMIT_LABEL = {
    missing: '未提供',
    role_independence: '保持复核独立性',
    budget_exhausted: '预算不足',
    count_limit: '超出条数上限',
  };
  const SLICE_ACTION_LABEL = {
    summary: '已压缩为摘要',
    truncate: '已截断',
    reference: '改为引用文件',
    dedupe: '重复内容已合并',
    drop: '未放入',
  };

  function sliceSourceLabel(source) {
    const key = String(source || '');
    if (key.startsWith('dep:')) return t('直接依赖');
    if (key.startsWith('source:')) return t('来源摘要');
    return t(SLICE_SOURCE_LABEL[key] || '其他上下文');
  }

  function renderContextSlice(slice) {
    const included = Array.isArray(slice.included) ? slice.included : [];
    const omitted = Array.isArray(slice.omitted) ? slice.omitted : [];
    const details = elem('details', 'context-slice-box');
    details.id = 'inspector-context-slice';
    const summary = elem('summary', 'context-slice-summary');
    summary.id = 'inspector-context-slice-summary';
    const countBits = [t('包含 {n} 项来源', { n: included.length })];
    if (omitted.length) countBits.push(t('省略 {m} 项', { m: omitted.length }));
    summary.textContent = `${t('这一步实际看到了什么')} · ${countBits.join(' · ')}`;
    details.append(summary);
    const body = elem('div', 'context-slice-body');
    const role = slice.role ? roleLabel(slice.role) : '';
    const metaBits = [];
    if (role) metaBits.push(t('角色：{role}', { role }));
    if (Number.isFinite(Number(slice.budgetChars))) {
      metaBits.push(t('预算 {n} 字', { n: Math.round(Number(slice.budgetChars)) }));
    }
    if (Number.isFinite(Number(slice.usedChars))) {
      metaBits.push(t('实际 {n} 字', { n: Math.round(Number(slice.usedChars)) }));
    }
    if (metaBits.length) body.append(elem('p', 'context-slice-meta', metaBits.join(' · ')));
    if (included.length) {
      body.append(elem('h4', 'inspector-section-title', t('看到的来源')));
      const list = elem('ul', 'context-slice-list context-slice-included');
      for (const item of included.slice(0, 16)) {
        const li = elem('li', null);
        li.dataset.sliceIncluded = String(item.source || '');
        const bits = [
          sliceSourceLabel(item.source),
          t(SLICE_REASON_LABEL[item.reason] || '其他'),
          item.action ? t(SLICE_ACTION_LABEL[item.action] || '其他') : '',
          t('{n} 字', { n: Math.max(0, Math.round(Number(item.chars) || 0)) }),
        ].filter(Boolean);
        li.textContent = bits.join(' · ');
        list.append(li);
      }
      body.append(list);
    }
    if (omitted.length) {
      body.append(elem('h4', 'inspector-section-title', t('省略的来源')));
      const list = elem('ul', 'context-slice-list context-slice-omitted');
      for (const item of omitted.slice(0, 16)) {
        const li = elem('li', null);
        li.dataset.sliceOmitted = String(item.source || '');
        li.textContent = `${sliceSourceLabel(item.source)} · ${t(SLICE_OMIT_LABEL[item.reason] || '已省略')}`;
        list.append(li);
      }
      body.append(list);
    }
    details.append(body);
    return details;
  }

  function renderContext() {
    const step = currentStep();
    const children = [];
    const context = step?.context;
    if (context && typeof context === 'object') {
      const slice = context.slice && typeof context.slice === 'object' ? context.slice : null;
      if (slice) {
        children.push(renderContextSlice(slice));
        const raw = elem('details', 'inspector-context-raw');
        raw.append(elem('summary', null, t('原始上下文记录')));
        const pre = elem('pre', 'inspector-pre');
        pre.id = 'inspector-context-text';
        let text = '';
        try {
          text = JSON.stringify(context, null, 2);
        } catch {
          text = '';
        }
        pre.textContent = text.length > 8000 ? `${text.slice(0, 8000)}\n…` : text;
        raw.append(pre);
        children.push(raw);
      } else {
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
      }
    } else {
      children.push(elem('p', 'field-note', t('没有上下文记录。')));
    }
    if (knowledgeEntries().length) {
      const related = knowledgeEntries().filter(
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
        const taskId = String(node.taskId || node.id || '');
        for (const item of findings) {
          const li = elem('li', 'inspector-finding-row');
          const itemId = String(item.id || '');
          const override = itemId ? findingState.overrides.get(`${taskId}:${itemId}`) : '';
          const status = override || String(item.status || '');
          if (itemId) li.dataset.findingId = itemId;
          if (status) li.dataset.findingStatus = status;
          const source = item.source === 'knowledge' ? t('知识') : item.source === 'review' ? t('复核') : '';
          const severity = severityLabel(item.severity);
          const statusText = findingStatusLabel(status);
          const badgeText = [source, severity, statusText].filter(Boolean).join(' · ');
          const badge = elem('span', 'finding-badge', badgeText);
          if (status) badge.dataset.status = status;
          li.append(badge, elem('span', 'finding-text', item.text || ''));
          if (
            item.source === 'review' &&
            itemId &&
            isOpenFindingStatus(status) &&
            typeof request === 'function'
          ) {
            const actions = elem('span', 'inspector-finding-actions');
            const waiveBtn = elem(
              'button',
              'btn btn-quiet btn-sm',
              findingState.busy === `${taskId}:${itemId}:waive` ? t('处理中…') : t('标记已处理'),
            );
            waiveBtn.type = 'button';
            waiveBtn.dataset.findingAction = 'waive';
            waiveBtn.disabled = Boolean(findingState.busy);
            waiveBtn.addEventListener('click', () => void runFindingAction(node, item, 'waive'));
            const riskBtn = elem(
              'button',
              'btn btn-quiet btn-sm',
              findingState.busy === `${taskId}:${itemId}:accept-risk` ? t('处理中…') : t('接受风险'),
            );
            riskBtn.type = 'button';
            riskBtn.dataset.findingAction = 'accept-risk';
            riskBtn.disabled = Boolean(findingState.busy);
            riskBtn.addEventListener('click', () => void runFindingAction(node, item, 'accept-risk'));
            actions.append(waiveBtn, riskBtn);
            li.append(actions);
          }
          list.append(li);
        }
        children.push(elem('h4', 'inspector-section-title', t('发现')), list);
        children.push(elem('p', 'field-note', t('人工标记只记录决定，不改写原复核记录。')));
        if (findingState.error) {
          const err = elem('p', 'inspector-finding-error', findingState.error);
          err.setAttribute('role', 'alert');
          children.push(err);
        }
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

  function renderBlackboard() {
    const raw = knowledgeRaw();
    const normalized = normalizeBlackboard(raw);
    const all = normalized.entries;
    const wrap = elem('div', 'bb-view');
    wrap.id = 'inspector-blackboard';
    if (!all.length && !normalized.problems.length) {
      wrap.append(elem('p', 'bb-empty', t('这次运行还没有黑板记录。')));
      return section('', wrap);
    }
    const problems = blackboardProblems(raw, normalized);
    if (problems.items.length) {
      const note = elem('div', 'bb-problems');
      note.setAttribute('role', 'status');
      for (const line of problems.items) note.append(elem('p', null, line));
      if (problems.truncated) note.append(elem('p', null, t('还有更多提示，已折叠。')));
      wrap.append(note);
    }
    const conflicts = buildConflicts(all);
    if (conflicts.length) {
      const box = elem('div', 'bb-conflicts');
      box.append(elem('h4', 'inspector-section-title', t('冲突')));
      for (const conflict of conflicts) {
        const row = elem('div', 'bb-conflict');
        row.dataset.state = conflict.state;
        row.dataset.conflictKey = conflict.key;
        row.append(elem('span', 'bb-conflict-state', conflict.stateLabel));
        row.append(
          elem(
            'span',
            null,
            `${conflict.left.id}（${conflict.left.kindLabel}） ↔ ${conflict.right.id}（${conflict.right.kindLabel}）`,
          ),
        );
        box.append(row);
      }
      wrap.append(box);
    }
    const toolbar = elem('div', 'bb-toolbar');
    const kindSel = elem('select', 'bb-filter-kind');
    kindSel.setAttribute('aria-label', t('按类型过滤'));
    kindSel.append(new Option(t('全部类型'), ''));
    const presentKinds = blackboardKindsPresent(all);
    for (const kind of presentKinds) {
      kindSel.append(new Option(t(BB_KIND_LABEL[kind] || kind), kind));
    }
    kindSel.value = presentKinds.includes(bbFilter.kind) ? bbFilter.kind : '';
    bbFilter.kind = kindSel.value;
    const statuses = [...new Set(all.map((entry) => entry.status))];
    const statusSel = elem('select', 'bb-filter-status');
    statusSel.setAttribute('aria-label', t('按状态过滤'));
    statusSel.append(new Option(t('全部状态'), ''));
    for (const status of statuses) {
      statusSel.append(new Option(t(BB_STATUS_LABEL[status] || status), status));
    }
    statusSel.value = statuses.includes(bbFilter.status) ? bbFilter.status : '';
    bbFilter.status = statusSel.value;
    const search = elem('input', 'bb-search');
    search.type = 'search';
    search.maxLength = 100;
    search.placeholder = t('搜索黑板内容');
    search.setAttribute('aria-label', t('搜索黑板内容'));
    search.value = bbFilter.query;
    toolbar.append(kindSel, statusSel, search);
    wrap.append(toolbar);
    const list = elem('ul', 'bb-list');
    wrap.append(list);

    function fillList() {
      const filtered = filterBlackboardEntries(all, bbFilter);
      list.replaceChildren();
      if (!filtered.length) {
        list.append(elem('li', 'bb-empty', t('没有符合筛选的黑板条目。')));
        return;
      }
      for (const entry of filtered) {
        const li = elem('li', 'bb-entry');
        li.dataset.entryId = entry.id;
        li.dataset.kind = entry.kind;
        li.dataset.conflict = entry.conflictState;
        const head = elem('div', 'bb-entry-head');
        head.append(elem('span', 'bb-kind', entry.kindLabel));
        head.append(elem('span', 'bb-status', entry.statusLabel));
        if (entry.conflictLabel) {
          head.append(elem('span', 'bb-conflict-badge', entry.conflictLabel));
        }
        const meta = [
          entry.sourceHarness,
          entry.sourceTask,
          entry.round !== null ? t('第 {n} 轮', { n: entry.round }) : '',
          entry.authorRole,
          entry.createdAt ? entry.createdAt.slice(0, 16).replace('T', ' ') : '',
        ].filter(Boolean);
        if (meta.length) head.append(elem('span', 'bb-entry-meta', meta.join(' · ')));
        li.append(head);
        if (entry.long) {
          li.append(elem('p', 'bb-content', `${entry.content.slice(0, 180)}…`));
          const details = elem('details', 'bb-long');
          details.append(elem('summary', null, t('展开全文')), elem('p', 'bb-content', entry.content));
          li.append(details);
        } else {
          li.append(elem('p', 'bb-content', entry.content));
        }
        if (entry.evidence.length) {
          const ul = elem('ul', 'bb-evidence');
          for (const ev of entry.evidence) {
            const parts = [ev.kind ? `${ev.kind}` : '', ev.ref, ev.note ? `— ${ev.note}` : ''].filter(
              Boolean,
            );
            ul.append(elem('li', null, parts.join(' ')));
          }
          li.append(ul);
        }
        list.append(li);
      }
    }
    kindSel.addEventListener('change', () => {
      bbFilter.kind = kindSel.value;
      fillList();
    });
    statusSel.addEventListener('change', () => {
      bbFilter.status = statusSel.value;
      fillList();
    });
    search.addEventListener('input', () => {
      bbFilter.query = search.value;
      fillList();
    });
    fillList();
    return section('', wrap);
  }

  // eslint-disable-next-line complexity -- 检查器渲染按页签/加载/错误状态分支。
  function render(force = false) {
    if (!current) {
      root.hidden = true;
      syncLayoutClass(false);
      renderKey = '';
      return;
    }
    root.hidden = false;
    syncLayoutClass(true);
    const bbBtn = tabButtons.get('blackboard');
    if (bbBtn) {
      const has = detail?.usable === true && blackboardHasData();
      bbBtn.hidden = detail?.usable === true ? !has : currentTab !== 'blackboard';
      if (!has && currentTab === 'blackboard' && detail?.usable === true && current._viaSummary !== true) {
        currentTab = 'overview';
      }
    }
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
      current.node.harnessId ? harnessName(current.node.harnessId) || current.node.harnessId : '',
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
    } else if (currentTab === 'blackboard') {
      panel.append(renderBlackboard());
    } else {
      panel.append(renderReviews());
    }
  }

  function open({ runId, node, graphView, tab = 'overview' }) {
    if (!runId || !node) return;
    const runChanged = current?.runId !== runId;
    const changed = runChanged || current?.nodeId !== node.id;
    if (!current) lastFocus = document.activeElement;
    if (!changed && detail?.loading) {
      current = { ...current, node, graphView: graphView || current.graphView };
      render();
      return;
    }
    current = {
      runId,
      nodeId: node.id,
      node,
      graphView,
      _viaSummary: tab === 'blackboard',
    };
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
      bbFilter.kind = '';
      bbFilter.status = '';
      bbFilter.query = '';
      humanState.busy = '';
      humanState.note = '';
      humanState.error = '';
      findingState.busy = '';
      findingState.error = '';
      // 同一运行内切换节点后回来仍记住本次人工裁决，避免终态运行图上显示回旧状态。
      if (runChanged) findingState.overrides.clear();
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
    syncLayoutClass(false);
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
    syncLayoutClass(false);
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
