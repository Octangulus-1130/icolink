/**
 * 内置示例模板（UI-06 / C-05）。
 *
 * 新装用户的工作流侧栏是空的，画布也空着——「从零画一张图」对第一次用的人
 * 门槛太高。这里给几份可以立刻跑的小图，点一下 POST 成真正的模板再打开，
 * 不往用户的数据目录里预埋任何东西。
 *
 * 旧的三份示例（parallel-review / verify-loop / conditional）保留并补齐
 * C-01 元数据，兼容原有示例加载；另外三份高价值示例展示多视角分析、反方
 * 审查与证据核查，全部带真实参数、验收标准与复核策略。
 */

export const WORKFLOW_EXAMPLES = [
  {
    id: 'parallel-review',
    exampleVersion: 1,
    category: 'engineering',
    tags: ['engineering', 'parallel', 'review'],
    name: { zh: '并行评审', en: 'Parallel review' },
    description: {
      zh: '两个执行者各写一版方案，全部完成后由第三个执行者合并结论。',
      en: 'Two agents draft in parallel, then a third merges the result.',
    },
    domain: 'engineering',
    requiredCapabilities: ['tools'],
    expectedDeliverables: ['合并结论'],
    expectedDeliverablesEn: ['Merged conclusion'],
    acceptanceCriteria: ['两版方案都完成后再合并', '列出共同点、差异与最终建议'],
    acceptanceCriteriaEn: [
      'Wait for both drafts before merging',
      'List common ground, differences, and a final recommendation',
    ],
    riskLevel: 'low',
    recommendedHarnesses: ['workbuddy', 'dsh'],
    reviewPolicy: { required: false, independence: 'different-harness', maxRevisions: 1 },
    graph: {
      tasks: [
        {
          id: 'a',
          kind: 'agent',
          title: '方案 A',
          titleEn: 'Option A',
          description: '独立完成一版方案，写清取舍与风险。',
          descriptionEn: 'Draft one option independently; state the tradeoffs and risks.',
        },
        {
          id: 'b',
          kind: 'agent',
          title: '方案 B',
          titleEn: 'Option B',
          description: '独立完成另一版方案，尽量与方案 A 走不同思路。',
          descriptionEn: 'Draft a second option, deliberately taking a different angle from Option A.',
        },
        {
          id: 'j',
          kind: 'join',
          title: '两版都完成',
          titleEn: 'Both options done',
          dependencies: ['a', 'b'],
          joinMode: 'all',
        },
        {
          id: 'c',
          kind: 'agent',
          title: '合并结论',
          titleEn: 'Merge the conclusions',
          description: '对比两版方案，列出共同点、差异与最终建议。',
          descriptionEn:
            'Compare the two options and list the common ground, differences, and final recommendation.',
          dependencies: ['j'],
        },
      ],
    },
  },
  {
    id: 'verify-loop',
    exampleVersion: 1,
    category: 'engineering',
    tags: ['engineering', 'verify', 'review'],
    name: { zh: '做完再验一遍', en: 'Build, then verify' },
    description: {
      zh: '执行者产出结果，独立验证者复核；不通过会带着意见返工。',
      en: 'An agent produces a result and an independent verifier reviews it, sending it back with notes when needed.',
    },
    domain: 'engineering',
    requiredCapabilities: ['tools'],
    expectedDeliverables: ['最终版本'],
    expectedDeliverablesEn: ['Final version'],
    acceptanceCriteria: ['独立验证者复核通过', '复核不通过时按意见返工'],
    acceptanceCriteriaEn: ['Independent verifier signs off', 'Rework with notes when review fails'],
    riskLevel: 'medium',
    recommendedHarnesses: ['workbuddy', 'dsh'],
    reviewPolicy: { required: true, independence: 'different-harness', maxRevisions: 1 },
    graph: {
      tasks: [
        {
          id: 'x',
          kind: 'agent',
          title: '完成任务',
          titleEn: 'Do the work',
          description: '按指令完成工作，并把关键结论写清楚。',
          descriptionEn: 'Complete the task as instructed and write down the key conclusions.',
        },
        {
          id: 'v',
          kind: 'verify',
          title: '独立复核',
          titleEn: 'Independent review',
          description: '检查结果是否完整、是否有事实错误；不通过时写清要改什么。',
          descriptionEn:
            'Check the result for completeness and factual errors; if it fails, say exactly what to change.',
          dependencies: ['x'],
        },
        {
          id: 'z',
          kind: 'agent',
          title: '收口',
          titleEn: 'Final pass',
          description: '按复核意见修正，输出最终版本。',
          descriptionEn: 'Apply the review notes and produce the final version.',
          dependencies: ['v'],
        },
      ],
    },
  },
  {
    id: 'conditional',
    exampleVersion: 1,
    category: 'engineering',
    tags: ['engineering', 'branch', 'conditional'],
    name: { zh: '带条件的分支', en: 'Conditional branch' },
    description: {
      zh: '先审查；输出包含「通过」时走发布，否则走返工。',
      en: 'Review first: publish when the output contains "pass", otherwise rework.',
    },
    domain: 'engineering',
    requiredCapabilities: [],
    expectedDeliverables: ['发布检查结果或返工说明'],
    expectedDeliverablesEn: ['Release checks or rework notes'],
    acceptanceCriteria: ['条件成立才进入发布分支'],
    acceptanceCriteriaEn: ['Publish branch only runs when the condition holds'],
    riskLevel: 'medium',
    recommendedHarnesses: ['workbuddy', 'dsh'],
    reviewPolicy: { required: false, independence: 'different-harness', maxRevisions: 1 },
    graph: {
      tasks: [
        {
          id: 'r',
          kind: 'agent',
          title: '审查',
          titleEn: 'Review',
          description: '检查当前改动，最后一行明确写「通过」或「不通过」。',
          descriptionEn: 'Inspect the current change and end with an explicit "pass" or "fail" line.',
        },
        {
          id: 'c',
          kind: 'condition',
          title: '通过了吗',
          titleEn: 'Did it pass?',
          dependencies: ['r'],
          condition: { op: 'contains', value: '通过' },
        },
        {
          id: 'p',
          kind: 'agent',
          title: '发布',
          titleEn: 'Publish',
          description: '按审查结论完成发布前检查。',
          descriptionEn: 'Run the pre-publish checks based on the review verdict.',
          dependencies: ['c'],
          branch: { ref: 'c', matches: true },
        },
        {
          id: 'f',
          kind: 'agent',
          title: '返工',
          titleEn: 'Rework',
          description: '按审查意见修正，并说明改了什么。',
          descriptionEn: 'Apply the review notes and explain what changed.',
          dependencies: ['c'],
          branch: { ref: 'c', matches: false },
        },
      ],
    },
  },
  {
    id: 'multi-perspective-analysis',
    exampleVersion: 1,
    category: 'analysis',
    tags: ['analysis', 'multi-perspective', 'review'],
    name: { zh: '多视角独立分析', en: 'Multi-perspective analysis' },
    description: {
      zh: '三个视角并行独立分析同一主题，再交叉比较、整理分歧，最后由独立复核后汇总。',
      en: 'Three perspectives analyze the same topic in parallel, then compare, organize disagreements, and synthesize after an independent review.',
    },
    domain: 'analysis',
    requiredCapabilities: ['tools'],
    expectedDeliverables: [
      'perspective-tech.md',
      'perspective-user.md',
      'perspective-business.md',
      'report.md',
    ],
    expectedDeliverablesEn: [
      'perspective-tech.md',
      'perspective-user.md',
      'perspective-business.md',
      'report.md',
    ],
    acceptanceCriteria: [
      '三个视角必须各自独立完成后再交叉比较',
      '分歧整理要标明冲突双方与依据',
      '独立复核通过后才能输出最终报告',
    ],
    acceptanceCriteriaEn: [
      'All three perspectives finish independently before comparison',
      'Divergence list names both sides and their evidence',
      'Final report only after independent review passes',
    ],
    riskLevel: 'medium',
    recommendedHarnesses: ['workbuddy', 'dsh'],
    reviewPolicy: { required: true, independence: 'different-harness', maxRevisions: 1 },
    defaults: { rounds: 3, synthesize: true, timeoutSec: 900 },
    params: [
      {
        name: 'topic',
        label: '分析主题',
        type: 'string',
        required: false,
        default: '季度产品方案',
        maxLength: 200,
      },
      {
        name: 'depth',
        label: '分析深度',
        type: 'enum',
        required: false,
        default: 'standard',
        options: ['quick', 'standard', 'deep'],
      },
      {
        name: 'audience',
        label: '目标读者',
        type: 'enum',
        required: false,
        default: 'mixed',
        options: ['executive', 'engineering', 'mixed'],
      },
    ],
    promptTemplate: '围绕「{{topic}}」完成多视角独立分析（深度：{{depth}}，读者：{{audience}}）。',
    graph: {
      tasks: [
        {
          id: 'tech',
          kind: 'agent',
          title: '技术视角',
          titleEn: 'Technical perspective',
          description:
            '围绕「{{topic}}」从技术可行性、实现成本与风险三方面独立判断，深度 {{depth}}。只基于已知信息，不要假设未提供的上下文。',
          descriptionEn:
            'Independently assess "{{topic}}" from technical feasibility, cost, and risk at {{depth}} depth. Use only known information.',
          expectedOutput: ['perspective-tech.md'],
        },
        {
          id: 'user',
          kind: 'agent',
          title: '用户视角',
          titleEn: 'User perspective',
          description:
            '围绕「{{topic}}」从目标读者（{{audience}}）的使用场景、收益与阻力独立判断，写出可验证的假设。',
          descriptionEn:
            'Independently assess "{{topic}}" for the {{audience}} audience: scenarios, benefits, and friction, with testable assumptions.',
          expectedOutput: ['perspective-user.md'],
        },
        {
          id: 'biz',
          kind: 'agent',
          title: '业务与风险视角',
          titleEn: 'Business and risk perspective',
          description:
            '围绕「{{topic}}」从业务价值、依赖条件与失败代价三方面独立判断，列出最需要先验证的两件事。',
          descriptionEn:
            'Independently assess "{{topic}}" for business value, dependencies, and failure cost; list the top two things to validate first.',
          expectedOutput: ['perspective-business.md'],
        },
        {
          id: 'j',
          kind: 'join',
          title: '三路视角齐备',
          titleEn: 'All perspectives ready',
          dependencies: ['tech', 'user', 'biz'],
          joinMode: 'all',
        },
        {
          id: 'compare',
          kind: 'agent',
          title: '交叉比较',
          titleEn: 'Cross comparison',
          description: '阅读三份视角文件，列出共识、相互矛盾与各自遗漏的点；每条都标出来源视角。',
          descriptionEn:
            'Read the three perspective files and list consensus, contradictions, and gaps; cite the source perspective for each item.',
          dependencies: ['j'],
          expectedOutput: ['comparison.md'],
        },
        {
          id: 'diverge',
          kind: 'agent',
          title: '分歧整理',
          titleEn: 'Organize disagreements',
          description:
            '基于 comparison.md 整理分歧清单：每项写清冲突双方、依据强弱与建议如何验证；不要强行折中。',
          descriptionEn:
            'Turn comparison.md into a disagreement list: both sides, evidence strength, and how to verify; do not force a compromise.',
          dependencies: ['compare'],
          expectedOutput: ['divergences.md'],
        },
        {
          id: 'v',
          kind: 'verify',
          title: '独立复核',
          titleEn: 'Independent review',
          description: '检查分歧整理是否遗漏矛盾、是否把没有依据的猜测写成结论；不通过时写清要补什么。',
          descriptionEn:
            'Check that divergences are complete and unsupported guesses are not stated as facts; if it fails, say what to add.',
          dependencies: ['diverge'],
        },
        {
          id: 'final',
          kind: 'agent',
          title: '汇总报告',
          titleEn: 'Synthesize report',
          description:
            '综合三份视角、comparison.md 与 divergences.md，为「{{audience}}」写一份结论清晰的报告，保留主要分歧与验证建议。',
          descriptionEn:
            'Combine the three perspectives, comparison.md, and divergences.md into a clear report for {{audience}}, keeping key disagreements and verification steps.',
          dependencies: ['v'],
          expectedOutput: ['report.md'],
        },
        {
          id: 'out',
          kind: 'output',
          title: '最终报告文件',
          titleEn: 'Final report file',
          files: ['report.md'],
          dependencies: ['final'],
        },
      ],
    },
  },
  {
    id: 'adversarial-review',
    exampleVersion: 1,
    category: 'engineering',
    tags: ['engineering', 'adversarial', 'review'],
    name: { zh: '反方审查与修正', en: 'Adversarial review and revision' },
    description: {
      zh: '先出方案，再由独立反方审查挑毛病，执行者逐条回应修正，最后再次复核。',
      en: 'Draft a proposal, have an independent challenger attack it, revise with point-by-point responses, then verify again.',
    },
    domain: 'engineering',
    requiredCapabilities: ['tools'],
    expectedDeliverables: ['proposal.md', 'challenge.md', 'proposal-revised.md'],
    expectedDeliverablesEn: ['proposal.md', 'challenge.md', 'proposal-revised.md'],
    acceptanceCriteria: [
      '反方审查必须由独立执行者完成，不能由方案作者自评',
      '修正版逐条回应质疑，未采纳的要说明理由',
      '再次复核通过后才能作为最终方案',
    ],
    acceptanceCriteriaEn: [
      'The challenge is produced independently from the proposal author',
      'The revision answers every challenge or justifies rejecting it',
      'Final plan only after the second review passes',
    ],
    riskLevel: 'high',
    recommendedHarnesses: ['workbuddy', 'dsh'],
    reviewPolicy: { required: true, independence: 'different-harness', maxRevisions: 2 },
    defaults: { rounds: 3, synthesize: true, timeoutSec: 900 },
    params: [
      {
        name: 'proposal',
        label: '待审查方案',
        type: 'string',
        required: false,
        default: '将服务上线时间提前两周',
        maxLength: 200,
      },
      {
        name: 'constraints',
        label: '硬约束',
        type: 'string',
        required: false,
        default: '不增加人力，回滚窗口只有 2 小时',
        maxLength: 300,
      },
      {
        name: 'rigor',
        label: '审查力度',
        type: 'enum',
        required: false,
        default: 'standard',
        options: ['standard', 'strict'],
      },
    ],
    promptTemplate: '对「{{proposal}}」做反方审查并按意见修正（约束：{{constraints}}，力度：{{rigor}}）。',
    graph: {
      tasks: [
        {
          id: 'design',
          kind: 'agent',
          title: '方案设计',
          titleEn: 'Draft proposal',
          description:
            '针对「{{proposal}}」给出可执行方案，包含步骤、依赖、回滚与验收方式；硬约束：{{constraints}}。',
          descriptionEn:
            'Draft an executable plan for "{{proposal}}" with steps, dependencies, rollback, and acceptance; constraints: {{constraints}}.',
          expectedOutput: ['proposal.md'],
        },
        {
          id: 'challenge',
          kind: 'agent',
          title: '独立质疑',
          titleEn: 'Independent challenge',
          description:
            '以反方立场独立审查 proposal.md：按 {{rigor}} 力度找出最可能失败的 3 个假设、遗漏风险与可验证反例；不要直接改方案。',
          descriptionEn:
            'Independently attack proposal.md: find the top three fragile assumptions, missing risks, and testable counterexamples at {{rigor}} rigor; do not edit the plan.',
          dependencies: ['design'],
          expectedOutput: ['challenge.md'],
        },
        {
          id: 'revise',
          kind: 'agent',
          title: '执行者修正',
          titleEn: 'Revise proposal',
          description:
            '逐条回应 challenge.md 并修正 proposal.md；每条质疑标明「已采纳」或「未采纳 + 理由」，保留可回滚步骤。',
          descriptionEn:
            'Answer each point in challenge.md and revise proposal.md; mark each as adopted or rejected with a reason, keeping rollback steps.',
          dependencies: ['challenge'],
          expectedOutput: ['proposal-revised.md'],
        },
        {
          id: 'v',
          kind: 'verify',
          title: '再次复核',
          titleEn: 'Second review',
          description:
            '复核 proposal-revised.md 是否逐条回应了 challenge.md、是否违反硬约束（{{constraints}}）；不通过时列出必须修改的点。',
          descriptionEn:
            'Verify that proposal-revised.md answers every challenge and respects the constraints ({{constraints}}); list required fixes if it fails.',
          dependencies: ['revise'],
        },
        {
          id: 'out',
          kind: 'output',
          title: '最终方案文件',
          titleEn: 'Final proposal file',
          files: ['proposal-revised.md'],
          dependencies: ['revise'],
        },
      ],
    },
  },
  {
    id: 'research-evidence-check',
    exampleVersion: 1,
    category: 'research',
    tags: ['research', 'evidence', 'citations'],
    name: { zh: '研究证据核查', en: 'Research evidence check' },
    description: {
      zh: '从材料整理出发，正反两方分析后校验引用，再经独立复核输出有据可查的报告。',
      en: 'Organize sources, analyze from both sides, validate citations, and produce a traceable report after independent review.',
    },
    domain: 'research',
    requiredCapabilities: ['tools'],
    expectedDeliverables: ['evidence-list.md', 'citation-check.md', 'research-report.md'],
    expectedDeliverablesEn: ['evidence-list.md', 'citation-check.md', 'research-report.md'],
    acceptanceCriteria: [
      '每条结论都必须能追溯到材料文件里的出处',
      '正反两方分析全部完成后再做引用校验',
      '无法追溯或相互矛盾的引用要在报告中明确标注',
    ],
    acceptanceCriteriaEn: [
      'Every conclusion traces back to a source in the material file',
      'Citation validation runs only after both analyses finish',
      'Unverifiable or contradictory citations are flagged in the report',
    ],
    riskLevel: 'medium',
    recommendedHarnesses: ['workbuddy', 'dsh'],
    reviewPolicy: { required: true, independence: 'different-harness', maxRevisions: 1 },
    defaults: { rounds: 3, synthesize: true, timeoutSec: 1200 },
    params: [
      {
        name: 'question',
        label: '研究问题',
        type: 'string',
        required: false,
        default: '远程办公对团队协作效率的影响',
        maxLength: 300,
      },
      {
        name: 'citationStyle',
        label: '引用风格',
        type: 'enum',
        required: false,
        default: 'inline',
        options: ['inline', 'footnote'],
      },
      { name: 'minSources', label: '最少来源数', type: 'number', required: false, default: 3 },
    ],
    promptTemplate:
      '核查「{{question}}」的证据链（最少 {{minSources}} 个来源，引用风格：{{citationStyle}}）。',
    graph: {
      tasks: [
        {
          id: 'src',
          kind: 'input',
          title: '材料文件',
          titleEn: 'Material file',
          files: ['materials/sources.md'],
        },
        {
          id: 'organize',
          kind: 'agent',
          title: '材料整理',
          titleEn: 'Organize materials',
          description:
            '整理 materials/sources.md 中的事实与原始出处，按主题列出证据清单（至少覆盖 {{minSources}} 个来源），不要下结论。问题：{{question}}',
          descriptionEn:
            'Organize facts and original sources from materials/sources.md into an evidence list (at least {{minSources}} sources); do not draw conclusions. Question: {{question}}',
          dependencies: ['src'],
          expectedOutput: ['evidence-list.md'],
        },
        {
          id: 'support',
          kind: 'agent',
          title: '支持证据分析',
          titleEn: 'Supporting analysis',
          description: '基于 evidence-list.md 分析支持「{{question}}」的证据，逐条标出引用出处与强度。',
          descriptionEn:
            'Analyze evidence in evidence-list.md that supports "{{question}}", marking the citation and strength for each item.',
          dependencies: ['organize'],
          expectedOutput: ['analysis-support.md'],
        },
        {
          id: 'counter',
          kind: 'agent',
          title: '反证与局限分析',
          titleEn: 'Counter-evidence analysis',
          description: '基于 evidence-list.md 分析反证、局限与互相矛盾的来源，不要替证据补猜。',
          descriptionEn:
            'Analyze counter-evidence, limitations, and contradictory sources in evidence-list.md; do not guess missing evidence.',
          dependencies: ['organize'],
          expectedOutput: ['analysis-counter.md'],
        },
        {
          id: 'j',
          kind: 'join',
          title: '两路分析齐备',
          titleEn: 'Both analyses ready',
          dependencies: ['support', 'counter'],
          joinMode: 'all',
        },
        {
          id: 'cite',
          kind: 'agent',
          title: '引用校验',
          titleEn: 'Validate citations',
          description:
            '逐条核对 evidence-list.md 与两份分析里的引用（风格：{{citationStyle}}），标记无法追溯、过期或矛盾之处。',
          descriptionEn:
            'Check every citation in evidence-list.md and both analyses (style: {{citationStyle}}), flagging untraceable, stale, or contradictory items.',
          dependencies: ['j'],
          expectedOutput: ['citation-check.md'],
        },
        {
          id: 'v',
          kind: 'verify',
          title: '独立复核',
          titleEn: 'Independent review',
          description: '检查引用校验是否完整、结论是否有证据支撑；发现无出处断言或漏检矛盾时必须打回。',
          descriptionEn:
            'Check that citation validation is complete and conclusions are supported; reject unsupported claims or missed contradictions.',
          dependencies: ['cite'],
        },
        {
          id: 'report',
          kind: 'agent',
          title: '最终报告',
          titleEn: 'Final report',
          description:
            '综合证据清单、两路分析与引用校验，写「{{question}}」的最终报告，引用风格 {{citationStyle}}，明确保留不确定性。',
          descriptionEn:
            'Combine the evidence list, both analyses, and citation check into a final report on "{{question}}" using {{citationStyle}}, keeping uncertainties explicit.',
          dependencies: ['v'],
          expectedOutput: ['research-report.md'],
        },
        {
          id: 'out',
          kind: 'output',
          title: '报告文件',
          titleEn: 'Report file',
          files: ['research-report.md'],
          dependencies: ['report'],
        },
      ],
    },
  },
];

