/**
 * D1 PR 摘要草稿生成器（只生成 Markdown 文本，绝不执行 git 写入或联网）。
 *
 * 内容来自运行记录、产物清单与只读 Git 快照；所有文本统一走共享脱敏/路径掩码
 * （maskReportText / maskReportPath），凭据、令牌与绝对路径默认隐藏，运行目录
 * 内的产物显示相对路径。草稿明确标注「仅草稿、用户手动复制」，不能自动提交。
 */

import { maskReportPath, maskReportText } from './path-redact.js';
import { stripKnowledgeBlocks } from './knowledge-filter.js';

const DECISION_TEXT = {
  accepted: '已接受',
  modified: '需修改',
  rejected: '已拒绝',
};

const STATE_TEXT = {
  COMPLETED: '已完成',
  FAILED: '失败',
  TIMED_OUT: '超时',
  CANCELLED: '已取消',
  RUNNING: '运行中',
  QUEUED: '排队中',
  PENDING: '等待中',
  RETRYING: '重试中',
};

function uniqueRoots(run) {
  return [
    ...new Set(
      [run?.cwd, run?.workspace]
        .filter((item) => typeof item === 'string' && item.trim())
        .map((item) => item.trim()),
    ),
  ];
}

function makeHelpers(run) {
  const roots = uniqueRoots(run);
  const text = (value, max = 400) =>
    maskReportText(typeof value === 'string' ? value : String(value ?? ''), { max, roots }).replace(
      /\r?\n+/g,
      ' ',
    );
  const block = (value, max = 800) =>
    maskReportText(typeof value === 'string' ? value : String(value ?? ''), { max, roots });
  const pathOf = (value) =>
    maskReportPath(typeof value === 'string' ? value : String(value ?? ''), {
      roots,
      cwd: typeof run?.cwd === 'string' ? run.cwd : '',
    });
  return { roots, text, block, pathOf };
}

function conclusionText(run, helpers) {
  const synthesis = typeof run?.synthesis?.output === 'string' ? run.synthesis.output : '';
  if (synthesis.trim())
    return { source: '汇总结论', text: helpers.block(stripKnowledgeBlocks(synthesis), 2500) };
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index];
    if (!step || step.deliverable === false || step.state !== 'COMPLETED') continue;
    const output = typeof step.output === 'string' ? step.output : '';
    if (output.trim()) {
      return {
        source: `${helpers.text(step.name || step.harnessId || '步骤', 60)}`,
        text: helpers.block(stripKnowledgeBlocks(output), 2500),
      };
    }
  }
  return { source: '', text: '' };
}

function stepLines(run, helpers) {
  const steps = (Array.isArray(run?.steps) ? run.steps : [])
    .filter((step) => step && !step.supersededBy && step.deliverable !== false)
    .slice(0, 20);
  return steps.map((step) => {
    const state = STATE_TEXT[step.state] || helpers.text(step.state || '—', 20);
    const harness = step.harnessId ? ` · ${helpers.text(step.harnessId, 40)}` : '';
    const name = helpers.text(step.name || step.id || '步骤', 80);
    const output =
      typeof step.output === 'string' ? helpers.text(stripKnowledgeBlocks(step.output), 220) : '';
    const failure =
      step.error || step.failure?.reason
        ? ` · 失败：${helpers.text(step.failure?.reason || step.error, 200)}`
        : '';
    return `- **${name}**${harness} · ${state}${failure}${output ? `\n  - 摘要：${output}` : ''}`;
  });
}

// eslint-disable-next-line complexity -- 汇总质量/模型评审/任务复核/失败清单多种兼容形状。
function collectUnverifiedAndIssues(run, helpers) {
  const unverified = [];
  const issues = [];
  const quality = run?.quality && typeof run.quality === 'object' ? run.quality : null;
  if (quality) {
    if (quality.summary) issues.push(`质量摘要：${helpers.text(quality.summary, 300)}`);
    for (const check of Array.isArray(quality.ruleChecks?.checks) ? quality.ruleChecks.checks : []) {
      if (!check || check.level === 'info' || check.level === 'ok') continue;
      issues.push(
        `[${helpers.text(check.level || 'warn', 20)}] ${helpers.text(check.detail || check.id || '', 260)}`,
      );
    }
    if (quality.modelReview) {
      const review = quality.modelReview;
      const verdict = review.verdict ? `${helpers.text(review.verdict, 20)} · ` : '';
      const note =
        review.actionable || (Array.isArray(review.notes) ? review.notes.join('；') : review.notes) || '';
      if (verdict || note) issues.push(`模型评审：${verdict}${helpers.text(note, 300)}`);
    }
  }
  const tasks = Array.isArray(run?.graph?.tasks) ? run.graph.tasks : [];
  for (const task of tasks.slice(0, 40)) {
    const reviews = Array.isArray(task?.reviews) ? task.reviews : [];
    const review = reviews.length ? reviews[reviews.length - 1] : task?.review;
    if (!review || typeof review !== 'object') continue;
    const label = helpers.text(task.id || task.title || '任务', 40);
    if (review.status && /FAIL|REJECT|CHANGES/i.test(String(review.status))) {
      issues.push(
        `复核未通过：${label} · ${helpers.text(review.summary || review.reason || review.status, 260)}`,
      );
    }
    for (const item of Array.isArray(review.unverified) ? review.unverified : []) {
      unverified.push(`${label} · ${helpers.text(item, 260)}`);
    }
    for (const item of Array.isArray(review.issues) ? review.issues : []) {
      const description =
        typeof item === 'string' ? item : item?.description || item?.title || item?.id || '';
      if (description) issues.push(`${label} · ${helpers.text(description, 260)}`);
    }
  }
  for (const failure of Array.isArray(run?.failures) ? run.failures : []) {
    if (!failure || typeof failure !== 'object') continue;
    issues.push(
      `失败：${helpers.text(failure.harnessId || '?', 40)} · ${helpers.text(failure.reason || failure.error || failure.state || '', 240)}`,
    );
  }
  return { unverified: [...new Set(unverified)].slice(0, 30), issues: [...new Set(issues)].slice(0, 30) };
}

