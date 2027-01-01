/* icolink · 工作流运行侧
   保存、运行参数、预演、启动与轮询、失败定位、单节点重跑、删除模板。
   编辑状态仍由编辑器实例持有；这里只按传入的请求与渲染动作工作。

   迁移说明：函数体从 workflows.js 原样搬来，闭包依赖改成调用时传入的 ctx；
   renderPreview 原本一个函数里堆了事实区与任务区，这里拆成两段。 */

import { t } from '../i18n.js';
import { projectIdForCwd } from '../project-scope.js';
import { planView, joinView } from '../workflow-preview.js';
import { nodesToTasks, validateDraft } from '../workflow-model.js';
import { askConfirm } from '../confirm.js';
import { field, h, selectOf } from './fields.js';
import { computeStatus } from './status.js';
import { footerState } from './footer-state.js';
import { renderSimulationResult, renderTestProgress, renderTrialResult } from './test-panel.js';
import { openSheet } from '../app/dom.js';

const TERMINAL = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);

/** 保存 / 运行 / 预演 / 测试按钮的忙态：在途时禁用并标 aria-busy，避免连点（R2-04）。 */
function syncBusy(ctx) {
  const { dom, state } = ctx;
  const mark = (button, busy) => {
    if (!button) return;
    button.disabled = busy;
    button.setAttribute('aria-busy', busy ? 'true' : 'false');
  };
  mark(dom.save, state.saving);
  mark(dom.run, state.runPending);
  mark(dom.preview, state.previewPending);
  mark(dom.test, state.testPending);
  mark(dom.trial, state.trialPending);
}

// eslint-disable-next-line complexity -- 保存前校验/命名/元数据字段拼装集中一次请求
async function save(ctx, { silent = false } = {}) {
  const { state, request, notify, errorText, t, loadTemplates, render, renderProblems } = ctx;
  if (state.saving) return false;
  if (!state.current) return false;
  if (!String(state.current.name || '').trim()) {
    notify(t('模板需要一个名字'), 'error');
    return false;
  }
  const problems = validateDraft(state.nodes);
  if (problems.length) {
    state.problems = problems;
    renderProblems();
    ctx.onEvent?.('validation:failed', { message: problems[0].message, count: problems.length });
    notify(t(problems[0].message), 'error');
    return false;
  }
  const current = state.current;
  const payload = {
    name: current.name,
    description: current.description || '',
    // C-01 元数据：保存时一个都不能丢，否则只是画布上改了、重启就变默认。
    domain: current.domain || '',
    requiredCapabilities: Array.isArray(current.requiredCapabilities) ? current.requiredCapabilities : [],
    expectedDeliverables: Array.isArray(current.expectedDeliverables) ? current.expectedDeliverables : [],
    acceptanceCriteria: Array.isArray(current.acceptanceCriteria) ? current.acceptanceCriteria : [],
    riskLevel: current.riskLevel || 'medium',
    recommendedHarnesses: Array.isArray(current.recommendedHarnesses) ? current.recommendedHarnesses : [],
    reviewPolicy: current.reviewPolicy || undefined,
    params: current.params || [],
    defaults: current.defaults || {},
    promptTemplate: current.promptTemplate || '',
    graph: { tasks: nodesToTasks(state.nodes) },
  };
  // 新建模板的 POST 在途时再点一次会生成两份同名模板：入口先拿锁（R2-04）。
  state.saving = true;
  syncBusy(ctx);
  try {
    const data = state.current.id
      ? await request(`/api/workflows/${state.current.id}`, { method: 'PATCH', body: payload })
      : await request('/api/workflows', { method: 'POST', body: payload });
    state.current = data.workflow;
    state.dirty = false;
    state.problems = [];
    await loadTemplates();
    render();
    if (!silent) notify(t('已保存'));
    ctx.onEvent?.('template:saved', {
      id: state.current?.id || '',
      name: state.current?.name || '',
      version: state.current?.version || 1,
      silent,
    });
    return true;
  } catch (error) {
    notify(errorText(error), 'error');
    return false;
  } finally {
    state.saving = false;
    syncBusy(ctx);
  }
}

