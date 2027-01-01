/**
 * Store 事件 → 审计记录（A-410）。
 *
 * 为什么在 Store 外面做映射：`store.js` 是状态机，它只该知道「状态变了」，
 * 不该知道「审计要记哪些字段」。把语义放在这一层，宁可这里写错一条映射，
 * 也不要让状态机里出现一堆 if (audit)。
 *
 * 观察点是三个而不是一个：
 *   - onEvent：状态迁移的天然出口（#pushEvent 是唯一入口）。
 *   - onUpdate：预算与重试不改状态，只改字段，事件里看不到。
 *   - onFinish：收尾时 outcome / endedAt 才被赋值，事件那一刻还是 null。
 *
 * 每种事件一个记录函数（appendRunAudit / appendAgentAudit / appendRecoveryAudit），
 * onEvent 只做分发。记录函数只依赖 `audit` 与入参，不需要 sink 内部的去重表。
 */
import { STATES } from '../status.js';

const FAILED_STATES = new Set([STATES.FAILED, STATES.TIMED_OUT, STATES.CANCELLED]);

const TERMINAL = new Set([STATES.COMPLETED, STATES.FAILED, STATES.TIMED_OUT, STATES.CANCELLED]);

function outcomeOf(state) {
  if (state === STATES.COMPLETED) return 'ok';
  if (state === STATES.CANCELLED) return 'cancelled';
  if (TERMINAL.has(state)) return 'failed';
  return 'unknown';
}

function scopeOf(run, event = {}) {
  const scope = { runId: run.id };
  if (run.projectId) scope.projectId = run.projectId;
  if (run.parentRunId) scope.parentRunId = run.parentRunId;
  if (event.harnessId) scope.harnessId = event.harnessId;
  // recovery 事件的 id 是 runId：写进 stepId 会造出一个不存在的步骤，
  // 按 stepId 过滤时还会把「运行级决定」看成某一步的日志。
  if (event.id && event.kind !== 'run' && event.kind !== 'recovery') scope.stepId = event.id;
  if (event.name) scope.source = event.name;
  return scope;
}

function failureOf(run, event) {
  const entity =
    event.kind === 'synthesis' ? run.synthesis : (run.steps || []).find((step) => step.id === event.id);
  return entity?.failure || null;
}

function entityOf(run, event) {
  if (event.kind === 'synthesis') return run.synthesis;
  return (run.steps || []).find((step) => step.id === event.id) || null;
}

function budgetFingerprint(budget) {
  if (!budget) return '';
  const usage = Array.isArray(budget.usage)
    ? budget.usage.map((row) => `${row.key}=${row.used == null ? '?' : row.used}/${row.status}`)
    : [];
  return [budget.policy, budget.decision?.action || '', ...usage].join('|');
}

/**
 * 预算里最值得单独记一笔的那一刻：某一条从「没超」变成「超了」。
 * 返回超限的条目摘要；没有超限返回 null。
 */
function exceededRow(budget) {
  const rows = Array.isArray(budget?.usage) ? budget.usage : [];
  return rows.find((row) => row.status === 'exceeded') || null;
}

/**
 * 运行级事件：created / orphan / 被拒绝的迁移 / 普通状态变化。
 * 终止事件交给 onFinish——那一刻 outcome 才被赋值，事件里读不到。
 */
