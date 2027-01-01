/**
 * 运行记录的落盘清洗与序列化（Batch 1 抽离）。
 *
 * 这些函数只做「不可信 JSON → 白名单对象」的纯转换：字段名、截断上限、旧版本
 * 兼容规则都保持原样。Store 仍掌握状态迁移与持久化调度，绝不在这里改状态。
 */

import { MAX_ROUNDS, clampInt, normalizeRounds, nowIso, redact } from '../util.js';
import { redactBoundedText } from '../redact-value.js';
import { OUTCOMES, STATES, isTerminal, normalizeState } from '../status.js';
import { MAX_EVENTS, MAX_STEP_OUTPUT, STEP_RAW_META_KEYS } from './constants.js';
import { normalizeCostMeasure, normalizeMeasure } from '../budget.js';
import { sanitizeNoteParts } from '../note-parts.js';
import { sanitizeParams, sanitizeQuality } from './quality-shape.js';
import { publicEvent } from './public-shape.js';
import { normalizeReviewIndependence, sanitizeReviewHistory } from '../task-graph/review.js';
import { sanitizeFindingDecisions } from '../task-graph/findings.js';
import { sanitizeAssignmentAudit } from '../task-graph/assignment-audit.js';
import { sanitizeStepRole } from '../roles.js';
import { normalizeAskUserSpec } from '../ask-user.js';
import { sanitizeActivitySnapshot } from '../activity.js';
import { sanitizeCitationList } from '../citations.js';
import { sanitizeProvenanceShape, sanitizeSourceList } from '../source-shape.js';
import { sanitizeForkMeta, sanitizeThreadBase, sanitizeThreadLocks, sanitizeThreadPins } from '../thread.js';
import { sanitizeThreadRefs } from '../thread-refs.js';
import { sanitizeWorkflowAttribution } from '../workflows/run-meta.js';
import { sanitizeDecisionGate } from '../decision-gate.js';
import { sanitizeTaskHistory } from './task-history.js';
import { sanitizeRunFollowup } from './followup-shape.js';
import { sanitizeSteerLog } from './steer-shape.js';
import { sanitizeMergeReport, sanitizeTaskWorkspace, sanitizeWorkspaceIsolation } from './workspace-shape.js';
export { sanitizeMergeReport, sanitizeTaskWorkspace, sanitizeWorkspaceIsolation };
export { sanitizeSteerLog };
import { normalizeStepUsage } from '../usage-normalize.js';
import { sanitizeRunLineage } from './lineage.js';
import {
  sanitizeStoredRelaySegments,
  sanitizeStoredRoundtableRoles,
  sanitizeRoundtableRoleSpec,
  sanitizeRoleFindings,
  sanitizeRoleVote,
} from '../collab-inputs.js';
import { sanitizeSliceSummary } from '../context-slice.js';
export { sanitizeRunLineage };

const DISK_OUTPUT_LIMIT = MAX_STEP_OUTPUT;
const RUN_ID_RE = /^run_[A-Za-z0-9_-]{4,40}$/;
const THREAD_ANY_RE = /^(?:thr_[a-z0-9]{8,16}|run_[A-Za-z0-9_-]{4,40})$/;

/** 用户对工作流/运行结果的确认：接受 / 修改 / 拒绝。旧记录没有就是 null。 */
export function sanitizeUserDecision(raw) {
  if (!raw) return null;
  const source = typeof raw === 'string' ? { decision: raw } : raw;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  const asked = String(source.decision ?? source.result ?? source.status ?? source.action ?? '')
    .trim()
    .toLowerCase();
  const map = {
    accepted: 'accepted',
    accept: 'accepted',
    approved: 'accepted',
    ok: 'accepted',
    modified: 'modified',
    modify: 'modified',
    edited: 'modified',
    revised: 'modified',
    rejected: 'rejected',
    reject: 'rejected',
    declined: 'rejected',
  };
  const decision = map[asked] || '';
  if (!decision) return null;
  return {
    decision,
    at: typeof source.at === 'string' ? redact(source.at).slice(0, 40) : '',
    note: typeof source.note === 'string' ? redact(source.note).slice(0, 200) : '',
  };
}

/** 允许 0：0 是「没指定」，不能当成 10 秒的下限。 */
export function safeTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return clampInt(n, 10_000, 3_600_000, 0);
}

/** 运行种类（C-02）：`trial` = 真实 Harness 试运行；旧记录缺字段按正式 `run` 读。 */
export function sanitizeRunKind(raw) {
  return raw === 'trial' || raw?.kind === 'trial' ? 'trial' : 'run';
}