function askParams(ctx, params) {
  const { t } = ctx;
  return new Promise((resolve) => {
    const dialog = h('dialog', 'sheet wf-param-dialog');
    dialog.setAttribute('aria-labelledby', 'wf-param-title');
    const inner = h('div', 'sheet-inner');
    const head = h('header', 'sheet-head');
    const headText = h('div', 'sheet-head-text');
    const title = h('h2', '', t('运行参数'));
    title.id = 'wf-param-title';
    headText.append(title);
    head.append(headText);
    const closeBtn = h('button', 'icon-btn', '×');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', t('取消'));
    closeBtn.addEventListener('click', () => dialog.close());
    head.append(closeBtn);
    inner.append(head);

    const body = h('div', 'sheet-body');
    const controls = new Map();
    for (const param of params) {
      let control;
      if (param.type === 'boolean') {
        control = h('input');
        control.type = 'checkbox';
        control.checked = param.default === true;
      } else if (param.type === 'enum') {
        control = selectOf(
          [{ value: '', label: '—' }, ...(param.options || []).map((value) => ({ value, label: value }))],
          param.default == null ? '' : String(param.default),
          () => {},
        );
      } else if (param.type === 'number') {
        control = h('input');
        control.type = 'number';
        control.value = param.default == null ? '' : String(param.default);
      } else {
        control = h('input');
        control.type = 'text';
        control.value = param.default == null ? '' : String(param.default);
        control.spellcheck = false;
      }
      controls.set(param, control);
      body.append(field(param.label || param.name, control, param.required ? t('必填') : ''));
    }
    inner.append(body);

    const foot = h('footer', 'sheet-foot');
    let result = null;
    const cancel = h('button', 'btn btn-quiet', t('取消'));
    cancel.type = 'button';
    cancel.addEventListener('click', () => {
      result = null;
      dialog.close();
    });
    const start = h('button', 'btn btn-primary', t('开始运行'));
    start.type = 'button';
    start.addEventListener('click', () => {
      const values = {};
      for (const [param, control] of controls) {
        if (param.type === 'boolean') values[param.name] = control.checked;
        else if (control.value !== '') values[param.name] = control.value;
      }
      result = values;
      dialog.close();
    });
    foot.append(cancel, start);
    inner.append(foot);
    dialog.append(inner);
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve(result);
    });
    document.body.append(dialog);
    openSheet(dialog);
  });
}

function startPolling(ctx, runId) {
  const { state, request, notify, errorText, loadTemplates, renderCanvas } = ctx;
  stopPolling(ctx);
  const seq = (state.pollSeq += 1);
  let busy = false;
  const tick = async () => {
    // 一次只允许一个请求在飞：1.4 秒的间隔里上一次还没回来就跳过这一拍。
    if (busy) return;
    busy = true;
    try {
      const data = await request(`/api/runs/${runId}`);
      // 期间切了模板、离开了视图或发起了重跑：这份快照已经不属于当前视图。
      if (seq !== state.pollSeq) return;
      state.run = data.run;
      state.status = computeStatus(state.nodes, data.run);
      if (!state.dragging) renderCanvas();
      ctx.run.renderFooter();
      if (TERMINAL.has(data.run.state)) {
        stopPolling(ctx);
        await loadTemplates();
        if (data.run.kind === 'trial') await refreshTrialResult(ctx, data.run);
      }
    } catch (error) {
      if (seq !== state.pollSeq) return;
      stopPolling(ctx);
      // 服务端的错误文本始终是中文，不随界面语言变；用文本判断「运行被清理」
      // 比拿本地的「找不到」文案去比更可靠。
      if (!String(error.serverMessage || error.message || '').includes('找不到')) {
        notify(errorText(error), 'error');
      }
    } finally {
      busy = false;
    }
  };
  tick();
  state.runTimer = window.setInterval(tick, 1400);
}

