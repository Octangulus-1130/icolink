/**
 * 任务图的字段定义、归一化与校验。
 *
 * 这一层是纯函数，不碰 Harness、不碰 Store、不碰网络。它的唯一职责是：
 * **把模型可能写歪的东西收敛成一张能调度的图，并且在收敛不了的时候说清楚为什么。**
 *
 * 为什么校验要这么严：任务是模型生成的。它可能重复 id、引用不存在的依赖、
 * 写出环，或者一次吐两百个节点。这些错如果被「尽力修复」悄悄抹平，最后表现
 * 出来的是一份看起来跑完了、但少做了几件事的结果——比起直接报错难查得多。
 * 所以这里的策略是**宁可整份拒绝**，也不要带着一个假的依赖关系继续跑。
 *
 * 与之相对，`normalize` 允许补默认值（标题、状态、重试次数）：这些字段缺了
 * 不影响正确性，只是省得模型每次都写全。
 */

import { normalizeReviewIndependence } from './review.js';
import { normalizeAskUserSpec, hasAskUserSpec } from '../ask-user.js';

/** 任务状态。终态之外的三个都意味着「这张图还没跑完」。 */
export const TASK_STATUS = Object.freeze({
  PENDING: 'PENDING',
  RUNNING: 'RUNNING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
  /** 上游失败或被取消，自己根本没跑。与 FAILED 分开：不是它的错，不该计入失败率。 */
  BLOCKED: 'BLOCKED',
  CANCELLED: 'CANCELLED',
});

const TERMINAL = new Set([
  TASK_STATUS.COMPLETED,
  TASK_STATUS.FAILED,
  TASK_STATUS.BLOCKED,
  TASK_STATUS.CANCELLED,
]);

export function isTerminal(status) {
  return TERMINAL.has(status);
}

/** 成功才算「依赖已满足」。BLOCKED 的图不该继续往下跑。 */
export function isSatisfied(status) {
  return status === TASK_STATUS.COMPLETED;
}

/**
 * 节点上限。
 *
 * `defaultMaxTasks` 沿用主管模式原来的 `MAX_SUBTASKS`：8 个任务已经能覆盖绝大多数
 * 「分析 → 实现 → 验证」的三角结构，再多通常是模型在凑数。
 * `hardMaxTasks` 是给显式放行用的——超过它连诊断都不做，避免一份畸形计划把
 * 内存拖垮。
 */
export const GRAPH_LIMITS = Object.freeze({
  defaultMaxTasks: 8,
  hardMaxTasks: 32,
  maxIdChars: 40,
  maxTitleChars: 60,
  maxDescriptionChars: 4000,
  maxArtifacts: 16,
  /**
   * 默认总尝试次数（含第一次）。
   *
   * 2 = 失败后最多再试一次，1 = 失败即终止。**只有这一种解释**：字段名是
   * maxAttempts，执行器也按「总次数」实现。此前注释写成「重试次数」，
   * 默认 1 于是变成「永不重试」，两条代码各自都自洽、合起来是错的。
   */
  defaultMaxAttempts: 2,
  /** 单任务总尝试上限：再多就该换执行者或换方案，而不是继续重试。 */
  hardMaxAttempts: 5,
  /**
   * 默认允许执行者按审查意见改几版（O-207 第 8 条）。
   *
   * 给 1 而不是 2：每改一版都要重跑一次执行加一次复核，而「改两版还不过」
   * 的绝大多数情况，问题不在措辞而在方向——继续改只是把同样的错误换个说法。
   */
  defaultMaxRevisions: 1,
  hardMaxReviewRevisions: 3,
});

/** id 只允许这些字符：它会进日志、进 step 标识，不该带空格和冒号。 */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/**
 * 执行条件的比较方式（A-404 条件分支）。
 *
 * 条件只判断「上游某个任务的输出文本」。不做表达式求值、不读文件、不调模型：
 * 一个能执行任意表达式的东西就是一段要维护的脚本语言，而这里要的只是
 * 「这句输出里有没有『通过』」。
 */
export const WHEN_OPS = Object.freeze([
  'contains',
  'notContains',
  'equals',
  'matches',
  'gt',
  'gte',
  'lt',
  'lte',
]);
export const WHEN_FIELD_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,39}$/;
export const FIELD_FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);
const WHEN_VALUE_CHARS = 200;

