import { redact } from '../util.js';
import { extractJsonObject } from '../json-extract.js';
import { FINDING_LIMITS, normalizeFindings } from './findings.js';

/**
 * 独立复核（O-207）。
 *
 * 这里只做几件事：**造审查请求、解析审查结论、校验独立性并挑一个不是执行者的人**。
 * 「什么时候触发、修改几次、超限怎么办」属于调度，放在 executor 里。
 *
 * 有一条边界必须守住：**审查者不该拿到执行者的全部上下文。** 把整个会话、
 * 所有上游产出、全部历史都塞过去，它会被带着走的叙述说服，最后不管看到什么
 * 都说「看起来没问题」。所以这里只喂三样：任务要求原文、产出文件清单、
 * 结果摘要（截断）。这既是「必要证据」，也是让审查保持独立的手段。
 */

/** 审查结论。`UNREVIEWED` 不是一种审查意见，是「这次没审成」。 */
export const REVIEW_STATUS = Object.freeze({
  PASS: 'PASS',
  REQUEST_CHANGES: 'REQUEST_CHANGES',
  REJECT: 'REJECT',
  /** 审查本身没跑成（解析失败、审查者挂了）。与 PASS 必须分开。 */
  UNREVIEWED: 'UNREVIEWED',
});

/**
 * 独立性策略白名单（A-01）。
 *
 * 默认 `different-harness` 与旧模板完全兼容：旧任务没有这个字段时按不同 Harness
 * 复核。`different-provider` / `different-family` 需要可靠的 provider / 模型
 * 家族元数据，而当前 Harness 配置没有这类字段——两档策略会被明确记为 `unknown`
 * 并按 fail-closed 返回未复核，绝不从 harness id/name 猜。
 */
export const REVIEW_INDEPENDENCE = Object.freeze([
  'different-harness',
  'different-provider',
  'different-family',
]);
export const DEFAULT_REVIEW_INDEPENDENCE = 'different-harness';

/** 复核记录落盘/公开的上限：任务图随 SSE 与运行记录落盘，不能无限膨胀。 */
export const REVIEW_LIMITS = Object.freeze({
  maxReviews: 8,
  maxIssues: 8,
  maxFindings: FINDING_LIMITS.maxFindings,
  maxCriteria: 8,
  maxUnverified: 6,
  maxApprovedArtifacts: 8,
  maxProblems: 4,
  issueDescription: 300,
  issueSuggestion: 200,
  evidenceItems: 2,
  evidenceChars: 160,
  criterionName: 80,
  criterionReason: 200,
  summary: 400,
  unverifiedChars: 160,
  approvedArtifactChars: 120,
  raw: 300,
  outputDigest: 300,
  // 每任务复核历史最大字节预算：32 个任务 × 该上限仍低于检查点 2MB 硬顶。
  maxReviewHistoryBytes: 24_000,
});

const ISSUE_SEVERITIES = new Set(['low', 'medium', 'high']);
const CRITERIA_STATUS = new Set(['PASS', 'FAIL', 'UNVERIFIED']);

function text(value, limit) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

function upperCode(value) {
  return String(value || '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_');
}

/** 把任意输入归一成白名单里的独立性策略；非法/缺失回落默认。 */
export function normalizeReviewIndependence(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return REVIEW_INDEPENDENCE.includes(value) ? value : DEFAULT_REVIEW_INDEPENDENCE;
}

/** 从任务的 reviewPolicy 里取归一后的独立性策略。 */
export function reviewIndependenceOf(task) {
  return normalizeReviewIndependence(task?.reviewPolicy?.independence);
}

/**
 * 归一化复核问题列表。
 *
 * A-02 增量字段：`id` / `evidence`；旧 JSON 只有 severity/description/suggestion，
 * 缺 id 时按位置生成稳定编号，方便修订前后对照「哪个问题解决了」。
 */
function normalizeIssues(raw, limits, clean = text, { trackExplicit = false } = {}) {
  const out = [];
  const list = Array.isArray(raw) ? raw : [];
  for (const item of list) {
    const description = clean(item?.description, limits.description);
    if (!description) continue;
    const severityRaw = String(item?.severity || '')
      .trim()
      .toLowerCase();
    const askedId = clean(item?.id, 40);
    const id = askedId || `issue-${String(out.length + 1).padStart(3, '0')}`;
    const categoryRaw = String(item?.category || '')
      .trim()
      .toLowerCase();
    const category = /^[a-z0-9_.-]{1,24}$/.test(categoryRaw) ? categoryRaw : 'review';
    const evidenceRaw = Array.isArray(item?.evidence)
      ? item.evidence
      : typeof item?.evidence === 'string'
        ? [item.evidence]
        : [];
    const evidence = evidenceRaw
      .map((entry) => clean(entry, limits.evidenceChars))
      .filter(Boolean)
      .slice(0, limits.evidenceItems);
    // 未知非空严重程度保守按 high 处理：拼写错误或 critical 不能 fail-open 成
    // medium 再由一句 PASS 盖过去；只有完全没写 severity 时才沿用旧默认 medium。
    const severity = ISSUE_SEVERITIES.has(severityRaw) ? severityRaw : severityRaw ? 'high' : 'medium';
    const issue = {
      id,
      severity,
      category,
      description,
      evidence,
      suggestion: clean(item?.suggestion, limits.suggestion),
    };
    if (trackExplicit) issue.explicitId = Boolean(askedId);
    out.push(issue);
    if (out.length >= limits.max) break;
  }
  return out;
}