function stopPolling(ctx) {
  const { state } = ctx;
  if (state.runTimer) window.clearInterval(state.runTimer);
  state.runTimer = 0;
  // 停表同时作废在途请求：它回来时不该再改任何状态（R2-05/10）。
  state.pollSeq = (state.pollSeq || 0) + 1;
}

/** 回到工作流视图时接着看还在跑的那一次：suspend 只停了计时器，运行没有停。 */
function resumePolling(ctx) {
  const { state } = ctx;
  const run = state.run;
  if (!run?.id || TERMINAL.has(run.state) || state.runTimer) return;
  startPolling(ctx, run.id);
}

function renderFooter(ctx) {
  const { dom, state, nodeById, nodeStatus } = ctx;
  const node = nodeById(state.selectedId);
  const view = footerState({
    run: state.run,
    hasCurrent: Boolean(state.current?.id),
    node,
    nodeState: node ? nodeStatus(node).state : '',
    rerunning: state.rerunning,
  });
  dom.runState.className = `wf-run-state${view.tone ? ` ${view.tone}` : ''}`;
  dom.runState.textContent = view.label;
  dom.rerun.hidden = view.rerunHidden;
  dom.rerun.disabled = view.rerunDisabled;
  dom.locate.hidden = view.locateHidden;
}

function locateFailed(ctx) {
  const { state, notify, t, render } = ctx;
  const { centerNode } = ctx.view;
  for (const wanted of ['failed', 'blocked']) {
    for (const node of state.nodes) {
      if (state.status[node.id]?.state === wanted) {
        state.selectedId = node.id;
        state.selectedEdge = null;
        render();
        centerNode(node);
        return;
      }
    }
  }
  notify(t('这次运行没有失败的节点。'));
}

async function rerunSelected(ctx) {
  const { state, nodeById, request, notify, errorText, t, renderCanvas } = ctx;
  const { renderFooter, startPolling } = ctx.run;
  const node = nodeById(state.selectedId);
  const run = state.run;
  if (!node || !run) return;
  const mapped = run.graph?.nodeMap?.[node.id] || (node.kind === 'agent' ? [node.id] : []);
  if (!mapped.length) {
    notify(t('这个节点没有对应的任务，不能单独重跑。'), 'error');
    return;
  }
  const taskId = mapped[0];
  const label = node.kind === 'verify' ? t('重跑被验证的任务') : t('重跑节点');
  const ok = await askConfirm({
    title: label,
    message: t('{label}「{name}」以及它下游的所有节点？', { label, name: node.title || node.id }),
    detail: t('下游会重新执行，可能重复写入文件；已完成的上游会直接复用。'),
    confirmLabel: label,
    danger: true,
  });
  if (!ok) return;
  state.rerunning = true;
  renderFooter();
  try {
    const data = await request(`/api/runs/${run.id}/tasks/${encodeURIComponent(taskId)}/rerun`, {
      method: 'POST',
      body: {},
      timeout: 120_000,
    });
    state.run = data.run;
    state.runId = data.run.id;
    state.status = computeStatus(state.nodes, data.run);
    renderCanvas();
    renderFooter();
    startPolling(data.run.id);
    ctx.onEvent?.('run:started', { run: data.run });
    ctx.onRunStarted?.(data.run.id, data.run);
  } catch (error) {
    notify(errorText(error), 'error');
  } finally {
    state.rerunning = false;
    renderFooter();
  }
}

async function refreshTrialResult(ctx, run) {
  const { state, request, dom } = ctx;
  if (!state.current?.id || run?.kind !== 'trial') return;
  try {
    const data = await request(`/api/workflows/${state.current.id}/trial/${run.id}`);
    if (dom.testDialog?.open) renderTrialResult(dom, data);
  } catch (error) {
    ctx.notify(ctx.errorText(error), 'error');
  }
}

