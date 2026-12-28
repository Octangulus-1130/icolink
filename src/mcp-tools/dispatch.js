/* eslint-disable complexity -- MCP 派发按幂等/范围/配额/启动顺序校验，单入口便于核对确认门。 */
/**
 * MCP 派发工具（Batch 3d）。
 *
 * 幂等查重与占位、项目/工作区范围、配额、预算、等待与结果格式化都在这里；
 * 权限入口仍在 runTool。ctx 同时承载调用上下文（idempotency/quota）与
 * 本次派发需要的纯函数，避免把状态复制一份。
 *
 * dispatchTool 只排顺序：幂等 replay → 范围 → 占位 → 配额 → 启动 → 等待。
 * 每一段各自成函数，返回 `{ result }` 表示「到此为止，把这个结果交回去」。
 */

import { clampInt } from '../util.js';
import { authorizeCwd } from '../security.js';
import { checkQuota, checkWorkspaceAccess, projectAllowed } from '../mcp-permissions.js';
import { fingerprintDispatch, idempotencyKeyValid } from '../mcp-idempotency.js';
import { readSanitizedRun } from '../store/sanitizers.js';
import { createThreadWithPlan, runDraft } from '../drafts/service.js';
import { allowedHarnessIdsFor } from './drafts.js';
import { projectOwnerForCwd } from '../projects.js';

// 跨进程 replay：记录可能来自另一个 MCP 进程，本进程内存里没有这次运行。
// 只查内存会把「已经提交过」误判成「记录被清理」，进而放行第二次启动。
function findRun(store, id) {
  return readSanitizedRun(store, id);
}

/** 只读查一次：已提交过的直接返回，不必再做参数校验。 */
function idempotencyReplay({ done, idempotency, core, setRun, formatAccepted }, key, hash) {
  const hit = idempotency?.lookup?.(key, hash);
  if (!hit) return null;
  if (hit.conflict) {
    return {
      result: done(
        `幂等键 ${key} 已经用于另一次内容不同的提交。换一个键，或先确认原任务是否已完成。`,
        true,
        'idempotency_conflict',
      ),
    };
  }
  if (!hit.replayed) return null;
  const existing = findRun(core.store, hit.runId);
  if (existing) {
    setRun(existing);
    return { result: done(formatAccepted(existing, { replayed: true }), false, 'idempotent_replay') };
  }
  return {
    result: done(
      `幂等键 ${key} 对应的运行 ${hit.runId} 已被清理。确认要重跑请换一个键。`,
      true,
      'idempotency_stale',
    ),
  };
}

/**
 * 项目（P-309）：MCP 也必须走同一套范围校验。只在 HTTP 层限制，
 * MCP 就成了一条绕过项目文件范围的侧门。
 */
function resolveDispatchTarget({ done, core, args, profile, setProject }) {
  const rawProjectId = args.projectId;
  if (rawProjectId !== undefined && rawProjectId !== null && typeof rawProjectId !== 'string') {
    return { result: done('项目 id 必须是字符串。', true, 'project_id_invalid') };
  }
  const wantedProject = typeof rawProjectId === 'string' ? rawProjectId.trim() : '';
  setProject(wantedProject);
  let project = null;
  if (wantedProject) {
    if (!/^prj_[a-z0-9]{8,20}$/.test(wantedProject)) {
      return { result: done('项目 id 不合法。', true, 'project_id_invalid') };
    }
    project = core.projects?.get(wantedProject);
    if (!project) return { result: done('找不到这个项目。', true, 'project_missing') };
    if (project.archivedAt) {
      return { result: done('这个项目已归档，先取消归档再运行。', true, 'project_archived') };
    }
  }
  const roots = project
    ? core.projects.rootsFor(project, core.config.settings.workspaceRoots)
    : core.config.settings.workspaceRoots;
  if (!roots.length) {
    return { result: done('项目的文件范围已失效，或全局没有可用的工作目录。', true, 'roots_empty') };
  }

  let runCwd;
  try {
    runCwd = authorizeCwd(args.cwd || project?.cwd || roots[0], roots).real;
  } catch (error) {
    return { result: done(String(error?.message || error), true, error?.code || 'cwd_forbidden') };
  }
  // profile 额外收窄的工作区：必须在全局 roots 之内、且在这个客户端允许的范围内。
  const wsGate = checkWorkspaceAccess(profile, runCwd, (real, list) => {
    try {
      return authorizeCwd(real, list).root;
    } catch {
      return null;
    }
  });
  if (!wsGate.ok) return { result: done(wsGate.message, true, wsGate.code) };
  // cwd 可能自动归属某个项目：派生出来的项目同样要过客户端项目白名单。
  const owner = project ? null : projectOwnerForCwd(core.projects, runCwd, roots);
  if (owner?.archivedAt)
    return { result: done('这个项目已归档，先取消归档再运行。', true, 'project_archived') };
  const effectiveProject = project || owner;
  if (!projectAllowed(profile?.allow?.projects, effectiveProject?.id || '')) {
    return {
      result: done(
        effectiveProject?.id
          ? `客户端 ${profile.id} 不允许访问项目：${effectiveProject.id}`
          : `客户端 ${profile.id} 只能访问指定项目，不能发起不属于任何项目的运行。`,
        true,
        'project_forbidden',
      ),
    };
  }
  return { project: effectiveProject, runCwd };
}

