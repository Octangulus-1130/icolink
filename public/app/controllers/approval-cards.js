/* eslint-disable max-lines-per-function -- 审批卡渲染/内联拒绝确认/倒计时集中在一处便于核对状态一致。 */
/**
 * Phase F3 线程内联审批卡（非模态）：
 * - 展示等待什么、风险/范围、剩余时间或过期时间、超时策略；
 * - 主按钮「批准」、次按钮「拒绝」（内联二次确认）；
 * - 批准/拒绝委托共享 approvalService，与收件箱同一处置逻辑和状态；
 * - 409/已处理/过期/网络错误内联显示；结果保留为卡片结果，不伪造批准。
 */
import { t } from '../../i18n.js';
import { elem } from '../dom.js';
import { approvalButtonState, approvalErrorInfo, approvalListModels } from '../approval-model.js';

export function createApprovalCards({
  host,
  approvalService,
  onRefreshRun = () => {},
  onLocate = () => {},
  onPendingChange = () => {},
} = {}) {
  const box = host || document.getElementById('approval-cards');
  let runRef = null;
  let graphViewRef = null;
  let lastSig = '';
  let lastPendingSig = '';
  let busyKey = '';
  let rejectArmed = '';
  let errors = new Map();
  let noticed = new Map();
  let currentRunIdBound = '';
  let timer = null;
  let bound = false;

  function keyOf(runId, nodeId) {
    return `${runId}:${nodeId}`;
  }

  function stopTimer() {
    if (timer) window.clearInterval(timer);
    timer = null;
  }

  function ensureTimer(hasPending) {
    if (!hasPending) {
      stopTimer();
      return;
    }
    if (timer) return;
    timer = window.setInterval(() => {
      if (document.visibilityState && document.visibilityState !== 'visible') return;
      render(true);
    }, 1000);
  }

  function button(label, className, action, dataset = {}) {
    const btn = elem('button', className, label);
    btn.type = 'button';
    btn.dataset.action = action;
    for (const [key, value] of Object.entries(dataset)) btn.dataset[key] = String(value);
    return btn;
  }

  function renderCard(runId, model, { busy, armed, error, notice }) {
    const card = elem('article', 'approval-card');
    card.dataset.approvalKey = keyOf(runId, model.nodeId);
    card.dataset.nodeId = model.nodeId;
    card.dataset.phase = model.phase;
    card.setAttribute('role', 'group');
    card.setAttribute('aria-label', t('人工确认：{title}', { title: model.title }));

    const head = elem('header', 'approval-head');
    const titleWrap = elem('div', 'approval-title-wrap');
    titleWrap.append(elem('strong', 'approval-title', model.title));
    const badge = elem(
      'span',
      'approval-badge',
      model.pending ? t('等待批准') : model.resultLabel || model.phase,
    );
    badge.dataset.phase = model.phase;
    head.append(titleWrap, badge);
    card.append(head);

    card.append(elem('p', 'approval-prompt', model.prompt));
    const meta = [model.scopeText, model.timeoutLabel].filter(Boolean).join(' · ');
    if (meta) card.append(elem('p', 'approval-meta', meta));
    if (model.pending) {
      if (model.remainingText) {
        const remaining = elem('p', 'approval-remaining', model.remainingText);
        remaining.dataset.remaining = 'true';
        card.append(remaining);
      }
      card.append(elem('p', 'approval-risk', model.riskText));
    } else if (model.resultLabel || model.note) {
      const bits = [model.resultLabel, model.note ? t('备注：{note}', { note: model.note }) : ''].filter(
        Boolean,
      );
      card.append(elem('p', 'approval-result', bits.join(' · ')));
    }

    const controls = approvalButtonState(model, { busy, rejectArmed: armed });
    if (model.pending) {
      const actions = elem('div', 'approval-actions');
      if (controls.showRejectConfirm) {
        const confirmText = elem('span', 'approval-confirm-text', t('确认拒绝？拒绝后该节点不会继续执行。'));
        actions.append(confirmText);
        const confirm = button(
          t('确认拒绝'),
          'btn btn-quiet btn-sm approval-confirm-reject',
          'approval-reject-confirm',
          {
            nodeId: model.nodeId,
          },
        );
        confirm.disabled = controls.rejectDisabled;
        const cancel = button(t('取消'), 'btn btn-quiet btn-sm', 'approval-reject-cancel', {
          nodeId: model.nodeId,
        });
        cancel.disabled = busy;
        actions.append(confirm, cancel);
      } else {
        const approve = button(
          busy ? t('正在提交…') : t('批准'),
          'btn btn-primary btn-sm approval-approve',
          'approval-approve',
          { nodeId: model.nodeId },
        );
        approve.disabled = controls.approveDisabled;
        approve.setAttribute('aria-busy', busy ? 'true' : 'false');
        const reject = button(
          controls.rejectLabel,
          'btn btn-quiet btn-sm approval-reject',
          'approval-reject',
          {
            nodeId: model.nodeId,
          },
        );
        reject.disabled = controls.rejectDisabled;
        actions.append(approve, reject);
      }
      const locate = button(t('定位节点'), 'btn btn-quiet btn-sm approval-locate', 'approval-locate', {
        nodeId: model.nodeId,
      });
      if (actions.querySelector('.approval-locate') == null) actions.append(locate);
      card.append(actions);
    } else {
      const actions = elem('div', 'approval-actions');
      const locate = button(t('查看节点'), 'btn btn-quiet btn-sm approval-locate', 'approval-locate', {
        nodeId: model.nodeId,
      });
      actions.append(locate);
      card.append(actions);
    }
    if (notice) {
      const ok = elem('p', 'approval-notice', notice);
      ok.setAttribute('role', 'status');
      card.append(ok);
    }
    if (error) {
      const err = elem('p', 'approval-error', error);
      err.setAttribute('role', 'alert');
      card.append(err);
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
      stopTimer();
      return;
    }
    const models = approvalListModels(run, graphViewRef);
    if (!models.length) {
      box.hidden = true;
      box.replaceChildren();
      lastSig = '';
      stopTimer();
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
        model.phase,
        model.status,
        model.title,
        model.prompt,
        model.decidedBy,
        model.remainingText,
        model.resultLabel,
        model.note,
      ]),
      busyKey,
      rejectArmed,
      [...errors.entries()],
      [...noticed.entries()],
    ]);
    if (!force && sig === lastSig) return;
    lastSig = sig;
    box.hidden = false;
    const frag = document.createDocumentFragment();
    for (const model of models) {
      const key = keyOf(run.id, model.nodeId);
      frag.append(
        renderCard(run.id, model, {
          busy: busyKey === key,
          armed: rejectArmed === key,
          error: errors.get(key) || '',
          notice: noticed.get(key) || '',
        }),
      );
    }
    box.replaceChildren(frag);
    ensureTimer(models.some((model) => model.pending));
  }

  function handleClick(event) {
    const btn = event.target instanceof Element ? event.target.closest('[data-action]') : null;
    if (!btn || btn.disabled) return;
    const action = btn.dataset.action;
    const nodeId = btn.dataset.nodeId || '';
    const run = runRef;
    if (!run?.id || !nodeId) return;
    event.stopPropagation();
    const key = keyOf(run.id, nodeId);
    if (action === 'approval-approve') {
      void submit(run.id, nodeId, 'approve');
      return;
    }
    if (action === 'approval-reject') {
      rejectArmed = key;
      render(true);
      box.querySelector('.approval-confirm-reject')?.focus?.();
      return;
    }
    if (action === 'approval-reject-cancel') {
      rejectArmed = '';
      render(true);
      box.querySelector('.approval-reject')?.focus?.();
      return;
    }
    if (action === 'approval-reject-confirm') {
      rejectArmed = '';
      void submit(run.id, nodeId, 'reject');
      return;
    }
    if (action === 'approval-locate') {
      onLocate(nodeId);
    }
  }

  async function submit(runId, nodeId, action) {
    const key = keyOf(runId, nodeId);
    if (busyKey) return;
    busyKey = key;
    errors.delete(key);
    noticed.delete(key);
    render(true);
    try {
      const data = await approvalService.decide({ runId, nodeId, action });
      if (busyKey === key) busyKey = '';
      const actual = data?.approval?.status || data?.approval?.decision || '';
      if (data?.reused) noticed.set(key, t('这项确认已经处理过，结果保持一致。'));
      else if (actual === 'approved') noticed.set(key, t('已批准，继续执行。'));
      else if (actual === 'rejected') noticed.set(key, t('已拒绝。'));
      else noticed.set(key, t('已提交，正在刷新状态。'));
      render(true);
    } catch (error) {
      if (busyKey === key) busyKey = '';
      const info = approvalErrorInfo(error);
      errors.set(key, info.message);
      render(true);
      if (info.kind === 'conflict' || info.kind === 'expired' || info.kind === 'orphaned') {
        onRefreshRun(runId);
      }
    }
  }

  function bind() {
    if (bound || !box) return;
    bound = true;
    box.addEventListener('click', handleClick);
  }

  bind();

  return {
    render,
    setRun(run, graphView = null) {
      const nextRunId = run?.id || '';
      const switched = nextRunId !== currentRunIdBound;
      if (switched) {
        currentRunIdBound = nextRunId;
        errors.clear();
        noticed.clear();
        busyKey = '';
        rejectArmed = '';
        graphViewRef = graphView || null;
      }
      runRef = run || null;
      if (!switched) graphViewRef = graphView || graphViewRef;
      if (!nextRunId) {
        errors.clear();
        noticed.clear();
        busyKey = '';
        rejectArmed = '';
      }
      render();
    },
    setGraphView(graphView) {
      graphViewRef = graphView;
      if (runRef?.id) render();
    },
    clear() {
      runRef = null;
      currentRunIdBound = '';
      graphViewRef = null;
      lastSig = '';
      lastPendingSig = '';
      errors.clear();
      noticed.clear();
      busyKey = '';
      rejectArmed = '';
      render(true);
    },
    errorFor(nodeId) {
      return runRef?.id ? errors.get(keyOf(runRef.id, nodeId)) || '' : '';
    },
    root: box,
  };
}
