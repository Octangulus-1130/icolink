import { sanitizeNoteParams, sanitizeNoteParts } from '../note-parts.js';
import { randomBytes } from 'node:crypto';
import { normalizeLimits, normalizePolicy } from '../budget.js';
import { clampInt } from '../util.js';

/**
 * 自动触发器的模型（A-405）。
 *
 * 一个触发器 = 「什么时候跑」+「跑哪个模板」+「跑的时候用什么参数/预算」。
 * 它自己**不**执行任何东西：真正的启动走 `workflows/launch.js`，与 HTTP 路由
 * 同一套校验——「触发任务必须经过权限校验」靠的是这条共用路径，而不是在
 * 这里再写一遍项目与工作目录的判断。
 *
 * 触发类型只取一种，不叠加：定时 + 文件变化同时挂在一条记录上，用户很难
 * 说清「这次到底是谁触发的」，日志也会变得没法看。
 */

export const TRIGGER_LIMITS = Object.freeze({
  maxTriggers: 30,
  /** 一小时内最多触发几次（单条触发器可再压低，不能抬高）。 */
  maxRunsPerHourCeiling: 240,
  /** 两次触发之间的最小间隔上限（单条可调得更保守）。 */
  minIntervalCeilingSec: 3600,
  /** 最近触发记录保留条数。 */
  maxRunsKept: 10,
  maxFailuresKept: 5,
  maxFilePaths: 8,
  maxParamCount: 12,
  maxThreadIds: 20,
  maxEventKeys: 50,
  scheduleMinSec: 60,
  scheduleMaxSec: 7 * 24 * 3600,
});

export const TRIGGER_TYPES = Object.freeze([
  'schedule',
  'file',
  'webhook',
  'manual',
  'runComplete',
  'mcp',
  'github',
]);
export const PHASE4_TRIGGER_TYPES = Object.freeze([
  'manual',
  'schedule',
  'file',
  'webhook',
  'runComplete',
  'mcp',
]);
export const TRIGGER_SANDBOX_MODES = Object.freeze(['inherit', 'off', 'prefer', 'required']);
export const TRIGGER_ID_RE = /^trg_[a-z0-9]{8,16}$/;
export const TRIGGER_TYPE_LABEL = Object.freeze({
  schedule: '定时',
  file: '文件变化',
  webhook: '外部事件',
  manual: '仅手动',
  runComplete: '运行完成',
  mcp: 'MCP 调用',
  github: 'GitHub（默认关闭）',
});

export function normalizeTriggerPermissions(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    fullAccess: false,
    sandboxMode: TRIGGER_SANDBOX_MODES.includes(source.sandboxMode) ? source.sandboxMode : 'inherit',
  };
}

export function normalizeRunCompleteConfig(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const targetRaw = source.target && typeof source.target === 'object' ? source.target : {};
  const pick = (value, re) => (typeof value === 'string' && re.test(value.trim()) ? value.trim() : '');
  const target = {};
  const runId = pick(targetRaw.runId, /^run_[A-Za-z0-9_-]{4,40}$/);
  const threadId = pick(targetRaw.threadId, /^(?:thr_[a-z0-9]{8,16}|run_[A-Za-z0-9_-]{4,40})$/);
  const automationId = pick(targetRaw.automationId, /^(?:trg_|aut_)[a-z0-9]{8,16}$/);
  if (runId) target.runId = runId;
  if (threadId) target.threadId = threadId;
  if (automationId) target.automationId = automationId;
  const states = Array.isArray(source.onStates)
    ? source.onStates.filter((s) => ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(s)).slice(0, 4)
    : [];
  return {
    target,
    onStates: states.length ? [...new Set(states)] : ['COMPLETED', 'FAILED', 'TIMED_OUT'],
  };
}

/** 下一次计划触发时间（仅 schedule 且启用时有意义）；按时间桶对齐。 */
export function nextRunAtOf(trigger, now = Date.now()) {
  if (!trigger || trigger.type !== 'schedule' || !trigger.enabled) return '';
  const everyMs = Math.max(1, Number(trigger.schedule?.everySec) || 900) * 1000;
  return new Date((Math.floor(now / everyMs) + 1) * everyMs).toISOString();
}

const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

export function newTriggerId() {
  return `trg_${randomBytes(6).toString('hex')}`;
}

