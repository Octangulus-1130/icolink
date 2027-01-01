/**
 * JSDoc 类型的守门测试。
 *
 * 类型只活在注释里，改名、挪文件、加字段都不会有任何运行时东西变红。这个文件
 * 把「注释与代码对得上」变成可执行断言：
 *
 * 1. 每处 `import('./x.js').Name` 都指向真实文件里真实声明过的 `@typedef`；
 * 2. 有纯函数产出的六个类型（PublicRun / PublicStep / PublicEvent /
 *    TaskSnapshot / Trigger / WorkflowTemplate），声明字段与产出完全一致；
 *    TaskSnapshot 还会比对运行时、落盘、对外三种投影——
 *    加字段忘了写类型、或者类型里留着早被删掉的字段，都会红；
 * 3. 十二个跨模块类型都在，且 `types.js` 保持「只有类型、没有运行时导出」。
 *
 * 不做的事：不校验每个 `@property` 的类型是否精确，也不校验可选性——那需要
 * 真正的类型检查器。`optional` 是人工维护的允许清单：它只保证「字段名不漂移」，
 * 不保证「这个字段在某一层一定存在」。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { sanitizeTaskGraph } from '../src/store/sanitizers.js';
import { publicEvent, publicRun } from '../src/store/public-shape.js';
import { normalizeTask } from '../src/task-graph/schema.js';
import { normalizeTrigger } from '../src/triggers/schema.js';
import { normalizeTemplate } from '../src/workflows/schema.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const BIN = path.join(ROOT, 'bin');
const TYPES_FILE = path.join(SRC, 'types.js');

/** 计划文档 §4.4 点名要有的跨模块结构。删掉任何一个都会让边界重新变成口口相传。 */
const CROSS_MODULE_TYPES = [
  'RunRecord',
  'StepRecord',
  'PublicRun',
  'PublicStep',
  'PublicEvent',
  'TaskSnapshot',
  'TaskGraph',
  'DesignTask',
  'HarnessProfile',
  'McpClientProfile',
  'Trigger',
  'WorkflowTemplate',
];

const rel = (file) => path.relative(ROOT, file).split(path.sep).join('/');

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

/** 从 `{` 开始，返回配对 `}` 之后的下标。@property 的类型里有嵌套花括号。 */
function afterBraces(text, start) {
  if (text[start] !== '{') return start;
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return text.length;
}

function propertiesOf(block) {
  const names = [];
  for (const match of block.matchAll(/@property\s+\{/g)) {
    const after = afterBraces(block, match.index + match[0].length - 1);
    const hit = /^\s+\[?([A-Za-z_$][\w$]*)\]?/.exec(block.slice(after));
    if (hit) names.push(hit[1]);
  }
  return names;
}

/**
 * 一个文件里声明了哪些类型，以及每个类型声明了哪些字段。
 *
 * 按 `/**` 切块而不是全文扫描：否则下一个类型的 @property 会被算进上一个。
 */
function typedefsOf(text) {
  const out = new Map();
  for (const chunk of text.split('/**').slice(1)) {
    const block = chunk.split('*/')[0];
    const at = block.indexOf('@typedef');
    if (at < 0) continue;
    let i = at + '@typedef'.length;
    while (i < block.length && /\s/.test(block[i])) i += 1;
    if (block[i] === '{') i = afterBraces(block, i);
    const name = /^\s+([A-Za-z_$][\w$]*)/.exec(block.slice(i));
    if (name) out.set(name[1], new Set(propertiesOf(block)));
  }
  return out;
}

/** 注释里的类型引用；写法统一是 import('./x.js').Name。 */
function referencesOf(text) {
  const out = [];
  for (const match of text.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)\s*\.\s*([A-Za-z_$][\w$]*)/g)) {
    out.push({ spec: match[1], name: match[2] });
  }
  return out;
}

test('JSDoc 类型引用都指向真实存在且声明过的类型', () => {
  const problems = [];
  let count = 0;
  for (const file of [...walk(SRC), ...walk(BIN)]) {
    for (const ref of referencesOf(fs.readFileSync(file, 'utf8'))) {
      count += 1;
      const target = path.resolve(path.dirname(file), ref.spec);
      if (!fs.existsSync(target)) {
        problems.push(`${rel(file)} -> ${ref.spec}：文件不存在`);
        continue;
      }
      if (!typedefsOf(fs.readFileSync(target, 'utf8')).has(ref.name)) {
        problems.push(`${rel(file)} -> ${ref.spec}#${ref.name}：没有这个 @typedef`);
      }
    }
  }
  // 阈值防的是「正则失效 → 一条都没匹配到 → 测试假绿」。
  assert.ok(count >= 10, `只解析到 ${count} 处类型引用，检查 referencesOf 的匹配规则`);
  assert.deepEqual(problems, [], `类型引用有问题：\n${problems.join('\n')}`);
});

const RUN_SAMPLE = {
  id: 'run_sample',
  prompt: '整理一下这次改动',
  projectId: '',
  cwd: '/tmp',
  harnessIds: ['claude'],
  state: 'PENDING',
  mode: 'lead',
  note: '',
  rounds: 1,
  synthesize: false,
  synthesizerId: null,
  timeoutMs: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  steps: [],
};