function openTestDialog(ctx) {
  const { dom } = ctx;
  if (dom.testDialog?.open) return;
  openSheet(dom.testDialog);
}

function closeTestDialog(ctx) {
  const { dom } = ctx;
  if (!dom.testDialog) return;
  if (typeof dom.testDialog.close === 'function') dom.testDialog.close();
  else dom.testDialog.removeAttribute('open');
}

function parseTestObject(raw, label, t) {
  const text = String(raw || '').trim();
  if (!text) return { ok: true, value: undefined };
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: t('{label} 不是合法 JSON', { label }) };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: t('{label} 必须是 JSON 对象', { label }) };
  }
  return { ok: true, value: parsed };
}

function readTestId(raw, label, t) {
  const value = String(raw || '').trim();
  if (!value) return { ok: true, value: '' };
  if (value.length > 40 || /\s/.test(value)) {
    return { ok: false, error: t('{label} 格式不正确', { label }) };
  }
  return { ok: true, value };
}

/** 读取并校验模拟测试高级选项：空值保持默认全成功；非法 JSON 安全报错不请求。 */
export function readSimulationOptionsFromDom(dom, t) {
  const params = parseTestObject(dom.testParams?.value, t('测试参数'), t);
  if (!params.ok) return params;
  const outcomes = parseTestObject(dom.testOutcomes?.value, t('任务模拟结果'), t);
  if (!outcomes.ok) return outcomes;
  const artifacts = parseTestObject(dom.testArtifacts?.value, t('预期产物'), t);
  if (!artifacts.ok) return artifacts;
  const fields = [
    ['failTaskId', dom.testFailTask?.value, t('指定失败任务 ID')],
    ['timeoutTaskId', dom.testTimeoutTask?.value, t('指定超时任务 ID')],
    ['errorTaskId', dom.testErrorTask?.value, t('指定错误任务 ID')],
  ];
  const body = {};
  if (params.value) body.params = params.value;
  if (outcomes.value) body.outcomes = outcomes.value;
  if (artifacts.value) body.artifacts = artifacts.value;
  for (const [key, raw, label] of fields) {
    const checked = readTestId(raw, label, t);
    if (!checked.ok) return checked;
    if (checked.value) body[key] = checked.value;
  }
  return { ok: true, body };
}

function setTestOptionError(dom, message) {
  if (!dom.testAdvError) return;
  dom.testAdvError.textContent = message || '';
  dom.testAdvError.hidden = !message;
}

function showTestError(ctx, error) {
  const { dom, errorText, t } = ctx;
  dom.testSub.textContent = t('测试失败');
  dom.testNote.textContent = '';
  dom.testBody.replaceChildren(
    h('p', 'wf-test-error', errorText ? errorText(error) : t(error?.message || error || '')),
  );
}

async function testTemplate(ctx) {
  const { state, request, notify, errorText, t, dom } = ctx;
  const options = readSimulationOptionsFromDom(dom, t);
  if (!options.ok) {
    setTestOptionError(dom, options.error);
    openTestDialog(ctx);
    showTestError(ctx, { message: options.error });
    return;
  }
  setTestOptionError(dom, '');
  if (state.testPending) return;
  state.testPending = true;
  syncBusy(ctx);
  try {
    if (state.dirty || !state.current?.id) {
      const ok = await ctx.run.save({ silent: true });
      if (!ok) return;
    }
    if (!state.current?.id) {
      notify(t('模板需要一个名字'), 'error');
      return;
    }
    renderTestProgress(ctx.dom, t('正在运行模拟测试…'));
    openTestDialog(ctx);
    try {
      const result = await request(`/api/workflows/${state.current.id}/test`, {
        method: 'POST',
        body: options.body,
        timeout: 120_000,
      });
      renderSimulationResult(ctx.dom, result);
    } catch (error) {
      notify(errorText(error), 'error');
      showTestError(ctx, error);
    }
  } finally {
    state.testPending = false;
    syncBusy(ctx);
  }
}

