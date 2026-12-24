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
import { randomBytes } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

/** 取两份资源上限里更严格的一项（P1-7 重跑不能放宽原本已生效的上限）。 */
export function stricterResourceLimits(a, b) {
  const left = normalizeResourceLimits(a);
  const right = normalizeResourceLimits(b);
  const pick = (x, y) => {
    if (x > 0 && y > 0) return Math.min(x, y);
    return x > 0 ? x : y;
  };
  return {
    memoryMb: pick(left.memoryMb, right.memoryMb),
    tasks: pick(left.tasks, right.tasks),
    cpuPercent: pick(left.cpuPercent, right.cpuPercent),
  };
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
      available: true,
      command,
      backend: spec.id,
      note: spec.note,
    };
  }
  const note =
    platform === 'linux'
      ? '没有找到 systemd-run（或当前环境没有用户级 systemd）；资源上限不可用'
      : `${platform} 上没有标准库可达的资源上限机制（Windows 需要 Job Object，macOS 无等价工具）`;
  return {
    available: false,
    command: '',
    backend: '',
    note,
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
      '--quiet',
      '--wait',
      '--pipe',
      ...props,
      '--',
      command,
      ...(Array.isArray(args) ? args : []),
    ],
    backend,
    limits: normalized,
  };
}

/**
 * 运行时探测：光有 `systemd-run` 不代表能建 cgroup。
 *
 * 「二进制在」和「真的能限制」是两件事：容器里经常有 systemd-run 却没委派
 * memory 控制器，property 会被**静默忽略**（GitHub runner 就是这样）。所以探测
 * 不止跑 `true`，而是做一次**真实限额自检**：
 *
 *   1. 对照组：不加限制跑一段申请 256 MB 的 node 脚本，必须成功；
 *   2. 实验组：MemoryMax=64M 下同一段脚本，必须失败（被杀或分配失败）。
 *
 * 判「限制生效」不能只看退出码。spawnSync 起不来包装器时 status 可能是 null；
 * systemd 拒绝参数、服务创建失败、权限不足也都会给出非 0 退出码——把
 * 「status !== 0」当成限制生效，等于把「根本没跑起来」记成「已经限住了」。
 *
 * 所以脚本在申请内存**之前**先同步写一个标记文件：标记在，才说明命令真的
 * 进了 systemd 的 cgroup；标记不在（参数不支持、服务创建失败、命令根本没
 * 启动），一律按「没证明」处理。证明不了的，宁可让 `required` 拒绝启动。
 *
 * 两组都对上才算可用。任一步不满足就如实报不可用。
 *
 * @returns {Promise<{available: boolean, runtime: boolean, scope: 'user'|'system'|'',
 *   command: string, backend: string, note: string}>}
 */
export async function probeLimitRuntime({
  platform = process.platform,
  pathValue = process.env.PATH || '',
  exists = null,
  spawnImpl = spawnSync,
  timeoutMs = 20_000,
  // 自检用的可执行文件：默认当前 node（绝对路径，service 里不依赖 PATH）。
  nodePath = process.execPath,
} = {}) {
  const detection = detectLimitBackend({ platform, pathValue, exists });
  if (!detection.available) return { ...detection, runtime: false, scope: '' };

  // 标记必须在分配之前落地，且用 writeFileSync 同步写：进程被 OOM 杀掉时，
  // 异步写可能还在缓冲区里，「标记不在」就会被误读成「没启动」。
  const script =
    "require('fs').writeFileSync(process.env.ICOLINK_LIMIT_PROBE,'1');" +
    "const buf=Buffer.alloc(256*1024*1024,1);console.log('ALLOCATED',buf.length)";
  const run = (scope, props) => {
    const marker = path.join(
      os.tmpdir(),
      `icolink-limit-probe-${process.pid}-${randomBytes(6).toString('hex')}`,
    );
    const args = [
      ...(scope === 'user' ? ['--user'] : []),
      '--quiet',
      '--wait',
      '--pipe',
      ...props,
      '--',
      nodePath,
      '-e',
      script,
    ];
    const result = spawnImpl(detection.command, args, {
      timeout: timeoutMs,
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, ICOLINK_LIMIT_PROBE: marker },
    });
    return { result, marker };
  };
  const cleanup = (marker) => {
    try {
      rmSync(marker, { force: true });
    } catch {
      // 临时文件删不掉不影响探测结论。
    }
  };
  // 命令真的进了 cgroup：标记文件是它自己写的，systemd 拒绝参数时不会存在。
  const reached = (runResult) => {
    try {
      return existsSync(runResult.marker);
    } catch {
      return false;
    }
  };
  const allocated = (runResult) => /ALLOCATED/.test(String(runResult.result?.stdout || ''));
  /**
   * 只有在「命令确实跑起来了、且没能完成分配」时才认定限制生效。
   *
   * - spawn 本身失败（ENOENT / EACCES / 超时）：没证明；
   * - 标记不在：参数不支持、服务创建失败、命令没启动：没证明；
   * - 分配成功（ALLOCATED）：限制没生效；
   * - 跑到了分配那一步才死（非 0 退出或被信号杀掉）：限制生效。
   */
  const bounded = (runResult) => {
    const result = runResult.result;
    if (!result) return false;
    if (result.error) return false;
    if (!reached(runResult)) return false;
    if (allocated(runResult)) return false;
    return result.status !== 0 || Boolean(result.signal);
  };

  for (const scope of ['user', 'system']) {
    let control;
    try {
      control = run(scope, []);
    } catch {
      continue;
    }
    // 对照组都跑不起来（没有用户级 systemd / 权限不足）：换下一种。
    const controlOk =
      Boolean(control.result) &&
      !control.result.error &&
      control.result.status === 0 &&
      reached(control) &&
      allocated(control);
    cleanup(control.marker);
    if (!controlOk) continue;
    let bound;
    try {
      bound = run(scope, ['-p', 'MemoryMax=64M']);
    } catch {
      continue;
    }
    const limited = bounded(bound);
    cleanup(bound.marker);
    if (limited) {
      return { ...detection, runtime: true, scope };
    }
  }
  return {
    ...detection,
    runtime: false,
    scope: '',
    note:
      'systemd-run 存在，但当前环境的 cgroup 限制不生效（用户级 systemd 未委派 memory 控制器，' +
      '或权限不足）；资源上限不可用',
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
      ok: true,
      mode: 'off',
      backend: '',
      limits,
      reason: '未要求资源上限',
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
