/* icolink · 触发器动作控制器
   刷新、切换、保存、立即触发、取消最近一次、测试（只校验）、删除。
   表单与列表的渲染在 triggers-view.js；这里只发请求、迁移状态、调渲染。

   状态仍由视图实例持有（state 是传入的引用）；未保存守卫与「先保存再动作」
   的语义原样保留。

   迁移说明：函数体从 triggers.js 原样搬来，闭包依赖改成调用时传入的 ctx。 */

import { decideRefresh } from './trigger-draft.js';
import { askUnsaved } from './unsaved.js';
import { askConfirm } from './confirm.js';
import { renderTestResult } from './trigger-test-view.js';

async function refresh(ctx, { quiet = false } = {}) {
  const { dom, state, request, notify, t, view } = ctx;
  if (state.loading) return;
  state.loading = true;
  try {
    const [triggers, workflows] = await Promise.all([request('/api/triggers'), request('/api/workflows')]);
    state.triggers = Array.isArray(triggers.triggers) ? triggers.triggers : [];
    state.workflows = Array.isArray(workflows.workflows) ? workflows.workflows : [];
    view.renderList();
    view.renderWorkflowOptions();
    view.updateBadge();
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
      // 正在编辑的触发器被别的窗口删了。草稿留着，之后的保存按新建处理；
      // 静默清空等于把用户刚写的内容一起删掉。
      state.current = null;
      view.renderList();
      view.renderStatus();
      view.updateActions();
      dom.hint.hidden = false;
      dom.hint.textContent = t('未保存（原触发器已被删除，保存会新建一条）');
      notify(t('正在编辑的触发器已被删除，改动仍保留在表单里'), 'error');
    } else if (plan.action === 'select') {
      select(ctx, plan.id, { keepDirty: true });
    } else {
      view.newDraft();
    }
  } catch (error) {
    // 后台刷新失败不弹红框：15 秒一次会把「连不上」刷成一屏噪音。
    if (!quiet) notify(error.message, 'error');
  } finally {
    state.loading = false;
  }
}

