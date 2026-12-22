/* icolink · 证据与溯源控制器（B-03）
   把引用、来源任务（provenance / 复核）、材料、产物、外部来源与质量检查集中
   展示；最终结论与卡片正文里的 [M1:12-18] / [t1] / [artifact:path] /
   [external:id] 会被替换成可点击 chip，点击跳到对应面板。

   安全边界：全部 DOM 用 createElement / textContent 构造（具体列表与详情在
   evidence-panels.js），不拼 HTML、不用 innerHTML；外部链接只放行 http/https；
   材料正文只在本地面板里按需读取。 */

import { t } from '../../i18n.js';
import { elem, saveBlob } from '../dom.js';
import { createActionRunner, noteBackgroundError } from '../action-runner.js';
import {
  citationRange,
  citationStatusOf,
  collectEvidence,
  findCitationRecord,
  parseCitationTokens,
} from '../../evidence-view.js';
import {
  mergeArtifactIndex,
  renderDetailForTab,
  renderListForTab,
  renderTabs,
  statusText,
} from './evidence-panels.js';

const TABS = ['citations', 'tasks', 'materials', 'artifacts', 'external', 'quality'];

export function createEvidenceController(ctx) {
  const local = {
    ...ctx,
    evidenceSeq: 0,
    evidenceTab: 'citations',
    evidenceSelect: '',
    evidenceNote: '',
    evidenceNoteTone: '',
    evidenceCitation: null,
    evidenceRun: null,
    materialSeq: 0,
    materialData: null,
    artifactIndex: null,
    artifactIndexRunId: '',
  };
  const runAction = createActionRunner({ notify: local.notify, errorText: local.errorText });
  return {
    bind: () => bind(local, runAction),
    open: (target) => open(local, target || {}),
    reset: () => reset(local),
    decorate: (container, run) => decorate(local, container, run),
    refreshChips: (container, run) => refreshChips(local, container, run),
    renderSummary: (run) => renderSummary(local, run),
  };
}

function sheetVisible(dialog) {
  return Boolean(dialog && (dialog.open || dialog.hasAttribute('open')));
}

function citationNoteFor(citation) {
  if (!citation) return '';
  const reason = citation.reason ? ` · ${citation.reason}` : '';
  return t('引用 {raw}：{status}{reason}', {
    raw: citation.raw || `[${citation.type}:${citation.id}]`,
    status: statusText(citation.statusKey),
    reason,
  });
}

function panelForToken(token) {
  if (token.type === 'material') return 'materials';
  if (token.type === 'task') return 'tasks';
  if (token.type === 'artifact') return 'artifacts';
  if (token.type === 'external') return 'external';
  return 'citations';
}

function defaultTab(data) {
  if (data.citations.length) return 'citations';
  if (data.tasks.length) return 'tasks';
  if (data.materials.length) return 'materials';
  if (data.artifacts.length) return 'artifacts';
  if (data.external.length) return 'external';
  return 'quality';
}

function closeDialog(local) {
  if (sheetVisible(local.ui.evidenceDialog)) local.hideSheet(local.ui.evidenceDialog);
}

function reset(local) {
  local.evidenceSeq = (local.evidenceSeq || 0) + 1;
  local.materialSeq = (local.materialSeq || 0) + 1;
  local.evidenceRun = null;
  local.evidenceTab = 'citations';
  local.evidenceSelect = '';
  local.evidenceNote = '';
  local.evidenceNoteTone = '';
  local.evidenceCitation = null;
  local.materialData = null;
  local.artifactIndex = null;
  local.artifactIndexRunId = '';
  closeDialog(local);
  local.ui.evidenceTabs?.replaceChildren();
  local.ui.evidenceList?.replaceChildren();
  local.ui.evidenceDetail?.setAttribute('hidden', '');
  local.ui.evidenceDetailBody?.replaceChildren();
  if (local.ui.evidenceNote) {
    local.ui.evidenceNote.textContent = '';
    local.ui.evidenceNote.hidden = true;
  }
  if (local.ui.evidenceBtn) local.ui.evidenceBtn.hidden = true;
  if (local.ui.evidenceCount) local.ui.evidenceCount.textContent = '';
  if (local.ui.synthEvidence) {
    local.ui.synthEvidence.hidden = true;
    local.ui.synthEvidence.replaceChildren();
  }
}

