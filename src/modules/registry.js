/* eslint-disable complexity -- 模组参数与注册表校验按声明字段逐项检查。 */
import { BUILDERS } from './builders.js';

const str = (v, max = 2000) => typeof v === 'string' && v.length <= max;
const bool = (v) => typeof v === 'boolean';
const num = (v, min, max) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;

function validateFields(params, spec) {
  const problems = [];
  const values = {};
  const source = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
  for (const key of Object.keys(source)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      problems.push(`禁止的参数名：${key}`);
      continue;
    }
    if (!Object.hasOwn(spec, key)) problems.push(`未知参数：${key}`);
  }
  for (const [key, rule] of Object.entries(spec)) {
    const raw = source[key];
    const has = Object.hasOwn(source, key) && raw !== undefined;
    if (!has) {
      if (rule.required) problems.push(`缺少必填参数：${key}`);
      else if (rule.default !== undefined) values[key] = rule.default;
      continue;
    }
    if (rule.type === 'string') {
      if (!str(raw, rule.max ?? 2000)) {
        problems.push(`参数 ${key} 必须是字符串（≤${rule.max ?? 2000}）`);
        continue;
      }
      if (rule.enum && !rule.enum.includes(raw)) {
        problems.push(`参数 ${key} 只能是 ${rule.enum.join('/')}`);
        continue;
      }
      values[key] = raw;
    } else if (rule.type === 'boolean') {
      if (!bool(raw)) {
        problems.push(`参数 ${key} 必须是布尔值`);
        continue;
      }
      values[key] = raw;
    } else if (rule.type === 'number') {
      if (!num(raw, rule.min ?? -Infinity, rule.max ?? Infinity)) {
        problems.push(`参数 ${key} 超出范围`);
        continue;
      }
      values[key] = raw;
    } else if (rule.type === 'array') {
      if (!Array.isArray(raw)) {
        problems.push(`参数 ${key} 必须是数组`);
        continue;
      }
      const minItems = rule.minItems ?? 0;
      const maxItems = rule.maxItems ?? 32;
      if (raw.length < minItems || raw.length > maxItems) {
        problems.push(`参数 ${key} 需要 ${minItems}–${maxItems} 项`);
        continue;
      }
      if (rule.items === 'string') {
        if (!raw.every((item) => str(item, rule.itemMax ?? 200))) {
          problems.push(`参数 ${key} 的项必须是字符串`);
          continue;
        }
        values[key] = [...raw];
      } else if (rule.items === 'object') {
        const out = [];
        let itemOk = true;
        for (const item of raw) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            itemOk = false;
            break;
          }
          const clean = {};
          if (typeof item.harnessId === 'string') clean.harnessId = item.harnessId.slice(0, 40);
          if (typeof item.role === 'string') clean.role = item.role.slice(0, 20);
          if (typeof item.name === 'string') clean.name = item.name.slice(0, 40);
          if (typeof item.title === 'string') clean.title = item.title.slice(0, 60);
          if (typeof item.prompt === 'string') clean.prompt = item.prompt.slice(0, 2000);
          if (typeof item.promptOverride === 'string')
            clean.promptOverride = item.promptOverride.slice(0, 1000);
          out.push(clean);
        }
        if (!itemOk) {
          problems.push(`参数 ${key} 的项必须是对象`);
          continue;
        }
        values[key] = out;
      } else {
        values[key] = [...raw];
      }
    } else if (rule.type === 'object') {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        problems.push(`参数 ${key} 必须是对象`);
        continue;
      }
      values[key] = { ...raw };
    }
  }
  return { problems, values };
}

const PANEL_SCHEMA = {
  topic: { type: 'string', max: 500 },
  participants: { type: 'array', items: 'object', minItems: 0, maxItems: 8 },
  maxRounds: { type: 'number', min: 1, max: 5, default: 2 },
  minRounds: { type: 'number', min: 1, max: 5, default: 1 },
  consensus: { type: 'object', default: { strategy: 'all' } },
  finalSynthesizer: { type: 'string', max: 40, default: '' },
  readKnowledge: { type: 'boolean', default: true },
  independence: {
    type: 'string',
    max: 40,
    enum: ['different-harness', 'different-provider', 'different-family'],
    default: 'different-harness',
  },
};

