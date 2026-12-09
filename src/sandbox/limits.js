/**
 * 资源上限（A-407 的另一半）：内存、进程数、CPU 配额。
 *
 * 为什么和沙箱分开：沙箱管「能碰到什么」（文件 / 网络），资源上限管「能吃掉多少」
 * （内存 / 进程数 / CPU）。两者机制完全不同——bwrap 不做 cgroup，systemd 才是。
 *
 * 平台事实：
 * - Linux：`systemd-run --user --scope -p MemoryMax=… -p TasksMax=… -p CPUQuota=…`
 *   可用（需要用户级 systemd）。容器里通常没有 systemd，探测会如实报不可用。
 * - macOS / Windows：没有 stdlib 可达的等价机制（Windows 要 Job Object，见沙箱
 *   一节的说明），因此**不支持**，不会假装限了。
 *
 * 与沙箱同样的失败语义：用户要求上限但本机做不到时拒绝启动，而不是静默不限制。
 */

import { spawnSync } from 'node:child_process';

import { findBinary } from './probe.js';

export const RESOURCE_LIMITS = Object.freeze({
  /** 单值上限，防止有人把 MemoryMax 写成天文数字。 */
  maxMemoryMb: 32 * 1024,
  maxTasks: 4096,
  maxCpuPercent: 400,
});

export const LIMIT_BACKENDS = Object.freeze([
  {
    id: 'systemd-run',
    platforms: ['linux'],
    binary: 'systemd-run',
    note: '用户级 systemd 的 scope 可用 cgroup 限制内存 / 进程数 / CPU',
  },
]);

/** 归一化用户设置：0 表示「不限」。非法值回落 0，不做宽容解析。 */
export function normalizeResourceLimits(raw, base = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const clamp = (value, max) => {
    const number = Number(value);
    if (!Number.isFinite(number) || number <= 0) return 0;
    return Math.min(Math.floor(number), max);
  };
  return {
    memoryMb: clamp(source.memoryMb ?? base.memoryMb ?? 0, RESOURCE_LIMITS.maxMemoryMb),
    tasks: clamp(source.tasks ?? base.tasks ?? 0, RESOURCE_LIMITS.maxTasks),
    cpuPercent: clamp(source.cpuPercent ?? base.cpuPercent ?? 0, RESOURCE_LIMITS.maxCpuPercent),
  };
}

export function limitsRequested(limits) {
  const normalized = normalizeResourceLimits(limits);
  return normalized.memoryMb > 0 || normalized.tasks > 0 || normalized.cpuPercent > 0;
}

/** 探测本机有没有可用的限制后端。 */
export function detectLimitBackend({
  platform = process.platform,
  pathValue = process.env.PATH || '',
  exists = null,
} = {}) {
  const options = exists ? { platform, pathValue, exists } : { platform, pathValue };
  const spec = LIMIT_BACKENDS.find((item) => item.platforms.includes(platform));
  const command = spec ? findBinary(spec.binary, options) : '';
  if (command) {
    return {
      available: true, command, backend: spec.id, note: spec.note,
    };
  }
  const note = platform === 'linux'
    ? '没有找到 systemd-run（或当前环境没有用户级 systemd）；资源上限不可用'
    : `${platform} 上没有标准库可达的资源上限机制（Windows 需要 Job Object，macOS 无等价工具）`;
  return {
    available: false, command: '', backend: '', note,
  };
}

/**
 * 把命令包成受限启动。
 *
 * 用 transient **service**（`--wait --pipe`）而不是 `--scope`：scope 是
 * 「命令先跑起来、再让 systemd 把它圈进 cgroup」，两者之间有竞态——CI 上真的
 * 出现过「64 MB 限额下 512 MB 分配照样完成」。service 的 cgroup 在 exec 之前
 * 就建好，`--pipe` 把 stdio 接回来，`--wait` 等它结束并传递退出码。
 *
 * `--quiet` 去掉 systemd 的噪声输出。`--` 之后原样承接命令，避免参数被 systemd
 * 当成自己的选项。
 *
 * @returns {{command: string, args: string[], backend: string, limits: object} | null}
 */
