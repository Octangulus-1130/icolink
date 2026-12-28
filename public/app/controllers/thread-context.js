/* icolink · 话题上下文管理（P2-2）
   发送前查看哪些轮次会注入 / 摘要截断 / 省略；锁定关键轮次、固定约束；
   从某一轮分叉出新话题（复制此前历史并改写本条重发，原话题只读不变）。
   所有渲染都用 textContent / DOM API，不拼 HTML。 */

import { t } from '../../i18n.js';
import { elem } from '../dom.js';

let ui, state, request, notify, errorText, loadRun;
let seq = 0;
let currentData = null;
let forkTurn = 0;
let forkDraft = '';
let panelOpen = false;
let saving = false;
let saveQueue = Promise.resolve();

export function createThreadContextController(ctx) {
  ({ ui, state, request, notify, errorText, loadRun } = ctx);
  return { sync, refresh: () => reload(state.run?.id || '') };
}

function promptOfTurn(run, turn) {
  const list = Array.isArray(state.threadTurns) ? state.threadTurns : [];
  const hit = list.find((item) => Number(item?.run?.turn) === Number(turn));
  if (hit?.run?.prompt) return String(hit.run.prompt);
  if (Number(run?.turn) === Number(turn)) return String(run.prompt || '');
  return '';
}

async function reload(runId, { silent = false } = {}) {
  if (!runId || !ui.threadContext) return;
  const mine = (seq += 1);
  try {
    const data = await request(`/api/runs/${encodeURIComponent(runId)}/context`);
    if (mine !== seq || state.run?.id !== runId) return;
    currentData = data;
    state.threadContext = data;
    render();
  } catch (error) {
    if (mine !== seq) return;
    if (!silent && error?.code !== 'unauthorized') {
      // 背景加载失败不打断界面，留一句可读提示即可。
      currentData = null;
      ui.threadContext.hidden = true;
      if (error?.code && error.code !== 'not_found') notify(errorText(error), 'error');
    }
  }
}

function sync(run) {
  currentData = null;
  forkTurn = 0;
  forkDraft = '';
  panelOpen = false;
  saving = false;
  if (ui.threadContext) ui.threadContext.removeAttribute('aria-busy');
  if (!run?.id || !ui.threadContext) {
    if (ui.threadContext) {
      ui.threadContext.hidden = true;
      ui.threadContext.replaceChildren();
    }
    return;
  }
  reload(run.id);
}

function setBusy(busy) {
  saving = busy;
  const box = ui.threadContext;
  if (!box) return;
  if (busy) box.setAttribute('aria-busy', 'true');
  else box.removeAttribute('aria-busy');
  for (const node of box.querySelectorAll('button, input, select, textarea')) {
    if (node.dataset.alwaysDisabled === '1') continue;
    node.disabled = busy;
  }
}

/**
 * P2-09：上下文保存串行化。每次操作都在执行时读取最新 currentData 再合并，
 * 快速连点「添加文件引用 → 添加知识引用」不会互相覆盖；在途期间按钮禁用并
 * 标 aria-busy，失败有 toast 出口。
 */
function mutateContext(runId, mutate) {
  const task = saveQueue.then(async () => {
    if (state.run?.id !== runId || !currentData?.context) return false;
    const base = {
      locks: [...(Array.isArray(currentData.locks) ? currentData.locks : [])],
      pins: [...(Array.isArray(currentData.pins) ? currentData.pins : [])],
      refs: [...(Array.isArray(currentData.refs) ? currentData.refs : [])],
    };
    const next = mutate(base);
    if (!next) return false;
    seq += 1;
    setBusy(true);
    try {
      const data = await request(`/api/runs/${encodeURIComponent(runId)}/context`, {
        method: 'POST',
        body: next,
      });
      if (state.run?.id !== runId) return false;
      currentData = data;
      state.threadContext = data;
      notify(t('已保存话题上下文设置。'), 'ok');
      setBusy(false);
      render();
      return true;
    } catch (error) {
      if (state.run?.id === runId && error?.code !== 'unauthorized') notify(errorText(error), 'error');
      return false;
    } finally {
      // 只清理本次 run 自己留下的 busy：旧运行晚回不能把新运行面板的禁用态提前清掉。
      if (state.run?.id === runId && saving) setBusy(false);
    }
  });
  saveQueue = task.catch(() => false);
  return task;
}

