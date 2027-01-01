/* eslint-disable max-lines, complexity -- 时间线控制器渲染/按需加载集中一处便于核对状态。 */
/**
 * 批次 6A：只读协作时间线（默认折叠、按需加载）。
 *
 * - 数据来自 GET /api/runs/:id/timeline（只有代码/ID/计数，无正文）；
 * - 默认收起，展开后才请求；旧记录没有时间线条目时隐藏；
 * - 人话展示时间、角色、动作/状态，不渲染内部 ID 或 JSON。
 */
import { t } from '../../i18n.js';
import { elem } from '../dom.js';
import { findingStatusLabel } from '../finding-status.js';

const FETCH_GAP_MS = 900;
const ROLE_LABEL = {
  maker: '执行',
  checker: '复核',
  verifier: '验证',
  synthesizer: '汇总',
  lead: '规划',
  merger: '合并',
  member: '参与',
  user: '你',
  system: '系统',
};
const STEP_STATUS = {
  PENDING: '待开始',
  QUEUED: '排队中',
  RUNNING: '进行中',
  RETRYING: '重试中',
  COMPLETED: '已完成',
  FAILED: '失败',
  TIMED_OUT: '超时',
  CANCELLED: '已停止',
  BLOCKED: '阻塞',
  SKIPPED: '已跳过',
};
const VERDICT_LABEL = {
  PASS: '复核通过',
  REQUEST_CHANGES: '要求修改',
  REJECT: '复核拒绝',
  UNREVIEWED: '未复核',
};
const PHASE_LABEL = {
  starting: '准备中',
  pending: '准备中',
  queued: '排队中',
  executing: '执行中',
  active: '执行中',
  planning: '规划中',
  reviewing: '复核中',
  verifying: '验证中',
  synthesizing: '汇总中',
  waiting_human: '等待人工处理',
  completed: '已完成',
  failed: '失败',
  cancelled: '已停止',
};

function roleText(role) {
  const key = ROLE_LABEL[role] || ROLE_LABEL.member;
  return t(key);
}

function statusText(status) {
  return t(STEP_STATUS[String(status || '').toUpperCase()] || '未知');
}

function verdictText(verdict) {
  return t(VERDICT_LABEL[String(verdict || '').toUpperCase()] || '未复核');
}

function phaseText(stage) {
  return t(PHASE_LABEL[String(stage || '').toLowerCase()] || '执行中');
}

