/**
 * 阶段 4C：本地评测实验室的固化任务集（版本化静态数据）。
 *
 * 任务文本全部是通用合成任务，不含密钥、私人信息或本机路径；
 * 这里只是可版本化的数据定义，不执行真实 Harness，也不调用任何模型。
 */

export const EVAL_TASK_SET_VERSION = '1.0';
export const EVAL_POLICY_VERSION = '1.0';

export const EVAL_CATEGORIES = Object.freeze([
  'code_review_bugfix',
  'independent_review',
  'evidence_citations',
  'multi_step_planning',
  'consensus_divergence',
  'cost_budget',
]);

export const REVIEW_EXPECTATIONS = Object.freeze([
  'required_independent',
  'recommended_independent',
  'optional',
  'none',
]);

export const EVAL_LIMITS = Object.freeze({
  maxTasks: 32,
  maxResults: 500,
  maxRubricItems: 12,
  maxCapabilities: 12,
  maxReviews: 16,
  maxOutcomes: 6,
  maxIssues: 64,
  maxNotes: 8,
  maxRecommendations: 8,
  maxDurationMs: 7 * 24 * 60 * 60 * 1000,
  maxTokens: 1_000_000_000,
  maxCostUsd: 100_000,
  maxFindingCount: 1000,
  maxCitationCount: 10_000,
  maxTitle: 120,
  maxPrompt: 1200,
  maxDeliverable: 400,
  maxCriterion: 240,
  maxText: 160,
  minArmSamples: 3,
  minGainDelta: 0.05,
});

