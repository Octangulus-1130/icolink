/**
 * 运行记录的对外形状（Batch 1 抽离）。
 *
 * `publicRun` 是 HTTP / MCP / 导出共用的唯一边界：这里只做字段投影，不读盘、
 * 不改状态。大段输出仍只走 chunk 事件，不随每次快照重传。
 */

import { summarizeTitle } from '../title.js';
import { buildArtifactIndex } from '../storage/records.js';
import { redactValue, redactBoundedText } from '../redact-value.js';
import { sanitizeQuality } from './quality-shape.js';
import { sanitizeReviewHistory } from '../task-graph/review.js';
import { sanitizeFindingDecisions } from '../task-graph/findings.js';
import { publicAssignmentAuditSummary } from '../task-graph/assignment-audit.js';
import { sanitizeStepRole } from '../roles.js';
import { sanitizeCitationList } from '../citations.js';
import { sanitizeProvenanceShape, sanitizeSourceList } from '../source-shape.js';
import { normalizeStepUsage } from '../usage-normalize.js';
import { normalizeCostMeasure, normalizeMeasure } from '../budget.js';
import { sanitizeTaskHistory } from './task-history.js';
import { sanitizeActivitySnapshot } from '../activity.js';
import { sanitizeRunLineage } from './lineage.js';
import { sanitizeRunFollowup } from './followup-shape.js';
import { sanitizeSteerLog } from './steer-shape.js';
import { sanitizeMergeReport, sanitizeTaskWorkspace, sanitizeWorkspaceIsolation } from './workspace-shape.js';
import {
  sanitizeStoredRelaySegments,
  sanitizeStoredRoundtableRoles,
  sanitizeRoundtableRoleSpec,
  sanitizeRoleFindings,
  sanitizeRoleVote,
} from '../collab-inputs.js';

import { sanitizeForkMeta } from '../thread.js';
const cleanText = (value, max = 400) => (typeof value === 'string' ? redactBoundedText(value, max) : '');
const cleanOptional = (value, max = 40) =>
  typeof value === 'string'
    ? cleanText(value, max)
    : value == null
      ? value
      : redactValue(value, { maxDepth: 4 });

function cleanList(value, maxLength = 300) {
  return Array.isArray(value)
    ? value.filter((item) => typeof item === 'string').map((item) => cleanText(item, maxLength))
    : [];
}

/**
 * 递归脱敏嵌套对象/数组的字符串。
 *
 * 深层不会原样返回：所有深度继续脱敏，超出深度/节点/条数预算用安全占位符
 * 截断；循环引用替换为占位符，保持线性有界。
 */
export function redactDeep(value, depth = 0) {
  return redactValue(value, { startDepth: depth, maxDepth: 48 });
}

function publicCitations(raw) {
  if (!Array.isArray(raw)) return null;
  if (!raw.length) return [];
  return sanitizeCitationList(raw);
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

function publicNodeMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  let count = 0;
  try {
    for (const key of Object.keys(raw)) {
      if (count >= 40) break;
      if (DANGEROUS_KEYS.has(key)) continue;
      const value = raw[key];
      const ids = Array.isArray(value)
        ? value
            .filter((id) => typeof id === 'string')
            .slice(0, 32)
            .map((id) => cleanText(id, 40))
        : [];
      setOwn(out, cleanText(key, 40) || `node-${count + 1}`, ids);
      count += 1;
    }
  } catch {
    return null;
  }
  return out;
}

function publicProgress(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  let count = 0;
  try {
    for (const key of Object.keys(raw)) {
      if (count >= 12) break;
      if (DANGEROUS_KEYS.has(key)) continue;
      const value = Number(raw[key]);
      if (!Number.isFinite(value)) continue;
      setOwn(out, cleanText(key, 20), value);
      count += 1;
    }
  } catch {
    return null;
  }
  return count ? out : null;
}

function publicJoin(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const mode = ['all', 'any', 'quorum'].includes(raw.mode) ? raw.mode : 'all';
  const askedCount = Number(raw.count);
  const count = Number.isFinite(askedCount) ? Math.max(0, Math.min(32, Math.floor(askedCount))) : 0;
  const askedDone = Number(raw.done);
  const done = Number.isFinite(askedDone) ? Math.max(0, Math.min(count || 32, Math.floor(askedDone))) : 0;
  return { mode, count, ...(done > 0 ? { done } : {}) };
}

function publicPermission(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    mode: raw.mode === 'full' ? 'full' : 'workspace',
    roots: Array.isArray(raw.roots)
      ? raw.roots
          .filter((value) => typeof value === 'string')
          .slice(0, 8)
          .map((value) => cleanText(value, 300))
      : [],
    source: typeof raw.source === 'string' ? cleanText(raw.source, 20) || 'default' : 'default',
    acknowledgedAt:
      typeof raw.acknowledgedAt === 'string' && raw.acknowledgedAt ? cleanText(raw.acknowledgedAt, 40) : null,
  };
}