function appendRunAudit(audit, at, scope, event, run) {
  if (event.reason === 'created') {
    audit.append({
      type: 'run',
      event: 'run.created',
      at,
      scope,
      detail: {
        mode: run.mode || '',
        harnessCount: Array.isArray(run.harnessIds) ? run.harnessIds.length : 0,
        // 只记长度。正文进审计，保留策略在隐私上就废了。
        promptChars: String(run.prompt || '').length,
        budgetPolicy: run.budget?.policy || '',
        rounds: run.rounds,
        synthesize: run.synthesize === true,
        // 跨项目数据流向（A-409）：记授权数与上游项目，不记路径。
        // 路径属于本机布局，导出时会带出去；审计需要的是「从谁流到谁」。
        // 这里必须是**逗号拼接的字符串**：detail 只收标量，数组会被
        // sanitizeDetail 整条丢掉（写了等于没写）。
        ...(Array.isArray(run.crossProject) && run.crossProject.length
          ? {
              crossProjectShares: run.crossProject.length,
              crossProjectFrom: [...new Set(run.crossProject.map((item) => item.fromProjectId))]
                .filter(Boolean)
                .slice(0, 8)
                .join(','),
            }
          : {}),
        // 依赖关系同样只落计数（id 在 run.dependsOn 里，审计不复制）。
        ...(Array.isArray(run.dependsOn) && run.dependsOn.length
          ? { dependsOnCount: run.dependsOn.length }
          : {}),
      },
    });
    return;
  }

  // 孤儿收尾优先于「终态交给 onFinish」：它表达的是「上次没跑完」，
  // 比一条普通的 run.end 更该单独留下。
  if (event.reason === 'orphan') {
    audit.append({
      type: 'error',
      event: 'error.orphan',
      at,
      scope,
      outcome: 'failed',
      reason: 'orphan',
      detail: {
        ownerPid: Number(run.ownerPid) || 0,
        stepCount: Array.isArray(run.steps) ? run.steps.length : 0,
      },
    });
    return;
  }

  // 其余终止事件交给 onFinish：那一刻 outcome 还没赋值，事件里读不到。
  if (!event.rejected && TERMINAL.has(event.state)) return;

  audit.append({
    type: 'run',
    event: 'run.state',
    at,
    scope,
    outcome: event.rejected ? 'skipped' : 'unknown',
    detail: {
      from: event.from || '',
      state: event.state || '',
      reason: event.reason || '',
      rejected: event.rejected === true,
      attempted: event.attempted || '',
    },
  });
}

/** 步骤与合成：排队、启动、重试、失败、完成都折算成 agent.*。 */
function appendAgentAudit(audit, at, scope, event, run) {
  const entity = entityOf(run, event);
  if (entity?.taskId) scope.taskId = entity.taskId;
  if (entity?.role) scope.role = entity.role;
  if (Number.isFinite(entity?.round)) scope.round = entity.round;

  // PENDING 只是对象创建，还没参与调度；记它会让「排队」出现两次。
  if (!event.rejected && event.state === STATES.PENDING) return;

  if (event.rejected) {
    audit.append({
      type: 'agent',
      event: 'agent.queue',
      at,
      scope,
      outcome: 'skipped',
      detail: { rejected: true, attempted: event.attempted || '', note: event.reason || '' },
    });
    return;
  }

  if (FAILED_STATES.has(event.state)) {
    appendAgentFailure(audit, at, scope, event, run, entity);
    return;
  }

  const map = {
    [STATES.QUEUED]: 'agent.queue',
    [STATES.RUNNING]: 'agent.spawn',
    [STATES.RETRYING]: 'agent.retry',
    [STATES.COMPLETED]: 'agent.stop',
  };
  const name = map[event.state];
  if (!name) return;
  audit.append({
    type: 'agent',
    event: name,
    at,
    scope,
    outcome: outcomeOf(event.state),
    detail: {
      state: event.state,
      waitingOn: entity?.waitingOn || '',
      durationMs: Number(entity?.durationMs) || 0,
      exitCode: Number(entity?.exitCode) || 0,
      outputBytes: String(entity?.output || '').length,
    },
  });
}