/**
 * 占位：第一个请求在 await start 挂起时，第二个同键请求如果只看落盘记录会
 * 以为「没提交过」，同一轮 CLI 会被启动两次。占位放在全部校验之后，参数
 * 错误就不会把一个键锁死。
 */
function claimIdempotency({ done, idempotency, core, setRun, formatAccepted }, key, hash) {
  const claim = idempotency?.claim?.(key, hash);
  if (!claim) return null;
  if (claim.error) {
    // 占位写不进磁盘：宁可拒绝提交，也不能启动一轮「记不住」的运行。
    return { result: done(`无法记录幂等状态，已拒绝提交：${claim.error}`, true, 'idempotency_storage') };
  }
  if (claim.conflict) {
    return {
      result: done(
        `幂等键 ${key} 已经用于另一次内容不同的提交。换一个键，或先确认原任务是否已完成。`,
        true,
        'idempotency_conflict',
      ),
    };
  }
  if (claim.pending) {
    return {
      result: done(
        `幂等键 ${key} 的上一次提交还在处理中。稍后用同一个键重试，或先查原运行的状态。`,
        true,
        'idempotency_in_flight',
      ),
    };
  }
  if (!claim.replayed) return null;
  const existing = findRun(core.store, claim.runId);
  if (existing) {
    setRun(existing);
    return { result: done(formatAccepted(existing, { replayed: true }), false, 'idempotent_replay') };
  }
  // 记录说「已经提交过」，运行却找不到（被清理 / 另一个进程的记录）。
  // 这里**不能**当作没提交过继续往下走：那正好会在 replay 无法解析时
  // 启动第二条运行。明确要求换一个键，比悄悄重跑安全。
  return {
    result: done(
      `幂等键 ${key} 对应的运行 ${claim.runId} 已被清理。确认要重跑请换一个键。`,
      true,
      'idempotency_stale',
    ),
  };
}

/**
 * 第 10 条：旧的阻塞调用仍要能用。默认立即返回 runId；
 * `wait: true` 时等到终态，但没有 read 权限就只回状态。
 */
async function waitOrAccept(ctx, run, { timeoutSec, storageNote, committed }) {
  const { args, core, profile, done, formatAccepted, formatRun, waitForRun, isCancelled } = ctx;
  if (args.wait !== true) {
    return done(
      `${formatAccepted(run)}${storageNote}`,
      false,
      committed?.ok === false ? 'accepted_degraded' : 'accepted',
    );
  }
  const idleMs = timeoutSec * 1000;
  const final = await waitForRun(
    core,
    run.id,
    // 与 runner 的硬上限对齐：允许一步合法地跑到 max(6 × 空闲, 2 小时)。
    Math.max(idleMs * 6, 2 * 60 * 60_000) + 60_000,
    isCancelled,
  );
  if (!final) {
    return done(
      `客户端取消了等待；运行 ${run.id} 仍在后台继续。用 get_run 查询，或 cancel 停止它。`,
      false,
      'wait_cancelled',
    );
  }
  // 没有 read 权限时只回状态：产出正文是 read 闸管的事，wait 不能变成旁路。
  if (profile.actions?.read !== true) return done(formatAccepted(final), false, 'ok');
  return done(formatRun(final), false, 'ok');
}

function idempotencyKeyOf(args) {
  return typeof args.idempotencyKey === 'string' ? args.idempotencyKey.trim() : '';
}

/**
 * 运行已经起来了，不能因为「记录没写进去」谎报提交失败（客户端会重试，
 * 反而真的跑两轮）；但必须把降级说清楚，不能让它以为幂等保护生效了。
 */
function commitIdempotency({ idempotency }, key, run, hash) {
  const committed = key ? idempotency?.commit?.(key, run.id, hash) : null;
  const storageNote =
    committed && committed.ok === false
      ? `\n\n注意：运行已启动，但幂等记录写入失败（${committed.error}）。本进程内同键仍会复用；` +
        '重启或换进程后，同一个键可能重复提交。'
      : '';
  return { committed, storageNote };
}

