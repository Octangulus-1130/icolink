/**
 * 单文件 HTML 报告（P1-6 批次 3）。
 *
 * 目标：一次协作的结论/步骤/复核/产物/引用/用户决定可以离线分享。
 * 安全设计：
 * - 单文件、内联 CSS、零外部依赖、零脚本；HTML 内嵌 CSP meta 再兜一层；
 * - 所有动态文本先脱敏再 HTML 转义，属性同样转义；不拼接任何用户 HTML；
 * - 每段文本与条目数量都有硬上限，整份报告体积可控；
 * - 默认不包含原始输出、密钥、本机凭据与完整绝对路径之外的敏感内容。
 */

import os from 'node:os';
import path from 'node:path';

import { redactBoundedText } from './redact-value.js';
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

function clean(value, max = 500) {
  return redactBoundedText(typeof value === 'string' ? value : String(value ?? ''), max);
}

function esc(value, max = 500) {
  return clean(value, max)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function clipWork(value, limit) {
  const source = stripKnowledgeBlocks(typeof value === 'string' ? value : String(value ?? ''));
  const safe = redactBoundedText(source, limit + 64);
  if (source.length <= limit) return safe;
  return `${redactBoundedText(source, limit)}…（已截断）`;
}

function formatBytes(value) {
  const size = Number(value);
  if (!Number.isFinite(size) || size < 0) return '—';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function listOf(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object' && Array.isArray(value.items)) return value.items;
  return [];
}

/** 默认报告不直接暴露用户主目录绝对前缀；运行目录内的产物尽量显示相对路径。 */
function displayPath(value, root = '') {
  const raw = typeof value === 'string' ? value : '';
  if (!raw) return '';
  let out = raw;
  if (root) {
    try {
      const rel = path.relative(root, raw);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) out = rel;
    } catch {
      /* 保留原值，后面仍会脱敏转义 */
    }
  }
  const home = os.homedir();
  if (home) {
    const lower = out.toLowerCase();
    const homeLower = home.toLowerCase();
    if (out === home) out = '~';
    else if (lower.startsWith(homeLower + path.sep) || lower.startsWith(`${homeLower}/`)) {
      out = `~${out.slice(home.length)}`;
    }
  }
  return out;
}

function taskReviewOf(task) {
  if (!task || typeof task !== 'object') return null;
  if (task.review && typeof task.review === 'object') return task.review;
  if (Array.isArray(task.reviews) && task.reviews.length) {
    return task.reviews[task.reviews.length - 1];
  }
  return null;
}

function renderSummary(run) {
  const state = STATE_TEXT[String(run.state || '')] || String(run.state || '—');
  const outcome = run.outcome ? `（${esc(run.outcome, 20)}）` : '';
  const participants = (Array.isArray(run.harnessIds) ? run.harnessIds : [])
    .slice(0, 12)
    .map((id) => esc(id, 40))
    .join('、');
  const rows = [
    ['运行编号', `<code>${esc(run.id, 60)}</code>`],
    ['标题', esc(run.title || run.prompt || '协作记录', 200)],
    ['模式', esc(run.mode || '—', 20)],
    ['状态', `${esc(state, 20)}${outcome}`],
    ['项目', esc(run.projectId || '（未指定）', 40)],
    ['工作目录', `<code>${esc(displayPath(run.cwd), 300)}</code>`],
    ['创建', esc(run.createdAt || '—', 40)],
    ['结束', esc(run.endedAt || '—', 40)],
    ['参与者', participants || '—'],
  ];
  if (run.workflowName || run.workflowId) {
    rows.push([
      '工作流',
      `${esc(run.workflowName || '', 80)} ${run.workflowId ? `<code>${esc(run.workflowId, 40)}</code>` : ''}`.trim(),
    ]);
  }
  const dl = rows.map(([key, value]) => `<tr><th>${key}</th><td>${value}</td></tr>`).join('');
  const prompt = clipWork(run.prompt || '', 4000) || '（空）';
  const synthesis = run.synthesis?.output
    ? `<div class="block"><h3>汇总结论</h3><pre>${esc(clipWork(run.synthesis.output, 6000))}</pre></div>`
    : '';
  return `<section id="summary">
    <h2>摘要</h2>
    <table class="facts"><tbody>${dl}</tbody></table>
    <div class="block"><h3>指令</h3><pre>${esc(prompt)}</pre></div>
    ${synthesis}
    ${Array.isArray(run.failures) && run.failures.length ? renderFailures(run.failures) : ''}
  </section>`;
}

function renderFailures(failures) {
  const rows = failures
    .slice(0, 20)
    .map(
      (item) =>
        `<li>${esc(item.harnessId || '?', 40)} · ${esc(item.kind || item.state || '失败', 40)} · ${esc(
          item.reason || item.error || item.message || '',
          300,
        )}</li>`,
    )
    .join('');
  return `<div class="block"><h3>失败清单</h3><ul>${rows}</ul></div>`;
}

function renderSteps(run) {
  const steps = (Array.isArray(run.steps) ? run.steps : []).filter(
    (step) => step && !step.supersededBy && step.deliverable !== false,
  );
  if (!steps.length) return '<section id="steps"><h2>各步结论</h2><p>这次运行没有步骤记录。</p></section>';
  const blocks = steps.slice(0, 24).map((step) => {
    const state = STATE_TEXT[step.state] || step.state || '—';
    const role = step.role ? ` · ${esc(step.role, 20)}` : '';
    const harness = step.harnessId ? ` · ${esc(step.harnessId, 40)}` : '';
    const output = step.output
      ? `<pre>${esc(clipWork(step.output, 1800))}</pre>`
      : '<p class="muted">（没有展示正文）</p>';
    const failure = step.failure
      ? `<p class="muted">失败分类：${esc(step.failure.kind || '失败', 40)} · ${esc(step.failure.reason || '', 200)}</p>`
      : step.error
        ? `<p class="muted">错误：${esc(step.error, 300)}</p>`
        : '';
    return `<article class="step">
      <h3>${esc(step.name || step.harnessId || '步骤', 80)}${harness}${role}</h3>
      <p class="muted">状态：${esc(state, 20)}${step.taskId ? ` · 任务 ${esc(step.taskId, 40)}` : ''}</p>
      ${failure}${output}
    </article>`;
  });
  return `<section id="steps"><h2>各步结论</h2>${blocks.join('')}</section>`;
}

// eslint-disable-next-line complexity -- 复核区块固定遍历质量报告与任务复核多种兼容形状。
function renderReview(run) {
  const parts = [];
  const unverified = [];
  const quality = run.quality && typeof run.quality === 'object' ? run.quality : null;
  if (quality) {
    const bits = [
      `结论：${esc(quality.verdict || '—', 20)}`,
      quality.summary ? `摘要：${esc(quality.summary, 300)}` : '',
    ].filter(Boolean);
    parts.push(`<p>${bits.join(' · ')}</p>`);
    const checks = Array.isArray(quality.ruleChecks?.checks) ? quality.ruleChecks.checks : [];
    if (checks.length) {
      parts.push(
        `<h3>规则检查</h3><ul>${checks
          .slice(0, 40)
          .map(
            (check) =>
              `<li>[${esc(check.level || 'info', 20)}] ${esc(check.taskId || '', 40)} ${esc(
                check.detail || check.id || '',
                400,
              )}</li>`,
          )
          .join('')}</ul>`,
      );
    }
    if (quality.modelReview) {
      const review = quality.modelReview;
      parts.push(
        `<p>模型评审：${esc(review.verdict || '—', 20)} · 分数 ${esc(
          review.score == null ? '未知' : review.score,
          20,
        )}</p>`,
      );
      const notes =
        typeof review.notes === 'string' ? [review.notes] : Array.isArray(review.notes) ? review.notes : [];
      for (const note of notes) {
        parts.push(`<p class="muted">${esc(note, 600)}</p>`);
      }
      if (review.actionable) {
        parts.push(`<p class="muted">建议：${esc(review.actionable, 600)}</p>`);
      }
      for (const contradiction of Array.isArray(review.contradictions) ? review.contradictions : []) {
        parts.push(`<p class="muted">矛盾：${esc(contradiction, 300)}</p>`);
      }
    }
  }
  const tasks = Array.isArray(run.graph?.tasks) ? run.graph.tasks : [];
  const reviewed = [];
  for (const task of tasks.slice(0, 40)) {
    const review = taskReviewOf(task);
    if (!review) continue;
    const issues = (Array.isArray(review.issues) ? review.issues : [])
      .slice(0, 20)
      .map((issue) =>
        typeof issue === 'string'
          ? esc(issue, 300)
          : esc(
              [
                issue?.severity ? `[${issue.severity}]` : '',
                issue?.description || issue?.title || issue?.id || '',
                issue?.suggestion || '',
              ]
                .filter(Boolean)
                .join(' · '),
              400,
            ),
      );
    const criteria = (Array.isArray(review.criteria) ? review.criteria : [])
      .slice(0, 20)
      .map((item) =>
        typeof item === 'string'
          ? esc(item, 300)
          : esc(
              [item?.status || 'UNVERIFIED', item?.name || '', item?.reason || '']
                .filter(Boolean)
                .join(' · '),
              400,
            ),
      );
    for (const item of Array.isArray(review.unverified) ? review.unverified : []) {
      unverified.push(`${esc(task.id || '任务', 40)} · ${esc(item, 400)}`);
    }
    const reviewer = review.reviewer || review.reviewerId || '';
    reviewed.push(`<article class="step">
      <h3>${esc(task.id || '任务', 40)} · ${esc(task.title || task.id || '', 120)}</h3>
      <p class="muted">复核：${esc(review.status || '—', 40)}${reviewer ? ` · 复核者 ${esc(reviewer, 60)}` : ''}${
        review.policy ? ` · 策略 ${esc(review.policy, 40)}` : ''
      }</p>
      ${review.summary ? `<p>${esc(review.summary, 600)}</p>` : ''}
      ${task.error ? `<p class="muted">任务错误：${esc(task.error, 400)}</p>` : ''}
      ${criteria.length ? `<ul>${criteria.map((line) => `<li>${line}</li>`).join('')}</ul>` : ''}
      ${issues.length ? `<ul>${issues.map((line) => `<li>${line}</li>`).join('')}</ul>` : ''}
    </article>`);
  }
  if (!parts.length && !reviewed.length) {
    parts.push('<p>这次运行没有记录复核结果（未运行复核不代表已验证）。</p>');
  }
  const unverifiedHtml = unverified.length
    ? `<ul>${unverified
        .slice(0, 40)
        .map((line) => `<li>${line}</li>`)
        .join('')}</ul>`
    : '<p class="muted">没有记录明确的未验证项（未运行复核不代表已验证）。</p>';
  return `<section id="review">
    <h2>复核结果与未验证项</h2>
    ${parts.join('')}
    ${reviewed.join('')}
    <h3>未验证项</h3>
    ${unverifiedHtml}
  </section>`;
}

function renderArtifacts(artifacts, runCwd = '') {
  const list = Array.isArray(artifacts) ? artifacts.slice(0, 200) : [];
  if (!list.length) return '<section id="artifacts"><h2>产物清单</h2><p>这次运行没有登记产物。</p></section>';
  const rows = list
    .map((item) => {
      const name = esc(item.name || item.path || item.artifactId || '产物', 120);
      const shownPath = displayPath(item.path || '', runCwd);
      const path = shownPath ? ` · <code>${esc(shownPath, 300)}</code>` : '';
      const meta = [
        formatBytes(item.size),
        item.mediaType ? esc(item.mediaType, 80) : '',
        item.taskId ? `任务 ${esc(item.taskId, 40)}` : '',
        item.sha256 ? `sha256 ${esc(String(item.sha256).slice(0, 16), 16)}…` : '',
      ]
        .filter(Boolean)
        .join(' · ');
      return `<li><strong>${name}</strong>${path}<br /><span class="muted">${meta}</span></li>`;
    })
    .join('');
  return `<section id="artifacts"><h2>产物清单</h2><ul class="artifacts">${rows}</ul></section>`;
}

function renderCitations(run) {
  const blocks = [];
  const runCwd = typeof run.cwd === 'string' ? run.cwd : '';
  const citations = listOf(run.citations);
  if (citations.length) {
    blocks.push(
      `<h3>结论引用</h3><ul>${citations
        .slice(0, 40)
        .map((item) => {
          if (typeof item === 'string') return `<li>${esc(item, 300)}</li>`;
          const label = item.raw || item.marker || `[${item.type || 'source'}:${item.id || ''}]`;
          const bits = [
            esc(label, 200),
            item.type ? esc(item.type, 20) : '',
            item.path || item.source ? esc(displayPath(item.path || item.source, runCwd), 300) : '',
            item.status ? esc(item.status, 20) : '',
            item.reason ? esc(item.reason, 200) : '',
            item.note ? esc(item.note, 300) : '',
            item.excerpt ? esc(item.excerpt, 240) : '',
          ].filter(Boolean);
          return `<li>${bits.join(' · ')}</li>`;
        })
        .join('')}</ul>`,
    );
  }
  const sources = Array.isArray(run.sources) ? run.sources : [];
  if (sources.length) {
    blocks.push(
      `<h3>来源索引</h3><ul>${sources
        .slice(0, 16)
        .map((item) => {
          if (typeof item === 'string') return `<li>${esc(item, 300)}</li>`;
          const bits = [
            `${esc(item.type || 'task', 20)}:${esc(item.id || '', 60)}`,
            item.name ? esc(item.name, 80) : '',
            item.harnessId ? esc(item.harnessId, 40) : '',
            item.path ? esc(displayPath(item.path, runCwd), 300) : '',
            item.url ? esc(item.url, 300) : '',
            item.status ? esc(item.status, 20) : '',
          ].filter(Boolean);
          return `<li>${bits.join(' · ')}</li>`;
        })
        .join('')}</ul>`,
    );
  }
  const materials = Array.isArray(run.materials) ? run.materials : [];
  if (materials.length) {
    blocks.push(
      `<h3>输入材料</h3><ul>${materials
        .slice(0, 12)
        .map(
          (item) =>
            `<li>${esc(item.id || '', 20)} · ${esc(item.name || item.path || '', 120)}${
              item.path ? ` · <code>${esc(displayPath(item.path, runCwd), 300)}</code>` : ''
            }</li>`,
        )
        .join('')}</ul>`,
    );
  }
  if (!blocks.length) blocks.push('<p>没有记录引用来源。</p>');
  return `<section id="citations"><h2>引用来源</h2>${blocks.join('')}</section>`;
}

function renderDecision(run) {
  const bits = [];
  if (run.decisionGate?.pending === true)
    bits.push('<p>运行正停在用户决定闸门：等待用户决定（接受 / 需修改 / 拒绝）。</p>');
  const decision = run.userDecision;
  if (decision && DECISION_TEXT[decision.decision]) {
    bits.push(
      `<p>用户确认：<strong>${DECISION_TEXT[decision.decision]}</strong>${
        decision.at ? ` · ${esc(decision.at, 40)}` : ''
      }</p>`,
    );
    if (decision.note) bits.push(`<p>备注：${esc(decision.note, 200)}</p>`);
  } else {
    bits.push('<p>尚未记录用户确认（接受 / 需修改 / 拒绝）。</p>');
  }
  if (run.reworkRunId) {
    bits.push(`<p>返工运行：<code>${esc(run.reworkRunId, 40)}</code></p>`);
  }
  return `<section id="decision"><h2>用户决定</h2>${bits.join('')}</section>`;
}

export function renderRunHtmlReport({ run, artifacts = [], exportedAt = new Date().toISOString() } = {}) {
  if (!run || typeof run !== 'object') throw new Error('缺少运行记录');
  const title = esc(run.title || run.prompt || '协作报告', 160);
  const css = `
    :root { color-scheme: light; }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 28px; font: 14px/1.65 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; color: #1f2328; background: #f6f8fa; }
    main { max-width: 980px; margin: 0 auto; background: #fff; border: 1px solid #d0d7de; border-radius: 10px; padding: 28px 32px; }
    h1 { margin: 0 0 6px; font-size: 24px; }
    h2 { margin: 30px 0 10px; padding-bottom: 6px; border-bottom: 1px solid #d0d7de; font-size: 18px; }
    h3 { margin: 18px 0 6px; font-size: 15px; }
    .muted { color: #57606a; }
    pre { white-space: pre-wrap; word-break: break-word; background: #f6f8fa; border: 1px solid #e1e4e8; border-radius: 6px; padding: 10px 12px; margin: 8px 0; font: 13px/1.55 ui-monospace, Consolas, monospace; }
    code { font-family: ui-monospace, Consolas, monospace; font-size: 12.5px; background: #f6f8fa; padding: 1px 4px; border-radius: 4px; word-break: break-all; }
    table { border-collapse: collapse; width: 100%; }
    .facts th { text-align: left; width: 110px; color: #57606a; font-weight: 500; padding: 4px 8px 4px 0; vertical-align: top; }
    .facts td { padding: 4px 0; word-break: break-word; }
    .step { border: 1px solid #e1e4e8; border-radius: 8px; padding: 10px 14px; margin: 10px 0; }
    .block { margin: 12px 0; }
    ul { margin: 6px 0; padding-left: 22px; }
    footer { margin-top: 28px; color: #57606a; font-size: 12px; }
  `;
  const body =
    renderSummary(run) +
    renderSteps(run) +
    renderReview(run) +
    renderArtifacts(artifacts, typeof run.cwd === 'string' ? run.cwd : '') +
    renderCitations(run) +
    renderDecision(run);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>icolink 报告 · ${title}</title>
<style>${css}</style>
</head>
<body>
<main>
<header>
  <h1>${title}</h1>
  <p class="muted">icolink 单文件离线报告 · 导出时间 ${esc(exportedAt, 40)}</p>
</header>
${body}
<footer>本报告默认已脱敏（凭据、令牌已隐藏）；所有文本按纯文本转义展示，不包含脚本与外部资源。未运行复核或未验证项不代表已验证。</footer>
</main>
</body>
</html>
`;
}

export function reportFileName(runId) {
  const safe = String(runId || '').replace(/[^A-Za-z0-9_-]/g, '');
  return `report-${safe || 'run'}.html`;
}
