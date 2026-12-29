/**
 * Phase F3 纯模型：自动化保存授权表单校验、列表摘要、版本重授权与预算夹紧提示。
 * 不读 DOM、不发请求；不伪造 fullAccess，不回显口令。
 */
import { t } from '../i18n.js';
import {
  TRIGGER_TYPES,
  TRIGGER_TYPE_LABEL,
  SANDBOX_MODES,
  SANDBOX_LABEL,
  isSandboxAllowed,
} from './trigger-model.js';

export { TRIGGER_TYPES, TRIGGER_TYPE_LABEL, SANDBOX_MODES, SANDBOX_LABEL };

const BUDGET_LIMIT_KEYS = ['maxTokens', 'maxCostUsd', 'maxDurationMs'];

export function automationStatusLabel(item) {
  const status = item?.status || {};
  if (status.templateMissing) return t('模板缺失');
  if (status.needsReauthorization) return t('需重新授权');
  if (item?.lastState === 'FAILED' || item?.lastState === 'TIMED_OUT') return t('上次失败');
  if (item?.enabled === false || status.paused) return t('已暂停');
  if (status.missingHarness?.length) return t('执行者缺失');
  return t('已启用');
}

export function automationStatusTone(item) {
  const status = item?.status || {};
  if (status.templateMissing || status.needsReauthorization || status.missingHarness?.length) return 'warn';
  if (item?.lastState === 'FAILED' || item?.lastState === 'TIMED_OUT') return 'failed';
  if (item?.enabled === false || status.paused) return 'paused';
  return 'on';
}