/** 失败清单：单个 Agent 的失败，不是整次任务失败。 */
export function collectFailures(run) {
  const list = [];
  for (const step of run.steps || []) {
    // 排产步骤失败不是「某个交付者失败」。它的后果是退化成广播，已经写在
    // note 里；混进失败清单会让「三个 worker 都成功」的运行看起来有故障。
    if (step.deliverable === false) continue;
    // 被重跑替代的旧尝试只留在记录里，不再算作当前失败。
    if (step.supersededBy) continue;
    if (!isTerminal(step.state) || step.state === STATES.COMPLETED) continue;
    list.push({
      stepId: step.id,
      harnessId: step.harnessId,
      name: step.name,
      role: step.role,
      state: step.state,
      reason: step.reason || '',
      error: step.error || '',
    });
  }
  const synthesis = run.synthesis;
  if (synthesis && isTerminal(synthesis.state) && synthesis.state !== STATES.COMPLETED) {
    list.push({
      stepId: synthesis.id,
      harnessId: synthesis.harnessId,
      name: synthesis.name,
      role: 'synthesis',
      state: synthesis.state,
      reason: synthesis.reason || '',
      error: synthesis.error || '',
      synthesis: true,
    });
  }
  return list.slice(0, 24);
}

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function setOwn(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/**
 * 从 Store 读取一条已清洗的运行记录：内存命中优先，读盘结果必须经过
 * `sanitizeStoredRun`（旧/篡改文件可能绕过写路径的脱敏）。
 */
export function readSanitizedRun(store, runId) {
  if (!runId) return null;
  let cached = null;
  try {
    cached = store?.get?.(runId) || null;
  } catch {
    cached = null;
  }
  if (cached) return cached;
  if (typeof store?.readSanitized === 'function') {
    try {
      const run = store.readSanitized(runId);
      if (run) return run;
    } catch {
      /* 继续走下面的兜底 */
    }
  }
  let raw = null;
  try {
    raw = store?.storage?.readRun?.(runId) || null;
  } catch {
    raw = null;
  }
  if (!raw || typeof raw !== 'object') return null;
  try {
    return sanitizeStoredRun(raw);
  } catch {
    return null;
  }
}

/** 磁盘上的内容可能被手工改过，逐字段重建，避免原型污染或超大对象。 */
/* eslint-disable complexity, max-lines -- 落盘清洗按字段逐项白名单，集中一处便于审计 */
export function sanitizeStoredRun(item) {
  if (!item || typeof item !== 'object') return null;
  if (
    typeof item.id !== 'string' ||
    !/^run_[A-Za-z0-9_-]{4,40}$/.test(item.id) ||
    redact(item.id) !== item.id
  ) {
    return null;
  }
  const steps = Array.isArray(item.steps)
    ? item.steps.slice(0, 24).map(sanitizeStoredStep).filter(Boolean)
    : [];
  const synthesis = sanitizeStoredStep(item.synthesis);
  // 旧记录只有小写 status。done/partial 都归 COMPLETED，差别落在 outcome 上——
  // 状态只有一套，前端不必再为「partial 算不算完成」写一次判断。
  const legacy = typeof item.status === 'string' ? item.status : '';
  const state = normalizeState(item.state || legacy, STATES.FAILED);
  const outcome =
    state !== STATES.COMPLETED
      ? null
      : item.outcome === OUTCOMES.PARTIAL || (!item.outcome && legacy === 'partial')
        ? OUTCOMES.PARTIAL
        : OUTCOMES.OK;
  const events = Array.isArray(item.events)
    ? item.events.slice(-MAX_EVENTS).map(publicEvent).filter(Boolean)
    : [];
  const createdAt =
    typeof item.createdAt === 'string' && item.createdAt ? redact(item.createdAt).slice(0, 40) : nowIso();
  const rawTurn = Number(item.turn);
  const turn = Number.isInteger(rawTurn) && rawTurn > 0 ? Math.min(rawTurn, 9999) : 1;
  const workflow = sanitizeWorkflowAttribution(item);
  const lineage = sanitizeRunLineage(item, { legacyGraphVersion: null });
  const run = {
    id: item.id,
    // 运行种类（C-02）：试运行与正式运行隔离；旧记录缺字段按正式 `run`。
    kind: sanitizeRunKind(item.kind),
    ...(typeof item.taskType === 'string' && item.taskType.trim()
      ? { taskType: redact(item.taskType.trim()).slice(0, 40) }
      : {}),
    // 工作流溯源（C-03）：旧运行没有这些字段时投影为空/未知。
    workflowId: workflow.workflowId,
    workflowName: workflow.workflowName,
    workflowVersion: workflow.workflowVersion,
    workflowFingerprint: workflow.workflowFingerprint,
    workflow: workflow.workflow,
    workflowSnapshot: workflow.workflowSnapshot,
    userDecision: sanitizeUserDecision(item.userDecision),
    findingDecisions: sanitizeFindingDecisions(item.findingDecisions),
    decisionGate: sanitizeDecisionGate(item.decisionGate),
    ...(Array.isArray(item.steerLog) ? { steerLog: sanitizeSteerLog(item.steerLog) } : {}),
    approvals: sanitizeApprovals(item.approvals, {
      terminal: ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(state),
    }),
    askUsers: sanitizeAskUsers(item.askUsers, {
      terminal: ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(state),
    }),
    followup: sanitizeRunFollowup(item.followup),
    // P1-6：需修改后发起的返工运行（父运行指向子运行，便于追踪）。
    reworkRunId:
      typeof item.reworkRunId === 'string' &&
      /^run_[A-Za-z0-9_-]{4,40}$/.test(item.reworkRunId) &&
      redact(item.reworkRunId) === item.reworkRunId
        ? item.reworkRunId
        : null,
    // 同一话题的多轮对话：旧记录没有这两个字段时，它就是话题的第 1 轮。
    threadId:
      typeof item.threadId === 'string' &&
      THREAD_ANY_RE.test(item.threadId) &&
      redact(item.threadId) === item.threadId
        ? item.threadId
        : item.id,
    turn,
    continuedFrom:
      typeof item.continuedFrom === 'string' &&
      RUN_ID_RE.test(item.continuedFrom) &&
      redact(item.continuedFrom) === item.continuedFrom
        ? item.continuedFrom
        : null,
    ...lineage,
    threadLocks: sanitizeThreadLocks(item.threadLocks),
    threadPins: sanitizeThreadPins(item.threadPins),
    threadBase: sanitizeThreadBase(item.threadBase),
    threadRefs: sanitizeThreadRefs(item.threadRefs),
    forkedFrom: sanitizeForkMeta(item.forkedFrom),
    prompt: typeof item.prompt === 'string' ? redact(item.prompt).slice(0, 20000) : '',
    mode: typeof item.mode === 'string' ? redact(item.mode).slice(0, 20) : 'broadcast',
    simpleRun: item.simpleRun === true,
    projectId:
      typeof item.projectId === 'string' && /^prj_[a-z0-9]{8,20}$/.test(item.projectId) ? item.projectId : '',
    parentRunId:
      typeof item.parentRunId === 'string' &&
      RUN_ID_RE.test(item.parentRunId) &&
      redact(item.parentRunId) === item.parentRunId
        ? item.parentRunId
        : null,
    resumedFrom: sanitizeResume(item.resumedFrom),
    branchOf: sanitizeBranch(item.branchOf),
    cwd: typeof item.cwd === 'string' ? redact(item.cwd).slice(0, 400) : '',
    // 工作空间归属：显式空串表示「无归属会话」；旧记录没有这一项时回退到 cwd。
    workspace:
      typeof item.workspace === 'string'
        ? redact(item.workspace).slice(0, 400)
        : typeof item.cwd === 'string'
          ? redact(item.cwd).slice(0, 400)
          : '',
    // 会话归档时间（话题级）：null 表示未归档。
    archivedAt:
      typeof item.archivedAt === 'string' && item.archivedAt ? redact(item.archivedAt).slice(0, 40) : null,
    // 谁在跑这次运行。必须在读取时保留：编排层的 cancel 靠它判断「这条运行
    // 属于别的进程，不要在本地写 CANCELLED」。丢了它，跨进程取消就会假装
    // 成功，而对方还在跑并把状态覆盖回去。
    ownerPid:
      Number.isInteger(Number(item.ownerPid)) && Number(item.ownerPid) > 0 ? Number(item.ownerPid) : 0,
    harnessIds: Array.isArray(item.harnessIds)
      ? item.harnessIds
          .filter((id) => typeof id === 'string')
          .slice(0, 12)
          .map((id) => redact(id).slice(0, 40))
      : [],
    state,
    outcome,
    note: typeof item.note === 'string' ? redact(item.note).slice(0, 400) : '',
    noteParts: sanitizeNoteParts(item.noteParts),
    cancelled: Boolean(item.cancelled),
    rounds: normalizeRounds(item.rounds),
    synthesize: Boolean(item.synthesize),
    synthesizerId: typeof item.synthesizerId === 'string' ? redact(item.synthesizerId).slice(0, 40) : null,
    // 批次 5：接力分工契约 / 圆桌角色化评审（旧记录没有这两个字段就不补）。
    ...(Array.isArray(item.relaySegments) && item.relaySegments.length
      ? { relaySegments: sanitizeStoredRelaySegments(item.relaySegments) }
      : {}),
    ...(Array.isArray(item.roundtableRoles) && item.roundtableRoles.length
      ? { roundtableRoles: sanitizeStoredRoundtableRoles(item.roundtableRoles) }
      : {}),
    timeoutMs: safeTimeout(item.timeoutMs),
    // 老会话没有这个字段，一律按「没指定」读，别把历史值当成用户的意思。
    timeoutExplicit: item.timeoutExplicit === true && safeTimeout(item.timeoutMs) > 0,
    budget: sanitizeBudget(item.budget),
    planFallback: item.planFallback === 'broadcast' ? 'broadcast' : 'stop',
    // 批次 7：运行级工作区隔离开关与合并报告（旧记录无字段 -> shared / null）。
    workspaceIsolation: sanitizeWorkspaceIsolation(item.workspaceIsolation),
    mergeReport: sanitizeMergeReport(item.mergeReport),
    graph: sanitizeTaskGraph(item.graph),
    // 设计图（A-404）：读取时也要走同一套清洗，否则「存了一次、重启就没了」。
    design: sanitizeDesignGraph(item.design),
    // 输入材料清单（A-408）：不再存正文，只留引用与结论。
    materials: sanitizeMaterials(item.materials),
    crossProject: sanitizeCrossProject(item.crossProject),
    dependsOn: sanitizeDependsOn(item.dependsOn),
    // 结论对材料的引用（A-408）：旧记录没有就是 null。
    citations: sanitizeCitations(item.citations),
    recovery: sanitizeRecovery(item.recovery),
    quality: sanitizeQuality(item.quality),
    sources: sanitizeSources(item.sources),
    createdAt,
    updatedAt:
      typeof item.updatedAt === 'string'
        ? redact(item.updatedAt).slice(0, 40)
        : events[events.length - 1]?.at || createdAt,
    startedAt: typeof item.startedAt === 'string' ? redact(item.startedAt).slice(0, 40) : null,
    endedAt: typeof item.endedAt === 'string' ? redact(item.endedAt).slice(0, 40) : null,
    // 老会话没有授权快照。null 表示「当时没有记录」，不等于「用的是默认权限」——
    // 不能在读取时补一个 workspace，那会把「未知」伪装成「已确认」。
    permission: sanitizePermission(item.permission),
    envPolicy: sanitizeEnvPolicy(item.envPolicy),
    events,
    persistEvents: typeof item.persistEvents === 'boolean' ? item.persistEvents : null,
    seq: clampInt(item.seq, 0, Number.MAX_SAFE_INTEGER, events.length),
    failures: [],
    retry: sanitizeRetry(item.retry),
    steps,
    synthesis,
  };
  run.failures = collectFailures(run);
  return run;
}

/**
 * 预算快照（O-210）。
 *
 * 这是 `RunBudget#toJSON()` 的落盘版本，读取时**不重新计算**：一次历史运行用了
 * 多少、当时的上限是多少，是既成事实，换算规则以后再变也不该改写它。所以这里
 * 只做白名单与长度约束，不做推导。
 *
 * `used: null` 必须原样保留：它表示「这一项判断不了」（CLI 没回报 token），
 * 读盘时补成 0 会把未知伪装成「用了零」。
 */
export function sanitizeBudget(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const num = (value) =>
    Number.isFinite(Number(value)) && value !== null && value !== '' ? Number(value) : null;
  const text = (value, max = 160) => (typeof value === 'string' ? redact(value).slice(0, max) : '');
  const policy = ['stop', 'ask', 'degrade'].includes(raw.policy) ? raw.policy : 'stop';

  // Limits keys are restricted to a fixed shape; values are numeric only.
  const limits = {};
  for (const [key, value] of Object.entries(raw.limits || {})) {
    if (!/^max[A-Z][A-Za-z]{2,24}$/.test(key)) continue;
    const n = num(value);
    limits[key] = n != null && n > 0 ? n : null;
  }

  const tokenView = normalizeMeasure(raw.tokens);
  const costView = normalizeCostMeasure(raw.cost, raw.tokens);
  const tokens = {
    value: tokenView.value,
    source: tokenView.source,
    note: text(tokenView.note, 120),
  };
  const cost = {
    value: costView.value,
    source: costView.source,
    note: text(costView.note, 120),
  };
  const legacyCost = costView.legacyZeroCost === true;

  const usage = Array.isArray(raw.usage)
    ? raw.usage
        .slice(0, 8)
        .map((row) => {
          if (!row || typeof row !== 'object') return null;
          const limit = num(row.limit);
          const base = {
            key: text(row.key, 30),
            label: text(row.label, 20),
            unit: text(row.unit, 10),
            limit,
            // 未知就是 null，不补 0。
            used: num(row.used),
            source: ['measured', 'estimated', 'unknown'].includes(row.source) ? row.source : 'unknown',
            status: ['ok', 'warning', 'exceeded', 'unknown', 'unset'].includes(row.status)
              ? row.status
              : 'unknown',
            note: text(row.note, 120),
            text: text(row.text, 80),
          };
          if (base.key === 'maxCostUsd' && (legacyCost || cost.source === 'unknown')) {
            base.used = null;
            base.source = 'unknown';
            base.status = limit == null ? 'unset' : 'unknown';
            base.note = legacyCost ? cost.note : base.note;
            base.text = '未知';
          }
          return base;
        })
        .filter(Boolean)
    : [];

  const events = Array.isArray(raw.events)
    ? raw.events
        .slice(-40)
        .map((event) => {
          if (!event || typeof event !== 'object') return null;
          return {
            at: text(event.at, 30),
            kind: text(event.kind, 12),
            key: text(event.key, 30),
            label: text(event.label, 20),
            detail: text(event.detail, 200),
            policy: ['stop', 'ask', 'degrade'].includes(event.policy) ? event.policy : policy,
          };
        })
        .filter(Boolean)
    : [];

  const decision =
    raw.decision && typeof raw.decision === 'object'
      ? {
          action: ['stop', 'pause', 'degrade', 'continue'].includes(raw.decision.action)
            ? raw.decision.action
            : 'stop',
          note: text(raw.decision.note, 200),
          breach:
            raw.decision.breach && typeof raw.decision.breach === 'object'
              ? {
                  key: text(raw.decision.breach.key, 30),
                  label: text(raw.decision.breach.label, 20),
                  text: text(raw.decision.breach.text, 80),
                }
              : null,
        }
      : null;

  return {
    policy,
    projectId:
      typeof raw.projectId === 'string' && /^prj_[a-z0-9]{8,20}$/.test(raw.projectId) ? raw.projectId : '',
    limits,
    usage,
    status: ['ok', 'warning', 'exceeded'].includes(raw.status) ? raw.status : 'ok',
    unknown: Array.isArray(raw.unknown)
      ? raw.unknown
          .filter((key) => typeof key === 'string')
          .slice(0, 8)
          .map((key) => redact(key).slice(0, 30))
      : [],
    decision,
    degraded:
      raw.degraded && typeof raw.degraded === 'object'
        ? {
            reason: text(raw.degraded.reason, 200),
            stopNewRounds: Boolean(raw.degraded.stopNewRounds),
            skipSynthesis: Boolean(raw.degraded.skipSynthesis),
            concurrency: num(raw.degraded.concurrency),
            freezeAgents: Boolean(raw.degraded.freezeAgents),
          }
        : null,
    paused: Boolean(raw.paused),
    events,
    tokens,
    cost,
    steps: clampInt(raw.steps, 0, 100_000, 0),
    elapsedMs: clampInt(raw.elapsedMs, 0, 86_400_000, 0),
  };
}

/**
 * 任务图快照（O-201 / O-202 / O-206 / O-207）。
 *
 * 运行结束后要能回答三个问题：本来打算怎么拆、每个任务派给了谁、哪一步没过。
 * 只在内存里的话，这些答案会随进程消失，用户手上只剩一段汇总文字。
 *
 * 这里刻意**不存完整输出**（只留 200 字摘要）：任务图是索引，不是内容仓库；
 * 正文在对应 step 里，重复存一份只会让会话文件翻倍。
 */
/**
 * 汇总的来源索引（O-212 第 4、5 条）。
 *
 * 它回答的是「最终答案里这句来自哪个任务」——把任务 id、执行者与产物放在
 * 一起，用户才能从结论回到原始输出。没有 id 的条目一律丢弃：一个不能回到
 * 具体任务的「来源」只是装饰。
 */
/**
 * 下发给界面的任务图投影。
 *
 * 完整图里带着续跑要用的 `expectedOutput` / `requires` / `retryPolicy` /
 * `reviewPolicy`，还有最长 1200 字的描述。它们对界面没用，却会随每一次
 * `updateStep` 进 SSE——16 个任务就能把单条事件推到几十 KB，侧栏会明显变卡。
 * 存储里保留完整字段，这里只挑界面真正会读的。
 */
export function sanitizeSources(raw) {
  return sanitizeSourceList(raw);
}

/**
 * 续跑血缘（P-302）。只保留「从哪次、复用了哪些已完成任务与文件」，
 * 不复制上一次的原文：原文留在父运行的记录里，指过去就行。
 */
export function sanitizeResume(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const runId =
    typeof raw.runId === 'string' &&
    /^run_[A-Za-z0-9_-]{4,40}$/.test(raw.runId) &&
    redact(raw.runId) === raw.runId
      ? raw.runId
      : '';
  if (!runId) return null;
  const tasks = Array.isArray(raw.tasks)
    ? raw.tasks
        .filter((item) => item && typeof item.id === 'string')
        .slice(0, 32)
        .map((item) => ({
          id: redact(item.id).slice(0, 40),
          title: typeof item.title === 'string' ? redact(item.title).slice(0, 80) : '',
          artifacts: Array.isArray(item.artifacts)
            ? item.artifacts
                .filter((f) => typeof f === 'string')
                .slice(0, 8)
                .map((f) => redact(f).slice(0, 200))
            : [],
        }))
    : [];
  return {
    runId,
    at: typeof raw.at === 'string' ? redact(raw.at).slice(0, 40) : '',
    tasks,
    artifacts: Array.isArray(raw.artifacts)
      ? raw.artifacts
          .filter((f) => typeof f === 'string')
          .slice(0, 32)
          .map((f) => redact(f).slice(0, 200))
      : [],
  };
}

/**
 * 分支血缘（P-303）。只记「从哪次分出来、改了哪几项」。
 *
 * 不存改前改后的值：父运行就在那里，对比要看原文直接读它；
 * 复制一份「旧值」只会在两边不一致时多一个说不清的第三份事实。
 */
export function sanitizeBranch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const runId =
    typeof raw.runId === 'string' &&
    /^run_[A-Za-z0-9_-]{4,40}$/.test(raw.runId) &&
    redact(raw.runId) === raw.runId
      ? raw.runId
      : '';
  if (!runId) return null;
  const allowed = new Set(['prompt', 'harnessIds', 'mode', 'rounds', 'cwd', 'synthesize']);
  const changes = Array.isArray(raw.changes)
    ? raw.changes.filter((item) => allowed.has(item)).slice(0, 6)
    : [];
  return {
    runId,
    at: typeof raw.at === 'string' ? redact(raw.at).slice(0, 40) : '',
    changes,
  };
}

