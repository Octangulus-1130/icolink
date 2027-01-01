/* icolink · 运行对比（P1-1a / 批次 6C）
   多选 2–4 条运行并排对比：矩阵 + 按任务/步骤对齐 + 产物/结论差异 + 同题族推荐。
   没有记录的字段显示「未知」，不补 0；三态费用/用量分别标实测/估算/未知；
   默认层不显示内部运行 ID 或原始长哈希，长内容默认折叠。 */

import { t } from '../../i18n.js';
import { elem } from '../dom.js';
import { findingStatusLabel } from '../finding-status.js';

function sourceText(source) {
  if (source === 'measured') return t('实测');
  if (source === 'estimated') return t('估算');
  return t('未知');
}

function finiteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return null;
    const n = Number(text);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function measureText(side) {
  if (!side || side.value == null || side.source === 'unknown') return t('未知');
  const number = finiteNumber(side.value);
  const text =
    number === null
      ? t('未知')
      : number >= 100
        ? Math.round(number).toLocaleString('en-US')
        : String(Number(number.toFixed(6)));
  return `${text}（${sourceText(side.source)}）`;
}

export function costValueText(side) {
  if (!side || side.value == null || side.source === 'unknown') return t('未知（API 未返回计价）');
  const number = finiteNumber(side.value);
  if (number === null) return t('未知（API 未返回计价）');
  const fixed = number.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  return `$${fixed || '0'}（${sourceText(side.source)}）`;
}

export function deltaText(delta, formatter) {
  if (delta == null) return t('未知');
  const number = finiteNumber(delta);
  if (number === null) return t('未知');
  const sign = number > 0 ? '+' : number < 0 ? '-' : '';
  return `${sign}${formatter(Math.abs(number))}`;
}

export function moneyText(value) {
  const number = finiteNumber(value);
  if (number === null) return t('未知');
  const fixed = Math.abs(number).toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  return `${number < 0 ? '-' : ''}$${fixed || '0'}`;
}

export function qualityCell(verdict) {
  if (!verdict) return t('未知');
  if (verdict === 'ok') return t('正常');
  if (verdict === 'defective') return t('有问题');
  if (verdict === 'attention') return t('需要留意');
  return String(verdict);
}

const FAILURE_LABELS = Object.freeze({
  billing: '计费',
  rate_limit: '限流',
  network: '网络',
  not_ready: '未就绪',
  auth: '鉴权',
  quota: '配额',
  budget_exceeded: '预算耗尽',
  budget_degraded: '预算降级',
  budget_paused: '预算暂停',
  cancelled_by_user: '用户取消',
  timeout: '超时',
  empty_output: '空输出',
  failed: '失败',
  other: '其他',
});

const ARTIFACT_STATUS_LABELS = Object.freeze({
  same: '一致',
  different: '内容不同',
  partial: '仅部分运行有',
  unknown: '哈希未知',
});

const REVIEW_LABELS = Object.freeze({
  PASS: '通过',
  REQUEST_CHANGES: '需修改',
  REJECT: '拒绝',
  UNREVIEWED: '未复核',
});

const FAMILY_REASON_LABELS = Object.freeze({
  thread: '同话题',
  branch: '同分支族',
  prompt: '同提示词',
  workflow: '同模板版本',
});

function runLabel(index) {
  return String.fromCharCode(65 + Math.max(0, index));
}

function titleOf(run) {
  if (!run) return '';
  const title =
    String(run.title || run.prompt || '')
      .trim()
      .split('\n')[0] || '';
  return title.slice(0, 46) || t('（无标题）');
}

function shortTitle(run) {
  const title = titleOf(run);
  return title.length > 24 ? `${title.slice(0, 23)}…` : title;
}

function durationLabel(ms, formatDuration) {
  if (ms == null) return t('未知');
  return formatDuration(ms) || t('未知');
}

function stepsText(steps) {
  if (!steps) return t('未知');
  return t('{done} 完成 · {failed} 失败 · {total} 步骤', {
    done: Number(steps.completed) || 0,
    failed: (Number(steps.failed) || 0) + (Number(steps.timedOut) || 0),
    total: Number(steps.total) || 0,
  });
}