/** 按界面语言取示例的名字/说明；未知语言回中文，不返回空串。 */
export function exampleText(example, locale = 'zh') {
  const pick = (value) => (value && (value[locale] || value.zh)) || '';
  return {
    name: pick(example?.name),
    description: pick(example?.description),
  };
}

/** D3 示例检索：query 匹配中英文名称/说明/分类/标签；category/domain/risk/tag 精确过滤。 */
export function filterWorkflowExamples(examples, filters = {}) {
  const list = Array.isArray(examples) ? examples : [];
  const source = filters && typeof filters === 'object' ? filters : {};
  const query = String(source.query || '')
    .trim()
    .toLowerCase();
  const category = String(source.category || '')
    .trim()
    .toLowerCase();
  const domain = String(source.domain || '')
    .trim()
    .toLowerCase();
  const risk = String(source.risk || source.riskLevel || '')
    .trim()
    .toLowerCase();
  const tag = String(source.tag || '')
    .trim()
    .toLowerCase();
  return list.filter((item) => {
    if (!item || typeof item !== 'object') return false;
    if (category && String(item.category || '').toLowerCase() !== category) return false;
    if (domain && String(item.domain || '').toLowerCase() !== domain) return false;
    if (risk && String(item.riskLevel || 'medium').toLowerCase() !== risk) return false;
    const tags = Array.isArray(item.tags) ? item.tags.map((value) => String(value).toLowerCase()) : [];
    if (tag && !tags.includes(tag)) return false;
    if (!query) return true;
    const zh = exampleText(item, 'zh');
    const en = exampleText(item, 'en');
    const haystack = [
      item.id,
      item.category,
      item.domain,
      ...(Array.isArray(item.tags) ? item.tags : []),
      zh.name,
      zh.description,
      en.name,
      en.description,
    ]
      .filter((part) => typeof part === 'string')
      .join('\n')
      .toLowerCase();
    return haystack.includes(query);
  });
}