/** 参数只收标量：触发器没有交互界面，存不了「需要当场编辑的复杂对象」。 */
function normalizeParams(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, value] of Object.entries(raw).slice(0, TRIGGER_LIMITS.maxParamCount)) {
    const name = text(key, 32);
    if (!name || name === '__proto__' || name === 'constructor' || name === 'prototype') continue;
    if (typeof value === 'string') out[name] = value.slice(0, 2000);
    else if (typeof value === 'number' && Number.isFinite(value)) out[name] = value;
    else if (typeof value === 'boolean') out[name] = value;
  }
  return out;
}

function normalizeSchedule(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    everySec: clampInt(source.everySec, TRIGGER_LIMITS.scheduleMinSec, TRIGGER_LIMITS.scheduleMaxSec, 900),
  };
}

function normalizeFiles(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const list = Array.isArray(source.paths) ? source.paths : [];
  const paths = [];
  for (const item of list) {
    const one = text(item, 300);
    if (one && !paths.includes(one)) paths.push(one);
    if (paths.length >= TRIGGER_LIMITS.maxFilePaths) break;
  }
  return {
    paths,
    // 同一次保存常连着触发两三次事件，去抖窗口是必需的，不是优化。
    debounceSec: clampInt(source.debounceSec, 5, 3600, 30),
    // 默认递归：用户写 `watch .` 期待的是整棵树。以前只能盯根目录，
    // 改子目录里的文件一条都不触发——那是产品缺口，不是安全边界。
    recursive: source.recursive !== false,
  };
}

function normalizeTriggerLimits(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    minIntervalSec: clampInt(source.minIntervalSec, 0, TRIGGER_LIMITS.minIntervalCeilingSec, 60),
    maxRunsPerHour: clampInt(source.maxRunsPerHour, 1, TRIGGER_LIMITS.maxRunsPerHourCeiling, 6),
  };
}

function normalizeBudget(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    policy: normalizePolicy(raw.policy, 'stop'),
    limits: normalizeLimits(raw.limits || {}),
  };
}

/** 运行统计：只留最近若干条，触发器记录不该长成第二份历史。 */
function normalizeStats(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const runs = Array.isArray(source.runs)
    ? source.runs
        .filter((item) => item && typeof item === 'object')
        .slice(0, TRIGGER_LIMITS.maxRunsKept)
        .map((item) => ({
          at: text(item.at, 40),
          runId: text(item.runId, 40),
          reason: text(item.reason, 120),
          ok: item.ok !== false,
        }))
    : [];
  const failures = Array.isArray(source.failures)
    ? source.failures
        .filter((item) => item && typeof item === 'object')
        .slice(0, TRIGGER_LIMITS.maxFailuresKept)
        .map((item) => ({
          at: text(item.at, 40),
          runId: text(item.runId, 40),
          error: text(item.error, 200),
        }))
    : [];
  // 小时窗口的触发时刻。**不能复用 runs 环**：那个环只留 10 条用于展示，
  // 拿它数「一小时内几次」会把上限 240 静默压成 10。这里按 240 条上限保留。
  const runTimes = Array.isArray(source.runTimes)
    ? source.runTimes
        .map((item) => Number(item))
        .filter((item) => Number.isFinite(item) && item > 0)
        .slice(-TRIGGER_LIMITS.maxRunsPerHourCeiling)
    : [];
  return {
    lastRunAt: text(source.lastRunAt, 40),
    lastRunId: text(source.lastRunId, 40),
    lastThreadId: text(source.lastThreadId, 60),
    threadIds: Array.isArray(source.threadIds)
      ? [
          ...new Set(
            source.threadIds.filter((v) => typeof v === 'string' && v.trim()).map((v) => text(v, 60)),
          ),
        ]
          .filter(Boolean)
          .slice(-TRIGGER_LIMITS.maxThreadIds)
      : [],
    eventKeys: Array.isArray(source.eventKeys)
      ? source.eventKeys
          .filter((v) => typeof v === 'string' && v.trim())
          .map((v) => text(v, 120))
          .slice(-TRIGGER_LIMITS.maxEventKeys)
      : [],
    lastReason: text(source.lastReason, 120),
    // 触发原因 / 跳过原因的稳定 code + 参数（A-10 收尾）：界面按语言拼句。
    lastReasonCode: text(source.lastReasonCode, 60),
    lastReasonParams: sanitizeNoteParams(source.lastReasonParams),
    lastState: text(source.lastState, 20),
    lastError: text(source.lastError, 200),
    lastErrorParts: sanitizeNoteParts(source.lastErrorParts),
    lastSkipCode: text(source.lastSkipCode, 60),
    lastSkipParams: sanitizeNoteParams(source.lastSkipParams),
    runs,
    failures,
    runTimes,
  };
}