function tasksText(tasks) {
  if (!tasks || !tasks.available) return t('未知');
  return t('{done}/{total} 完成', { done: Number(tasks.completed) || 0, total: Number(tasks.total) || 0 });
}

function failureSummaryText(failures) {
  const counts = failures?.counts && typeof failures.counts === 'object' ? failures.counts : {};
  const parts = Object.entries(counts)
    .filter(([, count]) => Number(count) > 0)
    .map(([code, count]) => `${t(FAILURE_LABELS[code] || code)} ${count}`);
  if (!parts.length) return Number(failures?.total) > 0 ? t('{n} 项', { n: failures.total }) : t('无');
  return parts.join(' · ');
}

function reviewRateText(reviews) {
  if (!reviews || !Number(reviews.total)) return t('未知');
  const percent = Math.round((Number(reviews.rate) || 0) * 100);
  return t('{passed}/{total}（{percent}%）', {
    passed: Number(reviews.passed) || 0,
    total: Number(reviews.total) || 0,
    percent,
  });
}

function findingSummaryText(findings) {
  if (!findings || !Number(findings.total)) return t('无');
  const counts = findings.counts && typeof findings.counts === 'object' ? findings.counts : {};
  const parts = Object.entries(counts)
    .filter(([, count]) => Number(count) > 0)
    .map(([status, count]) => `${findingStatusLabel(status)} ${count}`);
  return parts.length ? parts.join(' · ') : t('{n} 项', { n: findings.total });
}

function summaryLine(run) {
  const text =
    String(run?.conclusion?.summary || '')
      .trim()
      .split('\n')[0] || '';
  if (!text) return t('未知');
  const clipped = text.length > 60 ? `${text.slice(0, 59)}…` : text;
  return run?.conclusion?.cut ? `${clipped}…` : clipped;
}

function reviewLabel(review) {
  if (!review) return t('未复核');
  const base = t(REVIEW_LABELS[review.status] || review.status || '未复核');
  return review.independenceOk ? base : `${base}${t('（非独立）')}`;
}

function stateText(runText, state, outcome = null) {
  if (!state) return t('未知');
  return runText(state, outcome) || state;
}

function buildMatrixTable(data, ctx) {
  const runs = Array.isArray(data.runs) ? data.runs : [];
  const wrap = elem('div', 'compare-matrix-wrap');
  const table = elem('table', 'stats-table compare-matrix');
  const head = elem('thead');
  const headRow = elem('tr');
  headRow.append(elem('th', '', t('指标')));
  runs.forEach((run, index) => {
    const th = elem('th', '', t('运行 {label}：{title}', { label: runLabel(index), title: shortTitle(run) }));
    th.title = titleOf(run);
    headRow.append(th);
  });
  head.append(headRow);
  const body = elem('tbody');
  const rows = [
    [t('状态'), (run) => stateText(ctx.runText, run.state, run.outcome)],
    [t('耗时'), (run) => durationLabel(run.durationMs, ctx.formatDuration)],
    [t('步骤'), (run) => stepsText(run.steps)],
    [t('任务'), (run) => tasksText(run.tasks)],
    [t('失败分类'), (run) => failureSummaryText(run.failures)],
    [t('质量'), (run) => qualityCell(run.quality?.verdict)],
    [t('复核通过率'), (run) => reviewRateText(run.reviews)],
    [t('Token'), (run) => measureText(run.tokens)],
    [t('费用'), (run) => costValueText(run.cost)],
    [t('复核问题'), (run) => findingSummaryText(run.findings)],
    [t('结论摘要'), (run) => summaryLine(run)],
  ];
  for (const [label, valueOf] of rows) {
    const tr = elem('tr');
    tr.append(elem('th', '', label));
    for (const run of runs) tr.append(elem('td', 'compare-cell', valueOf(run)));
    body.append(tr);
  }
  table.append(head, body);
  wrap.append(table);
  return wrap;
}