const ABS_PATH_MASK_RE =
  /(?:^|(?<![A-Za-z0-9]))(?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\/(?:Users|home|root|etc|opt|tmp|srv|var|usr|private|mnt|Volumes|Library|data|media)\/)[^\s"'<>|]*/g;

/** 文件监听路径脱敏：绝对路径只留末段名；不显示敏感绝对路径。 */
export function maskAutomationPath(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  const masked = text.replace(ABS_PATH_MASK_RE, (match) => {
    const parts = match.split(/[\\/]/).filter(Boolean);
    const last = parts[parts.length - 1] || '';
    return last ? `…/${last.slice(0, 60)}` : '…';
  });
  return masked.length > 80 ? masked.slice(0, 80) : masked;
}

function everyText(sec) {
  const n = Math.max(1, Math.round(Number(sec) || 0));
  if (n % 3600 === 0) return t('每 {n} 小时', { n: n / 3600 });
  if (n % 60 === 0) return t('每 {n} 分钟', { n: n / 60 });
  return t('每 {n} 秒', { n });
}

export function automationTriggerSummary(item) {
  const type = TRIGGER_TYPES.includes(item?.type) ? item.type : 'manual';
  if (type === 'manual') return t('手动运行');
  if (type === 'schedule') return everyText(item?.schedule?.everySec ?? 900);
  if (type === 'file') {
    const bits = [t('文件变化时')];
    const paths = Array.isArray(item?.files?.paths) ? item.files.paths : [];
    if (paths.length) {
      bits.push(paths.slice(0, 2).map(maskAutomationPath).join('、'));
      if (paths.length > 2) bits.push(t('等 {n} 个路径', { n: paths.length }));
    }
    return bits.join(' · ');
  }
  if (type === 'webhook') return t('外部调用时');
  if (type === 'runComplete') return t('上游完成后');
  if (type === 'mcp') return t('被外部工具调用时');
  return t('手动运行');
}

// eslint-disable-next-line complexity -- 列表行摘要/状态/版本绑定逐项派生，集中一处核对。
export function automationRowModel(item, now = Date.now()) {
  if (!item || typeof item !== 'object') return null;
  const status = item.status || {};
  const pinned = Number(item.workflowVersion || status.templateVersionPinned || 0);
  const current = Number(status.templateVersionCurrent || 0);
  const needsReauth =
    status.needsReauthorization === true || (pinned > 0 && current > 0 && pinned !== current);
  const nextRunAt = item.nextRunAt || status.nextRunAt || '';
  const lastRunAt = item.lastRunAt || status.lastRunAt || '';
  return {
    id: String(item.id || ''),
    name: String(item.name || item.id || ''),
    enabled: item.enabled !== false && status.paused !== true,
    type: TRIGGER_TYPES.includes(item.type) ? item.type : 'manual',
    typeLabel: t(TRIGGER_TYPE_LABEL[item.type] || '仅手动'),
    triggerSummary: automationTriggerSummary(item),
    statusLabel: automationStatusLabel({ ...item, status: { ...status, needsReauthorization: needsReauth } }),
    tone: automationStatusTone({ ...item, status: { ...status, needsReauthorization: needsReauth } }),
    templateName: item.workflowName || status.graphSummary?.workflowName || item.workflowId || '',
    versionText: pinned
      ? t('绑定 v{pinned}{current}', {
          pinned,
          current: current && current !== pinned ? t('（当前 v{current}，需重新授权）', { current }) : '',
        })
      : '',
    needsReauthorization: needsReauth,
    graphPin: item.graphPin === 'latest' ? 'latest' : 'pinned',
    lastRunAt,
    nextRunAt,
    lastState: item.lastState || '',
    lastError: String(item.lastError || '').slice(0, 160),
    lastSkipCode: item.lastSkipCode || '',
    lastThreadId: item.lastThreadId || item.status?.lastThreadId || '',
    hasSecret: item.hasSecret === true,
    sandboxMode: item.permissions?.sandboxMode || status.permissions?.sandboxMode || 'inherit',
    fullAccess: false,
    budget: item.budget || null,
    params: item.params && typeof item.params === 'object' ? item.params : {},
    failures: Array.isArray(item.failures) ? item.failures.slice(0, 3) : [],
    nextRunKnown: Boolean(nextRunAt),
    nextRunAtMs: Date.parse(nextRunAt) || 0,
    now,
  };
}

// eslint-disable-next-line complexity -- 旧记录/摘要缺省字段归一，线性兜底。
export function automationFormFromTrigger(item) {
  const schedule = item?.schedule || {};
  const files = item?.files || {};
  const limits = item?.limits || {};
  const budget = item?.budget || {};
  const permissions = item?.permissions || {};
  return {
    name: item?.name || '',
    workflowId: item?.workflowId || '',
    type: TRIGGER_TYPES.includes(item?.type) ? item.type : 'manual',
    enabled: item?.enabled !== false,
    everySec: Number(schedule.everySec ?? 900),
    paths: (Array.isArray(files.paths) ? files.paths : []).join('\n'),
    debounceSec: Number(files.debounceSec ?? 30),
    recursive: files.recursive !== false,
    minIntervalSec: Number(limits.minIntervalSec ?? 60),
    maxRunsPerHour: Number(limits.maxRunsPerHour ?? 6),
    paramsText: Object.entries(item?.params || {})
      .map(([key, value]) => `${key}=${value}`)
      .join('\n'),
    sandboxMode: SANDBOX_MODES.includes(permissions.sandboxMode) ? permissions.sandboxMode : 'inherit',
    policy: ['stop', 'ask', 'degrade'].includes(budget.policy) ? budget.policy : 'stop',
    maxTokens: budget.limits?.maxTokens ?? '',
    maxCostUsd: budget.limits?.maxCostUsd ?? '',
    maxDurationMs: budget.limits?.maxDurationMs ?? '',
    inboxTimeout: item?.inboxPolicy?.onApprovalTimeout === 'complete' ? 'complete' : 'cancel',
    notifyOnFailure: item?.inboxPolicy?.notifyOnFailure !== false,
    graphPin: item?.graphPin === 'latest' ? 'latest' : 'pinned',
    secret: '',
    // 口令只写：编辑时永不回显；空串表示保持原值。
    hasSecret: item?.hasSecret === true,
    clearSecret: false,
  };
}

export function emptyAutomationForm(workflowId = '') {
  return {
    name: '',
    workflowId,
    type: 'schedule',
    enabled: true,
    everySec: 900,
    paths: '',
    debounceSec: 30,
    recursive: true,
    minIntervalSec: 60,
    maxRunsPerHour: 6,
    paramsText: '',
    sandboxMode: 'inherit',
    policy: 'stop',
    maxTokens: '',
    maxCostUsd: '',
    maxDurationMs: '',
    inboxTimeout: 'cancel',
    notifyOnFailure: true,
    graphPin: 'pinned',
    secret: '',
    hasSecret: false,
    clearSecret: false,
  };
}

function ceilingOf(globalBudget) {
  const limits =
    globalBudget && typeof globalBudget === 'object' && globalBudget.limits
      ? globalBudget.limits
      : globalBudget || {};
  const out = {};
  for (const key of BUDGET_LIMIT_KEYS) {
    const value = limits[key];
    if (
      value !== null &&
      value !== undefined &&
      value !== '' &&
      Number.isFinite(Number(value)) &&
      Number(value) > 0
    ) {
      out[key] = Number(value);
    }
  }
  return out;
}

/** 预算夹紧：返回被全局上限压低的字段与提示（不静默）。 */
export function clampAutomationBudget(limits = {}, globalBudget = null) {
  const ceiling = ceilingOf(globalBudget);
  const applied = {};
  const clamped = [];
  for (const key of BUDGET_LIMIT_KEYS) {
    const raw = limits[key];
    if (raw === null || raw === undefined || raw === '') continue;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) continue;
    if (ceiling[key] !== undefined && value > ceiling[key]) {
      applied[key] = ceiling[key];
      clamped.push(key);
    } else {
      applied[key] = value;
    }
  }
  return { limits: applied, clamped, notice: clamped.length ? clampNotice(clamped) : '' };
}

