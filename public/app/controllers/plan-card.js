/* eslint-disable complexity, max-lines-per-function -- 计划卡渲染按草稿字段逐块生成 DOM，单入口便于核对不自动运行。 */
/* iColink · 极简计划卡（Phase 1 纵向切片）
   发送需求 → POST /api/threads（或 threads/:id/turns）→ 展示草稿计划卡；
   唯一主按钮「确认并运行」调用 POST /api/drafts/:id/run {confirmedRevision, confirm:true}。
   本模块绝不自动调用 /run。 */

const MODULE_LABEL = {
  mod_single_task: '单任务',
  mod_parallel_compare: '并行对比+汇总',
  mod_review_revise: '独立复核',
  mod_panel_discuss: '讨论/圆桌',
  mod_plan_execute_summary: '计划→执行→总结',
  mod_broadcast: '独立作答+汇总',
  mod_relay: '链式接力',
  mod_discussion_until: '讨论直到条件达成',
  mod_test_fix_loop: '测试-修复循环',
  mod_research_cite: '多来源调研+引用合成',
  mod_research_synth: '调研合成',
  mod_approval_gate: '人工确认闸门',
  mod_approval_flow: '带审批流程',
  mod_trigger_flow: '带触发器流程',
  mod_fallback_chain: '失败 fallback 链',
  mod_fanout_map: '并行展开/映射',
  mod_transform_pipeline: '模板/字段变换',
};

const KIND_LABEL = {
  agent: '任务',
  verify: '验证',
  condition: '条件',
  input: '文件输入',
  output: '文件产出',
  join: '汇合',
  subflow: '子工作流',
  panel: '讨论/圆桌',
  parallel: '并行组',
  review: '独立复核',
  loop: '循环',
  aggregate: '汇总主持',
  trigger: '触发器',
  switch: '多分支条件',
  'fan-out': '并行映射',
  approval: '人工确认',
  transform: '字段变换',
};

