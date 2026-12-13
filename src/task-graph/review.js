/**
 * 独立复核（O-207）。
 *
 * 这里只做三件事：**造审查请求、解析审查结论、挑一个不是执行者的人**。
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

const ISSUE_SEVERITIES = new Set(['low', 'medium', 'high']);

function text(value, limit) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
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

  const lines = [
    '你是一名独立复核者。你的职责是挑出问题，不是鼓励作者。',
    '只依据下面给出的材料判断，不要假设材料之外还有别的成果。',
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
  );
  if (previousReview) {
    lines.push('## 上一轮的审查意见', text(previousReview, 2000), '');
  }
  lines.push(
    '## 判断标准',
    '- 是否完整覆盖了任务要求，有没有明显遗漏',
    '- 要求的产出文件是否真的存在',
    '- 结论是否有依据，还是只有断言',
    '- 是否存在明显错误或与要求矛盾之处',
    '',
    '只输出 JSON，不要解释、不要代码围栏。格式：',
    '{"status":"PASS|REQUEST_CHANGES|REJECT","issues":[{"severity":"high|medium|low",' +
      '"description":"具体问题","suggestion":"怎么改"}],"approvedArtifacts":["通过的文件名"]}',
    'PASS 用于确实没有实质问题；有可修的问题用 REQUEST_CHANGES；方向性错误用 REJECT。',
  );
  return lines.join('\n');
}

/**
 * 解析审查结论。
 *
 * 解析失败一律返回 `UNREVIEWED`，**绝不当成 PASS**：那等于「审查没做，但算过了」，
 * 比不做审查更糟——它会让「已复核」这个标签变成谎言。
 */
export function parseReview(raw) {
  const source = String(raw || '');
  const start = source.indexOf('{');
  if (start === -1) {
    return {
      ok: false,
      status: REVIEW_STATUS.UNREVIEWED,
      issues: [],
      approvedArtifacts: [],
      problems: ['审查者没有输出 JSON'],
    };
  }
  let end = source.lastIndexOf('}');
  while (end > start) {
    let parsed = null;
    try {
      parsed = JSON.parse(source.slice(start, end + 1));
    } catch {
      end = source.lastIndexOf('}', end - 1);
      continue;
    }
    const status = String(parsed?.status || '')
      .toUpperCase()
      .replace(/[\s-]+/g, '_');
    if (!Object.values(REVIEW_STATUS).includes(status) || status === REVIEW_STATUS.UNREVIEWED) {
      return {
        ok: false,
        status: REVIEW_STATUS.UNREVIEWED,
        issues: [],
        approvedArtifacts: [],
        problems: [`审查结论不是 PASS / REQUEST_CHANGES / REJECT 之一：${parsed?.status}`],
      };
    }
    const issues = [];
    for (const item of Array.isArray(parsed.issues) ? parsed.issues : []) {
      const description = text(item?.description, 600);
      if (!description) continue;
      const severity = String(item?.severity || '').toLowerCase();
      issues.push({
        severity: ISSUE_SEVERITIES.has(severity) ? severity : 'medium',
        description,
        suggestion: text(item?.suggestion, 600),
      });
      if (issues.length >= 20) break;
    }
    // PASS 却带着 high 级问题是自相矛盾的。这种时候信「有 high 问题」这一半：
    // 放过去等于让一个明确的严重缺陷被一句 PASS 盖掉。
    const hasBlocking = issues.some((issue) => issue.severity === 'high');
    const finalStatus = status === REVIEW_STATUS.PASS && hasBlocking ? REVIEW_STATUS.REQUEST_CHANGES : status;
    return {
      ok: true,
      status: finalStatus,
      issues,
      approvedArtifacts: (Array.isArray(parsed.approvedArtifacts) ? parsed.approvedArtifacts : [])
        .map((item) => text(item, 200))
        .filter(Boolean)
        .slice(0, 50),
      problems: finalStatus !== status ? ['审查结论是 PASS 但列了 high 级问题，按 REQUEST_CHANGES 处理'] : [],
    };
  }
  return {
    ok: false,
    status: REVIEW_STATUS.UNREVIEWED,
    issues: [],
    approvedArtifacts: [],
    problems: ['审查结论不是合法 JSON'],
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

/**
 * 挑一个复核者：尽量不是执行者本人。
 *
 * 只有一个候选时不硬凑，返回 null —— 「自己审自己」不算独立复核，
 * 调用方应当把这次任务标成「未经复核」，而不是伪造一个 PASS。
 */
export function pickReviewer(task, candidates, executorId = '') {
  const roster = Array.isArray(candidates) ? candidates : [];
  const wanted = text(task?.reviewer, 40);
  // 自己审自己不是复核，只是换个措辞把同样的判断再说一遍。显式点名了
  // 执行者本人时也不能照办——这条比「尊重用户指定」更重要，因为用户点名
  // 常常只是随手写的，而「独立」是这个功能存在的全部理由。
  if (wanted && wanted !== executorId) {
    const hit = roster.find((item) => item.id === wanted);
    if (hit) return hit.id;
  }
  const others = roster.filter((item) => item.id !== executorId);
  return others.length ? others[0].id : null;
}
