/**
 * Phase F3 纯模型：trigger 节点属性表单、校验与摘要（不读 DOM、不发请求）。
 * 与后端 Draft/Patch 契约一致：类型 manual/schedule/file/webhook/runComplete/mcp，
 * GitHub 保持禁用；secret 永不回显/写入草稿；fullAccess 永远 false。
 */
import { t } from '../i18n.js';

export const TRIGGER_TYPES = Object.freeze(['manual', 'schedule', 'file', 'webhook', 'runComplete', 'mcp']);

export const TRIGGER_TYPE_LABEL = {
  manual: '仅手动',
  schedule: '定时',
  file: '文件变化',
  webhook: '外部事件',
  runComplete: '运行完成',
  mcp: 'MCP 调用',
  github: 'GitHub（未启用）',
};

export const TRIGGER_TYPE_HINT = {
  manual: '只在你点击「立即运行」时触发',
  schedule: '按固定间隔触发（60–604800 秒）',
  file: '监听工作区内的文件变化',
  webhook: '由本机调用事件入口触发（口令只写不回显）',
  runComplete: '上游运行结束后触发',
  mcp: '由 MCP 客户端显式触发',
  github: 'GitHub 触发在 Phase 4 保持关闭（需网络台账与批准）',
};

export const SANDBOX_MODES = Object.freeze(['inherit', 'off', 'prefer', 'required']);
export const SANDBOX_LABEL = {
  inherit: '继承全局',
  off: '关闭沙箱',
  prefer: '优先沙箱',
  required: '强制沙箱',
};
export const RUN_COMPLETE_STATES = Object.freeze(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);

const SANDBOX_RANK = { off: 0, prefer: 1, required: 2 };
const MAX_PATHS = 8;
const MAX_PATH_LEN = 300;
const MAX_PARAMS = 12;
const PARAM_KEY_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,31}$/;

export function triggerTypeOptions() {
  return [
    ...TRIGGER_TYPES.map((id) => ({
      id,
      label: t(TRIGGER_TYPE_LABEL[id]),
      hint: t(TRIGGER_TYPE_HINT[id]),
      disabled: false,
    })),
    {
      id: 'github',
      label: t(TRIGGER_TYPE_LABEL.github),
      hint: t(TRIGGER_TYPE_HINT.github),
      disabled: true,
    },
  ];
}

export function isSandboxAllowed(selected, globalMode = 'off') {
  const mode = SANDBOX_MODES.includes(selected) ? selected : 'inherit';
  if (mode === 'inherit') return true;
  const base = SANDBOX_MODES.includes(globalMode) && globalMode !== 'inherit' ? globalMode : 'off';
  return SANDBOX_RANK[mode] >= SANDBOX_RANK[base];
}

export function sandboxModeOptions(globalMode = 'off') {
  return SANDBOX_MODES.map((id) => ({
    id,
    label: t(SANDBOX_LABEL[id]),
    disabled: !isSandboxAllowed(id, globalMode),
  }));
}