/** 示例的只读摘要（API/CLI/界面共用）：不落盘、不预建模板。 */
export function workflowExampleSummary(example) {
  const text = exampleText(example, 'zh');
  return {
    id: typeof example?.id === 'string' ? example.id : '',
    name: text.name,
    description: text.description,
    domain: typeof example?.domain === 'string' ? example.domain : '',
    category: typeof example?.category === 'string' ? example.category : '',
    riskLevel: typeof example?.riskLevel === 'string' ? example.riskLevel : 'medium',
    tags: Array.isArray(example?.tags) ? [...example.tags] : [],
    exampleVersion: Number.isInteger(example?.exampleVersion) ? example.exampleVersion : 1,
    taskCount: Array.isArray(example?.graph?.tasks) ? example.graph.tasks.length : 0,
    reviewRequired: example?.reviewPolicy?.required === true,
    params: (Array.isArray(example?.params) ? example.params : [])
      .filter((item) => item && typeof item.name === 'string')
      .map((item) => item.name),
  };
}

function exampleList(example, key, locale) {
  const localized = locale === 'en' && Array.isArray(example?.[`${key}En`]) ? example[`${key}En`] : null;
  const list = localized || (Array.isArray(example?.[key]) ? example[key] : []);
  return list.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim());
}

function exampleParams(example) {
  const list = Array.isArray(example?.params) ? example.params : [];
  return list
    .filter((item) => item && typeof item === 'object' && typeof item.name === 'string' && item.name)
    .map((item) => ({
      ...item,
      options: Array.isArray(item.options) ? [...item.options] : undefined,
    }));
}