const REF_REASON_TEXT = {
  missing: '工作区内的文件不存在或不可读',
  binary: '文件内容像二进制，拒绝作为文本引用',
  too_large: '文件超过引用大小上限，拒绝读取',
  unsupported_type: '这类文件不做文本抽取',
  sensitive_path: '这类敏感文件禁止作为话题引用',
  invalid_path: '文件路径不合法',
  symlink: '引用路径不能是符号链接或 Junction',
  outside: '文件不在本次运行的工作目录内',
  not_file: '只能引用普通文件',
  no_cwd: '运行工作目录不可用',
  empty: '引用文件没有可注入的文本内容',
  knowledge_store_missing: '知识存储未初始化',
  no_results: '当前范围内没有检索到知识',
  knowledge_error: '知识检索失败',
  scope_missing: '缺少可用的知识检索范围',
  budget_omitted: '参考索引超出长度预算，未注入',
  index_only: '长度预算紧张：仅列出索引，未注入摘录',
  file_truncated: '文件超过前缀上限，仅读取前缀',
  excerpt_truncated: '仅注入了按相关性选出的部分摘录',
  excerpt_budget: '长度预算只够注入部分摘录',
  hardlink: '硬链接别名可能把工作区外或敏感内容带进上下文，禁止作为话题引用',
  changed: '文件在校验与读取之间被替换，已拒绝读取（请重试）',
  range_outside_prefix: '请求的行范围超出已读取的 20000 字前缀',
};

function refStatusText(item) {
  const status =
    item.status === 'injected' ? t('已注入') : item.status === 'truncated' ? t('已截断') : t('已跳过');
  const reasonKey = REF_REASON_TEXT[item.reasonCode];
  return reasonKey ? `${status} · ${t(reasonKey)}` : status;
}

function refSummaryText(item) {
  if (item.kind === 'knowledge') {
    const title = Array.isArray(item.entries) && item.entries[0]?.title ? ` · ${item.entries[0].title}` : '';
    return `${t('知识：{query}', { query: item.query })}${title}`;
  }
  const range =
    item.from || item.to
      ? ` ${t('（第 {from}–{to} 行）', { from: item.from || 1, to: item.to || '∞' })}`
      : '';
  return `${t('文件：{path}', { path: item.path })}${range}`;
}

/** P2-11：按后端 noteCode + 参数拼当前语言的参考预算说明，旧记录回退 note。 */
function resolutionNoteText(resolution) {
  const params =
    resolution?.noteParams && typeof resolution.noteParams === 'object' ? resolution.noteParams : {};
  if (resolution?.noteCode === 'refs_budget_omitted') {
    return t('（参考引用 {total} 条因单条指令长度上限未注入）', { total: params.total ?? 0 });
  }
  if (resolution?.noteCode === 'refs_index_only') {
    const base = t('（参考索引预算紧张：仅列出 {included} 条引用的路径/知识索引，未注入摘录）', {
      included: params.included ?? 0,
    });
    return params.omitted > 0
      ? base + t('；另有 {omitted} 条因长度预算未注入', { omitted: params.omitted })
      : base;
  }
  if (resolution?.noteCode === 'refs_some_omitted') {
    return t('（另有 {omitted} 条参考引用因长度预算未注入）', { omitted: params.omitted ?? 0 });
  }
  return resolution?.note || '';
}

async function submitFork(runId, turn, prompt) {
  const text = String(prompt || '').trim();
  if (!text) {
    notify(t('指令不能为空。'), 'error');
    return;
  }
  try {
    const data = await request(`/api/runs/${encodeURIComponent(runId)}/fork`, {
      method: 'POST',
      body: { turn, prompt: text },
      timeout: 120_000,
    });
    forkTurn = 0;
    forkDraft = '';
    notify(t('已从第 {n} 轮分叉出新话题。', { n: turn }), 'ok');
    if (data?.run?.id) await Promise.resolve(loadRun?.(data.run.id));
    else await reload(runId);
  } catch (error) {
    if (error?.code !== 'unauthorized') notify(errorText(error), 'error');
  }
}

function statusLabel(turn) {
  if (turn.locked) return turn.injected ? t('已锁定并注入') : t('已锁定但预算不足');
  if (!turn.injected) return t('已省略');
  if (turn.truncated) return t('已注入（摘要截断）');
  return t('已注入');
}

function positiveIntOrNull(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const n = Number(text);
  return Number.isInteger(n) && n >= 1 && n <= 1_000_000 ? n : NaN;
}