/** 归一化检查项列表：name / status / reason。缺失或未知状态记为 UNVERIFIED。 */
function normalizeCriteria(raw, limits, clean = text) {
  const out = [];
  const list = Array.isArray(raw) ? raw : [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const name = clean(item.name ?? item.criterion ?? item.item, limits.name) || `检查项 ${out.length + 1}`;
    const reason = clean(item.reason, limits.reason);
    const asked = String(item.status ?? '')
      .trim()
      .toUpperCase()
      .replace(/[\s-]+/g, '_');
    const status = CRITERIA_STATUS.has(asked) ? asked : 'UNVERIFIED';
    out.push({ name, status, reason });
    if (out.length >= limits.max) break;
  }
  return out;
}

function normalizeStringList(value, maxItems, maxLength, clean = text) {
  const list = Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
  return list
    .map((item) => {
      if (typeof item === 'string') return clean(item, maxLength);
      if (item && typeof item === 'object') {
        return clean(item.text ?? item.description ?? item.name ?? item.reason, maxLength);
      }
      return '';
    })
    .filter(Boolean)
    .slice(0, maxItems);
}

/** 解析侧的限制比落盘侧略宽，保持旧 JSON 的解析容量。 */
const PARSE_LIMITS = Object.freeze({
  max: 20,
  description: 600,
  suggestion: 600,
  evidenceItems: 3,
  evidenceChars: 200,
  name: 120,
  reason: 400,
});

const RECORD_ISSUE_LIMITS = Object.freeze({
  max: REVIEW_LIMITS.maxIssues,
  description: REVIEW_LIMITS.issueDescription,
  suggestion: REVIEW_LIMITS.issueSuggestion,
  evidenceItems: REVIEW_LIMITS.evidenceItems,
  evidenceChars: REVIEW_LIMITS.evidenceChars,
});

const RECORD_CRITERIA_LIMITS = Object.freeze({
  max: REVIEW_LIMITS.maxCriteria,
  name: REVIEW_LIMITS.criterionName,
  reason: REVIEW_LIMITS.criterionReason,
});

/**
 * 从任务要求里提取可验证的检查项（A-02）。
 *
 * 不做模型自评打分，也不假装能理解自由文本：只把任务标题/描述与显式声明的
 * expectedOutput/实际交付物变成逐条判定的 checklist，交给复核者回答 PASS/FAIL/
 * UNVERIFIED。这样「缺失/无法确认」能落到具体条目上，而不是一句总评。
 */
export function deriveReviewCriteria(task, { artifacts = null } = {}) {
  const requirements = text(task?.description, 4000) || text(task?.title, 200);
  const criteria = [];
  if (requirements) {
    criteria.push({
      name: '任务要求已覆盖',
      check: `只按该节点职责核对任务要求（不把未执行的下游步骤、其他并行节点或最终汇总当作本节点缺失）：${text(requirements, 200)}`,
    });
  }
  const expected = Array.isArray(task?.expectedOutput) ? task.expectedOutput : [];
  for (const item of expected.slice(0, 5)) {
    const name = text(item, 60);
    if (!name) continue;
    criteria.push({
      name: `产出：${name}`,
      check: `确认要求的产出「${name}」确实存在且内容符合要求`,
    });
  }
  const actual = Array.isArray(artifacts) ? artifacts : Array.isArray(task?.artifacts) ? task.artifacts : [];
  criteria.push({
    name: '交付物与声明一致',
    check: actual.length
      ? `核对实际交付物：${actual.slice(0, 8).join('、')}`
      : '核对实际交付物是否满足任务要求',
  });
  return criteria;
}

/**
 * 造审查请求。
 *
 * @param {object} task 任务（要求、期望产出、实际产出）
 * @param {object} options
 * @param {number} [options.evidenceLimit] 结果摘要最多给多少字符
 * @param {string} [options.previousReview] 上一轮的审查意见（修改后复审时给）
 */
