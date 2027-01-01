/**
 * 诊断包（P2-4）：在本地生成一份脱敏、有界的排障快照。
 *
 * 内容：日志尾部、配置摘要（只含键名与非敏感值）、版本/环境信息、最近失败 run 的
 * 状态摘要与审计记录摘要。默认不自动上传、不访问网络。
 * 安全边界：绝不读取/写入 secrets 值、工作区路径原文、Harness 覆盖路径/命令/地址、
 * 运行正文与完整提示词；所有字符串再过有界脱敏与截断。
 */

import { readAudit } from './audit/query.js';
import { maskTextPaths } from './audit/redact.js';
import { redactBoundedText, redactValue } from './redact-value.js';
import { APP_LOG_LIMITS } from './app-log.js';
import { queryRunEvents } from './event-spill.js';
import { aggregateDiagnosticsSummary } from './governance-summary.js';

export const DIAGNOSTICS_LIMITS = Object.freeze({
  logTailChars: APP_LOG_LIMITS.tailChars,
  recentSteps: 24,
  recentEvents: 40,
  auditRecords: 40,
  text: 300,
});

const SECRET_SENTINEL_RE = /SECRET_[A-Za-z0-9_-]{2,}/gi;

const clean = (value, max = DIAGNOSTICS_LIMITS.text) => {
  if (typeof value !== 'string') return '';
  const redacted = redactBoundedText(value, max).replace(SECRET_SENTINEL_RE, '[已隐藏:凭据]');
  return redacted.length > max ? redacted.slice(0, max) : redacted;
};

