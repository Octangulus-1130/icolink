/* icolink · 自动化动作控制器
   刷新、切换、保存、立即运行、取消最近一次、测试（只校验）、删除。
   表单与列表的渲染在 triggers-view.js；这里只发请求、迁移状态、调渲染。

   状态仍由视图实例持有（state 是传入的引用）；未保存守卫与「先保存再动作」
   的语义原样保留。

   迁移说明：函数体从 triggers.js 原样搬来，闭包依赖改成调用时传入的 ctx。 */

import { decideRefresh } from './trigger-draft.js';
import { askUnsaved } from './unsaved.js';
import { askConfirm } from './confirm.js';
import { renderTestResult } from './trigger-test-view.js';
import { localizeApiError } from './error-i18n.js';
import { buildDraftAutomationPayload, validateAutomationForm } from './app/automation-model.js';

async function refresh(ctx, { quiet = false } = {}) {
  const { state } = ctx;
  // 有一轮在飞不能静默 return（R2-06）：保存后的 await refresh() 会被跳过，
  // 列表里没有刚保存的自动化；排队等当前这轮结束后再补跑一轮。
  if (state.refreshPromise) {
    state.refreshAgain = true;
    if (!quiet) state.refreshQueuedQuiet = false;
    await state.refreshPromise;
    // 发起者可能已经按 refreshAgain 补跑了一轮：等那轮结束再返回。
    if (state.refreshPromise) return state.refreshPromise;
    return undefined;
  }
  const run = loadTriggers(ctx, { quiet });
  state.refreshPromise = run;
  state.loading = true;
  try {
    await run;
  } finally {
    state.loading = false;
    if (state.refreshPromise === run) state.refreshPromise = null;
  }
  if (state.refreshAgain) {
    state.refreshAgain = false;
    const queuedQuiet = state.refreshQueuedQuiet;
    state.refreshQueuedQuiet = true;
    await refresh(ctx, { quiet: queuedQuiet });
  }
}

async function loadTriggers(ctx, { quiet = false } = {}) {
  const { dom, state, request, notify, errorText, t, view } = ctx;
  // 保存 / 删除会让在飞的那一轮数据过期：代次变了就整份丢弃（R2-06），
  // 不许拿旧列表去执行 decideRefresh（否则刚保存的那条会被当成「已删除」）。
  const gen = state.refreshGen || 0;
  try {
    const [triggers, workflows] = await Promise.all([request('/api/triggers'), request('/api/workflows')]);
    if (gen !== (state.refreshGen || 0)) return;
    state.triggers = Array.isArray(triggers.triggers) ? triggers.triggers : [];
    state.workflows = Array.isArray(workflows.workflows) ? workflows.workflows : [];
    view.renderList();
    view.renderWorkflowOptions();
    view.renderDraftButton?.();
    view.updateBadge();
    if (state.source === 'draft' && !state.dirty) {
      view.renderStatus();
      view.updateActions();
      return;
    }
    // 选中的那条如果被删了，退回第一条；一条都没有就显示空表单。
    // 但「有未保存草稿」时不能回填：用户切走再回来，改了一半的配置
    // 会被服务端数据覆盖，而且不会有任何提示（C01-1）。
    const plan = decideRefresh({
      currentId: state.current?.id || '',
      dirty: state.dirty,
      ids: state.triggers.map((item) => item.id),
      firstId: state.triggers[0]?.id || '',
    });
    if (plan.action === 'keep-current') {
      // 只换状态面板与动作按钮用的服务端快照，表单保持原样。
      state.current = state.triggers.find((item) => item.id === plan.id) || state.current;
      view.renderList();
      view.renderStatus();
      view.updateActions();
    } else if (plan.action === 'keep-draft') {
      // 新建草稿还没保存：刷新列表不能把它替换成第一条。
      view.renderStatus();
      view.updateActions();
    } else if (plan.action === 'orphan-draft') {
      // 正在编辑的自动化被别的窗口删了。草稿留着，之后的保存按新建处理；
      // 静默清空等于把用户刚写的内容一起删掉。
      state.current = null;
      view.renderList();
      view.renderStatus();
      view.updateActions();
      dom.hint.hidden = false;
      dom.hint.textContent = t('未保存（原自动化已被删除，保存会新建一条）');
      notify(t('正在编辑的自动化已被删除，改动仍保留在表单里'), 'error');
    } else if (plan.action === 'select') {
      select(ctx, plan.id, { keepDirty: true, revealEditor: state.editorOpen === true });
    } else {
      view.newDraft();
    }
  } catch (error) {
    if (gen !== (state.refreshGen || 0)) return;
    // 后台刷新失败不弹红框：15 秒一次会把「连不上」刷成一屏噪音。
    if (!quiet) notify(errorText(error), 'error');
  }
}

