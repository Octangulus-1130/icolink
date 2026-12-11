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

export function worstState(tasks) {
  if (!tasks.length) return 'idle';
  if (tasks.every((task) => task.skipped === true)) return 'skipped';
  if (tasks.some((task) => task.status === 'FAILED' || task.status === 'TIMED_OUT')) return 'failed';
  if (tasks.some((task) => task.status === 'BLOCKED' || task.status === 'CANCELLED')) return 'blocked';
  if (tasks.some((task) => task.status === 'RUNNING')) return 'running';
  if (tasks.every((task) => task.status === 'COMPLETED')) return 'ok';
  return 'pending';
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
      continue;
    }
    if (node.kind === 'verify') {
      const task = list[0];
      const last = Array.isArray(task.reviews) && task.reviews.length ? task.reviews.at(-1) : null;
      if (task.skipped === true) out[node.id] = { state: 'skipped' };
      else if (task.needsHuman === true) out[node.id] = { state: 'human' };
      else if (task.status === 'FAILED' || last?.status === 'REQUEST_CHANGES' || last?.status === 'REJECT') {
        out[node.id] = { state: 'failed' };
      } else if (last?.status === 'PASS') out[node.id] = { state: 'ok' };
      else if (last?.status === 'UNREVIEWED') out[node.id] = { state: 'blocked' };
      else if (task.status === 'RUNNING') out[node.id] = { state: 'running' };
      else if (task.status === 'BLOCKED' || task.status === 'CANCELLED') out[node.id] = { state: 'blocked' };
      else out[node.id] = { state: task.status === 'COMPLETED' ? 'ok' : 'pending' };
      continue;
    }
    if (node.kind === 'condition') {
      if (list.some((task) => task.status === 'RUNNING')) out[node.id] = { state: 'running' };
      else if (list.every((task) => TERMINAL.has(task.status))) {
        out[node.id] = { state: list.every((task) => task.skipped === true) ? 'skipped' : 'ok' };
      } else out[node.id] = { state: 'pending' };
      continue;
    }
    out[node.id] = list.some((task) => task.needsHuman === true)
      ? { state: 'human' }
      : { state: worstState(list) };
  }
  return out;
}
