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
 */
import { STATES } from '../status.js';

const TERMINAL = new Set([
  STATES.COMPLETED, STATES.FAILED, STATES.TIMED_OUT, STATES.CANCELLED,
]);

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
  if (event.id && event.kind !== 'run') scope.stepId = event.id;
  if (event.name) scope.source = event.name;
  return scope;
}

function failureOf(run, event) {
  const entity = event.kind === 'synthesis'
    ? run.synthesis
    : (run.steps || []).find((step) => step.id === event.id);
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

export function createAuditSink({ audit, now = () => new Date() } = {}) {
  if (!audit || typeof audit.append !== 'function') {
    throw new Error('createAuditSink 需要 AuditLog');
  }
  // 每个运行一份预算指纹：同样的用量每一步都会重发，不去重的话一次 40 步的
  // 运行能写 40 条一模一样的快照，把真正变化的那几条埋掉。
  const budgetSeen = new Map();
  const exceededSeen = new Map();

  function onEvent(event, run) {
    if (!event || !run) return;
    const at = event.at || now().toISOString();
    const scope = scopeOf(run, event);

    if (event.kind === 'run') {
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
      return;
    }

    if (event.kind === 'step' || event.kind === 'synthesis') {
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

      if (event.state === STATES.FAILED || event.state === STATES.TIMED_OUT
        || event.state === STATES.CANCELLED) {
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
      return;
    }

    if (event.kind === 'recovery') {
      audit.append({
        type: 'recovery',
        event: 'recovery.resume',
        at,
        scope: { ...scope, parentRunId: run.parentRunId || scope.parentRunId || '' },
        outcome: outcomeOf(event.state),
        reason: event.reason || '',
        detail: {
          state: event.state || '',
          from: event.from || '',
          attempt: Number(run.recovery?.attempt) || 0,
        },
      });
    }
  }

  function onUpdate(run, patch) {
    if (!run || !patch) return;
    const at = now().toISOString();
    const scope = { runId: run.id };
    if (run.projectId) scope.projectId = run.projectId;

    if (patch.budget !== undefined) {
      const budget = run.budget || {};
      const fingerprint = budgetFingerprint(budget);
      if (fingerprint && fingerprint !== budgetSeen.get(run.id)) {
        budgetSeen.set(run.id, fingerprint);
        const rows = Array.isArray(budget.usage) ? budget.usage : [];
        const primary = rows.find((row) => row.status === 'warning')
          || rows.find((row) => row.status === 'exceeded')
          || rows[0]
          || null;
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

      const hot = exceededRow(budget);
      const mark = hot ? `${hot.key}:${hot.used}` : '';
      if (hot && exceededSeen.get(run.id) !== mark) {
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
      if (!hot) exceededSeen.delete(run.id);
    }

    if (patch.retry !== undefined && run.retry) {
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
  }

  function onFinish(run) {
    if (!run) return;
    const at = run.endedAt || now().toISOString();
    const budget = run.budget || {};
    const rows = Array.isArray(budget.usage) ? budget.usage : [];
    audit.append({
      type: 'run',
      event: 'run.end',
      at,
      scope: { runId: run.id, projectId: run.projectId || '' },
      outcome: outcomeOf(run.state),
      // 沙箱拒绝启动这类 0 步失败，outcome 是 null、只有 note 里有原因。
      // 不回落的话，审计里就只剩一条「失败，没有原因」。
      reason: run.outcome || run.note || '',
      detail: {
        state: run.state || '',
        durationMs: run.startedAt ? Math.max(0, Date.parse(at) - Date.parse(run.startedAt)) : 0,
        stepCount: Array.isArray(run.steps) ? run.steps.length : 0,
        failures: Array.isArray(run.failures) ? run.failures.length : 0,
        budgetPolicy: budget.policy || '',
        // 未知保持 null，不补 0：这是 budget.js 已经守住的规则。
        budgetUsed: rows[0] && rows[0].used != null ? Number(rows[0].used) : null,
        budgetUnknown: rows.filter((row) => row.source === 'unknown').length,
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
    audit.append({
      type: 'tool',
      event: 'tool.call',
      at: now().toISOString(),
      scope,
      outcome: info.ok === true ? 'ok' : info.ok === false ? 'failed' : 'unknown',
      detail: {
        name: info.name || '',
        argKeys: Array.isArray(info.argKeys) ? info.argKeys.join(',').slice(0, 160) : '',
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
    const outcome = policy.ok === false
      ? 'failed'
      : (policy.mode === 'enforced' ? 'ok' : 'skipped');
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
        reason: policy.reason || '',
      },
    });
  }

  return { onEvent, onUpdate, onFinish, onToolCall, onSandbox };
}