function normalizeWhenCases(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, 8)) {
    if (!item || typeof item !== 'object') continue;
    const op = WHEN_OPS.includes(item.op) ? item.op : 'contains';
    const value = typeof item.value === 'string' ? item.value.slice(0, WHEN_VALUE_CHARS) : '';
    out.push({ op, value });
  }
  return out;
}

function normalizeWhen(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const ref = text(raw.ref ?? raw.taskId ?? raw.task, GRAPH_LIMITS.maxIdChars);
  const op = raw.op === 'noneOf' || WHEN_OPS.includes(raw.op) ? raw.op : 'contains';
  const value = typeof raw.value === 'string' ? raw.value.slice(0, WHEN_VALUE_CHARS) : '';
  // 有 when 对象但没写 ref：保留空 ref，让校验报「条件缺少上游」。
  // 在这里返回 null 会把一个写错字段名的条件静默变成无条件执行。
  const out = { ref, op, value, negate: raw.negate === true };
  if (typeof raw.field === 'string' && raw.field.trim()) {
    out.field = raw.field.trim().slice(0, 40);
  }
  if (op === 'noneOf') out.cases = normalizeWhenCases(raw.cases);
  return out;
}

/**
 * 汇合策略（任务级）。
 *
 * `all` 是默认，等于「所有依赖都完成」，不落字段——落一个 `{mode:'all'}`
 * 只会让快照与续跑多一个必须记得搬运的字段。`any` 是「任一成功即可」，
 * `quorum` 是「够 N 个成功即可」。
 *
 * 校验里的数量上限用 `hardMaxTasks`：依赖最多 31 条，写 99 和写 32 都是
 * 「全都得成功」，收敛到同一个值比留着 99 更好解释。
 */
function normalizeJoin(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.mode !== 'any' && raw.mode !== 'quorum') return null;
  const asked = Number(raw.count);
  const count =
    raw.mode === 'any'
      ? 1
      : Math.min(Math.max(1, Number.isFinite(asked) ? Math.floor(asked) : 1), GRAPH_LIMITS.hardMaxTasks);
  // `done` 只出现在续跑图里：原来依赖的已完成任务变成了材料、不再有依赖边，
  // 但它们确实满足过汇合条件。不带这个数，any 汇合会重新等一遍剩下的分支。
  const askedDone = Number(raw.done);
  const done = Number.isFinite(askedDone) ? Math.min(Math.max(0, Math.floor(askedDone)), count) : 0;
  return { mode: raw.mode, count, ...(done > 0 ? { done } : {}) };
}

/**
 * 正则安全子集（启发式）。
 *
 * JS 没有正则超时，`(a+)+$` 这类嵌套量词在 30 个字符上就能跑几十秒。
 * 条件与参数格式都接受用户写的正则，所以统一挡掉最常见的灾难性回溯构造：
 * 嵌套量词与反向引用。不是完备的判定，但挡住的是真实会遇到的那一类。
 */
const UNSAFE_PATTERN = /(\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)\s*([+*]|\{\d+,\}))|(\\[1-9])/;
// 分组里有「或」又被无上限重复：`(a|aa)+` 是经典的指数回溯写法。
const UNSAFE_ALTERNATION = /\((?:[^()\\]|\\.)*\|(?:[^()\\]|\\.)*\)\s*([+*]|\{\d+,\})/;

export function isSafePattern(pattern) {
  const text = typeof pattern === 'string' ? pattern : '';
  if (!text) return true;
  if (text.length > 200) return false;
  // 有界重复（`(a+){2}`）是安全的，不能一刀切拒绝。
  return !UNSAFE_PATTERN.test(text) && !UNSAFE_ALTERNATION.test(text);
}

function text(value, limit) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

function stringList(value, limit = GRAPH_LIMITS.maxArtifacts) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    const one = text(item, 200);
    // 去重：模型经常把同一个产出写两遍，重复项会让下游「等文件」永远等不齐。
    if (one && !out.includes(one)) out.push(one);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * 把一条原始任务收敛成标准形状。
 *
 * `index` 只用于生成兜底 id 与标题，不参与任何字段的含义。
 */