/**
 * 视图内的「未保存」守卫（UI-01）：换自动化 / 新建都走同一套三选一。
 * @returns {Promise<boolean>} 是否可以继续
 */
async function confirmDiscard(ctx, message) {
  const { state, t } = ctx;
  if (!state.dirty) return true;
  const choice = await askUnsaved({ message, saveLabel: t('保存并继续') });
  if (choice === 'cancel') return false;
  if (choice === 'save') return save(ctx, null, { silent: true });
  return true;
}

async function select(ctx, id, { keepDirty = false, revealEditor } = {}) {
  const { state, t, view } = ctx;
  const trigger = state.triggers.find((item) => item.id === id);
  if (!trigger) return false;
  if (state.dirty && !keepDirty) {
    if (!(await confirmDiscard(ctx, t('当前改动还没保存，切换会丢失。')))) return false;
  }
  if (revealEditor !== undefined) state.editorOpen = revealEditor === true;
  state.current = trigger;
  state.source = 'template';
  state.confirmDeleteId = '';
  state.dirty = false;
  state.clearSecret = false;
  view.closeHistory?.();
  view.fillForm(trigger);
  return true;
}

function selectDraft(ctx) {
  const { state, notify, t, view, getDraft } = ctx;
  const draft = getDraft?.() || null;
  if (!draft?.id) {
    notify(t('当前没有可保存的草稿'), 'error');
    return false;
  }
  state.current = null;
  state.source = 'draft';
  state.confirmDeleteId = '';
  state.dirty = false;
  state.clearSecret = false;
  view.closeHistory?.();
  view.fillDraftForm?.(draft);
  return true;
}

// eslint-disable-next-line complexity -- 表单字段聚合（含草稿字段）集中一处便于核对。
function collectForm(ctx) {
  const { dom, state } = ctx;
  const minutes = Number(dom.budgetMinutes?.value) || 0;
  return {
    name: String(dom.name.value || '').trim(),
    workflowId: state.source === 'draft' ? '' : dom.workflow?.value || '',
    type: dom.type.value,
    enabled: dom.enabled.checked,
    everySec: Math.max(60, Math.min(604800, Math.round((Number(dom.every?.value) || 15) * 60))),
    paths: String(dom.paths?.value || ''),
    debounceSec: Number(dom.debounce?.value) || 30,
    recursive: dom.recursive ? dom.recursive.checked : true,
    minIntervalSec: Number(dom.minInterval?.value),
    maxRunsPerHour: Number(dom.maxRuns?.value),
    paramsText: String(dom.params?.value || ''),
    sandboxMode: dom.sandbox?.value || 'inherit',
    policy: dom.policy?.value || 'stop',
    maxTokens: dom.budgetTokens?.value ?? '',
    maxCostUsd: dom.budgetCost?.value ?? '',
    maxDurationMs: minutes > 0 ? minutes * 60_000 : '',
    inboxTimeout: dom.inboxTimeout?.value || 'cancel',
    notifyOnFailure: dom.notifyOnFailure ? dom.notifyOnFailure.checked : true,
    graphPin: dom.graphPin?.value || 'pinned',
    secret: String(dom.secret?.value || '').trim(),
    clearSecret: state.clearSecret === true,
  };
}

function showFormError(ctx, message, problems = []) {
  const { dom } = ctx;
  if (!dom.hint) return;
  dom.hint.hidden = false;
  dom.hint.textContent = [message, ...problems].filter(Boolean).join('；').slice(0, 300);
}