function timeText(at) {
  if (!at) return '';
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function findingText(status) {
  const key = String(status || '').toLowerCase();
  return findingStatusLabel(key) || t('未知');
}

/** 把一条时间线条目说成人话（不展示内部 ID/JSON）。 */
export function timelineEntryText(entry) {
  const role = roleText(entry?.role);
  const title = entry?.title ? ` · ${entry.title}` : '';
  const action = String(entry?.action || '');
  if (action === 'step') {
    const bits = [statusText(entry.status)];
    if (entry.status === 'QUEUED' && entry.waitingOn) {
      bits.push(entry.waitingOn === 'slot' ? t('等待执行槽') : t('等待同一执行者'));
    }
    if (entry.retry) bits.push(t('重试'));
    return `${role} · ${bits.join(' · ')}${title}`;
  }
  if (action === 'review') return `${role} · ${verdictText(entry.status)}${title}`;
  if (action === 'assignment') {
    const count = Number(entry.count) || 0;
    return `${t('规划')} · ${entry.status === 'DECIDED' ? t('已自动分配执行者') : t('没有可用执行者')}${count ? t('（候选 {n} 个）', { n: count }) : ''}${title}`;
  }
  if (action === 'finding') {
    const from = entry.fromStatus ? `${findingText(entry.fromStatus)} → ` : '';
    return `${entry.role === 'user' ? t('你') : role} · ${t('复核问题')} ${from}${findingText(entry.status)}${title}`;
  }
  if (action === 'handoff') {
    return `${t('知识交接')} · ${t('{n} 条', { n: Number(entry.count) || 0 })}`;
  }
  return `${role}${title}`;
}

export function createCollabTimeline({
  host,
  request,
  now = () => Date.now(),
  fetchGapMs = FETCH_GAP_MS,
} = {}) {
  const box = host || document.getElementById('collab-timeline');
  let currentRunId = '';
  let currentRun = null;
  let data = null;
  let loading = false;
  let errorMsg = '';
  let expanded = false;
  let fetchSeq = 0;
  let lastFetchAt = 0;
  let pendingTimer = null;
  let lastSig = '';

  function hasRunData(run) {
    if (!run || typeof run !== 'object') return false;
    if (Array.isArray(run.steps) && run.steps.length) return true;
    if (Array.isArray(run.graph?.tasks) && run.graph.tasks.length) return true;
    if (Array.isArray(run.events) && run.events.length) return true;
    if (data) {
      return (
        (Array.isArray(data.entries) && data.entries.length > 0) ||
        Number(data.findings?.total) > 0 ||
        Number(data.knowledge?.total) > 0
      );
    }
    return false;
  }

  function rowsBlock(entries) {
    const list = elem('ol', 'collab-timeline-list');
    for (const entry of entries.slice(0, 40)) {
      const li = elem('li', 'collab-timeline-row');
      li.dataset.action = String(entry.action || '');
      if (entry.role) li.dataset.role = String(entry.role);
      const time = timeText(entry.at);
      if (time) li.append(elem('span', 'collab-timeline-time', time));
      li.append(elem('span', 'collab-timeline-text', timelineEntryText(entry)));
      list.append(li);
    }
    return list;
  }

  function render() {
    if (!box) return;
    if (!currentRunId || !hasRunData(currentRun)) {
      box.hidden = true;
      box.replaceChildren();
      lastSig = '';
      return;
    }
    if (data && !loading && !errorMsg) {
      const hasEntries = Array.isArray(data.entries) && data.entries.length > 0;
      const hasOther = Number(data.findings?.total) > 0 || Number(data.knowledge?.total) > 0;
      if (!hasEntries && !hasOther) {
        box.hidden = true;
        box.replaceChildren();
        lastSig = '';
        return;
      }
    }
    const parts = [];
    if (data?.currentStage) parts.push(phaseText(data.currentStage));
    if (Number(data?.page?.total) > 0 || Number(data?.entries?.length) > 0) {
      parts.push(t('共 {n} 条', { n: Number(data.page?.total) || data.entries.length }));
    }
    if (data?.waitingOn) {
      parts.push(data.waitingOn.kind === 'slot' ? t('等待执行槽') : t('等待同一执行者'));
    }
    const sig = JSON.stringify([
      currentRunId,
      expanded,
      loading,
      errorMsg,
      parts.join('|'),
      (data?.entries || []).map((entry) => [entry.at, entry.action, entry.role, entry.status]),
    ]);
    if (sig === lastSig) return;
    lastSig = sig;
    box.hidden = false;
    const details = elem('details', 'collab-timeline-box');
    details.open = expanded;
    details.addEventListener('toggle', () => {
      expanded = details.open;
      if (expanded) {
        void fetchTimeline(currentRunId, { force: false });
      }
    });
    const summary = elem('summary', 'collab-timeline-line');
    summary.append(elem('span', 'collab-timeline-dot'));
    summary.append(elem('span', 'collab-timeline-title', t('协作时间线')));
    if (parts.length) summary.append(elem('span', 'collab-timeline-meta', parts.join(' · ')));
    details.append(summary);
    const body = elem('div', 'collab-timeline-body');
    if (loading) body.append(elem('p', 'field-note', t('正在读取协作时间线…')));
    if (errorMsg) body.append(elem('p', 'field-note', errorMsg));
    if (data) {
      const entries = Array.isArray(data.entries) ? data.entries : [];
      if (entries.length) body.append(rowsBlock(entries));
      if (data.page?.hasMore === true || Number(data.page?.total) > entries.length) {
        body.append(
          elem(
            'p',
            'field-note',
            t('仅显示最近 {shown} 条（共 {n} 条）。', {
              shown: entries.length,
              n: Number(data.page?.total) || entries.length,
            }),
          ),
        );
      }
      if (data.findings && Number(data.findings.total) > 0) {
        const open = Number(data.findings.counts?.open) || 0;
        const needs = Number(data.findings.counts?.needsHuman) || 0;
        body.append(
          elem(
            'p',
            'field-note',
            t('复核问题：共 {n} 条，待处理 {open}，需人工处理 {needs}。', {
              n: Number(data.findings.total) || 0,
              open,
              needs,
            }),
          ),
        );
      }
    }
    if (!loading && !errorMsg && !body.querySelector('.collab-timeline-row')) {
      body.append(elem('p', 'field-note', t('暂无协作时间线记录。')));
    }
    details.append(body);
    box.replaceChildren(details);
  }

  async function fetchTimeline(runId, { force = false } = {}) {
    if (!runId) return;
    const at = now();
    if (!force && at - lastFetchAt < fetchGapMs) {
      if (!pendingTimer) {
        pendingTimer = window.setTimeout(
          () => {
            pendingTimer = null;
            if (currentRunId && expanded) void fetchTimeline(currentRunId, { force: true });
          },
          fetchGapMs - (at - lastFetchAt) + 10,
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
      const result = await request(`/api/runs/${encodeURIComponent(runId)}/timeline?limit=20&offset=0`);
      if (seq !== fetchSeq || currentRunId !== runId) return;
      data = result && typeof result === 'object' ? result : null;
      loading = false;
      render();
    } catch (error) {
      if (seq !== fetchSeq || currentRunId !== runId) return;
      loading = false;
      const missing = error?.status === 404 || error?.code === 'run_missing';
      if (missing) {
        data = null;
        errorMsg = '';
      } else {
        errorMsg = t('协作时间线读取失败');
      }
      render();
    }
  }

  function show(runId, run = null) {
    if (!runId) {
      clear();
      return;
    }
    const changed = runId !== currentRunId;
    if (changed) {
      currentRunId = runId;
      currentRun = run && typeof run === 'object' ? run : null;
      data = null;
      loading = false;
      errorMsg = '';
      expanded = false;
      lastFetchAt = 0;
      fetchSeq += 1;
      render();
      return;
    }
    if (run && typeof run === 'object') currentRun = run;
    // 同一运行的流式/轮询更新只刷新折叠摘要；展开状态下的拉取由首次展开与
    // 明确的 refresh({force}) 驱动，避免每秒一次的时间线请求。
    render();
  }

  function refresh({ force = false } = {}) {
    if (!currentRunId) return;
    render();
    if (expanded) void fetchTimeline(currentRunId, { force });
  }

  function clear() {
    currentRunId = '';
    currentRun = null;
    data = null;
    loading = false;
    errorMsg = '';
    expanded = false;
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