export async function dispatchTool(ctx) {
  const { args, core, profile, done, setRun, clampBudgetToSettings } = ctx;
  // 幂等：同一个键 + 同一份内容 → 直接返回原 runId，不重复启动 CLI。
  const key = idempotencyKeyOf(args);
  if (key && !idempotencyKeyValid(key)) {
    return done('幂等键格式不正确：8–128 个字符，只允许字母数字与 _ : . -', true, 'idempotency_key_invalid');
  }
  // Phase 1 确认门：dispatch 必须显式 confirm:true；否则不创建运行（可选只建草稿）。
  if (args.confirm !== true) {
    if (args.createDraftOnly === true) {
      const target = resolveDispatchTarget(ctx);
      if (target.result) return target.result;
      try {
        const allowedHarnessIds = allowedHarnessIdsFor(core, profile);
        const created = await createThreadWithPlan(
          core,
          {
            prompt: args.prompt,
            harnessIds: Array.isArray(args.harnesses) ? args.harnesses : [],
            ...(typeof args.mode === 'string' ? { mode: args.mode } : {}),
            cwd: target.runCwd,
            projectId: target.project?.id || '',
            rounds: args.rounds,
            ...(args.budget ? { budget: args.budget } : {}),
          },
          allowedHarnessIds ? { allowedHarnessIds } : {},
        );
        return done(
          JSON.stringify({
            draft: created.draft,
            thread: created.thread,
            turn: created.turn,
            confirmRequired: true,
            message: '已创建草稿，尚未运行；确认后调用 icolink_draft_confirm_run。',
          }),
          false,
          'draft_created',
        );
      } catch (error) {
        return done(`创建草稿失败：${error?.message || error}`, true, error?.code || 'draft_failed');
      }
    }
    return done(
      JSON.stringify({
        error: '确认门：icolink_dispatch 必须显式传入 confirm: true 才会启动运行；本次未创建运行。',
        code: 'confirm_required',
        hint: '可传 createDraftOnly:true 只生成草稿摘要。',
      }),
      true,
      'confirm_required',
    );
  }
  const hash = key ? fingerprintDispatch(args) : '';
  if (key) {
    const replay = idempotencyReplay(ctx, key, hash);
    if (replay) return replay.result;
  }

  const target = resolveDispatchTarget(ctx);
  if (target.result) return target.result;
  const { project, runCwd } = target;

  if (key) {
    const claim = claimIdempotency(ctx, key, hash);
    if (claim) return claim.result;
  }

  // 配额：同时进行的运行数与每分钟提交数。放在启动之前，不能先跑起来再拒。
  const quota = checkQuota(profile, ctx.quota?.usage(profile.id) || { active: 0, recent: 0 });
  if (!quota.ok) {
    // claim 已经写了占位（内存 pending + 磁盘 pending 行）。配额拒绝说明
    // 这一趟根本没启动，必须撤销——否则同一个键会被判成「上一次还在处理中」
    // 锁死五分钟，名额空出来也提交不了。
    if (key) ctx.idempotency?.abort?.(key);
    return done(quota.message, true, quota.code);
  }

  // 超时先夹到与 schema 一致的区间：`timeoutSec: 1e400` 经 JSON 解析是
  // Infinity，不夹的话 wait 的 deadline 也变成 Infinity。
  const timeoutSec = clampInt(args.timeoutSec, 10, 3600, 300);
  let run;
  const allowedHarnessIds = allowedHarnessIdsFor(core, profile);
  try {
    const created = await createThreadWithPlan(
      core,
      {
        prompt: args.prompt,
        harnessIds: Array.isArray(args.harnesses) ? args.harnesses : [],
        ...(typeof args.mode === 'string' ? { mode: args.mode } : {}),
        cwd: runCwd,
        projectId: project?.id || '',
        rounds: args.rounds,
        budget: clampBudgetToSettings(core.config.settings, args.budget),
      },
      allowedHarnessIds ? { allowedHarnessIds } : {},
    );
    const draft = core.drafts.get(created.draft.id);
    const result = await runDraft(
      core,
      draft.id,
      {
        confirmedRevision: draft.revision,
        confirm: true,
        ...(args.timeoutSec !== undefined ? { timeoutMs: timeoutSec * 1000 } : {}),
        ...(clampBudgetToSettings(core.config.settings, args.budget)
          ? { budget: clampBudgetToSettings(core.config.settings, args.budget) }
          : {}),
      },
      {
        ...(allowedHarnessIds ? { allowedHarnessIds } : {}),
      },
    );
    run = result.run;
  } catch (error) {
    // 启动失败要把占位撤掉，否则同一个键在 TTL 内再也不能重试。
    if (key) ctx.idempotency?.abort?.(key);
    if (error?.name === 'HttpError') return done(`提交失败：${error.message}`, true, error.code || 'error');
    throw error;
  }
  setRun(run);
  ctx.quota?.track(profile.id, run.id);
  const { committed, storageNote } = commitIdempotency(ctx, key, run, hash);

  return waitOrAccept(ctx, run, { timeoutSec, storageNote, committed });
}