export function createPlanCardController(ctx) {
  const { state, ui, request, notify, errorText } = ctx;
  let busy = false;
  let abandonArmed = false;

  function plan() {
    return state.draftPlan && typeof state.draftPlan === 'object' ? state.draftPlan : null;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function moduleText(draft) {
    const rationale = draft.rationale || {};
    const ids =
      Array.isArray(rationale.modules) && rationale.modules.length
        ? rationale.modules
        : rationale.moduleId
          ? [rationale.moduleId]
          : [];
    const names = ids.map((id) => MODULE_LABEL[id] || '').filter(Boolean);
    if (names.length) return names.join(' + ');
    const planner = draft.planner?.mode;
    if (planner === 'template') return '模板';
    if (planner === 'blank') return '空白草稿';
    return '自定义计划';
  }

  function statusLabel(p) {
    if (p.phase === 'submitting') return '正在生成计划…';
    if (p.phase === 'confirming') return '正在启动…';
    if (p.phase === 'abandoned') return '已放弃';
    if (p.phase === 'running') return '运行中';
    const status = p.draft?.status || 'draft';
    if (status === 'consumed' && p.run) {
      const s = String(p.run.state || '');
      if (s === 'COMPLETED') return '已完成';
      if (s === 'FAILED' || s === 'TIMED_OUT') return '失败';
      if (s === 'CANCELLED') return '已取消';
      return '运行中';
    }
    return `草稿 · 待确认 v${p.draft?.revision || 1}`;
  }

  function harnessText(node, draft) {
    const assignment = Array.isArray(draft.rationale?.assignment) ? draft.rationale.assignment : [];
    if (node.assignedHarness) {
      const hit = assignment.find((a) => a.harnessId === node.assignedHarness && a.nodeId === node.id);
      return node.assignedHarness + (hit?.why?.includes('用户') ? '（你指定）' : '');
    }
    if (node.kind === 'panel' || node.kind === 'parallel' || node.kind === 'fan-out') {
      const count = Array.isArray(node.params?.participants)
        ? node.params.participants.length
        : Array.isArray(node.fanOut?.participants)
          ? node.fanOut.participants.length
          : Array.isArray(node.fanOut?.items)
            ? node.fanOut.items.length
            : 0;
      return count ? `${count} 位参与者` : '自动选择';
    }
    if (node.kind === 'approval') return '人工确认（你）';
    if (node.kind === 'transform') return '服务端确定性';
    return '自动选择';
  }

  function render() {
    const box = ui.planCard;
    if (!box) return;
    const p = plan();
    if (!p) {
      box.hidden = true;
      box.replaceChildren();
      box.removeAttribute('aria-busy');
      delete box.dataset.draftId;
      delete box.dataset.revision;
      return;
    }
    box.hidden = false;
    if (p.draft?.id) box.dataset.draftId = p.draft.id;
    else delete box.dataset.draftId;
    if (p.draft?.revision) box.dataset.revision = String(p.draft.revision);
    else delete box.dataset.revision;
    box.setAttribute('aria-busy', p.phase === 'submitting' || p.phase === 'confirming' ? 'true' : 'false');
    const frag = document.createDocumentFragment();
    const head = el('div', 'plan-card-head');
    const badge = el('span', 'plan-badge', statusLabel(p));
    badge.dataset.status = p.phase === 'running' ? 'running' : p.draft?.status || p.phase || 'draft';
    head.append(badge);
    const draft = p.draft || null;
    if (draft) {
      const title = el('strong', 'plan-title', draft.title || (p.prompt || '').slice(0, 60) || '计划');
      head.append(title);
      head.append(el('span', 'plan-module', moduleText(draft)));
    }
    frag.append(head);

    if (p.phase === 'submitting') {
      frag.append(el('p', 'plan-note', '正在生成计划…'));
      box.replaceChildren(frag);
      return;
    }
    if (p.error) {
      const err = el('p', 'plan-error', p.error);
      err.setAttribute('role', 'alert');
      frag.append(err);
    }

    if (draft) {
      const tasks = Array.isArray(draft.graph?.tasks) ? draft.graph.tasks : [];
      const list = el('ol', 'plan-nodes');
      const shown = tasks.slice(0, 8);
      shown.forEach((node) => {
        const row = el('li', 'plan-node');
        row.dataset.nodeId = node.id || '';
        row.dataset.kind = node.kind || 'agent';
        row.append(el('span', 'plan-node-kind', KIND_LABEL[node.kind] || node.kind || '任务'));
        row.append(el('span', 'plan-node-title', node.title || node.id || ''));
        row.append(el('span', 'plan-node-harness', harnessText(node, draft)));
        if (node.reviewer) row.append(el('span', 'plan-node-review', `复核 ${node.reviewer}`));
        if (node.kind === 'panel') {
          const rounds = node.params?.maxRounds || 2;
          row.append(el('span', 'plan-node-meta', `${rounds} 轮`));
        }
        list.append(row);
      });
      frag.append(list);
      if (tasks.length > 8) frag.append(el('p', 'plan-note', `还有 ${tasks.length - 8} 步`));

      const est = draft.rationale?.estimates || p.plan?.estimates || {};
      const meta = el('div', 'plan-meta');
      if (est.minAgentCalls !== undefined || est.maxAgentCalls !== undefined) {
        meta.append(
          el(
            'span',
            'plan-meta-item',
            `预计调用 ${est.minAgentCalls ?? est.agentCalls ?? 0}–${est.maxAgentCalls ?? est.agentCalls ?? 0} 次`,
          ),
        );
      }
      const budget = draft.defaults?.budget?.limits;
      if (budget && Object.values(budget).some((v) => v !== null && v !== undefined)) {
        const summary = Object.entries(budget)
          .filter(([, v]) => v !== null && v !== undefined)
          .map(([k, v]) => `${k}=${v}`)
          .join(', ');
        meta.append(el('span', 'plan-meta-item', `预算 ${summary}`));
      }
      if (draft.planner?.usage) {
        const u = draft.planner.usage;
        meta.append(el('span', 'plan-meta-item', `规划 1 次 · ${u.tokens ?? '未知'} tokens`));
      }
      if (draft.planner?.fallback) {
        meta.append(el('span', 'plan-meta-item plan-warn', `规划回退：${draft.planner.fallback.reason}`));
      }
      frag.append(meta);

      const rationale = draft.rationale;
      if (rationale?.summary || (rationale?.reasons || []).length || (rationale?.warnings || []).length) {
        const details = el('details', 'plan-rationale');
        details.append(el('summary', '', '理由与说明'));
        if (rationale.summary) details.append(el('p', 'plan-reason', rationale.summary));
        for (const reason of (rationale.reasons || []).slice(0, 8)) {
          details.append(el('p', 'plan-reason', `· ${reason.text || reason.code}`));
        }
        for (const warn of (rationale.warnings || []).slice(0, 8)) {
          details.append(el('p', 'plan-warning', `⚠ ${warn.text || warn.code}`));
        }
        frag.append(details);
      }
    }

    const actions = el('div', 'plan-actions');
    const isDraftReady =
      (p.phase === 'draft_ready' || !p.phase) &&
      draft &&
      ['draft', 'confirmed', 'modified'].includes(draft.status || 'draft');
    if (isDraftReady) {
      const primary = el(
        'button',
        'btn btn-primary plan-confirm',
        p.phase === 'confirming' ? '正在启动…' : '确认并运行',
      );
      primary.type = 'button';
      primary.dataset.action = 'confirm-run';
      primary.setAttribute('aria-label', '确认并运行');
      primary.disabled = busy || p.phase === 'confirming';
      primary.addEventListener('click', () => {
        confirmAndRun();
      });
      actions.append(primary);
      if (!abandonArmed) {
        const abandon = el('button', 'btn btn-quiet plan-abandon', '放弃');
        abandon.type = 'button';
        abandon.dataset.action = 'abandon';
        abandon.disabled = busy || p.phase === 'confirming';
        abandon.addEventListener('click', () => {
          abandonArmed = true;
          render();
        });
        actions.append(abandon);
      } else {
        actions.append(el('span', 'plan-confirm-inline', '放弃这份计划？'));
        const yes = el('button', 'btn btn-quiet plan-abandon-yes', '放弃计划');
        yes.type = 'button';
        yes.dataset.action = 'abandon-confirm';
        yes.disabled = busy;
        yes.addEventListener('click', () => {
          abandonPlan();
        });
        const cancel = el('button', 'btn btn-quiet plan-abandon-cancel', '继续编辑');
        cancel.type = 'button';
        cancel.disabled = busy;
        cancel.addEventListener('click', () => {
          abandonArmed = false;
          render();
        });
        actions.append(yes, cancel);
      }
    }
    if (p.phase === 'abandoned') {
      actions.append(el('span', 'plan-note', '已放弃，这份计划不会运行。'));
    }
    if (actions.childNodes.length) frag.append(actions);
    if (isDraftReady) frag.append(el('p', 'plan-hint', '确认之前不会运行'));
    box.replaceChildren(frag);
  }

  async function sendDraftPrompt(input) {
    if (busy) return false;
    const p = {
      phase: 'submitting',
      prompt: input.prompt,
      draft: null,
      graphView: null,
      plan: null,
      error: '',
    };
    state.draftPlan = p;
    abandonArmed = false;
    render();
    const materialPayload = Array.isArray(input.materials) ? input.materials : [];
    const body = {
      prompt: input.prompt,
      harnessIds: Array.isArray(input.harnessIds) ? input.harnessIds : [],
      ...(materialPayload.length ? { materials: materialPayload } : {}),
      cwd: input.cwd || '',
      workspace: input.workspace || '',
      projectId: input.projectId || '',
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.rounds !== undefined ? { rounds: input.rounds } : {}),
    };
    const previous = input.previous || null;
    const endpoint = previous
      ? `/api/threads/${encodeURIComponent(previous.threadId || previous.id)}/turns`
      : '/api/threads';
    try {
      const data = await request(endpoint, { method: 'POST', body, timeout: 120_000 });
      const current = state.draftPlan === p ? p : null;
      if (!current) return false;
      current.phase = 'draft_ready';
      current.threadId = data.thread?.id || data.threadId || '';
      current.turnId = data.turn?.id || '';
      current.draft = data.draft;
      current.graphView = data.graphView;
      current.plan = data.plan;
      current.error = '';
      render();
      ctx.onDraftReady?.(current);
      return true;
    } catch (error) {
      if (state.draftPlan === p) {
        p.phase = 'error';
        p.error = errorText(error);
        render();
        notify(errorText(error), 'error');
      }
      return false;
    }
  }

  async function confirmAndRun() {
    const p = plan();
    if (!p?.draft || busy) return;
    busy = true;
    p.phase = 'confirming';
    p.error = '';
    render();
    try {
      const body = {
        confirmedRevision: p.draft.revision,
        confirm: true,
      };
      const data = await request(`/api/drafts/${encodeURIComponent(p.draft.id)}/run`, {
        method: 'POST',
        body,
        timeout: 120_000,
      });
      p.phase = 'running';
      p.run = data.run;
      p.draft = data.draft || p.draft;
      p.threadId = data.thread?.id || p.threadId;
      p.lastConfirmation = data.confirmation || null;
      render();
      ctx.onRunStarted?.(data, p);
      return data;
    } catch (error) {
      // 失败内联显示，不切 Run，不自动重试。
      const status = error?.status;
      if (error?.code === 'draft_stale') {
        p.error = '计划已更新，请刷新后重新确认。';
      } else {
        p.error = errorText(error);
      }
      p.phase = 'draft_ready';
      if (status === 409 && error?.code === 'draft_stale' && p.draft?.id) {
        try {
          const fresh = await request(`/api/drafts/${encodeURIComponent(p.draft.id)}`, { method: 'GET' });
          if (fresh?.draft) {
            p.draft = fresh.draft;
            p.graphView = fresh.graphView;
            p.error = `计划已更新到 v${fresh.draft.revision}，请重新确认。`;
          }
        } catch {
          /* 保留原错误提示 */
        }
      }
      render();
      return null;
    } finally {
      busy = false;
      render();
    }
  }

  async function abandonPlan() {
    const p = plan();
    if (!p?.draft || busy) return;
    busy = true;
    render();
    try {
      await request(`/api/drafts/${encodeURIComponent(p.draft.id)}/abandon`, {
        method: 'POST',
        body: { baseRevision: p.draft.revision },
      });
      p.phase = 'abandoned';
      p.error = '';
    } catch (error) {
      p.error = errorText(error);
      notify(errorText(error), 'error');
    } finally {
      busy = false;
      abandonArmed = false;
      render();
    }
  }

  function markRunEnded(run) {
    const p = plan();
    if (!p || !p.run || !run) return;
    if (String(run.id) !== String(p.run.id)) return;
    p.run = run;
    if (['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(String(run.state || ''))) {
      p.phase = 'ended';
      render();
    }
  }

  function clear() {
    state.draftPlan = null;
    abandonArmed = false;
    render();
  }

  function bind() {
    render();
  }

  return {
    sendDraftPrompt,
    confirmAndRun,
    abandonPlan,
    markRunEnded,
    clear,
    render,
    bind,
    getPlan: plan,
  };
}