async function trialTemplate(ctx) {
  const { state, request, notify, errorText, t, renderCanvas } = ctx;
  const { save: saveNow, renderFooter, startPolling } = ctx.run;
  if (state.trialPending) return;
  state.trialPending = true;
  syncBusy(ctx);
  try {
    if (state.dirty || !state.current?.id) {
      const wasDirty = state.dirty;
      const ok = await saveNow({ silent: true });
      if (!ok) return;
      if (wasDirty) notify(t('已保存当前修改，正在启动'));
    }
    if (!state.current?.id) return;
    const params = state.current.params || [];
    let values = {};
    if (params.length) {
      const asked = await askParams(ctx, params);
      if (asked === null) return;
      values = asked;
    }
    renderTestProgress(ctx.dom, t('试运行已启动，等待结果…'));
    openTestDialog(ctx);
    try {
      const data = await request(`/api/workflows/${state.current.id}/trial`, {
        method: 'POST',
        // Phase 1 确认门：用户点击显式试运行按钮视为确认；后端仍走同一确认校验与草稿记录。
        body: { params: values, confirm: true },
        timeout: 120_000,
      });
      state.run = data.run;
      state.runId = data.run.id;
      state.status = computeStatus(state.nodes, data.run);
      state.selectedEdge = null;
      renderCanvas();
      renderFooter();
      renderTrialResult(ctx.dom, { run: data.run, deliverables: data.deliverables });
      startPolling(data.run.id);
    } catch (error) {
      notify(errorText(error), 'error');
      showTestError(ctx, error);
    }
  } finally {
    state.trialPending = false;
    syncBusy(ctx);
  }
}

function closePreview(ctx) {
  const { dom } = ctx;
  if (typeof dom.previewDialog?.close === 'function') dom.previewDialog.close();
  else dom.previewDialog?.removeAttribute('open');
}

function previewProblems(ctx, data) {
  const { t } = ctx;
  const list = document.createElement('ul');
  list.className = 'wf-preview-list';
  const problems = Array.isArray(data?.problems) && data.problems.length ? data.problems : [t('原因未知')];
  for (const problem of problems) {
    const li = document.createElement('li');
    li.textContent = problem;
    list.append(li);
  }
  return list;
}

/** 预演的事实区：模式、执行者、目录、预算、实际隔离。 */
function previewFacts(summary) {
  const facts = document.createElement('ul');
  facts.className = 'wf-preview-facts';
  const fact = (label, value) => {
    const li = document.createElement('li');
    const strong = document.createElement('span');
    strong.textContent = `${label}：`;
    li.append(strong, document.createTextNode(value));
    facts.append(li);
  };
  // 有任务图时启动固定按图执行（lead）；这一条由服务端计划给出，不是猜的。
  fact(t('模式'), summary.mode === 'lead' ? t('按任务图执行（lead 模式）') : summary.mode || t('未指定'));
  if (Array.isArray(summary.harnessIds) && summary.harnessIds.length)
    fact(t('候选执行者'), summary.harnessIds.join('、'));
  if (summary.autoAssigned) {
    fact(t('自动分配'), t('{n} 个任务没有指定执行者，由编排层在候选里分配', { n: summary.autoAssigned }));
  }
  if (summary.cwd) fact(t('工作目录'), summary.cwd);
  if (summary.projectId) fact(t('项目'), summary.projectId);
  fact(t('预算'), summary.budget ? t('已设置') : t('不限'));
  const sandbox = summary.sandbox;
  if (sandbox) {
    // 「用户选了什么」与「本机实际能做到什么」分开说：required 也只是要求，
    // 界面不能因为用户选了 required 就显示成「已隔离」。
    fact(
      t('实际隔离'),
      sandbox.ok === false
        ? t('要求隔离但本机做不到：{reason}', { reason: sandbox.reason || t('未知原因') })
        : sandbox.mode === 'enforced'
          ? t('已隔离（{mechanism}）', { mechanism: sandbox.mechanism || 'sandbox' })
          : t('未隔离'),
    );
    if (sandbox.mode === 'enforced') {
      fact(t('读取范围'), sandbox.readScope === 'unrestricted' ? t('读取不受限') : t('读取受限'));
    }
  }
  return facts;
}