/** 失败 / 超时 / 取消：一条 error.raised + 一条 agent.stop，计数才对得上。 */
function appendAgentFailure(audit, at, scope, event, run, entity) {
  // 事件里带的是**这次 patch 真正写进去的值**：durationMs/exitCode/failure
  // 是在 #record 之后才赋给 entity 的，只读 entity 会拿到上一轮的 0。
  const failure = event.failure || failureOf(run, event) || {};
  const exitCode = Number(event.exitCode ?? entity?.exitCode) || 0;
  audit.append({
    type: 'error',
    event: 'error.raised',
    at,
    scope,
    outcome: outcomeOf(event.state),
    reason: failure.kind || event.state.toLowerCase(),
    detail: {
      state: event.state,
      failureKind: failure.kind || '',
      retryable: failure.retryable === true,
      exitCode,
      truncated: event.truncated ?? entity?.truncated === true,
    },
  });
  // 失败同时是一条 Agent 停止：否则「启动了几次、停了几次」对不上。
  audit.append({
    type: 'agent',
    event: 'agent.stop',
    at,
    scope,
    outcome: outcomeOf(event.state),
    detail: {
      state: event.state,
      durationMs: Number(event.durationMs ?? entity?.durationMs) || 0,
      exitCode,
      outputBytes: String(entity?.output || '').length,
    },
  });
}

/** 批次 6A：自动分配决定（只记代码/ID/计数，不记理由句子）。 */
function appendAssignmentAudit(audit, at, scope, event, run) {
  const nextScope = { ...scope };
  if (event.taskId) nextScope.taskId = String(event.taskId).slice(0, 40);
  if (event.harnessId) nextScope.harnessId = String(event.harnessId).slice(0, 40);
  audit.append({
    type: 'run',
    event: 'assignment.decided',
    at,
    scope: nextScope,
    outcome: event.harnessId ? 'ok' : 'failed',
    reason: event.reason || '',
    detail: {
      taskId: String(event.taskId || '').slice(0, 40),
      harnessId: String(event.harnessId || '').slice(0, 40),
      action: String(event.action || '').slice(0, 24),
      reason: String(event.reason || '').slice(0, 24),
      candidates: Number(event.count) || 0,
      exploration: event.exploration === true,
      reasonCode: event.reasonCode === 'exploration_sample' ? 'exploration_sample' : '',
      ...(Number.isFinite(Number(event.revision)) ? { revision: Number(event.revision) || 0 } : {}),
      ...(Number.isFinite(Number(event.attempt)) ? { attempt: Number(event.attempt) || 0 } : {}),
    },
  });
}

/** 批次 6A：复核 finding 状态变化（不含描述/证据/建议正文）。 */
function appendReviewFindingAudit(audit, at, scope, event, run) {
  const nextScope = { ...scope };
  if (event.taskId) nextScope.taskId = String(event.taskId).slice(0, 40);
  audit.append({
    type: 'run',
    event: 'review.finding',
    at,
    scope: nextScope,
    outcome: 'ok',
    detail: {
      taskId: String(event.taskId || '').slice(0, 40),
      findingId: String(event.findingId || '').slice(0, 40),
      fromStatus: String(event.fromStatus || '').slice(0, 24),
      status: String(event.status || '').slice(0, 24),
      severity: String(event.severity || '').slice(0, 12),
      category: String(event.category || '').slice(0, 24),
      revision: Number(event.revision) || 0,
    },
  });
}

/** 恢复：run.recovery 上的 blocked/reuse/forced 只在收尾后才有值。 */
function appendRecoveryAudit(audit, at, event, run) {
  // 事件只带了 state/from/attempt；blocked/rerun/reused/forced 只在
  // run.recovery 上。恢复是「运行级决定」，审计要能回答「跳过了什么、
  // 为什么」——只剩一个 attempt 数字等于没记。
  const recovery = run.recovery || {};
  const counts = recovery.counts && typeof recovery.counts === 'object' ? recovery.counts : {};
  const recoveryParts = recovery.reasonCode
    ? [
        {
          code: 'run_recovered',
          params: {
            reasonCode: recovery.reasonCode,
            reasonParams: recovery.reasonParams || {},
            reason: recovery.reason || '',
          },
        },
      ]
    : recovery.reason
      ? [
          {
            code: 'run_recovered',
            params: {
              reasonCode: 'recovery_custom',
              reasonParams: { text: String(recovery.reason).slice(0, 120) },
              reason: recovery.reason,
            },
          },
        ]
      : [];
  audit.append({
    type: 'recovery',
    event: 'recovery.resume',
    at,
    scope: { runId: run.id, projectId: run.projectId || '' },
    // outcome 表达「这次恢复做了什么」，不跟 run.state：恢复发生时运行
    // 往往还没结束，按 state 记会把一条正常恢复写成 failed。
    outcome: recovery.childRunId
      ? 'ok'
      : recovery.state === 'nothing' || recovery.state === 'dropped'
        ? 'skipped'
        : 'unknown',
    reason: recovery.reason || '',
    // 结构化原因（第三轮 B-07）：英文审计按 code 拼恢复说明，旧客户端仍读 reason。
    // 没有稳定 reasonCode 的自定义恢复原因也按 recovery_custom 留一份，避免英文整行缺失。
    ...(recoveryParts.length ? { reasonParts: recoveryParts } : {}),
    detail: {
      state: recovery.state || '',
      from: recovery.fromRunId || '',
      attempt: Number(recovery.attempt) || 0,
      blocked: Array.isArray(recovery.blocked) ? recovery.blocked.length : 0,
      reuse: Number(counts.reuse) || 0,
      pending: Number(counts.pending) || 0,
      interrupted: Number(counts.interrupted) || 0,
      failed: Number(counts.failed) || 0,
      forced: recovery.forced === true,
    },
  });
}

