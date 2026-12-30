/* eslint-disable max-lines-per-function -- H1.2 提问卡渲染/草稿状态/提交/错误处理集中一处便于核对一致性。 */
/* H1.2 线程内联「向你提问」卡（非模态）：一句问题 + 选项按钮/多选 + 可选补充输入 + 提交。
   已答后收成简洁结果；loading 防连点；409/过期/网络错误内联提示；不显示技术字段/ID。 */
import { t } from '../../i18n.js';
import { elem } from '../dom.js';
import {
  askUserCardModel,
  askUserEndpoint,
  askUserErrorInfo,
  askUserList,
  validateAskUserDraft,
} from '../ask-user-model.js';

export function createAskUserCards({
  host,
  request,
  onRefreshRun = () => {},
  onApplyRun = () => false,
  onPendingChange = () => {},
  onLocate = () => {},
} = {}) {
  const box = host || document.getElementById('ask-user-cards');
  let runRef = null;
  let lastSig = '';
  let lastPendingSig = '';
  let currentRunId = '';
  let modelsCache = new Map();
  const drafts = new Map();
  let bound = false;

  function keyOf(runId, nodeId) {
    return `${runId}:${nodeId}`;
  }

  function draftFor(key, _model) {
    let draft = drafts.get(key);
    if (!draft) {
      draft = {
        selected: [],
        freeText: '',
        busy: false,
        error: '',
        notice: '',
      };
      drafts.set(key, draft);
    }
    return draft;
  }

  function buildCard(runId, model) {
    const key = keyOf(runId, model.nodeId);
    const draft = draftFor(key, model);
    const card = elem('article', 'ask-user-card');
    card.dataset.askKey = key;
    card.dataset.nodeId = model.nodeId;
    card.dataset.status = model.status;
    card.setAttribute('role', 'group');
    card.setAttribute('aria-label', t('向你提问：{question}', { question: model.question }));

    const head = elem('header', 'ask-head');
    const titleWrap = elem('div', 'ask-title-wrap');
    titleWrap.append(elem('strong', 'ask-title', model.title));
    const badge = elem('span', 'ask-badge', model.badgeLabel);
    badge.dataset.status = model.status;
    head.append(titleWrap, badge);
    card.append(head);

    card.append(elem('p', 'ask-question', model.question));

    if (model.pending) {
      if (model.options.length) {
        const optionList = elem('div', 'ask-options');
        optionList.setAttribute('role', 'group');
        optionList.setAttribute('aria-label', t('选项'));
        for (const option of model.options) {
          const active = draft.selected.includes(option.id);
          const button = elem('button', 'ask-option');
          button.type = 'button';
          button.dataset.action = 'ask-toggle-option';
          button.dataset.optionId = option.id;
          button.setAttribute('aria-pressed', String(active));
          button.classList.toggle('is-selected', active);
          const labelRow = elem('span', 'ask-option-label');
          labelRow.append(elem('span', null, option.label));
          if (model.recommendedId === option.id) {
            labelRow.append(elem('span', 'ask-recommended', t('推荐')));
          }
          button.append(labelRow);
          if (option.description) button.append(elem('span', 'ask-option-desc', option.description));
          button.disabled = draft.busy;
          optionList.append(button);
        }
        card.append(optionList);
      } else {
        card.append(elem('p', 'ask-hint', t('请直接写下你的回答。')));
      }
      if (model.allowFreeText) {
        const field = elem('label', 'ask-free-field');
        field.append(elem('span', 'ask-free-label', t('补充回答（可选）')));
        const area = elem('textarea', 'ask-free-input');
        area.rows = 2;
        area.maxLength = 2000;
        area.dataset.askField = 'freeText';
        area.setAttribute('aria-label', t('补充回答（可选）'));
        area.placeholder = model.options.length
          ? t('也可以补充你的想法（最多 2000 字）')
          : t('写下你的回答（最多 2000 字）');
        area.value = draft.freeText || '';
        area.disabled = draft.busy;
        field.append(area);
        card.append(field);
      }
      const controls = elem('div', 'ask-actions');
      const validation = validateAskUserDraft(model, draft);
      const submit = elem(
        'button',
        'btn btn-primary btn-sm ask-submit',
        draft.busy ? t('正在提交…') : t('提交回答'),
      );
      submit.type = 'button';
      submit.dataset.action = 'ask-submit';
      submit.disabled = draft.busy || !validation.ok;
      submit.setAttribute('aria-busy', draft.busy ? 'true' : 'false');
      const locate = elem('button', 'btn btn-quiet btn-sm ask-locate', t('定位节点'));
      locate.type = 'button';
      locate.dataset.action = 'ask-locate';
      locate.disabled = draft.busy;
      controls.append(submit, locate);
      card.append(controls);
      if (draft.notice) {
        const note = elem('p', 'ask-notice', draft.notice);
        note.setAttribute('role', 'status');
        card.append(note);
      }
      if (draft.error) {
        const err = elem('p', 'ask-error', draft.error);
        err.setAttribute('role', 'alert');
        card.append(err);
      }
    } else if (model.resultText) {
      card.append(elem('p', 'ask-result', model.resultText));
    } else if (model.status === 'expired') {
      card.append(elem('p', 'ask-result', t('已超时，不会自动选择任何答案。')));
    } else if (model.status === 'cancelled' || model.status === 'orphaned') {
      card.append(elem('p', 'ask-result', t('这个问题已取消，不会自动回答。')));
    }
    return card;
  }

  function render(force = false) {
    if (!box) return;
    const run = runRef;
    if (!run?.id) {
      box.hidden = true;
      box.replaceChildren();
      lastSig = '';
      lastPendingSig = '';
      modelsCache = new Map();
      return;
    }
    const entries = askUserList(run);
    const tasks = Array.isArray(run.graph?.tasks) ? run.graph.tasks : [];
    const nodeById = new Map(tasks.map((task) => [task?.id, task]));
    const models = entries
      .map((entry) => askUserCardModel(entry, { runId: run.id, node: nodeById.get(entry.nodeId) }))
      .filter(Boolean);
    modelsCache = new Map(models.map((model) => [keyOf(run.id, model.nodeId), model]));
    if (!models.length) {
      box.hidden = true;
      box.replaceChildren();
      lastSig = '';
      if (lastPendingSig) {
        lastPendingSig = '';
        onPendingChange({ runId: run.id, pending: 0 });
      }
      return;
    }
    const pendingSig = models
      .filter((model) => model.pending)
      .map((model) => `${run.id}:${model.nodeId}`)
      .sort()
      .join(',');
    if (pendingSig !== lastPendingSig) {
      lastPendingSig = pendingSig;
      onPendingChange({ runId: run.id, pending: pendingSig ? pendingSig.split(',').length : 0 });
    }
    const sig = JSON.stringify([
      run.id,
      models.map((model) => [
        model.nodeId,
        model.status,
        model.question,
        model.options,
        model.allowMultiple,
        model.allowFreeText,
        model.recommendedId,
        model.resultText,
        (() => {
          const d = drafts.get(keyOf(run.id, model.nodeId));
          return d ? [d.selected, d.busy, d.error, d.notice] : null;
        })(),
      ]),
    ]);
    if (!force && sig === lastSig) return;
    lastSig = sig;
    box.hidden = false;
    const frag = document.createDocumentFragment();
    for (const model of models) frag.append(buildCard(run.id, model));
    box.replaceChildren(frag);
  }

  function refreshDraftControls(card, model) {
    const key = keyOf(model.runId || runRef?.id || '', model.nodeId);
    const draft = draftFor(key, model);
    const validation = validateAskUserDraft(model, draft);
    const submit = card.querySelector('.ask-submit');
    if (submit) submit.disabled = draft.busy || !validation.ok;
  }

  function currentRun() {
    return runRef;
  }

  function handleClick(event) {
    const btn = event.target instanceof Element ? event.target.closest('[data-action]') : null;
    if (!btn || btn.disabled) return;
    const run = currentRun();
    if (!run?.id) return;
    const card = btn.closest('.ask-user-card');
    const nodeId = card?.dataset.nodeId || '';
    const key = keyOf(run.id, nodeId);
    const model = modelsCache.get(key);
    if (!model) return;
    const action = btn.dataset.action;
    if (action === 'ask-locate') {
      onLocate(nodeId);
      return;
    }
    if (action === 'ask-toggle-option') {
      if (!model.pending) return;
      const draft = draftFor(key, model);
      if (draft.busy) return;
      const id = btn.dataset.optionId || '';
      if (model.allowMultiple) {
        draft.selected = draft.selected.includes(id)
          ? draft.selected.filter((item) => item !== id)
          : [...draft.selected, id];
      } else {
        draft.selected = draft.selected.includes(id) ? [] : [id];
      }
      draft.error = '';
      draft.notice = '';
      render(true);
      box
        ?.querySelector(`.ask-user-card[data-node-id="${nodeId}"] .ask-option[data-option-id="${id}"]`)
        ?.focus?.();
      return;
    }
    if (action === 'ask-submit') {
      void submit(run, model);
    }
  }

  function handleInput(event) {
    const area = event.target instanceof Element ? event.target.closest('[data-ask-field="freeText"]') : null;
    if (!area) return;
    const run = currentRun();
    if (!run?.id) return;
    const card = area.closest('.ask-user-card');
    const nodeId = card?.dataset.nodeId || '';
    const key = keyOf(run.id, nodeId);
    const model = modelsCache.get(key);
    if (!model) return;
    const draft = draftFor(key, model);
    draft.freeText = String(area.value || '');
    if (draft.error) {
      draft.error = '';
      const err = card.querySelector('.ask-error');
      if (err) err.remove();
    }
    refreshDraftControls(card, model);
  }

  async function submit(run, model) {
    const key = keyOf(run.id, model.nodeId);
    const draft = draftFor(key, model);
    if (draft.busy) return;
    const checked = validateAskUserDraft(model, draft);
    if (!checked.ok) {
      draft.error = t('请选择一项或补充你的回答');
      render(true);
      return;
    }
    draft.busy = true;
    draft.error = '';
    draft.notice = '';
    render(true);
    try {
      const data = await request(askUserEndpoint(run.id, model.nodeId), {
        method: 'POST',
        body: checked.body,
        timeout: 60_000,
      });
      draft.busy = false;
      draft.selected = [];
      draft.freeText = '';
      draft.notice = data?.reused ? t('这个问题已经回答过，结果保持一致。') : t('已提交你的回答。');
      if (data?.run && onApplyRun(data.run)) {
        // run 更新会带出新状态，卡片自动收成简洁结果。
      } else {
        onRefreshRun(run.id);
      }
      render(true);
    } catch (error) {
      draft.busy = false;
      const info = askUserErrorInfo(error);
      draft.error = info.message;
      render(true);
      if (info.conflict) onRefreshRun(run.id);
    }
  }

  function bind() {
    if (bound || !box) return;
    bound = true;
    box.addEventListener('click', handleClick);
    box.addEventListener('input', handleInput);
  }

  bind();

  return {
    render,
    setRun(run) {
      const nextRunId = run?.id || '';
      const switched = nextRunId !== currentRunId;
      if (switched) {
        currentRunId = nextRunId;
        drafts.clear();
        lastSig = '';
        lastPendingSig = '';
        modelsCache = new Map();
      }
      runRef = run || null;
      if (!nextRunId) {
        drafts.clear();
        lastSig = '';
        lastPendingSig = '';
        modelsCache = new Map();
      }
      render();
    },
    clear() {
      runRef = null;
      currentRunId = '';
      drafts.clear();
      lastSig = '';
      lastPendingSig = '';
      modelsCache = new Map();
      render(true);
    },
    errorFor(nodeId) {
      if (!runRef?.id) return '';
      return drafts.get(keyOf(runRef.id, nodeId))?.error || '';
    },
    root: box,
  };
}