export function buildReviewPrompt(
  task,
  { evidenceLimit = 6000, previousReview = '', output = '', artifacts = null } = {},
) {
  const requirements = text(task?.description, 4000) || text(task?.title, 200);
  const expected = Array.isArray(task?.expectedOutput) ? task.expectedOutput : [];
  // 产出必须由调用方显式传入。要求里最容易搞错的一点是：复核发生在
  // `graph.complete()` **之前**，那时 `task.output` 还是空的——读它等于让
  // 复核者对着「（结果为空）」写结论，复核就失去了唯一要审的对象。
  // 只有调用方没给的时候才回落到 task 上的值（例如事后补看的场景）。
  const actual = Array.isArray(artifacts) ? artifacts : Array.isArray(task?.artifacts) ? task.artifacts : [];
  const body = text(output !== '' ? output : task?.output, evidenceLimit);
  const criteria = deriveReviewCriteria(task, { artifacts: actual });

  const lines = [
    '你是一名独立复核者。你的职责是挑出问题，不是鼓励作者。',
    '只依据下面给出的材料判断，不要假设材料之外还有别的成果。',
    '',
    '## 评审范围',
    '- 只评审被复核节点自身交付物是否满足该节点的任务、职责与交付要求（上游交付物）。',
    '- 不要把未执行的下游步骤、其他并行节点、独立复核或最终汇总当作本节点缺失。',
    '- 如果节点要求里说明了本节点只是分工步骤，只按该步骤的职责判断；整段流程里属于其他节点的产出不是本节点的验收项。',
    '',
    '## 任务要求',
    requirements,
    '',
  ];
  if (expected.length) {
    lines.push('## 应当产出的东西', ...expected.map((item) => `- ${item}`), '');
  }
  lines.push(
    '## 实际产出的文件',
    actual.length ? actual.map((item) => `- ${item}`).join('\n') : '（没有记录到任何产出文件）',
    '',
    '## 结果内容',
    body || '（结果为空）',
    '',
    '## 检查项（逐条判定，不要跳过）',
    ...criteria.map((item) => `- ${item.name}：${item.check}`),
    '',
  );
  if (previousReview) {
    lines.push('## 上一轮的审查意见', text(previousReview, FEEDBACK_BUDGET.maxChars), '');
  }
  lines.push(
    '## 判断标准',
    '- 是否完整覆盖了该节点自身的任务要求，有没有明显遗漏（下游/其他节点职责不算缺失）',
    '- 要求的产出文件是否真的存在',
    '- 结论是否有依据，还是只有断言',
    '- 是否存在明显错误或与要求矛盾之处',
    '- 无法从给定材料确认的问题必须标成 UNVERIFIED，不能猜成 PASS',
    '',
    '只输出 JSON，不要解释、不要代码围栏。格式：',
    '{"status":"PASS|REQUEST_CHANGES|REJECT",' +
      '"criteria":[{"name":"检查项名称","status":"PASS|FAIL|UNVERIFIED","reason":"判断依据"}],' +
      '"issues":[{"id":"issue-001","severity":"high|medium|low","description":"具体问题",' +
      '"evidence":["支撑证据"],"suggestion":"怎么改"}],' +
      '"summary":"一句话结论","unverified":["无法确认的事项"],"approvedArtifacts":["通过的文件名"]}',
    'PASS 用于确实没有实质问题；有可修的问题用 REQUEST_CHANGES；方向性错误用 REJECT。',
    '只要有任何 FAIL 的检查项、high 级问题或未验证事项，status 就不能是 PASS。',
  );
  return lines.join('\n');
}

function unreviewedResult(problems) {
  return {
    ok: false,
    status: REVIEW_STATUS.UNREVIEWED,
    issues: [],
    approvedArtifacts: [],
    criteria: [],
    summary: '',
    unverified: [],
    problems,
  };
}

/**
 * 解析审查结论。
 *
 * 解析失败一律返回 `UNREVIEWED`，**绝不当成 PASS**：那等于「审查没做，但算过了」，
 * 比不做审查更糟——它会让「已复核」这个标签变成谎言。
 *
 * A-02 增量字段（criteria / issues.id / issues.evidence / summary / unverified）
 * 都是可选扩展：旧 JSON 只有 status + issues 时仍按原规则判定；但只要给出了
 * 检查项或未验证清单，就绝不允许被一句 PASS 覆盖。
 *
 * 兼容边界（L-6）：**完全省略 `criteria` 字段**的旧 JSON 仍可按 PASS 通过，
 * 这是为旧运行/旧复核提示词保留的兼容折衷；一旦输出里出现 `criteria` 字段
 * （哪怕是空数组）或 `unverified` 非空，PASS 就会被降级为 REQUEST_CHANGES。
 * 更严格的「必须给出检查项」模式留待后续（避免破坏历史记录）。
 */