/** 预算快照：指纹没变就不重复写。 */
function recordBudgetSnapshot({ audit, at, scope, budgetSeen }, run) {
  const budget = run.budget || {};
  const fingerprint = budgetFingerprint(budget);
  if (!fingerprint || fingerprint === budgetSeen.get(run.id)) return;
  budgetSeen.set(run.id, fingerprint);
  const rows = Array.isArray(budget.usage) ? budget.usage : [];
  const primary =
    rows.find((row) => row.status === 'warning') ||
    rows.find((row) => row.status === 'exceeded') ||
    rows[0] ||
    null;
  audit.append({
    type: 'budget',
    event: 'budget.snapshot',
    at,
    scope,
    detail: {
      policy: budget.policy || '',
      used: primary && primary.used != null ? Number(primary.used) : null,
      limit: primary && primary.limit != null ? Number(primary.limit) : null,
      status: primary?.status || 'unknown',
      source: primary?.source || 'unknown',
      key: primary?.key || '',
    },
  });
}

/** 某一条从「没超」变成「超了」时单独记一笔；不再超限就清掉去重标记。 */
function recordBudgetExceeded({ audit, at, scope, exceededSeen }, run) {
  const budget = run.budget || {};
  const hot = exceededRow(budget);
  if (!hot) {
    exceededSeen.delete(run.id);
    return;
  }
  const mark = `${hot.key}:${hot.used}`;
  if (exceededSeen.get(run.id) === mark) return;
  exceededSeen.set(run.id, mark);
  audit.append({
    type: 'budget',
    event: 'budget.exceeded',
    at,
    scope,
    outcome: 'failed',
    reason: 'budget_exceeded',
    detail: {
      key: hot.key || '',
      used: hot.used != null ? Number(hot.used) : null,
      limit: hot.limit != null ? Number(hot.limit) : null,
      policy: budget.policy || '',
      action: budget.decision?.action || '',
    },
  });
}

/** 预算更新：快照与超限点各自去重。 */
function recordBudgetUpdate({ audit, at, scope, budgetSeen, exceededSeen }, run) {
  recordBudgetSnapshot({ audit, at, scope, budgetSeen }, run);
  recordBudgetExceeded({ audit, at, scope, exceededSeen }, run);
}

/** 重试是 run.retry 字段变化，不产生事件，只能在这里补一条。 */
function recordRetryUpdate(audit, at, scope, run) {
  audit.append({
    type: 'agent',
    event: 'agent.retry',
    at,
    scope,
    detail: {
      from: run.retry.from || '',
      to: run.retry.to || '',
      reason: run.retry.reason || '',
      attempt: Number(run.retry.attempt) || 0,
    },
  });
}