function publicEnvPolicy(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  let count = 0;
  try {
    for (const id of Object.keys(raw)) {
      if (count >= 12) break;
      if (DANGEROUS_KEYS.has(id) || !/^[A-Za-z0-9_-]{1,40}$/.test(id)) continue;
      const value = raw[id];
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const names = (list) =>
        Array.isArray(list)
          ? list
              .filter((name) => typeof name === 'string')
              .slice(0, 32)
              .map((name) => cleanText(name, 80))
          : [];
      setOwn(out, id, {
        passthrough: names(value.passthrough),
        blocked: names(value.blocked),
        highPrivilege: names(value.highPrivilege),
      });
      count += 1;
    }
  } catch {
    return {};
  }
  return out;
}

function publicArtifacts(run) {
  return buildArtifactIndex(run).map((item) => ({
    path: cleanText(item.path, 300),
    taskId: cleanText(item.taskId, 40),
    stepId: cleanText(item.stepId, 40),
    harnessId: cleanText(item.harnessId, 40),
    shared: item.shared === true,
    claimedBy: cleanText(item.claimedBy, 40),
  }));
}

function publicProvenance(raw) {
  return sanitizeProvenanceShape(raw);
}

/** 预算快照对外投影：三态归一，旧版 measured $0 误报按 unknown，未知不写成 0。 */
function publicBudget(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = redactDeep(raw);
  const tokenView = normalizeMeasure(raw.tokens);
  const costView = normalizeCostMeasure(raw.cost, raw.tokens);
  out.tokens = { value: tokenView.value, source: tokenView.source, note: cleanText(tokenView.note, 120) };
  out.cost = { value: costView.value, source: costView.source, note: cleanText(costView.note, 120) };
  if (Array.isArray(raw.usage)) {
    out.usage = raw.usage
      .slice(0, 12)
      .map((row) => {
        if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
        const item = redactDeep(row);
        if (row.key === 'maxCostUsd' && (costView.legacyZeroCost === true || costView.source === 'unknown')) {
          item.used = null;
          item.source = 'unknown';
          item.status = row.limit == null ? 'unset' : 'unknown';
          item.note = cleanText(costView.note || row.note || '', 120);
          item.text = '未知';
        }
        return item;
      })
      .filter(Boolean);
  }
  return out;
}

/**
 * 一条事件的对外投影。
 *
 * @param {object} event
 * @returns {import('../types.js').PublicEvent|null}
 */