export function clampNotice(keys) {
  const labels = { maxTokens: 'Token 上限', maxCostUsd: '费用上限', maxDurationMs: '总时长' };
  return t('已按全局预算上限夹紧：{keys}', {
    keys: (Array.isArray(keys) ? keys : []).map((key) => labels[key] || key).join('、'),
  });
}

function parseParamLines(text) {
  const params = {};
  const problems = [];
  let count = 0;
  for (const line of String(text || '')
    .split('\n')
    .map((item) => item.trim())
    .filter(Boolean)) {
    const index = line.indexOf('=');
    if (index <= 0) {
      problems.push(t('参数格式应为 key=value：{line}', { line: line.slice(0, 24) }));
      continue;
    }
    const key = line.slice(0, index).trim();
    const value = line.slice(index + 1).trim();
    if (
      !/^[A-Za-z_][A-Za-z0-9_-]{0,31}$/.test(key) ||
      ['__proto__', 'constructor', 'prototype', 'secret', 'fullAccess'].includes(key)
    ) {
      problems.push(t('参数名不合法：{key}', { key: key.slice(0, 24) }));
      continue;
    }
    if (count >= 12) {
      problems.push(t('参数最多 12 个'));
      break;
    }
    params[key] = value.slice(0, 200);
    count += 1;
  }
  return { params, problems };
}

/**
 * 校验自动化创建/修改表单并生成请求体。
 * fullAccess 永远不发送 true（请求体固定 fullAccess:false）；
 * sandbox 只允许继承全局或更严格；GitHub 不可选。
 */