async function resolveOpenRun(local, target, seq) {
  const current = local.state.run;
  const askedId = target.runId || target.run?.id || current?.id || '';
  if (!askedId) return null;
  if (current && current.id === askedId) return current;
  // 历史轮次的引用 chip 属于用户实际点开的那次运行：通过受保护的只读 API
  // 读取对应运行快照，绝不拿当前 run 的数据顶替，也不信任 DOM 里拼出来的对象。
  try {
    const view = await local.request(`/api/runs/${encodeURIComponent(askedId)}`);
    if (seq !== local.evidenceSeq) return null;
    return view?.run || null;
  } catch (error) {
    if (seq !== local.evidenceSeq) return null;
    local.notify(local.errorText(error), 'error');
    return null;
  }
}

function citationTargetFor(run, target) {
  if (!target.token) {
    return {
      citation: null,
      tab: target.tab || '',
      select: target.select || '',
      note: '',
      tone: '',
    };
  }
  const token = target.token;
  const record = findCitationRecord(run, token);
  const statusKey = citationStatusOf(record, token);
  const normalized = record || token;
  const citation = {
    type: normalized.type || token.type,
    id: normalized.id || token.id,
    raw: normalized.raw || token.raw,
    range: citationRange(normalized),
    statusKey,
    reason: normalized.reason || '',
    excerpt: normalized.excerpt || '',
  };
  return {
    citation,
    tab: target.tab || panelForToken(token),
    select: target.select || token.id,
    note: citationNoteFor(citation),
    tone: statusKey === 'valid' ? '' : statusKey === 'invalid' ? 'error' : 'warn',
  };
}

function loadArtifactIndex(local, run, seq) {
  const runId = run.id;
  Promise.resolve()
    .then(() => local.request(`/api/runs/${encodeURIComponent(runId)}/artifacts`))
    .then((index) => {
      if (seq !== local.evidenceSeq || local.evidenceRun?.id !== runId) return;
      local.artifactIndex = {
        artifacts: Array.isArray(index?.artifacts) ? index.artifacts : [],
        skipped: Array.isArray(index?.skipped) ? index.skipped : [],
      };
      local.artifactIndexRunId = runId;
      if (sheetVisible(local.ui.evidenceDialog) && local.evidenceTab === 'artifacts') {
        render(local);
      }
    })
    .catch((error) => noteBackgroundError('证据产物索引', error));
}

function artifactIndexFor(local, run) {
  if (local.artifactIndexRunId !== run.id) {
    local.artifactIndex = null;
    local.artifactIndexRunId = '';
    return null;
  }
  return local.artifactIndex;
}

async function open(local, target = {}) {
  const seq = (local.evidenceSeq = (local.evidenceSeq || 0) + 1);
  const run = await resolveOpenRun(local, target, seq);
  if (!run) return;
  const data = collectEvidence(run);
  local.evidenceRun = run;
  local.artifactIndex = null;
  local.artifactIndexRunId = '';
  local.materialSeq = (local.materialSeq || 0) + 1;
  local.materialData = null;
  const prepared = citationTargetFor(run, target);
  local.evidenceCitation = prepared.citation;
  local.evidenceNote = prepared.note;
  local.evidenceNoteTone = prepared.tone;
  local.evidenceTab = TABS.includes(prepared.tab) ? prepared.tab : defaultTab(data);
  local.evidenceSelect = prepared.select;
  local.showSheet(local.ui.evidenceDialog);
  render(local);
  if (Array.isArray(run.artifacts) && run.artifacts.length) loadArtifactIndex(local, run, seq);
}

function selectItem(local, value) {
  local.evidenceSelect = value;
  local.evidenceCitation = null;
  local.evidenceNote = '';
  local.materialSeq = (local.materialSeq || 0) + 1;
  render(local);
}

function actionsFor(local) {
  return {
    select: (value) => selectItem(local, value),
    openMaterial: (item) => startMaterialLoad(local, item),
    loadMaterialText: (item) => startMaterialLoad(local, item),
    previewArtifact: (artifactId) => {
      local.hideSheet(local.ui.evidenceDialog);
      local.openArtifact?.(artifactId);
    },
  };
}