export function parseReview(raw) {
  const source = String(raw || '');
  const hasBrace = source.includes('{');
  const parsed = extractJsonObject(source);
  if (!parsed) {
    return unreviewedResult([hasBrace ? '审查结论不是合法 JSON' : '审查者没有输出 JSON']);
  }
  const status = upperCode(parsed?.status);
  if (!Object.values(REVIEW_STATUS).includes(status) || status === REVIEW_STATUS.UNREVIEWED) {
    return unreviewedResult([`审查结论不是 PASS / REQUEST_CHANGES / REJECT 之一：${parsed?.status}`]);
  }
  const issues = normalizeIssues(parsed.issues, PARSE_LIMITS, text, { trackExplicit: true });
  const hasCriteriaField = Object.hasOwn(parsed, 'criteria');
  const criteria = normalizeCriteria(parsed.criteria, PARSE_LIMITS);
  const unverified = normalizeStringList(parsed.unverified, 10, 200);
  const summary = text(parsed.summary, 600);
  const approvedArtifacts = normalizeStringList(parsed.approvedArtifacts, 50, 200);

  const problems = [];
  const hasBlocking = issues.some((issue) => issue.severity === 'high');
  const failedCriteria = criteria.filter((item) => item.status === 'FAIL');
  const unverifiedCriteria = criteria.filter((item) => item.status === 'UNVERIFIED');
  const missingCriteria = hasCriteriaField && criteria.length === 0;
  let finalStatus = status;
  if (status === REVIEW_STATUS.PASS) {
    if (
      hasBlocking ||
      failedCriteria.length ||
      unverifiedCriteria.length ||
      unverified.length ||
      missingCriteria
    ) {
      finalStatus = REVIEW_STATUS.REQUEST_CHANGES;
    }
    if (hasBlocking) {
      problems.push('审查结论是 PASS 但列了 high 级问题，按 REQUEST_CHANGES 处理');
    }
    if (failedCriteria.length) {
      problems.push('审查结论是 PASS 但有检查项未通过，按 REQUEST_CHANGES 处理');
    }
    if (unverifiedCriteria.length || unverified.length) {
      problems.push('审查结论是 PASS 但仍有未验证事项，不能判为通过，按 REQUEST_CHANGES 处理');
    }
    if (missingCriteria) {
      problems.push('审查结论是 PASS 但没有给出任何检查项，不能判为通过，按 REQUEST_CHANGES 处理');
    }
  }
  return {
    ok: true,
    status: finalStatus,
    issues,
    approvedArtifacts,
    criteria,
    summary,
    unverified,
    problems,
  };
}

/** 这个结论要不要让执行者改一版。 */
export function needsRevision(status) {
  return status === REVIEW_STATUS.REQUEST_CHANGES;
}

/**
 * 这条审查结论能不能算「通过」。
 *
 * REJECT 与 UNREVIEWED 都不算。把 UNREVIEWED 算成通过是最容易犯的错——
 * 那样「审查机制」在审查者全程失败时依然显示 100% 通过率。
 */
export function isApproved(status) {
  return status === REVIEW_STATUS.PASS;
}

const FEEDBACK_BUDGET = Object.freeze({
  maxChars: 18000,
  maxIssues: 20,
  maxCriteria: 20,
  maxUnverified: 10,
  // 这些字段预算保证最坏输入（20 issues + 20 criteria + 10 unverified + summary）
  // 全部出现后总量仍 ≤ maxChars，不依赖再对整段做一次总截断。
  issueDescription: 160,
  evidenceItem: 60,
  evidenceItems: 2,
  suggestion: 80,
  criterionName: 50,
  criterionReason: 100,
  unverifiedItem: 80,
  summary: 600,
  issueId: 40,
  severity: 12,
  status: 12,
});

/** 按字段预算截断并带原长度计数提示，避免单条长文本把后续条目挤出反馈。 */
function clipFeedback(value, limit) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  if (raw.length <= limit) return raw;
  return `${raw.slice(0, limit)}…（原 ${raw.length} 字）`;
}

function feedbackEvidence(item) {
  const list = (Array.isArray(item?.evidence) ? item.evidence : [])
    .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
    .filter(Boolean);
  if (!list.length) return '';
  const shown = list
    .slice(0, FEEDBACK_BUDGET.evidenceItems)
    .map((entry) => clipFeedback(entry, FEEDBACK_BUDGET.evidenceItem));
  const extra =
    list.length > FEEDBACK_BUDGET.evidenceItems
      ? `；另 ${list.length - FEEDBACK_BUDGET.evidenceItems} 条证据`
      : '';
  return `（证据：${shown.join('；')}${extra}）`;
}

