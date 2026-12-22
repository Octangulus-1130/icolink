/**
 * 溯源报告的 Markdown 渲染（B-04）。
 *
 * 与结构化报告一一对应，不包含材料正文、凭据或绝对路径；所有不可信文本
 * 先脱敏再按 Markdown 转义，避免标题/路径里的 `![](...)` 变成图片请求。
 */

import { PROVENANCE_LIMITS, text } from './provenance-shape.js';

function mdText(value, max = 400) {
  return text(value, max)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\\/g, '\\\\')
    .replace(/[[\]()`]/g, (ch) => `\\${ch}`)
    .replace(/\r?\n/g, ' ');
}

/** 行内代码 span：用比正文最长反引号串更长的定界符；首尾是反引号时两侧补空格。 */
function codeSpan(value, max = 300, table = false) {
  let content = text(value, max)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\r?\n/g, ' ');
  if (table) content = content.replace(/\|/g, '\\|');
  const runs = content.match(/`+/g) || [];
  const longest = runs.reduce((length, run) => Math.max(length, run.length), 0);
  const fence = '`'.repeat(Math.max(1, longest + 1));
  const pad = /^`|`$/.test(content) ? ' ' : '';
  return `${fence}${pad}${content}${pad}${fence}`;
}

function escapeHtmlForCode(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** 动态选择比内容里最长反引号串更长的围栏，避免内容提前闭合围栏注入 Markdown/HTML。 */
function fencedBlock(value, max) {
  const content = escapeHtmlForCode(text(value, max)).replace(/\r\n?/g, '\n');
  const runs = content.match(/`+/g) || [];
  const longest = runs.reduce((length, run) => Math.max(length, run.length), 0);
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return [`${fence}text`, content, fence];
}

function tableCell(value, max = 300, mono = false) {
  if (mono) return codeSpan(value, max, true);
  return mdText(value, max).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function rangeText(item) {
  if (!item || Number(item.from) <= 0) return '';
  const to = Number(item.to) > 0 ? Number(item.to) : Number(item.from);
  return to && to !== Number(item.from) ? `${item.from}-${to}` : String(item.from);
}

function renderHeader(report, overview) {
  return [
    `# 可追溯报告：${mdText(overview.title || overview.runId || '协作记录', 160)}`,
    '',
    `- 运行：${codeSpan(overview.runId || '—', 80)}`,
    `- 项目：${mdText(overview.projectId || '（未指定）', 60)}`,
    `- 模式 / 状态：${mdText(overview.mode || '—', 30)} · ${mdText(overview.state || '—', 30)}${
      overview.outcome ? `（${mdText(overview.outcome, 20)}）` : ''
    }`,
    `- 时间：${mdText(overview.createdAt || '—', 40)}${
      overview.endedAt ? ` · 结束：${mdText(overview.endedAt, 40)}` : ''
    }`,
    `- 参与者：${(overview.harnessIds || []).map((id) => mdText(id, 40)).join('、') || '—'}`,
    `- 生成时间：${mdText(report.generatedAt || '—', 40)}`,
    '',
  ];
}

function renderOverviewSection(overview, final) {
  const lines = ['## 1. 任务概览与最终结论', ''];
  if (overview.prompt) {
    lines.push('### 任务说明', '', ...fencedBlock(overview.prompt, 8000), '');
  }
  const quality = overview.quality;
  if (!quality) {
    lines.push('- 质量结论：记录中未包含质量报告', '');
  } else {
    lines.push(
      `- 质量结论：${mdText(quality.verdict || '—', 20)}${
        quality.summary ? ` · ${mdText(quality.summary, 300)}` : ''
      }`,
    );
    if ((quality.reasons || []).length) {
      lines.push(`- 质量原因：${quality.reasons.map((item) => mdText(item, 240)).join('；')}`, '');
    } else {
      lines.push('');
    }
  }
  lines.push('### 最终结论', '');
  if (final.available && final.text) {
    lines.push(
      `来源：${mdText(final.source || 'unknown', 20)}${
        final.label ? ` · ${mdText(final.label, 80)}` : ''
      }${final.truncated ? '（已截断展示）' : ''}`,
      '',
      ...fencedBlock(final.text, PROVENANCE_LIMITS.maxFinalConclusionChars),
      '',
    );
  } else {
    lines.push('（没有记录到最终结论）', '');
  }
  return lines;
}

function renderCitationLine(cite) {
  const entries = [];
  for (const item of Array.isArray(cite.citations) ? cite.citations : []) {
    const range = rangeText(item);
    const raw = item.raw || `[${item.type}:${item.id}${range ? `:${range}` : ''}]`;
    const excerpt = item.excerpt ? ` · 摘录：${mdText(item.excerpt, 200)}` : '';
    const hash = item.sha256 ? ` · sha256 ${item.sha256.slice(0, 16)}…` : '';
    entries.push(
      `  - 引用 ${codeSpan(raw, 120)} · ${mdText(item.type, 20)}:${mdText(item.id, 200)}${hash}${excerpt}`,
    );
  }
  return entries;
}

function renderVerifiedSection(verified) {
  const lines = [
    '## 2. 已验证结论',
    '',
    '只收录同时满足「引用有效」「质量结论不是 defective」「来源任务复核未被否决」的结论行。',
    '',
  ];
  if (!verified.length) return lines.concat('- （没有可验证的结论行）', '');
  for (const item of verified) {
    lines.push(`- ${mdText(item.text, PROVENANCE_LIMITS.maxLineChars)}`, ...renderCitationLine(item));
  }
  lines.push('');
  return lines;
}

function renderIssueLine(issue) {
  const tag = [issue.kind, issue.status].filter(Boolean).join('/');
  const task = issue.taskId ? `任务 ${mdText(issue.taskId, 40)} · ` : '';
  const body = mdText(issue.title || issue.detail || '', 300);
  const detail = issue.detail && issue.title ? ` —— ${mdText(issue.detail, 400)}` : '';
  const reason = issue.reason ? `（${mdText(issue.reason, 300)}）` : '';
  return `[${mdText(tag || 'issue', 60)}] ${task}${body}${detail}${reason}`;
}

function renderIssuesSection(issues) {
  const lines = ['## 3. 未决问题', ''];
  if (!issues.length) lines.push('- （无）');
  for (const issue of issues) lines.push(`- ${renderIssueLine(issue)}`);
  lines.push('');
  return lines;
}

function renderOutputsSection(outputs) {
  const lines = ['## 4. 输出文件', ''];
  if (!outputs.length) return lines.concat('- （没有记录到输出文件）', '');
  lines.push('| 路径 | 生成者 | 生成时间 | SHA-256 | 当前状态 |', '| --- | --- | --- | --- | --- |');
  for (const file of outputs) {
    const generator = file.generator || [file.harnessId, file.taskId].filter(Boolean).join(' / ') || '—';
    const sha = file.sha256 ? codeSpan(file.sha256, 64) : '—';
    lines.push(
      `| ${tableCell(file.path, 300, true)} | ${tableCell(generator, 100)} | ${tableCell(
        file.generatedAt || '—',
        40,
      )} | ${sha} | ${tableCell(file.currentState || 'unknown', 20)} |`,
    );
  }
  lines.push('');
  return lines;
}

function renderExecutionItem(record) {
  const tag = [record.kind, record.status].filter(Boolean).join('/');
  const lines = [
    `### ${mdText(record.id || '—', 60)} · ${mdText(record.title || '', 120)}（${mdText(tag || '—', 40)}）`,
    '',
    `- 执行者：${mdText(record.executor || record.harnessId || '—', 80)} · 尝试 ${
      Number(record.attempts) || 0
    } 次 · 产物 ${Number(record.artifactCount) || 0} 个${record.artifactsTruncated ? '（列表已截断）' : ''}`,
    `- 时间：${mdText(record.startedAt || '—', 40)} → ${mdText(record.endedAt || '—', 40)}${
      Number.isFinite(Number(record.durationMs)) ? ` · ${Number(record.durationMs)} ms` : ''
    }`,
  ];
  if (record.error) lines.push(`- 错误：${mdText(record.error, 400)}`);
  if (record.reason) lines.push(`- 原因：${mdText(record.reason, 120)}`);
  if (record.reviewStatus && record.kind === 'task') {
    lines.push(`- 最终复核：${mdText(record.reviewStatus, 20)} · 修订 ${Number(record.revisions) || 0} 次`);
  }
  lines.push('');
  return lines;
}

function renderExecutionsSection(executions) {
  const lines = ['## 5. 执行与复核记录', ''];
  if (!executions.length) return lines.concat('- （没有记录到执行步骤）', '');
  for (const record of executions) lines.push(...renderExecutionItem(record));
  return lines;
}

function renderCriteriaLines(final) {
  const lines = [];
  for (const criterion of Array.isArray(final.criteria) ? final.criteria : []) {
    lines.push(
      `  - 准则 ${mdText(criterion.name, 120)}：${mdText(criterion.status, 20)}${
        criterion.reason ? ` · ${mdText(criterion.reason, 200)}` : ''
      }`,
    );
  }
  return lines;
}

function renderReviewIssueLines(final) {
  const lines = [];
  for (const issue of Array.isArray(final.issues) ? final.issues : []) {
    const label = issue.description || issue.title || issue.id || '';
    lines.push(
      `  - 问题 [${mdText(issue.severity || 'issue', 20)}] ${mdText(label, 300)}${
        issue.suggestion ? `：${mdText(issue.suggestion, 240)}` : ''
      }`,
    );
  }
  for (const item of Array.isArray(final.unverified) ? final.unverified : []) {
    lines.push(`  - 无法确认：${mdText(item, 200)}`);
  }
  return lines;
}

function renderReviewItem(record) {
  const final = record.finalReview || {};
  const reviewer = record.reviewer || final.reviewerId || '—';
  const revisions = (record.revisions || []).length ? mdText(record.revisions.join(', '), 120) : '—';
  return [
    `#### 任务 ${mdText(record.taskId || '?', 40)} · ${mdText(record.title || '', 120)}`,
    '',
    `- 执行者：${mdText(record.executor || '—', 80)} · 复核者：${mdText(reviewer, 80)}`,
    `- 策略：${mdText(record.policy || 'unknown', 40)} · 独立性：${
      record.independenceOk === true ? '已确认' : '未确认'
    }`,
    `- 修订次数：${Number(record.revisionCount) || 0}（历史：${revisions}）`,
    `- 最终复核：${mdText(final.status || 'UNREVIEWED', 20)}${
      final.reasonCode ? ` · ${mdText(final.reasonCode, 40)}` : ''
    }${final.reason ? ` · ${mdText(final.reason, 300)}` : ''}`,
    ...(final.summary ? [`- 复核摘要：${mdText(final.summary, 600)}`] : []),
    ...renderCriteriaLines(final),
    ...renderReviewIssueLines(final),
    '',
  ];
}

function renderReviewsSection(reviews) {
  const lines = ['### 复核明细', ''];
  if (!reviews.length) return lines.concat('- （没有任务图复核记录）', '');
  for (const record of reviews) lines.push(...renderReviewItem(record));
  return lines;
}

function renderLimitCitationLines(invalid) {
  const lines = ['### 无效 / 过期 / 未验证引用', ''];
  if (!invalid.length) return lines.concat('- （无）', '');
  for (const item of invalid) {
    const range = rangeText(item);
    const raw = item.raw || `[${item.type}:${item.id}${range ? `:${range}` : ''}]`;
    lines.push(
      `- ${mdText(raw, 120)} · ${mdText(item.status || 'invalid', 20)}${
        item.reason ? ` · ${mdText(item.reason, 300)}` : ''
      }`,
    );
  }
  return lines;
}

function renderLimitExternalLines(external) {
  const lines = ['', '### 未验证外部来源', ''];
  if (!external.length) return lines.concat('- （无）', '');
  for (const item of external) {
    lines.push(
      `- ${mdText(item.title || item.id, 120)}${
        item.url ? ` · ${mdText(item.url, 300)}` : ''
      } · ${mdText(item.status || 'unverified', 20)}${item.reason ? ` · ${mdText(item.reason, 200)}` : ''}`,
    );
  }
  return lines;
}

function renderTruncatedSection(truncated) {
  return [
    '',
    '### 截断情况',
    '',
    `- 任务图：${truncated.tasks ? '已截断' : '未截断'}`,
    `- 来源产物列表：${truncated.sources ? '已截断' : '未截断'}`,
    `- 任务 provenance：${truncated.provenance ? '已截断' : '未截断'}`,
    `- 材料正文：${truncated.materials ? '部分截断' : '未截断'}`,
    `- 最终结论/步骤正文：${truncated.conclusions ? '已截断' : '未截断'}`,
  ];
}

function renderUnknownsSection(unknowns) {
  const lines = ['', '### 未知项', ''];
  if (!unknowns.length) lines.push('- （无）');
  for (const item of unknowns) lines.push(`- ${mdText(item, 300)}`);
  return lines;
}

function renderLimitsSection(limits) {
  const invalid = Array.isArray(limits.invalidCitations) ? limits.invalidCitations : [];
  const external = Array.isArray(limits.unverifiedExternal) ? limits.unverifiedExternal : [];
  const unknowns = Array.isArray(limits.unknowns) ? limits.unknowns : [];
  return [
    '## 6. 限制与未知',
    '',
    ...renderLimitCitationLines(invalid),
    ...renderLimitExternalLines(external),
    ...renderTruncatedSection(limits.truncated || {}),
    ...renderUnknownsSection(unknowns),
    '',
  ];
}

/** 渲染给人看的 Markdown 溯源报告（provenance.md）。 */
export function renderProvenanceReport(report) {
  const data = report && typeof report === 'object' ? report : {};
  const overview = data.overview || {};
  const final = data.finalConclusion || {};
  const lines = [
    ...renderHeader(data, overview),
    ...renderOverviewSection(overview, final),
    ...renderVerifiedSection(Array.isArray(data.verifiedConclusions) ? data.verifiedConclusions : []),
    ...renderIssuesSection(Array.isArray(data.unresolvedIssues) ? data.unresolvedIssues : []),
    ...renderOutputsSection(Array.isArray(data.outputFiles) ? data.outputFiles : []),
    ...renderExecutionsSection(Array.isArray(data.executionRecords) ? data.executionRecords : []),
    ...renderReviewsSection(Array.isArray(data.reviewRecords) ? data.reviewRecords : []),
    ...renderLimitsSection(data.limits && typeof data.limits === 'object' ? data.limits : {}),
    '## 说明',
    '',
    '- 本报告不包含输入材料正文、环境变量值或绝对工作目录；文本已做凭据脱敏。',
    '- 引用与复核状态来自运行记录；缺失或无法确认的字段不会补猜为已验证。',
    '',
  ];
  return lines.join('\n');
}