/** TaskSnapshot 在三种投影里都可能缺席的字段：运行时没写、或落盘/对外被裁掉。 */
const TASK_OPTIONAL = [
  // 执行器跑起来才写
  'ok',
  'needsHuman',
  'skipped',
  'outputDigest',
  'assignmentReasons',
  'assignmentAudit',
  'sharedArtifacts',
  'artifactsShared',
  // 批次 7：可选隔离声明（旧任务/非模板任务缺失）
  'writesFiles',
  'kind',
  'role',
  'riskLevel',
  // 只有运行时与落盘有，对外快照裁掉
  'requires',
  'expectedOutput',
  'inputArtifacts',
  'taskType',
  'contextBudgetChars',
  'when',
  'retryPolicy',
  'reviewer',
  'reviewPolicy',
  'recoverySafe',
  'conditionEvaluated',
  // 只存在于运行时内存，落盘换成 outputDigest
  'output',
  'history',
];

const GRAPH_SAMPLE = { ...RUN_SAMPLE, graph: { tasks: [{ id: 'task-1' }] } };

/**
 * 类型 → 真实产出函数的对照表。
 *
 * 只列「有纯函数能造出一份完整样本」的类型；`RunRecord` / `StepRecord` /
 * `DesignTask` 由 Store 与画布维护，样本要起临时目录，留给各自的单测。
 * `optional` 是投影时才缺失的字段，不算漂移。
 */
const FIELD_CONTRACTS = [
  {
    type: 'PublicRun',
    keys: () => Object.keys(publicRun(RUN_SAMPLE)),
    optional: ['relaySegments', 'roundtableRoles'],
  },
  {
    type: 'PublicStep',
    keys: () => Object.keys(publicRun({ ...RUN_SAMPLE, steps: [{ id: 'stp_1' }] }).steps[0]),
    optional: ['roundtableRole', 'roleFindings', 'roleVote'],
  },
  {
    type: 'PublicEvent',
    keys: () =>
      Object.keys(publicEvent({ seq: 1, at: 'now', kind: 'run', id: 'run_sample', state: 'PENDING' })),
    optional: [
      'detail',
      'attempt',
      'childRunId',
      'code',
      'taskId',
      'role',
      'round',
      'count',
      'findingId',
      'status',
      'fromStatus',
      'action',
      'category',
      'severity',
      'revision',
      'steerId',
      'stepId',
      'chars',
      'exploration',
      'reasonCode',
    ],
  },
  {
    type: 'TaskSnapshot',
    label: '运行时',
    keys: () => Object.keys(normalizeTask({})),
    optional: TASK_OPTIONAL,
  },
  {
    type: 'TaskSnapshot',
    label: '落盘',
    keys: () => Object.keys(sanitizeTaskGraph({ tasks: [{ id: 'task-1' }] }).tasks[0]),
    optional: TASK_OPTIONAL,
  },
  {
    type: 'TaskSnapshot',
    label: '对外',
    keys: () => Object.keys(publicRun(GRAPH_SAMPLE).graph.tasks[0]),
    optional: TASK_OPTIONAL,
  },
  { type: 'Trigger', keys: () => Object.keys(normalizeTrigger({})) },
  { type: 'WorkflowTemplate', keys: () => Object.keys(normalizeTemplate({})) },
];

test('有产出函数的类型，字段与实际产出完全一致', () => {
  const all = typedefsOf(fs.readFileSync(TYPES_FILE, 'utf8'));
  const problems = [];

  for (const { type, label, keys, optional = [] } of FIELD_CONTRACTS) {
    const name = label ? `${type}（${label}）` : type;
    const declared = all.get(type);
    if (!declared) {
      problems.push(`缺少类型：${type}`);
      continue;
    }
    const actual = keys();
    for (const key of actual) {
      if (!declared.has(key)) problems.push(`${name} 缺字段（产出里已有）：${key}`);
    }
    for (const key of declared) {
      if (!actual.includes(key) && !optional.includes(key)) {
        problems.push(`${name} 多声明了不存在的字段：${key}`);
      }
    }
  }

  assert.deepEqual(problems, [], `类型与产出不一致：\n${problems.join('\n')}`);
});

test('跨模块类型齐全，types.js 没有运行时导出', () => {
  const all = typedefsOf(fs.readFileSync(TYPES_FILE, 'utf8'));
  for (const name of CROSS_MODULE_TYPES) {
    assert.ok(all.has(name), `缺少类型：${name}`);
  }

  // 去掉注释后应当只剩 `export {}`：一旦有人往这里加函数或常量，
  // 「零运行时依赖」的假设就被打破了。
  const code = fs.readFileSync(TYPES_FILE, 'utf8').replace(/\/\*\*[\s\S]*?\*\//g, '');
  const exported = [...code.matchAll(/^export\s+(.+)$/gm)].map((match) => match[1].trim().replace(/;$/, ''));
  assert.deepEqual(exported, ['{}'], `types.js 应当只有 export {}，实际：${exported.join(' | ')}`);
});