/** 跨项目任务依赖（A-409）：只记运行 id 与项目归属，不复制任何数据。 */
export function sanitizeDependsOn(raw) {
  if (!Array.isArray(raw)) return null;
  const list = raw
    .filter((item) => item && typeof item === 'object')
    .slice(0, 8)
    .map((item) => ({
      runId:
        typeof item.runId === 'string' &&
        /^run_[A-Za-z0-9_-]{4,40}$/.test(item.runId) &&
        redact(item.runId) === item.runId
          ? item.runId
          : '',
      projectId: typeof item.projectId === 'string' ? redact(item.projectId).slice(0, 40) : '',
      stateAtStart: typeof item.stateAtStart === 'string' ? redact(item.stateAtStart).slice(0, 20) : '',
    }))
    .filter((item) => item.runId);
  return list.length ? list : null;
}

/**
 * 跨项目数据流向（A-409）。只记引用与指纹：不复制文件内容，撤销授权后仍可追。
 * 旧记录没有这个字段就是 `null`。
 */
export function sanitizeCrossProject(raw) {
  if (!Array.isArray(raw)) return null;
  const list = raw
    .filter((item) => item && typeof item === 'object')
    .slice(0, 8)
    .map((item) => ({
      shareId: typeof item.shareId === 'string' ? redact(item.shareId).slice(0, 40) : '',
      fromProjectId: typeof item.fromProjectId === 'string' ? redact(item.fromProjectId).slice(0, 40) : '',
      toProjectId: typeof item.toProjectId === 'string' ? redact(item.toProjectId).slice(0, 40) : '',
      paths: Array.isArray(item.paths)
        ? item.paths
            .filter((file) => typeof file === 'string' && file)
            .slice(0, 8)
            .map((file) => redact(file).slice(0, 600))
        : [],
      fingerprint: typeof item.fingerprint === 'string' ? redact(item.fingerprint).slice(0, 32) : '',
      mode: 'read',
      at: typeof item.at === 'string' ? redact(item.at).slice(0, 40) : '',
    }))
    .filter((item) => item.shareId && item.paths.length);
  return list.length ? list : null;
}