// eslint-disable-next-line complexity -- 保存按模板/草稿/新建立即分支并内联显示校验与授权错误。
async function save(ctx, event, { silent = false } = {}) {
  const { dom, state, request, notify, errorText, t, view, getConfig, getDraft } = ctx;
  event?.preventDefault();
  if (state.saving) return false;
  const cfg = getConfig?.() || { budget: {}, sandboxMode: 'off' };
  const form = collectForm(ctx);
  const fromDraft = state.source === 'draft';
  let payload = null;
  let clampNotice = '';
  if (fromDraft) {
    const draft = getDraft?.() || null;
    if (!draft?.id) {
      showFormError(ctx, t('当前没有可保存的草稿'));
      return false;
    }
    const draftTrigger = (draft.graph?.tasks || []).find((node) => node?.kind === 'trigger')?.trigger || null;
    const checked = buildDraftAutomationPayload(
      { ...form, globalBudget: cfg.budget, globalSandbox: cfg.sandboxMode },
      { baseRevision: draft.revision, draftTrigger },
    );
    if (!checked.ok) {
      showFormError(ctx, t('请检查填写内容'), checked.problems);
      dom.name.focus();
      return false;
    }
    payload = { ...checked.payload };
    clampNotice = checked.clampNotice;
    const trigger = { ...(payload.trigger || {}) };
    // 草稿/模板永不保存口令与完全访问；口令保存后可在自动化编辑里只写配置。
    delete trigger.secret;
    trigger.permissions = { ...(trigger.permissions || {}), fullAccess: false };
    payload.trigger = trigger;
    delete payload.secret;
  } else {
    const checked = validateAutomationForm(form, {
      globalBudget: cfg.budget,
      globalSandbox: cfg.sandboxMode,
      editing: Boolean(state.current),
    });
    if (!checked.ok) {
      showFormError(ctx, t('请检查填写内容'), checked.problems);
      const focusTarget = !form.name ? dom.name : !form.workflowId ? dom.workflow : dom.type;
      focusTarget?.focus?.();
      return false;
    }
    payload = checked.payload;
    clampNotice = checked.clampNotice;
  }
  if (clampNotice) view.renderClampNote?.(clampNotice);
  state.saving = true;
  dom.save.disabled = true;
  try {
    let data = null;
    if (fromDraft) {
      const draft = getDraft?.() || null;
      if (!draft?.id) {
        showFormError(ctx, t('当前没有可保存的草稿'));
        return false;
      }
      data = await request(`/api/drafts/${encodeURIComponent(draft.id)}/save-automation`, {
        method: 'POST',
        body: payload,
        timeout: 60_000,
      });
    } else if (state.current) {
      data = await request(`/api/triggers/${encodeURIComponent(state.current.id)}`, {
        method: 'PATCH',
        body: payload,
      });
    } else {
      data = await request('/api/triggers', { method: 'POST', body: payload });
    }
    const savedTrigger = data?.automation || data?.trigger || null;
    state.source = 'template';
    state.current = savedTrigger;
    state.dirty = false;
    state.clearSecret = false;
    state.confirmDeleteId = '';
    view.renderDraftButton?.();
    view.renderClampNote?.(clampNotice);
    // 推进刷新代次作废在途的旧刷新，并把刚保存的这条先合进本地列表：
    // 即使下一轮刷新还没回来，select 也能找到它（R2-06）。
    state.refreshGen = (state.refreshGen || 0) + 1;
    if (savedTrigger?.id) {
      const at = state.triggers.findIndex((item) => item.id === savedTrigger.id);
      if (at === -1) state.triggers = [savedTrigger, ...state.triggers];
      else state.triggers[at] = savedTrigger;
      view.fillForm(savedTrigger);
    }
    dom.hint.hidden = true;
    if (!silent) notify(t('已保存'));
    await refresh(ctx);
    return true;
  } catch (error) {
    // 失败保留草稿：dirty 不动，用户改完还能再存；错误内联显示。
    const message = errorText(error) || t('保存失败');
    const problems = Array.isArray(error?.problems)
      ? error.problems
          .map((item) => (typeof item === 'string' ? item : item?.message || ''))
          .filter(Boolean)
          .slice(0, 3)
      : [];
    state.dirty = true;
    showFormError(ctx, message, problems);
    notify(message, 'error');
    return false;
  } finally {
    state.saving = false;
    dom.save.disabled = false;
  }
}

/**
 * 测试/触发前先落盘（UI-01）：表单有未保存改动时，服务端拿到的仍是旧配置。
 * 自动保存并明确说出来，别让用户以为测的是刚改的那份。
 */
async function saveBeforeAction(ctx, message) {
  const { state, notify } = ctx;
  if (!state.dirty) return true;
  const saved = await save(ctx, null, { silent: true });
  if (!saved) return false;
  notify(message);
  return true;
}

/** 跳过/拒绝原因：优先用服务端稳定 code 拼当前语言，旧响应再走 code 或原文（A-10）。 */
function skipReasonText(ctx, data) {
  const { t } = ctx;
  const params = data?.reasonParams || {};
  switch (data?.reasonCode) {
    case 'trigger_firing':
      return t('上一次触发还在启动中');
    case 'trigger_disabled':
      return t('自动化已停用');
    case 'trigger_deduped':
      return t('同一事件已在去抖窗口内触发过');
    case 'trigger_min_interval':
      return t('距离上次触发不足 {min} 秒，还要等 {wait} 秒', params);
    case 'trigger_max_runs':
      return t('一小时内已触发 {recent} 次，达到上限 {max}', params);
    case 'trigger_template_missing':
      return t('绑定的模板 {templateId} 已经不存在', params);
    default:
      if (data?.code) return localizeApiError(data.code, data?.reason || '');
      return t(data?.reason || '未知原因');
  }
}