function alignmentStepList(cell, ctx) {
  if (!Array.isArray(cell.steps) || !cell.steps.length) return [];
  const details = elem('details', 'compare-fold');
  details.append(elem('summary', '', t('步骤 {n} 步', { n: cell.steps.length })));
  const list = elem('ul', 'compare-sub-list');
  for (const step of cell.steps) {
    const line = [
      step.harnessId || '?',
      stateText(ctx.runText, step.state),
      t('尝试 {n} 次', { n: Number(step.attempt) || 1 }),
      durationLabel(step.durationMs, ctx.formatDuration),
    ].join(' · ');
    list.append(elem('li', '', line));
  }
  details.append(list);
  return [details];
}

function alignmentArtifactList(cell) {
  if (!Array.isArray(cell.artifacts) || !cell.artifacts.length) return [];
  const details = elem('details', 'compare-fold');
  details.append(elem('summary', '', t('产物 {n} 项', { n: cell.artifacts.length })));
  const list = elem('ul', 'compare-sub-list');
  for (const item of cell.artifacts) list.append(elem('li', 'compare-path', item.path || ''));
  details.append(list);
  return [details];
}

function alignmentCellNode(cell, ctx) {
  const box = elem('div', 'compare-align-cell');
  if (!cell.present) {
    box.append(elem('span', 'compare-missing', t('缺失')));
    return box;
  }
  const lines = [
    `${cell.harness || '?'} · ${stateText(ctx.runText, cell.state)}`,
    `${t('尝试 {n} 次', { n: Number(cell.attempt) || 0 })} · ${durationLabel(cell.durationMs, ctx.formatDuration)}`,
    t('复核：{verdict}', { verdict: reviewLabel(cell.review) }),
  ];
  for (const line of lines) box.append(elem('div', 'compare-cell-line', line));
  for (const node of alignmentArtifactList(cell)) box.append(node);
  for (const node of alignmentStepList(cell, ctx)) box.append(node);
  return box;
}

function buildAlignmentSection(data, ctx) {
  const runs = Array.isArray(data.runs) ? data.runs : [];
  const alignment = data.alignment || { rows: [], truncated: false };
  const section = elem('section', 'compare-section compare-alignment');
  section.append(elem('h3', 'ws-heading', t('按任务/步骤对齐')));
  if (!alignment.rows?.length) {
    section.append(elem('p', 'hint', t('按任务/步骤对齐：没有可显示的行。')));
    return section;
  }
  const wrap = elem('div', 'compare-matrix-wrap');
  const table = elem('table', 'stats-table compare-matrix compare-align-table');
  const head = elem('thead');
  const headRow = elem('tr');
  headRow.append(elem('th', '', t('任务/步骤')));
  runs.forEach((run, index) => headRow.append(elem('th', '', `${runLabel(index)} · ${shortTitle(run)}`)));
  head.append(headRow);
  const body = elem('tbody');
  for (const row of alignment.rows) {
    const tr = elem('tr');
    tr.append(elem('th', '', row.title || row.key));
    for (const cell of Array.isArray(row.cells) ? row.cells : []) {
      const td = elem('td', 'compare-cell');
      td.append(alignmentCellNode(cell, ctx));
      tr.append(td);
    }
    body.append(tr);
  }
  table.append(head, body);
  wrap.append(table);
  section.append(wrap);
  if (alignment.truncated) {
    section.append(elem('p', 'hint', t('任务/步骤过多，仅显示前 {n} 行。', { n: alignment.rows.length })));
  }
  return section;
}

function statusLabelsForMissing(missingRunIds, runs) {
  return (Array.isArray(missingRunIds) ? missingRunIds : [])
    .map((id) => {
      const index = runs.findIndex((run) => run.id === id);
      return index >= 0 ? runLabel(index) : '?';
    })
    .join('、');
}