/**
 * 输入材料清单的落盘形状（A-408）。
 *
 * 只留引用与结论，**不留正文**：一份 PDF 的全文会把会话文件撑大几个量级，而
 * 正文本来就有独立的纯文本副本（`textPath`）。旧记录没有这个字段就是 `null`。
 */
export function sanitizeMaterials(raw) {
  if (!Array.isArray(raw)) return null;
  const text = (value, max) => (typeof value === 'string' ? redact(value).slice(0, max) : '');
  const list = raw
    .filter((item) => item && typeof item === 'object')
    .slice(0, 12)
    .map((item) => ({
      id: text(item.id, 8),
      name: text(item.name, 200),
      kind: text(item.kind, 20),
      mediaCategory: text(item.mediaCategory, 20),
      status: text(item.status, 20),
      reason: text(item.reason, 200),
      ...(typeof item.reasonCode === 'string' && item.reasonCode
        ? {
            reasonCode: text(item.reasonCode, 60),
            reasonParams: sanitizeParams(item.reasonParams),
          }
        : {}),
      path: text(item.path, 400),
      textPath: text(item.textPath, 400),
      sha256:
        typeof item.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(item.sha256)
          ? item.sha256.toLowerCase()
          : '',
      textSha256:
        typeof item.textSha256 === 'string' && /^[a-f0-9]{64}$/i.test(item.textSha256)
          ? item.textSha256.toLowerCase()
          : '',
      textChars: Number.isFinite(Number(item.textChars)) ? Math.max(0, Number(item.textChars)) : 0,
      truncated: item.truncated === true,
      ...(Number(item.chunkCount) > 1
        ? {
            chunkCount: Math.min(500, Math.max(0, Math.floor(Number(item.chunkCount)))),
            chunkInjected: (Array.isArray(item.chunkInjected) ? item.chunkInjected : [])
              .filter((n) => Number.isInteger(n) && n > 0 && n <= 500)
              .slice(0, 100),
            chunkOmitted: Math.min(500, Math.max(0, Math.floor(Number(item.chunkOmitted) || 0))),
          }
        : {}),
    }))
    .filter((item) => item.id);
  return list.length ? list : null;
}

/**
 * 沙箱结论的落盘形状（A-407）。
 *
 * 只记「这次隔离没有、用的什么、可写到哪」，不记探测细节与本机路径列表之外的
 * 东西。旧记录没有这个字段就是 null——不按「没隔离」补默认值，那会把
 * 「没记录」说成一次确定的事实。
 */
export function sanitizeSandbox(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const mode = raw.mode === 'enforced' ? 'enforced' : raw.mode === 'off' ? 'off' : '';
  if (!mode) return null;
  return {
    mode,
    mechanism: typeof raw.mechanism === 'string' ? redact(raw.mechanism).slice(0, 40) : '',
    allowNetwork: raw.allowNetwork !== false,
    writableRoots: Array.isArray(raw.writableRoots)
      ? raw.writableRoots
          .filter((item) => typeof item === 'string' && item)
          .slice(0, 8)
          .map((item) => redact(item).slice(0, 300))
      : [],
    reason: typeof raw.reason === 'string' ? redact(raw.reason).slice(0, 200) : '',
  };
}

/**
 * 结论对材料的引用（A-408）。条数有界、字段固定；无效引用保留并带原因。
 * 旧记录没有这个字段就是 `null`。
 */
export function sanitizeCitations(raw) {
  return sanitizeCitationList(raw);
}

/** 资源上限的落盘形状（A-407）：只记生效的数值，不记探测细节。 */
export function sanitizeLimits(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const mode = raw.mode === 'enforced' ? 'enforced' : raw.mode === 'off' ? 'off' : '';
  if (!mode) return null;
  const number = (value, max) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.min(Math.floor(parsed), max) : 0;
  };
  const limits = raw.limits && typeof raw.limits === 'object' ? raw.limits : {};
  return {
    mode,
    backend: typeof raw.backend === 'string' ? redact(raw.backend).slice(0, 40) : '',
    limits: {
      memoryMb: number(limits.memoryMb, 32 * 1024),
      tasks: number(limits.tasks, 4096),
      cpuPercent: number(limits.cpuPercent, 400),
    },
    reason: typeof raw.reason === 'string' ? redact(raw.reason).slice(0, 200) : '',
  };
}

/** 失败分类的落盘形状。字段少、长度固定，旧记录没有它就是 null。 */
export function sanitizeFailure(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const kind = typeof raw.kind === 'string' ? redact(raw.kind).slice(0, 20) : '';
  if (!kind) return null;
  return {
    kind,
    reason: typeof raw.reason === 'string' ? redact(raw.reason).slice(0, 200) : '',
    retryable: raw.retryable === true,
  };
}

/** 设计节点 → 运行时任务的映射（A-404）。两处都用它，避免口径分叉。 */
function sanitizeNodeMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (count >= 40) break;
    if (DANGEROUS_KEYS.has(key)) continue;
    setOwn(
      out,
      redact(key).slice(0, 40),
      Array.isArray(value)
        ? // 一个子工作流节点最多能展开 32 个任务（节点硬上限），截到 16
          // 会让后半段任务的状态贴不回那个节点。
          value
            .filter((id) => typeof id === 'string')
            .slice(0, 32)
            .map((id) => redact(id).slice(0, 40))
        : [],
    );
    count += 1;
  }
  return out;
}

/**
 * 工作流的设计图（A-404）。
 *
 * 运行图是**编译产物**：验证节点变成了上游任务的 reviewer，条件节点变成了
 * 下游任务的 when，文件节点变成了文件清单，`kind` 这些设计字段在编译时
 * 就没了。所以「保存运行的任务图为模板」如果只读运行图，画布上的条件分支、
 * 验证节点、文件节点会全部退化成一排普通任务——用户跑了十分钟再存回去，
 * 拿到的是另一个流程。
 *
 * 只有从模板启动的运行才带这份数据；普通运行是 null，不占体积。
 */
