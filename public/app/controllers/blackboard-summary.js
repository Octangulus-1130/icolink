/* eslint-disable max-lines-per-function -- 结果摘要折叠块渲染与拉取节流集中一处便于核对。 */
/**
 * Phase F3 线程/结果层 finding 摘要（克制/折叠）：
 * - 只在存在黑板条目、复核发现或 panel 信息时出现；旧运行/无黑板不显示空面板；
 * - 常驻摘要一行，展开才看复核发现/共识/分歧/未决问题/冲突；
 * - 「查看黑板」定位右栏节点检查器的黑板页签。
 */
import { t } from '../../i18n.js';
import { elem } from '../dom.js';
import { buildFindingSummary } from '../blackboard-model.js';
import { findingStatusLabel } from '../finding-status.js';

const FETCH_GAP_MS = 900;

export function createBlackboardSummary({
  host,
  request,
  getGraphView = () => null,
  getOutputs = () => null,
  onOpenBlackboard = () => {},
  now = () => Date.now(),
} = {}) {
  const box = host || document.getElementById('finding-summary');
  let currentRunId = '';
  let currentRun = null;
  let knowledge = null;
  let loading = false;
  let errorMsg = '';
  let lastFetchAt = 0;
  let fetchSeq = 0;
  let pendingTimer = null;
  let lastSig = '';
  let expanded = false;

  function outputsSnapshot() {
    try {
      const fromCallback = getOutputs();
      if (fromCallback && typeof fromCallback === 'object') return fromCallback;
    } catch {
      /* ignore */
    }
    return null;
  }

  function currentSummary() {
    return buildFindingSummary({
      knowledge,
      graphView: getGraphView(),
      outputs: outputsSnapshot(),
      run: currentRun,
    });
  }

  function listBlock(title, items, className = '') {
    if (!items || !items.length) return null;
    const wrap = elem('div', `finding-group ${className}`.trim());
    wrap.append(elem('h4', 'finding-group-title', title));
    const ul = elem('ul', 'finding-list');
    for (const item of items) {
      const text = typeof item === 'string' ? item : item.text || '';
      const source = typeof item === 'object' && item ? item.source || '' : '';
      const status = typeof item === 'object' && item ? item.status || '' : '';
      const li = elem('li', 'finding-item');
      if (status) {
        li.dataset.findingStatus = status;
        const chip = elem('span', 'finding-status', findingStatusLabel(status));
        chip.dataset.status = status;
        li.append(chip);
      }
      li.append(elem('span', 'finding-item-text', text));
      if (source) li.append(elem('span', 'finding-source', source));
      ul.append(li);
    }
    wrap.append(ul);
    return wrap;
  }

  // eslint-disable-next-line complexity -- 摘要折叠块按 hasAny/panel/loading 状态渲染，集中一处。
  function render() {
    if (!box) return;
    const run = currentRunId;
    if (!run) {
      box.hidden = true;
      box.replaceChildren();
      lastSig = '';
      return;
    }
    const summary = currentSummary();
    if (!summary.hasAny && !loading) {
      box.hidden = true;
      box.replaceChildren();
      lastSig = '';
      return;
    }
    const panel = summary.panel;
    const parts = [];
    if (summary.total) parts.push(t('黑板 {n} 条', { n: summary.total }));
    if (summary.reviewCount) parts.push(t('复核发现 {n}', { n: summary.reviewCount }));
    if (summary.openQuestionCount) parts.push(t('未决问题 {n}', { n: summary.openQuestionCount }));
    if (summary.openConflictCount) parts.push(t('未决冲突 {n}', { n: summary.openConflictCount }));
    if (panel.isPanel) {
      const rounds = panel.maxRounds
        ? t('讨论 {r}/{m} 轮', { r: panel.rounds || 0, m: panel.maxRounds })
        : t('讨论 {r} 轮', { r: panel.rounds || 0 });
      parts.push(rounds);
      if (panel.consensus.length) parts.push(t('已收敛 {n} 项共识', { n: panel.consensus.length }));
      if (panel.earlyStopped) parts.push(t('提前结束'));
    }
    const sig = JSON.stringify([run, parts.join('|'), expanded, loading, errorMsg, summary.reviewFindings]);
    if (sig === lastSig) return;
    lastSig = sig;
    box.hidden = false;
    const details = elem('details', 'finding-box');
    details.open = expanded;
    details.addEventListener('toggle', () => {
      expanded = details.open;
    });
    const summaryEl = elem('summary', 'finding-summary-line');
    summaryEl.append(elem('span', 'finding-dot'));
    summaryEl.append(elem('span', 'finding-summary-text', t('发现与讨论')));
    summaryEl.append(elem('span', 'finding-summary-meta', parts.join(' · ')));
    details.append(summaryEl);

    const body = elem('div', 'finding-body');
    const head = elem('div', 'finding-body-head');
    const openBtn = elem('button', 'btn btn-quiet btn-sm finding-open', t('查看黑板'));
    openBtn.type = 'button';
    openBtn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const firstEntry = Array.isArray(knowledge?.entries) ? knowledge.entries[0] : null;
      const nodeId = firstEntry?.taskId || firstEntry?.sourceTask || '';
      onOpenBlackboard(run, nodeId);
    });
    head.append(openBtn);
    body.append(head);

    if (loading) body.append(elem('p', 'field-note', t('正在读取黑板…')));
    if (errorMsg) body.append(elem('p', 'field-note finding-error', errorMsg));
    if (panel.isPanel) {
      if (panel.earlyReason) body.append(elem('p', 'finding-early', panel.earlyReason));
      body.append(
        ...[
          listBlock(t('共识'), panel.consensus, 'is-consensus'),
          listBlock(t('分歧'), panel.disagreements, 'is-disagreement'),
          listBlock(t('未验证结论'), panel.unresolved, 'is-unresolved'),
        ].filter(Boolean),
      );
    }
    const reviewBlock = listBlock(t('复核发现'), summary.reviewFindings, 'is-review');
    if (reviewBlock) body.append(reviewBlock);
    const questionBlock = listBlock(
      t('未决问题'),
      summary.openQuestions.map((entry) => entry.content.slice(0, 120)),
      'is-question',
    );
    if (questionBlock) body.append(questionBlock);
    if (summary.problems.items.length) {
      const warn = elem('div', 'finding-problems');
      warn.setAttribute('role', 'status');
      for (const line of summary.problems.items) warn.append(elem('p', null, line));
      body.append(warn);
    }
    if (!body.querySelector('.finding-group') && !panel.isPanel && !loading) {
      body.append(elem('p', 'field-note', t('这里只显示摘要，完整黑板在右侧检查器查看。')));
    }
    details.append(body);
    box.replaceChildren(details);
  }

  async function fetchKnowledge(runId, { force = false } = {}) {
    if (!runId) return;
    const at = now();
    if (!force && at - lastFetchAt < FETCH_GAP_MS) {
      if (!pendingTimer) {
        pendingTimer = window.setTimeout(
          () => {
            pendingTimer = null;
            if (currentRunId) void fetchKnowledge(currentRunId, { force: true });
          },
          FETCH_GAP_MS - (at - lastFetchAt) + 10,
        );
      }
      return;
    }
    lastFetchAt = at;
    const seq = (fetchSeq += 1);
    loading = true;
    errorMsg = '';
    render();
    try {
      const data = await request(`/api/runs/${encodeURIComponent(runId)}/knowledge`);
      if (seq !== fetchSeq || currentRunId !== runId) return;
      knowledge = data?.knowledge && typeof data.knowledge === 'object' ? data.knowledge : null;
      loading = false;
      render();
    } catch (error) {
      if (seq !== fetchSeq || currentRunId !== runId) return;
      loading = false;
      const code = error?.code || '';
      const missing = error?.status === 404 || code === 'knowledge_missing' || code === 'run_missing';
      if (missing) {
        knowledge = null;
        errorMsg = '';
      } else {
        errorMsg = error?.message ? t(error.message) : t('黑板读取失败');
      }
      render();
    }
  }

  function refresh({ force = false } = {}) {
    if (!box) return;
    if (!currentRunId) {
      render();
      return;
    }
    render();
    void fetchKnowledge(currentRunId, { force });
  }

  function show(runId, run = null) {
    if (!runId) {
      clear();
      return;
    }
    const changed = runId !== currentRunId;
    if (run && typeof run === 'object') currentRun = run;
    if (changed) {
      currentRunId = runId;
      currentRun = run && typeof run === 'object' ? run : null;
      knowledge = null;
      errorMsg = '';
      lastFetchAt = 0;
      expanded = false;
      fetchSeq += 1;
    }
    refresh({ force: changed });
  }

  function clear() {
    currentRunId = '';
    currentRun = null;
    knowledge = null;
    loading = false;
    errorMsg = '';
    lastFetchAt = 0;
    fetchSeq += 1;
    if (pendingTimer) window.clearTimeout(pendingTimer);
    pendingTimer = null;
    lastSig = '';
    render();
  }

  window.addEventListener('beforeunload', () => {
    if (pendingTimer) window.clearTimeout(pendingTimer);
  });

  return { show, refresh, clear, isVisible: () => Boolean(box && !box.hidden) };
}