function formatCriteriaFeedback(criteria, lines) {
  if (!criteria.length) return;
  lines.push('未通过的检查项：');
  for (const item of criteria.slice(0, FEEDBACK_BUDGET.maxCriteria)) {
    const name = clipFeedback(item?.name || '检查项', FEEDBACK_BUDGET.criterionName);
    const reason = clipFeedback(item?.reason, FEEDBACK_BUDGET.criterionReason);
    const status = clipFeedback(item?.status || 'UNVERIFIED', FEEDBACK_BUDGET.status);
    lines.push(`- [${status}] ${name}${reason ? `：${reason}` : ''}`);
  }
  if (criteria.length > FEEDBACK_BUDGET.maxCriteria) {
    lines.push(`…另有 ${criteria.length - FEEDBACK_BUDGET.maxCriteria} 条未通过检查项未列出`);
  }
}

function formatUnverifiedFeedback(unverified, lines) {
  if (!unverified.length) return;
  lines.push('未验证事项：');
  for (const item of unverified.slice(0, FEEDBACK_BUDGET.maxUnverified)) {
    const textValue = typeof item === 'string' ? item : String(item?.text || '');
    lines.push(`- ${clipFeedback(textValue, FEEDBACK_BUDGET.unverifiedItem)}`);
  }
  if (unverified.length > FEEDBACK_BUDGET.maxUnverified) {
    lines.push(`…另有 ${unverified.length - FEEDBACK_BUDGET.maxUnverified} 条未验证事项未列出`);
  }
}

function formatIssuesFeedback(issues, lines) {
  if (!issues.length) return;
  lines.push('需要处理的问题：');
  issues.slice(0, FEEDBACK_BUDGET.maxIssues).forEach((item, index) => {
    const severity = item?.severity ? `[${clipFeedback(item.severity, FEEDBACK_BUDGET.severity)}] ` : '';
    const id = item?.id ? `[${clipFeedback(item.id, FEEDBACK_BUDGET.issueId)}] ` : '';
    const description = clipFeedback(item?.description || '', FEEDBACK_BUDGET.issueDescription);
    const evidence = feedbackEvidence(item);
    const suggestion = item?.suggestion
      ? `（建议：${clipFeedback(item.suggestion, FEEDBACK_BUDGET.suggestion)}）`
      : '';
    lines.push(`${index + 1}. ${severity}${id}${description}${evidence}${suggestion}`);
  });
  if (issues.length > FEEDBACK_BUDGET.maxIssues) {
    lines.push(`…另有 ${issues.length - FEEDBACK_BUDGET.maxIssues} 条问题未列出`);
  }
}

/**
 * 把上轮复核意见整理成执行者能逐条处理的修改要求（A-02 增强）。
 *
 * 按条/按字段预算而不是对整段做一次总截断：最多 20 条 issues + 20 条
 * criteria 都能出现（9+ 条不会因总预算被砍掉），每条长文本就地截断并标明
 * 原长度、证据多余条数给计数提示；总长仍有硬上限，避免长文本 DoS。
 */
export function formatReviewFeedback(review) {
  const issues = Array.isArray(review?.issues) ? review.issues : [];
  const criteria = (Array.isArray(review?.criteria) ? review.criteria : []).filter(
    (item) => item && item.status !== 'PASS',
  );
  const unverified = Array.isArray(review?.unverified) ? review.unverified : [];
  const lines = [];
  const summaryLine = review?.summary
    ? `复核摘要：${clipFeedback(review.summary, FEEDBACK_BUDGET.summary)}`
    : '';
  // 为 summary 预留预算，再分配各 section；每条的字段预算已保证总量上界。
  const sectionBudget = FEEDBACK_BUDGET.maxChars - (summaryLine ? summaryLine.length + 1 : 0);
  const sectionLines = [];
  formatCriteriaFeedback(criteria, sectionLines);
  formatUnverifiedFeedback(unverified, sectionLines);
  formatIssuesFeedback(issues, sectionLines);
  if (!sectionLines.length && !summaryLine) {
    return '复核要求修改，但没有给出具体问题。请自查是否完整覆盖了任务要求。';
  }
  // 正常路径下 sectionLines.length 必然 ≤ sectionBudget（预算已按最坏输入设计）；
  // 这里只做防御性上限，不截断 summary，也不改变已保证出现的条目。
  let sectionText = sectionLines.join('\n');
  if (sectionText.length > sectionBudget) {
    sectionText = sectionText.slice(0, Math.max(0, sectionBudget));
  }
  const linesOut = [sectionText, summaryLine].filter(Boolean);
  lines.push(...linesOut);
  const output = lines.join('\n');
  return output.length <= FEEDBACK_BUDGET.maxChars ? output : output.slice(0, FEEDBACK_BUDGET.maxChars);
}

/** 从候选成员提取复核者 id：支持字符串、id、harnessId 或 worker（字符串/对象）。 */
export function candidateId(item) {
  if (typeof item === 'string') return text(item, 40);
  if (!item || typeof item !== 'object') return '';
  const worker = typeof item.worker === 'string' ? item.worker : item.worker?.id;
  const raw = item.id ?? item.harnessId ?? worker ?? item.workerId;
  return typeof raw === 'string' ? text(raw, 40) : '';
}