export function sanitizeDesignGraph(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const text = (value, max) => (typeof value === 'string' ? redact(value).slice(0, max) : '');
  const list = (value, maxItems, maxLength) =>
    Array.isArray(value)
      ? value
          .filter((item) => typeof item === 'string')
          .slice(0, maxItems)
          .map((item) => redact(item).slice(0, maxLength))
      : [];
  const rawTasks = Array.isArray(raw.tasks) ? raw.tasks : [];
  const safeParam = (value, depth = 0) => {
    if (depth > 5) return null;
    if (typeof value === 'string') return redact(value).slice(0, 2000);
    if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
    if (typeof value === 'boolean' || value === null) return value;
    if (Array.isArray(value)) return value.slice(0, 16).map((item) => safeParam(item, depth + 1));
    if (value && typeof value === 'object') {
      const out = {};
      let count = 0;
      for (const [key, item] of Object.entries(value)) {
        if (count >= 32) break;
        if (key === '__proto__' || key === 'constructor' || key === 'prototype' || key === 'secret') continue;
        if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,39}$/.test(key)) continue;
        out[key] = safeParam(item, depth + 1);
        count += 1;
      }
      return out;
    }
    return null;
  };
  const compositeKinds = new Set(['panel', 'parallel', 'review', 'loop', 'aggregate']);
  const tasks = rawTasks
    .slice(0, 32)
    .map((task) => {
      if (!task || typeof task !== 'object' || typeof task.id !== 'string') return null;
      return {
        id: text(task.id, 40),
        // kind 必须留下：它决定画布把这个节点画成什么，也决定重新保存时的编译。
        kind: text(task.kind, 24) || 'agent',
        title: text(task.title, 80),
        // Phase 1：描述上限与草稿/编译器统一到 4000，避免长任务说明在落盘时被截断。
        description: text(task.description, 4000),
        assignedHarness: text(task.assignedHarness, 40),
        dependencies: list(task.dependencies, 32, 40),
        requires: list(task.requires, 9, 20),
        expectedOutput: list(task.expectedOutput, 16, 200),
        inputArtifacts: list(task.inputArtifacts, 16, 200),
        files: list(task.files, 16, 200),
        reviewer: text(task.reviewer, 40),
        reviewPolicy:
          task.reviewPolicy && typeof task.reviewPolicy === 'object'
            ? {
                maxRevisions: clampInt(task.reviewPolicy.maxRevisions, 0, 8, 0),
                independence: normalizeReviewIndependence(task.reviewPolicy.independence),
                independenceExplicit: task.reviewPolicy.independenceExplicit === true,
              }
            : {
                maxRevisions: 0,
                independence: normalizeReviewIndependence(),
                independenceExplicit: false,
              },
        retryPolicy:
          task.retryPolicy && typeof task.retryPolicy === 'object'
            ? {
                maxAttempts: clampInt(task.retryPolicy.maxAttempts, 1, 5, 2),
                fallbackHarness: text(task.retryPolicy.fallbackHarness, 40) || null,
              }
            : { maxAttempts: 1, fallbackHarness: null },
        condition:
          task.condition && typeof task.condition === 'object'
            ? { op: text(task.condition.op, 16), value: text(task.condition.value, 200) }
            : null,
        joinMode:
          task.kind === 'join' && ['all', 'any', 'quorum'].includes(task.joinMode) ? task.joinMode : null,
        joinCount: clampInt(task.joinCount, 0, 32, 0),
        // 子工作流的模板引用：丢了它，跑完一次再「保存为模板」，
        // 画布上的子工作流节点会变成「没选模板」。
        templateId: task.kind === 'subflow' ? text(task.templateId, 40) : '',
        branch:
          task.branch && typeof task.branch === 'object'
            ? { ref: text(task.branch.ref, 40), matches: task.branch.matches !== false }
            : null,
        when:
          task.when && typeof task.when === 'object'
            ? {
                ref: text(task.when.ref, 40),
                op: text(task.when.op, 16),
                value: text(task.when.value, 200),
                negate: task.when.negate === true,
              }
            : null,
        // 坐标是界面数据，但它决定「用户回来时看到的还是不是那张图」。
        position:
          task.position &&
          Number.isFinite(Number(task.position.x)) &&
          Number.isFinite(Number(task.position.y))
            ? {
                x: clampInt(task.position.x, -100000, 100000, 0),
                y: clampInt(task.position.y, -100000, 100000, 0),
              }
            : null,
        // Phase 1（R3）：保留复合块 params 与 trigger 摘要（有界、脱敏、无 secret）。
        ...(compositeKinds.has(task.kind) && task.params && typeof task.params === 'object'
          ? { params: safeParam(task.params, 0) }
          : {}),
        ...(task.kind === 'switch' && task.switch && typeof task.switch === 'object'
          ? { switch: safeParam(task.switch, 0) }
          : {}),
        ...(task.fanOut && typeof task.fanOut === 'object' ? { fanOut: safeParam(task.fanOut, 0) } : {}),
        ...(task.approval && typeof task.approval === 'object'
          ? { approval: safeParam(task.approval, 0) }
          : {}),
        ...(task.transform && typeof task.transform === 'object'
          ? { transform: safeParam(task.transform, 0) }
          : {}),
        ...(task.kind === 'ask_user' || (task.askUser && typeof task.askUser === 'object')
          ? (() => {
              const spec = normalizeAskUserSpec(
                task.askUser && typeof task.askUser === 'object' ? task.askUser : task,
              );
              return {
                question: spec.question,
                options: spec.options,
                allowMultiple: spec.allowMultiple,
                allowFreeText: spec.allowFreeText,
                recommendedId: spec.recommendedId,
                timeoutMs: spec.timeoutMs,
                onTimeout: spec.onTimeout,
              };
            })()
          : {}),
        ...(task.kind === 'subflow'
          ? {
              ...(task.moduleId ? { moduleId: text(task.moduleId, 40) } : {}),
              ...(task.params && typeof task.params === 'object'
                ? { params: safeParam(task.params, 0) }
                : {}),
            }
          : {}),
        ...(task.kind === 'trigger'
          ? {
              trigger:
                task.trigger && typeof task.trigger === 'object'
                  ? {
                      type: text(task.trigger.type, 20) || 'manual',
                      enabled: task.trigger.enabled === true,
                      schedule: { everySec: clampInt(task.trigger.schedule?.everySec, 60, 604800, 900) },
                      files: {
                        paths: list(task.trigger.files?.paths, 8, 300),
                        debounceSec: clampInt(task.trigger.files?.debounceSec, 0, 300, 30),
                        recursive: task.trigger.files?.recursive !== false,
                      },
                      limits: {
                        minIntervalSec: clampInt(task.trigger.limits?.minIntervalSec, 0, 3600, 60),
                        maxRunsPerHour: clampInt(task.trigger.limits?.maxRunsPerHour, 1, 240, 6),
                      },
                      params: safeParam(task.trigger.params || {}, 0),
                    }
                  : null,
            }
          : {}),
      };
    })
    .filter(Boolean);
  if (!tasks.length) return null;
  return { tasks, nodeMap: sanitizeNodeMap(raw.nodeMap) };
}

/**
 * 恢复记录（A-406）。
 *
 * `state` 是结论而不是过程：`resumed` 表示已经恢复出新的运行，`manual` 表示
 * 停下来等人确认，`nothing` 表示没有可继续的部分，`dropped` 表示用户放弃。
 */
const RECOVERY_STATES = new Set(['resumed', 'manual', 'nothing', 'dropped', 'available', 'failed']);
export function sanitizeRecovery(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = (value, max) => (typeof value === 'string' ? redact(value).slice(0, max) : '');
  const ids = (value, max) =>
    Array.isArray(value)
      ? value
          .filter((item) => typeof item === 'string')
          .slice(0, max)
          .map((item) => redact(item).slice(0, 40))
      : [];
  const counts = raw.counts && typeof raw.counts === 'object' && !Array.isArray(raw.counts) ? {} : null;
  if (counts) {
    let count = 0;
    for (const [key, value] of Object.entries(raw.counts)) {
      if (count >= 6) break;
      if (DANGEROUS_KEYS.has(key) || !Number.isFinite(Number(value))) continue;
      setOwn(counts, redact(key).slice(0, 16), Number(value));
      count += 1;
    }
  }
  return {
    state: RECOVERY_STATES.has(raw.state) ? raw.state : 'manual',
    reason: text(raw.reason, 300),
    reasonCode: text(raw.reasonCode, 60),
    reasonParams: sanitizeParams(raw.reasonParams),
    at: text(raw.at, 40),
    attempt: clampInt(raw.attempt, 0, 20, 0),
    childRunId: text(raw.childRunId, 40),
    fromRunId: text(raw.fromRunId, 40),
    blocked: ids(raw.blocked, 12),
    rerun: ids(raw.rerun, 32),
    reused: ids(raw.reused, 32),
    forced: raw.forced === true,
    counts,
  };
}