async function fire(ctx) {
  const { state, request, notify, errorText, t, view } = ctx;
  if (!state.current || state.firing) return;
  // 在途状态放在 state 上（C-02）：15 秒后台刷新会调用 updateActions，
  // 只设 dom.disabled 会被重新算回可点，慢请求期间就能重复触发。
  state.firing = true;
  view.updateActions();
  try {
    if (!(await saveBeforeAction(ctx, t('已保存当前修改，正在触发')))) return;
    const data = await request(`/api/triggers/${state.current.id}/fire`, {
      method: 'POST',
      // manual：这是桌面端的人工操作，不该被 webhook 口令挡住；
      // 外部调用不带这个字段，仍然要过口令。
      body: { reason: '桌面端手动触发', manual: true },
      timeout: 120_000,
    });
    if (data.skipped) {
      const reason = skipReasonText(ctx, data);
      state.rowErrors.set(state.current.id, reason);
      notify(t('这次没有启动：{reason}', { reason }));
    } else {
      state.rowErrors.delete(state.current.id);
      notify(t('已启动运行 {id}', { id: data.run?.id || '' }));
      // 自动化发起的运行也要认领：会话侧的发送锁、停止按钮与历史列表都得知道（R2-01）。
      if (data.run?.id) ctx.onRunStarted?.(data.run.id, data.run);
    }
    view.renderList();
    await refresh(ctx);
  } catch (error) {
    const message = errorText(error);
    if (state.current?.id) {
      state.rowErrors.set(state.current.id, message);
      view.renderList();
    }
    notify(message, 'error');
  } finally {
    state.firing = false;
    view.updateActions();
  }
}

async function cancelLast(ctx) {
  const { state, request, notify, errorText, t, view } = ctx;
  if (!state.current || state.cancelPending) return;
  state.cancelPending = true;
  view.updateActions();
  try {
    const data = await request(`/api/triggers/${state.current.id}/cancel`, { method: 'POST', body: {} });
    notify(data.already ? t('那次运行已经结束了') : t('已请求停止'));
    await refresh(ctx);
  } catch (error) {
    notify(errorText(error), 'error');
  } finally {
    state.cancelPending = false;
    view.updateActions();
  }
}

/* ── 测试触发（U03）：只校验，不启动运行 ───────────────── */

async function testTrigger(ctx) {
  const { dom, state, request, notify, errorText, t, view } = ctx;
  if (!state.current || state.testing) return;
  state.testing = true;
  view.updateActions();
  try {
    if (!(await saveBeforeAction(ctx, t('已保存当前修改，正在测试')))) return;
    const result = await request(`/api/triggers/${state.current.id}/test`, { method: 'POST', body: {} });
    renderTestResult(dom, result);
  } catch (error) {
    notify(errorText(error), 'error');
  } finally {
    state.testing = false;
    view.updateActions();
  }
}

function closeTestDialog(ctx) {
  const { dom } = ctx;
  if (dom.testPanel) dom.testPanel.hidden = true;
}