function findCandidate(roster, id) {
  const wanted = text(id, 40);
  if (!wanted) return null;
  return (Array.isArray(roster) ? roster : []).find((item) => candidateId(item) === wanted) || null;
}

/**
 * 复核身份的保守记录（A-01）。
 *
 * provider / model 家族目前没有可靠的 Harness 元数据字段：永远记 `unknown`，
 * 也绝不从 id/name 推断。model 仅在候选对象显式带上 `.model` 时原样记录。
 */
export function reviewIdentity(candidate, fallbackId = '') {
  const id = candidateId(candidate) || text(fallbackId, 40);
  const model = candidate && typeof candidate === 'object' ? text(candidate.model, 80) : '';
  return {
    id,
    harnessId: id,
    provider: 'unknown',
    family: 'unknown',
    model: model || 'unknown',
  };
}

/**
 * 校验执行者与复核者是否满足独立性策略（纯函数）。
 *
 * - `different-harness`：比较实际 executor / reviewer 的 Harness ID，必须非空且不同；
 * - `different-provider` / `different-family`：元数据未知，fail-closed（不通过）；
 * - 执行者不能复核自己；缺少任一 ID 都不能证明独立。
 */
export function checkIndependence({
  executorId = '',
  reviewerId = '',
  policy = DEFAULT_REVIEW_INDEPENDENCE,
  roster = [],
} = {}) {
  const applied = normalizeReviewIndependence(policy);
  const executorCandidate = findCandidate(roster, executorId);
  const reviewerCandidate = findCandidate(roster, reviewerId);
  const executor = reviewIdentity(executorCandidate || { id: executorId }, executorId);
  const reviewer = reviewIdentity(reviewerCandidate || { id: reviewerId }, reviewerId);
  const base = {
    ok: false,
    policy: applied,
    reason: '',
    reasonCode: '',
    executorId: executor.id,
    reviewerId: reviewer.id,
    executorHarnessId: executor.harnessId,
    reviewerHarnessId: reviewer.harnessId,
    executorProvider: executor.provider,
    reviewerProvider: reviewer.provider,
    executorFamily: executor.family,
    reviewerFamily: reviewer.family,
    executorModel: executor.model,
    reviewerModel: reviewer.model,
    provider: 'unknown',
    family: 'unknown',
  };
  if (!text(executorId, 40)) {
    return {
      ...base,
      reasonCode: 'executor_unknown',
      reason: '无法确认实际执行者的 Harness，不能验证复核独立性',
    };
  }
  if (!text(reviewerId, 40)) {
    return { ...base, reasonCode: 'reviewer_unavailable', reason: '没有独立的复核者' };
  }
  if (executor.id === reviewer.id) {
    return {
      ...base,
      reasonCode: 'self_review',
      reason: `执行者 ${executor.id} 不能复核自己的产出`,
    };
  }
  if (applied !== 'different-harness') {
    return {
      ...base,
      reasonCode: 'metadata_unknown',
      reason: `独立性策略 ${applied} 无法验证：缺少可靠的 provider / 模型家族元数据（unknown），按未复核处理`,
    };
  }
  if (!executor.harnessId || !reviewer.harnessId) {
    return {
      ...base,
      reasonCode: 'independence_unverified',
      reason: '无法确认执行者与复核者使用不同的 Harness',
    };
  }
  if (executor.harnessId === reviewer.harnessId) {
    return {
      ...base,
      reasonCode: 'same_harness',
      reason: `复核者与执行者使用同一个 Harness（${executor.harnessId}）`,
    };
  }
  return { ...base, ok: true };
}

/**
 * 选择复核者并给出完整的独立性结论（A-01）。
 *
 * 显式 `task.reviewer` 也必须通过独立性校验：不满足（执行者本人、不在名单、
 * 元数据无法验证）时返回 `reviewerId: null` 与明确原因，**不静默换人**。
 * 没有显式指定时，按名单顺序挑第一个满足策略的候选；都不满足则 fail-closed。
 */