/**
 * 归一化一条触发器记录。字段与上限见 `TRIGGER_LIMITS`。
 *
 * @param {object} raw
 * @param {{id?: string}} [options] 已存在的 id 才会保留；新建时传空串
 * @returns {import('../types.js').Trigger}
 */
export function normalizeTrigger(raw, { id = '' } = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const type = TRIGGER_TYPES.includes(source.type) ? source.type : 'manual';
  const now = new Date().toISOString();
  return {
    id: TRIGGER_ID_RE.test(id) ? id : '',
    name: text(source.name, 60),
    workflowId: text(source.workflowId, 40),
    type,
    enabled: source.enabled !== false,
    params: normalizeParams(source.params),
    projectId: text(source.projectId, 30),
    cwd: text(source.cwd, 400),
    harnesses: Array.isArray(source.harnesses)
      ? [
          ...new Set(
            source.harnesses
              .filter((item) => typeof item === 'string' && item.trim())
              .map((item) => item.trim().slice(0, 40)),
          ),
        ].slice(0, 8)
      : [],
    schedule: normalizeSchedule(source.schedule),
    files: normalizeFiles(source.files),
    limits: normalizeTriggerLimits(source.limits),
    budget: normalizeBudget(source.budget),
    // Phase 4：权限/沙箱策略（fullAccess 永远 false）、收件箱策略与运行完成触发配置。
    permissions: normalizeTriggerPermissions(source.permissions),
    inboxPolicy: {
      ...(Number.isFinite(Number(source.inboxPolicy?.approvalTimeoutMs))
        ? {
            approvalTimeoutMs: Math.max(
              60000,
              Math.min(604800000, Math.trunc(Number(source.inboxPolicy.approvalTimeoutMs))),
            ),
          }
        : {}),
      onApprovalTimeout: source.inboxPolicy?.onApprovalTimeout === 'complete' ? 'complete' : 'cancel',
      notifyOnFailure: source.inboxPolicy?.notifyOnFailure !== false,
    },
    graphPin: source.graphPin === 'latest' ? 'latest' : 'pinned',
    ...(source.type === 'runComplete' || source.runComplete
      ? { runComplete: normalizeRunCompleteConfig(source.runComplete) }
      : {}),
    // 外部事件的口令：设了就必须带对，防止「知道地址就能触发」。
    secret: text(source.secret, 64),
    // Phase 1：自动化授权/版本绑定扩展字段（旧记录缺省不写，读取时按默认处理）。
    ...(source.automationVersion !== undefined ? { automationVersion: 2 } : {}),
    ...(source.workflowVersion !== undefined && Number.isFinite(Number(source.workflowVersion))
      ? { workflowVersion: Math.max(1, Math.min(9999, Math.trunc(Number(source.workflowVersion)))) }
      : {}),
    ...(typeof source.workflowFingerprint === 'string' && source.workflowFingerprint
      ? { workflowFingerprint: text(source.workflowFingerprint, 64) }
      : {}),
    ...(typeof source.authorizedBy === 'string' && source.authorizedBy
      ? { authorizedBy: text(source.authorizedBy, 40), authorizedAt: text(source.authorizedAt, 40) }
      : {}),
    createdAt: typeof source.createdAt === 'string' ? source.createdAt : now,
    updatedAt: now,
    stats: normalizeStats(source.stats),
  };
}

/**
 * 校验一条触发器能不能用。
 *
 * `workflow` 由调用方注入（store 不该反过来依赖模板存储）。模板不存在时
 * 这里就拒：留一个指向空气的触发器，只会在半夜留下一条「找不到模板」的失败。
 */