/**
 * 视图内的「未保存」守卫（UI-01）：换触发器 / 新建都走同一套三选一。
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

async function select(ctx, id, { keepDirty = false } = {}) {
  const { state, t, view } = ctx;
  const trigger = state.triggers.find((item) => item.id === id);
  if (!trigger) return false;
  if (state.dirty && !keepDirty) {
    if (!(await confirmDiscard(ctx, t('当前改动还没保存，切换会丢失。')))) return false;
  }
  state.current = trigger;
  state.dirty = false;
  state.clearSecret = false;
  view.fillForm(trigger);
  return true;
}

function collect(ctx) {
  const { dom, state } = ctx;
  const params = {};
  for (const line of String(dom.params.value || '').split('\n')) {
    const index = line.indexOf('=');
    if (index <= 0) continue;
    const key = line.slice(0, index).trim();
    const value = line.slice(index + 1).trim();
    if (key) params[key] = value;
  }
  const minutes = Number(dom.budgetMinutes.value) || 0;
  return {
    name: String(dom.name.value || '').trim(),
    workflowId: dom.workflow?.value || '',
    type: dom.type.value,
    enabled: dom.enabled.checked,
    params,
    schedule: { everySec: Number(dom.every.value) || 900 },
    files: {
      paths: String(dom.paths.value || '')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
      debounceSec: Number(dom.debounce.value) || 30,
      recursive: dom.recursive ? dom.recursive.checked : true,
    },
    // 口令是只写字段：空串 = 保持原值（服务端语义），
    // 只有点过「清除」才发 clearSecret。
    secret: String(dom.secret.value || '').trim(),
    ...(state.clearSecret ? { clearSecret: true } : {}),
    limits: {
      minIntervalSec: Number(dom.minInterval.value) || 0,
      maxRunsPerHour: Number(dom.maxRuns.value) || 1,
    },
    budget: minutes > 0 ? { policy: dom.policy.value, limits: { maxDurationMs: minutes * 60_000 } } : null,
  };
}

async function save(ctx, event, { silent = false } = {}) {
  const { dom, state, request, notify, t } = ctx;
  event?.preventDefault();
  const payload = collect(ctx);
  if (!payload.name) {
    notify(t('触发器需要一个名字'), 'error');
    dom.name.focus();
    return false;
  }
  if (!payload.workflowId) {
    notify(t('先选一个工作流模板'), 'error');
    dom.workflow?.focus();
    return false;
  }
  dom.save.disabled = true;
  try {
    const data = state.current
      ? await request(`/api/triggers/${state.current.id}`, { method: 'PATCH', body: payload })
      : await request('/api/triggers', { method: 'POST', body: payload });
    state.current = data.trigger;
    state.dirty = false;
    state.clearSecret = false;
    if (!silent) notify(t('已保存'));
    await refresh(ctx);
    if (data.trigger?.id) select(ctx, data.trigger.id, { keepDirty: true });
    return true;
  } catch (error) {
    // 失败保留草稿：dirty 不动，用户改完还能再存。
    notify(error.message, 'error');
    return false;
  } finally {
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

async function fire(ctx) {
  const { dom, state, request, notify, t, view } = ctx;
  if (!state.current) return;
  if (!(await saveBeforeAction(ctx, t('已保存当前修改，正在触发')))) return;
  dom.fire.disabled = true;
  try {
    const data = await request(`/api/triggers/${state.current.id}/fire`, {
      method: 'POST',
      // manual：这是桌面端的人工操作，不该被 webhook 口令挡住；
      // 外部调用不带这个字段，仍然要过口令。
      body: { reason: '桌面端手动触发', manual: true },
    });
    if (data.skipped) notify(t('这次没有启动：{reason}', { reason: data.reason }));
    else notify(t('已启动运行 {id}', { id: data.run?.id || '' }));
    await refresh(ctx);
  } catch (error) {
    notify(error.message, 'error');
  } finally {
    view.updateActions();
  }
}

async function cancelLast(ctx) {
  const { state, request, notify, t } = ctx;
  if (!state.current) return;
  try {
    const data = await request(`/api/triggers/${state.current.id}/cancel`, { method: 'POST', body: {} });
    notify(data.already ? t('那次运行已经结束了') : t('已请求停止'));
    await refresh(ctx);
  } catch (error) {
    notify(error.message, 'error');
  }
}

/* ── 测试触发（U03）：只校验，不启动运行 ───────────────── */

async function testTrigger(ctx) {
  const { dom, state, request, notify, t } = ctx;
  if (!state.current) return;
  if (!(await saveBeforeAction(ctx, t('已保存当前修改，正在测试')))) return;
  dom.test.disabled = true;
  try {
    const result = await request(`/api/triggers/${state.current.id}/test`, { method: 'POST', body: {} });
    renderTestResult(dom, result);
  } catch (error) {
    notify(error.message, 'error');
  } finally {
    dom.test.disabled = !state.current;
  }
}

function closeTestDialog(ctx) {
  const { dom } = ctx;
  if (typeof dom.testDialog?.close === 'function') dom.testDialog.close();
  else dom.testDialog?.removeAttribute('open');
}

async function remove(ctx) {
  const { state, request, notify, t } = ctx;
  if (!state.current) return;
  const ok = await askConfirm({
    title: t('删除触发器'),
    message: t('删除触发器「{name}」？', { name: state.current.name || state.current.id }),
    detail: t('删除后不再监听；已经产生的运行记录会保留。'),
    confirmLabel: t('删除触发器'),
    danger: true,
  });
  if (!ok) return;
  try {
    await request(`/api/triggers/${state.current.id}`, { method: 'DELETE' });
    state.current = null;
    notify(t('已删除'));
    await refresh(ctx);
  } catch (error) {
    notify(error.message, 'error');
  }
}

function discard(ctx) {
  const { dom, state, view } = ctx;
  state.dirty = false;
  state.clearSecret = false;
  dom.hint.hidden = true;
  if (state.current?.id) select(ctx, state.current.id, { keepDirty: true });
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
    save: (event, opts) => save(ctx, event, opts),
    fire: () => fire(ctx),
    cancelLast: () => cancelLast(ctx),
    testTrigger: () => testTrigger(ctx),
    closeTestDialog: () => closeTestDialog(ctx),
    remove: () => remove(ctx),
    confirmDiscard: (message) => confirmDiscard(ctx, message),
    discard: () => discard(ctx),
  };
}
