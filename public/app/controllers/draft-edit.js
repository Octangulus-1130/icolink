/* eslint-disable max-lines, max-lines-per-function, complexity -- 右栏草稿节点编辑面板：字段渲染/dirty/风险确认/409/只读集中一处。 */
/**
 * Phase F2 右栏草稿编辑：选中草稿节点后显示紧凑内联检查器（非模态、单一编辑面）。
 * 所有写操作走 apply-patch 结构化 ops（baseRevision + riskAck + requestId），
 * sticky dirty 不被外部刷新覆盖；运行中/已运行草稿只读并可另存新草稿。
 */
import { t } from '../../i18n.js';
import { localizeApiError } from '../../error-i18n.js';
import { harnessDisplayName } from '../format.js';
import {
  buildEditForm,
  buildDirtyOps,
  buildDeleteOps,
  dirtyConflictPolicy,
  previewNotice,
  readonlyDraft,
  reviewerFallbackOption,
} from '../draft-edit-model.js';
import { impactLine, makeRequestId } from '../patch-diff.js';
import { KIND_LABEL, availableModels } from '../plan-card-model.js';
import { sandboxModeOptions, triggerTypeOptions } from '../trigger-model.js';

const CONSENSUS = { all: '全部一致', quorum: '够数即可', judge: '裁判判定', until: '条件达成' };
const POLICY = { stop: '停止', ask: '询问', degrade: '降级' };

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function fieldLabel(text) {
  const span = el('span', 'de-label', text);
  return span;
}

