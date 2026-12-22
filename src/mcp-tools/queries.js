/**
 * 只读与控制类工具（Batch 3a）。
 *
 * get_run / get_events / cancel 三条：都先经过 scoped() 的项目与工作区
 * 范围检查，再读运行或请求取消。这里不碰权限入口，也不启动任何进程。
 */

import { clampInt } from '../util.js';
import { collectWorkspace } from '../workspace.js';
import { publicEvent } from '../store/public-shape.js';

export const MAX_EVENT_PAGE = 200;

export const QUERY_TOOLS = {
  icolink_get_run: (ctx) => {
    const { args, done, scoped, formatRun, setRun } = ctx;
    const resolved = scoped({ runId: args.runId, projectId: args.projectId });
    if (resolved.error) return done(resolved.error, true, 'scope');
    const run = resolved.run;
    setRun(run);
    const outputs = {};
    for (const step of Array.isArray(run.steps) ? run.steps : []) outputs[step.id] = step.output;
    if (run.synthesis) outputs[run.synthesis.id] = run.synthesis.output;
    return done(formatRun(run, outputs));
  },

  icolink_get_events: (ctx) => {
    const { args, done, scoped, setRun } = ctx;
    const resolved = scoped({ runId: args.runId, projectId: args.projectId });
    if (resolved.error) return done(resolved.error, true, 'scope');
    const run = resolved.run;
    setRun(run);

    const asked = Number(args.afterSeq);
    const after = Number.isFinite(asked) && asked > 0 ? Math.trunc(asked) : 0;
    const limit = clampInt(args.limit, 1, MAX_EVENT_PAGE, 50);
    const all = Array.isArray(run.events) ? run.events : [];
    const firstSeq = Number(all[0]?.seq) || 0;
    // 事件只保留最近 200 条：游标比第一条还小，说明中间有事件已经被裁掉。
    // 必须显式告诉调用方，不能让它以为「没有新事件」。
    //
    // 初读（after=0）同样要判：现存事件从 seq=101 开始时，返回 trimmed:false
    // 会让调用方以为「从头看过了」，而 1..100 早就没了。
    const trimmed = all.length > 0 && firstSeq > after + 1;
    const cursorAhead = after > (Number(run.seq) || 0);
    const matched = all.filter((event) => (Number(event.seq) || 0) > after);
    const rawPage = matched.slice(0, limit);
    // 与公开事件路径一致：规范字段投影 + 有界长度 + redact()。
    const page = rawPage.map(publicEvent).filter(Boolean);
    const nextSeq = rawPage.length ? Number(rawPage[rawPage.length - 1]?.seq) || after : after;
    return done(
      JSON.stringify(
        {
          runId: run.id,
          state: run.state,
          seq: Number(run.seq) || 0,
          afterSeq: after,
          nextSeq,
          hasMore: matched.length > rawPage.length,
          trimmed,
          cursorAhead,
          events: page,
        },
        null,
        2,
      ),
      false,
      trimmed ? 'trimmed' : 'ok',
    );
  },

  icolink_cancel: (ctx) => {
    const { args, core, done, scoped, setRun } = ctx;
    const resolved = scoped({ runId: args.runId, projectId: args.projectId });
    if (resolved.error) return done(resolved.error, true, 'scope');
    const run = resolved.run;
    setRun(run);
    try {
      const result = core.orchestrator.cancel(run.id);
      return done(
        [
          `已请求停止运行 ${result.id} · 状态 ${result.state}`,
          result.note ? `说明：${result.note}` : '',
          '停止是协作式的：进程收到中止信号后会走收尾，稍后再查一次状态。',
        ]
          .filter(Boolean)
          .join('\n'),
      );
    } catch (error) {
      return done(String(error?.message || error), true, error?.code || 'cancel_failed');
    }
  },
  icolink_board_read: (ctx) => {
    if (!core.board) return done('共享黑板未启用。', true, 'board_disabled');
    const { args, core, done, scoped, formatBoard, setRun } = ctx;
    const resolved = scoped({ runId: args.runId, projectId: args.projectId, latest: true });
    if (resolved.error) return done(resolved.error, true, 'scope');
    setRun(resolved.run);
    const limit = Number.isFinite(Number(args.limitPerEntry))
      ? Math.max(400, Math.min(12000, Number(args.limitPerEntry)))
      : 4000;
    const board = core.board.snapshot(resolved.run.id, { limitPerEntry: limit });
    return done(formatBoard(board), !board, board ? 'ok' : 'board_missing');
  },

  icolink_workspace_read: async (ctx) => {
    const { args, core, done, scoped, formatWorkspace, setRun } = ctx;
    const resolved = scoped({ runId: args.runId, projectId: args.projectId, latest: true });
    if (resolved.error) return done(resolved.error, true, 'scope');
    const run = resolved.run;
    setRun(run);
    try {
      // MCP 读不冻结：冻结是「把这一刻写进磁盘」，应该由用户打开工作空间时触发，
      // 一个只读调用不该产生写入。
      const result = await collectWorkspace(core, run, { freeze: false });
      return done(formatWorkspace(result.workspace));
    } catch (error) {
      return done(String(error?.message || error), true, error?.code || 'workspace_failed');
    }
  },
  icolink_decide_budget: (ctx) => {
    const { args, core, done, scoped, setRun, clampLimits } = ctx;
    const resolved = scoped({ runId: args.runId, projectId: args.projectId });
    if (resolved.error) return done(resolved.error, true, 'scope');
    setRun(resolved.run);
    if (args.action !== 'grant' && args.action !== 'deny') {
      return done('action 只能是 grant 或 deny。', true, 'action_invalid');
    }
    try {
      const result =
        args.action === 'grant'
          ? core.orchestrator.grantBudget(
              resolved.run.id,
              // 追加预算同样不能超过全局设置：否则有 budget 权限的客户端可以
              // 一次一次把上限抬到 spec 的最大值。
              clampLimits(
                core.config.settings?.budget?.limits || {},
                args.limits && typeof args.limits === 'object' ? args.limits : {},
              ),
            )
          : core.orchestrator.denyBudget(resolved.run.id, 'MCP 客户端选择停止');
      // 只回状态与预算：这个动作不需要 read 权限，返回正文就成了 read 的旁路。
      const final = result.run;
      return done(
        [
          `运行 ${final.id} · 状态 ${final.state}`,
          final.budget?.limits ? `预算上限：${JSON.stringify(final.budget.limits)}` : '',
          args.action === 'grant' ? '已追加预算，任务会继续。' : '已停止。',
        ]
          .filter(Boolean)
          .join('\n'),
      );
    } catch (error) {
      return done(String(error?.message || error), true, error?.code || 'budget_failed');
    }
  },
};