/** 预演的任务区：每行一个任务，带依赖、汇合与条件。 */
function previewTasks(tasks) {
  const list = document.createElement('ul');
  list.className = 'wf-preview-list';
  for (const task of tasks) {
    const li = document.createElement('li');
    const badge = document.createElement('span');
    badge.className = 'wf-preview-kind';
    badge.textContent = task.autoAssign ? t('自动分配') : task.harness;
    const title = document.createElement('strong');
    title.textContent = task.title || task.id;
    const meta = document.createElement('span');
    meta.className = 'wf-preview-meta';
    const bits = [];
    if (task.dependencies.length) bits.push(t('依赖 {list}', { list: task.dependencies.join('、') }));
    if (task.join) {
      const join = joinView(task.join);
      bits.push(t('汇合：{label}', { label: t(join.label) + (join.count ? ` ${join.count}` : '') }));
    }
    if (task.when) {
      bits.push(
        t('条件：{ref} {op} {value}', {
          ref: task.when.ref,
          op: task.when.op,
          value: task.when.value,
        }),
      );
    }
    if (task.autoAssign) {
      const assignment = task.assignment;
      if (assignment?.status === 'suggested' && assignment.suggestedHarness) {
        bits.push(t('建议 {name}', { name: assignment.suggestedHarness }));
        if (assignment.reasons?.[0]) bits.push(assignment.reasons[0]);
      } else if (assignment?.warning === 'no_profile') {
        bits.push(t('没有能力画像，无法自动分配；请指定执行者'));
      } else if (assignment?.warning === 'no_candidate') {
        bits.push(t('没有符合条件的候选执行者；请指定执行者'));
      } else if (assignment?.suggestedHarness) {
        bits.push(t('建议 {name}', { name: assignment.suggestedHarness }));
      }
    }
    meta.textContent = bits.join(' · ');
    li.append(badge, title, meta);
    if (task.autoAssign && Array.isArray(task.assignment?.reasons) && task.assignment.reasons.length) {
      const details = document.createElement('details');
      details.className = 'wf-preview-reasons';
      const summary = document.createElement('summary');
      summary.textContent = t('查看分配依据');
      details.append(summary);
      const reasons = document.createElement('ul');
      for (const reason of task.assignment.reasons.slice(0, 4)) {
        const item = document.createElement('li');
        item.textContent = reason;
        reasons.append(item);
      }
      details.append(reasons);
      li.append(details);
    }
    list.append(li);
  }
  return list;
}

function renderPreview(ctx, data) {
  const { dom, t } = ctx;
  // 预演失败时「去运行」置灰：那份计划启动必然失败，别让人再点一次。
  if (dom.previewRun) dom.previewRun.disabled = !data?.ok;
  if (!data?.ok) {
    dom.previewSub.textContent = t('预演失败：这份流程现在不能启动');
    dom.previewBody.replaceChildren(previewProblems(ctx, data));
    dom.previewNote.textContent = data?.code ? String(data.code) : '';
    return;
  }

  const view = planView(data.plan);
  const { summary } = view;
  dom.previewSub.textContent = t('{n} 个任务 · {c} 个条件 · {j} 个汇合', {
    n: summary.total,
    c: summary.conditional,
    j: summary.joins,
  });
  const frag = document.createDocumentFragment();
  frag.append(previewFacts(summary));
  frag.append(previewTasks(view.tasks));
  dom.previewBody.replaceChildren(frag);
  const notes = [t('条件分支的真实走向要等上游输出后才能确定；这里只标出可能路径。')];
  if (summary.subflows) notes.push(t('子工作流已展开为普通任务。'));
  dom.previewNote.textContent = notes.join(' ');
}