export function createDraftEdit(ctx) {
  const { request, errorText, state } = ctx;
  const box = document.getElementById('draft-inspector');
  let draftRef = null;
  let dirty = {};
  let busy = false;
  let error = null;
  let notice = '';
  let deleteConfirm = false;
  let riskPending = null;
  let lastNodeId = '';
  let lastRenderSig = '';
  let bound = false;
  let lastAttempt = { key: '', requestId: '' };

  function getDraft() {
    return draftRef || ctx.getDraft?.() || null;
  }

  function selectedId() {
    return ctx.getSelectedNodeId?.() || '';
  }

  function selectedNode(draft = getDraft()) {
    const id = selectedId();
    if (!id) return null;
    return (draft?.graph?.tasks || []).find((node) => node.id === id) || null;
  }

  function focusConfirm(selector) {
    window.requestAnimationFrame(() => {
      box?.querySelector(selector)?.focus?.();
    });
  }

  function resetLocal(nextNodeId = selectedId()) {
    dirty = {};
    error = null;
    notice = '';
    deleteConfirm = false;
    riskPending = null;
    lastAttempt = { key: '', requestId: '' };
    lastNodeId = nextNodeId || '';
  }

  function modelsFor(draft) {
    return availableModels(draft, state.harnesses || []);
  }

  function isReadonly(draft) {
    const phase = state.draftPlan?.phase || '';
    return readonlyDraft(draft) || phase === 'running' || phase === 'ended';
  }

  function visible() {
    if (!box) return false;
    const draft = getDraft();
    if (!draft?.id || state.draftPlan?.phase === 'abandoned') return false;
    const mode = ctx.getMode?.();
    if (mode && mode !== 'draft') return false;
    return Boolean(selectedNode(draft));
  }

  function markDirtyUi() {
    if (!box) return;
    const keys = Object.keys(dirty);
    const hasDirty = keys.length > 0;
    box.classList.toggle('is-dirty', hasDirty);
    const apply = box.querySelector('[data-action="de-apply"]');
    const cancel = box.querySelector('[data-action="de-cancel"]');
    if (apply) apply.disabled = busy || !hasDirty || Boolean(riskPending);
    if (cancel) cancel.disabled = busy || (!hasDirty && !riskPending && !deleteConfirm);
  }

  function renderField(labelText, control) {
    const label = el('label', 'de-field');
    control.setAttribute('aria-label', labelText);
    label.append(fieldLabel(labelText), control);
    return label;
  }

  function inputEl(field, type = 'text', value = '') {
    const input = el('input');
    input.type = type;
    input.dataset.field = field;
    input.spellcheck = false;
    input.setAttribute('aria-label', field === 'budget.policy' ? t('超限策略') : field);
    if (value !== undefined && value !== null) input.value = String(value);
    if (type === 'number') input.inputMode = 'numeric';
    return input;
  }

  function textareaEl(field, value = '') {
    const area = el('textarea');
    area.dataset.field = field;
    area.rows = 3;
    area.spellcheck = false;
    area.value = String(value || '');
    area.setAttribute('aria-label', t('提示词/指令'));
    return area;
  }

  function selectEl(field, options, value, ariaLabel) {
    const select = el('select');
    select.dataset.field = field;
    select.setAttribute('aria-label', ariaLabel || field);
    for (const [val, text] of options) select.append(new Option(text, val));
    select.value = value === null || value === undefined ? '' : String(value);
    return select;
  }

  function modelOptions(draft, node, { allowEmpty = true, emptyLabel = '', exclude = '' } = {}) {
    const models = modelsFor(draft);
    const seen = new Set();
    const options = allowEmpty ? [['', emptyLabel || t('自动选择')]] : [];
    if (allowEmpty) seen.add('');
    const current = node?.reviewer || node?.params?.reviewerHarness || '';
    for (const model of models) {
      if (exclude && model.id === exclude && model.id !== current) continue;
      if (seen.has(model.id)) continue;
      seen.add(model.id);
      options.push([model.id, model.name || harnessDisplayName(model.id, state.harnesses || [])]);
    }
    return options;
  }

  function valueOf(field, fallback) {
    return Object.prototype.hasOwnProperty.call(dirty, field) ? dirty[field] : fallback;
  }

  function renderReadonly(draft, node, frag) {
    frag.append(el('p', 'de-readonly', t('草稿正在运行或已运行，节点只读。')));
    const actions = el('div', 'de-actions');
    const fork = el('button', 'btn btn-quiet btn-sm', t('另存新草稿'));
    fork.type = 'button';
    fork.dataset.action = 'de-fork';
    fork.disabled = busy;
    const close = el('button', 'btn btn-quiet btn-sm', t('关闭'));
    close.type = 'button';
    close.dataset.action = 'de-close';
    actions.append(fork, close);
    frag.append(actions);
  }

  function renderInlineConflict(draft, node, frag) {
    frag.append(el('p', 'de-readonly', t('计划卡正在编辑这个节点；同一时间只保留一处编辑。')));
    const actions = el('div', 'de-actions');
    const take = el('button', 'btn btn-quiet btn-sm', t('在右栏编辑'));
    take.type = 'button';
    take.dataset.action = 'de-takeover';
    take.disabled = busy;
    const close = el('button', 'btn btn-quiet btn-sm', t('关闭'));
    close.type = 'button';
    close.dataset.action = 'de-close';
    actions.append(take, close);
    frag.append(actions);
  }

  function globalSandboxMode() {
    const raw = state.settings?.sandbox?.mode || state.sandbox?.mode || 'off';
    return ['inherit', 'off', 'prefer', 'required'].includes(raw) ? raw : 'off';
  }

  function triggerFieldValue(field, fallback) {
    return valueOf(`trigger.${field}`, fallback);
  }

  function triggerBoolValue(field, fallback) {
    const raw = triggerFieldValue(field, fallback);
    return raw === true || raw === 'true';
  }

  function renderTriggerFields(draft, node, frag) {
    const form = buildEditForm(node, draft, modelsFor(draft));
    const tform = form.trigger;
    if (!tform) return;
    const box = el('div', 'de-trigger-block');
    const typeSelect = selectEl(
      'trigger.type',
      triggerTypeOptions().map((item) => [
        item.id,
        item.disabled ? `${item.label} · ${item.hint}` : item.label,
        item.disabled,
      ]),
      triggerFieldValue('type', tform.type),
      t('何时运行'),
    );
    // selectEl 只取 [value,label]；单独补禁用项（GitHub 不可选）。
    for (const option of typeSelect.options) {
      if (option.value === 'github') option.disabled = true;
      option.textContent =
        triggerTypeOptions().find((item) => item.id === option.value)?.label || option.textContent;
    }
    frag.append(renderField(t('何时运行'), typeSelect));
    const typeHint =
      triggerTypeOptions().find((item) => item.id === triggerFieldValue('type', tform.type))?.hint || '';
    frag.append(el('p', 'de-trigger-note', typeHint));
    frag.append(
      renderField(
        t('触发状态'),
        selectEl(
          'trigger.enabled',
          [
            ['true', t('启用')],
            ['false', t('停用')],
          ],
          String(triggerBoolValue('enabled', tform.enabled)),
          t('触发状态'),
        ),
      ),
    );
    const type = String(triggerFieldValue('type', tform.type));
    const primary = el('div', 'de-grid');
    if (type === 'schedule') {
      primary.append(
        renderField(
          t('定时间隔（秒）'),
          inputEl('trigger.everySec', 'number', triggerFieldValue('everySec', tform.everySec)),
        ),
      );
    } else if (type === 'file') {
      const paths = textareaEl('trigger.paths', triggerFieldValue('paths', tform.paths));
      paths.rows = 2;
      paths.setAttribute('aria-label', t('监听路径'));
      primary.append(renderField(t('监听路径'), paths));
      primary.append(
        renderField(
          t('去抖（秒）'),
          inputEl('trigger.debounceSec', 'number', triggerFieldValue('debounceSec', tform.debounceSec)),
        ),
      );
      primary.append(
        renderField(
          t('递归子目录'),
          selectEl(
            'trigger.recursive',
            [
              ['true', t('是')],
              ['false', t('否')],
            ],
            String(triggerBoolValue('recursive', tform.recursive)),
            t('递归子目录'),
          ),
        ),
      );
    } else if (type === 'webhook') {
      box.append(el('p', 'de-trigger-note', t('口令只能在自动化总览配置且不回显；草稿不保存口令。')));
    } else if (type === 'runComplete') {
      primary.append(
        renderField(
          t('触发结果状态'),
          inputEl('trigger.runStates', 'text', triggerFieldValue('runStates', tform.runStates)),
        ),
      );
    }
    if (primary.childElementCount) box.append(primary);
    const params = textareaEl('trigger.params', triggerFieldValue('params', tform.params));
    params.rows = 2;
    params.setAttribute('aria-label', t('参数'));
    params.placeholder = 'key=value';
    box.append(renderField(t('参数'), params));

    const adv = el('details', 'de-trigger-adv');
    adv.append(el('summary', null, t('高级策略（限流/预算/收件箱）')));
    const grid = el('div', 'de-grid');
    grid.append(
      renderField(
        t('最小间隔（秒）'),
        inputEl(
          'trigger.minIntervalSec',
          'number',
          triggerFieldValue('minIntervalSec', tform.minIntervalSec),
        ),
      ),
      renderField(
        t('每小时上限'),
        inputEl(
          'trigger.maxRunsPerHour',
          'number',
          triggerFieldValue('maxRunsPerHour', tform.maxRunsPerHour),
        ),
      ),
      renderField(
        t('沙箱策略'),
        selectEl(
          'trigger.sandboxMode',
          sandboxModeOptions(globalSandboxMode()).map((item) => [
            item.id,
            item.disabled ? `${item.label} · ${t('比全局更宽松，不可选')}` : item.label,
          ]),
          triggerFieldValue('sandboxMode', tform.sandboxMode),
          t('沙箱策略'),
        ),
      ),
      renderField(
        t('模板版本绑定'),
        selectEl(
          'trigger.graphPin',
          [
            ['pinned', t('绑定当前版本')],
            ['latest', t('跟随最新（不推荐）')],
          ],
          triggerFieldValue('graphPin', tform.graphPin),
          t('模板版本绑定'),
        ),
      ),
      renderField(
        t('预算用尽时'),
        selectEl(
          'trigger.policy',
          [
            ['stop', t('停止')],
            ['ask', t('询问')],
            ['degrade', t('降级')],
          ],
          triggerFieldValue('policy', tform.policy),
          t('预算用尽时'),
        ),
      ),
      renderField(
        t('Token 上限'),
        inputEl('trigger.maxTokens', 'number', triggerFieldValue('maxTokens', tform.maxTokens)),
      ),
      renderField(
        t('费用上限（USD）'),
        inputEl('trigger.maxCostUsd', 'number', triggerFieldValue('maxCostUsd', tform.maxCostUsd)),
      ),
      renderField(
        t('审批超时后'),
        selectEl(
          'trigger.inboxTimeout',
          [
            ['cancel', t('超时后取消')],
            ['complete', t('超时后继续（不计为批准）')],
          ],
          triggerFieldValue('inboxTimeout', tform.inboxTimeout),
          t('审批超时后'),
        ),
      ),
      renderField(
        t('失败时通知收件箱'),
        selectEl(
          'trigger.notifyOnFailure',
          [
            ['true', t('是')],
            ['false', t('否')],
          ],
          String(triggerBoolValue('notifyOnFailure', tform.notifyOnFailure)),
          t('失败时通知收件箱'),
        ),
      ),
    );
    const sandboxSel = grid.querySelector('[data-field="trigger.sandboxMode"]');
    for (const option of sandboxSel?.options || []) {
      if (!sandboxModeOptions(globalSandboxMode()).find((item) => item.id === option.value)?.disabled)
        continue;
      if (option.value !== triggerFieldValue('sandboxMode', tform.sandboxMode)) option.disabled = true;
    }
    adv.append(grid);
    adv.append(el('p', 'de-trigger-note', t('自动化禁止完全访问权限（固定关闭）；沙箱只继承全局或更严格。')));
    box.append(adv);
    frag.append(box);
  }

  function renderEditable(draft, node, frag) {
    const form = buildEditForm(node, draft, modelsFor(draft));
    const isTrigger = node.kind === 'trigger';
    const titleInput = inputEl('title', 'text', valueOf('title', form.title));
    titleInput.maxLength = 60;
    frag.append(renderField(t('标题'), titleInput));

    if (isTrigger) {
      renderTriggerFields(draft, node, frag);
    } else if (node.kind === 'ask_user') {
      const qArea = textareaEl('askQuestion', valueOf('askQuestion', form.askUser?.question || ''));
      qArea.rows = 2;
      qArea.maxLength = 500;
      qArea.setAttribute('aria-label', t('问题'));
      qArea.placeholder = t('例如：先做哪一版？');
      frag.append(renderField(t('问题'), qArea));
      const optArea = textareaEl(
        'askOptionsText',
        valueOf('askOptionsText', form.askUser?.optionsText || ''),
      );
      optArea.rows = 3;
      optArea.setAttribute('aria-label', t('选项（每行一个，可留空只让用户输入）'));
      optArea.placeholder = t('每行一个选项（可留空只让用户填写）');
      frag.append(renderField(t('选项（每行一个，可留空只让用户输入）'), optArea));
      const yesNo = [
        ['true', t('是')],
        ['false', t('否')],
      ];
      frag.append(
        renderField(
          t('允许多选'),
          selectEl(
            'askAllowMultiple',
            yesNo,
            valueOf('askAllowMultiple', String(form.askUser?.allowMultiple === true)),
            t('允许多选'),
          ),
        ),
      );
      frag.append(
        renderField(
          t('允许补充文字'),
          selectEl(
            'askAllowFreeText',
            yesNo,
            valueOf('askAllowFreeText', String(form.askUser?.allowFreeText !== false)),
            t('允许补充文字'),
          ),
        ),
      );
      frag.append(
        el('p', 'de-readonly', t('流程会停下来等用户点选或补充；超时只取消或提醒，不会自动选择。')),
      );
    } else {
      const desc = textareaEl('description', valueOf('description', form.description));
      frag.append(renderField(t('提示词/指令'), desc));
    }

    for (const target of form.executors) {
      // review 节点的执行者即 reviewerHarness，由下方「复核者」单一控件编辑，避免同一字段两个下拉。
      if (form.reviewer.kind === 'review' && target.field === 'reviewerHarness') continue;
      const canAuto = target.kind === 'field';
      const options = modelOptions(
        draft,
        { ...node, assignedHarness: target.harnessId },
        {
          allowEmpty: canAuto,
          emptyLabel: t('自动选择'),
        },
      );
      if (target.harnessId && !options.some(([val]) => val === target.harnessId)) {
        options.unshift([
          target.harnessId,
          harnessDisplayName(target.harnessId, state.harnesses || []) || target.harnessId,
        ]);
      }
      if (!canAuto && !options.length && target.harnessId === '') {
        options.unshift(['', t('自动选择')]);
      }
      const value = valueOf(`executor.${target.index}`, target.harnessId || '');
      const select = selectEl(
        `executor.${target.index}`,
        options,
        value,
        target.isParticipant ? t('参与者执行者') : t('执行者'),
      );
      frag.append(
        renderField(target.isParticipant ? t('参与者 {n}', { n: target.index + 1 }) : t('执行者'), select),
      );
    }

    if (form.reviewer.kind === 'review') {
      const options = [['', t('自动选择')], ...modelsFor(draft).map((m) => [m.id, m.name])];
      frag.append(
        renderField(
          t('复核者'),
          selectEl('reviewer', options, valueOf('reviewer', form.reviewer.value), t('复核者')),
        ),
      );
    } else if (form.reviewer.kind === 'agent') {
      const options = modelOptions(draft, node, {
        allowEmpty: true,
        emptyLabel: t('无复核'),
        exclude: node.assignedHarness || '',
      });
      const current = form.reviewer.value;
      if (current && !options.some(([val]) => val === current) && current !== node.assignedHarness) {
        const fallback = reviewerFallbackOption(current, state.harnesses || []);
        options.push(fallback);
      }
      frag.append(
        renderField(t('复核者'), selectEl('reviewer', options, valueOf('reviewer', current), t('复核者'))),
      );
    }

    if (form.rounds !== null) {
      const options = [1, 2, 3, 4, 5].map((n) => [String(n), t('{n} 轮', { n })]);
      frag.append(
        renderField(t('轮数'), selectEl('rounds', options, valueOf('rounds', form.rounds), t('轮数'))),
      );
    }
    if (form.maxRevisions !== null) {
      const options = [0, 1, 2, 3].map((n) => [String(n), String(n)]);
      frag.append(
        renderField(
          t('最多修订'),
          selectEl(
            'maxRevisions',
            options,
            valueOf('maxRevisions', String(form.maxRevisions)),
            t('最多修订'),
          ),
        ),
      );
    }
    if (form.consensus !== null) {
      const options = Object.keys(CONSENSUS).map((key) => [key, t(CONSENSUS[key])]);
      frag.append(
        renderField(
          t('共识策略'),
          selectEl('consensus', options, valueOf('consensus', form.consensus), t('共识策略')),
        ),
      );
    }
    if (form.timeout !== null) {
      frag.append(
        renderField(t('节点超时（秒）'), inputEl('timeout', 'number', valueOf('timeout', form.timeout))),
      );
    }
    if (!isTrigger) {
      const budgetBox = el('div', 'de-budget');
      budgetBox.append(el('span', 'de-section-title', t('全局预算')));
      const budgetGrid = el('div', 'de-grid');
      const tokens = inputEl(
        'budget.maxTokens',
        'number',
        valueOf('budget.maxTokens', form.budget.maxTokens),
      );
      tokens.setAttribute('aria-label', t('Token 上限'));
      const cost = inputEl(
        'budget.maxCostUsd',
        'number',
        valueOf('budget.maxCostUsd', form.budget.maxCostUsd),
      );
      cost.setAttribute('aria-label', t('费用上限（USD）'));
      const policyOptions = Object.keys(POLICY).map((key) => [key, t(POLICY[key])]);
      const policy = selectEl(
        'budget.policy',
        policyOptions,
        valueOf('budget.policy', form.budget.policy),
        t('超限策略'),
      );
      budgetGrid.append(
        renderField(t('Token 上限'), tokens),
        renderField(t('费用上限（USD）'), cost),
        renderField(t('超限策略'), policy),
      );
      budgetBox.append(budgetGrid);
      frag.append(budgetBox);
    }

    if (error) {
      const err = el('div', 'de-error');
      err.setAttribute('role', 'alert');
      err.append(el('span', null, error.message || t('保存失败')));
      if (Array.isArray(error.problems) && error.problems.length) {
        const list = el('ul', 'de-problems');
        for (const problem of error.problems.slice(0, 4)) list.append(el('li', null, problem));
        err.append(list);
      }
      frag.append(err);
    }
    if (notice) {
      const top = el('p', 'de-notice', notice);
      top.setAttribute('role', 'status');
      frag.append(top);
    }
    if (riskPending) {
      const risk = el('div', 'de-risk');
      risk.setAttribute('role', 'alert');
      const detail = impactLine(riskPending.impact);
      risk.append(
        el(
          'p',
          'de-risk-text',
          detail ? t('高风险改动，确认后才会应用：{detail}', { detail }) : t('高风险改动，确认后才会应用。'),
        ),
      );
      const actions = el('div', 'de-actions is-risk');
      const confirm = el('button', 'btn btn-quiet btn-sm', t('确认应用修改'));
      confirm.type = 'button';
      confirm.dataset.action = 'de-risk-confirm';
      confirm.disabled = busy;
      const cancel = el('button', 'btn btn-quiet btn-sm', t('取消'));
      cancel.type = 'button';
      cancel.dataset.action = 'de-risk-cancel';
      cancel.disabled = busy;
      actions.append(confirm, cancel);
      risk.append(actions);
      frag.append(risk);
    }
    if (deleteConfirm) {
      const confirmBox = el('div', 'de-delete-confirm');
      confirmBox.setAttribute('role', 'alert');
      confirmBox.append(el('p', 'de-risk-text', t('删除「{title}」？', { title: node.title || node.id })));
      const actions = el('div', 'de-actions is-risk');
      const yes = el('button', 'btn btn-quiet btn-sm de-danger', t('确认删除'));
      yes.type = 'button';
      yes.dataset.action = 'de-delete-confirm';
      yes.disabled = busy;
      const no = el('button', 'btn btn-quiet btn-sm', t('取消'));
      no.type = 'button';
      no.dataset.action = 'de-delete-cancel';
      no.disabled = busy;
      actions.append(yes, no);
      confirmBox.append(actions);
      frag.append(confirmBox);
    }
    const actions = el('div', 'de-actions');
    const apply = el('button', 'btn btn-quiet btn-sm de-apply', busy ? t('正在保存…') : t('应用'));
    apply.type = 'button';
    apply.dataset.action = 'de-apply';
    apply.disabled = busy || !Object.keys(dirty).length || Boolean(riskPending);
    const cancel = el('button', 'btn btn-quiet btn-sm', t('取消'));
    cancel.type = 'button';
    cancel.dataset.action = 'de-cancel';
    cancel.disabled = busy || (!Object.keys(dirty).length && !riskPending && !deleteConfirm);
    const del = el('button', 'btn btn-quiet btn-sm de-delete', t('删除节点'));
    del.type = 'button';
    del.dataset.action = 'de-delete';
    del.disabled = busy;
    actions.append(apply, cancel, del);
    frag.append(actions);
  }

  function render(force = false) {
    if (!box) return;
    const draft = getDraft();
    if (!draft) draftRef = null;
    const node = selectedNode(draft);
    const nodeId = selectedId();
    if (!visible() || !node) {
      box.hidden = true;
      box.replaceChildren();
      box.classList.remove('is-dirty');
      box.parentElement?.classList.remove('has-draft-inspector');
      lastRenderSig = '';
      if (lastNodeId && !nodeId) resetLocal('');
      return;
    }
    box.parentElement?.classList.toggle('has-draft-inspector', true);
    if (nodeId !== lastNodeId) resetLocal(nodeId);
    const inlineEditingId = ctx.getInlineEditingNodeId?.() || '';
    const inlineConflict = !isReadonly(draft) && Boolean(nodeId) && inlineEditingId === nodeId;
    const sig = JSON.stringify([
      draft.id,
      draft.revision,
      nodeId,
      busy,
      Object.keys(dirty)
        .sort()
        .map((key) => [key, dirty[key]]),
      error,
      notice,
      deleteConfirm,
      riskPending ? Object.keys(riskPending.impact || {}) : null,
      isReadonly(draft),
      inlineConflict,
      (state.harnesses || []).map((h) => h.id).join(','),
    ]);
    if (!force && sig === lastRenderSig) return;
    lastRenderSig = sig;
    box.hidden = false;
    box.dataset.nodeId = node.id;
    box.dataset.kind = node.kind || 'agent';
    box.dataset.dirty = Object.keys(dirty).length ? 'true' : 'false';
    box.dataset.readonly = isReadonly(draft) ? 'true' : 'false';
    box.dataset.inlineConflict = inlineConflict ? 'true' : 'false';
    box.setAttribute('aria-label', inlineConflict ? t('节点详情') : t('节点编辑'));
    const frag = document.createDocumentFragment();
    const head = el('div', 'de-head');
    const titleWrap = el('div', 'de-title-wrap');
    titleWrap.append(el('strong', 'de-title', node.title || node.id));
    titleWrap.append(el('span', 'de-kind', t(KIND_LABEL[node.kind] || node.kind || '任务')));
    const close = el('button', 'icon-btn de-close', '×');
    close.type = 'button';
    close.dataset.action = 'de-close';
    close.setAttribute('aria-label', t('关闭节点编辑'));
    close.title = t('关闭节点编辑');
    head.append(titleWrap, close);
    frag.append(head);
    if (isReadonly(draft)) renderReadonly(draft, node, frag);
    else if (inlineConflict) renderInlineConflict(draft, node, frag);
    else renderEditable(draft, node, frag);
    box.replaceChildren(frag);
  }

  function showLocalError(problems) {
    error = {
      message: problems[0] || t('请检查填写内容'),
      problems,
    };
    render(true);
  }

  async function refreshAfterStale(errorObj = null) {
    const draft = getDraft();
    if (!draft?.id) return;
    const expectedId = draft.id;
    try {
      const fresh = await request(`/api/drafts/${encodeURIComponent(expectedId)}`, { method: 'GET' });
      if (getDraft()?.id !== expectedId) return;
      if (fresh?.draft) {
        const rev = fresh.draft.revision;
        ctx.adoptDraftData(fresh, {
          noticeText: t('计划已更新到 v{revision}，请重新确认。', { revision: rev }),
        });
        if (Object.keys(dirty).length) {
          notice =
            errorObj?.message ||
            t('草稿已更新到 v{revision}，已保留你的修改，请重新应用。', { revision: rev });
        }
        error = null;
        render(true);
      }
    } catch {
      if (getDraft()?.id !== expectedId) return;
      error = { message: t('刷新草稿失败，请稍后重试') };
      render(true);
    }
  }

  async function applyOps(ops, { riskAck = false, requestId = '' } = {}) {
    const draft = getDraft();
    if (!draft?.id || busy || !Array.isArray(ops) || !ops.length) return;
    const draftId = draft.id;
    const opsKey = JSON.stringify(ops);
    const sameRetry = !requestId && !riskAck && lastAttempt.key === opsKey && Boolean(lastAttempt.requestId);
    const reqId = requestId || (sameRetry ? lastAttempt.requestId : makeRequestId('del'));
    lastAttempt = { key: opsKey, requestId: reqId };
    busy = true;
    error = null;
    notice = '';
    render(true);
    try {
      const data = await request(`/api/drafts/${encodeURIComponent(draftId)}/apply-patch`, {
        method: 'POST',
        body: {
          baseRevision: draft.revision,
          ops,
          mode: 'apply',
          requestId: reqId,
          ...(riskAck ? { riskAck: true } : {}),
        },
        timeout: 60_000,
      });
      busy = false;
      if (getDraft()?.id !== draftId) return;
      dirty = {};
      deleteConfirm = false;
      riskPending = null;
      error = null;
      lastAttempt = { key: '', requestId: '' };
      const revision = data?.revision ?? data?.draft?.revision ?? draft.revision + 1;
      ctx.adoptDraftData(data, { noticeText: previewNotice(revision) });
      render(true);
    } catch (err) {
      busy = false;
      if (getDraft()?.id !== draftId) return;
      const code = err?.code || '';
      if (code === 'patch_confirm_required') {
        riskPending = { ops, impact: err?.impact || null, requestId: reqId };
        error = null;
        render(true);
        focusConfirm('[data-action="de-risk-confirm"]');
        return;
      }
      if (code === 'draft_stale') {
        riskPending = null;
        await refreshAfterStale(
          err?.currentRevision
            ? {
                message: t('草稿已更新到 v{revision}，已保留你的修改，请重新应用。', {
                  revision: err.currentRevision,
                }),
              }
            : null,
        );
        return;
      }
      if (code === 'draft_running_readonly' || code === 'draft_already_consumed') {
        notice = t('草稿正在运行或已运行，节点只读。');
        riskPending = null;
        render(true);
        return;
      }
      const problems = Array.isArray(err?.problems)
        ? err.problems
            .map((item) => {
              if (typeof item === 'string') return item;
              const message = item?.message || '';
              return item?.code ? localizeApiError(item.code, message) : message;
            })
            .filter(Boolean)
            .slice(0, 4)
        : [];
      error = { message: errorText(err) || t('保存失败'), problems };
      riskPending = null;
      render(true);
    }
  }

  async function forkDraft() {
    const draft = getDraft();
    if (!draft?.id || busy) return;
    const sourceId = draft.id;
    busy = true;
    error = null;
    render(true);
    try {
      const data = await request(`/api/drafts/${encodeURIComponent(sourceId)}/fork`, {
        method: 'POST',
        body: { baseRevision: draft.revision },
      });
      busy = false;
      if (getDraft()?.id !== sourceId) return;
      dirty = {};
      notice = '';
      lastAttempt = { key: '', requestId: '' };
      ctx.adoptDraftData(data, {
        noticeText: t('已另存为新草稿 v{revision}', { revision: data?.draft?.revision || 1 }),
        newDraft: true,
      });
      render(true);
    } catch (err) {
      busy = false;
      if (getDraft()?.id !== sourceId) return;
      if (err?.code === 'draft_stale') {
        await refreshAfterStale(null);
        return;
      }
      error = { message: errorText(err) || t('另存新草稿失败') };
      render(true);
    }
  }

  function collectDirtyFromDom() {
    if (!box) return;
    for (const node of box.querySelectorAll('[data-field]')) {
      if (!Object.prototype.hasOwnProperty.call(dirty, node.dataset.field)) continue;
      if (node.dataset.field === 'triggerEnabled') dirty[node.dataset.field] = node.value === 'true';
      else if (node.dataset.field.startsWith('trigger.')) dirty[node.dataset.field] = node.value;
      else dirty[node.dataset.field] = node.value;
    }
  }

  function handleApply() {
    const draft = getDraft();
    const node = selectedNode(draft);
    if (!draft || !node) return;
    collectDirtyFromDom();
    const result = buildDirtyOps(node, draft, dirty, modelsFor(draft), {
      globalSandbox: globalSandboxMode(),
    });
    if (result.problems.length) {
      showLocalError(result.problems);
      return;
    }
    if (!result.ops.length) {
      dirty = {};
      notice = '';
      error = null;
      render(true);
      return;
    }
    void applyOps(result.ops);
  }

  function handleClick(event) {
    const btn = event.target instanceof Element ? event.target.closest('[data-action]') : null;
    if (!btn || btn.disabled) return;
    const action = btn.dataset.action;
    const draft = getDraft();
    const node = selectedNode(draft);
    if (action === 'de-close') {
      event.stopPropagation();
      if (Object.keys(dirty).length) {
        showUnsavedWarning();
        return undefined;
      }
      resetLocal('');
      ctx.clearSelectedNode?.();
      return;
    }
    if (action === 'de-fork') {
      event.stopPropagation();
      void forkDraft();
      return;
    }
    if (!node) return;
    event.stopPropagation();
    if (action === 'de-takeover') {
      const transferred = ctx.onTakeOverRightEdit?.(node.id);
      if (transferred && typeof transferred === 'object') {
        if (
          Object.prototype.hasOwnProperty.call(transferred, 'nodeTitle') &&
          String(transferred.nodeTitle ?? '').trim() !== String(node.title || '')
        ) {
          dirty.title = String(transferred.nodeTitle ?? '');
        }
        if (
          Object.prototype.hasOwnProperty.call(transferred, 'nodeDesc') &&
          String(transferred.nodeDesc ?? '').trim() !== String(node.description || '')
        ) {
          dirty.description = String(transferred.nodeDesc ?? '');
        }
        if (node.kind === 'panel' || node.kind === 'loop') {
          const currentRounds = String(
            node.kind === 'panel' ? node.params?.maxRounds || 2 : node.params?.maxIterations || 1,
          );
          if (
            Object.prototype.hasOwnProperty.call(transferred, 'rounds') &&
            String(transferred.rounds) !== currentRounds
          ) {
            dirty.rounds = String(transferred.rounds);
          }
        }
        if (
          node.kind === 'panel' &&
          Object.prototype.hasOwnProperty.call(transferred, 'consensus') &&
          String(transferred.consensus) !== String(node.params?.consensus?.strategy || 'all')
        ) {
          dirty.consensus = String(transferred.consensus);
        }
        if (
          node.kind === 'review' &&
          Object.prototype.hasOwnProperty.call(transferred, 'reviewerHarness') &&
          String(transferred.reviewerHarness ?? '') !== String(node.params?.reviewerHarness || '')
        ) {
          dirty.reviewer = String(transferred.reviewerHarness ?? '');
        }
        if (
          node.kind === 'review' &&
          Object.prototype.hasOwnProperty.call(transferred, 'maxRevisions') &&
          String(transferred.maxRevisions) !== String(Number(node.params?.maxRevisions ?? 1))
        ) {
          dirty.maxRevisions = String(transferred.maxRevisions);
        }
        if (node.kind === 'ask_user') {
          if (
            Object.prototype.hasOwnProperty.call(transferred, 'nodeQuestion') &&
            String(transferred.nodeQuestion || '').trim() !== String(node.question || '')
          ) {
            dirty.askQuestion = String(transferred.nodeQuestion || '');
          }
          const currentOptionsText = (Array.isArray(node.options) ? node.options : [])
            .map((item) => item.label)
            .join('\n');
          if (
            Object.prototype.hasOwnProperty.call(transferred, 'nodeOptionsText') &&
            String(transferred.nodeOptionsText || '') !== currentOptionsText
          ) {
            dirty.askOptionsText = String(transferred.nodeOptionsText || '');
          }
          if (
            Object.prototype.hasOwnProperty.call(transferred, 'nodeAllowMultiple') &&
            (String(transferred.nodeAllowMultiple) === 'true') !== (node.allowMultiple === true)
          ) {
            dirty.askAllowMultiple = String(transferred.nodeAllowMultiple);
          }
          if (
            Object.prototype.hasOwnProperty.call(transferred, 'nodeAllowFreeText') &&
            (String(transferred.nodeAllowFreeText) === 'true') !== (node.allowFreeText !== false)
          ) {
            dirty.askAllowFreeText = String(transferred.nodeAllowFreeText);
          }
        }
      }
      render(true);
      window.requestAnimationFrame(() => {
        box?.querySelector('[data-field="title"]')?.focus?.();
      });
      return undefined;
    }
    if (action === 'de-apply') return handleApply();
    if (action === 'de-cancel') {
      resetLocal(selectedId());
      render(true);
      return undefined;
    }
    if (action === 'de-delete') {
      deleteConfirm = true;
      riskPending = null;
      render(true);
      focusConfirm('.de-delete-confirm .de-danger');
      return undefined;
    }
    if (action === 'de-delete-cancel') {
      deleteConfirm = false;
      render(true);
      return undefined;
    }
    if (action === 'de-delete-confirm') {
      deleteConfirm = false;
      const ops = buildDeleteOps(node);
      return void applyOps(ops);
    }
    if (action === 'de-risk-confirm') {
      const pending = riskPending;
      riskPending = null;
      if (pending) void applyOps(pending.ops, { riskAck: true, requestId: pending.requestId });
      return undefined;
    }
    if (action === 'de-risk-cancel') {
      riskPending = null;
      render(true);
      return undefined;
    }
    return undefined;
  }

  function handleInput(event) {
    const target = event.target instanceof Element ? event.target.closest('[data-field]') : null;
    if (!target) return;
    const field = target.dataset.field;
    let value = target.value;
    if (field === 'triggerEnabled') value = value === 'true';
    dirty[field] = value;
    error = null;
    if (field === 'trigger.type') render(true);
    else markDirtyUi();
  }

  function bind() {
    if (bound || !box) return;
    bound = true;
    box.addEventListener('click', handleClick);
    box.addEventListener('input', handleInput);
    box.addEventListener('change', handleInput);
    box.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !riskPending && !deleteConfirm) {
        event.stopPropagation();
        ctx.clearSelectedNode?.();
      }
    });
  }

  function selectNode(nodeId) {
    if (nodeId && nodeId !== lastNodeId) resetLocal(nodeId);
    if (!nodeId) resetLocal('');
    render(true);
  }

  function syncDraft(incomingDraft) {
    if (!incomingDraft?.id) {
      draftRef = null;
      resetLocal('');
      render(true);
      return;
    }
    const current = draftRef;
    const policy = current
      ? dirtyConflictPolicy({
          currentDraft: current,
          incomingDraft,
          selectedNodeId: selectedId(),
          dirtyKeys: Object.keys(dirty),
        })
      : {
          adopt: true,
          conflict: false,
          keepDirty: false,
          clearDirty: Object.keys(dirty),
          resetDraft: true,
          dropSelection: true,
        };
    draftRef = incomingDraft;
    if (policy.resetDraft || policy.clearDirty.length) {
      for (const key of policy.clearDirty || []) delete dirty[key];
    }
    if (policy.dropSelection) {
      resetLocal('');
      ctx.clearSelectedNode?.();
    }
    if (policy.conflict && policy.message) {
      notice = policy.message;
    } else if (!policy.keepDirty) {
      notice = '';
    }
    render(true);
  }

  function clearNotice() {
    notice = '';
    error = null;
    render(true);
  }

  function isInspectorOpen() {
    return Boolean(box && !box.hidden);
  }

  function isDirtyForNode(nodeId) {
    return Boolean(nodeId && selectedId() === nodeId && Object.keys(dirty).length > 0);
  }

  function showUnsavedWarning() {
    notice = t('右栏有未保存的修改，请先应用或取消。');
    render(true);
  }

  return {
    bind,
    render,
    selectNode,
    syncDraft,
    clearNotice,
    showUnsavedWarning,
    getDraft: getDraft,
    isDirty: () => Object.keys(dirty).length > 0,
    isDirtyForNode,
    isInspectorOpen,
  };
}
