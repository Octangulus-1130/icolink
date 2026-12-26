/* icolink · 工作流模板生命周期
   左侧模板列表、新建草稿、切换模板、使用示例、未保存守卫。
   节点与选择状态仍由编辑器实例持有；这里只按传入的动作重置与渲染。

   迁移说明：函数体从 workflows.js 原样搬来，闭包依赖改成调用时传入的 ctx。 */

import { getLocale } from '../i18n.js';
import { WORKFLOW_EXAMPLES, exampleText, prepareExampleTemplate } from '../examples.js';
import { askUnsaved } from '../unsaved.js';
import { createNode, ensurePositions, nextNodeId, nodesFromTemplate } from '../workflow-model.js';
import { h } from './fields.js';
import { openSheet, saveBlob } from '../app/dom.js';

const WORKFLOW_KEY = 'icolink.workflow';

function defaultHarnesses(ctx) {
  const { state } = ctx;
  return state.harnesses
    .filter((item) => item.detected)
    .map((item) => item.id)
    .slice(0, 2);
}

function newDraft(ctx) {
  const { state, t, cancelPointerGestures, stopPolling, render } = ctx;
  // 新建草稿也要作废在途的模板切换（R2-10）。
  state.templateSeq = (state.templateSeq || 0) + 1;
  // 换模板前先收掉拖动：旧节点马上要从 DOM 移除，手势不能继续改它。
  cancelPointerGestures('template-switch');
  stopPolling();
  const first = createNode('agent', { x: 80, y: 80 });
  first.id = nextNodeId([]);
  first.title = t('任务 1');
  state.current = {
    id: '',
    name: t('未命名工作流'),
    description: '',
    domain: '',
    requiredCapabilities: [],
    expectedDeliverables: [],
    acceptanceCriteria: [],
    riskLevel: 'medium',
    recommendedHarnesses: [],
    reviewPolicy: { required: false, independence: 'different-harness', maxRevisions: 1 },
    version: 1,
    params: [],
    defaults: {
      harnesses: defaultHarnesses(ctx),
      mode: 'lead',
      rounds: 3,
      synthesize: true,
      timeoutSec: 0,
      budget: null,
    },
    promptTemplate: '',
  };
  state.nodes = [first];
  state.selectedId = first.id;
  state.selectedEdge = null;
  // 空白草稿不算「未保存」：刚打开工作流视图时自动建的那一个节点，
  // 不该让「使用示例 / 离开视图」弹一句「修改会丢失」。
  state.dirty = false;
  state.history = [];
  state.future = [];
  state.keyboardConnect = null;
  state.problems = [];
  state.status = {};
  state.run = null;
  state.runId = '';
  state.zoom = 1;
  state.pan = { x: 24, y: 24 };
  ctx.view.clearFitNotice?.();
  render();
}

async function selectTemplate(ctx, id) {
  const { state, request, cancelPointerGestures, stopPolling, render } = ctx;
  const { fitView } = ctx.view;
  const seq = (state.templateSeq = (state.templateSeq || 0) + 1);
  state.templatePending = id;
  let data;
  try {
    data = await request(`/api/workflows/${id}`);
  } catch (error) {
    if (seq === state.templateSeq) state.templatePending = '';
    throw error;
  }
  // 连点两个模板时只有最后点的那份能落地：先点的请求晚回也不许覆盖画布（R2-10）。
  if (seq !== state.templateSeq) return;
  state.templatePending = '';
  cancelPointerGestures('template-switch');
  stopPolling();
  state.current = data.workflow;
  state.nodes = ensurePositions(nodesFromTemplate(data.workflow));
  state.selectedId = '';
  state.selectedEdge = null;
  state.dirty = false;
  state.history = [];
  state.future = [];
  state.keyboardConnect = null;
  state.problems = [];
  state.status = {};
  state.run = null;
  state.runId = '';
  state.zoom = 1;
  state.pan = { x: 24, y: 24 };
  try {
    window.localStorage.setItem(WORKFLOW_KEY, id);
  } catch {
    /* 隐私模式下写不了，不影响使用 */
  }
  render();
  // 打开模板先看全貌：7 个节点在 1080px 宽里默认会有一半在视野外。
  fitView();
}