/** 自由文本里可能夹带本机路径/命令：先用审计同款掩码，再兜底去掉常见绝对路径。 */
function maskAbsolutePaths(text) {
  return String(text || '')
    .replace(/\b[A-Za-z]:[\\/][^\s"'`<>|，。；）)]*/g, '<path>')
    .replace(/\\\\[^\s"'`<>|]+/g, '<path>')
    .replace(
      /(^|[\s(（"'])\/(?:Users|home|root|tmp|var|opt|Applications|Volumes)\/[^\s"'`<>|，。；）)]*/g,
      '$1<path>',
    );
}

function makePathMasker(core) {
  const roots = Array.isArray(core?.config?.settings?.workspaceRoots)
    ? core.config.settings.workspaceRoots.filter((item) => typeof item === 'string' && item)
    : [];
  const home = typeof core?.audit?.home === 'string' && core.audit.home ? core.audit.home : '';
  return (value, max = DIAGNOSTICS_LIMITS.text) => {
    const safe = clean(value, max);
    if (!safe) return '';
    return maskAbsolutePaths(maskTextPaths(safe, { home, roots })).slice(0, max);
  };
}

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// eslint-disable-next-line complexity -- 脱敏配置白名单逐项分支，集中展示便于审计
function configSummary(config) {
  const settings = config?.settings && typeof config.settings === 'object' ? config.settings : {};
  const data = config?.data && typeof config.data === 'object' ? config.data : {};
  let secrets = {};
  try {
    const summary = typeof config?.secretsSummary === 'function' ? config.secretsSummary() : null;
    if (summary && typeof summary === 'object') {
      for (const key of Object.keys(summary).slice(0, 40)) {
        if (/^[A-Z0-9_]{2,60}$/.test(key)) secrets[key] = summary[key] === true;
      }
    }
  } catch {
    secrets = {};
  }
  const overrides =
    data.overrides && typeof data.overrides === 'object' && !Array.isArray(data.overrides)
      ? Object.keys(data.overrides)
          .filter((id) => /^[A-Za-z0-9_.-]{1,40}$/.test(id))
          .slice(0, 40)
      : [];
  const limitKeys =
    settings.budget?.limits && typeof settings.budget.limits === 'object'
      ? Object.keys(settings.budget.limits)
          .filter((key) => /^max[A-Z][A-Za-z]{2,24}$/.test(key))
          .slice(0, 20)
      : [];
  return {
    keys: Object.keys(data)
      .filter((key) => /^[A-Za-z0-9_]{1,40}$/.test(key))
      .slice(0, 40),
    secretKeys: Object.keys(secrets),
    secrets,
    overrideHarnessIds: overrides,
    customHarnessCount: Array.isArray(data.custom) ? data.custom.length : 0,
    settings: {
      locale: settings.locale === 'en' ? 'en' : 'zh',
      theme: ['light', 'dark', 'system'].includes(settings.theme) ? settings.theme : 'system',
      maxConcurrent: num(settings.maxConcurrent, 0),
      defaultHarnessConcurrency: num(settings.defaultHarnessConcurrency, 0),
      defaultTimeoutMs: num(settings.defaultTimeoutMs, 0),
      historyLimit: num(settings.historyLimit, 0),
      historyRetentionRuns: num(settings.historyRetentionRuns, 0),
      artifactRetentionDays: num(settings.artifactRetentionDays, 0),
      auditRetentionDays: num(settings.auditRetentionDays, 0),
      synthesizeByDefault: settings.synthesizeByDefault !== false,
      qualityModelReview: settings.qualityModelReview === true,
      autoResume: settings.autoResume === true,
      maxAutoAttempts: num(settings.maxAutoAttempts, 0),
      citationPolicy: ['warn', 'strict', 'off'].includes(settings.citationPolicy)
        ? settings.citationPolicy
        : 'warn',
      allowFullAccess: settings.allowFullAccess === true,
      autoCheckUpdates: settings.autoCheckUpdates !== false,
      stepOutputLimitChars: num(settings.stepOutputLimitChars, 2_000_000),
      workspaceRoots: Array.isArray(settings.workspaceRoots) ? settings.workspaceRoots.length : 0,
      sandbox: {
        mode: ['off', 'prefer', 'required'].includes(settings.sandbox?.mode) ? settings.sandbox.mode : 'off',
        allowNetwork: settings.sandbox?.allowNetwork !== false,
      },
      resourceLimits: {
        memoryMb: num(settings.resourceLimits?.memoryMb, 0),
        tasks: num(settings.resourceLimits?.tasks, 0),
        cpuPercent: num(settings.resourceLimits?.cpuPercent, 0),
      },
      budget: {
        policy: ['stop', 'ask', 'degrade'].includes(settings.budget?.policy)
          ? settings.budget.policy
          : 'stop',
        limitKeys,
      },
      decisionGate: { enabled: settings.decisionGate?.enabled === true },
      events: {
        persist: settings.events?.persist === 'on' ? 'on' : 'off',
        maxEventsPerRun: num(settings.events?.maxEventsPerRun, 5000),
        maxBytesPerRun: num(settings.events?.maxBytesPerRun, 2 * 1024 * 1024),
      },
    },
  };
}

function eventSummary(event, mask) {
  return {
    seq: num(event?.seq, 0),
    at: clean(event?.at, 40),
    kind: clean(event?.kind, 20),
    id: mask(event?.id, 40),
    name: mask(event?.name, 80),
    harnessId: clean(event?.harnessId, 40),
    from: event?.from ? clean(event.from, 40) : null,
    state: clean(event?.state, 20),
    reason: mask(event?.reason, 200),
    rejected: event?.rejected === true,
    attempted: event?.attempted ? mask(event.attempted, 200) : '',
    ...(typeof event?.detail === 'string' && event.detail ? { detail: mask(event.detail, 300) } : {}),
    ...(Number(event?.attempt) > 0 ? { attempt: Number(event.attempt) } : {}),
    ...(typeof event?.childRunId === 'string' && event.childRunId
      ? { childRunId: clean(event.childRunId, 40) }
      : {}),
  };
}

function stepSummary(step, mask) {
  const output = typeof step?.output === 'string' ? step.output : '';
  return {
    id: mask(step?.id, 40),
    harnessId: mask(step?.harnessId, 40),
    name: mask(step?.name, 80),
    state: clean(step?.state, 20),
    reason: clean(step?.reason, 60),
    error: mask(step?.error, 300),
    truncated: step?.truncated === true,
    outputChars: output.length,
    failure:
      step?.failure && typeof step.failure === 'object'
        ? {
            kind: clean(step.failure.kind, 60),
            retryable: step.failure.retryable === true,
          }
        : null,
  };
}

function pickFailedRun(runs) {
  const list = Array.isArray(runs) ? runs.filter(Boolean) : [];
  const failed = list.filter((run) => run.state === 'FAILED' || run.state === 'TIMED_OUT');
  const pool = failed.length ? failed : [];
  pool.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return pool[0] || null;
}

function runSummary(run, mask, recentEvents = []) {
  if (!run) return null;
  const created = Date.parse(run.createdAt || '');
  const ended = Date.parse(run.endedAt || '');
  const steps = (Array.isArray(run.steps) ? run.steps : []).slice(0, DIAGNOSTICS_LIMITS.recentSteps);
  return {
    id: mask(run.id, 40),
    state: clean(run.state, 20),
    outcome: run.outcome ? clean(run.outcome, 20) : null,
    mode: mask(run.mode, 20),
    kind: clean(run.kind, 20),
    createdAt: clean(run.createdAt, 40),
    endedAt: run.endedAt ? clean(run.endedAt, 40) : null,
    durationMs: Number.isFinite(created) && Number.isFinite(ended) ? Math.max(0, ended - created) : null,
    promptChars: typeof run.prompt === 'string' ? run.prompt.length : 0,
    note: mask(run.note, 300),
    stepCount: Array.isArray(run.steps) ? run.steps.length : 0,
    steps: steps.map((step) => stepSummary(step, mask)),
    // C3：最近事件摘要（最多 40 条，白名单字段 + 路径掩码 + 脱敏，不含完整事件文件）。
    events: Array.isArray(recentEvents) ? recentEvents.slice(0, DIAGNOSTICS_LIMITS.recentEvents) : [],
    failureCount: Array.isArray(run.failures) ? run.failures.length : 0,
    budget: run.budget
      ? {
          policy: clean(run.budget.policy, 20),
          limitKeys:
            run.budget.limits && typeof run.budget.limits === 'object'
              ? Object.keys(run.budget.limits)
                  .filter((key) => /^max[A-Z][A-Za-z]{2,24}$/.test(key))
                  .slice(0, 20)
              : [],
        }
      : null,
  };
}

/**
 * 生成诊断包对象（不写盘、不上传）。
 */
// eslint-disable-next-line complexity -- 诊断包字段按固定白名单拼装，线性分支集中核对
export function buildDiagnosticsBundle({
  core,
  appRuntime = {},
  logger = null,
  dataDir = '',
  now = new Date(),
  platform = process.platform,
  arch = process.arch,
  nodeVersion = process.versions.node,
} = {}) {
  const mask = makePathMasker(core);
  const logInfo =
    logger && typeof logger.readTail === 'function'
      ? logger.readTail(DIAGNOSTICS_LIMITS.logTailChars)
      : { available: false, text: '', truncated: false, files: [], totalBytes: 0 };
  let runs = [];
  try {
    const history =
      typeof core?.store?.historyRuns === 'function'
        ? core.store.historyRuns()
        : { runs: typeof core?.store?.list === 'function' ? core.store.list(40) : [] };
    runs = Array.isArray(history?.runs) ? history.runs : [];
  } catch {
    runs = [];
  }
  const failed = pickFailedRun(runs);
  let recentEvents = [];
  if (failed) {
    try {
      const view = queryRunEvents({
        storage: core?.store?.storage || null,
        runId: failed.id,
        memoryEvents: failed.events,
        limit: DIAGNOSTICS_LIMITS.recentEvents,
        before: null,
        source: 'auto',
      });
      recentEvents = view.events.map((event) => eventSummary(event, mask));
    } catch {
      recentEvents = [];
    }
  }
  let auditRecords = [];
  let auditTruncated = false;
  let auditError = '';
  let configuredExplorationRate = 0;
  try {
    const empirical = core?.config?.settings?.empiricalScoring;
    const rawRate = Number(empirical?.explorationRate);
    if (Number.isFinite(rawRate) && rawRate >= 0 && rawRate <= 1) configuredExplorationRate = rawRate;
  } catch {
    configuredExplorationRate = 0;
  }
  if (failed && core?.audit?.dir) {
    try {
      const read = readAudit(core.audit.dir, {
        runId: failed.id,
        limit: DIAGNOSTICS_LIMITS.auditRecords,
        home: core.audit.home || '',
        roots: core.audit.roots || [],
      });
      auditTruncated = read?.truncated === true;
      auditRecords = Array.isArray(read?.records)
        ? redactValue(read.records.slice(0, DIAGNOSTICS_LIMITS.auditRecords), {
            maxDepth: 8,
            maxItems: 40,
            maxKeys: 40,
            maxString: 500,
          })
        : [];
    } catch (error) {
      auditError = clean(error?.message || String(error), 200);
    }
  }
  return {
    schema: 1,
    localOnly: true,
    uploaded: false,
    generatedAt: now instanceof Date ? now.toISOString() : new Date(now).toISOString(),
    app: {
      version: clean(appRuntime.version || '', 40),
      packaged: appRuntime.packaged === true,
      dataDirAvailable: Boolean(dataDir),
    },
    environment: {
      platform: clean(String(platform || ''), 20),
      arch: clean(String(arch || ''), 20),
      node: clean(String(nodeVersion || ''), 40),
    },
    config: configSummary(core?.config),
    logs: {
      available: logInfo.available === true,
      truncated: logInfo.truncated === true,
      files: Array.isArray(logInfo.files) ? logInfo.files.slice(0, 6) : [],
      totalBytes: Number(logInfo.totalBytes) || 0,
      text: mask(logInfo.text, DIAGNOSTICS_LIMITS.logTailChars),
    },
    summary: aggregateDiagnosticsSummary(runs, { explorationRate: configuredExplorationRate }),
    recentFailure: runSummary(failed, mask, recentEvents),
    audit: {
      runId: failed ? failed.id : '',
      records: auditRecords,
      truncated: auditTruncated,
      ...(auditError ? { error: auditError } : {}),
    },
  };
}