/** 预演与保存共用同一份设计载荷：元数据字段不能在这里丢掉（C-01）。 */
function previewDesignOf(state, templateParams) {
  const current = state.current || {};
  return {
    name: current.name || '',
    description: current.description || '',
    domain: current.domain || '',
    requiredCapabilities: current.requiredCapabilities || [],
    expectedDeliverables: current.expectedDeliverables || [],
    acceptanceCriteria: current.acceptanceCriteria || [],
    riskLevel: current.riskLevel || 'medium',
    recommendedHarnesses: current.recommendedHarnesses || [],
    reviewPolicy: current.reviewPolicy || undefined,
    defaults: current.defaults || {},
    params: templateParams,
    promptTemplate: current.promptTemplate || '',
    graph: { tasks: nodesToTasks(state.nodes) },
  };
}

async function openPreview(ctx) {
  const { dom, state, request, notify, errorText, t, renderProblems } = ctx;
  if (state.previewPending) return;
  const problems = validateDraft(state.nodes);
  if (problems.length) {
    state.problems = problems;
    renderProblems();
    ctx.onEvent?.('validation:failed', { message: problems[0].message, count: problems.length });
    notify(t(problems[0].message), 'error');
    return;
  }
  // 已经开着的预演框不能再 showModal 一次（会抛 InvalidStateError 被当成报错）。
  if (dom.previewDialog?.open) return;
  state.previewPending = true;
  syncBusy(ctx);
  try {
    // 预览与运行一样要参数：子工作流的必填参数、参数联动都在同一处校验。
    const templateParams = state.current?.params || [];
    let values = {};
    if (templateParams.length) {
      const asked = await askParams(ctx, templateParams);
      if (asked === null) return;
      values = asked;
    }
    let data = null;
    try {
      data = await request('/api/workflows/preview', {
        method: 'POST',
        body: {
          // 已保存过的模板带上 id：子工作流自引用与模板名才说得准。
          templateId: state.current?.id || '',
          design: previewDesignOf(state, templateParams),
          params: values,
        },
      });
    } catch (error) {
      notify(errorText(error), 'error');
      return;
    }
    renderPreview(ctx, data);
    if (dom.previewDialog?.open) return;
    openSheet(dom.previewDialog);
  } finally {
    state.previewPending = false;
    syncBusy(ctx);
  }
}

async function runTemplate(ctx) {
  const { state, request, notify, errorText, t, renderCanvas } = ctx;
  const { save: saveNow, renderFooter, startPolling } = ctx.run;
  // 保存、参数对话框、POST 全程持锁：连点两次「运行」不能启动两次（R2-04）。
  if (state.runPending) return;
  const problems = validateDraft(state.nodes);
  if (problems.length) {
    state.problems = problems;
    ctx.renderProblems?.();
    ctx.onEvent?.('validation:failed', { message: problems[0].message, count: problems.length });
    notify(t(problems[0].message), 'error');
    return;
  }
  state.runPending = true;
  syncBusy(ctx);
  try {
    if (state.dirty || !state.current?.id) {
      const wasDirty = state.dirty;
      const ok = await saveNow({ silent: true });
      if (!ok) return;
      // 运行前会先保存：必须说出来，否则用户不知道实际跑的是刚保存的版本。
      if (wasDirty) notify(t('已保存当前修改，正在启动'));
    }
    if (!state.current?.id) return;
    const params = state.current.params || [];
    let values = {};
    if (params.length) {
      const asked = await askParams(ctx, params);
      if (asked === null) return;
      values = asked;
    }
    try {
      // P1-01：工作流运行也带项目归属；未匹配时留空由后端按 cwd 推断。
      const projectId = projectIdForCwd(state.projects, state.cwd);
      const data = await request(`/api/workflows/${state.current.id}/run`, {
        method: 'POST',
        // Phase 1 确认门：模板编辑器的显式「运行」按钮视为确认；服务端仍创建草稿并强校验。
        body: { params: values, confirm: true, ...(projectId ? { projectId } : {}) },
        timeout: 120_000,
      });
      state.run = data.run;
      state.runId = data.run.id;
      state.status = computeStatus(state.nodes, data.run);
      state.selectedEdge = null;
      renderCanvas();
      renderFooter();
      startPolling(data.run.id);
      // 工作流视图发出的运行也是「正在跑的那一条」：会话侧的停止按钮、发送锁、
      // 历史列表都要跟着它走（R2-01 / R2-12）。
      ctx.onEvent?.('run:started', { run: data.run });
      ctx.onRunStarted?.(data.run.id, data.run);
    } catch (error) {
      notify(errorText(error), 'error');
    }
  } finally {
    state.runPending = false;
    syncBusy(ctx);
  }
}

