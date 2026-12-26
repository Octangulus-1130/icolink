/* icolink · 两次运行对比（P1-1a）
   打开当前运行与另一条历史运行的差异：状态/失败/耗时/步骤/Token/费用/结论。
   没有记录的字段显示「未知」，不补 0；旧 measured $0 费用已由服务端按 unknown 返回。 */

import { t } from '../../i18n.js';
import { elem } from '../dom.js';

function sourceText(source) {
  if (source === 'measured') return t('实测');
  if (source === 'estimated') return t('估算');
  return t('未知');
}

function measureText(side) {
  if (!side || side.value == null || side.source === 'unknown') return t('未知');
  const value = side.value;
  const number = Number(value);
  const text = Number.isFinite(number)
    ? number >= 100
      ? Math.round(number).toLocaleString('en-US')
      : String(Number(number.toFixed(6)))
    : '未知';
  return `${text}（${sourceText(side.source)}）`;
}

function costValueText(side) {
  if (!side || side.value == null || side.source === 'unknown') return t('未知');
  const number = Number(side.value);
  if (!Number.isFinite(number)) return t('未知');
  const fixed = number.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  return `$${fixed || '0'}（${sourceText(side.source)}）`;
}

export function deltaText(delta, formatter) {
  if (delta == null) return t('未知');
  const number = Number(delta);
  if (!Number.isFinite(number)) return t('未知');
  const sign = number > 0 ? '+' : number < 0 ? '-' : '';
  return `${sign}${formatter(Math.abs(number))}`;
}

function stepsText(steps) {
  if (!steps) return t('未知');
  return t('{done} 完成 · {failed} 失败 · {total} 步骤', {
    done: Number(steps.completed) || 0,
    failed: (Number(steps.failed) || 0) + (Number(steps.timedOut) || 0),
    total: Number(steps.total) || 0,
  });
}

function durationLabel(ms, formatDuration) {
  if (ms == null) return t('未知');
  return formatDuration(ms) || t('未知');
}

function compareTable(rows) {
  const table = elem('table', 'stats-table compare-table');
  const head = elem('thead');
  const headRow = elem('tr');
  for (const header of [t('指标'), t('运行 A'), t('运行 B'), t('差异')]) {
    headRow.append(elem('th', '', header));
  }
  head.append(headRow);
  const body = elem('tbody');
  for (const row of rows) {
    const tr = elem('tr');
    for (const cell of row) tr.append(elem('td', '', cell));
    body.append(tr);
  }
  table.append(head, body);
  return table;
}

function renderConclusionDiff(conclusion) {
  const wrap = elem('section', 'compare-section');
  wrap.append(elem('h3', 'ws-heading', t('结论差异')));
  if (!conclusion || conclusion.equal) {
    wrap.append(elem('p', 'hint', t('两次运行的结论文本一致。')));
    return wrap;
  }
  const lines = Array.isArray(conclusion.lines) ? conclusion.lines : [];
  if (!lines.some((line) => line.op !== '=')) {
    wrap.append(elem('p', 'hint', t('两次运行的结论文本一致。')));
    return wrap;
  }
  wrap.append(
    elem(
      'p',
      'hint',
      t('新增 {added} 行，删除 {removed} 行。', {
        added: Number(conclusion.added) || 0,
        removed: Number(conclusion.removed) || 0,
      }),
    ),
  );
  if (conclusion.truncated) {
    wrap.append(elem('p', 'hint', t('差异过长，只显示前 {n} 行。', { n: lines.length })));
  }
  const list = elem('div', 'compare-diff');
  for (const line of lines) {
    const op = line.op === '+' || line.op === '-' ? line.op : '=';
    const cls = op === '+' ? 'is-add' : op === '-' ? 'is-del' : 'is-eq';
    list.append(elem('div', `compare-diff-line ${cls}`, `${op === '=' ? ' ' : op} ${line.text || ''}`));
  }
  wrap.append(list);
  return wrap;
}

function buildCompareRow(label, left, right, diff) {
  return [label, left, right, diff];
}
function deltaCell(delta, formatter, source) {
  const text = deltaText(delta, formatter);
  return source === 'estimated' ? `${text}（${t('估算')}）` : text;
}
export function moneyText(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return t('未知');
  const fixed = Math.abs(number).toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  return `${number < 0 ? '-' : ''}$${fixed || '0'}`;
}
function failureText(list) {
  return list
    .map((item) => `${item.harnessId || item.stepId || '?'}: ${item.error || item.reason || item.state}`)
    .join('\n')
    .slice(0, 600);
}
function sameText(value) {
  return value ? t('一致') : t('不同');
}
function rowStatus(data, runText) {
  return buildCompareRow(
    t('状态'),
    runText(data.status?.left?.state, data.status?.left?.outcome),
    runText(data.status?.right?.state, data.status?.right?.outcome),
    sameText(data.status?.equal),
  );
}
function rowDuration(data, formatDuration) {
  return buildCompareRow(
    t('耗时'),
    durationLabel(data.duration?.leftMs, formatDuration),
    durationLabel(data.duration?.rightMs, formatDuration),
    deltaText(data.duration?.deltaMs, (value) => durationLabel(value, formatDuration)),
  );
}
function rowFailures(data) {
  return buildCompareRow(
    t('失败'),
    String(data.failures?.left?.length || 0),
    String(data.failures?.right?.length || 0),
    sameText(data.failures?.equal),
  );
}
function rowTokens(data) {
  return buildCompareRow(
    t('Token'),
    measureText(data.tokens?.left),
    measureText(data.tokens?.right),
    deltaCell(
      data.tokens?.delta,
      (value) => Math.round(Number(value)).toLocaleString('en-US'),
      data.tokens?.deltaSource,
    ),
  );
}
function rowCost(data) {
  return buildCompareRow(
    t('费用'),
    costValueText(data.cost?.left),
    costValueText(data.cost?.right),
    deltaCell(data.cost?.delta, moneyText, data.cost?.deltaSource),
  );
}
export function qualityCell(verdict) {
  if (!verdict) return t('未知');
  if (verdict === 'ok') return t('正常');
  if (verdict === 'defective') return t('有问题');
  if (verdict === 'attention') return t('需要留意');
  return String(verdict);
}
function rowQuality(data) {
  return buildCompareRow(
    t('质量'),
    qualityCell(data.quality?.left),
    qualityCell(data.quality?.right),
    sameText(data.quality?.equal),
  );
}
function buildRows(data, formatDuration, runText) {
  return [
    rowStatus(data, runText),
    rowDuration(data, formatDuration),
    buildCompareRow(t('步骤'), stepsText(data.steps?.left), stepsText(data.steps?.right), ''),
    rowFailures(data),
    rowTokens(data),
    rowCost(data),
    rowQuality(data),
  ];
}

