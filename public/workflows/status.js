/* icolink · 工作流节点的运行状态
   把一次运行的 graph.tasks 折算成每个节点该显示什么颜色与文案。
   这里只做折算，不碰 DOM：画布、小地图、检查器读同一份结果。 */

const TERMINAL = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);

export const STATUS_TEXT = {
  idle: '未运行',
  pending: '等待',
  running: '执行中',
  ok: '完成',
  failed: '失败',
  blocked: '未执行',
  skipped: '已跳过',
  human: '待人工',
};

export const RUN_STATE_TEXT = {
  PENDING: '准备中',
  QUEUED: '已排队',
  RUNNING: '进行中',
  RETRYING: '正在重试',
  COMPLETED: '已完成',
  FAILED: '失败',
  TIMED_OUT: '超时',
  CANCELLED: '已停止',
};

function worstState(tasks) {
  if (!tasks.length) return 'idle';
  if (tasks.every((task) => task.skipped === true)) return 'skipped';
  if (tasks.some((task) => task.status === 'FAILED' || task.status === 'TIMED_OUT')) return 'failed';
  if (tasks.some((task) => task.status === 'BLOCKED' || task.status === 'CANCELLED')) return 'blocked';
  if (tasks.some((task) => task.status === 'RUNNING')) return 'running';
  if (tasks.every((task) => task.status === 'COMPLETED')) return 'ok';
  return 'pending';
}

function verifyState(task) {
  const last = Array.isArray(task.reviews) && task.reviews.length ? task.reviews.at(-1) : null;
  if (task.skipped === true) return { state: 'skipped' };
  if (task.needsHuman === true) return { state: 'human' };
  if (task.status === 'FAILED' || last?.status === 'REQUEST_CHANGES' || last?.status === 'REJECT') {
    return { state: 'failed' };
  }
  if (last?.status === 'PASS') return { state: 'ok' };
  if (last?.status === 'UNREVIEWED') return { state: 'blocked' };
  if (task.status === 'RUNNING') return { state: 'running' };
  if (task.status === 'BLOCKED' || task.status === 'CANCELLED') return { state: 'blocked' };
  return { state: task.status === 'COMPLETED' ? 'ok' : 'pending' };
}

function conditionState(list) {
  if (list.some((task) => task.status === 'RUNNING')) return { state: 'running' };
  if (!list.every((task) => TERMINAL.has(task.status))) return { state: 'pending' };
  return { state: list.every((task) => task.skipped === true) ? 'skipped' : 'ok' };
}

function defaultState(list) {
  if (list.some((task) => task.needsHuman === true)) return { state: 'human' };
  return { state: worstState(list) };
}

export function computeStatus(nodes, run) {
  const tasks = new Map((run?.graph?.tasks || []).map((task) => [task.id, task]));
  const map = run?.graph?.nodeMap || {};
  const out = {};
  for (const node of nodes) {
    const ids = Array.isArray(map[node.id]) ? map[node.id] : tasks.has(node.id) ? [node.id] : [];
    const list = ids.map((id) => tasks.get(id)).filter(Boolean);
    if (!list.length) {
      out[node.id] = { state: 'idle' };
    } else if (node.kind === 'verify') {
      out[node.id] = verifyState(list[0]);
    } else if (node.kind === 'condition') {
      out[node.id] = conditionState(list);
    } else {
      out[node.id] = defaultState(list);
    }
  }
  return out;
}