function buildArtifactSection(data) {
  const runs = Array.isArray(data.runs) ? data.runs : [];
  const artifacts = data.artifacts || { items: [], truncated: false };
  const section = elem('section', 'compare-section compare-artifacts');
  section.append(elem('h3', 'ws-heading', t('产物差异（路径与哈希）')));
  section.append(elem('p', 'hint', t('只比较产物路径与哈希，不读取文件内容。')));
  if (!artifacts.items?.length) {
    section.append(elem('p', 'hint', t('没有可比较的产物记录。')));
    return section;
  }
  const counts = { same: 0, different: 0, partial: 0, unknown: 0 };
  for (const item of artifacts.items) counts[item.status] = (counts[item.status] || 0) + 1;
  const details = elem('details', 'compare-fold compare-artifacts-fold');
  details.append(
    elem(
      'summary',
      '',
      t('产物差异：{n} 项（一致 {same} · 不同 {different} · 仅部分 {partial} · 哈希未知 {unknown}）', {
        n: artifacts.items.length,
        same: counts.same,
        different: counts.different,
        partial: counts.partial,
        unknown: counts.unknown,
      }),
    ),
  );
  const list = elem('ul', 'compare-list');
  for (const item of artifacts.items) {
    const li = elem('li', 'compare-item');
    li.append(elem('span', 'compare-path', item.path || ''));
    const status = elem('span', 'compare-tag', t(ARTIFACT_STATUS_LABELS[item.status] || item.status));
    li.append(status);
    if (Array.isArray(item.missingRunIds) && item.missingRunIds.length) {
      li.append(
        elem(
          'span',
          'compare-tag',
          t('缺失：{labels}', { labels: statusLabelsForMissing(item.missingRunIds, runs) }),
        ),
      );
    }
    list.append(li);
  }
  details.append(list);
  section.append(details);
  if (artifacts.truncated) section.append(elem('p', 'hint', t('产物条目过多，已截断。')));
  return section;
}

function buildConclusionSection(data) {
  const runs = Array.isArray(data.runs) ? data.runs : [];
  const conclusion = data.conclusion || { equal: true, truncated: false, diffs: [] };
  const diffs = Array.isArray(conclusion.diffs) ? conclusion.diffs : [];
  const section = elem('section', 'compare-section compare-conclusion');
  section.append(elem('h3', 'ws-heading', t('结论差异')));
  if (!diffs.length || (conclusion.equal && !conclusion.truncated)) {
    section.append(elem('p', 'hint', t('各运行的结论文本一致。')));
    return section;
  }
  for (const diff of diffs) {
    const fromIndex = runs.findIndex((run) => run.id === diff.fromId);
    const toIndex = runs.findIndex((run) => run.id === diff.toId);
    const fromLabel = runLabel(fromIndex < 0 ? 0 : fromIndex);
    const toLabel = runLabel(toIndex < 0 ? 1 : toIndex);
    const details = elem('details', 'compare-fold compare-conclusion-fold');
    const summaryText = diff.equal
      ? t('{from} → {to}：结论一致', { from: fromLabel, to: toLabel })
      : t('{from} → {to}：新增 {added} 行，删除 {removed} 行{cut}', {
          from: fromLabel,
          to: toLabel,
          added: Number(diff.added) || 0,
          removed: Number(diff.removed) || 0,
          cut: diff.truncated ? t('（已截断）') : '',
        });
    details.append(elem('summary', '', summaryText));
    if (!diff.equal) {
      const list = elem('div', 'compare-diff');
      for (const line of Array.isArray(diff.lines) ? diff.lines : []) {
        const op = line.op === '+' || line.op === '-' ? line.op : '=';
        const cls = op === '+' ? 'is-add' : op === '-' ? 'is-del' : 'is-eq';
        list.append(elem('div', `compare-diff-line ${cls}`, `${op === '=' ? ' ' : op} ${line.text || ''}`));
      }
      details.append(list);
    }
    section.append(details);
  }
  if (conclusion.truncated) section.append(elem('p', 'hint', t('结论差异过长，已截断。')));
  return section;
}