export function validateTrigger(trigger, { workflow = null, harnessIds = [] } = {}) {
  const problems = [];
  if (!trigger.name) problems.push('触发器需要一个名字');
  if (!trigger.workflowId) problems.push('触发器需要绑定一个工作流模板');
  else if (!workflow) problems.push(`绑定的模板不存在：${trigger.workflowId}`);

  if (trigger.type === 'schedule' && trigger.schedule.everySec < TRIGGER_LIMITS.scheduleMinSec) {
    problems.push(`定时间隔不能小于 ${TRIGGER_LIMITS.scheduleMinSec} 秒`);
  }
  if (trigger.type === 'file' && !trigger.files.paths.length) {
    problems.push('文件变化触发需要至少一个路径');
  }
  if (trigger.type === 'github') {
    problems.push('GitHub 触发器在 Phase 4 保持关闭（需网络台账与批准），请使用本地桥接器调用事件入口');
  }
  for (const target of trigger.type === 'file' ? trigger.files.paths : []) {
    if (/[\u0000-\u001f\u007f]/.test(target)) {
      problems.push('监听路径包含非法控制字符');
    }
  }

  if (trigger.projectId && !/^prj_[a-z0-9]{8,20}$/.test(trigger.projectId)) {
    problems.push('项目 ID 格式不正确');
  }
  for (const id of trigger.harnesses) {
    if (harnessIds.length && !harnessIds.includes(id)) problems.push(`执行者不存在：${id}`);
  }
  for (const key of Object.keys(trigger.params)) {
    if (!/^[\p{L}_][\p{L}\p{N}_-]{0,31}$/u.test(key)) problems.push(`参数名不合法：${key}`);
  }

  return { ok: problems.length === 0, problems: problems.slice(0, 6) };
}

/** 列表摘要：不带参数与预算细节。 */
export function triggerSummary(trigger, workflowName = '', now = Date.now()) {
  return {
    id: trigger.id,
    kind: 'automation',
    name: trigger.name,
    workflowId: trigger.workflowId,
    workflowName,
    type: trigger.type,
    enabled: trigger.enabled,
    projectId: trigger.projectId,
    // 参数值要带回界面：编辑已有触发器时，参数框不能是空的。
    // `paramCount` 只给「列表里显示几个参数」用。
    params: { ...trigger.params },
    paramCount: Object.keys(trigger.params).length,
    schedule: trigger.type === 'schedule' ? trigger.schedule : null,
    files: trigger.type === 'file' ? trigger.files : null,
    limits: trigger.limits,
    permissions: normalizeTriggerPermissions(trigger.permissions),
    inboxPolicy: trigger.inboxPolicy || { onApprovalTimeout: 'cancel', notifyOnFailure: true },
    graphPin: trigger.graphPin === 'latest' ? 'latest' : 'pinned',
    ...(trigger.type === 'runComplete' || trigger.runComplete
      ? { runComplete: normalizeRunCompleteConfig(trigger.runComplete) }
      : {}),
    nextRunAt: nextRunAtOf(trigger, now),
    lastThreadId: trigger.stats?.lastThreadId || '',
    threadIds: Array.isArray(trigger.stats?.threadIds) ? [...trigger.stats.threadIds] : [],
    updatedAt: trigger.updatedAt,
    // 口令是「只写」字段：摘要只回答「有没有设」，不返回明文。
    // 返回明文会让列表接口变成凭据泄露面；返回空串又会让编辑表单把口令清掉。
    hasSecret: Boolean(trigger.secret),
    // 界面要能直接说「上次跑成没成」，而不是让用户点进运行记录里翻。
    lastRunAt: trigger.stats.lastRunAt,
    // 列表接口用的是摘要，而「停止最近一次」要知道是哪一条运行。
    lastRunId: trigger.stats.lastRunId,
    lastState: trigger.stats.lastState,
    lastError: trigger.stats.lastError,
    lastErrorParts: Array.isArray(trigger.stats.lastErrorParts) ? trigger.stats.lastErrorParts : [],
    lastSkipCode: trigger.stats.lastSkipCode || '',
    lastSkipParams: trigger.stats.lastSkipParams || {},
    lastReasonCode: trigger.stats.lastReasonCode || '',
    lastReasonParams: trigger.stats.lastReasonParams || {},
    // 最近一次为什么触发（手动/定时/文件/webhook）与最近失败：状态面板
    // 要回答「它刚才为什么跑、为什么没跑成」，不能只给一个状态字。
    lastReason: trigger.stats.lastReason,
    failures: trigger.stats.failures.slice(0, 5).map((item) => ({
      at: item.at,
      error: item.error,
    })),
    failCount: trigger.stats.failures.length,
    ...(trigger.authorizedBy
      ? { authorizedBy: trigger.authorizedBy, authorizedAt: trigger.authorizedAt || '' }
      : {}),
    ...(trigger.workflowVersion ? { workflowVersion: trigger.workflowVersion } : {}),
    ...(trigger.workflowFingerprint ? { workflowFingerprint: trigger.workflowFingerprint } : {}),
    ...(trigger.automationVersion ? { automationVersion: trigger.automationVersion } : {}),
  };
}