/**
 * 生成可提交的图：验证节点必须写明「由谁验证」，而示例不该绑定某台机器的
 * Harness ID。创建时用本机第一个可用执行者补上；没有就留空，交给服务端报错。
 * 英文界面取 titleEn / descriptionEn，节点正文不会在英文界面里残留中文。
 */
export function prepareExampleGraph(example, harnessId = '', locale = 'zh') {
  const tasks = (example?.graph?.tasks || []).map((task) => {
    const copy = { ...task };
    if (locale === 'en') {
      if (copy.titleEn) copy.title = copy.titleEn;
      if (copy.descriptionEn) copy.description = copy.descriptionEn;
    }
    delete copy.titleEn;
    delete copy.descriptionEn;
    if (copy.kind === 'verify' && !copy.assignedHarness && harnessId) {
      copy.assignedHarness = harnessId;
    }
    return copy;
  });
  return { tasks };
}

/**
 * 示例 → 可直接 POST 的模板载荷（含 C-01 元数据、参数与默认执行者）。
 * 保留 prepareExampleGraph 的旧导出，创建流程使用这一个入口。
 */
export function prepareExampleTemplate(example, harnessId = '', locale = 'zh') {
  const text = exampleText(example, locale);
  const reviewPolicy =
    example?.reviewPolicy && typeof example.reviewPolicy === 'object'
      ? { ...example.reviewPolicy }
      : undefined;
  const defaults = {
    harnesses: harnessId ? [harnessId] : [],
    mode: 'lead',
    rounds: Number(example?.defaults?.rounds) || 3,
    synthesize: example?.defaults?.synthesize !== false,
    timeoutSec: Number(example?.defaults?.timeoutSec) || 0,
    budget: null,
  };
  return {
    name: text.name,
    description: text.description,
    domain: typeof example?.domain === 'string' ? example.domain : '',
    tags: Array.isArray(example?.tags) ? [...example.tags] : [],
    requiredCapabilities: exampleList(example, 'requiredCapabilities', locale),
    expectedDeliverables: exampleList(example, 'expectedDeliverables', locale),
    acceptanceCriteria: exampleList(example, 'acceptanceCriteria', locale),
    riskLevel: typeof example?.riskLevel === 'string' ? example.riskLevel : 'medium',
    recommendedHarnesses: exampleList(example, 'recommendedHarnesses', locale),
    ...(reviewPolicy ? { reviewPolicy } : {}),
    params: exampleParams(example),
    defaults,
    promptTemplate: typeof example?.promptTemplate === 'string' ? example.promptTemplate : '',
    graph: prepareExampleGraph(example, harnessId, locale),
  };
}