function renderTemplateList(ctx) {
  const { dom, state, t } = ctx;
  dom.templates.replaceChildren();
  dom.count.textContent = state.templates.length ? String(state.templates.length) : '';
  dom.sideEmpty.hidden = state.templates.length > 0;
  for (const item of state.templates) {
    const li = h('li');
    const button = h('button', 'wf-template');
    button.type = 'button';
    if (state.current?.id === item.id) button.classList.add('is-current');
    button.append(h('strong', '', item.name || item.id));
    button.append(h('span', '', `v${item.version} · ${t('{n} 个节点', { n: item.tasks })}`));
    const metaBits = [];
    if (item.domain) metaBits.push(t('领域：{domain}', { domain: item.domain }));
    if (item.riskLevel) metaBits.push(t('风险：{level}', { level: t(riskLabel(item.riskLevel)) }));
    if (Array.isArray(item.requiredCapabilities) && item.requiredCapabilities.length) {
      metaBits.push(t('能力：{list}', { list: item.requiredCapabilities.slice(0, 3).join('、') }));
    }
    if (metaBits.length) button.append(h('span', 'wf-template-meta', metaBits.join(' · ')));
    if (item.description) {
      const note = String(item.description).trim();
      if (note) {
        button.append(h('span', 'wf-template-desc', note.length > 72 ? `${note.slice(0, 71)}…` : note));
      }
    }
    button.addEventListener('click', () => {
      switchTemplate(ctx, item.id).catch((error) => ctx.notify(ctx.errorText(error), 'error'));
    });
    li.append(button);
    dom.templates.append(li);
  }
}

/** 验证节点必须指定审查者；示例不绑定机器，取本机第一个真正可用的。 */
function firstUsableHarnessId(ctx) {
  const { state } = ctx;
  const item = state.harnesses.find(
    (harness) => harness.detected && harness.probeOk !== false && harness.authStatus !== 'missing',
  );
  return item?.id || '';
}

function riskLabel(level) {
  if (level === 'high') return '高';
  if (level === 'medium') return '中';
  return '低';
}

function renderExamples(ctx) {
  const { dom, t } = ctx;
  if (!dom.exampleList) return;
  dom.exampleList.replaceChildren();
  for (const example of WORKFLOW_EXAMPLES) {
    const text = exampleText(example, getLocale());
    const card = h('div', 'wf-example');
    const body = h('div', 'wf-example-text');
    body.append(h('strong', '', text.name));
    body.append(h('p', '', text.description));
    const metaBits = [t('{n} 个节点', { n: example.graph.tasks.length })];
    if (example.riskLevel) metaBits.push(t('风险：{level}', { level: t(riskLabel(example.riskLevel)) }));
    if (example.domain) metaBits.push(t('领域：{domain}', { domain: example.domain }));
    if (Array.isArray(example.requiredCapabilities) && example.requiredCapabilities.length) {
      metaBits.push(t('能力：{list}', { list: example.requiredCapabilities.slice(0, 3).join('、') }));
    }
    if (Array.isArray(example.expectedDeliverables) && example.expectedDeliverables.length) {
      metaBits.push(t('交付物 {n} 项', { n: example.expectedDeliverables.length }));
    }
    if (example.reviewPolicy?.required === true) metaBits.push(t('要求独立复核'));
    body.append(h('small', 'wf-example-meta', metaBits.join(' · ')));
    const use = h('button', 'btn btn-primary btn-sm', t('使用这个示例'));
    use.type = 'button';
    use.addEventListener('click', () => {
      createFromExample(ctx, example, use).catch((error) => ctx.notify(ctx.errorText(error), 'error'));
    });
    card.append(body, use);
    dom.exampleList.append(card);
  }
  dom.exampleNote.classList.remove('is-error');
  dom.exampleNote.textContent = '';
}

/**
 * 视图内的「未保存」守卫（UI-01）：换模板 / 新建 / 用示例 / 清空都走同一套
 * 三选一，不再用 confirm 把「取消」和「放弃」混成一个按钮。
 * @returns {Promise<boolean>} 是否可以继续
 */
