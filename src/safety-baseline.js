/**
 * 安全与资源边界状态 + 「推荐安全基线」（P2-6 批次 3）。
 *
 * 原则：
 * - 只展示当前配置事实，不把默认关闭说成已开启；
 * - 基线只在用户显式点击/调用时生效，保存原设置以便一键恢复；
 * - 基线必须跨平台安全：沙箱用 `prefer`（无机制时退回未隔离但不会拒绝启动），
 *   网络保持允许（云端 Harness 需要联网调用模型）；资源上限只在平台确有能力
 *   （Linux 用户级 systemd-run）时才启用，否则保持原值并明确说明，避免把机器
 *   上所有运行都变成「要求资源上限但无法提供」而拒绝启动；
 * - 不修改历史保留条数，避免恢复时触发删除已有记录。
 */

export const RECOMMENDED_BASELINE = Object.freeze({
  sandbox: Object.freeze({ mode: 'prefer', allowNetwork: true }),
  budget: Object.freeze({
    policy: 'stop',
    limits: Object.freeze({
      maxDurationMs: 1_800_000,
      maxRounds: 6,
      maxAgents: 8,
      maxOutputChars: 500_000,
      maxConcurrent: 4,
    }),
  }),
  allowFullAccess: false,
  autoResume: false,
  citationPolicy: 'warn',
});

export const RECOMMENDED_RESOURCE_LIMITS = Object.freeze({
  memoryMb: 2048,
  tasks: 512,
  cpuPercent: 80,
});

const SANDBOX_MODE_TEXT = {
  off: '关闭（不隔离）',
  prefer: '优先使用沙箱',
  required: '强制使用沙箱',
};

function hasLimit(limits) {
  if (!limits || typeof limits !== 'object') return false;
  return Object.values(limits).some((value) => Number.isFinite(Number(value)) && Number(value) > 0);
}

function hasResourceLimits(limits) {
  if (!limits || typeof limits !== 'object') return false;
  return ['memoryMb', 'tasks', 'cpuPercent'].some(
    (key) => Number.isFinite(Number(limits[key])) && Number(limits[key]) > 0,
  );
}

function resourceLimitsText(limits, limitsOn) {
  if (!limitsOn) return '未启用（0 = 不限；Linux 可用 systemd-run，Windows/macOS 无等价机制）';
  return `内存 ${Number(limits.memoryMb) || 0} MB · 进程 ${Number(limits.tasks) || 0} · CPU ${Number(limits.cpuPercent) || 0}%`;
}

function budgetText(budget, budgetOn) {
  return `策略 ${budget.policy || 'stop'} · ${budgetOn ? '已设置上限' : '未设置上限'}`;
}

const SANDBOX_MODE_TEXT_EN = {
  off: 'off (no isolation)',
  prefer: 'prefer sandbox',
  required: 'require sandbox',
};

const resourceLimitsTextEn = (limits, limitsOn) =>
  limitsOn
    ? `memory ${Number(limits.memoryMb) || 0} MB · tasks ${Number(limits.tasks) || 0} · CPU ${Number(limits.cpuPercent) || 0}%`
    : 'not enabled (0 = unlimited; systemd-run on Linux; no equivalent on Windows/macOS)';

const budgetTextEn = (budget, budgetOn) =>
  `policy ${budget.policy || 'stop'} · ${budgetOn ? 'limits configured' : 'no limits configured'}`;