function buildFamilySection(data, ctx, onAdd) {
  const runs = Array.isArray(data.runs) ? data.runs : [];
  const families = Array.isArray(data.families) ? data.families : [];
  const section = elem('section', 'compare-section compare-families');
  section.append(elem('h3', 'ws-heading', t('同题族运行')));
  section.append(elem('p', 'hint', t('根据同话题、同分支族、同提示词或同模板版本推荐；只包含元数据。')));
  let any = false;
  for (const family of families) {
    const sourceIndex = runs.findIndex((run) => run.id === family.runId);
    const sourceLabel = runLabel(sourceIndex < 0 ? 0 : sourceIndex);
    for (const candidate of Array.isArray(family.candidates) ? family.candidates : []) {
      any = true;
      const row = elem('div', 'compare-family-item');
      const reasons = (Array.isArray(candidate.reasons) ? candidate.reasons : [])
        .map((reason) => t(FAMILY_REASON_LABELS[reason] || reason))
        .join(' · ');
      row.append(
        elem(
          'span',
          'compare-family-title',
          `${sourceLabel} · ${candidate.title || t('（无标题）')} · ${stateText(
            ctx.runText,
            candidate.state,
            candidate.outcome,
          )}`,
        ),
      );
      if (reasons) row.append(elem('span', 'compare-tag', reasons));
      const add = elem('button', 'btn btn-quiet btn-sm compare-add-btn', t('加入对比'));
      add.type = 'button';
      add.dataset.addRunId = candidate.id;
      add.addEventListener('click', () => onAdd(candidate));
      row.append(add);
      section.append(row);
    }
  }
  if (!any) section.append(elem('p', 'hint', t('没有发现可加入的同题族运行。')));
  return section;
}