export function sanitizeApprovals(raw, { terminal = false } = {}) {
  const list = Array.isArray(raw) ? raw.slice(0, 8) : [];
  const text = (value, max) => (typeof value === 'string' ? redact(value).slice(0, max) : '');
  const statuses = ['pending', 'approved', 'rejected', 'expired', 'cancelled', 'orphaned'];
  const decisions = [
    'approved',
    'rejected',
    'timeout_cancel',
    'timeout_complete',
    'cancelled',
    'orphan_interrupted',
  ];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || typeof item.nodeId !== 'string' || !item.nodeId) continue;
    let status = statuses.includes(item.status) ? item.status : 'pending';
    let decision = decisions.includes(item.decision) ? item.decision : '';
    let decidedBy = ['local-user', 'timeout', 'system', 'orphan'].includes(item.decidedBy)
      ? item.decidedBy
      : '';
    if (terminal && status === 'pending') {
      status = 'orphaned';
      decision = 'orphan_interrupted';
      decidedBy = 'orphan';
    }
    out.push({
      nodeId: text(item.nodeId, 40),
      when: item.when === 'after' ? 'after' : 'before',
      prompt: text(item.prompt, 200),
      status,
      requestedAt: text(item.requestedAt, 40),
      expiresAt: text(item.expiresAt, 40),
      timeoutMs: clampInt(item.timeoutMs, 60000, 604800000, 1800000),
      timeoutAction: item.timeoutAction === 'complete' ? 'complete' : 'cancel',
      decision,
      note: text(item.note, 200),
      decidedAt: text(item.decidedAt, 40),
      decidedBy,
    });
  }
  return out;
}

function sanitizeAskUserAnswerValue(
  raw,
  { text = (v, max) => (typeof v === 'string' ? redact(v).slice(0, max) : '') } = {},
) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const selected = (Array.isArray(raw.selected) ? raw.selected : [])
    .filter((item) => typeof item === 'string' && item)
    .slice(0, 6)
    .map((item) => item.slice(0, 24));
  const freeText = text(raw.freeText, 2000);
  return {
    selected: [...new Set(selected)],
    freeText,
    text: text(raw.text || '', 2400),
    at: text(raw.at, 40),
    by: ['local-user', 'timeout', 'system', 'orphan'].includes(raw.by) ? raw.by : 'local-user',
  };
}

export function sanitizeAskUsers(raw, { terminal = false } = {}) {
  const list = Array.isArray(raw) ? raw.slice(0, 6) : [];
  const text = (value, max) => (typeof value === 'string' ? redact(value).slice(0, max) : '');
  const statuses = ['pending', 'answered', 'cancelled', 'expired', 'orphaned'];
  const decisions = ['answered', 'cancelled', 'timeout_cancel', 'orphan_interrupted'];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || typeof item.nodeId !== 'string' || !item.nodeId) continue;
    let status = statuses.includes(item.status) ? item.status : 'pending';
    let decision = decisions.includes(item.decision) ? item.decision : '';
    let answeredBy = ['local-user', 'timeout', 'system', 'orphan'].includes(item.answeredBy)
      ? item.answeredBy
      : '';
    if (terminal && status === 'pending') {
      status = 'orphaned';
      decision = 'orphan_interrupted';
      answeredBy = 'orphan';
    }
    const spec = normalizeAskUserSpec({
      question: item.question,
      options: item.options,
      allowMultiple: item.allowMultiple,
      allowFreeText: item.allowFreeText,
      recommendedId: item.recommendedId,
      timeoutMs: item.timeoutMs,
      onTimeout: item.onTimeout,
    });
    const answer = status === 'answered' ? sanitizeAskUserAnswerValue(item.answer, { text }) : null;
    out.push({
      nodeId: text(item.nodeId, 40),
      question: spec.question,
      options: spec.options.map((option) => ({
        id: option.id,
        label: option.label,
        ...(option.description ? { description: option.description } : {}),
      })),
      allowMultiple: spec.allowMultiple,
      allowFreeText: spec.allowFreeText,
      recommendedId: spec.recommendedId,
      status,
      requestedAt: text(item.requestedAt, 40),
      expiresAt: text(item.expiresAt, 40),
      timeoutMs: spec.timeoutMs,
      onTimeout: spec.onTimeout,
      decision,
      answer,
      answeredAt: text(item.answeredAt, 40),
      answeredBy,
      reminderCount: clampInt(item.reminderCount, 0, 20, 0),
    });
  }
  return out;
}

export function clearOrphanApprovals(run) {
  if (!run || typeof run !== 'object') return false;
  let changed = false;
  if (Array.isArray(run.approvals)) {
    for (const item of run.approvals) {
      if (item && item.status === 'pending') {
        item.status = 'orphaned';
        item.decision = 'orphan_interrupted';
        item.decidedBy = 'orphan';
        item.decidedAt = item.decidedAt || '';
        changed = true;
      }
    }
  }
  if (run.graph && Array.isArray(run.graph.tasks)) {
    for (const task of run.graph.tasks) {
      if (task && task.approvalState === 'pending') {
        task.approvalState = 'orphaned';
        changed = true;
      }
      if (task && task.askUserState === 'pending') {
        task.askUserState = 'orphaned';
        changed = true;
      }
    }
  }
  if (Array.isArray(run.askUsers)) {
    for (const item of run.askUsers) {
      if (item && item.status === 'pending') {
        item.status = 'orphaned';
        item.decision = 'orphan_interrupted';
        item.answeredBy = 'orphan';
        item.answeredAt = item.answeredAt || '';
        changed = true;
      }
    }
  }
  return changed;
}