function artifactLines(run, artifacts, helpers) {
  const seen = new Set();
  const rows = [];
  const add = (rawPath, label, meta = '') => {
    const display = helpers.pathOf(rawPath || label || '').replace(/`/g, "'");
    if (!display || seen.has(display)) return;
    seen.add(display);
    const name = label && label !== rawPath ? ` · ${helpers.text(label, 80)}` : '';
    const info = meta ? `（${meta}）` : '';
    rows.push(`- \`${display}\`${name}${info}`);
  };
  for (const item of Array.isArray(artifacts) ? artifacts : []) {
    if (!item || typeof item !== 'object') continue;
    add(item.path || '', item.name || '', Number.isFinite(Number(item.size)) ? `${Number(item.size)} B` : '');
  }
  for (const item of Array.isArray(run?.artifacts) ? run.artifacts : []) {
    if (typeof item === 'string') add(item, '');
    else if (item && typeof item === 'object') add(item.path || '', item.name || '');
  }
  return rows.slice(0, 40);
}

function gitLines(git) {
  if (!git || typeof git !== 'object') return ['- Git 信息：未采集'];
  if (git.available !== true) {
    return [`- Git 信息：不可用（原因：\`${String(git.reason || 'unknown').replace(/[^a-z0-9_]/gi, '')}\`）`];
  }
  const branch = git.branch
    ? `\`${String(git.branch)
        .replace(/[`\r\n]/g, '')
        .slice(0, 200)}\``
    : '（detached HEAD）';
  const head = git.shortHead || (git.head ? String(git.head).slice(0, 7) : '未知');
  const changes = git.changes && typeof git.changes === 'object' ? git.changes : {};
  const dirty = git.dirty
    ? `有未提交改动（共 ${Number(changes.total) || 0} 项：已暂存 ${Number(changes.staged) || 0}、未暂存 ${Number(changes.modified) || Number(changes.unstaged) || 0}、未跟踪 ${Number(changes.untracked) || 0}、冲突 ${Number(changes.conflicted) || 0}）`
    : '工作区干净（无未提交改动/未跟踪文件）';
  return [`- 分支：${branch}`, `- HEAD：\`${head}\``, `- 脏状态：${dirty}`];
}

// eslint-disable-next-line complexity -- 复核区块遍历质量报告与任务复核多种兼容形状。
function reviewSection(run, helpers, unverified, issues) {
  const lines = [];
  const quality = run?.quality && typeof run.quality === 'object' ? run.quality : null;
  if (quality) {
    const verdict = helpers.text(quality.verdict || '—', 40);
    const summary = quality.summary ? ` · ${helpers.text(quality.summary, 300)}` : '';
    lines.push(`- 质量结论：${verdict}${summary}`);
  } else {
    lines.push('- 质量结论：未记录（未运行复核不代表已验证）');
  }
  const tasks = Array.isArray(run?.graph?.tasks) ? run.graph.tasks : [];
  let reviewed = 0;
  for (const task of tasks.slice(0, 20)) {
    const reviews = Array.isArray(task?.reviews) ? task.reviews : [];
    const review = reviews.length ? reviews[reviews.length - 1] : task?.review;
    if (!review || typeof review !== 'object') continue;
    reviewed += 1;
    const reviewer = review.reviewerId || review.reviewer || '';
    lines.push(
      `- 任务 ${helpers.text(task.id || task.title || '', 40)} 复核：${helpers.text(review.status || '—', 40)}${reviewer ? ` · 复核者 ${helpers.text(reviewer, 60)}` : ''}${review.summary ? ` · ${helpers.text(review.summary, 240)}` : ''}`,
    );
  }
  if (!reviewed && !quality) lines.push('- 任务复核：没有记录');
  if (unverified.length) lines.push('', '### 未验证项', ...unverified.map((item) => `- ${item}`));
  else lines.push('', '### 未验证项', '- 未记录明确的未验证项（未运行复核不代表已验证）。');
  if (issues.length) lines.push('', '### 风险与问题', ...issues.map((item) => `- ${item}`));
  return lines;
}