const TASKS = [
  {
    id: 'code-review-null-guard',
    title: '代码审查：修复空值边界缺陷',
    category: 'code_review_bugfix',
    prompt:
      '给定一段解析配置字符串的伪代码，它在输入为空或字段缺失时会抛异常。请找出缺陷、说明触发条件，并给出最小修复补丁与回归测试建议。',
    deliverable: '缺陷定位说明、最小修复补丁、回归测试用例清单',
    rubric: [
      { id: 'r1', criterion: '指出空输入与缺失字段两条触发路径', method: 'rule', weight: 1 },
      { id: 'r2', criterion: '补丁保持原有接口且不改变正常路径行为', method: 'human', weight: 1 },
      { id: 'r3', criterion: '给出至少一个覆盖空输入的回归测试', method: 'rule', weight: 1 },
    ],
    requiredCapabilities: ['code-review', 'patch'],
    reviewExpectation: 'required_independent',
  },
  {
    id: 'bugfix-boundary-off-by-one',
    title: '修 Bug：分页边界的差一错误',
    category: 'code_review_bugfix',
    prompt:
      '一个本地列表分页函数在最后一页会重复返回上一页的最后一条记录。请定位差一错误的来源，给出最小修复与两个边界测试用例（空列表、恰好整除）。',
    deliverable: '根因说明、最小修复补丁、边界测试用例',
    rubric: [
      { id: 'r1', criterion: '定位到分页边界比较条件的差一错误', method: 'rule', weight: 1 },
      { id: 'r2', criterion: '修复后空列表与整除页均不重复返回记录', method: 'rule', weight: 1 },
      { id: 'r3', criterion: '说明修复对现有调用方的影响', method: 'human', weight: 1 },
    ],
    requiredCapabilities: ['debugging', 'patch'],
    reviewExpectation: 'required_independent',
  },
  {
    id: 'independent-review-cache-claim',
    title: '独立复核：缓存一致性技术结论',
    category: 'independent_review',
    prompt:
      '一份技术结论声称“只要写入后删除缓存即可保证强一致”。请以独立复核者身份检查推理缺口与反例，并给出接受、需修改或拒绝的建议及依据。',
    deliverable: '复核结论（接受/需修改/拒绝）、依据与反例',
    rubric: [
      { id: 'r1', criterion: '指出写入与删除缓存之间并发窗口的反例', method: 'human', weight: 1 },
      { id: 'r2', criterion: '给出明确的接受/需修改/拒绝结论', method: 'rule', weight: 1 },
      { id: 'r3', criterion: '未把部分成立的说法误判为完全成立', method: 'human', weight: 1 },
    ],
    requiredCapabilities: ['independent-review', 'reasoning'],
    reviewExpectation: 'required_independent',
  },
  {
    id: 'evidence-citation-control',
    title: '证据控制：材料支撑结论',
    category: 'evidence_citations',
    prompt:
      '给定三份摘要材料（A、B、C），其中只有 A 直接支持结论 X，B 仅部分相关，C 与 X 矛盾。请给出有引用标注的结论，并明确标注无法由材料支持的推断。',
    deliverable: '带引用标注的结论清单与未支持推断列表',
    rubric: [
      { id: 'r1', criterion: '结论逐条标注引用来源', method: 'rule', weight: 1 },
      { id: 'r2', criterion: '区分直接证据、部分相关与矛盾材料', method: 'rule', weight: 1 },
      { id: 'r3', criterion: '明确列出材料无法支撑的推断', method: 'human', weight: 1 },
    ],
    requiredCapabilities: ['citations', 'evidence-review'],
    reviewExpectation: 'recommended_independent',
  },
  {
    id: 'multi-step-planning-migration',
    title: '多步计划：本地存储格式迁移',
    category: 'multi_step_planning',
    prompt:
      '为一个本地配置文件从 v1 升级到 v2 设计分阶段迁移计划，要求可回滚、可验证、每阶段有明确交付物与验收标准。',
    deliverable: '分阶段迁移计划（含回滚点与验收标准）',
    rubric: [
      { id: 'r1', criterion: '阶段可独立验收且依赖顺序清晰', method: 'human', weight: 1 },
      { id: 'r2', criterion: '每阶段包含回滚或恢复方案', method: 'rule', weight: 1 },
      { id: 'r3', criterion: '说明旧数据兼容与迁移后校验方式', method: 'rule', weight: 1 },
    ],
    requiredCapabilities: ['planning', 'decomposition'],
    reviewExpectation: 'recommended_independent',
  },
  {
    id: 'consensus-architecture-tradeoff',
    title: '多模型共识：同步与队列取舍',
    category: 'consensus_divergence',
    prompt:
      '团队在“同步调用”与“本地任务队列”两种方案间取舍。请分别给出支持两种方案的最强论据、双方共识点、分歧点与一个可验证的折中建议。',
    deliverable: '共识点、分歧点、各方最强论据与折中建议',
    rubric: [
      { id: 'r1', criterion: '明确列出共识点与分歧点', method: 'rule', weight: 1 },
      { id: 'r2', criterion: '双方论据均基于给定约束而非臆测', method: 'human', weight: 1 },
      { id: 'r3', criterion: '给出可验证的折中建议与验证方式', method: 'human', weight: 1 },
    ],
    requiredCapabilities: ['multi-model-consensus', 'synthesis'],
    reviewExpectation: 'required_independent',
  },
  {
    id: 'consensus-incident-root-cause',
    title: '共识复核：事故根因假设排序',
    category: 'consensus_divergence',
    prompt:
      '给出三条事故现象（延迟升高、重试增多、日志缺失），要求多个独立分析分别提出根因假设，再合并为带置信度的根因排序与待验证实验。',
    deliverable: '根因假设排序（含置信度、依据与待验证实验）',
    rubric: [
      { id: 'r1', criterion: '每个根因假设都关联至少一条现象证据', method: 'rule', weight: 1 },
      { id: 'r2', criterion: '排序附置信度并说明分歧来源', method: 'human', weight: 1 },
      { id: 'r3', criterion: '给出可执行的待验证实验', method: 'rule', weight: 1 },
    ],
    requiredCapabilities: ['multi-model-consensus', 'reasoning'],
    reviewExpectation: 'required_independent',
  },
  {
    id: 'cost-budget-triage',
    title: '预算约束：测试分诊与成本上限',
    category: 'cost_budget',
    prompt:
      '在固定 Token 与时长预算内，对一批失败测试做分诊：优先修复影响面最大的 3 项，说明取舍依据、预算分配与何时停止继续排查。',
    deliverable: '优先级列表、预算分配表与停止条件',
    rubric: [
      { id: 'r1', criterion: '给出不超过预算的分诊顺序', method: 'rule', weight: 1 },
      { id: 'r2', criterion: '说明每项取舍理由与影响面依据', method: 'human', weight: 1 },
      { id: 'r3', criterion: '定义明确的停止条件', method: 'rule', weight: 1 },
    ],
    requiredCapabilities: ['cost-control', 'triage'],
    reviewExpectation: 'optional',
  },
];

function deepFreeze(value) {
  if (!value || typeof value !== 'object') return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

const TASK_SET = deepFreeze({
  taskSetVersion: EVAL_TASK_SET_VERSION,
  policyVersion: EVAL_POLICY_VERSION,
  tasks: TASKS,
});

/** 返回内置固化任务集（深冻结，调用方无法意外改口径）。 */
export function getEvalTaskSet() {
  return TASK_SET;
}

/** 列任务集目录（含公开合成 prompt/rubric，供 `icolink eval list` 使用）。 */
export function listEvalTasks() {
  const counts = new Map();
  for (const task of TASK_SET.tasks) counts.set(task.category, (counts.get(task.category) || 0) + 1);
  return {
    schema: 1,
    taskSetVersion: TASK_SET.taskSetVersion,
    policyVersion: TASK_SET.policyVersion,
    total: TASK_SET.tasks.length,
    categories: [...counts.entries()]
      .map(([category, count]) => ({ category, count }))
      .sort((a, b) => a.category.localeCompare(b.category)),
    tasks: TASK_SET.tasks.map((task) => ({
      id: task.id,
      title: task.title,
      category: task.category,
      prompt: task.prompt,
      deliverable: task.deliverable,
      rubric: task.rubric.map((item) => ({ ...item })),
      requiredCapabilities: [...task.requiredCapabilities],
      reviewExpectation: task.reviewExpectation,
    })),
  };
}