/**
 * 归一化一个任务节点。
 *
 * @param {object} raw
 * @param {number} [index]
 * @returns {import('../types.js').TaskSnapshot}
 */
export function normalizeTask(raw, index = 0) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const fallbackId = `task-${index + 1}`;
  const rawId = text(source.id ?? source.taskId, GRAPH_LIMITS.maxIdChars);
  const id = rawId && ID_PATTERN.test(rawId) ? rawId : fallbackId;

  // 依赖字段有三种写法：`dependencies`（计划里的）、`dependsOn`（模型爱写的）、
  // `needs`。全都认，但归一化之后只留一个名字，后面的逻辑不必到处判断。
  const rawDeps = source.dependencies ?? source.dependsOn ?? source.needs;
  const dependencies = stringList(Array.isArray(rawDeps) ? rawDeps : [], GRAPH_LIMITS.hardMaxTasks).map(
    (item) => text(item, GRAPH_LIMITS.maxIdChars),
  );

  // 总尝试次数：至少 1。传 0 按 1 读（「一次都不跑」不是合法配置），但**不**
  // 落回默认值——用户明确说「不要重试」时，替他试一次是违背意图的。
  const attempts = Number(source?.retryPolicy?.maxAttempts);
  const maxAttempts = Number.isFinite(attempts)
    ? Math.min(Math.max(1, Math.floor(attempts)), GRAPH_LIMITS.hardMaxAttempts)
    : GRAPH_LIMITS.defaultMaxAttempts;

  // 备用执行者（O-206 第 4 条）：重试时换一个人试试。它同样要过能力检查，
  // 这一条由调度层负责——这里只记录意图，不做判断。
  const fallback = text(source.fallbackHarness ?? source.retryPolicy?.fallbackHarness, 40);
  // 批次 6A：任务级上下文预算覆盖（可选；旧任务没有该字段）。
  const budgetRaw = Number(source.contextBudgetChars);
  const contextBudgetChars =
    Number.isFinite(budgetRaw) && budgetRaw >= 1_000 ? Math.min(400_000, Math.floor(budgetRaw)) : 0;
  // 批次 7：节点声明的写文件白名单（模板 writesFiles；旧任务缺省不落字段）。
  const kindToken =
    typeof source.kind === 'string' && /^[a-z][a-z0-9_-]{0,19}$/i.test(source.kind.trim())
      ? source.kind.trim().toLowerCase()
      : '';
  const roleToken =
    typeof source.role === 'string' && /^[a-z][a-z0-9_-]{0,19}$/i.test(source.role.trim())
      ? source.role.trim().toLowerCase()
      : '';
  // 批次 8A：任务级风险等级（低/中/高）；高风险任务禁用探索采样。
  const riskLevelRaw = typeof source.riskLevel === 'string' ? source.riskLevel.trim().toLowerCase() : '';
  const riskLevel = ['low', 'medium', 'high'].includes(riskLevelRaw) ? riskLevelRaw : '';
  const fallbackChain = stringList(
    Array.isArray(source.retryPolicy?.fallbackChain) ? source.retryPolicy.fallbackChain : [],
    4,
  ).map((item) => text(item, 40));
  // 审查者（O-207 第 1 条）：留空表示由调度层挑一个不是执行者的人。
  const reviewer = text(source.reviewer, 40);
  const revisions = Number(source?.reviewPolicy?.maxRevisions);
  const maxRevisions =
    Number.isFinite(revisions) && revisions >= 0
      ? Math.min(Math.floor(revisions), GRAPH_LIMITS.hardMaxReviewRevisions)
      : GRAPH_LIMITS.defaultMaxRevisions;

  return {
    id,
    title: text(source.title, GRAPH_LIMITS.maxTitleChars) || `任务 ${index + 1}`,
    description: text(source.description ?? source.instruction, GRAPH_LIMITS.maxDescriptionChars),
    // 空表示「还没指定」，由分配器（O-205）或用户决定；不是「不需要执行者」。
    assignedHarness: text(source.assignedHarness ?? source.harness, 40) || null,
    dependencies,
    // 能力需求（O-202 第 5 条）。必须是词表里的 key，校验时会查。
    requires: stringList(source.requires ?? source.capabilities, 9),
    // 批次 5：任务类型/领域（可选；旧任务/旧模板没有该字段，保持既有形状）。
    ...(text(source.taskType, 40) ? { taskType: text(source.taskType, 40) } : {}),
    // 批次 6A：任务级上下文预算覆盖（可选；旧任务没有该字段）。
    ...(contextBudgetChars ? { contextBudgetChars } : {}),
    // 批次 7：任务级隔离判定使用的声明字段（可选；旧任务缺省不补）。
    ...(typeof source.writesFiles === 'boolean' ? { writesFiles: source.writesFiles === true } : {}),
    ...(kindToken ? { kind: kindToken } : {}),
    ...(roleToken ? { role: roleToken } : {}),
    ...(riskLevel ? { riskLevel } : {}),
    expectedOutput: stringList(source.expectedOutput, GRAPH_LIMITS.maxArtifacts),
    inputArtifacts: stringList(source.inputArtifacts, GRAPH_LIMITS.maxArtifacts),
    // 条件执行（A-404）：上游输出满足条件才跑，否则跳过。
    // 调度层不看它，由编排层在真正启动 CLI 之前求值——见 task-graph/condition.js。
    when: normalizeWhen(source.when),
    // 人工确认闸门：pure runtime metadata; 审批任务不调用 Harness。
    approval:
      source.approval && typeof source.approval === 'object'
        ? {
            when: source.approval.when === 'after' ? 'after' : 'before',
            prompt: text(source.approval.prompt, 200),
            timeoutMs: Math.min(
              604800000,
              Math.max(60000, Math.floor(Number(source.approval.timeoutMs) || 1800000)),
            ),
            onTimeout: source.approval.onTimeout === 'complete' ? 'complete' : 'cancel',
          }
        : null,
    approvalState: '',
    // H1.2「向你提问」：纯运行时等待节点，不调用 Harness；不写任何自动答案。
    askUser:
      source.askUser && typeof source.askUser === 'object'
        ? normalizeAskUserSpec(source.askUser)
        : hasAskUserSpec(source)
          ? normalizeAskUserSpec(source)
          : null,
    askUserState: '',
    askUserAnswer: null,
    // 运行期动态 fan-out（over 字段）：在单任务内按上游结构化数组有界展开。
    fanOut:
      source.fanOut && typeof source.fanOut === 'object'
        ? {
            over: text(source.fanOut.over, 40),
            itemVar: /^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(String(source.fanOut.itemVar || ''))
              ? String(source.fanOut.itemVar)
              : 'item',
            maxItems: Math.min(32, Math.max(1, Math.floor(Number(source.fanOut.maxItems) || 16))),
          }
        : null,
    // 确定性变换（不调用 Harness）：白名单模板由 drafts/transform 求值。
    transform:
      source.transform && typeof source.transform === 'object' && Array.isArray(source.transform.outputs)
        ? {
            outputs: source.transform.outputs
              .filter((o) => o && typeof o === 'object' && typeof o.name === 'string')
              .slice(0, 8)
              .map((o) => ({
                name: o.name.slice(0, 32),
                template: typeof o.template === 'string' ? o.template.slice(0, 500) : '',
              })),
            writeKnowledge: source.transform.writeKnowledge === true,
          }
        : null,
    // 汇合策略：多个上游什么时候才算齐。为 null 时按「都完成」处理，
    // 与没有这个字段的旧图完全一致。
    join: normalizeJoin(source.join),
    // 崩溃恢复（A-406）：这一步重跑会不会重复产生副作用。默认 false——
    // 崩溃瞬间正在执行的任务，写盘结果未知，恢复时默认要求人确认。
    // 只读或天然幂等的步骤（分析、只查不改的核对）可以打开它。
    recoverySafe: source.recoverySafe === true,
    // 条件是否真的求过值。续跑只信这个标记，不信「状态是 FAILED 所以条件
    // 肯定成立过」——分配不到执行者时任务也会失败，但根本没走到求值。
    conditionEvaluated: source.conditionEvaluated === true,
    status: TASK_STATUS.PENDING,
    retryPolicy: {
      maxAttempts,
      fallbackHarness: fallback || null,
      ...(fallbackChain.length ? { fallbackChain } : {}),
    },
    reviewer: reviewer || null,
    // 独立性策略（A-01）：旧模板/旧图没有 independence 时默认 different-harness；
    // 非法值回落默认而不是放行。
    reviewPolicy: {
      maxRevisions,
      independence: normalizeReviewIndependence(source?.reviewPolicy?.independence),
    },
    // 运行时字段：从 0 开始，由执行器维护。放在图里是为了让这份数据自解释——
    // 不用另开一张表去查「这个任务试过几次」。
    attempts: 0,
    error: '',
    output: '',
    artifacts: [],
    // O-206 第 7 条：失败原因与重试历史。每一轮一条，给用户看「为什么换了人」。
    history: [],
    // O-207 第 10 条：审查意见与它对应的那一版结果。一次修订一条。
    reviews: [],
    // O-212：谁产出的、什么时候、产出了哪些文件。由追踪层填。
    provenance: null,
    // 批次 7：任务级工作区隔离记录（默认 null；task 模式下仅写文件 maker 任务填）。
    workspace: null,
  };
}