/** 给设置页/体检页用的边界摘要（纯展示，不改变任何设置）。 */
// eslint-disable-next-line complexity -- 边界项是固定表格映射（中英双语字段），逐项三元比抽象工厂更直观。
export function baselineSummary(settings) {
  const s = settings && typeof settings === 'object' ? settings : {};
  const sandbox = s.sandbox || { mode: 'off', allowNetwork: true };
  const limits = s.resourceLimits || { memoryMb: 0, tasks: 0, cpuPercent: 0 };
  const budget = s.budget || { policy: 'stop', limits: {} };
  const sandboxMode = ['off', 'prefer', 'required'].includes(sandbox.mode) ? sandbox.mode : 'off';
  const limitsOn = hasResourceLimits(limits);
  const budgetOn = hasLimit(budget.limits);
  const items = [
    {
      key: 'sandbox',
      label: '沙箱隔离',
      labelEn: 'Sandbox isolation',
      ok: sandboxMode !== 'off',
      text: `模式：${SANDBOX_MODE_TEXT[sandboxMode] || sandboxMode}（${sandboxMode}）`,
      textEn: `mode: ${SANDBOX_MODE_TEXT_EN[sandboxMode] || sandboxMode} (${sandboxMode})`,
    },
    {
      key: 'sandboxNetwork',
      label: '沙箱网络',
      labelEn: 'Sandbox network',
      ok: true,
      text:
        sandboxMode === 'off'
          ? '未隔离（网络不受限）'
          : sandbox.allowNetwork === false
            ? '禁止联网'
            : '允许联网',
      textEn:
        sandboxMode === 'off'
          ? 'not isolated (network unrestricted)'
          : sandbox.allowNetwork === false
            ? 'network disabled'
            : 'network allowed',
    },
    {
      key: 'resourceLimits',
      label: '资源上限',
      labelEn: 'Resource limits',
      ok: limitsOn,
      text: resourceLimitsText(limits, limitsOn),
      textEn: resourceLimitsTextEn(limits, limitsOn),
    },
    {
      key: 'budget',
      label: '运行预算',
      labelEn: 'Run budget',
      ok: budgetOn,
      text: budgetText(budget, budgetOn),
      textEn: budgetTextEn(budget, budgetOn),
    },
    {
      key: 'history',
      label: '历史保留',
      labelEn: 'History retention',
      ok: true,
      text: `侧栏显示 ${Number(s.historyLimit) || 0} 条 · 磁盘保留 ${Number(s.historyRetentionRuns) || 0} 条`,
      textEn: `sidebar shows ${Number(s.historyLimit) || 0} · disk keeps ${Number(s.historyRetentionRuns) || 0}`,
    },
    {
      key: 'fullAccess',
      label: '完全访问开关',
      labelEn: 'Full access switch',
      ok: s.allowFullAccess !== true,
      text: s.allowFullAccess === true ? '已允许为单次任务申请（高风险）' : '未开启',
      textEn: s.allowFullAccess === true ? 'allowed per-run on request (high risk)' : 'off',
    },
    {
      key: 'autoResume',
      label: '崩溃后自动恢复',
      labelEn: 'Auto resume after crash',
      ok: true,
      text: s.autoResume === true ? '已开启（启动时会自动续跑）' : '关闭',
      textEn: s.autoResume === true ? 'on (auto-resumes on start)' : 'off',
    },
  ];
  const missing = [];
  if (sandboxMode === 'off') missing.push('sandbox');
  if (!limitsOn) missing.push('resourceLimits');
  if (!budgetOn) missing.push('budget');
  if (s.allowFullAccess === true) missing.push('allowFullAccess');
  return {
    active: s.safetyBaseline?.active === true,
    appliedAt: s.safetyBaseline?.appliedAt || '',
    limitsSupported: s.safetyBaseline?.limitsSupported === true,
    items,
    missing,
  };
}

function backupOf(settings) {
  return {
    sandbox: settings.sandbox || { mode: 'off', allowNetwork: true },
    resourceLimits: settings.resourceLimits || { memoryMb: 0, tasks: 0, cpuPercent: 0 },
    budget: settings.budget || { policy: 'stop', limits: {} },
    allowFullAccess: settings.allowFullAccess === true,
    autoResume: settings.autoResume === true,
    citationPolicy: settings.citationPolicy || 'warn',
  };
}