export function sanitizeTaskGraph(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = (value, max) => (typeof value === 'string' ? redact(value).slice(0, max) : '');
  const list = (value, maxItems, maxLength) =>
    Array.isArray(value)
      ? value
          .filter((item) => typeof item === 'string')
          .slice(0, maxItems)
          .map((item) => redact(item).slice(0, maxLength))
      : [];
  // 体积纪律：这个快照会随每次 `updateStep` 进入 `publicRun`，由 SSE 推给界面。
  // 32 个任务 × 12 个
  // 产物路径能让单次事件涨到百 KB 量级，推送会明显变卡。任务图是索引，
  // 不是内容仓库：保留前 16 个任务、每个任务 6 个产物，够解释「怎么拆的」。
  const rawTasks = Array.isArray(raw.tasks) ? raw.tasks : [];
  // 上限与 task-graph 的硬上限一致（32）：模板编辑器允许 32 个节点，
  // 这里截到 16 会让 17..32 号任务在落盘后消失，续跑时被判图被截断。
  const tasks = rawTasks
    .slice(0, 32)
    .map((task) => {
      if (!task || typeof task !== 'object' || typeof task.id !== 'string') return null;
      return {
        id: text(task.id, 40),
        title: text(task.title, 80),
        // 保留任务描述：人工接管、续跑与事后排查都要知道「这一步本来要做什么」。
        // 600 字不够：续跑直接拿它当执行指令，砍在中途等于换了个任务。
        description: text(task.description, 1200),
        status: text(task.status, 20),
        assignedHarness: text(task.assignedHarness, 40),
        // 32 个节点时一个节点最多可能有 31 条依赖；截到 8 会让续跑图
        // 少边，任务在错误的时机开跑。
        dependencies: list(task.dependencies, 32, 40),
        attempts: clampInt(task.attempts, 0, 100, 0),
        // 续跑会用到的执行策略。旧版只存「展示字段」，于是续跑时 reviewer 恒为空，
        // 复核被静默跳过——正是 O-207 一直在消除的那种静默。
        reviewer: text(task.reviewer, 40),
        reviewPolicy:
          task.reviewPolicy && typeof task.reviewPolicy === 'object'
            ? {
                maxRevisions: clampInt(task.reviewPolicy.maxRevisions, 0, 8, 0),
                independence: normalizeReviewIndependence(task.reviewPolicy.independence),
              }
            : { maxRevisions: 0, independence: normalizeReviewIndependence() },
        retryPolicy:
          task.retryPolicy && typeof task.retryPolicy === 'object'
            ? {
                maxAttempts: clampInt(task.retryPolicy.maxAttempts, 1, 5, 2),
                fallbackHarness: text(task.retryPolicy.fallbackHarness, 40) || null,
              }
            : null,
        requires: list(task.requires, 9, 20),
        expectedOutput: list(task.expectedOutput, 16, 200),
        // 来源追踪：落盘保留，界面才能答「这个文件是谁写的、是不是共享的」。
        provenance: sanitizeProvenanceShape(task.provenance),
        needsHuman: task.needsHuman === true,
        // 派生字段：界面要判断「这一步成没成」时不必再对状态枚举做映射。
        ok: task.status === 'COMPLETED',
        error: text(task.error, 200),
        artifacts: list(task.artifacts, 6, 200),
        // 与别人共享的文件（O-212）：不加这一项，`classifyArtifacts` 的结果
        // 只写不读，用户事后完全看不到「这个文件可能是别人写的」。
        sharedArtifacts: list(
          (Array.isArray(task.artifactsShared) ? task.artifactsShared : [])
            .filter((item) => item && typeof item.path === 'string')
            .map((item) => item.path),
          6,
          200,
        ),
        // 只存路径的话，「和谁共享」就丢了：界面能标「共享」，却回答不了
        // 「那是谁写的」。两个字段并存：路径给列表用，对象给追溯用。
        artifactsShared: Array.isArray(task.artifactsShared)
          ? task.artifactsShared
              .filter((item) => item && typeof item.path === 'string')
              .slice(0, 6)
              .map((item) => ({
                path: redact(item.path).slice(0, 200),
                owner: typeof item.owner === 'string' ? redact(item.owner).slice(0, 40) : '',
              }))
          : [],
        reviews: sanitizeReviewHistory(task.reviews),
        // 失败历史有界持久化（最多 8 条，error/reason 脱敏截断）。
        history: sanitizeTaskHistory(task.history),
        // 可选任务类型（安全词清洗；缺省由评分引擎回退 requires[0]/domain/未标注）。
        ...(typeof task.taskType === 'string' && task.taskType.trim()
          ? { taskType: redact(task.taskType.trim()).slice(0, 40) }
          : {}),
        // 批次 6A：任务级上下文预算覆盖（有界；旧任务没有该字段）。
        ...(Number.isFinite(Number(task.contextBudgetChars)) && Number(task.contextBudgetChars) >= 1_000
          ? { contextBudgetChars: Math.min(400_000, Math.floor(Number(task.contextBudgetChars))) }
          : {}),
        // 批次 7：隔离判定声明 + 任务工作区记录（公开安全形状，无绝对 dir）。
        ...(typeof task.writesFiles === 'boolean' ? { writesFiles: task.writesFiles === true } : {}),
        ...(typeof task.kind === 'string' && /^[a-z][a-z0-9_-]{0,19}$/i.test(task.kind.trim())
          ? { kind: text(task.kind, 20).toLowerCase() }
          : {}),
        ...(typeof task.role === 'string' && /^[a-z][a-z0-9_-]{0,19}$/i.test(task.role.trim())
          ? { role: text(task.role, 20).toLowerCase() }
          : {}),
        ...(typeof task.riskLevel === 'string' && /^(low|medium|high)$/i.test(task.riskLevel.trim())
          ? { riskLevel: text(task.riskLevel, 12).toLowerCase() }
          : {}),
        workspace: sanitizeTaskWorkspace(task.workspace),
        assignmentReasons: list(task.assignmentReasons, 4, 120),
        // 批次 8A：有界派活审计（最多 32 条；只含 ID/代码/计数/有界分数，不含正文）。
        assignmentAudit: sanitizeAssignmentAudit(task.assignmentAudit),
        outputDigest: redact(text(task.output ?? task.outputDigest ?? '', 240)).slice(0, 120),
        // 条件执行（A-404）：续跑与重跑都要沿用条件；跳过状态要让界面
        // 把「跳过了」和「做完了」分开显示。
        when:
          task.when && typeof task.when === 'object'
            ? {
                ref: text(task.when.ref, 40),
                op: text(task.when.op, 16),
                value: text(task.when.value, 200),
                negate: task.when.negate === true,
                ...(task.when.field ? { field: text(task.when.field, 40) } : {}),
                ...(Array.isArray(task.when.cases)
                  ? {
                      cases: task.when.cases
                        .slice(0, 8)
                        .filter((item) => item && typeof item === 'object')
                        .map((item) => ({ op: text(item.op, 16), value: text(item.value, 200) })),
                    }
                  : {}),
              }
            : null,
        approval:
          task.approval && typeof task.approval === 'object'
            ? {
                when: task.approval.when === 'after' ? 'after' : 'before',
                prompt: text(task.approval.prompt, 200),
                timeoutMs: clampInt(task.approval.timeoutMs, 60000, 604800000, 1800000),
                onTimeout: task.approval.onTimeout === 'complete' ? 'complete' : 'cancel',
              }
            : null,
        approvalState: ['pending', 'approved', 'rejected', 'expired', 'orphaned'].includes(task.approvalState)
          ? task.approvalState
          : '',
        askUser: task.askUser && typeof task.askUser === 'object' ? normalizeAskUserSpec(task.askUser) : null,
        askUserState: ['pending', 'answered', 'cancelled', 'expired', 'orphaned'].includes(task.askUserState)
          ? task.askUserState
          : '',
        askUserAnswer: sanitizeAskUserAnswerValue(task.askUserAnswer, { text }),
        fanOut:
          task.fanOut && typeof task.fanOut === 'object'
            ? {
                over: text(task.fanOut.over, 40),
                itemVar: /^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(String(task.fanOut.itemVar || ''))
                  ? task.fanOut.itemVar
                  : 'item',
                maxItems: clampInt(task.fanOut.maxItems, 1, 32, 16),
              }
            : null,
        transform:
          task.transform && Array.isArray(task.transform.outputs)
            ? {
                outputs: task.transform.outputs
                  .slice(0, 8)
                  .filter((item) => item && typeof item === 'object')
                  .map((item) => ({ name: text(item.name, 32), template: text(item.template, 500) })),
                writeKnowledge: task.transform.writeKnowledge === true,
              }
            : null,
        // 汇合策略（C04）：不落盘的话，续跑出来的图会退回「都等齐」，
        // any/quorum 的下游明明够数却永远不开始。
        join:
          task.join && (task.join.mode === 'any' || task.join.mode === 'quorum')
            ? {
                mode: task.join.mode,
                count: clampInt(task.join.count, 1, 32, 1),
                ...(task.join.done ? { done: clampInt(task.join.done, 1, 32, 1) } : {}),
              }
            : null,
        // 条件是否求过值：续跑据此判断「跳过/通过」是记录还是未知。
        conditionEvaluated: task.conditionEvaluated === true,
        // 崩溃恢复策略（A-406）：落盘才能让「可安全重跑」的声明跨进程生效。
        recoverySafe: task.recoverySafe === true,
        skipped: task.skipped === true,
      };
    })
    .filter(Boolean);
  const progress =
    raw.progress && typeof raw.progress === 'object' && !Array.isArray(raw.progress) ? {} : null;
  if (progress) {
    let count = 0;
    for (const [key, value] of Object.entries(raw.progress)) {
      if (count >= 8) break;
      if (DANGEROUS_KEYS.has(key) || !Number.isFinite(Number(value))) continue;
      setOwn(progress, redact(key).slice(0, 20), Number(value));
      count += 1;
    }
  }
  return {
    tasks,
    // 设计节点 → 运行时任务的映射（A-404）：验证节点没有自己的任务，
    // 界面靠它把「被验证任务的复核结果」贴回验证节点。
    nodeMap: sanitizeNodeMap(raw.nodeMap),
    // 被裁掉的任务数：界面看到 `truncated` 才知道「这不是全部」，
    // 不会以为主管只拆了 16 步。
    truncated: Math.max(0, rawTasks.length - tasks.length),
    ok: Boolean(raw.ok),
    progress: progress && Object.keys(progress).length ? progress : null,
  };
}

/** 质量报告（O-208 / A-03）：实现抽到 quality-shape.js，这里保留导出兼容旧导入。 */
export { sanitizeQuality };

/**
 * 上下文压缩记录（O-211 第 9 条）。
 *
 * 只留「压了什么、为什么、从多少字到多少字」三件事。`from/to` 是解释压缩
 * 幅度的唯一凭据，缺了这两个数，一条 «summary» 记录说明不了任何问题。
 */
export function sanitizeContextStats(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = (value, max) => (typeof value === 'string' ? redact(value).slice(0, max) : '');
  const actions = Array.isArray(raw.actions)
    ? raw.actions
        .slice(0, 20)
        .map((item) => {
          if (!item || typeof item !== 'object') return null;
          return {
            action: ['summary', 'truncate', 'reference', 'dedupe', 'drop'].includes(item.action)
              ? item.action
              : 'summary',
            source: text(item.source, 40),
            from: clampInt(item.from, 0, 10_000_000, 0),
            to: clampInt(item.to, 0, 10_000_000, 0),
            note: text(item.note, 160),
          };
        })
        .filter(Boolean)
    : [];
  const slice = raw.slice ? sanitizeSliceSummary(raw.slice) : null;
  return {
    budgetChars: clampInt(raw.budgetChars, 0, 1_000_000, 0),
    usedChars: clampInt(raw.usedChars, 0, 1_000_000, 0),
    blocks: clampInt(raw.blocks, 0, 64, 0),
    budgetSource: ['harness', 'settings', 'task', 'default'].includes(raw.budgetSource)
      ? raw.budgetSource
      : 'default',
    actions,
    ...(slice ? { slice } : {}),
  };
}