/**
 * 归一化整张图。只收敛形状，不做校验。
 *
 * 超过 `hardMaxTasks` 的部分**直接丢弃**：这时候图已经畸形，留着只会让后面的
 * 校验与调度都变慢。丢弃是安全的，因为 `validateGraph` 会同时报出「超限」，
 * 调用方不可能拿到一张被悄悄截短的图还以为是完整的。
 */
export function normalizeGraph(raw, { maxTasks = GRAPH_LIMITS.defaultMaxTasks } = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const list = Array.isArray(source.tasks) ? source.tasks : null;
  const tasks = (list || [])
    .slice(0, GRAPH_LIMITS.hardMaxTasks)
    .map((item, index) => normalizeTask(item, index));
  return {
    tasks,
    maxTasks,
    // 原始条数：用来判断「是不是被截断了」，不参与调度。
    declared: list ? list.length : 0,
  };
}

/**
 * 找出一条环的路径，给人看。
 *
 * 用 DFS 而不是 Kahn：Kahn 只能告诉你「剩下这些节点有环」，说不出环长什么样。
 * 而用户真正需要知道的是「A 等 B、B 等 C、C 又等 A」——那才是他能改的东西。
 */
function findCycle(tasks) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const state = new Map(); // 0 未访问 / 1 在栈上 / 2 已完成
  const stack = [];

  const walk = (id) => {
    const status = state.get(id) || 0;
    if (status === 2) return null;
    if (status === 1) {
      // 从栈里截出环：栈上该 id 之后的部分才是环本身，前面的只是通往它的路径。
      const at = stack.indexOf(id);
      return [...stack.slice(at), id];
    }
    state.set(id, 1);
    stack.push(id);
    const task = byId.get(id);
    for (const dep of task?.dependencies || []) {
      if (!byId.has(dep)) continue; // 缺失依赖由另一个检查负责
      const cycle = walk(dep);
      if (cycle) return cycle;
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };

  for (const task of tasks) {
    const cycle = walk(task.id);
    if (cycle) return cycle;
  }
  return null;
}