async function confirmDiscard(ctx, message) {
  const { state, t, save } = ctx;
  if (!state.dirty) return true;
  const choice = await askUnsaved({ message, saveLabel: t('保存并继续') });
  if (choice === 'cancel') return false;
  if (choice === 'save') return save({ silent: true });
  return true;
}

async function switchTemplate(ctx, id) {
  const { state, t } = ctx;
  // 点「当前已经落地」的模板是无操作：重复拉取会把已选的节点、缩放与未保存
  // 提示一并重置。但如果另一个模板正在途中（pending），点回当前模板是要
  // 取消那次切换，必须继续（连点两个模板时后点的必须赢，R2-10）。
  const pending = state.templatePending || '';
  if (state.current?.id === id && (!pending || pending === id)) return;
  if (!(await confirmDiscard(ctx, t('当前修改还没保存，切换会丢失。')))) return;
  await selectTemplate(ctx, id);
}

function setExampleButtonsBusy(ctx, activeButton, busy) {
  for (const item of ctx.dom.exampleList?.querySelectorAll('button') || []) {
    item.disabled = busy;
    if (busy && item === activeButton) item.setAttribute('aria-busy', 'true');
    else item.removeAttribute('aria-busy');
  }
}

async function createFromExample(ctx, example, button) {
  const { dom, request, notify, errorText, t, reloadTemplates, state } = ctx;
  // 一份示例创建在途时，对话框里其它示例按钮也不能再发起第二轮（A-09）。
  if (state.exampleCreating) return;
  state.exampleCreating = true;
  setExampleButtonsBusy(ctx, button, true);
  try {
    if (!(await confirmDiscard(ctx, t('当前修改还没保存，使用示例会丢失。')))) return;
    const harness = firstUsableHarnessId(ctx);
    if (!harness) {
      dom.exampleNote.classList.add('is-error');
      dom.exampleNote.textContent = t('还没有可用的执行者：先在 Harness 详情页登录或添加，再回来使用示例。');
      return;
    }
    const locale = getLocale();
    const text = exampleText(example, locale);
    try {
      // 与服务端同一个创建入口：示例不是特殊格式，只是一份合法的设计图。
      const payload = prepareExampleTemplate(example, harness, locale);
      const data = await request('/api/workflows', {
        method: 'POST',
        body: payload,
      });
      await reloadTemplates();
      await selectTemplate(ctx, data.workflow.id);
      closeExamples(ctx);
      notify(t('已从示例创建「{name}」', { name: text.name }));
    } catch (error) {
      dom.exampleNote.classList.add('is-error');
      dom.exampleNote.textContent = errorText(error);
    }
  } finally {
    state.exampleCreating = false;
    setExampleButtonsBusy(ctx, button, false);
  }
}

function safeExportName(template) {
  const base = String(template?.name || '')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return `workflow-${base || template?.id || 'template'}.json`;
}

/** P2-08：导出当前模板为 JSON 下载（与服务端 /export 同一份文档）。 */
async function exportCurrent(ctx) {
  const { state, dom, notify, errorText, t } = ctx;
  if (!state.current?.id) {
    notify(t('先保存或选择一个模板再导出。'), 'error');
    return;
  }
  if (state.dirty && !(await ctx.save({ silent: true }))) return;
  const id = state.current?.id;
  if (!id) return;
  if (dom.exportBtn) dom.exportBtn.disabled = true;
  try {
    const doc = await ctx.request(`/api/workflows/${encodeURIComponent(id)}/export`);
    const blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json;charset=utf-8' });
    saveBlob(blob, safeExportName(state.current));
    notify(t('已导出模板。'));
  } catch (error) {
    if (error?.code !== 'unauthorized') notify(errorText(error), 'error');
  } finally {
    if (dom.exportBtn) dom.exportBtn.disabled = false;
  }
}

