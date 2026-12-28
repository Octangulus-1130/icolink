/* eslint-disable complexity -- 计划 JSON 展开按块类型逐项处理依赖与模组实例化。 */
import { instantiateModule, getModule } from '../modules/registry.js';
import { normalizeNode, KNOWN_NODE_KINDS } from '../drafts/schema.js';

const MAX_JSON_BYTES = 32 * 1024;
const MAX_DEPTH = 64;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function scrub(value, depth = 0) {
  if (depth > MAX_DEPTH) throw new Error('json_too_deep');
  if (Array.isArray(value)) return value.slice(0, 64).map((item) => scrub(item, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    let count = 0;
    for (const [key, item] of Object.entries(value)) {
      if (count >= 64) break;
      if (FORBIDDEN_KEYS.has(key)) continue;
      Object.defineProperty(out, key, {
        value: scrub(item, depth + 1),
        enumerable: true,
        configurable: true,
        writable: true,
      });
      count += 1;
    }
    return out;
  }
  if (typeof value === 'string') return value.slice(0, 8000);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  return null;
}

/** 提取首个平衡 JSON 对象（限 32KB / 64 层 / 拒绝原型键）。 */
export function parsePlannerJson(text) {
  const raw = String(text ?? '');
  if (/^\s*\[/.test(raw)) {
    return { ok: false, code: 'invalid_output', message: '规划输出必须是 JSON 对象' };
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_JSON_BYTES * 2) {
    return { ok: false, code: 'invalid_output', message: '规划输出过大' };
  }
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  let end = -1;
  for (let i = 0; i < raw.length && i < MAX_JSON_BYTES * 2; i += 1) {
    const ch = raw[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (start === -1) start = i;
      depth += 1;
      if (depth > MAX_DEPTH) return { ok: false, code: 'invalid_output', message: 'JSON 嵌套过深' };
    } else if (ch === '}') {
      if (start !== -1) {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
  }
  if (start === -1 || end === -1)
    return { ok: false, code: 'invalid_output', message: '没有找到完整 JSON 对象' };
  const slice = raw.slice(start, end + 1);
  if (Buffer.byteLength(slice, 'utf8') > MAX_JSON_BYTES) {
    return { ok: false, code: 'invalid_output', message: '规划 JSON 超过 32KB' };
  }
  let parsed;
  try {
    parsed = JSON.parse(slice);
  } catch {
    return { ok: false, code: 'invalid_output', message: '规划输出不是合法 JSON' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, code: 'invalid_output', message: '规划输出必须是 JSON 对象' };
  }
  return { ok: true, value: scrub(parsed) };
}

function validPrefix(raw, index) {
  const id = typeof raw === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,20}$/.test(raw) ? raw : `b${index + 1}`;
  return id;
}

/**
 * 把 LLM 输出中的 blocks/tasks 实例化为 Draft 节点；任何不合法都返回 ok:false。
 */
export function expandPlanBlocks(parsed, ctx) {
  const source = parsed && typeof parsed === 'object' ? parsed : {};
  const blocks = Array.isArray(source.blocks) ? source.blocks.slice(0, 8) : [];
  const directTasks = Array.isArray(source.tasks) ? source.tasks.slice(0, 8) : [];
  if (!blocks.length && !directTasks.length) {
    return { ok: false, code: 'invalid_output', message: '规划没有给出任何步骤' };
  }
  const nodes = [];
  const warnings = [];
  const moduleIds = [];
  const blockEntry = new Map();
  blocks.forEach((block, index) => {
    if (!block || typeof block !== 'object' || Array.isArray(block)) {
      throw new Error('block_invalid');
    }
    const moduleId = typeof block.moduleId === 'string' ? block.moduleId.trim().slice(0, 40) : '';
    if (!getModule(moduleId)) throw new Error('module_unknown');
    const prefix = validPrefix(block.id, index);
    const params =
      block.params && typeof block.params === 'object' && !Array.isArray(block.params) ? block.params : {};
    // 只保留模组声明过的参数，禁止把权限/确认字段塞进参数
    const result = instantiateModule(moduleId, params, ctx, prefix);
    if (!result.ok) {
      const error = new Error(result.problems.join('；') || 'module_invalid');
      error.code = result.code || 'invalid_output';
      throw error;
    }
    const localNodes = result.nodes.map((n, i) => normalizeNode(n, i));
    nodes.push(...localNodes);
    if (!moduleIds.includes(moduleId)) moduleIds.push(moduleId);
    const deps = Array.isArray(block.dependencies)
      ? block.dependencies.filter((d) => typeof d === 'string').slice(0, 8)
      : [];
    blockEntry.set(prefix, { ids: localNodes.map((n) => n.id), deps, moduleId });
    for (const warn of result.warnings || []) warnings.push(String(warn).slice(0, 40));
  });
  // 处理块间依赖
  for (const [, info] of blockEntry) {
    if (!info.deps.length) continue;
    for (const depBlock of info.deps) {
      const target = blockEntry.get(depBlock);
      if (!target) throw new Error('block_dependency_missing');
      const targetEntry = target.ids;
      for (const node of nodes) {
        if (!info.ids.includes(node.id)) continue;
        if ((node.dependencies || []).length === 0) {
          const targetDeps = [];
          for (const tid of targetEntry) {
            const base = nodes.find((n) => n.id === tid);
            if (
              base &&
              (base.kind === 'agent' ||
                base.kind === 'panel' ||
                base.kind === 'parallel' ||
                base.kind === 'aggregate' ||
                base.kind === 'loop')
            ) {
              targetDeps.push(tid);
            }
          }
          // 对复合块只需依赖入口节点；若块仅有一个节点则直接依赖
          const pick = targetDeps.length ? targetDeps.slice(0, 1) : targetEntry.slice(0, 1);
          node.dependencies = [...new Set([...(node.dependencies || []), ...pick])];
        }
      }
    }
  }
  // 直接任务：仅基础节点
  for (let i = 0; i < directTasks.length; i += 1) {
    const raw = directTasks[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('task_invalid');
    const kind = typeof raw.kind === 'string' ? raw.kind : 'agent';
    if (!KNOWN_NODE_KINDS.has(kind === 'fanout' ? 'fan-out' : kind)) {
      throw new Error('draft_node_kind_invalid');
    }
    if (typeof raw.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(raw.id)) {
      throw new Error('draft_id_invalid');
    }
    const node = normalizeNode(raw, i);
    nodes.push(node);
  }
  const title = typeof source.title === 'string' ? source.title.slice(0, 60) : '';
  const rationaleRaw = source.rationale && typeof source.rationale === 'object' ? source.rationale : {};
  const rationale = {
    summary: typeof rationaleRaw.summary === 'string' ? rationaleRaw.summary.slice(0, 500) : '',
    reasons: (Array.isArray(rationaleRaw.reasons) ? rationaleRaw.reasons : [])
      .filter((item) => typeof item === 'string')
      .slice(0, 8)
      .map((text) => ({ code: 'llm_plan', text: text.slice(0, 200) })),
  };
  return { ok: true, nodes, warnings, title, rationale, moduleIds };
}