// eslint-disable-next-line complexity -- 上下文事件字段按白名单逐项投影，集中一处便于审计。
export function publicEvent(event) {
  if (!event || typeof event !== 'object') return null;
  return {
    seq: Number(event.seq) || 0,
    at: typeof event.at === 'string' ? cleanText(event.at, 40) : '',
    kind: typeof event.kind === 'string' ? cleanText(event.kind, 20) || 'run' : 'run',
    id: typeof event.id === 'string' ? cleanText(event.id, 40) : '',
    name: typeof event.name === 'string' ? cleanText(event.name, 80) : '',
    harnessId: typeof event.harnessId === 'string' ? cleanText(event.harnessId, 40) : '',
    from: typeof event.from === 'string' ? cleanText(event.from, 40) : null,
    state: typeof event.state === 'string' ? cleanText(event.state, 20) : '',
    reason: typeof event.reason === 'string' ? cleanText(event.reason, 200) : '',
    // 被状态机拒绝的回退：只应出现在排查里，正常流程不该有。
    rejected: event.rejected === true,
    attempted: typeof event.attempted === 'string' ? cleanText(event.attempted, 200) : '',
    // 恢复事件（A-406）：原因、第几次、恢复到哪条运行。只在有值时出现，
    // 既有事件的形状保持不变。
    ...(typeof event.detail === 'string' && event.detail ? { detail: cleanText(event.detail, 300) } : {}),
    ...(Number(event.attempt) > 0 ? { attempt: Number(event.attempt) } : {}),
    ...(typeof event.childRunId === 'string' && event.childRunId
      ? { childRunId: cleanText(event.childRunId, 40) }
      : {}),
    // 批次 6A：代码/ID/计数类事件字段（只保留结构化短值，不接收正文）。
    ...(typeof event.code === 'string' && event.code ? { code: cleanText(event.code, 48) } : {}),
    ...(typeof event.taskId === 'string' && event.taskId ? { taskId: cleanText(event.taskId, 40) } : {}),
    ...(typeof event.role === 'string' && event.role ? { role: cleanText(event.role, 24) } : {}),
    ...(Number.isFinite(Number(event.round)) && Number(event.round) > 0
      ? { round: Math.min(999, Math.floor(Number(event.round))) }
      : {}),
    ...(Number.isFinite(Number(event.count)) && event.count !== null && event.count !== undefined
      ? { count: Math.max(0, Math.min(1_000_000, Math.floor(Number(event.count)))) }
      : {}),
    ...(typeof event.findingId === 'string' && event.findingId
      ? { findingId: cleanText(event.findingId, 40) }
      : {}),
    ...(typeof event.status === 'string' && event.status ? { status: cleanText(event.status, 24) } : {}),
    ...(typeof event.fromStatus === 'string' && event.fromStatus
      ? { fromStatus: cleanText(event.fromStatus, 24) }
      : {}),
    ...(typeof event.action === 'string' && event.action ? { action: cleanText(event.action, 24) } : {}),
    ...(typeof event.category === 'string' && event.category
      ? { category: cleanText(event.category, 24) }
      : {}),
    ...(typeof event.severity === 'string' && event.severity
      ? { severity: cleanText(event.severity, 12) }
      : {}),
    ...(Number.isFinite(Number(event.revision)) && event.revision !== null && event.revision !== undefined
      ? { revision: Math.max(0, Math.min(999, Math.floor(Number(event.revision)))) }
      : {}),
    // 批次 6B：受控插话只记代码/ID/字符数，绝不写入插话正文。
    ...(typeof event.steerId === 'string' && event.steerId ? { steerId: cleanText(event.steerId, 40) } : {}),
    ...(typeof event.stepId === 'string' && event.stepId ? { stepId: cleanText(event.stepId, 40) } : {}),
    ...(Number.isFinite(Number(event.chars)) && event.chars !== null && event.chars !== undefined
      ? { chars: Math.max(0, Math.min(1_000_000, Math.floor(Number(event.chars)))) }
      : {}),
    // 批次 8A：派活探索标记与代码（只布尔/短代码，不含正文）。
    ...(typeof event.exploration === 'boolean' ? { exploration: event.exploration === true } : {}),
    ...(typeof event.reasonCode === 'string' && event.reasonCode
      ? { reasonCode: cleanText(event.reasonCode, 40) }
      : {}),
  };
}

