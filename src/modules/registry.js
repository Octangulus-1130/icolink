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
          if (typeof item.template === 'string') clean.template = item.template.slice(0, 500);
          if (typeof item.value === 'string') clean.value = item.value.slice(0, 200);
          if (typeof item.op === 'string') clean.op = item.op.slice(0, 16);
          if (typeof item.instruction === 'string') clean.instruction = item.instruction.slice(0, 2000);
          if (Array.isArray(item.to)) {
            clean.to = item.to
              .filter((x) => typeof x === 'string')
              .slice(0, 32)
              .map((x) => x.slice(0, 40));
          }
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
  untilField: { type: 'string', max: 40, default: 'continue' },
  finalSynthesizer: { type: 'string', max: 40, default: '' },
  readKnowledge: { type: 'boolean', default: true },
  independence: {
    type: 'string',
    max: 40,
    enum: ['different-harness', 'different-provider', 'different-family'],
    default: 'different-harness',
  },
};

const HANDOFF_SCHEMA = {
  order: { type: 'array', items: 'object', minItems: 0, maxItems: 8 },
  handoffContract: { type: 'boolean', default: true },
  instruction: { type: 'string', max: 2000, default: '' },
  roles: { type: 'array', items: 'object', minItems: 0, maxItems: 8 },
  objective: { type: 'string', max: 400, default: '' },
  deliverable: { type: 'string', max: 400, default: '' },
  boundaries: { type: 'string', max: 400, default: '' },
};