function failureNotes(data) {
  const notes = [];
  for (const [label, list] of [
    [t('A 的失败'), data.failures?.left],
    [t('B 的失败'), data.failures?.right],
  ]) {
    if (Array.isArray(list) && list.length) {
      notes.push(elem('p', 'field-note compare-failures', `${label}：${failureText(list)}`));
    }
  }
  return notes;
}

export function createCompareController(ctx) {
  const { request, notify, errorText, state, ui, showSheet, hideSheet, formatDuration, runText } = ctx;
  let seq = 0;

  function titleOf(run) {
    if (!run) return '';
    const title =
      String(run.title || run.prompt || '')
        .trim()
        .split('\n')[0] ||
      run.id ||
      '';
    return title.slice(0, 46);
  }

  function render(data) {
    const left = data.left || {};
    const right = data.right || {};
    ui.compareSub.textContent = t('A：{a} · B：{b}', { a: titleOf(left), b: titleOf(right) });
    const frag = document.createDocumentFragment();
    frag.append(elem('p', 'hint', t('对比基于两份运行记录；没有记录的字段显示未知。')));
    frag.append(compareTable(buildRows(data, formatDuration, runText)));
    for (const note of failureNotes(data)) frag.append(note);
    frag.append(renderConclusionDiff(data.conclusion));
    ui.compareBody.replaceChildren(frag);
  }

  async function loadCompare() {
    const current = state.run;
    const otherId = ui.compareTarget.value;
    if (!current?.id || !otherId) return;
    const mine = (seq += 1);
    ui.compareNote.textContent = t('正在对比…');
    ui.compareBody.replaceChildren();
    ui.compareRunBtn.disabled = true;
    try {
      const data = await request(
        `/api/runs/${encodeURIComponent(current.id)}/compare/${encodeURIComponent(otherId)}`,
      );
      if (mine !== seq) return;
      render(data);
      ui.compareNote.textContent = '';
    } catch (error) {
      if (mine !== seq) return;
      ui.compareNote.textContent = errorText(error);
      ui.compareBody.replaceChildren(elem('p', 'hint', errorText(error)));
    } finally {
      if (mine === seq) ui.compareRunBtn.disabled = false;
    }
  }

  async function open() {
    const current = state.run;
    if (!current?.id) {
      notify(t('先打开一次运行再对比。'));
      return;
    }
    ui.compareNote.textContent = '';
    ui.compareBody.replaceChildren();
    ui.compareSub.textContent = t('当前运行：{title}', { title: titleOf(current) });
    ui.compareTarget.replaceChildren();
    ui.compareRunBtn.disabled = true;
    showSheet(ui.compareDialog);
    const seen = new Set([current.id]);
    const candidates = [];
    const addRuns = (list) => {
      for (const item of Array.isArray(list) ? list : []) {
        if (!item?.id || seen.has(item.id)) continue;
        seen.add(item.id);
        candidates.push(item);
      }
    };
    addRuns(state.runs);
    addRuns(state.historyExtra);
    addRuns(state.historySearch?.runs);
    try {
      const data = await request('/api/runs?limit=50');
      addRuns(data.runs);
    } catch (error) {
      ui.compareNote.textContent = errorText(error);
    }
    for (const item of candidates) {
      const label = `${titleOf(item)} · ${item.id} · ${runText(item.state, item.outcome)}`;
      ui.compareTarget.append(new Option(label, item.id));
    }
    if (!candidates.length) {
      ui.compareNote.textContent = t('还没有其他运行可以对比。');
      ui.compareBody.replaceChildren(elem('p', 'hint', t('还没有其他运行可以对比。')));
      return;
    }
    ui.compareRunBtn.disabled = false;
    await loadCompare();
  }

  function bind() {
    ui.compareBtn?.addEventListener('click', () => {
      open().catch((error) => notify(errorText(error), 'error'));
    });
    ui.compareRunBtn?.addEventListener('click', () => {
      loadCompare().catch((error) => notify(errorText(error), 'error'));
    });
    ui.closeCompare?.addEventListener('click', () => hideSheet(ui.compareDialog));
    ui.compareDone?.addEventListener('click', () => hideSheet(ui.compareDialog));
  }

  return { open, bind };
}