export const MODULES = Object.freeze({
  mod_single_task: {
    id: 'mod_single_task',
    name: '单任务委托',
    category: 'basic',
    description: '把需求交给一个执行者完成，最简计划。',
    phase: 1,
    params: {
      instruction: { type: 'string', max: 2000, default: '' },
      harnessId: { type: 'string', max: 40, default: '' },
      role: { type: 'string', max: 20, enum: ['maker'], default: 'maker' },
      title: { type: 'string', max: 60 },
      requires: { type: 'array', items: 'string', maxItems: 9, itemMax: 20, default: [] },
      expectedOutput: { type: 'array', items: 'string', maxItems: 16, itemMax: 200, default: [] },
      timeoutSec: { type: 'number', min: 10, max: 3600 },
    },
    ports: { inputs: ['none'], outputs: ['task'] },
  },
  mod_parallel_compare: {
    id: 'mod_parallel_compare',
    name: '并行对比+汇总',
    category: 'collab',
    description: '让 2–8 个执行者各写一版方案，再由汇总者对比取舍。',
    phase: 1,
    params: {
      participants: { type: 'array', items: 'object', minItems: 0, maxItems: 8 },
      mode: { type: 'string', max: 10, enum: ['same', 'split'], default: 'same' },
      instruction: { type: 'string', max: 2000, default: '' },
      synthesizerHarness: { type: 'string', max: 40, default: '' },
      criteria: { type: 'string', max: 400, default: '' },
    },
    ports: { inputs: ['none'], outputs: ['task'] },
  },
  mod_review_revise: {
    id: 'mod_review_revise',
    name: '独立复核/修订',
    category: 'collab',
    description: '一个执行者完成，再由独立复核者检查并触发修订。',
    phase: 1,
    params: {
      targetInstruction: { type: 'string', max: 2000, default: '' },
      makerHarness: { type: 'string', max: 40, default: '' },
      reviewerHarness: { type: 'string', max: 40, default: '' },
      maxRevisions: { type: 'number', min: 0, max: 3, default: 1 },
      independence: {
        type: 'string',
        max: 40,
        enum: ['different-harness', 'different-provider', 'different-family'],
        default: 'different-harness',
      },
      acceptance: { type: 'string', max: 400, default: '' },
    },
    ports: { inputs: ['none'], outputs: ['task'] },
  },
  mod_panel_discuss: {
    id: 'mod_panel_discuss',
    name: '讨论/圆桌',
    category: 'collab',
    description: '有界多轮讨论、typed 黑板交接与共识早停。',
    phase: 1,
    params: PANEL_SCHEMA,
    ports: { inputs: ['none'], outputs: ['discussion'] },
  },
  mod_plan_execute_summary: {
    id: 'mod_plan_execute_summary',
    name: '计划→执行→总结',
    category: 'plan',
    description: '先给方案，再并行执行、独立复核，最后汇总。',
    phase: 1,
    params: {
      plannerHarness: { type: 'string', max: 40, default: '' },
      executors: { type: 'array', items: 'object', minItems: 0, maxItems: 6 },
      reviewerHarness: { type: 'string', max: 40, default: '' },
      summarize: { type: 'boolean', default: true },
      instruction: { type: 'string', max: 2000, default: '' },
      synthesizerHarness: { type: 'string', max: 40, default: '' },
    },
    ports: { inputs: ['none'], outputs: ['task'] },
  },
  mod_broadcast: {
    id: 'mod_broadcast',
    name: '独立作答+汇总',
    category: 'basic',
    description: '同一任务交给多个执行者独立作答后汇总（旧广播兼容）。',
    phase: 1,
    params: {
      instruction: { type: 'string', max: 2000, default: '' },
      synthesizerHarness: { type: 'string', max: 40, default: '' },
    },
    ports: { inputs: ['none'], outputs: ['task'] },
  },
  mod_relay: {
    id: 'mod_relay',
    name: '链式接力',
    category: 'basic',
    description: '按顺序逐个交接执行，附结构化交接契约（旧接力兼容）。',
    phase: 1,
    params: {
      order: { type: 'array', items: 'object', minItems: 0, maxItems: 8 },
      handoffContract: { type: 'boolean', default: true },
      instruction: { type: 'string', max: 2000, default: '' },
    },
    ports: { inputs: ['none'], outputs: ['task'] },
  },
});

export function listModules({ phase = 1 } = {}) {
  return Object.values(MODULES)
    .filter((m) => m.phase <= phase)
    .map((m) => ({ ...m, params: { ...m.params } }));
}

export function getModule(id) {
  return Object.hasOwn(MODULES, String(id || '')) ? MODULES[String(id)] : null;
}

export function validateModuleParams(id, params) {
  const mod = getModule(id);
  if (!mod) return { ok: false, problems: [`未知模组：${String(id).slice(0, 40)}`], values: {} };
  const checked = validateFields(params, mod.params);
  return { ok: checked.problems.length === 0, problems: checked.problems, values: checked.values };
}

/**
 * 实例化模组为模拟片段（带确定前缀）。
 * @param {string} id 模组 id
 * @param {object} params 参数
 * @param {object} ctx { prompt, title, roster, harnessIds }
 * @param {string} prefix 实例前缀（由规划器按序号分配）
 */
export function instantiateModule(id, params, ctx, prefix = 'm1') {
  const mod = getModule(id);
  if (!mod)
    return {
      ok: false,
      code: 'module_unknown',
      problems: [`未知模组：${String(id).slice(0, 40)}`],
      nodes: [],
    };
  const checked = validateModuleParams(id, params);
  if (!checked.ok) {
    return { ok: false, code: 'module_params_invalid', problems: checked.problems, nodes: [] };
  }
  const builder = BUILDERS[id];
  if (typeof builder !== 'function') {
    return { ok: false, code: 'module_missing_builder', problems: [`模组 ${id} 没有 builder`], nodes: [] };
  }
  let built;
  try {
    built = builder(checked.values, ctx || {}, prefix);
  } catch (error) {
    return { ok: false, code: 'module_build_failed', problems: [String(error?.message || error)], nodes: [] };
  }
  const nodes = Array.isArray(built?.nodes) ? built.nodes : [];
  if (nodes.length > 32) {
    return { ok: false, code: 'module_too_large', problems: ['模组展开节点超过 32 个'], nodes: [] };
  }
  return {
    ok: true,
    moduleId: id,
    params: checked.values,
    nodes,
    warnings: Array.isArray(built?.warnings) ? built.warnings : [],
  };
}