export function buildLimitedCommand({
  command,
  args = [],
  limits,
  backend = 'systemd-run',
  // 运行时探测出来的 scope：用户级不可用时用系统级（能跑才走到这里）。
  scope = 'user',
} = {}) {
  if (!command || typeof command !== 'string') return null;
  if (backend !== 'systemd-run') return null;
  const normalized = normalizeResourceLimits(limits);
  if (!limitsRequested(normalized)) return null;
  const props = [];
  if (normalized.memoryMb > 0) props.push('-p', `MemoryMax=${normalized.memoryMb}M`);
  if (normalized.tasks > 0) props.push('-p', `TasksMax=${normalized.tasks}`);
  if (normalized.cpuPercent > 0) props.push('-p', `CPUQuota=${normalized.cpuPercent}%`);
  return {
    command: 'systemd-run',
    args: [
      ...(scope === 'user' ? ['--user'] : []),
      '--quiet', '--wait', '--pipe',
      ...props,
      '--', command, ...(Array.isArray(args) ? args : []),
    ],
    backend,
    limits: normalized,
  };
}

/**
 * 运行时探测：光有 `systemd-run` 不代表能建 cgroup。
 *
 * 「二进制在」和「真的能限制」是两件事：容器里经常有 systemd-run 却没有
 * 用户级 systemd 或权限不足，这时它会在启动瞬间失败。所以要求上限之前先跑一次
 * `systemd-run --scope ... true`——成功才算可用，失败就如实说不可用。
 *
 * @returns {Promise<{available: boolean, runtime: boolean, scope: 'user'|'system'|'',
 *   command: string, backend: string, note: string}>}
 */
export async function probeLimitRuntime({
  platform = process.platform,
  pathValue = process.env.PATH || '',
  exists = null,
  spawnImpl = spawnSync,
  timeoutMs = 5_000,
} = {}) {
  const detection = detectLimitBackend({ platform, pathValue, exists });
  if (!detection.available) return { ...detection, runtime: false, scope: '' };

  const attempts = [
    { scope: 'user', args: ['--user', '--quiet', '--wait', '--pipe', '-p', 'MemoryMax=64M', '--', 'true'] },
    { scope: 'system', args: ['--quiet', '--wait', '--pipe', '-p', 'MemoryMax=64M', '--', 'true'] },
  ];
  for (const attempt of attempts) {
    try {
      const result = spawnImpl(detection.command, attempt.args, {
        timeout: timeoutMs,
        stdio: 'ignore',
        windowsHide: true,
      });
      if (result && result.status === 0) {
        return { ...detection, runtime: true, scope: attempt.scope };
      }
    } catch {
      /* 换下一种 scope */
    }
  }
  return {
    ...detection,
    runtime: false,
    scope: '',
    note: '找到了 systemd-run，但当前环境建不了 scope（没有用户级 systemd 或权限不足）；资源上限不可用',
  };
}

/**
 * 结算这次运行的资源策略。
 *
 * @returns {{ok: boolean, mode: 'off'|'enforced', backend: string, limits: object, reason: string}}
 *   `ok:false` = 要求上限但做不到，调用方必须拒绝启动。
 */
export function resolveLimitsPolicy({ requested = null, probe = null } = {}) {
  const limits = normalizeResourceLimits(requested);
  if (!limitsRequested(limits)) {
    return {
      ok: true, mode: 'off', backend: '', limits, reason: '未要求资源上限',
    };
  }
  const capability = probe || detectLimitBackend();
  // `runtime: false` 表示「跑过试探，建不了 scope」——这种情况必须按不可用处理，
  // 否则 required 会放行一个根本不会生效的启动。没带 runtime 字段的是注入的旧形状，
  // 仍然按「可用」处理（测试与外部调用方不必改）。
  if (capability.runtime === false) {
    return {
      ok: false,
      mode: 'off',
      backend: '',
      limits,
      reason: `要求资源上限但本机无法提供：${capability.note || 'systemd-run 无法创建 scope'}`,
    };
  }
  if (!capability.available) {
    return {
      ok: false,
      mode: 'off',
      backend: '',
      limits,
      reason: `要求资源上限但本机无法提供：${capability.note}`,
    };
  }
  return {
    ok: true,
    mode: 'enforced',
    backend: capability.backend,
    limits,
    scope: capability.scope || 'user',
    reason: `使用 ${capability.backend} 限制内存 / 进程数 / CPU`,
  };
}

/** 给界面与记录用的一句话。 */
export function describeResourceLimits(limits) {
  const normalized = normalizeResourceLimits(limits);
  const parts = [];
  if (normalized.memoryMb) parts.push(`内存 ${normalized.memoryMb} MB`);
  if (normalized.tasks) parts.push(`进程数 ${normalized.tasks}`);
  if (normalized.cpuPercent) parts.push(`CPU ${normalized.cpuPercent}%`);
  return parts.length ? parts.join(' · ') : '不限';
}