export function selectReviewer(task, candidates, executorId = '', options = {}) {
  const roster = Array.isArray(candidates) ? candidates : [];
  const applied = normalizeReviewIndependence(options.policy ?? task?.reviewPolicy?.independence);
  const wanted = text(task?.reviewer, 40);
  if (wanted) {
    const hit = findCandidate(roster, wanted);
    if (!hit) {
      const executor = reviewIdentity(findCandidate(roster, executorId) || { id: executorId }, executorId);
      return {
        ok: false,
        reviewerId: null,
        explicit: true,
        requestedReviewer: wanted,
        policy: applied,
        reasonCode: 'explicit_reviewer_missing',
        reason: `指定的复核者「${wanted}」不在本次参与者名单中，不能静默换人`,
        executorId: executor.id,
        executorHarnessId: executor.harnessId,
        reviewerHarnessId: '',
        executorProvider: executor.provider,
        reviewerProvider: 'unknown',
        executorFamily: executor.family,
        reviewerFamily: 'unknown',
        executorModel: executor.model,
        reviewerModel: 'unknown',
        provider: 'unknown',
        family: 'unknown',
      };
    }
    const check = checkIndependence({
      executorId,
      reviewerId: candidateId(hit),
      policy: applied,
      roster,
    });
    if (!check.ok) {
      return {
        ...check,
        ok: false,
        reviewerId: null,
        reviewerHarnessId: '',
        reviewerProvider: 'unknown',
        reviewerFamily: 'unknown',
        reviewerModel: 'unknown',
        explicit: true,
        requestedReviewer: wanted,
      };
    }
    return { ...check, ok: true, reviewerId: candidateId(hit), explicit: true, requestedReviewer: wanted };
  }

  const failures = [];
  for (const item of roster) {
    const id = candidateId(item);
    if (!id) continue;
    const check = checkIndependence({ executorId, reviewerId: id, policy: applied, roster });
    if (check.ok) return { ...check, ok: true, reviewerId: id, explicit: false, requestedReviewer: '' };
    failures.push(check);
  }
  const failure =
    failures.find((item) => item.reasonCode !== 'self_review') ||
    failures[0] ||
    checkIndependence({ executorId, reviewerId: '', policy: applied, roster });
  // 没选出复核者时不保留任何候选的 reviewer 身份字段（仅保留 requestedReviewer）。
  return {
    ...failure,
    ok: false,
    reviewerId: null,
    reviewerHarnessId: '',
    reviewerProvider: 'unknown',
    reviewerFamily: 'unknown',
    reviewerModel: 'unknown',
    explicit: false,
    requestedReviewer: '',
  };
}

/**
 * 挑一个复核者：尽量不是执行者本人，并满足独立性策略。
 *
 * 只有一个候选时不硬凑，返回 null —— 「自己审自己」不算独立复核，
 * 调用方应当把这次任务标成「未经复核」，而不是伪造一个 PASS。
 * 显式点名执行者本人或不满足策略时同样返回 null，不再静默换人。
 */
export function pickReviewer(task, candidates, executorId = '', options = {}) {
  return selectReviewer(task, candidates, executorId, options).reviewerId || null;
}

/**
 * 清洗一条复核记录（落盘/快照/公开形状共用）。
 *
 * 旧记录只有 `{revision, status}` 也要能读；缺失身份与 provider/family/model
 * 留空或标 `unknown`，绝不补造「已独立验证」。长度/条数一律截断。
 */
export function sanitizeReviewRecord(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const asked = upperCode(source.status);
  // 只保留白名单状态；未知字符串（COMPLETED / OK 等）不能进入持久化/公开形状。
  const status = Object.values(REVIEW_STATUS).includes(asked) ? asked : REVIEW_STATUS.UNREVIEWED;
  const policyRaw = typeof source.policy === 'string' ? source.policy.trim().toLowerCase() : '';
  const policy = REVIEW_INDEPENDENCE.includes(policyRaw)
    ? policyRaw
    : REVIEW_INDEPENDENCE.includes(
          String(source.independence || '')
            .trim()
            .toLowerCase(),
        )
      ? String(source.independence).trim().toLowerCase()
      : 'unknown';
  const revisionValue = Number(source.revision);
  const revision = Number.isFinite(revisionValue) ? Math.max(0, Math.min(32, Math.floor(revisionValue))) : 0;
  const safeText = (value, max) =>
    redact(typeof value === 'string' ? value : '')
      .trim()
      .slice(0, max);
  const safeUnknown = (value, max) => safeText(value, max) || 'unknown';
  return {
    revision,
    status,
    executorId: safeText(source.executorId ?? source.executor, 40),
    reviewerId: safeText(source.reviewerId ?? source.reviewer, 40),
    executorHarnessId: safeText(source.executorHarnessId ?? source.executorId ?? source.executor, 40),
    reviewerHarnessId: safeText(source.reviewerHarnessId ?? source.reviewerId ?? source.reviewer, 40),
    executorProvider: safeUnknown(source.executorProvider, 40),
    reviewerProvider: safeUnknown(source.reviewerProvider, 40),
    executorFamily: safeUnknown(source.executorFamily, 40),
    reviewerFamily: safeUnknown(source.reviewerFamily, 40),
    executorModel: safeUnknown(source.executorModel, 80),
    reviewerModel: safeUnknown(source.reviewerModel, 80),
    policy,
    independenceOk: source.independenceOk === true,
    requestedReviewer: safeText(source.requestedReviewer, 40),
    reasonCode: safeText(source.reasonCode, 40),
    reason: safeText(source.reason, 300),
    checkerRole:
      source.checkerRole === 'verifier' ? 'verifier' : source.checkerRole === 'checker' ? 'checker' : '',
    issues: normalizeIssues(source.issues, RECORD_ISSUE_LIMITS, safeText),
    findings: normalizeFindings(source.findings, { max: REVIEW_LIMITS.maxFindings, clean: safeText }),
    criteria: normalizeCriteria(source.criteria, RECORD_CRITERIA_LIMITS, safeText),
    summary: safeText(source.summary, REVIEW_LIMITS.summary),
    unverified: normalizeStringList(
      source.unverified,
      REVIEW_LIMITS.maxUnverified,
      REVIEW_LIMITS.unverifiedChars,
      safeText,
    ),
    approvedArtifacts: normalizeStringList(
      source.approvedArtifacts,
      REVIEW_LIMITS.maxApprovedArtifacts,
      REVIEW_LIMITS.approvedArtifactChars,
      safeText,
    ),
    problems: normalizeStringList(source.problems, REVIEW_LIMITS.maxProblems, 200, safeText),
    raw: safeText(source.raw, REVIEW_LIMITS.raw),
    at: safeText(source.at, 40),
    outputDigest: safeText(source.outputDigest, REVIEW_LIMITS.outputDigest),
  };
}