/**
 * 校验整张图。
 *
 * 返回 `{ ok, problems }`，`problems` 是**人能照着改**的中文句子，不是错误码：
 * 这份结果会原样回给主管模型（要求它改一版）和用户（要求他看懂哪里不对）。
 *
 * @param {object} graph normalizeGraph 的产物
 * @param {string[]} [capabilityKeys] 能力词表；给了才校验 `requires` 的取值
 */
export function validateGraph(graph, capabilityKeys = null) {
  const problems = [];
  const tasks = Array.isArray(graph?.tasks) ? graph.tasks : [];
  const maxTasks = graph?.maxTasks ?? GRAPH_LIMITS.defaultMaxTasks;

  if (!tasks.length) {
    return { ok: false, problems: ['任务图是空的：至少要有一个任务'] };
  }

  if (graph?.declared > GRAPH_LIMITS.hardMaxTasks) {
    problems.push(`任务数量超过硬上限（${graph.declared} > ${GRAPH_LIMITS.hardMaxTasks}），拒绝处理`);
    return { ok: false, problems };
  }
  if (tasks.length > maxTasks) {
    problems.push(`任务数量 ${tasks.length} 超过这次允许的上限 ${maxTasks}`);
  }

  // 重复 id：先查，否则后面所有按 id 建索引的检查都会串味。
  const seen = new Set();
  const duplicated = new Set();
  for (const task of tasks) {
    if (seen.has(task.id)) duplicated.add(task.id);
    seen.add(task.id);
  }
  if (duplicated.size) {
    problems.push(`任务 id 重复：${[...duplicated].join('、')}。每个任务必须有唯一 id`);
  }

  const ids = new Set(tasks.map((task) => task.id));
  for (const task of tasks) {
    if (!task.description) {
      problems.push(`任务 ${task.id} 没有描述，执行者不知道该做什么`);
    }
    for (const dep of task.dependencies) {
      if (dep === task.id) {
        problems.push(`任务 ${task.id} 依赖了自己`);
        continue;
      }
      if (!ids.has(dep)) {
        problems.push(`任务 ${task.id} 依赖了不存在的任务 ${dep}`);
      }
    }
    // 条件必须落在**直接依赖**上：调度器只保证直接依赖先完成，条件引用一个
    // 更远的上游时，求值那一刻它的输出可能还是空的。
    if (task.when) {
      const when = task.when;
      if (!when.ref) {
        problems.push(`任务 ${task.id} 的执行条件缺少上游任务`);
      } else if (when.ref === task.id) {
        problems.push(`任务 ${task.id} 的执行条件引用了自己`);
      } else if (!ids.has(when.ref)) {
        problems.push(`任务 ${task.id} 的执行条件引用了不存在的任务 ${when.ref}`);
      } else if (!task.dependencies.includes(when.ref)) {
        problems.push(
          `任务 ${task.id} 的执行条件依赖 ${when.ref}，但它不在该任务的依赖里：条件会在上游完成前求值`,
        );
      }
      if (when.field !== undefined) {
        if (typeof when.field !== 'string' || !WHEN_FIELD_RE.test(when.field)) {
          problems.push(`任务 ${task.id} 的执行条件字段名不合法`);
        } else if (when.field.split('.').some((part) => FIELD_FORBIDDEN.has(part))) {
          problems.push(`任务 ${task.id} 的执行条件字段名包含保留名`);
        }
      }
      if (when.op !== 'noneOf' && !when.value) {
        problems.push(`任务 ${task.id} 的执行条件缺少要匹配的内容`);
      }
      if (when.op === 'noneOf') {
        const cases = Array.isArray(when.cases) ? when.cases : [];
        if (!cases.length || cases.length > 8) {
          problems.push(`任务 ${task.id} 的默认分支条件需要 1–8 条比较`);
        }
        for (const item of cases) {
          if (!item || !WHEN_OPS.includes(item.op) || typeof item.value !== 'string' || !item.value) {
            problems.push(`任务 ${task.id} 的默认分支条件比较不合法`);
            break;
          }
          if (item.op === 'matches' && !isSafePattern(item.value)) {
            problems.push(`任务 ${task.id} 的默认分支条件含不安全正则`);
            break;
          }
        }
      }
      if (when.op === 'matches' && when.value) {
        try {
          new RegExp(when.value, 'u');
        } catch {
          problems.push(`任务 ${task.id} 的执行条件不是合法的正则：${when.value}`);
        }
        if (!isSafePattern(when.value)) {
          problems.push(`任务 ${task.id} 的执行条件包含可能导致卡死的正则写法：${when.value}`);
        }
      }
    }
    if (capabilityKeys && task.requires.length) {
      const allowed = new Set(capabilityKeys);
      const bad = task.requires.filter((key) => !allowed.has(key));
      if (bad.length) {
        problems.push(`任务 ${task.id} 声明了不认识的能力：${bad.join('、')}`);
      }
    }
  }

  // 重复 id 会让按 id 的 DFS 走进死胡同，环检测放在它之后、且只在没有重复时做。
  if (!duplicated.size) {
    const cycle = findCycle(tasks);
    if (cycle) problems.push(`任务之间存在循环依赖：${cycle.join(' → ')}`);
  }

  return { ok: problems.length === 0, problems };
}

/** 这张图跑完了吗（每个任务都到了终态）。 */
export function graphIsSettled(graph) {
  const tasks = graph?.tasks || [];
  return tasks.every((task) => isTerminal(task.status));
}