function renderDetailNow(local, run = local.evidenceRun || local.state.run) {
  if (!run || local.evidenceRun?.id !== run.id) return;
  const data = collectEvidence(run);
  data.artifacts = mergeArtifactIndex(data.artifacts, artifactIndexFor(local, run));
  renderDetailForTab(local, data, actionsFor(local));
}

function failMaterialLoad(local, item, seq, error) {
  if (seq !== local.materialSeq) return;
  local.materialData = {
    key: item.id,
    loading: false,
    text: '',
    truncated: false,
    reason: '',
    error: local.errorText(error),
  };
  renderDetailNow(local);
}

function startMaterialLoad(local, item) {
  const run = local.evidenceRun || local.state.run;
  if (!run) return;
  local.evidenceSelect = item.id;
  local.evidenceCitation = null;
  local.evidenceNote = '';
  const seq = (local.materialSeq = (local.materialSeq || 0) + 1);
  local.materialData = { key: item.id, loading: true };
  render(local);
  loadMaterial(local, run, item, seq).catch((error) => failMaterialLoad(local, item, seq, error));
}

async function loadMaterial(local, run, item, seq) {
  const data = await local.request(
    `/api/runs/${encodeURIComponent(run.id)}/materials/${encodeURIComponent(item.id)}/text`,
  );
  if (
    seq !== local.materialSeq ||
    local.evidenceRun?.id !== run.id ||
    local.evidenceSelect !== item.id ||
    !sheetVisible(local.ui.evidenceDialog)
  ) {
    return;
  }
  local.materialData = {
    key: item.id,
    loading: false,
    text: String(data?.text || ''),
    truncated: data?.truncated === true,
    reason: data?.reason || '',
    error: '',
  };
  renderDetailNow(local, run);
}

async function downloadReport(local, format) {
  const run = local.evidenceRun || local.state.run;
  if (!run) return;
  const ext = format === 'json' ? 'json' : 'md';
  const blob = await local.apiBlob(`/api/runs/${encodeURIComponent(run.id)}/provenance.${ext}`);
  saveBlob(blob, `provenance-${run.id}.${ext}`);
  local.notify(t('溯源报告已导出。'));
}

function bind(local, runAction) {
  const { ui } = local;
  ui.evidenceBtn?.addEventListener('click', () => open(local, {}));
  ui.evidenceDone?.addEventListener('click', () => local.hideSheet(ui.evidenceDialog));
  ui.closeEvidence?.addEventListener('click', () => local.hideSheet(ui.evidenceDialog));
  ui.evidenceDialog?.addEventListener('close', () => {
    local.materialSeq = (local.materialSeq || 0) + 1;
  });
  ui.evidenceTabs?.addEventListener('click', (event) => {
    const button = event.target instanceof Element ? event.target.closest('button[data-evidence-tab]') : null;
    if (!button) return;
    local.evidenceTab = button.dataset.evidenceTab || 'citations';
    local.evidenceSelect = '';
    local.evidenceCitation = null;
    local.evidenceNote = '';
    local.evidenceNoteTone = '';
    local.materialData = null;
    local.materialSeq = (local.materialSeq || 0) + 1;
    render(local);
  });
  ui.evidenceExportMd?.addEventListener('click', () => {
    runAction(() => downloadReport(local, 'md'), { label: t('导出 Markdown') });
  });
  ui.evidenceExportJson?.addEventListener('click', () => {
    runAction(() => downloadReport(local, 'json'), { label: t('导出 JSON') });
  });
}

/* ── 正文里的引用 token：安全替换成可点击 chip ─────────────── */

const SHOW_TEXT = 4;
const FILTER_REJECT = 2;
const FILTER_ACCEPT = 1;
const SKIP_PARENTS = 'pre, code, a, button, .cite-chip';

function citeTitle(token, record, statusKey) {
  return t('引用 {raw}：{status}{reason}', {
    raw: token.raw,
    status: statusText(statusKey),
    reason: record?.reason ? ` · ${record.reason}` : '',
  });
}