async function removeTemplate(ctx) {
  const { state, request, notify, errorText, t, loadTemplates, dom } = ctx;
  const { confirmDiscard, newDraft, selectTemplate } = ctx.templates;
  if (!state.current?.id) {
    if (!(await confirmDiscard(t('当前修改还没保存，清空会丢失。')))) return;
    newDraft();
    return;
  }
  if (state.deletingTemplate) return;
  const okDelete = await askConfirm({
    title: t('删除模板'),
    message: t('删除模板「{name}」？', { name: state.current.name }),
    detail: t('模板删除后不可恢复；已有的运行记录与产物会保留。'),
    confirmLabel: t('删除模板'),
    danger: true,
  });
  if (!okDelete || state.deletingTemplate) return;
  // DELETE 在途期间锁住删除按钮（A-09）：再点一次不能叠出第二轮确认与删除。
  state.deletingTemplate = true;
  if (dom?.del) {
    dom.del.disabled = true;
    dom.del.setAttribute('aria-busy', 'true');
  }
  try {
    await request(`/api/workflows/${state.current.id}`, { method: 'DELETE' });
    state.current = null;
    state.dirty = false;
    await loadTemplates();
    if (state.templates.length) await selectTemplate(state.templates[0].id);
    else newDraft();
    notify(t('已删除'));
  } catch (error) {
    notify(errorText(error), 'error');
  } finally {
    state.deletingTemplate = false;
    if (dom?.del) {
      dom.del.disabled = false;
      dom.del.removeAttribute('aria-busy');
    }
  }
}

/**
 * @param {object} ctx
 * @param {object} ctx.dom
 * @param {object} ctx.state
 * @param {Function} ctx.request
 * @param {Function} ctx.notify
 * @param {Function} ctx.nodeById
 * @param {(node:object)=>{state:string}} ctx.nodeStatus
 * @param {()=>Promise<void>} ctx.loadTemplates
 * @param {()=>void} ctx.render
 * @param {()=>void} ctx.renderCanvas
 * @param {()=>void} ctx.renderProblems
 * @param {{centerNode:Function}} ctx.view
 * @param {{confirmDiscard:Function,newDraft:Function,selectTemplate:Function}} ctx.templates
 */
export function createWorkflowRuntime(ctx) {
  // 运行侧内部互调（保存 → 运行时启动、重跑 → 轮询）走同一份引用，
  // 不再各建一套。
  const run = {
    save: (opts) => save(ctx, opts),
    renderFooter: () => renderFooter(ctx),
    startPolling: (runId) => startPolling(ctx, runId),
  };
  ctx.run = run;
  return {
    save: run.save,
    stopPolling: () => stopPolling(ctx),
    resumePolling: () => resumePolling(ctx),
    renderFooter: run.renderFooter,
    locateFailed: () => locateFailed(ctx),
    rerunSelected: () => rerunSelected(ctx),
    openPreview: () => openPreview(ctx),
    closePreview: () => closePreview(ctx),
    runTemplate: () => runTemplate(ctx),
    testTemplate: () => testTemplate(ctx),
    trialTemplate: () => trialTemplate(ctx),
    closeTest: () => closeTestDialog(ctx),
    removeTemplate: () => removeTemplate(ctx),
  };
}
