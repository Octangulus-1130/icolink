/**
 * 单文件 HTML 报告（P1-6 批次 3）。
 *
 * 目标：一次协作的结论/步骤/复核/产物/引用/用户决定可以离线分享。
 * 安全设计：
 * - 单文件、内联 CSS、零外部依赖、零脚本；HTML 内嵌 CSP meta 再兜一层；
 * - 所有动态文本先脱敏再 HTML 转义，属性同样转义；不拼接任何用户 HTML；
 * - 每段文本与条目数量都有硬上限，整份报告体积可控；
 * - 凭据、令牌与绝对路径（Windows/UNC/POSIX/MSYS/\\?\）默认隐藏，运行目录内产物
 *   显示相对路径，保留相对路径与 http(s) 外链。
 */

import { maskReportPath, maskReportText } from './path-redact.js';
import { stripKnowledgeBlocks } from './knowledge-filter.js';
import { normalizeCostMeasure, normalizeMeasure } from './budget.js';
import { buildRunGovernanceSummary } from './governance-summary.js';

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

const SECRET_SENTINEL_RE = /SECRET_[A-Za-z0-9_-]{2,}/gi;

function createReportContext(run) {
  const rawRoots = [run?.cwd, run?.workspace]
    .filter((item) => typeof item === 'string' && item.trim())
    .map((item) => item.trim());
  const roots = [...new Set(rawRoots)];
  const scrub = (value) => value.replace(SECRET_SENTINEL_RE, '[已隐藏:凭据]');
  const text = (value, max = 500) => {
    const masked = maskReportText(typeof value === 'string' ? value : String(value ?? ''), {
      max: max + 128,
      roots,
    });
    const cleaned = scrub(masked);
    return cleaned.length > max ? cleaned.slice(0, max) : cleaned;
  };
  const esc = (value, max = 500) =>
    text(value, max)
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  const clipWork = (value, limit) => {
    const source = stripKnowledgeBlocks(typeof value === 'string' ? value : String(value ?? ''));
    const safe = scrub(maskReportText(source, { max: limit + 64, roots }));
    if (source.length <= limit) return safe;
    return `${scrub(maskReportText(source, { max: limit, roots }))}…（已截断）`;
  };
  const displayPath = (value, root = run?.cwd || '') => maskReportPath(value, { roots, cwd: root });
  return { esc, clipWork, displayPath };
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

function tokensReportText(view) {
  if (!view || view.source === 'unknown' || view.value == null) return '未知';
  const tag = view.source === 'estimated' ? '（估算）' : '（实测）';
  return `${Math.round(Number(view.value)).toLocaleString('en-US')}${tag}`;
}

function costReportText(view) {
  if (!view || view.source === 'unknown' || view.value == null) return '未知（API 未返回计价）';
  const tag = view.source === 'estimated' ? '（估算）' : '（实测）';
  return `$${Number(view.value).toFixed(4)}${tag}`;
}

function taskReviewOf(task) {
  if (!task || typeof task !== 'object') return null;
  if (task.review && typeof task.review === 'object') return task.review;
  if (Array.isArray(task.reviews) && task.reviews.length) {
    return task.reviews[task.reviews.length - 1];
  }
  return null;
}

// eslint-disable-next-line complexity -- 摘要表逐项拼接，含用量三态行。
function renderSummary(run, ctx, governance = null) {
  const state = STATE_TEXT[String(run.state || '')] || String(run.state || '—');
  const outcome = run.outcome ? `（${ctx.esc(run.outcome, 20)}）` : '';
  const participants = (Array.isArray(run.harnessIds) ? run.harnessIds : [])
    .slice(0, 12)
    .map((id) => ctx.esc(id, 40))
    .join('、');
  const rows = [
    ['运行编号', `<code>${ctx.esc(run.id, 60)}</code>`],
    ['标题', ctx.esc(run.title || run.prompt || '协作记录', 200)],
    ['模式', ctx.esc(run.mode || '—', 20)],
    ['状态', `${ctx.esc(state, 20)}${outcome}`],
    ['项目', ctx.esc(run.projectId || '（未指定）', 40)],
    ['工作目录', `<code>${ctx.esc(ctx.displayPath(run.cwd), 300)}</code>`],
    ['创建', ctx.esc(run.createdAt || '—', 40)],
    ['结束', ctx.esc(run.endedAt || '—', 40)],
    ['参与者', participants || '—'],
    ['Token 用量', ctx.esc(tokensReportText(normalizeMeasure(run.budget?.tokens)), 80)],
    ['费用', ctx.esc(costReportText(normalizeCostMeasure(run.budget?.cost, run.budget?.tokens)), 80)],
  ];
  const template = governance?.template || null;
  if (
    template &&
    (template.workflowId ||
      template.workflowName ||
      template.workflowVersion ||
      run.workflowName ||
      run.workflowId)
  ) {
    const bits = [
      template.workflowName ? ctx.esc(template.workflowName, 80) : '',
      template.workflowVersion ? `v${ctx.esc(String(template.workflowVersion), 10)}` : '',
      template.workflowId ? `<code>${ctx.esc(template.workflowId, 40)}</code>` : '',
    ].filter(Boolean);
    rows.push(['工作流模板', bits.join(' ')]);
  }
  const dl = rows.map(([key, value]) => `<tr><th>${key}</th><td>${value}</td></tr>`).join('');
  const prompt = ctx.clipWork(run.prompt || '', 4000) || '（空）';
  const synthesis = run.synthesis?.output
    ? `<div class="block"><h3>汇总结论</h3><pre>${ctx.esc(ctx.clipWork(run.synthesis.output, 6000))}</pre></div>`
    : '';
  return `<section id="summary">
    <h2>摘要</h2>
    <table class="facts"><tbody>${dl}</tbody></table>
    <div class="block"><h3>指令</h3><pre>${ctx.esc(prompt)}</pre></div>
    ${synthesis}
    ${Array.isArray(run.failures) && run.failures.length ? renderFailures(run.failures, ctx) : ''}
  </section>`;
}

function renderFailures(failures, ctx) {
  const rows = failures
    .slice(0, 20)
    .map(
      (item) =>
        `<li>${ctx.esc(item.harnessId || '?', 40)} · ${ctx.esc(item.kind || item.state || '失败', 40)} · ${ctx.esc(
          item.reason || item.error || item.message || '',
          300,
        )}</li>`,
    )
    .join('');
  return `<div class="block"><h3>失败清单</h3><ul>${rows}</ul></div>`;
}

function renderSteps(run, ctx) {
  const steps = (Array.isArray(run.steps) ? run.steps : []).filter(
    (step) => step && !step.supersededBy && step.deliverable !== false,
  );
  if (!steps.length) return '<section id="steps"><h2>各步结论</h2><p>这次运行没有步骤记录。</p></section>';
  const blocks = steps.slice(0, 24).map((step) => {
    const state = STATE_TEXT[step.state] || step.state || '—';
    const role = step.role ? ` · ${ctx.esc(step.role, 20)}` : '';
    const harness = step.harnessId ? ` · ${ctx.esc(step.harnessId, 40)}` : '';
    const output = step.output
      ? `<pre>${ctx.esc(ctx.clipWork(step.output, 1800))}</pre>`
      : '<p class="muted">（没有展示正文）</p>';
    const failure = step.failure
      ? `<p class="muted">失败分类：${ctx.esc(step.failure.kind || '失败', 40)} · ${ctx.esc(step.failure.reason || '', 200)}</p>`
      : step.error
        ? `<p class="muted">错误：${ctx.esc(step.error, 300)}</p>`
        : '';
    return `<article class="step">
      <h3>${ctx.esc(step.name || step.harnessId || '步骤', 80)}${harness}${role}</h3>
      <p class="muted">状态：${ctx.esc(state, 20)}${step.taskId ? ` · 任务 ${ctx.esc(step.taskId, 40)}` : ''}</p>
      ${failure}${output}
    </article>`;
  });
  return `<section id="steps"><h2>各步结论</h2>${blocks.join('')}</section>`;
}

// eslint-disable-next-line complexity -- 复核区块固定遍历质量报告与任务复核多种兼容形状。
function renderReview(run, ctx) {
  const parts = [];
  const unverified = [];
  const quality = run.quality && typeof run.quality === 'object' ? run.quality : null;
  if (quality) {
    const bits = [
      `结论：${ctx.esc(quality.verdict || '—', 20)}`,
      quality.summary ? `摘要：${ctx.esc(quality.summary, 300)}` : '',
    ].filter(Boolean);
    parts.push(`<p>${bits.join(' · ')}</p>`);
    const checks = Array.isArray(quality.ruleChecks?.checks) ? quality.ruleChecks.checks : [];
    if (checks.length) {
      parts.push(
        `<h3>规则检查</h3><ul>${checks
          .slice(0, 40)
          .map(
            (check) =>
              `<li>[${ctx.esc(check.level || 'info', 20)}] ${ctx.esc(check.taskId || '', 40)} ${ctx.esc(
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
        `<p>模型评审：${ctx.esc(review.verdict || '—', 20)} · 分数 ${ctx.esc(
          review.score == null ? '未知' : review.score,
          20,
        )}</p>`,
      );
      const notes =
        typeof review.notes === 'string' ? [review.notes] : Array.isArray(review.notes) ? review.notes : [];
      for (const note of notes) {
        parts.push(`<p class="muted">${ctx.esc(note, 600)}</p>`);
      }
      if (review.actionable) {
        parts.push(`<p class="muted">建议：${ctx.esc(review.actionable, 600)}</p>`);
      }
      for (const contradiction of Array.isArray(review.contradictions) ? review.contradictions : []) {
        parts.push(`<p class="muted">矛盾：${ctx.esc(contradiction, 300)}</p>`);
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
          ? ctx.esc(issue, 300)
          : ctx.esc(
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
          ? ctx.esc(item, 300)
          : ctx.esc(
              [item?.status || 'UNVERIFIED', item?.name || '', item?.reason || '']
                .filter(Boolean)
                .join(' · '),
              400,
            ),
      );
    for (const item of Array.isArray(review.unverified) ? review.unverified : []) {
      unverified.push(`${ctx.esc(task.id || '任务', 40)} · ${ctx.esc(item, 400)}`);
    }
    const reviewer = review.reviewer || review.reviewerId || '';
    reviewed.push(`<article class="step">
      <h3>${ctx.esc(task.id || '任务', 40)} · ${ctx.esc(task.title || task.id || '', 120)}</h3>
      <p class="muted">复核：${ctx.esc(review.status || '—', 40)}${reviewer ? ` · 复核者 ${ctx.esc(reviewer, 60)}` : ''}${
        review.policy ? ` · 策略 ${ctx.esc(review.policy, 40)}` : ''
      }</p>
      ${review.summary ? `<p>${ctx.esc(review.summary, 600)}</p>` : ''}
      ${task.error ? `<p class="muted">任务错误：${ctx.esc(task.error, 400)}</p>` : ''}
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

function renderArtifacts(artifacts, ctx) {
  const list = Array.isArray(artifacts) ? artifacts.slice(0, 200) : [];
  if (!list.length) return '<section id="artifacts"><h2>产物清单</h2><p>这次运行没有登记产物。</p></section>';
  const rows = list
    .map((item) => {
      const name = ctx.esc(item.name || item.path || item.artifactId || '产物', 120);
      const shownPath = ctx.displayPath(item.path || '');
      const path = shownPath ? ` · <code>${ctx.esc(shownPath, 300)}</code>` : '';
      const meta = [
        formatBytes(item.size),
        item.mediaType ? ctx.esc(item.mediaType, 80) : '',
        item.taskId ? `任务 ${ctx.esc(item.taskId, 40)}` : '',
        item.sha256 ? `sha256 ${ctx.esc(String(item.sha256).slice(0, 16), 16)}…` : '',
      ]
        .filter(Boolean)
        .join(' · ');
      return `<li><strong>${name}</strong>${path}<br /><span class="muted">${meta}</span></li>`;
    })
    .join('');
  return `<section id="artifacts"><h2>产物清单</h2><ul class="artifacts">${rows}</ul></section>`;
}

function renderCitations(run, ctx) {
  const blocks = [];
  const citations = listOf(run.citations);
  if (citations.length) {
    blocks.push(
      `<h3>结论引用</h3><ul>${citations
        .slice(0, 40)
        .map((item) => {
          if (typeof item === 'string') return `<li>${ctx.esc(item, 300)}</li>`;
          const label = item.raw || item.marker || `[${item.type || 'source'}:${item.id || ''}]`;
          const bits = [
            ctx.esc(label, 200),
            item.type ? ctx.esc(item.type, 20) : '',
            item.path || item.source ? ctx.esc(ctx.displayPath(item.path || item.source), 300) : '',
            item.status ? ctx.esc(item.status, 20) : '',
            item.reason ? ctx.esc(item.reason, 200) : '',
            item.note ? ctx.esc(item.note, 300) : '',
            item.excerpt ? ctx.esc(item.excerpt, 240) : '',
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
          if (typeof item === 'string') return `<li>${ctx.esc(item, 300)}</li>`;
          const bits = [
            `${ctx.esc(item.type || 'task', 20)}:${ctx.esc(item.id || '', 60)}`,
            item.name ? ctx.esc(item.name, 80) : '',
            item.harnessId ? ctx.esc(item.harnessId, 40) : '',
            item.path ? ctx.esc(ctx.displayPath(item.path), 300) : '',
            item.url ? ctx.esc(item.url, 300) : '',
            item.status ? ctx.esc(item.status, 20) : '',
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
            `<li>${ctx.esc(item.id || '', 20)} · ${ctx.esc(item.name || item.path || '', 120)}${
              item.path ? ` · <code>${ctx.esc(ctx.displayPath(item.path), 300)}</code>` : ''
            }</li>`,
        )
        .join('')}</ul>`,
    );
  }
  if (!blocks.length) blocks.push('<p>没有记录引用来源。</p>');
  return `<section id="citations"><h2>引用来源</h2>${blocks.join('')}</section>`;
}

function renderDecision(run, ctx) {
  const bits = [];
  if (run.decisionGate?.pending === true)
    bits.push('<p>运行正停在用户决定闸门：等待用户决定（接受 / 需修改 / 拒绝）。</p>');
  const decision = run.userDecision;
  if (decision && DECISION_TEXT[decision.decision]) {
    bits.push(
      `<p>用户确认：<strong>${DECISION_TEXT[decision.decision]}</strong>${
        decision.at ? ` · ${ctx.esc(decision.at, 40)}` : ''
      }</p>`,
    );
    if (decision.note) bits.push(`<p>备注：${ctx.esc(decision.note, 200)}</p>`);
  } else {
    bits.push('<p>尚未记录用户确认（接受 / 需修改 / 拒绝）。</p>');
  }
  if (run.reworkRunId) {
    bits.push(`<p>返工运行：<code>${ctx.esc(run.reworkRunId, 40)}</code></p>`);
  }
  return `<section id="decision"><h2>用户决定</h2>${bits.join('')}</section>`;
}

function countPairsLine(counts, ctx) {
  const pairs = Object.entries(counts && typeof counts === 'object' ? counts : {})
    .filter(([, count]) => Number(count) > 0)
    .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
    .map(([key, count]) => `${ctx.esc(key, 30)} ${Number(count)}`);
  return pairs.length ? pairs.join(' · ') : '—';
}

function renderHandoff(governance, ctx) {
  const handoff = governance.handoff;
  const knowledge = handoff.knowledge;
  const board = handoff.board;
  const conflicts = Array.isArray(handoff.unresolvedConflicts) ? handoff.unresolvedConflicts : [];
  const entries = Array.isArray(handoff.entries) ? handoff.entries : [];
  const conflictCount = knowledge.byConflict || {};
  const rows = [
    ['知识条目', `${Number(knowledge.total || 0)} 条`],
    ['类型计数', countPairsLine(knowledge.byKind, ctx)],
    ['状态计数', countPairsLine(knowledge.byStatus, ctx)],
    [
      '冲突计数',
      `未决 ${Number(conflictCount.open || 0)} · 已解决 ${Number(conflictCount.resolved || 0)} · 无冲突 ${Number(
        conflictCount.none || 0,
      )} · 有争议 ${Number(conflictCount.disputed || 0)}`,
    ],
    ['黑板', board?.available ? `${Number(board.entries || 0)} 条` : '无记录'],
  ];
  const table = `<table class="facts"><tbody>${rows
    .map(([key, value]) => `<tr><th>${key}</th><td>${value}</td></tr>`)
    .join('')}</tbody></table>`;
  const conflictHtml = conflicts.length
    ? `<h3>未决冲突</h3><ul>${conflicts
        .map((item) => {
          const others =
            Array.isArray(item.conflictsWith) && item.conflictsWith.length
              ? `，与 ${ctx.esc(item.conflictsWith.join('、'), 120)}`
              : '';
          const mark = item.conflictState === 'open' ? '未决冲突' : '有争议';
          return `<li><code>${ctx.esc(item.id, 40)}</code> [${ctx.esc(item.kind, 24)}]（${mark}${others}）：${ctx.esc(
            item.excerpt || '',
            300,
          )}</li>`;
        })
        .join('')}</ul>`
    : '<p class="muted">没有未决冲突。</p>';
  const entryHtml = entries.length
    ? `<ul>${entries
        .map(
          (item) =>
            `<li><code>${ctx.esc(item.id, 40)}</code> [${ctx.esc(item.kind, 24)} · ${ctx.esc(
              item.status,
              24,
            )} · ${ctx.esc(item.verification, 20)} · 冲突 ${ctx.esc(item.conflictState, 20)}${
              item.sourceHarness ? ` · ${ctx.esc(item.sourceHarness, 40)}` : ''
            }]：${ctx.esc(item.excerpt || '', 300)}</li>`,
        )
        .join('')}</ul>`
    : '<p class="muted">没有知识条目摘要。</p>';
  const boardHtml =
    board?.available && Array.isArray(board.items) && board.items.length
      ? `<h3>黑板摘要</h3><ul>${board.items
          .map(
            (item) =>
              `<li>${ctx.esc(item.stepId || '—', 40)} · ${ctx.esc(item.name || item.harnessId || '黑板', 80)}${
                item.status ? ` · ${ctx.esc(item.status, 24)}` : ''
              }：${ctx.esc(item.excerpt || '', 300)}${item.problem ? `（${ctx.esc(item.problem, 80)}）` : ''}</li>`,
          )
          .join('')}</ul>`
      : board?.available
        ? `<p class="muted">黑板快照：${ctx.esc(board.textExcerpt || board.promptExcerpt || '（没有条目摘要）', 200)}</p>`
        : '';
  const empty =
    !entries.length && !board?.available ? '<p class="muted">这次运行没有知识或黑板记录。</p>' : '';
  return `<section id="handoff">
    <h2>交接摘要（黑板与知识）</h2>
    ${table}
    ${conflictHtml}
    <h3>交接条目摘要</h3>
    ${entryHtml}
    ${boardHtml}
    ${empty}
  </section>`;
}

function renderFindings(governance, ctx) {
  const findings = governance.findings;
  const counts = Object.entries(findings.counts || {})
    .map(([status, count]) => `${ctx.esc(status, 24)} ${Number(count)}`)
    .join(' · ');
  const items = Array.isArray(findings.items) ? findings.items : [];
  const list = items.length
    ? `<ul>${items
        .map((item) => {
          const decision = item.decision?.action ? ` · 人工决定 ${ctx.esc(item.decision.action, 20)}` : '';
          return `<li><code>${ctx.esc(item.id, 40)}</code> [${ctx.esc(item.severity, 12)}/${ctx.esc(
            item.category,
            24,
          )}] ${ctx.esc(item.status, 24)} · ${ctx.esc(item.taskId || '任务', 40)} ${ctx.esc(
            item.taskTitle || '',
            120,
          )}：${ctx.esc(item.description, 300)}${item.suggestion ? ` · 建议：${ctx.esc(item.suggestion, 200)}` : ''}${decision}</li>`;
        })
        .join('')}</ul>`
    : '<p class="muted">没有处于未解决 / 需人工 / 接受风险 / 豁免状态的 finding（未运行复核不代表已验证）。</p>';
  const truncated = findings.truncated ? '<p class="muted">清单已按条数上限截断。</p>' : '';
  return `<section id="findings">
    <h2>Finding 生命周期</h2>
    <p class="muted">finding 生命周期只读汇总（C3）：${counts || '暂无记录'}。</p>
    ${list}
    ${truncated}
  </section>`;
}

function renderConflicts(governance, ctx) {
  const conflicts = governance.conflicts;
  if (!conflicts.available && !conflicts.total && !conflicts.decisions.length) return '';
  const items = Array.isArray(conflicts.items) ? conflicts.items : [];
  const decisions = Array.isArray(conflicts.decisions) ? conflicts.decisions : [];
  const summary = `工作区隔离：${conflicts.workspaceIsolation === 'task' ? 'task' : 'shared'} · 冲突 ${Number(
    conflicts.total,
  )} 条 · 未解决 ${Number(conflicts.unresolved)} 条`;
  const itemHtml = items.length
    ? `<ul>${items
        .map(
          (item) =>
            `<li><code>${ctx.esc(item.path || '—', 200)}</code> · 任务 ${ctx.esc(item.taskId || '—', 40)}${
              item.otherTaskId ? ` ↔ ${ctx.esc(item.otherTaskId, 40)}` : ''
            } · 原因 ${ctx.esc(item.reason, 40)} · ${item.resolved ? '已处理' : '未解决'}</li>`,
        )
        .join('')}</ul>`
    : '<p class="muted">没有登记合并冲突。</p>';
  const decisionHtml = decisions.length
    ? `<h3>人工决定</h3><ul>${decisions
        .map(
          (item) =>
            `<li>${ctx.esc(item.action, 40)} · <code>${ctx.esc(item.path || '—', 200)}</code> · 任务 ${ctx.esc(
              item.taskId || '—',
              40,
            )}${item.applied ? ' · 已应用' : ''}${item.note ? `：${ctx.esc(item.note, 200)}` : ''}</li>`,
        )
        .join('')}</ul>`
    : '';
  const needsHuman = conflicts.needsHuman
    ? '<p><strong>需要人工处理</strong>：仍有未解决冲突或任务被标记 needsHuman。</p>'
    : '';
  return `<section id="conflicts">
    <h2>合并冲突</h2>
    <p class="muted">${summary}</p>
    ${needsHuman}
    ${itemHtml}
    ${decisionHtml}
  </section>`;
}

// eslint-disable-next-line complexity -- 只读校准摘要按两种来源拼一句统计，集中便于核对字段。
function renderCalibration(governance, ctx) {
  const calibration = governance.calibration;
  const exploration = calibration.exploration || {};
  const cost = calibration.cost || {};
  const holdout = calibration.holdout || {};
  const pct = (value) =>
    value === null || value === undefined ? '未知' : `${(Number(value) * 100).toFixed(1)}%`;
  let detail;
  if (calibration.basis === 'calibration' && calibration.samples) {
    const samples = calibration.samples;
    const conf = samples.confidenceCounts || {};
    detail = [
      `只读校准摘要：Harness ${Number(samples.harnesses || 0)} 个（有样本 ${Number(
        samples.harnessesWithSamples || 0,
      )}，未知 ${Number(samples.harnessesUnknown || 0)}）`,
      `置信档 稳定 ${Number(conf.stable || 0)} / 初步 ${Number(conf.preliminary || 0)} / 不足 ${Number(
        conf.insufficient || 0,
      )}`,
      `探索派活 ${Number(exploration.explorationCount || 0)}/${Number(exploration.totalAssignments || 0)}（${pct(
        exploration.explorationRatio,
      )}，配置 ${exploration.configuredRate ?? '未知'}）`,
      `trial 留出 ${Number(holdout.trialCount || 0)} 次（${holdout.available ? '已具备' : '无'}）`,
      `费用未知 ${Number(cost.unknown || 0)}/${Number(cost.observations || 0)}（${pct(cost.unknownRate)}）`,
    ].join('；');
  } else {
    detail = [
      `本次运行：${governance.template.kind === 'trial' ? 'trial 留出运行' : '正式运行'}`,
      `探索派活 ${Number(exploration.explorationCount || 0)}/${Number(exploration.totalAssignments || 0)}`,
      `费用未知 ${Number(cost.unknown || 0)}/${Number(cost.observations || 0)}（${pct(cost.unknownRate)}）`,
    ].join('；');
  }
  const notes = (Array.isArray(calibration.notes) ? calibration.notes : [])
    .map((note) => `<p class="muted">${ctx.esc(note, 300)}</p>`)
    .join('');
  return `<section id="calibration">
    <h2>校准与评估（只读）</h2>
    <p class="muted">只读口径：${ctx.esc(calibration.note || '', 300)}</p>
    <p>${ctx.esc(detail, 600)}</p>
    ${notes}
  </section>`;
}

export function renderRunHtmlReport({
  run,
  artifacts = [],
  knowledge = [],
  board = null,
  calibration = null,
  exportedAt = new Date().toISOString(),
} = {}) {
  if (!run || typeof run !== 'object') throw new Error('缺少运行记录');
  const ctx = createReportContext(run);
  const governance = buildRunGovernanceSummary({ run, knowledge, board, calibration });
  const title = ctx.esc(run.title || run.prompt || '协作报告', 160);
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
    renderSummary(run, ctx, governance) +
    renderSteps(run, ctx) +
    renderReview(run, ctx) +
    renderHandoff(governance, ctx) +
    renderFindings(governance, ctx) +
    renderConflicts(governance, ctx) +
    renderCalibration(governance, ctx) +
    renderArtifacts(artifacts, ctx) +
    renderCitations(run, ctx) +
    renderDecision(run, ctx);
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
  <p class="muted">icolink 单文件离线报告 · 导出时间 ${ctx.esc(exportedAt, 40)}</p>
</header>
${body}
<footer>本报告默认已脱敏（凭据、令牌与绝对路径已隐藏，相对路径与 http(s) 外链除外）；所有文本按纯文本转义展示，不包含脚本与外部资源。未运行复核或未验证项不代表已验证。</footer>
</main>
</body>
</html>
`;
}

export function reportFileName(runId) {
  const safe = String(runId || '').replace(/[^A-Za-z0-9_-]/g, '');
  return `report-${safe || 'run'}.html`;
}