const RESEARCH_SCHEMA = {
  sources: { type: 'array', items: 'object', minItems: 0, maxItems: 6 },
  requireCitations: { type: 'boolean', default: true },
  topic: { type: 'string', max: 500, default: '' },
  instruction: { type: 'string', max: 2000, default: '' },
  synthesizerHarness: { type: 'string', max: 40, default: '' },
  title: { type: 'string', max: 60 },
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
    description: '按顺序逐个交接执行，附完整结构化交接契约（角色/目标/交付物/边界）。',
    phase: 1,
    version: 2,
    params: HANDOFF_SCHEMA,
    ports: { inputs: ['none'], outputs: ['task'] },
  },
  mod_discussion_until: {
    id: 'mod_discussion_until',
    name: '讨论直到条件达成',
    category: 'collab',
    description: '多轮讨论并按主持人结构化字段 continue 早停（until 共识策略）。',
    phase: 3,
    params: PANEL_SCHEMA,
    ports: { inputs: ['none'], outputs: ['discussion'] },
  },
  mod_test_fix_loop: {
    id: 'mod_test_fix_loop',
    name: '测试-修复循环',
    category: 'plan',
    description: '修复 → 验证测试 → 直到 PASS 的有界循环（展开为普通节点 + when 早停）。',
    phase: 3,
    params: {
      testInstruction: { type: 'string', max: 2000, default: '' },
      maxIterations: { type: 'number', min: 1, max: 5, default: 2 },
      verifierHarness: { type: 'string', max: 40, default: '' },
      fixerHarness: { type: 'string', max: 40, default: '' },
      instruction: { type: 'string', max: 2000, default: '' },
      acceptance: { type: 'string', max: 400, default: 'PASS' },
      title: { type: 'string', max: 60 },
    },
    ports: { inputs: ['none'], outputs: ['task'] },
  },
  mod_research_cite: {
    id: 'mod_research_cite',
    name: '多来源调研+引用合成',
    category: 'plan',
    description: '并行调研多个来源，最后合成并强制引用证据。',
    phase: 3,
    params: RESEARCH_SCHEMA,
    ports: { inputs: ['none'], outputs: ['task'] },
  },
  mod_research_synth: {
    id: 'mod_research_synth',
    name: '调研合成',
    category: 'plan',
    description: '多来源调研并引用合成的别名模组（兼容契约 id）。',
    phase: 3,
    params: RESEARCH_SCHEMA,
    ports: { inputs: ['none'], outputs: ['task'] },
  },
  mod_approval_gate: {
    id: 'mod_approval_gate',
    name: '人工确认闸门',
    category: 'automation',
    description: '在任务前/后插入人工确认节点（等待批准/拒绝/超时）。',
    phase: 3,
    params: {
      prompt: { type: 'string', max: 200, default: '请确认是否继续' },
      timeoutMs: { type: 'number', min: 60000, max: 604800000, default: 1800000 },
      onTimeout: { type: 'string', max: 16, enum: ['cancel', 'complete'], default: 'cancel' },
      when: { type: 'string', max: 16, enum: ['before', 'after'], default: 'before' },
      title: { type: 'string', max: 60 },
    },
    ports: { inputs: ['task'], outputs: ['task'] },
  },
  mod_approval_flow: {
    id: 'mod_approval_flow',
    name: '带审批流程',
    category: 'automation',
    description: '任务执行前加一道人工确认（单任务 + approval）。',
    phase: 3,
    params: {
      prompt: { type: 'string', max: 200, default: '请确认是否继续' },
      timeoutMs: { type: 'number', min: 60000, max: 604800000, default: 1800000 },
      onTimeout: { type: 'string', max: 16, enum: ['cancel', 'complete'], default: 'cancel' },
      instruction: { type: 'string', max: 2000, default: '' },
      harnessId: { type: 'string', max: 40, default: '' },
      title: { type: 'string', max: 60 },
    },
    ports: { inputs: ['none'], outputs: ['task'] },
  },
  mod_trigger_flow: {
    id: 'mod_trigger_flow',
    name: '带触发器流程',
    category: 'automation',
    description: '触发器占位节点 + 可参数化模组体（当前触发器为 manual 占位，Phase 4 全量启用）。',
    phase: 3,
    params: {
      trigger: { type: 'object', default: { type: 'manual', enabled: false } },
      bodyModuleId: {
        type: 'string',
        max: 80,
        enum: [
          'mod_single_task',
          'mod_parallel_compare',
          'mod_review_revise',
          'mod_panel_discuss',
          'mod_broadcast',
          'mod_relay',
        ],
        default: 'mod_single_task',
      },
      bodyParams: { type: 'object', default: {} },
      instruction: { type: 'string', max: 2000, default: '' },
      title: { type: 'string', max: 60 },
    },
    ports: { inputs: ['none'], outputs: ['task'] },
  },
  mod_fallback_chain: {
    id: 'mod_fallback_chain',
    name: '失败 fallback 链',
    category: 'basic',
    description: '主执行者失败后按顺序换备用执行者（有界 fallbackChain）。',
    phase: 3,
    params: {
      primary: { type: 'string', max: 40, default: '' },
      fallbacks: { type: 'array', items: 'string', minItems: 0, maxItems: 4, itemMax: 40, default: [] },
      instruction: { type: 'string', max: 2000, default: '' },
      title: { type: 'string', max: 60 },
    },
    ports: { inputs: ['none'], outputs: ['task'] },
  },
  mod_fanout_map: {
    id: 'mod_fanout_map',
    name: '并行展开/映射',
    category: 'collab',
    description: '按参与者或列表展开并行子任务（fan-out），编译为普通任务。',
    phase: 3,
    params: {
      participants: { type: 'array', items: 'object', minItems: 0, maxItems: 16 },
      items: { type: 'array', items: 'string', minItems: 0, maxItems: 16, itemMax: 200, default: [] },
      itemVar: { type: 'string', max: 32, default: 'item' },
      maxItems: { type: 'number', min: 1, max: 32, default: 16 },
      instruction: { type: 'string', max: 2000, default: '' },
      title: { type: 'string', max: 60 },
    },
    ports: { inputs: ['none'], outputs: ['task'] },
  },
  mod_transform_pipeline: {
    id: 'mod_transform_pipeline',
    name: '模板/字段变换',
    category: 'basic',
    description: '服务端确定性变换（白名单占位符），不调用 Harness。',
    phase: 3,
    params: {
      outputs: { type: 'array', items: 'object', minItems: 0, maxItems: 8 },
      writeKnowledge: { type: 'boolean', default: false },
      instruction: { type: 'string', max: 2000, default: '' },
      title: { type: 'string', max: 60 },
    },
    ports: { inputs: ['task'], outputs: ['task'] },
  },
});

export function listModules({ phase = 3 } = {}) {
  return Object.values(MODULES)
    .filter((m) => m.phase <= phase)
    .map((m) => ({ ...m, version: m.version || 1, params: { ...m.params } }));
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
    const depth = Number(ctx?.__moduleDepth) || 0;
    const scopedCtx = {
      ...(ctx || {}),
      __moduleDepth: depth + 1,
      instantiate: (moduleId, params, childPrefix) => {
        if (depth >= 1) {
          return {
            ok: false,
            code: 'subflow_nested_unsupported',
            problems: ['模组只支持一层嵌套'],
            nodes: [],
          };
        }
        return instantiateModule(moduleId, params, ctx || {}, childPrefix);
      },
    };
    built = builder(checked.values, scopedCtx, prefix);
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