/** 重试上下文只保留能解释「换了谁」的字段，不接受任意对象。 */
function sanitizeRetry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const text = (value) => (typeof value === 'string' ? redact(value).slice(0, 60) : '');
  return {
    attempt: clampInt(raw.attempt, 1, 16, 1),
    from: text(raw.from),
    fromId: text(raw.fromId),
    to: text(raw.to),
    toId: text(raw.toId),
    reason: text(raw.reason),
  };
}

/** 权限快照：只认这两种模式，其余一律当作「没有记录」。 */
export function sanitizePermission(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    mode: raw.mode === 'full' ? 'full' : 'workspace',
    roots: Array.isArray(raw.roots)
      ? raw.roots
          .filter((value) => typeof value === 'string')
          .slice(0, 8)
          .map((value) => redact(value).slice(0, 300))
      : [],
    source: typeof raw.source === 'string' ? redact(raw.source).slice(0, 20) : 'default',
    acknowledgedAt:
      typeof raw.acknowledgedAt === 'string' && raw.acknowledgedAt
        ? redact(raw.acknowledgedAt).slice(0, 40)
        : null,
  };
}

/** 环境变量授权快照：只保留名字，任何值都进不来。 */
export function sanitizeEnvPolicy(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  const names = (list) =>
    Array.isArray(list)
      ? list
          .filter((name) => typeof name === 'string')
          .slice(0, 32)
          .map((name) => redact(name).slice(0, 80))
      : [];
  let count = 0;
  for (const [id, value] of Object.entries(raw)) {
    if (count >= 12) break;
    if (
      DANGEROUS_KEYS.has(id) ||
      !/^[A-Za-z0-9_-]{1,40}$/.test(id) ||
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value)
    ) {
      continue;
    }
    setOwn(out, id, {
      passthrough: names(value.passthrough),
      blocked: names(value.blocked),
      highPrivilege: names(value.highPrivilege),
    });
    count += 1;
  }
  return out;
}

const rawMetaInt = (value) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.min(Math.floor(number), 1_000_000_000) : 0;
};

/**
 * 展示过滤 / 原始输出留档的结构化标记（P0-1）。旧记录没有这些字段时
 * 由调用方决定是否补默认值：读旧记录保持原形状，新写入才落全量字段。
 */
export function sanitizeStepRawMeta(raw = {}) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    filteredLines: rawMetaInt(source.filteredLines),
    filteredChars: rawMetaInt(source.filteredChars),
    droppedAnswer: source.droppedAnswer === true,
    dropReason: typeof source.dropReason === 'string' ? redact(source.dropReason).slice(0, 60) : '',
    diagnosticsTruncated: rawMetaInt(source.diagnosticsTruncated),
    parserUnknownEvents: rawMetaInt(source.parserUnknownEvents),
    parserNonJsonLines: rawMetaInt(source.parserNonJsonLines),
    rawSaved: source.rawSaved === true,
    rawTruncated: source.rawTruncated === true,
    stderrSaved: source.stderrSaved === true,
    stderrTruncated: source.stderrTruncated === true,
    outputLimitChars: rawMetaInt(source.outputLimitChars),
    outputSpilledChars: rawMetaInt(source.outputSpilledChars),
    outputSpillSaved: source.outputSpillSaved === true,
    outputSpillTruncated: source.outputSpillTruncated === true,
  };
}

/** 旧记录里这组字段一个都没有时返回空对象，保持既有记录形状不变。 */
export function stepRawMetaFields(raw = {}) {
  if (!raw || typeof raw !== 'object') return {};
  if (!STEP_RAW_META_KEYS.some((key) => raw[key] !== undefined)) return {};
  return sanitizeStepRawMeta(raw);
}

function sanitizeStoredStep(step) {
  if (!step || typeof step !== 'object') return null;
  if (typeof step.id !== 'string') return null;
  const legacy = typeof step.status === 'string' ? step.status : '';
  const state = normalizeState(step.state || legacy, STATES.FAILED);
  // 旧记录里 empty 是独立状态。它本质是「失败 + 没有输出」，原因补回去，
  // 黑板和界面才能继续把它说成「无输出」而不是笼统的失败。
  const reason =
    typeof step.reason === 'string' && step.reason
      ? redact(step.reason).slice(0, 40)
      : legacy === 'empty'
        ? 'empty_output'
        : '';
  const text = (value, max) => (typeof value === 'string' ? redact(value).slice(0, max) : '');
  return {
    id: text(step.id, 40),
    harnessId: text(step.harnessId, 40),
    name: text(step.name, 60),
    monogram: text(step.monogram, 2),
    role: sanitizeStepRole(step.role),
    round: clampInt(step.round, 1, MAX_ROUNDS, 1),
    attempt: clampInt(step.attempt, 1, 16, 1),
    label: text(step.label, 60),
    failure: sanitizeFailure(step.failure),
    // 老记录没有 taskId：读成空串，表示「不知道对应哪个任务」，
    // 不能补一个猜出来的 id。
    taskId: text(step.taskId, 40),
    // 老记录没有这个字段。拆解步骤在旧数据里无法识别，只能按交付物读；
    // 它们都是已结束的运行，不会再参与一次收尾判定。
    deliverable: step.deliverable !== false,
    state,
    stateAt: typeof step.stateAt === 'string' ? redact(step.stateAt).slice(0, 40) : null,
    waitingOn: step.waitingOn === 'lane' || step.waitingOn === 'slot' ? step.waitingOn : null,
    startedAt: typeof step.startedAt === 'string' ? redact(step.startedAt).slice(0, 40) : null,
    endedAt: typeof step.endedAt === 'string' ? redact(step.endedAt).slice(0, 40) : null,
    durationMs: Number.isFinite(Number(step.durationMs)) ? Number(step.durationMs) : null,
    exitCode: Number.isFinite(Number(step.exitCode)) ? Number(step.exitCode) : null,
    error: text(step.error, 300),
    // 老会话没有这个字段：读成空串，绝不按「成功」补默认值。
    reason,
    truncated: Boolean(step.truncated),
    stdinMode: Boolean(step.stdinMode),
    output: typeof step.output === 'string' ? redactBoundedText(step.output, DISK_OUTPUT_LIMIT) : '',
    // 思考过程与正文分开存；老记录没有这个字段，读成空串。
    thinking: typeof step.thinking === 'string' ? redactBoundedText(step.thinking, DISK_OUTPUT_LIMIT) : '',
    // 老记录没有这一项：读成 null。不补默认对象，那会把「没记录」说成「压缩过 0 项」。
    context: sanitizeContextStats(step.context),
    // 沙箱结论（A-407）：旧记录没有就是 null，按「没记录」而不是「没隔离」读。
    sandbox: sanitizeSandbox(step.sandbox),
    // 资源上限（A-407）：同上。
    limits: sanitizeLimits(step.limits),
    // P0-1：展示过滤标记与 raw 留档元数据。旧记录没有就不补字段。
    ...stepRawMetaFields(step),
    // 步骤级用量三态（新记录写入；旧记录没有就不补字段，读作未知）。
    ...(step.usage && typeof step.usage === 'object' ? { usage: normalizeStepUsage(step.usage) } : {}),
    // P1-7：重跑关系（旧步骤 supersededBy 指向新尝试，新步骤 retryOf 指向旧步骤）。
    ...(typeof step.retryOf === 'string' && step.retryOf ? { retryOf: text(step.retryOf, 40) } : {}),
    ...(typeof step.supersededBy === 'string' && step.supersededBy
      ? { supersededBy: text(step.supersededBy, 40) }
      : {}),
    ...(step.activity ? { activity: sanitizeActivitySnapshot(step.activity) } : {}),
    // 批次 5：圆桌角色化评审的角色快照与结构化 finding/vote（旧步骤没有就不补）。
    ...(step.roundtableRole && typeof step.roundtableRole === 'object'
      ? (() => {
          const spec = sanitizeRoundtableRoleSpec(step.roundtableRole);
          return spec ? { roundtableRole: spec } : {};
        })()
      : {}),
    ...(Array.isArray(step.roleFindings) ? { roleFindings: sanitizeRoleFindings(step.roleFindings) } : {}),
    ...(typeof step.roleVote === 'string' && step.roleVote
      ? (() => {
          const vote = sanitizeRoleVote(step.roleVote);
          return vote ? { roleVote: vote } : {};
        })()
      : {}),
  };
}