// eslint-disable-next-line complexity -- 只读输出投影
function publicStep(step) {
  if (!step) return null;
  return {
    id: cleanText(step.id, 40),
    harnessId: cleanText(step.harnessId, 40),
    name: cleanText(step.name, 80),
    monogram: cleanText(step.monogram, 4),
    role: sanitizeStepRole(step.role),
    round: Number.isFinite(Number(step.round)) ? Number(step.round) : null,
    // 汇总可能换人重试，第几次得让前端看得见：不然并排几张「汇总」卡片
    // 分不出谁先谁后，排查时也没有序号可对。
    attempt: Number(step.attempt) || 1,
    label: cleanText(step.label, 120),
    // 失败分类：{ kind, reason, retryable }。取消与成功时为 null。
    failure: step.failure
      ? {
          kind: cleanText(step.failure.kind, 40),
          reason: cleanText(step.failure.reason, 300),
          retryable: step.failure.retryable === true,
        }
      : null,
    // 这一步对应任务图的哪个任务。空串表示广播/接力这类没有图的任务。
    taskId: typeof step.taskId === 'string' ? cleanText(step.taskId, 40) : '',
    // P1-7：重跑尝试指向被替代的旧步骤（旧步骤已被公开快照过滤掉）。
    ...(typeof step.retryOf === 'string' && step.retryOf ? { retryOf: cleanText(step.retryOf, 40) } : {}),
    // false 表示这一步是排产（主管的拆解），不是交付物。界面可以照常显示，
    // 但「这次任务有没有结果」不能把它算进分母。
    deliverable: step.deliverable !== false,
    // 统一状态。前端只认这一个字段，不再猜 ok / empty / failed 的差别。
    state: cleanText(step.state, 20),
    // 最后一次状态变化的时间。界面上的「最后更新」读它，不读输出流的写入时间。
    stateAt: typeof step.stateAt === 'string' ? cleanText(step.stateAt, 40) : null,
    // 排队时在等什么：lane=同一 Harness 的闸门，slot=全局并发槽。
    // 这不是新状态，只是把「排队」拆开说清楚，避免用户以为卡死了。
    waitingOn: ['lane', 'slot'].includes(step.waitingOn) ? step.waitingOn : null,
    startedAt: typeof step.startedAt === 'string' ? cleanText(step.startedAt, 40) : null,
    endedAt: typeof step.endedAt === 'string' ? cleanText(step.endedAt, 40) : null,
    durationMs: Number.isFinite(Number(step.durationMs)) ? Number(step.durationMs) : null,
    exitCode: Number.isFinite(Number(step.exitCode)) ? Number(step.exitCode) : null,
    // 错误原文可能回显命令、路径或凭据：统一脱敏并限长后再公开。
    error: cleanText(step.error, 2000),
    // 结构化退出原因：前端要做判断时读它，不要去匹配 error 里的中文句子。
    reason: typeof step.reason === 'string' ? cleanText(step.reason, 120) : '',
    truncated: Boolean(step.truncated),
    stdinMode: Boolean(step.stdinMode),
    // P0-1 / P0-2：展示过滤丢弃标记与原始输出留档元数据（旧记录按默认读）。
    filteredLines: Number.isFinite(Number(step.filteredLines))
      ? Math.max(0, Math.floor(Number(step.filteredLines)))
      : 0,
    filteredChars: Number.isFinite(Number(step.filteredChars))
      ? Math.max(0, Math.floor(Number(step.filteredChars)))
      : 0,
    droppedAnswer: step.droppedAnswer === true,
    dropReason: cleanText(step.dropReason, 60),
    diagnosticsTruncated: Number.isFinite(Number(step.diagnosticsTruncated))
      ? Math.max(0, Math.floor(Number(step.diagnosticsTruncated)))
      : 0,
    // P1-5：结构化解析降级计数（未知 JSON 事件 / 非 JSON 行）。
    parserUnknownEvents: Number.isFinite(Number(step.parserUnknownEvents))
      ? Math.max(0, Math.floor(Number(step.parserUnknownEvents)))
      : 0,
    parserNonJsonLines: Number.isFinite(Number(step.parserNonJsonLines))
      ? Math.max(0, Math.floor(Number(step.parserNonJsonLines)))
      : 0,
    rawAvailable: step.rawSaved === true,
    rawTruncated: step.rawTruncated === true,
    stderrAvailable: step.stderrSaved === true,
    stderrTruncated: step.stderrTruncated === true,
    // P2-5：展示软上限触发与溢出落盘状态（不携带溢出正文）。
    outputLimitChars: Number.isFinite(Number(step.outputLimitChars))
      ? Math.max(0, Math.floor(Number(step.outputLimitChars)))
      : 0,
    outputSpilledChars: Number.isFinite(Number(step.outputSpilledChars))
      ? Math.max(0, Math.floor(Number(step.outputSpilledChars)))
      : 0,
    outputSpillSaved: step.outputSpillSaved === true,
    outputSpillTruncated: step.outputSpillTruncated === true,
    outputLength: typeof step.output === 'string' ? step.output.length : 0,
    // 思考过程的长度（和正文分开存）：界面用它判断折叠块要不要出现，
    // 完整内容走 chunk 事件 / getRun 的 thinkingOutputs，不随每次快照重传。
    thinkingLength: typeof step.thinking === 'string' ? step.thinking.length : 0,
    // 这一步的上下文压缩记录（O-211）。null 表示没有注入材料，不是「没压缩」。
    context: step.context ? redactDeep(step.context) : null,
    // 步骤级用量三态（旧记录没有该字段时不凭空补）。
    ...(step.usage && typeof step.usage === 'object' ? { usage: normalizeStepUsage(step.usage) } : {}),
    // 这一次 spawn 是否被资源上限包住（A-407）。汇总是另一次真实调用，
    // 不把它带上，「汇总有没有被限住」就只能靠读代码回答。
    limits: step.limits ? redactDeep(step.limits) : null,
    ...(step.activity ? { activity: sanitizeActivitySnapshot(step.activity) } : {}),
    // 批次 5：圆桌角色化评审（旧步骤没有这些字段时不补，保持旧形状）。
    ...(step.roundtableRole
      ? (() => {
          const spec = sanitizeRoundtableRoleSpec(step.roundtableRole);
          return spec ? { roundtableRole: spec } : {};
        })()
      : {}),
    ...(Array.isArray(step.roleFindings) ? { roleFindings: sanitizeRoleFindings(step.roleFindings) } : {}),
    ...(typeof step.roleVote === 'string' && sanitizeRoleVote(step.roleVote)
      ? { roleVote: sanitizeRoleVote(step.roleVote) }
      : {}),
  };
}

/**
 * 对外快照永不携带大段输出，输出只走 chunk 事件，避免每次更新都重传。
 *
 * @param {import('../types.js').RunRecord|null} run
 * @returns {import('../types.js').PublicRun|null}
 */
