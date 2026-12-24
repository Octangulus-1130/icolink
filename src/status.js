/**
 * 统一任务状态。
 *
 * 四种协作模式（广播、接力、圆桌、主管）在编排上各不相同，但「这一步现在算
 * 什么状态」必须是同一套词。以前各模式各写各的：广播写 ok，接力写 empty，
 * 超时在 runner 里被压成 failed，于是前端只能靠 error 文案猜「是超时还是失败」，
 * 历史记录里也看不出同一次运行里到底谁超时了。
 *
 * 这里只放纯函数，不依赖 Store 与网络：状态机要能被单测直接钉死。
 *
 * 调用方：src/store.js（publicStep/publicRun、createRun、updateRun、updateStep、
 * finishRun、sanitizeStoredRun/sanitizeStoredStep）、src/runner.js 的 finish 分支、
 * src/orchestrator.js 的 #execute/#runStep/#runSynthesis/cancel、src/server.js
 * 的流式终态判断、src/mcp.js 的输出格式化、src/board.js 的卡片状态映射、
 * public/app.js 的状态文案表。此前这些位置各自维护小写状态字符串（store.js
 * 第 42 行 RUN_STATUSES、第 487 行白名单，runner.js 的 finish('failed'|'ok'|
 * 'empty')），没有第二个文件承担状态机职责。
 */

export const STATES = Object.freeze({
  /** 已创建，尚未交给调度器。 */
  PENDING: 'PENDING',
  /** 已交给调度器，在等 Harness 闸门或全局并发槽。 */
  QUEUED: 'QUEUED',
  /** 子进程在跑。 */
  RUNNING: 'RUNNING',
  /** 有产出，正常结束。 */
  COMPLETED: 'COMPLETED',
  /** 没有拿到有效产出（含空输出、输出越界、启动失败）。 */
  FAILED: 'FAILED',
  /** 超时被收掉；与 FAILED 分开，前端才能把「太慢」和「跑挂」分开说。 */
  TIMED_OUT: 'TIMED_OUT',
  /** 用户停止，或父任务被取消。 */
  CANCELLED: 'CANCELLED',
  /** 同一逻辑步骤正在换人/换一轮重试。 */
  RETRYING: 'RETRYING',
});

export const TASK_STATES = Object.freeze(Object.values(STATES));

const STATE_SET = new Set(TASK_STATES);

export const TERMINAL_STATES = Object.freeze([
  STATES.COMPLETED,
  STATES.FAILED,
  STATES.TIMED_OUT,
  STATES.CANCELLED,
]);

const TERMINAL = new Set(TERMINAL_STATES);
const ACTIVE = new Set([STATES.PENDING, STATES.QUEUED, STATES.RUNNING, STATES.RETRYING]);

/**
 * 旧记录的写法 → 统一状态。
 *
 * 会话文件是长期存在的，升级后必须还能读：老记录只有小写 status，
 * 而且 run 的 done/partial、step 的 ok/empty 混在同一层。这里一次翻干净，
 * 读盘时就不必到处写 if。
 */
const LEGACY = {
  pending: STATES.PENDING,
  queued: STATES.QUEUED,
  planning: STATES.RUNNING,
  running: STATES.RUNNING,
  retrying: STATES.RETRYING,
  retry: STATES.RETRYING,
  ok: STATES.COMPLETED,
  done: STATES.COMPLETED,
  completed: STATES.COMPLETED,
  // 部分完成仍是一次「跑完了」的任务，区别记在 outcome 上，不是另一个状态。
  partial: STATES.COMPLETED,
  failed: STATES.FAILED,
  empty: STATES.FAILED,
  cancelled: STATES.CANCELLED,
  canceled: STATES.CANCELLED,
  timeout: STATES.TIMED_OUT,
  timed_out: STATES.TIMED_OUT,
};

/**
 * 归一化到统一状态。认不出来时给 FAILED 而不是 RUNNING：
 * 未知状态最坏的情况是假装还在跑，那会让界面永远等下去。
 */
export function normalizeState(value, fallback = STATES.FAILED) {
  if (typeof value !== 'string') return fallback;
  const key = value.trim().toLowerCase();
  if (LEGACY[key]) return LEGACY[key];
  const upper = value.trim().toUpperCase();
  return STATE_SET.has(upper) ? upper : fallback;
}

export function isTerminal(state) {
  return TERMINAL.has(state);
}

export function isActive(state) {
  return ACTIVE.has(state);
}

/**
 * 终态不许无条件跳回进行中。
 *
 * 允许的唯一例外是调用方显式声明 reopen：例如「重新分配」需要复用同一个
 * 逻辑步骤。没有这个声明就一律拒绝——历史上正是这种回跳让一次已经收尾的
 * 运行重新点亮成「进行中」，用户看到停止按钮又出现了。
 */
export function canTransition(from, to, { reopen = false } = {}) {
  if (!STATE_SET.has(to)) return false;
  if (!from) return true;
  if (!STATE_SET.has(from)) return true;
  if (from === to) return true;
  // P1-7：终态默认不许跳回进行中；只有调用方显式声明 reopen（例如原地
  // 重跑未完成步骤，运行记录已通过并发锁与归属校验）才放行。
  if (isTerminal(from) && isActive(to) && reopen !== true) return false;
  return true;
}

/**
 * 黑板卡片状态。
 *
 * 黑板是给 Agent 读的 markdown，词表比任务状态窄：它不需要区分「排队等槽」
 * 和「排队等闸门」。这里做一次映射，避免黑板自己再发明一套判断。
 */
export function boardStatusOf(state, reason = '') {
  switch (normalizeState(state)) {
    case STATES.RUNNING:
    case STATES.RETRYING:
      return 'running';
    case STATES.COMPLETED:
      return 'ok';
    case STATES.TIMED_OUT:
      return 'timed_out';
    case STATES.CANCELLED:
      return 'cancelled';
    case STATES.FAILED:
      return reason === 'empty_output' ? 'empty' : 'failed';
    default:
      return 'waiting';
  }
}

/** 一次运行的结果：跑完了才有意义。 */
export const OUTCOMES = Object.freeze({
  OK: 'ok',
  PARTIAL: 'partial',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  TIMED_OUT: 'timed_out',
});