// eslint-disable-next-line complexity -- 保存授权表单按类型/权限/预算/参数逐项校验，集中一处便于与后端对齐。
export function validateAutomationForm(
  form = {},
  { globalBudget = null, globalSandbox = 'off', editing = false, template = null } = {},
) {
  const problems = [];
  const name = String(form.name || '')
    .trim()
    .slice(0, 60);
  if (!name) problems.push(t('自动化需要一个名字'));
  const workflowId = String(form.workflowId || '').trim();
  if (!workflowId) problems.push(t('先选一个工作流模板'));
  else if (template === null && form.templateRequired === true)
    problems.push(t('绑定的模板不存在：{id}', { id: workflowId }));
  const type = String(form.type || 'manual');
  if (type === 'github') {
    problems.push(t('GitHub 自动化在 Phase 4 保持关闭（需网络台账与批准）'));
  } else if (!TRIGGER_TYPES.includes(type)) {
    problems.push(t('未知自动化类型'));
  }
  if (form.fullAccess === true || form.permissions?.fullAccess === true) {
    problems.push(t('自动化不允许完全访问权限'));
  }
  const everySec = Number(form.everySec);
  if (type === 'schedule' && (!Number.isInteger(everySec) || everySec < 60 || everySec > 604800)) {
    problems.push(t('定时自动化间隔必须在 60–604800 秒之间'));
  }
  const paths = String(form.paths || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (type === 'file') {
    if (!paths.length) problems.push(t('文件自动化至少需要一个监听路径'));
    if (paths.length > 8) problems.push(t('文件自动化最多 8 个路径'));
    for (const item of paths) {
      if (item.length > 300 || item.includes('..') || /[\u0000-\u001f\u007f]/.test(item)) {
        problems.push(t('文件触发路径不合法'));
        break;
      }
    }
  }
  const debounceSec = Number(form.debounceSec);
  if (type === 'file' && (!Number.isInteger(debounceSec) || debounceSec < 5 || debounceSec > 3600)) {
    problems.push(t('去抖必须在 5–3600 秒之间'));
  }
  const minIntervalSec = Number(form.minIntervalSec);
  if (!Number.isInteger(minIntervalSec) || minIntervalSec < 0 || minIntervalSec > 3600) {
    problems.push(t('最小间隔必须在 0–3600 秒之间'));
  }
  const maxRunsPerHour = Number(form.maxRunsPerHour);
  if (!Number.isInteger(maxRunsPerHour) || maxRunsPerHour < 1 || maxRunsPerHour > 240) {
    problems.push(t('每小时上限必须在 1–240 之间'));
  }
  const { params, problems: paramProblems } = parseParamLines(form.paramsText);
  problems.push(...paramProblems);
  const sandboxMode = SANDBOX_MODES.includes(form.sandboxMode) ? form.sandboxMode : 'inherit';
  if (!isSandboxAllowed(sandboxMode, globalSandbox)) {
    problems.push(t('沙箱策略只能继承全局或更严格'));
  }
  const rawLimits = {
    maxTokens: form.maxTokens,
    maxCostUsd: form.maxCostUsd,
    maxDurationMs: form.maxDurationMs,
  };
  for (const raw of Object.values(rawLimits)) {
    if (raw === null || raw === undefined || String(raw).trim() === '') continue;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) {
      problems.push(t('预算必须是大于 0 的数字'));
      break;
    }
  }
  const clampedBudget = clampAutomationBudget(rawLimits, globalBudget);
  const hasBudget = Object.keys(clampedBudget.limits).length > 0 || Boolean(form.policy);
  if (problems.length) {
    return { ok: false, problems: problems.slice(0, 6), payload: null, clamped: [], clampNotice: '' };
  }
  const payload = {
    name,
    workflowId,
    type,
    enabled: form.enabled !== false,
    params,
    schedule: { everySec: Number.isInteger(everySec) ? everySec : 900 },
    files: {
      paths,
      debounceSec: Number.isInteger(debounceSec) ? debounceSec : 30,
      recursive: form.recursive !== false,
    },
    limits: {
      minIntervalSec: Number.isInteger(minIntervalSec) ? minIntervalSec : 60,
      maxRunsPerHour: Number.isInteger(maxRunsPerHour) ? maxRunsPerHour : 6,
    },
    permissions: { fullAccess: false, sandboxMode },
    budget: hasBudget
      ? {
          policy: ['stop', 'ask', 'degrade'].includes(form.policy) ? form.policy : 'stop',
          limits: clampedBudget.limits,
        }
      : null,
    inboxPolicy: {
      onApprovalTimeout: form.inboxTimeout === 'complete' ? 'complete' : 'cancel',
      notifyOnFailure: form.notifyOnFailure !== false,
    },
    graphPin: form.graphPin === 'latest' ? 'latest' : 'pinned',
    confirm: true,
    ...(editing ? {} : {}),
  };
  const secret = String(form.secret || '').trim();
  if (type === 'webhook' && secret) payload.secret = secret.slice(0, 64);
  if (type === 'webhook' && form.clearSecret === true) payload.clearSecret = true;
  return {
    ok: true,
    problems: [],
    payload,
    clamped: clampedBudget.clamped,
    clampNotice: clampedBudget.notice,
  };
}