function reviewBytes(record) {
  try {
    return Buffer.byteLength(JSON.stringify(record), 'utf8');
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

/** 单条最新记录超预算时，优先保留状态/身份/原因，再逐级裁剪可选数组与长文本。 */
function shrinkReviewRecord(record, maxBytes) {
  if (reviewBytes(record) <= maxBytes) return record;
  const current = {
    ...record,
    raw: '',
    outputDigest: '',
    approvedArtifacts: [],
    problems: [],
    issues: [...record.issues],
    findings: [...(record.findings || [])],
    criteria: [...record.criteria],
    unverified: [...record.unverified],
  };
  while (reviewBytes(current) > maxBytes) {
    let changed = false;
    if (current.findings.length > 1) {
      current.findings = current.findings.slice(0, Math.max(1, Math.floor(current.findings.length / 2)));
      changed = true;
    } else if (current.issues.length > 1) {
      current.issues = current.issues.slice(0, Math.max(1, Math.floor(current.issues.length / 2)));
      changed = true;
    } else if (current.criteria.length > 1) {
      current.criteria = current.criteria.slice(0, Math.max(1, Math.floor(current.criteria.length / 2)));
      changed = true;
    } else if (current.unverified.length > 1) {
      current.unverified = current.unverified.slice(
        0,
        Math.max(1, Math.floor(current.unverified.length / 2)),
      );
      changed = true;
    } else if (current.issues.length) {
      current.issues = [];
      changed = true;
    } else if (current.findings.length) {
      current.findings = [];
      changed = true;
    } else if (current.criteria.length) {
      current.criteria = [];
      changed = true;
    } else if (current.unverified.length) {
      current.unverified = [];
      changed = true;
    } else if (current.summary.length > 80) {
      current.summary = current.summary.slice(0, 80);
      changed = true;
    } else if (current.reason.length > 80) {
      current.reason = current.reason.slice(0, 80);
      changed = true;
    }
    if (!changed) break;
  }
  return current;
}

/**
 * 清洗整个 reviews 数组：按条数（最多 8 条）与 UTF-8 总字节预算双重裁剪。
 * 始终从最新记录往前保留，保证当前版本的状态/结论不丢；旧记录超出预算才丢弃。
 */
export function sanitizeReviewHistory(
  raw,
  { maxReviews = REVIEW_LIMITS.maxReviews, maxBytes = REVIEW_LIMITS.maxReviewHistoryBytes } = {},
) {
  const list = Array.isArray(raw) ? raw : [];
  const count = Number.isFinite(Number(maxReviews))
    ? Math.max(1, Math.min(REVIEW_LIMITS.maxReviews, Math.floor(Number(maxReviews))))
    : REVIEW_LIMITS.maxReviews;
  const budget = Number.isFinite(Number(maxBytes))
    ? Math.max(512, Math.floor(Number(maxBytes)))
    : REVIEW_LIMITS.maxReviewHistoryBytes;
  const cleaned = list
    .slice(-count)
    .filter((item) => item && typeof item === 'object')
    .map(sanitizeReviewRecord);
  const kept = [];
  let total = 0;
  for (let index = cleaned.length - 1; index >= 0; index -= 1) {
    let record = cleaned[index];
    let size = reviewBytes(record);
    if (!kept.length) {
      if (size > budget) {
        record = shrinkReviewRecord(record, budget);
        size = reviewBytes(record);
      }
      kept.push(record);
      total = size;
      continue;
    }
    if (total + size > budget) break;
    kept.push(record);
    total += size;
  }
  return kept.reverse();
}
