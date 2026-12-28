import { createHash } from 'node:crypto';

/** 确定性 JSON：对象键排序、数组保序、不写空白。语义哈希与 diff 共用。 */
export function stableStringify(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined && typeof value[key] !== 'function')
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return 'null';
}

export function sha256Hex(text) {
  return createHash('sha256')
    .update(String(text ?? ''), 'utf8')
    .digest('hex');
}

export function stripVisualFields(node) {
  if (!node || typeof node !== 'object') return node;
  const { position: _position, ...rest } = node;
  return rest;
}

/** 语义哈希：忽略节点坐标，但保留节点数组顺序与每个节点对象键排序。 */
export function semanticHash(draft) {
  const tasks = Array.isArray(draft?.graph?.tasks) ? draft.graph.tasks : [];
  const payload = {
    schema: 1,
    graphVersion: 1,
    title: draft?.title ?? '',
    prompt: draft?.prompt ?? '',
    params: draft?.params ?? [],
    defaults: draft?.defaults ?? null,
    promptTemplate: draft?.promptTemplate ?? '',
    target: draft?.target ?? null,
    graph: { tasks: tasks.map(stripVisualFields) },
  };
  return sha256Hex(stableStringify(payload));
}