/** 从当前草稿保存自动化：只提交触发/权限/预算等授权信息并显式 confirm。 */
// eslint-disable-next-line complexity -- 草稿保存合并 trigger 预算/收件箱策略/类型，集中一处避免空 limits 覆盖。
export function buildDraftAutomationPayload(form, { baseRevision, draftTrigger = null } = {}) {
  const checked = validateAutomationForm(
    { ...form, workflowId: form.workflowId || '__draft__', templateRequired: false },
    { globalBudget: form.globalBudget, globalSandbox: form.globalSandbox, editing: false },
  );
  if (!checked.ok) return checked;
  const { workflowId: _ignored, budget: restBudgetRaw, inboxPolicy: restInboxRaw, ...rest } = checked.payload;
  const nodeType = TRIGGER_TYPES.includes(rest.type)
    ? rest.type
    : draftTrigger && TRIGGER_TYPES.includes(draftTrigger.type)
      ? draftTrigger.type
      : rest.type;
  const draftBudget =
    draftTrigger?.budget && typeof draftTrigger.budget === 'object' && !Array.isArray(draftTrigger.budget)
      ? draftTrigger.budget
      : null;
  const restBudget = restBudgetRaw && typeof restBudgetRaw === 'object' ? restBudgetRaw : null;
  const mergedLimits = {
    ...(draftBudget?.limits && typeof draftBudget.limits === 'object' ? draftBudget.limits : {}),
    ...(restBudget?.limits && typeof restBudget.limits === 'object' ? restBudget.limits : {}),
  };
  const hasBudget =
    Object.keys(mergedLimits).length > 0 ||
    Boolean(draftBudget) ||
    Boolean(restBudget && restBudget.policy && restBudget.policy !== 'stop');
  const mergedBudget = hasBudget
    ? {
        policy: ['stop', 'ask', 'degrade'].includes(restBudget?.policy)
          ? restBudget.policy
          : ['stop', 'ask', 'degrade'].includes(draftBudget?.policy)
            ? draftBudget.policy
            : 'stop',
        limits: mergedLimits,
      }
    : null;
  const inboxPolicy = {
    ...(draftTrigger?.inboxPolicy && typeof draftTrigger.inboxPolicy === 'object'
      ? draftTrigger.inboxPolicy
      : {}),
    ...(restInboxRaw && typeof restInboxRaw === 'object' ? restInboxRaw : {}),
  };
  const triggerBase = draftTrigger && typeof draftTrigger === 'object' ? { ...draftTrigger } : {};
  const top = {
    ...rest,
    type: nodeType,
    baseRevision: Number(baseRevision) || 1,
    confirm: true,
    inboxPolicy,
    ...(mergedBudget ? { budget: mergedBudget } : {}),
  };
  return {
    ...checked,
    payload: {
      ...top,
      trigger: {
        ...triggerBase,
        ...rest,
        type: nodeType,
        inboxPolicy,
        ...(mergedBudget ? { budget: mergedBudget } : {}),
      },
    },
  };
}

export function reauthorizationNotice(item) {
  if (!item?.needsReauthorization) return '';
  return t('模板已产生新版本（v{current}），当前绑定 v{pinned}，需重新授权后才会按新版本运行。', {
    pinned: Number(item.workflowVersion || item.status?.templateVersionPinned || 0),
    current: Number(item.status?.templateVersionCurrent || 0),
  });
}