function selectField(labelKey, className, options) {
  const label = elem('label', 'field-note thread-ref-filter');
  label.append(elem('span', null, t(labelKey)));
  const select = elem('select', className);
  select.setAttribute('aria-label', t(labelKey));
  for (const [value, text] of options) {
    const option = new Option(t(text), value);
    select.append(option);
  }
  label.append(select);
  return { label, select };
}

// eslint-disable-next-line complexity, max-lines-per-function -- 话题上下文面板各区块线性渲染集中一处
function render() {
  const box = ui.threadContext;
  const run = state.run;
  if (!box) return;
  if (!run?.id || !currentData?.context) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  const context = currentData.context;
  const turns = Array.isArray(context.turns) ? context.turns : [];
  const locks = Array.isArray(currentData.locks) ? currentData.locks : [];
  const pins = Array.isArray(currentData.pins) ? currentData.pins : [];
  const refs = Array.isArray(currentData.refs) ? currentData.refs : [];
  const resolution = currentData.refsResolution || {
    mode: 'none',
    items: [],
    maxChars: 0,
    usedChars: 0,
    note: '',
    noteCode: '',
    noteParams: null,
  };
  const forked = run.forkedFrom && typeof run.forkedFrom === 'object' ? run.forkedFrom : null;
  // P1-02：单轮话题也显示面板（默认折叠在 <details> 里），首轮就能添加固定约束/
  // 文件或知识引用，也能从第 1 轮分叉。
  box.hidden = false;
  const details = elem('details', 'thread-context-panel');
  details.open = Boolean(forkTurn) || panelOpen;
  details.addEventListener('toggle', () => {
    panelOpen = details.open;
  });
  const summary = elem('summary', 'thread-context-summary');
  const omittedCount = context.omittedTurns || 0;
  const lockCount = locks.length;
  const pinCount = pins.length;
  const extraBits = [];
  if (omittedCount) extraBits.push(t('省略 {n} 轮', { n: omittedCount }));
  if (lockCount) extraBits.push(t('锁定 {n} 轮', { n: lockCount }));
  if (pinCount) extraBits.push(t('固定约束 {n} 条', { n: pinCount }));
  const summaryLine =
    t('将注入 {injected}/{total} 轮 · 引用 {refs} 条', {
      injected: turns.filter((item) => item.injected).length,
      total: turns.length,
      refs: refs.length,
    }) + (extraBits.length ? ` · ${extraBits.join(' · ')}` : '');
  summary.append(
    elem('span', 'thread-context-title', t('话题上下文')),
    elem('span', 'field-note', summaryLine),
  );
  summary.hidden = false;
  summary.title = t('将注入 {injected}/{total} 轮；省略 {omitted} 轮；锁定 {locks} 轮；固定约束 {pins} 条', {
    injected: turns.filter((item) => item.injected).length,
    total: turns.length,
    omitted: omittedCount,
    locks: lockCount,
    pins: pinCount,
  });
  details.append(summary);
  const body = elem('div', 'thread-context-body');
  body.append(
    elem(
      'p',
      'field-note thread-context-budget-note',
      t('发送时若本轮指令或材料较长，会按剩余命令行预算进一步整轮省略。'),
    ),
  );
  if (forked?.threadId) {
    body.append(
      elem(
        'p',
        'field-note thread-context-forked',
        t('分叉自话题 {thread} 第 {turn} 轮（已复制此前 {n} 轮历史）', {
          thread: forked.threadId,
          turn: forked.turn || 1,
          n: forked.copiedTurns ?? Math.max(0, (forked.turn || 1) - 1),
        }),
      ),
    );
  }
  const list = elem('ul', 'thread-context-turns');
  for (const turn of turns) {
    const li = elem('li', `thread-context-turn${turn.locked ? ' is-locked' : ''}`);
    li.append(
      elem('span', 'thread-context-turn-label', t('第 {n} 轮', { n: turn.turn })),
      elem('span', 'field-note', statusLabel(turn)),
    );
    const actions = elem('span', 'thread-context-actions');
    const lockBtn = elem('button', 'btn btn-quiet btn-sm', turn.locked ? t('取消锁定') : t('锁定轮次'));
    lockBtn.type = 'button';
    lockBtn.addEventListener('click', () => {
      const n = Number(turn.turn);
      mutateContext(run.id, ({ locks: latestLocks, pins: latestPins, refs: latestRefs }) => ({
        locks: latestLocks.some((value) => Number(value) === n)
          ? latestLocks.filter((value) => Number(value) !== n)
          : [...latestLocks, n],
        pins: latestPins,
        refs: latestRefs,
      }));
    });
    const forkBtn = elem('button', 'btn btn-quiet btn-sm', t('从这一轮分叉'));
    forkBtn.type = 'button';
    forkBtn.addEventListener('click', () => {
      forkTurn = Number(turn.turn);
      forkDraft = promptOfTurn(run, turn.turn);
      render();
    });
    actions.append(lockBtn, forkBtn);
    li.append(actions);
    list.append(li);
  }
  body.append(list);

  if (forkTurn) {
    const editor = elem('div', 'thread-fork-editor');
    const forkId = `thread-fork-input-${run.id}`;
    const forkLabel = elem(
      'label',
      'field-note thread-fork-label',
      t('从第 {n} 轮分叉：复制此前历史到新话题，可修改这一轮后重发（原话题不变）', {
        n: forkTurn,
      }),
    );
    forkLabel.htmlFor = forkId;
    const area = elem('textarea', 'thread-fork-input');
    area.id = forkId;
    area.rows = 3;
    area.maxLength = 20_000;
    area.value = forkDraft;
    area.addEventListener('input', () => {
      forkDraft = area.value;
    });
    const actions = elem('div', 'thread-fork-actions');
    const submit = elem('button', 'btn btn-primary btn-sm', t('分叉并重发'));
    submit.type = 'button';
    submit.addEventListener('click', () => {
      submitFork(run.id, forkTurn, forkDraft);
    });
    const cancel = elem('button', 'btn btn-quiet btn-sm', t('取消'));
    cancel.type = 'button';
    cancel.addEventListener('click', () => {
      forkTurn = 0;
      forkDraft = '';
      render();
    });
    actions.append(submit, cancel);
    editor.append(forkLabel, area, actions);
    body.append(editor);
  }

  const pinsBox = elem('div', 'thread-context-pins');
  const pinsId = `thread-pins-input-${run.id}`;
  const pinsLabel = elem('label', 'field-note', t('固定约束（每行一条，最多 8 条；优先保留并计入截断说明）'));
  pinsLabel.htmlFor = pinsId;
  pinsBox.append(pinsLabel);
  const pinsInput = elem('textarea', 'thread-pins-input');
  pinsInput.id = pinsId;
  pinsInput.rows = 2;
  pinsInput.maxLength = 4_000;
  pinsInput.value = pins.join('\n');
  pinsInput.placeholder = t('例如：所有输出使用中文；不要修改工作区外文件');
  const save = elem('button', 'btn btn-quiet btn-sm', t('保存上下文设置'));
  save.type = 'button';
  save.addEventListener('click', () => {
    const nextPins = pinsInput.value
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    mutateContext(run.id, ({ locks: latestLocks, refs: latestRefs }) => ({
      locks: latestLocks,
      pins: nextPins,
      refs: latestRefs,
    }));
  });
  pinsBox.append(pinsInput, save);
  body.append(pinsBox);

  const refsBox = elem('div', 'thread-context-refs');
  refsBox.append(
    elem('label', 'field-note', t('上下文引用（最多 6 条；仅保存路径/查询元数据，不保存正文）')),
  );
  if (resolution.maxChars) {
    refsBox.append(
      elem(
        'p',
        'field-note thread-refs-note',
        t('参考索引占用 {used}/{max} 字符', {
          used: resolution.usedChars || 0,
          max: resolution.maxChars,
        }),
      ),
    );
  }
  const noteText = resolutionNoteText(resolution);
  if (noteText) {
    refsBox.append(elem('p', 'field-note thread-refs-note', noteText));
  }
  const statusByRef = new Map(
    (Array.isArray(resolution.items) ? resolution.items : []).map((item) => [item.id, item]),
  );
  const refList = elem('ul', 'thread-context-turns thread-refs-list');
  for (const ref of refs) {
    const status = statusByRef.get(ref.id);
    const li = elem('li', 'thread-context-turn thread-ref-item');
    li.append(
      elem('span', 'thread-ref-label', refSummaryText(ref)),
      elem('span', 'field-note', status ? refStatusText(status) : t('未解析')),
    );
    const remove = elem('button', 'btn btn-quiet btn-sm', t('移除引用'));
    remove.type = 'button';
    remove.addEventListener('click', () => {
      mutateContext(run.id, ({ locks: latestLocks, pins: latestPins, refs: latestRefs }) => ({
        locks: latestLocks,
        pins: latestPins,
        refs: latestRefs.filter((item) => item.id !== ref.id),
      }));
    });
    const actions = elem('span', 'thread-context-actions');
    actions.append(remove);
    li.append(actions);
    refList.append(li);
  }
  refsBox.append(refList);
  if (refs.length < 6) {
    const addRow = elem('div', 'thread-ref-add');
    const pathInput = elem('input', 'thread-ref-file-input');
    pathInput.type = 'text';
    pathInput.maxLength = 300;
    pathInput.placeholder = t('相对工作区的文件路径，如 docs/notes.md');
    pathInput.setAttribute('aria-label', t('相对工作区的文件路径'));
    const fromInput = elem('input', 'thread-ref-file-from thread-ref-range');
    fromInput.type = 'number';
    fromInput.min = '1';
    fromInput.max = '1000000';
    fromInput.step = '1';
    fromInput.placeholder = t('起始行（可选）');
    fromInput.setAttribute('aria-label', t('起始行（可选）'));
    const toInput = elem('input', 'thread-ref-file-to thread-ref-range');
    toInput.type = 'number';
    toInput.min = '1';
    toInput.max = '1000000';
    toInput.step = '1';
    toInput.placeholder = t('结束行（可选）');
    toInput.setAttribute('aria-label', t('结束行（可选）'));
    const addFile = elem('button', 'btn btn-quiet btn-sm', t('添加文件引用'));
    addFile.type = 'button';
    addFile.addEventListener('click', () => {
      const value = String(pathInput.value || '').trim();
      if (!value) {
        notify(t('请填写相对工作区的文件路径。'), 'error');
        return;
      }
      const from = positiveIntOrNull(fromInput.value);
      const to = positiveIntOrNull(toInput.value);
      if (Number.isNaN(from) || Number.isNaN(to) || (from && to && from > to)) {
        notify(t('行范围不合法：起始行必须是不小于 1 的整数，且不能大于结束行。'), 'error');
        return;
      }
      const ref = {
        kind: 'workspace-file',
        path: value,
        ...(from ? { from } : {}),
        ...(to ? { to } : {}),
      };
      mutateContext(run.id, ({ locks: latestLocks, pins: latestPins, refs: latestRefs }) =>
        latestRefs.length >= 6 ? null : { locks: latestLocks, pins: latestPins, refs: [...latestRefs, ref] },
      );
    });
    addRow.append(pathInput, fromInput, toInput, addFile);
    refsBox.append(addRow);

    const knowRow = elem('div', 'thread-ref-add');
    const queryInput = elem('input', 'thread-ref-knowledge-input');
    queryInput.type = 'text';
    queryInput.maxLength = 100;
    queryInput.placeholder = t('检索当前项目/工作区/话题范围内的知识');
    queryInput.setAttribute('aria-label', t('知识引用检索查询'));
    const typeField = selectField('知识类型', 'thread-ref-knowledge-type', [
      ['', '全部类型'],
      ['fact', '事实'],
      ['conclusion', '结论'],
      ['question', '待验证'],
      ['failure', '失败'],
      ['suggestion', '建议'],
    ]);
    const stageField = selectField('阶段', 'thread-ref-knowledge-stage', [
      ['', '全部阶段'],
      ['draft', '草稿'],
      ['confirmed', '已确认阶段'],
    ]);
    const verifyField = selectField('核验状态', 'thread-ref-knowledge-verification', [
      ['', '全部状态'],
      ['pending', '待验证'],
      ['verified', '已验证'],
      ['disputed', '有争议'],
    ]);
    const addKnowledge = elem('button', 'btn btn-quiet btn-sm', t('添加知识引用'));
    addKnowledge.type = 'button';
    addKnowledge.addEventListener('click', () => {
      const value = String(queryInput.value || '').trim();
      if (!value) {
        notify(t('请填写知识检索查询。'), 'error');
        return;
      }
      const ref = {
        kind: 'knowledge',
        query: value,
        ...(typeField.select.value ? { type: typeField.select.value } : {}),
        ...(stageField.select.value ? { stage: stageField.select.value } : {}),
        ...(verifyField.select.value ? { verification: verifyField.select.value } : {}),
      };
      mutateContext(run.id, ({ locks: latestLocks, pins: latestPins, refs: latestRefs }) =>
        latestRefs.length >= 6 ? null : { locks: latestLocks, pins: latestPins, refs: [...latestRefs, ref] },
      );
    });
    knowRow.append(queryInput, typeField.label, stageField.label, verifyField.label, addKnowledge);
    refsBox.append(knowRow);
  }
  body.append(refsBox);
  details.append(body);
  box.replaceChildren(details);
  if (saving) setBusy(true);
}