export function createAuditSink({ audit, now = () => new Date() } = {}) {
  if (!audit || typeof audit.append !== 'function') {
    throw new Error('createAuditSink 需要 AuditLog');
  }
  // 每个运行一份预算指纹：同样的用量每一步都会重发，不去重的话一次 40 步的
  // 运行能写 40 条一模一样的快照，把真正变化的那几条埋掉。
  const budgetSeen = new Map();
  const exceededSeen = new Map();
  // 收尾可能被调用不止一次（store 明写「重复收尾是允许的」）。审计是
  // append-only，重复写两个 run.end 会让「这次运行结束了几次」无从判断。
  const finished = new Set();

  function onEvent(event, run) {
    if (!event || !run) return;
    const at = event.at || now().toISOString();
    const scope = scopeOf(run, event);
    if (event.kind === 'run') return appendRunAudit(audit, at, scope, event, run);
    if (event.kind === 'step' || event.kind === 'synthesis') {
      return appendAgentAudit(audit, at, scope, event, run);
    }
    if (event.kind === 'recovery') return appendRecoveryAudit(audit, at, event, run);
    if (event.kind === 'task' && event.code === 'assignment.decided') {
      return appendAssignmentAudit(audit, at, scope, event, run);
    }
    if (event.kind === 'finding' && event.code === 'review.finding') {
      // 人工 finding 决策已由路由写 finding.decision 审计，这里只记自动生命周期变化，避免重复。
      if (event.origin === 'manual' || event.action === 'decision') return;
      return appendReviewFindingAudit(audit, at, scope, event, run);
    }
  }

  function onUpdate(run, patch) {
    if (!run || !patch) return;
    const at = now().toISOString();
    const scope = { runId: run.id };
    if (run.projectId) scope.projectId = run.projectId;

    if (patch.budget !== undefined) {
      recordBudgetUpdate({ audit, at, scope, budgetSeen, exceededSeen }, run);
    }
    if (patch.retry !== undefined && run.retry) {
      recordRetryUpdate(audit, at, scope, run);
    }
  }

  function onFinish(run) {
    if (!run) return;
    if (finished.has(run.id)) {
      // 第二条收尾只清理去重状态，不再写一条 run.end。
      budgetSeen.delete(run.id);
      exceededSeen.delete(run.id);
      return;
    }
    finished.add(run.id);
    // 长期运行的进程里这个集合不能无界增长：Set 保留插入顺序，删最旧的一半。
    if (finished.size > 2000) {
      for (const id of [...finished].slice(0, 1000)) finished.delete(id);
    }
    const at = run.endedAt || now().toISOString();
    const budget = run.budget || {};
    const rows = Array.isArray(budget.usage) ? budget.usage : [];
    // 材料摘要在 store 里已经是「不含正文」的形状，这里只取 id/status。
    const materials = Array.isArray(run.materials) ? run.materials : [];
    audit.append({
      type: 'run',
      event: 'run.end',
      at,
      scope: { runId: run.id, projectId: run.projectId || '' },
      outcome: outcomeOf(run.state),
      // 说明优先于结果码：outcome 字段已单独记录结果（ok/partial/failed），
      // reason 留给可读的原因；沙箱拒绝启动这类 0 步失败 outcome 是 null、
      // 只有 note 里有原因，不回落就会变成「失败，没有原因」。
      reason: run.note || run.outcome || '',
      // 运行备注的结构化片段（第三轮 B-07）：英文审计能拼出原因而不是整行消失。
      ...(Array.isArray(run.noteParts) && run.noteParts.length ? { reasonParts: run.noteParts } : {}),
      detail: {
        state: run.state || '',
        durationMs: run.startedAt ? Math.max(0, Date.parse(at) - Date.parse(run.startedAt)) : 0,
        stepCount: Array.isArray(run.steps) ? run.steps.length : 0,
        failures: Array.isArray(run.failures) ? run.failures.length : 0,
        budgetPolicy: budget.policy || '',
        // 未知保持 null，不补 0：这是 budget.js 已经守住的规则。
        budgetUsed: rows[0] && rows[0].used != null ? Number(rows[0].used) : null,
        budgetUnknown: rows.filter((row) => row.source === 'unknown').length,
        // 材料与引用（A-408）：审计要能回答「这次用了哪几份材料、哪些没读出
        // 正文、最终引用了哪几条」。只记 id 与计数，不记文件名与正文——
        // 文件名本身可能带客户名，而正文是内容。
        materialCount: materials.length,
        materialIds: materials
          .slice(0, 12)
          .map((item) => String(item.id || ''))
          .join(','),
        materialsWithoutText: materials.filter(
          (item) => item.status !== 'text' && item.status !== 'extracted',
        ).length,
        citationCount: Array.isArray(run.citations) ? run.citations.length : 0,
        citationsInvalid: Array.isArray(run.citations)
          ? run.citations.filter((item) => item && item.valid === false).length
          : 0,
      },
    });
    budgetSeen.delete(run.id);
    exceededSeen.delete(run.id);
  }

  /**
   * 工具调用（S7 合流）。只有能给出结构化流的 Harness（目前是 Claude 的
   * stream-json）会走到这里；纯文本透传的 Harness 仍然只有子进程粒度。
   *
   * 记的是「用了什么能力」：工具名、参数**键名**、耗时、成败。参数值本身
   * 就是内容，不进审计。
   */
  function onToolCall(run, step, info) {
    if (!run || !info) return;
    const scope = { runId: run.id };
    if (run.projectId) scope.projectId = run.projectId;
    if (step?.id) scope.stepId = step.id;
    if (step?.harnessId) scope.harnessId = step.harnessId;
    if (step?.taskId) scope.taskId = step.taskId;
    // 工具名与参数键名都是 CLI（模型）说了算的自由文本。参数**值**已经排除，
    // 但键名本身也可能是一段凭据（`{"sk_live_xxx": 1}` 的键不匹配任何密钥
    // 正则）。只留标识符形态，其余一律丢弃。
    const name = /^[A-Za-z0-9_.:-]{1,60}$/.test(String(info.name || '')) ? String(info.name) : 'unknown';
    const argKeys = (Array.isArray(info.argKeys) ? info.argKeys : [])
      .filter((key) => /^[A-Za-z_][A-Za-z0-9_]{0,23}$/.test(String(key)))
      .slice(0, 12)
      .join(',');
    audit.append({
      type: 'tool',
      event: 'tool.call',
      at: now().toISOString(),
      scope,
      outcome: info.ok === true ? 'ok' : info.ok === false ? 'failed' : 'unknown',
      detail: {
        name,
        argKeys: argKeys.slice(0, 160),
        ms: Number(info.ms) || 0,
        phase: info.phase || 'end',
      },
    });
  }

  /**
   * 沙箱结论（A-407 合流）。审计要能回答「这次隔离了没有、用的哪个程序」，
   * 而结论只存在编排层的内存计划里，运行一结束就没了。
   *
   * 路径进审计前会被 maskPath 处理（log.append 统一做），所以这里照原样给。
   */
  function onSandbox(run, policy) {
    if (!run || !policy) return;
    // 拒绝启动（ok:false）与「默认就没开」在字段上必须能分开：只看 mode 的话
    // 两者都是 off，机器读不出来，只能去读 reason 文本。
    const outcome = policy.ok === false ? 'failed' : policy.mode === 'enforced' ? 'ok' : 'skipped';
    audit.append({
      type: 'run',
      event: 'run.sandbox',
      at: now().toISOString(),
      scope: { runId: run.id, projectId: run.projectId || '' },
      outcome,
      reason: policy.ok === false ? 'sandbox_unavailable' : '',
      detail: {
        ok: policy.ok !== false,
        mode: policy.mode || 'off',
        mechanism: policy.mechanism || '',
        mechanismPath: policy.mechanismPath || '',
        allowNetwork: policy.allowNetwork === true,
        levels: Array.isArray(policy.levels) ? policy.levels.join(',') : '',
        // restricted / unrestricted：sandbox-exec 只限写，读是全开的。
        readScope: policy.readScope || 'restricted',
        reason: policy.reason || '',
      },
    });
  }

  return { onEvent, onUpdate, onFinish, onToolCall, onSandbox };
}