function makeCiteButton(doc, local, token, run) {
  const record = findCitationRecord(run, token);
  const statusKey = citationStatusOf(record, token);
  const button = doc.createElement('button');
  button.type = 'button';
  button.className = `cite-chip is-${statusKey}`;
  button.dataset.citeType = token.type;
  button.dataset.citeId = token.id;
  button.dataset.citeFrom = String(Number(token.from) || 0);
  button.dataset.citeTo = String(Number(token.to) || 0);
  button.dataset.citeStatus = statusKey;
  button.textContent = token.raw;
  const title = citeTitle(token, record, statusKey);
  button.title = title;
  button.setAttribute('aria-label', title);
  button.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    open(local, { token, runId: run?.id });
  });
  return button;
}

function updateChip(button, run) {
  const type = button.dataset.citeType || 'material';
  const id = button.dataset.citeId || '';
  if (!id) return;
  const token = {
    type,
    id,
    raw: button.textContent || '',
    from: Number(button.dataset.citeFrom) || 0,
    to: Number(button.dataset.citeTo) || 0,
  };
  const record = findCitationRecord(run, token);
  const statusKey = citationStatusOf(record, token);
  button.className = `cite-chip is-${statusKey}`;
  button.dataset.citeStatus = statusKey;
  const title = citeTitle(token, record, statusKey);
  button.title = title;
  button.setAttribute('aria-label', title);
}

/** 引用校验/运行快照更新后原地刷新 chip 状态，不重建正文与滚动位置。 */
function refreshChips(local, container, run) {
  if (!container || !run) return;
  for (const button of container.querySelectorAll('.cite-chip')) updateChip(button, run);
}

function decorate(local, container, run) {
  if (!container || !container.ownerDocument) return;
  const doc = container.ownerDocument;
  const walker = doc.createTreeWalker(container, SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue || !node.nodeValue.includes('[')) return FILTER_REJECT;
      const parent = node.parentElement;
      if (parent && parent.closest(SKIP_PARENTS)) return FILTER_REJECT;
      return FILTER_ACCEPT;
    },
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    const source = node.nodeValue || '';
    const tokens = parseCitationTokens(source, { sources: run?.sources || [] });
    if (!tokens.length) continue;
    const frag = doc.createDocumentFragment();
    let cursor = 0;
    for (const token of tokens) {
      if (token.start > cursor) frag.append(doc.createTextNode(source.slice(cursor, token.start)));
      frag.append(makeCiteButton(doc, local, token, run));
      cursor = token.end;
    }
    if (cursor < source.length) frag.append(doc.createTextNode(source.slice(cursor)));
    node.replaceWith(frag);
  }
}

/* ── 运行抬头摘要 ─────────────────────────────────────────── */

function addChip(frag, className, text) {
  if (!text) return;
  frag.append(elem('span', `ev-chip ${className}`.trim(), text));
}

function summaryQualityText(quality) {
  if (!quality?.verdict || quality.verdict === 'ok') return '';
  return t('质量：{verdict}', {
    verdict: quality.verdict === 'defective' ? t('有问题') : t('需要留意'),
  });
}

function reviewSummaryText(review) {
  if (!review.total) return '';
  const pending = review.unreviewed + review.rejected + review.independenceUnconfirmed;
  if (pending) {
    return t('复核：{reviewed}/{total} 已复核 · {pending} 待处理', {
      reviewed: review.reviewed,
      total: review.total,
      pending,
    });
  }
  return t('复核：{reviewed}/{total} 已复核', {
    reviewed: review.reviewed,
    total: review.total,
  });
}