function decisionLines(run, helpers) {
  const lines = [];
  const decision = run?.userDecision;
  if (decision && DECISION_TEXT[decision.decision]) {
    lines.push(
      `- 用户确认：${DECISION_TEXT[decision.decision]}${decision.at ? ` · ${helpers.text(decision.at, 40)}` : ''}`,
    );
    if (decision.note) lines.push(`- 备注：${helpers.text(decision.note, 200)}`);
  } else {
    lines.push('- 尚未记录用户确认。');
  }
  if (run?.reworkRunId) lines.push(`- 返工运行：\`${helpers.text(run.reworkRunId, 40)}\``);
  return lines;
}

/**
 * 生成 PR 摘要草稿。
 * @returns {{schema:number,draftOnly:true,autoSubmit:false,autoGitWrite:false,generatedAt:string,runId:string,markdown:string}}
 */
// eslint-disable-next-line complexity -- 草稿章节按固定模板拼装，线性分支集中核对。
export function buildPrDraft({
  run,
  artifacts = [],
  git = null,
  generatedAt = new Date().toISOString(),
} = {}) {
  if (!run || typeof run !== 'object') throw new Error('缺少运行记录');
  const helpers = makeHelpers(run);
  const title = helpers.text(run.title || run.prompt || '协作运行', 120) || '协作运行';
  const state = STATE_TEXT[run.state] || helpers.text(run.state || '—', 20);
  const outcome = run.outcome ? `（${helpers.text(run.outcome, 20)}）` : '';
  const conclusion = conclusionText(run, helpers);
  const steps = stepLines(run, helpers);
  const { unverified, issues } = collectUnverifiedAndIssues(run, helpers);
  const artifactRows = artifactLines(run, artifacts, helpers);
  const lines = [
    `# PR 摘要草稿：${title}`,
    '',
    '> **仅草稿（draftOnly）**：由 icolink 根据运行记录生成，请用户自行复制粘贴到 PR 描述；icolink **不会自动 commit、push 或创建 PR**，不执行任何 git 写操作，也不联网。内容已脱敏（凭据、令牌与绝对路径默认隐藏，相对路径与 http(s) 外链除外）。',
    '',
    '## 运行概要',
    '',
    '| 项 | 值 |',
    '| --- | --- |',
    `| 运行 | \`${helpers.text(run.id, 60)}\` |`,
    `| 状态 | ${state}${outcome} |`,
    `| 模式 | ${helpers.text(run.mode || '—', 20)} |`,
    `| 项目 | ${helpers.text(run.projectId || '（未指定）', 40)} |`,
    `| 参与者 | ${
      (Array.isArray(run.harnessIds) ? run.harnessIds : [])
        .slice(0, 12)
        .map((id) => helpers.text(id, 40))
        .join('、') || '—'
    } |`,
    `| 时间 | ${helpers.text(run.createdAt || '—', 40)} → ${helpers.text(run.endedAt || '—', 40)} |`,
    ...(run.workflowName || run.workflowId
      ? [
          `| 工作流 | ${helpers.text(run.workflowName || '', 80)} ${run.workflowId ? `\`${helpers.text(run.workflowId, 40)}\`` : ''} |`,
        ]
      : []),
    '',
    '## 结论',
    '',
    conclusion.text ? `_来源：${conclusion.source}_\n\n${conclusion.text}` : '（没有记录最终结论）',
    '',
    '## 关键步骤',
    '',
    ...(steps.length ? steps : ['- 这次运行没有记录步骤。']),
    '',
    '## 复核与未验证项',
    '',
    ...reviewSection(run, helpers, unverified, issues),
    '',
    '## 产物与变更',
    '',
    ...(artifactRows.length ? artifactRows : ['- 这次运行没有登记产物。']),
    ...gitLines(git),
    '',
    '## 用户决定',
    '',
    ...decisionLines(run, helpers),
    '',
    '## 风险与待确认',
    '',
    ...(issues.length ? issues.map((item) => `- ${item}`) : ['- 未发现已记录的规则告警/失败。']),
    '',
    '---',
    `生成时间：${helpers.text(generatedAt, 40)} · 本文件只是草稿，不能自动提交或创建 PR。`,
  ];
  return {
    schema: 1,
    draftOnly: true,
    autoSubmit: false,
    autoGitWrite: false,
    generatedAt: String(generatedAt || ''),
    runId: typeof run.id === 'string' ? run.id : '',
    markdown: `${lines.join('\n')}\n`,
  };
}