// eslint-disable-next-line complexity -- 公开运行投影按白名单逐项清理
export function publicRun(run) {
  if (!run) return null;
  const lineage = sanitizeRunLineage(run, { legacyGraphVersion: null });
  return {
    id: cleanText(run.id, 60),
    // 运行种类（C-02）：`trial` 为真实 Harness 试运行，不进正式统计。
    kind: run.kind === 'trial' ? 'trial' : 'run',
    trial: run.kind === 'trial',
    // Phase 1：草稿/确认/来源（旧记录为 null / user）
    draftId: lineage.draftId,
    draftRevision: lineage.draftRevision,
    confirmedBy: lineage.confirmedBy,
    confirmedAt: lineage.confirmedAt,
    confirmedHash: lineage.confirmedHash,
    graphVersion: lineage.graphVersion,
    origin: redactDeep(lineage.origin),
    ...(lineage.automation ? { automation: redactDeep(lineage.automation) } : {}),
    // 同一话题的多轮对话：threadId 串起每一轮，turn 从 1 递增，continuedFrom
    // 指回上一轮。旧快照 / 摘要没有这两个字段时按「独立话题的第 1 轮」投影。
    threadId:
      typeof run.threadId === 'string' && run.threadId ? cleanText(run.threadId, 60) : cleanText(run.id, 60),
    turn: Number.isInteger(Number(run.turn)) && Number(run.turn) > 0 ? Number(run.turn) : 1,
    forkedFrom: sanitizeForkMeta(run.forkedFrom),
    continuedFrom:
      typeof run.continuedFrom === 'string' && run.continuedFrom ? cleanText(run.continuedFrom, 40) : null,
    prompt: cleanText(run.prompt, 20000),
    projectId: cleanText(run.projectId, 40),
    // 工作流溯源（C-03）：普通运行 / 旧记录为空串与 null，不伪装成某个模板。
    workflowId: cleanText(run.workflowId, 40),
    workflowName: cleanText(run.workflowName, 60),
    workflowVersion:
      Number.isInteger(Number(run.workflowVersion)) && Number(run.workflowVersion) > 0
        ? Number(run.workflowVersion)
        : null,
    workflowFingerprint: cleanText(run.workflowFingerprint, 64),
    workflow: run.workflow ? redactDeep(run.workflow) : null,
    workflowSnapshot: run.workflowSnapshot ? redactDeep(run.workflowSnapshot) : null,
    userDecision: run.userDecision ? redactDeep(run.userDecision) : null,
    findingDecisions: sanitizeFindingDecisions(run.findingDecisions),
    decisionGate: run.decisionGate ? redactDeep(run.decisionGate) : null,
    approvals: Array.isArray(run.approvals) ? redactDeep(run.approvals) : [],
    askUsers: Array.isArray(run.askUsers) ? redactDeep(run.askUsers) : [],
    followup: sanitizeRunFollowup(run.followup),
    steerLog: sanitizeSteerLog(run.steerLog),
    reworkRunId:
      typeof run.reworkRunId === 'string' && run.reworkRunId ? cleanText(run.reworkRunId, 40) : null,
    // 侧栏「最近」显示的是这句概括，不是原句。放在快照里算而不是落盘：
    // 规则改了之后，已有的历史记录下次读取就跟着变，不用做数据迁移。
    title: cleanText(summarizeTitle(run.prompt), 200),
    mode: cleanText(run.mode, 20),
    simpleRun: run.simpleRun === true,
    ...(Array.isArray(run.relaySegments) && run.relaySegments.length
      ? { relaySegments: sanitizeStoredRelaySegments(run.relaySegments) }
      : {}),
    ...(Array.isArray(run.roundtableRoles) && run.roundtableRoles.length
      ? { roundtableRoles: sanitizeStoredRoundtableRoles(run.roundtableRoles) }
      : {}),
    // 血缘（P-302）：这次是从哪次运行续下来的、复用了什么。
    // 没有血缘时是 null / 空数组，不补一个假的「自己」。
    parentRunId:
      typeof run.parentRunId === 'string' && run.parentRunId ? cleanText(run.parentRunId, 40) : null,
    resumedFrom: run.resumedFrom ? redactDeep(run.resumedFrom) : null,
    // 分支（P-303）：从哪次运行分出来、改了哪些参数。原运行只读，
    // 分支的成果与它彻底分开，只靠这两个字段指回去。
    branchOf: run.branchOf ? redactDeep(run.branchOf) : null,
    cwd: cleanText(run.cwd, 400),
    // 工作空间归属：显式空串表示无归属会话；旧记录缺字段时回退到 cwd。
    workspace: cleanText(typeof run.workspace === 'string' ? run.workspace : run.cwd || '', 400),
    // 会话级归档时间（话题内各轮共享），null 表示未归档。
    archivedAt: typeof run.archivedAt === 'string' && run.archivedAt ? cleanText(run.archivedAt, 40) : null,
    harnessIds: Array.isArray(run.harnessIds) ? cleanList(run.harnessIds, 40) : [],
    state: cleanText(run.state, 20),
    // 只有跑完（COMPLETED）才有意义：ok 还是 partial。失败原因另见 failures。
    outcome: typeof run.outcome === 'string' ? cleanText(run.outcome, 20) || null : null,
    note: cleanText(run.note, 4000),
    // 运行说明的结构化片段（A-10 收尾）：界面按当前语言拼句用。
    noteParts: Array.isArray(run.noteParts) ? redactDeep(run.noteParts) : [],
    cancelled: Boolean(run.cancelled),
    rounds:
      typeof run.rounds === 'number' && Number.isFinite(run.rounds) ? run.rounds : cleanOptional(run.rounds),
    synthesize: Boolean(run.synthesize),
    synthesizerId: typeof run.synthesizerId === 'string' ? cleanText(run.synthesizerId, 40) : null,
    timeoutMs:
      typeof run.timeoutMs === 'number' && Number.isFinite(run.timeoutMs)
        ? run.timeoutMs
        : cleanOptional(run.timeoutMs),
    // 预算用量（O-210）。历史记录里没有这一项时是 null，表示「这次没有记录」，
    // 不等于「没有超预算」。
    budget: publicBudget(run.budget),
    // 规划失败后的处置方式（O-202）。老记录没有这一项时按 stop 读：
    // 现在默认就是停止，历史行为不该反过来影响新的判断。
    planFallback: run.planFallback === 'broadcast' ? 'broadcast' : 'stop',
    // 批次 7：工作区隔离（默认 shared）与合并报告（无记录为 null）。
    workspaceIsolation: sanitizeWorkspaceIsolation(run.workspaceIsolation),
    mergeReport: sanitizeMergeReport(run.mergeReport),
    // 任务图与质量报告（O-201/O-208）。老记录没有这两项时是 null，
    // 表示「这次没有记录」，不是「一切正常」。
    graph: publicGraph(run.graph),
    // 恢复结论要给界面看：是「已恢复」「等人确认」还是「放弃了」。
    recovery: run.recovery ? redactDeep({ ...run.recovery }) : null,
    // 产物索引：界面要答「这次产出了哪些文件、归谁」。条数由任务数决定，
    // 最多几十条，跟着 run 一起下发比再开一个接口简单。
    artifacts: publicArtifacts(run),
    // 输入材料与结论引用（A-408）。所有对外出口都走 publicRun，漏了这两项
    // 的后果不是「少个字段」：前端拿不到清单 → 「材料」按钮永远隐藏、
    // 按份拉正文的入口在界面上不可达，验收里「用户可以查看」整条不成立。
    materials: Array.isArray(run.materials) ? redactDeep(run.materials) : null,
    citations: publicCitations(run.citations),
    // 跨项目数据流向与依赖（A-409）。所有对外出口都走 publicRun：不投影
    // 这两项，HTTP 客户端就永远看不到「这次读了谁的数据、等了谁」。
    // 只给引用与**路径条数**，不回传绝对路径——publicRun 同时是成果导出的
    // 入口，绝对路径会跟着导出的包一起离开这台机器。
    crossProject: Array.isArray(run.crossProject)
      ? run.crossProject
          .filter((item) => item && typeof item === 'object' && !Array.isArray(item))
          .slice(0, 8)
          .map((item) => ({
            shareId: cleanText(item.shareId, 40),
            fromProjectId: cleanText(item.fromProjectId, 40),
            toProjectId: cleanText(item.toProjectId, 40),
            fingerprint: cleanText(item.fingerprint, 60),
            mode: 'read',
            at: cleanText(item.at, 40),
            pathCount: Array.isArray(item.paths) ? item.paths.length : 0,
          }))
      : null,
    dependsOn: Array.isArray(run.dependsOn) ? redactDeep(run.dependsOn) : null,
    quality: sanitizeQuality(run.quality),
    sources: sanitizeSourceList(run.sources),
    createdAt: cleanOptional(run.createdAt),
    startedAt: cleanOptional(run.startedAt),
    endedAt: cleanOptional(run.endedAt),
    // 最后一次状态变化。界面用它回答「这条记录是什么时候停下来的」。
    updatedAt: cleanOptional(run.updatedAt || run.createdAt),
    // 这次运行当时用的是哪一档权限、带了哪些环境变量名。审计用：HTTP/CLI
    // 客户端读到的就是当时的事实；值从不落盘，所以这里也不会有任何密钥。
    permission: publicPermission(run.permission),
    envPolicy: publicEnvPolicy(run.envPolicy),
    // 单个 Agent 的失败与整个任务失败是两件事：前者收进 failures，
    // 后者由 state=FAILED 表达。前端不该再把所有 step 失败都算成任务失败。
    failures: Array.isArray(run.failures) ? run.failures.map((item) => redactDeep({ ...item })) : [],
    // 只带最近 24 条：够界面画出「谁失败了、换谁重试」，又不至于每次快照重传全程。
    events: Array.isArray(run.events) ? run.events.slice(-24).map(publicEvent).filter(Boolean) : [],
    // C3：事件按需落盘状态（null=跟随全局设置，true/false=本运行显式状态）。
    persistEvents: typeof run.persistEvents === 'boolean' ? run.persistEvents : null,
    // 正在重试时的上下文：第几次、从谁换到谁。失败重试结束后保留最后一次，
    // 让人能解释「为什么最终答案是另一个 Harness 给的」。
    retry: run.retry ? redactDeep({ ...run.retry }) : null,
    // P1-7：被重跑替代的旧尝试只保留在记录里，对外快照只显示最新尝试。
    steps: Array.isArray(run.steps) ? run.steps.filter((step) => !step?.supersededBy).map(publicStep) : [],
    synthesis: publicStep(run.synthesis),
  };
}

