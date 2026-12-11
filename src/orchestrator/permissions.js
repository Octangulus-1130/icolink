/* icolink · 权限与环境策略
   「这次运行申请什么权限」「哪些环境变量能透传」两件纯计算。
   放在编排文件外面，是因为它们与运行状态无关，测试可以直接对着输入断言。 */

import { HIGH_PRIVILEGE_ENV } from '../runner.js';
import { HttpError } from '../security.js';
import { nowIso } from '../util.js';

/**
 * 把「这次运行申请什么权限」算成一份可以落盘的策略。
 *
 * 三种授权不是三个开关，而是同一条谱上的三档：
 *   1. 普通工作区 —— 只能在 settings.workspaceRoots 里跑（默认）。
 *   2. 额外目录   —— 用户把另一个目录加进工作空间，仍然逐目录授权。
 *   3. 完全访问   —— 不再比对白名单，等于把本机文件系统交给模型。
 *
 * 第 2 档刻意不提供「请求里临时带一个目录」的入口：那等于让调用方自己
 * 宣布授权范围，和没有白名单一样。要加目录就去设置里加，那里有范围检查。
 * 第 3 档要同时满足「设置里允许」与「本次显式确认」两个条件，缺一不可。
 */
export function resolvePermissionPolicy(input, settings) {
  const roots = Array.isArray(settings?.workspaceRoots)
    ? settings.workspaceRoots.filter((item) => typeof item === 'string').slice(0, 8)
    : [];
  const base = { roots, source: 'default', acknowledgedAt: null };
  if (input?.fullAccess !== true) return { ...base, mode: 'workspace' };
  if (settings?.allowFullAccess !== true) {
    throw new HttpError(
      403,
      '完全访问已在设置里关闭：先在设置里允许，再为单次任务开启',
      'full_access_disabled',
    );
  }
  if (input?.acknowledgeFullAccess !== true) {
    throw new HttpError(
      400,
      '完全访问需要逐次确认：请求里缺少 acknowledgeFullAccess',
      'full_access_unacknowledged',
    );
  }
  return { ...base, mode: 'full', source: 'task', acknowledgedAt: nowIso() };
}

export function envPolicyFor(harness) {
  const passthrough = Array.isArray(harness?.envPassthrough) ? [...harness.envPassthrough] : [];
  const blocked = Array.isArray(harness?.envBlocked) ? [...harness.envBlocked] : [];
  const highPrivilege = passthrough.filter((name) =>
    HIGH_PRIVILEGE_ENV.some((item) => item.toLowerCase() === String(name).toLowerCase()),
  );
  return { passthrough, blocked, highPrivilege };
}