// eslint-disable-next-line complexity -- 启停/重新授权恢复按状态选择接口并回填当前表单。
async function toggle(ctx, id) {
  const { state, request, notify, errorText, t, view } = ctx;
  if (!id || state.togglingId) return;
  const trigger = state.triggers.find((item) => item.id === id);
  if (!trigger) return;
  const next = trigger.enabled === false;
  state.togglingId = id;
  state.rowErrors.delete(id);
  view.renderList();
  try {
    const needsReauth =
      trigger.status?.needsReauthorization === true || trigger.needsReauthorization === true;
    const data =
      next && needsReauth
        ? await request(`/api/triggers/${encodeURIComponent(id)}/resume`, {
            method: 'POST',
            body: {
              confirm: true,
              permissions: { sandboxMode: trigger.permissions?.sandboxMode || 'inherit' },
            },
          })
        : await request(`/api/triggers/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: { enabled: next, ...(next ? { confirm: true } : {}) },
          });
    const updated = data?.trigger || data?.automation || null;
    if (updated) {
      const at = state.triggers.findIndex((item) => item.id === id);
      if (at !== -1) state.triggers[at] = updated;
      if (state.current?.id === id) {
        state.current = updated;
        // 正在编辑的当前自动化被行内开关切换：表单勾选同步到服务端值，避免稍后保存把开关改回去。
        const { dom } = ctx;
        if (dom.enabled) dom.enabled.checked = updated.enabled !== false;
      }
    }
    state.refreshGen = (state.refreshGen || 0) + 1;
    notify(
      next && needsReauth
        ? t('已重新授权并启用：{name}', { name: trigger.name || id })
        : t(next ? '已启用：{name}' : '已暂停：{name}', { name: trigger.name || id }),
    );
    await refresh(ctx);
  } catch (error) {
    state.rowErrors.set(id, errorText(error) || t('操作失败'));
    notify(errorText(error), 'error');
  } finally {
    state.togglingId = '';
    view.renderList();
    view.renderStatus();
    view.updateActions();
  }
}

async function deleteTrigger(ctx, id) {
  const { state, request, notify, errorText, t, view } = ctx;
  if (!id || state.removing) return false;
  state.removing = true;
  state.removingId = id;
  state.rowErrors.delete(id);
  view.renderList();
  view.updateActions();
  try {
    await request(`/api/triggers/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (state.current?.id === id) state.current = null;
    state.confirmDeleteId = '';
    state.refreshGen = (state.refreshGen || 0) + 1;
    notify(t('已删除'));
    await refresh(ctx);
    return true;
  } catch (error) {
    state.rowErrors.set(id, errorText(error) || t('删除失败'));
    notify(errorText(error), 'error');
    return false;
  } finally {
    state.removing = false;
    state.removingId = '';
    view.renderList();
    view.updateActions();
  }
}

async function remove(ctx) {
  const { state, t } = ctx;
  if (!state.current || state.removing) return;
  const targetId = state.current.id;
  const ok = await askConfirm({
    title: t('删除自动化'),
    message: t('删除自动化「{name}」？', { name: state.current.name || state.current.id }),
    detail: t('删除后不再监听；已经产生的运行记录会保留。'),
    confirmLabel: t('删除自动化'),
    danger: true,
  });
  if (!ok || state.removing) return;
  await deleteTrigger(ctx, targetId);
}

async function removeById(ctx, id) {
  if (!id || ctx.state.removing) return;
  await deleteTrigger(ctx, id);
}

async function openHistory(ctx, id) {
  const { dom, state, request, errorText, view } = ctx;
  if (!id || !dom.history) return;
  state.historyId = id;
  state.historyLoading = true;
  state.historyError = '';
  state.history = null;
  view.renderHistory();
  try {
    const data = await request(`/api/triggers/${encodeURIComponent(id)}/runs?limit=20`);
    if (state.historyId !== id) return;
    state.history = data && typeof data === 'object' ? data : { runs: [], threadIds: [] };
    state.historyLoading = false;
    state.historyError = '';
    view.renderHistory();
  } catch (error) {
    if (state.historyId !== id) return;
    state.historyLoading = false;
    state.historyError = errorText(error) || '加载失败';
    view.renderHistory();
  }
}

function closeHistory(ctx) {
  const { dom, state } = ctx;
  state.history = null;
  state.historyId = '';
  state.historyLoading = false;
  state.historyError = '';
  if (dom.history) dom.history.hidden = true;
  dom.historyList?.replaceChildren();
  if (dom.historyNote) dom.historyNote.hidden = true;
}

function discard(ctx) {
  const { dom, state, view } = ctx;
  state.dirty = false;
  state.clearSecret = false;
  dom.hint.hidden = true;
  if (state.source === 'draft') selectDraft(ctx);
  else if (state.current?.id) select(ctx, state.current.id, { keepDirty: true });
  else view.newDraft();
}

/**
 * @param {object} ctx
 * @param {object} ctx.dom
 * @param {object} ctx.state
 * @param {Function} ctx.request
 * @param {Function} ctx.notify
 * @param {object} ctx.view   createTriggersView 的返回值
 */
export function createTriggersController(ctx) {
  return {
    refresh: (opts) => refresh(ctx, opts),
    select: (id, opts) => select(ctx, id, opts),
    selectDraft: () => selectDraft(ctx),
    save: (event, opts) => save(ctx, event, opts),
    fire: () => fire(ctx),
    cancelLast: () => cancelLast(ctx),
    testTrigger: () => testTrigger(ctx),
    closeTestDialog: () => closeTestDialog(ctx),
    remove: () => remove(ctx),
    removeById: (id) => removeById(ctx, id),
    openHistory: (id) => openHistory(ctx, id),
    closeHistory: () => closeHistory(ctx),
    toggle: (id) => toggle(ctx, id),
    confirmDiscard: (message) => confirmDiscard(ctx, message),
    discard: () => discard(ctx),
  };
}