function publicReviewsOf(raw) {
  // 公开形状也过一遍复核清洗：即使调用方传入未清洗记录，也不外泄原文/凭据。
  return sanitizeReviewHistory(raw)
    .map((review) => {
      // 公开形状不暴露 raw 与每次复核的 outputDigest：落盘记录仍保留（已脱敏），
      // 界面只需要身份、策略、状态、原因与结构化结论。
      const { raw: _raw, outputDigest: _digest, ...rest } = review;
      return rest;
    })
    .filter(Boolean);
}

/* eslint-disable complexity -- 公共运行投影按白名单逐字段清洗。 */
function publicGraph(graph) {
  if (!graph || typeof graph !== 'object' || !Array.isArray(graph.tasks)) return null;
  return {
    // 严格白名单：不展开原始 graph 的任意字段（nodeMap/progress 都单独清洗）。
    tasks: graph.tasks.map((task) => ({
      id: cleanText(task?.id, 40),
      title: cleanText(task?.title, 80),
      description: cleanText(task?.description, 200),
      status: cleanText(task?.status, 20),
      ok: task?.ok === true,
      assignedHarness: cleanText(task?.assignedHarness, 60),
      dependencies: cleanList(task?.dependencies, 40),
      // 汇合策略跟着图一起下发：界面上「这个任务在等几条分支、够几条就开跑」
      // 只能从这一项读，不能靠依赖条数猜（any 与 quorum 的依赖是同一组边）。
      join: publicJoin(task?.join),
      attempts: Number.isFinite(Number(task?.attempts)) ? Number(task.attempts) : 0,
      needsHuman: task?.needsHuman === true,
      error: cleanText(task?.error, 400),
      artifacts: cleanList(task?.artifacts, 300),
      provenance: publicProvenance(task?.provenance),
      sharedArtifacts: cleanList(task?.sharedArtifacts, 300),
      artifactsShared: Array.isArray(task?.artifactsShared)
        ? task.artifactsShared
            .filter((item) => item && typeof item === 'object')
            .slice(0, 16)
            .map((item) => ({
              path: cleanText(item.path, 300),
              owner: cleanText(item.owner, 40),
            }))
        : [],
      reviews: publicReviewsOf(task?.reviews),
      history: sanitizeTaskHistory(task?.history),
      ...(typeof task?.taskType === 'string' && task.taskType
        ? { taskType: cleanText(task.taskType, 40) }
        : {}),
      ...(Number.isFinite(Number(task?.contextBudgetChars)) && Number(task.contextBudgetChars) >= 1_000
        ? { contextBudgetChars: Math.min(400_000, Math.floor(Number(task.contextBudgetChars))) }
        : {}),
      ...(typeof task?.writesFiles === 'boolean' ? { writesFiles: task.writesFiles === true } : {}),
      ...(typeof task?.kind === 'string' && /^[a-z][a-z0-9_-]{0,19}$/i.test(task.kind.trim())
        ? { kind: cleanText(task.kind, 20).toLowerCase() }
        : {}),
      ...(typeof task?.role === 'string' && /^[a-z][a-z0-9_-]{0,19}$/i.test(task.role.trim())
        ? { role: cleanText(task.role, 20).toLowerCase() }
        : {}),
      ...(typeof task?.riskLevel === 'string' && /^(low|medium|high)$/i.test(task.riskLevel.trim())
        ? { riskLevel: cleanText(task.riskLevel, 12).toLowerCase() }
        : {}),
      workspace: sanitizeTaskWorkspace(task?.workspace),
      assignmentReasons: cleanList(task?.assignmentReasons, 120),
      // 批次 8A：公开只给派活审计摘要（无候选明细、无正文）。
      assignmentAudit: publicAssignmentAuditSummary(task?.assignmentAudit),
      outputDigest: cleanText(task?.outputDigest, 120),
      when:
        task?.when && typeof task.when === 'object'
          ? {
              ref: cleanText(task.when.ref, 40),
              op: cleanText(task.when.op, 16),
              value: cleanText(task.when.value, 200),
              negate: task.when.negate === true,
              ...(task.when.field ? { field: cleanText(task.when.field, 40) } : {}),
              ...(Array.isArray(task.when.cases)
                ? {
                    cases: task.when.cases.slice(0, 8).map((item) => ({
                      op: cleanText(item?.op, 16),
                      value: cleanText(item?.value, 200),
                    })),
                  }
                : {}),
            }
          : null,
      approval:
        task?.approval && typeof task.approval === 'object'
          ? {
              when: task.approval.when === 'after' ? 'after' : 'before',
              prompt: cleanText(task.approval.prompt, 200),
              timeoutMs:
                Number.isFinite(Number(task.approval.timeoutMs)) && Number(task.approval.timeoutMs) > 0
                  ? Math.floor(Number(task.approval.timeoutMs))
                  : 1800000,
              onTimeout: task.approval.onTimeout === 'complete' ? 'complete' : 'cancel',
            }
          : null,
      approvalState: ['pending', 'approved', 'rejected', 'expired', 'orphaned'].includes(task?.approvalState)
        ? task.approvalState
        : '',
      askUser:
        task?.askUser && typeof task.askUser === 'object'
          ? {
              question: cleanText(task.askUser.question, 500),
              options: (Array.isArray(task.askUser.options) ? task.askUser.options : [])
                .slice(0, 6)
                .map((item) => ({
                  id: cleanText(item?.id, 24),
                  label: cleanText(item?.label, 120),
                  ...(item?.description ? { description: cleanText(item.description, 200) } : {}),
                })),
              allowMultiple: task.askUser.allowMultiple === true,
              allowFreeText: task.askUser.allowFreeText !== false,
              recommendedId: cleanText(task.askUser.recommendedId, 24),
              timeoutMs:
                Number.isFinite(Number(task.askUser.timeoutMs)) && Number(task.askUser.timeoutMs) > 0
                  ? Math.floor(Number(task.askUser.timeoutMs))
                  : 0,
              onTimeout: task.askUser.onTimeout === 'remind' ? 'remind' : 'cancel',
            }
          : null,
      askUserState: ['pending', 'answered', 'cancelled', 'expired', 'orphaned'].includes(task?.askUserState)
        ? task.askUserState
        : '',
      askUserAnswer:
        task?.askUserAnswer && typeof task.askUserAnswer === 'object'
          ? {
              selected: cleanList(task.askUserAnswer.selected, 24).slice(0, 6),
              freeText: cleanText(task.askUserAnswer.freeText, 2000),
              text: cleanText(task.askUserAnswer.text, 2400),
              at: cleanText(task.askUserAnswer.at, 40),
              by: cleanText(task.askUserAnswer.by, 20),
            }
          : null,
      fanOut:
        task?.fanOut && typeof task.fanOut === 'object'
          ? {
              over: cleanText(task.fanOut.over, 40),
              itemVar: cleanText(task.fanOut.itemVar, 32) || 'item',
              maxItems: Number.isFinite(Number(task.fanOut.maxItems)) ? Number(task.fanOut.maxItems) : 16,
            }
          : null,
      transform:
        task?.transform && Array.isArray(task.transform.outputs)
          ? {
              outputs: task.transform.outputs.slice(0, 8).map((item) => ({
                name: cleanText(item?.name, 32),
                template: cleanText(item?.template, 500),
              })),
              writeKnowledge: task.transform.writeKnowledge === true,
            }
          : null,
      // A-404：条件跳过要能被界面看到，不能与「完成」混在一起。
      skipped: task?.skipped === true,
    })),
    nodeMap: publicNodeMap(graph.nodeMap),
    progress: publicProgress(graph.progress),
    truncated: Number.isFinite(Number(graph.truncated))
      ? Math.max(0, Math.floor(Number(graph.truncated)))
      : 0,
    ok: graph.ok === true,
  };
}
