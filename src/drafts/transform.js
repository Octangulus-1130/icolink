/**
 * Phase 3 确定性逻辑节点辅助：transform 白名单模板求值与结构化字段提取。
 * 纯函数、不执行任意代码/命令/网络，所有输入先按数据截断。
 */
import { extractOutputField } from '../task-graph/condition.js';
import { TRANSFORM_PLACEHOLDER_GLOBAL, TRANSFORM_PLACEHOLDER_RE } from './schema.js';

export const TRANSFORM_MAX_TOTAL = 16000;

function safePathGet(root, path) {
  if (!root || typeof root !== 'object') return undefined;
  let cur = root;
  for (const part of String(path || '').split('.')) {
    if (!part || ['__proto__', 'constructor', 'prototype'].includes(part)) return undefined;
    if (!cur || typeof cur !== 'object' || !Object.hasOwn(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function scalarText(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}

export function formatTransformInputs(upstream, maxChars = 8000) {
  const list = Array.isArray(upstream) ? upstream : [];
  const parts = [];
  let used = 0;
  for (const item of list) {
    const id = String(item?.id || '');
    const title = String(item?.title || '');
    const output = String(item?.output || '').slice(0, 2400);
    const block = `${id}${title ? `（${title}）` : ''}：\n${output}`;
    if (used + block.length > maxChars) {
      const room = Math.max(0, maxChars - used - 2);
      if (room > 32) parts.push(block.slice(0, room));
      break;
    }
    parts.push(block);
    used += block.length + 2;
  }
  return parts.join('\n\n').slice(0, maxChars);
}

/**
 * 计算 transform 输出（白名单占位符：params.x / inputs / steps.<nodeId>.<field>）。
 * @param {{outputs: Array<{name:string,template:string}>, writeKnowledge?:boolean}} transform
 * @param {{params?:object, inputs?:string, steps?:Record<string,{output?:string}>}} context
 */
export function evaluateTransform(transform, context = {}) {
  const outputs = Array.isArray(transform?.outputs) ? transform.outputs : [];
  const params = context.params && typeof context.params === 'object' ? context.params : {};
  const inputs = String(context.inputs || '').slice(0, 8000);
  const steps = context.steps && typeof context.steps === 'object' ? context.steps : {};
  const result = {};
  let total = 0;
  for (const output of outputs) {
    const name = String(output?.name || '');
    const template = String(output?.template || '');
    if (
      !/^[a-zA-Z_][a-zA-Z0-9_]{0,31}$/.test(name) ||
      ['__proto__', 'constructor', 'prototype'].includes(name)
    ) {
      return { ok: false, code: 'transform_template_invalid', message: '输出名不合法' };
    }
    if (template.includes('{{') || template.includes('}}')) {
      for (const match of template.matchAll(/\{\{([\s\S]*?)\}\}/g)) {
        const token = `{{${match[1]}}}`;
        if (!TRANSFORM_PLACEHOLDER_RE.test(token)) {
          return { ok: false, code: 'transform_unsafe_expression', message: '模板包含非白名单占位符' };
        }
        if (
          match[1]
            .trim()
            .split('.')
            .some((p) => ['__proto__', 'constructor', 'prototype'].includes(p))
        ) {
          return { ok: false, code: 'transform_unsafe_expression', message: '模板占位符禁止原型键' };
        }
      }
      const scrubbed = template.replace(TRANSFORM_PLACEHOLDER_GLOBAL, '');
      if (/[{}]/.test(scrubbed)) {
        return { ok: false, code: 'transform_unsafe_expression', message: '模板花括号不合法' };
      }
    }
    const rendered = template.replace(
      /\{\{\s*(?:(inputs)\s*|(params|steps)\.([A-Za-z0-9_.-]{1,40})\s*)\}\}/g,
      (_all, bareInputs, scope, path) => {
        if (bareInputs) return inputs;
        if (scope === 'params') return scalarText(safePathGet(params, path));
        const dot = path.indexOf('.');
        const nodeId = dot === -1 ? path : path.slice(0, dot);
        const field = dot === -1 ? 'output' : path.slice(dot + 1);
        const step = steps[nodeId];
        const raw = String(step?.output ?? '');
        if (field === 'output') return raw.slice(0, 4000);
        return extractOutputField(raw, field).slice(0, 4000);
      },
    );
    total += rendered.length;
    if (total > TRANSFORM_MAX_TOTAL) {
      return { ok: false, code: 'transform_too_large', message: 'transform 输出总长度超过 16000 字' };
    }
    result[name] = rendered;
  }
  return { ok: true, outputs: result, totalChars: total };
}

export function formatTransformResult(outputs) {
  const names = Object.keys(outputs || {});
  if (!names.length) return '';
  return names.map((name) => `${name}: ${outputs[name]}`).join('\n');
}

/** 从上游输出里取列表（fanOut.over），限长 16000 字；失败返回空数组。 */
export function extractList(output, field = '') {
  const raw = String(output ?? '').slice(0, 16000);
  let value;
  if (field) {
    const extracted = extractOutputField(raw, field);
    try {
      value = JSON.parse(extracted);
    } catch {
      value = extracted
        .split(/[\n,，]/)
        .map((x) => x.trim())
        .filter(Boolean);
    }
  } else {
    try {
      const parsed = JSON.parse(raw.trim());
      value = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? null : null;
      if (!Array.isArray(value)) {
        for (const v of Object.values(parsed && typeof parsed === 'object' ? parsed : {})) {
          if (Array.isArray(v)) {
            value = v;
            break;
          }
        }
      }
    } catch {
      value = raw
        .split(/\r?\n/)
        .map((x) => x.replace(/^\s*[-*]\s*/, '').trim())
        .filter(Boolean);
    }
  }
  return Array.isArray(value) ? value : [];
}