function addSummaryCounts(frag, data) {
  const counts = data.counts;
  if (counts.citations) {
    addChip(frag, '', t('引用 {n}', { n: counts.citations }));
    addChip(frag, 'is-valid', counts.valid ? t('{n} 有效', { n: counts.valid }) : '');
    addChip(frag, 'is-invalid', counts.invalid ? t('{n} 无效', { n: counts.invalid }) : '');
    addChip(frag, 'is-stale', counts.stale ? t('{n} 已过期', { n: counts.stale }) : '');
    addChip(frag, 'is-unverified', counts.unverified ? t('{n} 未验证', { n: counts.unverified }) : '');
  }
  addChip(frag, '', counts.tasks ? t('任务 {n}', { n: counts.tasks }) : '');
  addChip(frag, '', counts.materials ? t('材料 {n}', { n: counts.materials }) : '');
  addChip(frag, '', counts.artifacts ? t('产物 {n}', { n: counts.artifacts }) : '');
  addChip(frag, 'is-unverified', counts.external ? t('外部来源 {n}', { n: counts.external }) : '');
  const verdict = data.quality?.verdict;
  const qualityClass = verdict === 'defective' ? 'is-invalid' : verdict === 'attention' ? 'is-warn' : '';
  addChip(frag, qualityClass, summaryQualityText(data.quality));
  const reviewText = reviewSummaryText(data.reviewSummary);
  const reviewPending =
    data.reviewSummary.unreviewed + data.reviewSummary.rejected + data.reviewSummary.independenceUnconfirmed;
  addChip(frag, reviewPending ? 'is-warn' : 'is-valid', reviewText);
}

function renderSummary(local, run) {
  const { ui } = local;
  const data = run ? collectEvidence(run) : null;
  if (ui.evidenceBtn) ui.evidenceBtn.hidden = !data?.hasAny;
  if (ui.evidenceCount) {
    ui.evidenceCount.textContent = data?.counts?.citations ? String(data.counts.citations) : '';
  }
  const box = ui.synthEvidence;
  if (!box) return;
  if (!run || !data?.hasAny) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  const frag = document.createDocumentFragment();
  addSummaryCounts(frag, data);
  const button = elem('button', 'btn btn-quiet btn-sm evidence-open', t('查看证据与溯源'));
  button.type = 'button';
  button.addEventListener('click', () => open(local, { tab: 'citations' }));
  frag.append(button);
  box.replaceChildren(frag);
  box.hidden = false;
}

/* ── 面板渲染 ─────────────────────────────────────────────── */

function render(local) {
  const { ui } = local;
  if (!local.evidenceRun) return;
  const run = local.state.run?.id === local.evidenceRun.id ? local.state.run : local.evidenceRun;
  local.evidenceRun = run;
  if (!ui.evidenceTabs || !ui.evidenceList) return;
  const data = collectEvidence(run);
  data.artifacts = mergeArtifactIndex(data.artifacts, artifactIndexFor(local, run));
  const countsByTab = {
    citations: data.counts.citations,
    tasks: data.counts.tasks,
    materials: data.counts.materials,
    artifacts: data.artifacts.length,
    external: data.counts.external,
    quality: data.quality ? 1 : 0,
  };
  renderTabs(local, countsByTab);
  if (ui.evidenceSub) {
    const historical =
      local.state.run?.id && run.id !== local.state.run.id ? t('历史运行：{id} · ', { id: run.id }) : '';
    ui.evidenceSub.textContent =
      historical +
      t(
        '引用 {valid} 有效 / {invalid} 需核查 · 任务 {tasks} · 材料 {materials} · 产物 {artifacts} · 外部来源 {external}',
        {
          valid: data.counts.valid,
          invalid: data.counts.invalidTotal,
          tasks: data.counts.tasks,
          materials: data.counts.materials,
          artifacts: data.artifacts.length,
          external: data.counts.external,
        },
      );
  }
  if (ui.evidenceNote) {
    ui.evidenceNote.textContent = local.evidenceNote;
    ui.evidenceNote.hidden = !local.evidenceNote;
    ui.evidenceNote.classList.toggle('is-error', local.evidenceNoteTone === 'error');
    ui.evidenceNote.classList.toggle('is-warn', local.evidenceNoteTone === 'warn');
  }
  const actions = actionsFor(local);
  ui.evidenceList.replaceChildren(renderListForTab(local, data, actions));
  renderDetailForTab(local, data, actions);
  if (local.evidenceTab === 'artifacts' && local.artifactIndex?.skipped?.length) {
    ui.evidenceList.append(
      elem(
        'p',
        'field-note evidence-empty',
        t('{n} 个产物路径未能登记到索引。', { n: local.artifactIndex.skipped.length }),
      ),
    );
  }
}
