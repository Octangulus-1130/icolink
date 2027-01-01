/**
 * 工作区隔离的纯策略模块（无 IO、无循环依赖）：
 * - 运行级开关白名单 `shared` / `task`（默认 shared）；
 * - 「会写文件的 maker 任务」确定性判定。
 */

export const WORKSPACE_ISOLATION_MODES = Object.freeze(['shared', 'task']);
export const DEFAULT_WORKSPACE_ISOLATION = 'shared';

/** 只认精确的 shared/task；非法回落 fallback（默认 shared）。 */
export function normalizeWorkspaceIsolation(value, fallback = DEFAULT_WORKSPACE_ISOLATION) {
  if (WORKSPACE_ISOLATION_MODES.includes(value)) return value;
  return WORKSPACE_ISOLATION_MODES.includes(fallback) ? fallback : DEFAULT_WORKSPACE_ISOLATION;
}

/** 非写文件角色/节点类型：即使声明了 tools 也不进入隔离（确定性排除表）。 */
const NON_WRITING_ROLES = new Set([
  'review',
  'reviewer',
  'checker',
  'verify',
  'verifier',
  'plan',
  'planner',
  'summary',
  'synthesizer',
  'synthesis',
  'join',
  'approval',
  'ask_user',
  'ask-user',
  'readonly',
  'read-only',
  'read_only',
  'check',
  'transform',
  'condition',
  'input',
  'output',
  'subflow',
]);

/** 能力词表里代表「能写文件/执行工具」的 key（capabilities.js 的 tools 等）。 */
const WRITE_REQUIRES = new Set([
  'tools',
  'write',
  'writefile',
  'file_write',
  'files',
  'filesystem',
  'edit',
  'shell',
]);

/**
 * 确定性判定：这个任务是不是「会写文件的 maker 任务」。
 *
 * 1. 特殊节点（approval / askUser / transform）直接排除；
 * 2. task.kind / task.role 命中 review/checker/verifier/plan/summary/join/... 排除；
 *    显式给出 kind/role 但不是 agent/maker（含 worker/member 兼容）也排除；
 * 3. taskType 命中排除表也排除；
 * 4. writesFiles === false 明确只读 -> 排除；writesFiles === true 明确写 -> 启用；
 * 5. 否则 requires 含 tools / write / edit / filesystem 等写入能力 -> 启用；
 * 6. 都不满足 -> 不启用（保守：没声明就不猜它会写文件）。
 */
export function isFileWritingMakerTask(task) {
  if (!task || typeof task !== 'object') return false;
  if (task.approval || task.askUser || task.transform) return false;
  const kind = typeof task.kind === 'string' ? task.kind.trim().toLowerCase() : '';
  if (kind && kind !== 'agent' && kind !== 'maker') return false;
  if (kind && NON_WRITING_ROLES.has(kind)) return false;
  const role = typeof task.role === 'string' ? task.role.trim().toLowerCase() : '';
  if (role && NON_WRITING_ROLES.has(role)) return false;
  if (role && role !== 'agent' && role !== 'maker' && role !== 'worker' && role !== 'member') {
    return false;
  }
  const taskType = typeof task.taskType === 'string' ? task.taskType.trim().toLowerCase() : '';
  if (taskType && NON_WRITING_ROLES.has(taskType)) return false;
  if (task.writesFiles === false) return false;
  if (task.writesFiles === true) return true;
  const requires = Array.isArray(task.requires) ? task.requires : [];
  return requires.some((key) =>
    WRITE_REQUIRES.has(
      String(key || '')
        .trim()
        .toLowerCase(),
    ),
  );
}