/** 生成启用基线的补丁；重复启用不会覆盖最初保存的原设置。 */
export function applyBaseline(settings, { limitsSupported = false, now = '' } = {}) {
  const current = settings && typeof settings === 'object' ? settings : {};
  const existingBackup =
    current.safetyBaseline?.active === true && current.safetyBaseline?.backup
      ? current.safetyBaseline.backup
      : null;
  const backup = existingBackup || backupOf(current);
  const patch = {
    sandbox: { ...RECOMMENDED_BASELINE.sandbox },
    resourceLimits: limitsSupported ? { ...RECOMMENDED_RESOURCE_LIMITS } : current.resourceLimits,
    budget: {
      policy: RECOMMENDED_BASELINE.budget.policy,
      // 保留用户已经设过的 Token / 费用上限等额外项，只补齐推荐项。
      limits: { ...(current.budget?.limits || {}), ...RECOMMENDED_BASELINE.budget.limits },
    },
    allowFullAccess: RECOMMENDED_BASELINE.allowFullAccess,
    autoResume: RECOMMENDED_BASELINE.autoResume,
    citationPolicy: RECOMMENDED_BASELINE.citationPolicy,
    safetyBaseline: {
      active: true,
      appliedAt: String(now || new Date().toISOString()).slice(0, 40),
      limitsSupported: limitsSupported === true,
      backup,
    },
  };
  const limitations = [
    '沙箱采用「优先」：本机有可用机制时隔离，没有时退回未隔离并在运行记录中说明；Windows 默认没有可用沙箱机制，设为「强制」会让运行拒绝启动。',
    '沙箱内网络保持允许：云端 Harness 需要联网调用模型；如确认本机机制支持网络隔离，可在设置里手动关闭后再测试。',
    limitsSupported
      ? '资源上限已启用：内存 2048 MB、进程数 512、CPU 80%；超出时由 systemd-run cgroup 限制。'
      : '资源上限保持原值：本机没有可用的 systemd-run 用户级 cgroup（Windows/macOS 无等价机制），强行开启会导致运行被拒绝启动。',
    '预算上限（30 分钟 / 6 轮 / 8 个 Agent / 50 万字输出 / 4 并发）只影响后续新运行；不会删除现有 ~/.icolink 数据。',
    '可随时点「恢复启用前设置」还原启用前的沙箱、资源上限、预算与开关配置。',
  ];
  const limitationsEn = [
    'Sandbox uses prefer: it isolates when a mechanism is available and otherwise falls back to unisolated with a note on the run record; Windows has no available sandbox mechanism by default, and required would refuse to start runs.',
    'Network stays allowed inside the sandbox because cloud harnesses need network access to call models; disable it manually only if your mechanism supports network isolation.',
    limitsSupported
      ? 'Resource limits enabled: 2048 MB memory, 512 tasks, 80% CPU; enforced by systemd-run cgroup.'
      : 'Resource limits keep their previous values: no usable user-level systemd-run cgroup on this machine (no equivalent on Windows/macOS), forcing it would make runs refuse to start.',
    'Budget limits (30 minutes / 6 rounds / 8 agents / 500k chars output / 4 concurrent) only affect future runs; existing ~/.icolink data is never deleted.',
    'You can click Restore previous settings at any time to restore the sandbox, resource limits, budget, and switches from before applying.',
  ];
  return { patch, limitations, limitationsEn, backup };
}

/** 恢复启用基线前保存的原设置；没有有效备份时返回 null 补丁。 */
export function restoreBaseline(settings) {
  const state = settings?.safetyBaseline;
  if (!state || state.active !== true || !state.backup || typeof state.backup !== 'object') {
    return { patch: null, restored: false, limitations: [], limitationsEn: [] };
  }
  const backup = state.backup;
  return {
    restored: true,
    patch: {
      sandbox: backup.sandbox,
      resourceLimits: backup.resourceLimits,
      budget: backup.budget,
      allowFullAccess: backup.allowFullAccess === true,
      autoResume: backup.autoResume === true,
      citationPolicy: ['warn', 'strict', 'off'].includes(backup.citationPolicy)
        ? backup.citationPolicy
        : 'warn',
      safetyBaseline: {
        active: false,
        appliedAt: '',
        limitsSupported: false,
        backup: null,
      },
    },
    limitations: ['已恢复启用推荐安全基线前的设置。'],
    limitationsEn: ['Restored the settings from before the recommended safety baseline was applied.'],
  };
}