export function createCompareController(ctx) {
  const { request, notify, errorText, state, ui, showSheet, hideSheet, formatDuration, runText } = ctx;
  let seq = 0;
  let candidates = [];
  let selectedIds = [];
  const viewCtx = { formatDuration, runText };

  function updateChips() {
    if (ui.runCompareChips) {
      ui.runCompareChips.textContent = t('已选 {n}/4', { n: selectedIds.length });
    }
  }

  function syncPickerState() {
    if (!ui.runComparePicker) return;
    for (const input of ui.runComparePicker.querySelectorAll('input[type="checkbox"]')) {
      const checked = selectedIds.includes(input.value);
      input.checked = checked;
      input.disabled = !checked && selectedIds.length >= 4;
    }
    updateChips();
    if (ui.runCompareRunBtn) ui.runCompareRunBtn.disabled = selectedIds.length < 2;
  }

  function renderPicker() {
    if (!ui.runComparePicker) return;
    ui.runComparePicker.replaceChildren();
    for (const run of candidates) {
      const label = document.createElement('label');
      label.className = 'compare-pick';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = run.id;
      input.checked = selectedIds.includes(run.id);
      input.disabled = !input.checked && selectedIds.length >= 4;
      input.addEventListener('change', () => {
        if (input.checked) {
          if (selectedIds.length >= 4) {
            input.checked = false;
            if (ui.runCompareNote) ui.runCompareNote.textContent = t('最多对比 4 条运行。');
            return;
          }
          if (!selectedIds.includes(run.id)) selectedIds.push(run.id);
        } else {
          selectedIds = selectedIds.filter((id) => id !== run.id);
        }
        syncPickerState();
      });
      const text = elem(
        'span',
        'compare-pick-text',
        `${titleOf(run)} · ${stateText(runText, run.state, run.outcome)}`,
      );
      text.title = titleOf(run);
      label.append(input, text);
      ui.runComparePicker.append(label);
    }
    syncPickerState();
  }

  async function addFamilyCandidate(candidate) {
    if (!candidate?.id || selectedIds.includes(candidate.id)) return;
    if (selectedIds.length >= 4) {
      if (ui.runCompareNote) ui.runCompareNote.textContent = t('最多对比 4 条运行。');
      return;
    }
    if (!candidates.some((run) => run.id === candidate.id)) {
      candidates.push({
        id: candidate.id,
        title: candidate.title || '',
        state: candidate.state || '',
        outcome: candidate.outcome || null,
      });
    }
    selectedIds.push(candidate.id);
    renderPicker();
    await loadMatrix();
  }

  function render(data) {
    const runs = Array.isArray(data.runs) ? data.runs : [];
    if (ui.runCompareSub) {
      ui.runCompareSub.textContent = t('对比 {n} 条运行', { n: runs.length });
    }
    const frag = document.createDocumentFragment();
    frag.append(
      elem(
        'p',
        'hint',
        t(
          '对比基于运行记录；没有记录的字段显示未知；费用三态为实测/估算/未知，API 未返回计价时显示未知且不显示金额；最多 4 条并排。',
        ),
      ),
    );
    frag.append(buildMatrixTable(data, viewCtx));
    frag.append(buildAlignmentSection(data, viewCtx));
    frag.append(buildArtifactSection(data));
    frag.append(buildConclusionSection(data));
    frag.append(
      buildFamilySection(data, viewCtx, (candidate) => {
        addFamilyCandidate(candidate).catch((error) => notify(errorText(error), 'error'));
      }),
    );
    if (data.truncated) {
      frag.append(elem('p', 'hint compare-truncated', t('内容较多，已按上限截断显示。')));
    }
    ui.runCompareBody.replaceChildren(frag);
  }

  async function loadMatrix() {
    if (selectedIds.length < 2) {
      if (ui.runCompareNote) ui.runCompareNote.textContent = t('至少选择 2 条运行进行对比。');
      return;
    }
    const mine = (seq += 1);
    if (ui.runCompareNote) ui.runCompareNote.textContent = t('正在对比…');
    if (ui.runCompareBody) ui.runCompareBody.replaceChildren();
    if (ui.runCompareRunBtn) ui.runCompareRunBtn.disabled = true;
    try {
      const data = await request(`/api/runs/compare?ids=${encodeURIComponent(selectedIds.join(','))}`);
      if (mine !== seq) return;
      render(data);
      if (ui.runCompareNote) ui.runCompareNote.textContent = '';
    } catch (error) {
      if (mine !== seq) return;
      if (ui.runCompareNote) ui.runCompareNote.textContent = errorText(error);
      if (ui.runCompareBody) {
        ui.runCompareBody.replaceChildren(elem('p', 'hint', errorText(error)));
      }
    } finally {
      if (mine === seq && ui.runCompareRunBtn) ui.runCompareRunBtn.disabled = selectedIds.length < 2;
    }
  }

  async function open() {
    const current = state.run;
    if (!current?.id) {
      notify(t('先打开一次运行再对比。'));
      return;
    }
    seq += 1;
    candidates = [];
    selectedIds = [];
    if (ui.runCompareNote) ui.runCompareNote.textContent = '';
    if (ui.runCompareBody) ui.runCompareBody.replaceChildren();
    if (ui.runCompareSub) {
      ui.runCompareSub.textContent = t('当前运行：{title}', { title: titleOf(current) });
    }
    if (ui.runCompareRunBtn) ui.runCompareRunBtn.disabled = true;
    showSheet(ui.runCompareDialog);
    const seen = new Set();
    const addRuns = (list) => {
      for (const item of Array.isArray(list) ? list : []) {
        if (!item?.id || seen.has(item.id)) continue;
        seen.add(item.id);
        candidates.push(item);
      }
    };
    addRuns([current]);
    addRuns(state.runs);
    addRuns(state.historyExtra);
    addRuns(state.historySearch?.runs);
    try {
      const data = await request('/api/runs?limit=50');
      addRuns(data.runs);
    } catch (error) {
      if (ui.runCompareNote) ui.runCompareNote.textContent = errorText(error);
    }
    if (candidates.length < 2) {
      selectedIds = candidates.map((run) => run.id);
      if (ui.runComparePicker) ui.runComparePicker.replaceChildren();
      renderPicker();
      if (ui.runCompareNote) {
        ui.runCompareNote.textContent = t('还没有其他运行可以对比。');
      }
      if (ui.runCompareBody) {
        ui.runCompareBody.replaceChildren(elem('p', 'hint', t('还没有其他运行可以对比。')));
      }
      return;
    }
    selectedIds = [candidates[0].id, candidates[1].id];
    renderPicker();
    await loadMatrix();
  }

  function bind() {
    ui.runCompareBtn?.addEventListener('click', () => {
      open().catch((error) => notify(errorText(error), 'error'));
    });
    ui.runCompareRunBtn?.addEventListener('click', () => {
      loadMatrix().catch((error) => notify(errorText(error), 'error'));
    });
    ui.closeRunCompare?.addEventListener('click', () => hideSheet(ui.runCompareDialog));
    ui.runCompareDone?.addEventListener('click', () => hideSheet(ui.runCompareDialog));
  }

  return { open, bind };
}