/** P2-08：复制当前模板（服务端 /copy），随后选中新副本。 */
async function copyCurrent(ctx) {
  const { state, dom, notify, errorText, t, reloadTemplates } = ctx;
  const id = state.current?.id;
  if (!id) {
    notify(t('先保存或选择一个模板再复制。'), 'error');
    return;
  }
  if (!(await confirmDiscard(ctx, t('当前修改还没保存，复制会丢失这些改动。')))) return;
  if (dom.copyBtn) dom.copyBtn.disabled = true;
  try {
    const data = await ctx.request(`/api/workflows/${encodeURIComponent(id)}/copy`, {
      method: 'POST',
      body: {},
    });
    await reloadTemplates();
    if (data?.workflow?.id) await selectTemplate(ctx, data.workflow.id);
    notify(t('已复制模板「{name}」', { name: data?.workflow?.name || '' }));
  } catch (error) {
    if (error?.code !== 'unauthorized') notify(errorText(error), 'error');
  } finally {
    if (dom.copyBtn) dom.copyBtn.disabled = false;
  }
}

/** P2-08：从本地 JSON 文件导入模板（POST /api/workflows/import）。 */
async function importFile(ctx) {
  const { dom, notify, errorText, t, reloadTemplates, state } = ctx;
  const input = dom.importFile;
  const file = input?.files?.[0];
  if (!file) return;
  const resetInput = () => {
    try {
      if (input) input.value = '';
    } catch {
      /* 某些环境不允许重置 file input */
    }
  };
  if (state.importing) {
    resetInput();
    return;
  }
  state.importing = true;
  if (dom.importBtn) dom.importBtn.disabled = true;
  try {
    if (!(await confirmDiscard(ctx, t('当前修改还没保存，导入模板会丢失这些改动。')))) return;
    let parsed;
    try {
      parsed = JSON.parse(await file.text());
    } catch {
      notify(t('导入失败：文件不是合法的 JSON。'), 'error');
      return;
    }
    const data = await ctx.request('/api/workflows/import', { method: 'POST', body: parsed });
    await reloadTemplates();
    if (data?.workflow?.id) await selectTemplate(ctx, data.workflow.id);
    notify(
      data?.renamed
        ? t('已导入模板「{name}」（名称重复，已自动改名）', { name: data?.workflow?.name || '' })
        : t('已导入模板「{name}」', { name: data?.workflow?.name || '' }),
    );
  } catch (error) {
    if (error?.code !== 'unauthorized') notify(errorText(error), 'error');
  } finally {
    state.importing = false;
    if (dom.importBtn) dom.importBtn.disabled = false;
    resetInput();
  }
}

function openExamples(ctx) {
  const { dom } = ctx;
  renderExamples(ctx);
  openSheet(dom.exampleDialog);
}

function closeExamples(ctx) {
  const { dom } = ctx;
  if (!dom.exampleDialog) return;
  if (typeof dom.exampleDialog.close === 'function') dom.exampleDialog.close();
  else dom.exampleDialog.removeAttribute('open');
}

/**
 * @param {object} ctx
 * @param {object} ctx.dom
 * @param {object} ctx.state
 * @param {Function} ctx.request
 * @param {Function} ctx.notify
 * @param {Function} ctx.t
 * @param {()=>void} ctx.cancelPointerGestures
 * @param {()=>void} ctx.stopPolling
 * @param {()=>void} ctx.render
 * @param {{fitView:Function}} ctx.view
 * @param {()=>Promise<boolean>} ctx.save
 * @param {()=>Promise<void>} ctx.reloadTemplates
 */
export function createWorkflowTemplates(ctx) {
  return {
    renderTemplateList: () => renderTemplateList(ctx),
    newDraft: () => newDraft(ctx),
    selectTemplate: (id) => selectTemplate(ctx, id),
    switchTemplate: (id) => switchTemplate(ctx, id),
    confirmDiscard: (message) => confirmDiscard(ctx, message),
    openExamples: () => openExamples(ctx),
    closeExamples: () => closeExamples(ctx),
    createFromExample: (example, button) => createFromExample(ctx, example, button),
    exportCurrent: () => exportCurrent(ctx),
    copyCurrent: () => copyCurrent(ctx),
    importFile: () => importFile(ctx),
  };
}