function parseParamsText(raw) {
  const params = {};
  const problems = [];
  const lines = String(raw ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  let count = 0;
  for (const line of lines) {
    const index = line.indexOf('=');
    if (index <= 0) {
      problems.push(t('参数格式应为 key=value：{line}', { line: line.slice(0, 24) }));
      continue;
    }
    const key = line.slice(0, index).trim();
    const value = line.slice(index + 1).trim();
    if (
      !PARAM_KEY_RE.test(key) ||
      ['__proto__', 'constructor', 'prototype', 'secret', 'fullAccess'].includes(key)
    ) {
      problems.push(t('参数名不合法：{key}', { key: key.slice(0, 24) }));
      continue;
    }
    if (count >= MAX_PARAMS) {
      problems.push(t('参数最多 12 个'));
      break;
    }
    params[key] = value.slice(0, 200);
    count += 1;
  }
  return { params, problems };
}

function paramLines(params) {
  return Object.entries(params && typeof params === 'object' ? params : {})
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
}

function numberOrNull(raw) {
  const text = String(raw ?? '').trim();
  if (text === '') return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : NaN;
}

/** 从草稿/Draft 节点读出表单初值（敏感字段永不回显）。 */
// eslint-disable-next-line complexity -- 缺省字段归一（旧记录/摘要）线性兜底。
export function triggerFormFromNode(node) {
  const trigger = node?.trigger && typeof node.trigger === 'object' ? node.trigger : {};
  const type = TRIGGER_TYPES.includes(trigger.type) ? trigger.type : 'manual';
  const limits = trigger.limits || {};
  const budget = trigger.budget || {};
  return {
    type,
    enabled: trigger.enabled === true,
    everySec: Number(trigger.schedule?.everySec ?? 900),
    paths: (Array.isArray(trigger.files?.paths) ? trigger.files.paths : []).join('\n'),
    debounceSec: Number(trigger.files?.debounceSec ?? 30),
    recursive: trigger.files?.recursive !== false,
    minIntervalSec: Number(limits.minIntervalSec ?? 60),
    maxRunsPerHour: Number(limits.maxRunsPerHour ?? 6),
    params: paramLines(trigger.params),
    sandboxMode: SANDBOX_MODES.includes(trigger.permissions?.sandboxMode)
      ? trigger.permissions.sandboxMode
      : 'inherit',
    policy: ['stop', 'ask', 'degrade'].includes(budget.policy) ? budget.policy : 'stop',
    maxTokens: budget.limits?.maxTokens ?? '',
    maxCostUsd: budget.limits?.maxCostUsd ?? '',
    inboxTimeout: trigger.inboxPolicy?.onApprovalTimeout === 'complete' ? 'complete' : 'cancel',
    notifyOnFailure: trigger.inboxPolicy?.notifyOnFailure !== false,
    runStates: (Array.isArray(trigger.runComplete?.onStates) && trigger.runComplete.onStates.length
      ? trigger.runComplete.onStates
      : ['COMPLETED', 'FAILED', 'TIMED_OUT']
    ).join(','),
    graphPin: trigger.graphPin === 'latest' ? 'latest' : 'pinned',
  };
}

/**
 * 校验并构造 updateTrigger 的 trigger 对象。
 * form 中字段缺省时回退 node 当前值；fullAccess 始终 false；secret 字段一律拒绝。
 */
// eslint-disable-next-line complexity -- trigger 各类型字段/权限/预算/参数逐项校验，集中一处便于与后端对齐。
export function buildTriggerPatch(node, form = {}, { globalSandbox = 'off' } = {}) {
  const base = triggerFormFromNode(node);
  const pick = (key, fallback) => (Object.prototype.hasOwnProperty.call(form, key) ? form[key] : fallback);
  const problems = [];
  const type = String(pick('type', base.type) || 'manual');
  if (type === 'github') {
    problems.push(t('GitHub 触发器在 Phase 4 保持关闭（需网络台账与批准）'));
  } else if (!TRIGGER_TYPES.includes(type)) {
    problems.push(t('未知触发器类型'));
  }
  if (Object.prototype.hasOwnProperty.call(form, 'secret')) {
    problems.push(t('口令是只写字段，不能写入草稿或模板'));
  }
  if (form.fullAccess === true || form.permissions?.fullAccess === true) {
    problems.push(t('自动化不允许完全访问权限'));
  }
  const enabled = pick('enabled', base.enabled) === true || pick('enabled', base.enabled) === 'true';
  const everySec = Number(pick('everySec', base.everySec));
  if (type === 'schedule' && (!Number.isInteger(everySec) || everySec < 60 || everySec > 604800)) {
    problems.push(t('定时触发器间隔必须在 60–604800 秒之间'));
  }
  const paths = String(pick('paths', base.paths) || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (type === 'file') {
    if (!paths.length) problems.push(t('文件触发器至少需要一个监听路径'));
    if (paths.length > MAX_PATHS) problems.push(t('文件触发器最多 8 个路径'));
    for (const item of paths) {
      if (item.length > MAX_PATH_LEN || item.includes('..') || /[\u0000-\u001f\u007f]/.test(item)) {
        problems.push(t('文件触发路径不合法'));
        break;
      }
    }
  }
  const debounceSec = Number(pick('debounceSec', base.debounceSec));
  if (type === 'file' && (!Number.isInteger(debounceSec) || debounceSec < 0 || debounceSec > 300)) {
    problems.push(t('去抖必须在 0–300 秒之间'));
  }
  const minIntervalSec = Number(pick('minIntervalSec', base.minIntervalSec));
  const maxRunsPerHour = Number(pick('maxRunsPerHour', base.maxRunsPerHour));
  if (!Number.isInteger(minIntervalSec) || minIntervalSec < 0 || minIntervalSec > 3600) {
    problems.push(t('最小间隔必须在 0–3600 秒之间'));
  }
  if (!Number.isInteger(maxRunsPerHour) || maxRunsPerHour < 1 || maxRunsPerHour > 240) {
    problems.push(t('每小时上限必须在 1–240 之间'));
  }
  const parsedParams = parseParamsText(pick('params', base.params));
  problems.push(...parsedParams.problems);
  const sandboxMode = String(pick('sandboxMode', base.sandboxMode) || 'inherit');
  if (!SANDBOX_MODES.includes(sandboxMode)) {
    problems.push(t('沙箱模式不合法'));
  } else if (!isSandboxAllowed(sandboxMode, globalSandbox)) {
    problems.push(t('沙箱策略只能继承全局或更严格'));
  }
  const maxTokens = numberOrNull(pick('maxTokens', base.maxTokens));
  const maxCostUsd = numberOrNull(pick('maxCostUsd', base.maxCostUsd));
  if (Number.isNaN(maxTokens) || Number.isNaN(maxCostUsd)) {
    problems.push(t('预算必须是大于 0 的数字'));
  }
  if (problems.length) return { ok: false, problems: problems.slice(0, 6), trigger: null };
  const limits = {
    ...(node?.trigger?.budget?.limits && typeof node.trigger.budget.limits === 'object'
      ? node.trigger.budget.limits
      : {}),
  };
  if (maxTokens !== null) limits.maxTokens = maxTokens;
  else delete limits.maxTokens;
  if (maxCostUsd !== null) limits.maxCostUsd = maxCostUsd;
  else delete limits.maxCostUsd;
  const runStates = String(pick('runStates', base.runStates) || '')
    .split(',')
    .map((state) => state.trim())
    .filter((state) => RUN_COMPLETE_STATES.includes(state));
  const trigger = {
    type,
    enabled,
    schedule: { everySec: Number.isInteger(everySec) ? everySec : 900 },
    files: {
      paths,
      debounceSec: Number.isInteger(debounceSec) ? debounceSec : 30,
      recursive: pick('recursive', base.recursive) === true || pick('recursive', base.recursive) === 'true',
    },
    limits: {
      minIntervalSec: Number.isInteger(minIntervalSec) ? minIntervalSec : 60,
      maxRunsPerHour: Number.isInteger(maxRunsPerHour) ? maxRunsPerHour : 6,
    },
    params: parsedParams.params,
    permissions: { fullAccess: false, sandboxMode },
    budget: {
      policy: ['stop', 'ask', 'degrade'].includes(pick('policy', base.policy))
        ? pick('policy', base.policy)
        : 'stop',
      limits,
    },
    inboxPolicy: {
      ...(node?.trigger?.inboxPolicy && typeof node.trigger.inboxPolicy === 'object'
        ? node.trigger.inboxPolicy
        : {}),
      onApprovalTimeout: pick('inboxTimeout', base.inboxTimeout) === 'complete' ? 'complete' : 'cancel',
      notifyOnFailure:
        pick('notifyOnFailure', base.notifyOnFailure) === true ||
        pick('notifyOnFailure', base.notifyOnFailure) === 'true',
    },
    graphPin: pick('graphPin', base.graphPin) === 'latest' ? 'latest' : 'pinned',
    ...(type === 'runComplete'
      ? {
          runComplete: {
            ...(node?.trigger?.runComplete && typeof node.trigger.runComplete === 'object'
              ? node.trigger.runComplete
              : {}),
            onStates: runStates.length ? runStates : ['COMPLETED', 'FAILED', 'TIMED_OUT'],
          },
        }
      : {}),
  };
  return { ok: true, problems: [], trigger };
}

export function buildTriggerOps(node, dirty = {}, options = {}) {
  if (!node || node.kind !== 'trigger') return { ok: false, ops: [], problems: [] };
  if (!Object.keys(dirty || {}).length) return { ok: true, ops: [], problems: [] };
  const result = buildTriggerPatch(node, dirty, options);
  if (!result.ok) return { ok: false, ops: [], problems: result.problems };
  return {
    ok: true,
    problems: [],
    ops: [{ op: 'updateTrigger', nodeId: node.id, trigger: result.trigger }],
  };
}

/** 新增 trigger 的 op：不带 nodeId 时后端会创建并自动接到根节点。 */
export function addTriggerOp() {
  return {
    op: 'updateTrigger',
    trigger: { type: 'manual', enabled: false, permissions: { fullAccess: false, sandboxMode: 'inherit' } },
  };
}

export function triggerSummaryParts(trigger) {
  if (!trigger || typeof trigger !== 'object') return [];
  const type = TRIGGER_TYPES.includes(trigger.type) ? trigger.type : 'manual';
  const parts = [t(TRIGGER_TYPE_LABEL[type])];
  if (type === 'schedule') {
    parts.push(t('每 {n} 秒', { n: Number(trigger.schedule?.everySec ?? 900) }));
  } else if (type === 'file') {
    const count = Array.isArray(trigger.files?.paths) ? trigger.files.paths.length : 0;
    parts.push(t('{n} 个监听路径', { n: count }));
  } else if (type === 'webhook') {
    parts.push(t('口令只写不回显'));
  } else if (type === 'runComplete') {
    parts.push(t('运行结束后触发'));
  }
  parts.push(trigger.enabled === true ? t('已启用') : t('未启用'));
  return parts;
}

export function triggerNodeView(node) {
  const trigger = node?.trigger && typeof node.trigger === 'object' ? node.trigger : null;
  const isTrigger = node?.kind === 'trigger' || Boolean(trigger);
  if (!isTrigger) return null;
  const data = trigger || { type: 'manual', enabled: false };
  const type = TRIGGER_TYPES.includes(data.type) ? data.type : data.type === 'github' ? 'github' : 'manual';
  const enabled = data.enabled === true;
  return {
    isTrigger: true,
    type,
    typeLabel: t(TRIGGER_TYPE_LABEL[type] || '仅手动'),
    enabled,
    statusLabel: type === 'github' ? t('未启用') : enabled ? t('自动化启用') : t('仅手动'),
    summary: triggerSummaryParts({ ...data, type }).join(' · '),
  };
}
