/* icolink · Harness 评分卡控制器
   只读展示：拉取 /api/harness-scores 与解释接口，渲染卡片、维度条、筛选与解释抽屉。
   所有节点用 textContent/createElement 构建；响应本来就不含正文/路径。 */

import { t } from '../../i18n.js';
import { elem } from '../dom.js';

const DIM_KEYS = ['reliability', 'quality', 'review', 'efficiency', 'stability', 'collaboration'];
const DIM_LABELS = {
  reliability: '完成可靠性',
  quality: '产出质量',
  review: '复核通过率',
  efficiency: '效率',
  stability: '稳定性',
  collaboration: '协作行为',
};
const CONFIDENCE_TEXT = {
  stable: '较稳定',
  preliminary: '初步',
  insufficient: '样本不足',
};
const RESULT_TEXT = {
  ok: '完成',
  failed: '失败',
  needs_human: '需人工',
  blocked: '阻断',
  cancelled: '已取消',
  skipped: '跳过',
  budget_truncated: '预算截断',
  env_excluded: '环境/额度排除',
};

function pct(value) {
  return value == null ? t('未知') : `${(Number(value) * 100).toFixed(1)}%`;
}

function scoreText(value) {
  return value == null ? t('暂无数据（样本不足）') : Number(value).toFixed(1);
}

function confidenceText(value) {
  return t(CONFIDENCE_TEXT[value] || '样本不足');
}

/** 服务端说明句带数字时按模板翻译；未收录的原样 t() 回退。 */
function noteText(note) {
  const text = String(note || '');
  const rules = [
    [
      /^试运行已排除 (\d+) 次，不计入正式评分。$/,
      (m) => t('试运行已排除 {n} 次，不计入正式评分。', { n: m[1] }),
    ],
    [
      /^预算截断 (\d+) 项未计为 Harness 失败。$/,
      (m) => t('预算截断 {n} 项未计为 Harness 失败。', { n: m[1] }),
    ],
    [
      /^环境\/额度事件 (\d+) 次未计入失败分母。$/,
      (m) => t('环境/额度事件 {n} 次未计入失败分母。', { n: m[1] }),
    ],
    [/^用户取消 (\d+) 项未计入完成率分母。$/, (m) => t('用户取消 {n} 项未计入完成率分母。', { n: m[1] })],
    [
      /^BLOCKED（上游失败连带）(\d+) 项未计为自身失败。$/,
      (m) => t('BLOCKED（上游失败连带）{n} 项未计为自身失败。', { n: m[1] }),
    ],
    [/^未复核 (\d+) 项，未计入复核通过率。$/, (m) => t('未复核 {n} 项，未计入复核通过率。', { n: m[1] })],
    [
      /^旧记录 (\d+) 条缺少新字段，按未知\/未标注处理。$/,
      (m) => t('旧记录 {n} 条缺少新字段，按未知/未标注处理。', { n: m[1] }),
    ],
    [
      /^试运行 (\d+) 次单独列示，不参与正式评分。$/,
      (m) => t('试运行 {n} 次单独列示，不参与正式评分。', { n: m[1] }),
    ],
    [
      /^历史记录读取不完整（(.*)），本次只统计可读到的运行。$/,
      (m) => t('历史记录读取不完整（{reason}），本次只统计可读到的运行。', { reason: m[1] }),
    ],
  ];
  for (const [pattern, render] of rules) {
    const match = pattern.exec(text);
    if (match) return render(match);
  }
  return t(text);
}

function scoreQuery(ui) {
  const query = new URLSearchParams();
  const days = ui.scoresDays?.value || '30';
  query.set('days', days);
  if (ui.scoresType?.value) query.set('taskType', ui.scoresType.value);
  if (ui.scoresRole?.value) query.set('role', ui.scoresRole.value);
  if (ui.scoresMode?.value) query.set('mode', ui.scoresMode.value);
  query.set('source', 'auto');
  return query;
}

export function createScoresController(ctx) {
  const local = { ...ctx, scoresSeq: 0, scoresData: null, explainSeq: 0 };
  return {
    open: () => loadScores(local),
    bind: () => bind(local),
  };
}

function buildCard(ctx, card) {
  const { harnessLabel } = ctx;
  const wrap = elem('section', 'score-card');
  wrap.dataset.harness = card.harnessId;
  const head = elem('div', 'score-head');
  const title = elem('div', 'score-title');
  title.append(
    elem('strong', 'score-name', harnessLabel ? harnessLabel(card.harnessId) : card.harnessId),
    elem(
      'span',
      `score-confidence score-conf-${card.confidence || 'insufficient'}`,
      confidenceText(card.confidence),
    ),
  );
  if (card.fallbackFrom) {
    title.append(elem('span', 'score-fallback', t('回退自 {bucket}', { bucket: card.fallbackFrom })));
  }
  const numbers = elem('div', 'score-numbers');
  numbers.append(
    elem('span', 'score-main', scoreText(card.score)),
    elem(
      'span',
      'score-sub',
      card.scoreLower == null
        ? t('下界 未知')
        : t('下界 {lower} · 区间 {lower}–{upper}', {
            lower: Number(card.scoreLower).toFixed(1),
            upper: Number(card.scoreUpper).toFixed(1),
          }),
    ),
  );
  const explainBtn = elem('button', 'btn btn-quiet btn-sm score-explain-btn', t('解释'));
  explainBtn.type = 'button';
  explainBtn.dataset.harness = card.harnessId;
  head.append(title, numbers, explainBtn);
  wrap.append(head);

  const meta = elem('div', 'score-meta');
  meta.append(
    elem('span', '', t('样本 {n} · 有效 {eff}', { n: card.nTotal ?? 0, eff: card.nEff ?? 0 })),
    elem('span', '', t('维度覆盖率 {p}', { p: pct(card.coverage) })),
  );
  wrap.append(meta);
  const checker = card.checkerReference;
  if (checker) {
    wrap.append(
      elem(
        'p',
        'hint score-checker-ref',
        checker.unknown
          ? t('checker 参考：样本不足或旧记录未知（不参与排序）')
          : t(
              'checker 参考：复核任务 {reviewed} · 通过 {passed} · 有效 finding {effective} · 漏检事件 {missed}（不参与排序）',
              {
                reviewed: checker.reviewedTasks ?? 0,
                passed: checker.passedTasks ?? 0,
                effective: checker.effectiveFindings == null ? t('未知') : checker.effectiveFindings,
                missed: checker.missedEvents == null ? t('未知') : checker.missedEvents,
              },
            ),
      ),
    );
  }

  const dims = elem('div', 'score-dims');
  for (const key of DIM_KEYS) {
    const dim = card.dims?.[key] || { score: null };
    const row = elem('div', 'score-dim');
    row.dataset.dim = key;
    const label = elem('span', 'score-dim-label', t(DIM_LABELS[key]));
    const bar = elem('span', 'score-dim-bar');
    const fill = elem('span', 'score-dim-fill');
    const hasScore = dim.score != null;
    if (hasScore) fill.style.width = `${Math.max(0, Math.min(100, Number(dim.score) * 100))}%`;
    else row.classList.add('is-unknown');
    bar.append(fill);
    const value = elem(
      'span',
      'score-dim-value',
      hasScore
        ? `${pct(dim.score)}${Array.isArray(dim.ci) ? ` (${pct(dim.ci[0])}–${pct(dim.ci[1])})` : ''}`
        : t('未知'),
    );
    row.append(label, bar, value);
    dims.append(row);
  }
  wrap.append(dims);

  if (Array.isArray(card.trend) && card.trend.length) {
    const trend = elem('div', 'score-trend');
    trend.append(
      elem(
        'span',
        'score-trend-label',
        `${t('近期趋势')}：${card.trend
          .map((item) => `${item.week} ${Number(item.score).toFixed(1)}`)
          .join(' · ')}`,
      ),
    );
    wrap.append(trend);
  }
  const notes = Array.isArray(card.coverageNotes) ? card.coverageNotes : [];
  if (notes.length) {
    const list = elem('ul', 'score-notes');
    for (const note of notes) list.append(elem('li', '', noteText(note)));
    wrap.append(list);
  }
  return wrap;
}

function renderScores(ctx, scores) {
  const { ui } = ctx;
  ctx.scoresData = scores;
  if (!scores) return;
  const select = ui.scoresType;
  if (select) {
    const current = select.value;
    const types = scores.facets?.taskTypes || [];
    const options = [new Option(t('全部类型'), '')];
    for (const type of types) {
      options.push(new Option(t(type) || type, type));
    }
    select.replaceChildren(...options);
    select.value = types.includes(current) ? current : '';
  }
  ui.scoresNote.textContent = t(
    '诚实口径：未知不估算、小样本仅参考；评分默认以可信下界低权重辅助派活（assist），可在 设置 → 运行与执行 → 评分与派活 切换为仅展示（off）。聚合账本只存本机计数、不含正文，重置聚合账本留待后续批次。',
  );
  if (scores.disabled) {
    ui.scoresBody.replaceChildren(elem('p', 'hint', t('评分展示已关闭（设置 → empiricalScoring）。')));
    ui.scoresExplain.hidden = true;
    return;
  }
  const cards = Array.isArray(scores.harnesses) ? scores.harnesses : [];
  if (!cards.length) {
    ui.scoresBody.replaceChildren(elem('p', 'hint scores-empty', t('暂无数据（样本不足）')));
  } else {
    const list = elem('div', 'score-cards');
    for (const card of cards) list.append(buildCard(ctx, card));
    ui.scoresBody.replaceChildren(list);
  }
  const notes = elem('div', 'score-global-notes');
  if (scores.source?.aggregate) {
    notes.append(
      elem(
        'p',
        'hint',
        scores.source.aggregate === 'disk'
          ? t('数据来源：聚合账本（本机长期计数）。')
          : t('数据来源：历史运行派生（仅保留最近记录，更早样本请依赖聚合账本）。'),
      ),
    );
  }
  if (Array.isArray(scores.notes)) {
    const ul = elem('ul', 'score-notes');
    for (const note of scores.notes) ul.append(elem('li', '', noteText(note)));
    notes.append(ul);
  }
  ui.scoresBody.append(notes);
}

async function loadScores(ctx) {
  const { request, ui, errorText } = ctx;
  const seq = (ctx.scoresSeq = (ctx.scoresSeq || 0) + 1);
  ui.scoresNote.textContent = t('正在加载评分卡…');
  ui.scoresExplain.hidden = true;
  try {
    const data = await request(`/api/harness-scores?${scoreQuery(ui).toString()}`, { timeout: 120_000 });
    if (seq !== ctx.scoresSeq) return;
    renderScores(ctx, data.scores);
  } catch (error) {
    if (seq !== ctx.scoresSeq) return;
    ui.scoresNote.textContent = '';
    ui.scoresBody.replaceChildren(elem('p', 'hint', errorText(error)));
  }
}

// eslint-disable-next-line complexity -- 解释抽屉按表格/说明/样本分段线性组装。
function renderExplain(ctx, explain) {
  const { ui, harnessLabel } = ctx;
  ui.scoresExplainTitle.textContent = t('{harness} 评分解释', {
    harness: harnessLabel ? harnessLabel(explain.harnessId) : explain.harnessId,
  });
  const parts = [];
  parts.push(
    elem(
      'p',
      'hint',
      t('策略版本 {v} · 桶 {bucket}{fallback} · 综合 {score}（{lower}–{upper}）· {confidence}', {
        v: explain.policyVersion,
        bucket: explain.bucketUsed || '*',
        fallback: explain.fallbackFrom ? ` · ${t('回退自 {bucket}', { bucket: explain.fallbackFrom })}` : '',
        score: scoreText(explain.score),
        lower: scoreText(explain.scoreLower),
        upper: scoreText(explain.scoreUpper),
        confidence: confidenceText(explain.confidence),
      }),
    ),
  );
  const table = elem('table', 'stats-table score-explain-table');
  const head = elem('thead');
  const headRow = elem('tr');
  for (const label of [
    t('维度'),
    t('权重'),
    t('得分'),
    t('95% CI'),
    t('样本 n / 有效'),
    t('先验'),
    t('先验权重'),
    t('实证权重'),
  ]) {
    headRow.append(elem('th', '', label));
  }
  head.append(headRow);
  const body = elem('tbody');
  for (const dim of explain.dimensions || []) {
    const tr = elem('tr');
    if (dim.score == null) tr.classList.add('is-unknown');
    tr.dataset.dim = dim.key;
    tr.append(
      elem('td', '', t(dim.label)),
      elem('td', '', String(dim.weight ?? '')),
      elem('td', '', dim.score == null ? t('未知') : pct(dim.score)),
      elem('td', '', dim.ci ? `${pct(dim.ci[0])}–${pct(dim.ci[1])}` : t('未知')),
      elem('td', '', `${dim.n ?? 0} / ${dim.nEff ?? 0}`),
      elem('td', '', dim.prior == null ? t('未知') : String(dim.prior)),
      elem('td', '', dim.priorWeight == null ? t('未知') : pct(dim.priorWeight)),
      elem('td', '', dim.empiricalWeight == null ? t('未知') : pct(dim.empiricalWeight)),
    );
    body.append(tr);
  }
  table.append(head, body);
  parts.push(table);

  for (const dim of explain.dimensions || []) {
    if (dim.parts) {
      const lines = Object.entries(dim.parts).map(
        ([key, part]) => `${key}: ${pct(part.score)} (${t('权重')} ${part.weight})`,
      );
      parts.push(elem('p', 'hint', `${t(dim.label)}：${lines.join(' · ')}`));
    }
    if (dim.score != null && dim.formula) {
      parts.push(elem('p', 'hint', `${t(dim.label)} 公式：${dim.formula}`));
    }
  }
  if (explain.checkerReference) {
    const ref = explain.checkerReference;
    parts.push(
      elem(
        'p',
        'hint score-checker-ref',
        ref.unknown
          ? t('checker 参考：样本不足或旧记录未知（不参与排序）')
          : t(
              'checker 参考：复核任务 {reviewed} · 通过 {passed} · 有效 finding {effective} · 漏检事件 {missed}（不参与排序）',
              {
                reviewed: ref.reviewedTasks ?? 0,
                passed: ref.passedTasks ?? 0,
                effective: ref.effectiveFindings == null ? t('未知') : ref.effectiveFindings,
                missed: ref.missedEvents == null ? t('未知') : ref.missedEvents,
              },
            ),
      ),
    );
  }
  if (explain.missing?.length) {
    parts.push(
      elem('p', 'hint', `${t('缺失维度')}：${explain.missing.map((item) => t(item.label)).join('、')}`),
    );
  }
  if (explain.trend?.length) {
    const trend = elem('p', 'hint', `${t('近期趋势')}：`);
    for (const item of explain.trend) {
      trend.append(elem('span', 'score-trend-chip', `${item.week} ${Number(item.score).toFixed(1)}`));
    }
    parts.push(trend);
  }
  if (explain.samples?.length) {
    const wrap = elem('div', 'score-samples');
    wrap.append(elem('h3', 'ws-heading', t('样本摘要（仅 id/结果/时间）')));
    const list = elem('ul', 'score-sample-list');
    for (const sample of explain.samples.slice(0, 20)) {
      list.append(
        elem(
          'li',
          '',
          `${sample.runId} · ${sample.taskId || '-'} · ${t(RESULT_TEXT[sample.result] || sample.result)} · ${sample.at}`,
        ),
      );
    }
    wrap.append(list);
    parts.push(wrap);
  } else {
    parts.push(elem('p', 'hint', t('样本摘要：暂无数据（样本不足）')));
  }
  parts.push(
    elem(
      'p',
      'hint',
      explain.rejectedReasons?.length
        ? `${t('被拒原因')}：${explain.rejectedReasons.join('、')}`
        : t('被拒/淘汰原因：暂无（当前批次未采集派活审计）。'),
    ),
  );
  const notes = elem('ul', 'score-notes');
  for (const note of explain.notes || []) notes.append(elem('li', '', noteText(note)));
  parts.push(notes);
  ui.scoresExplainBody.replaceChildren(...parts);
  ui.scoresExplain.hidden = false;
}

async function loadExplain(ctx, harnessId) {
  const { request, ui, errorText } = ctx;
  const seq = (ctx.explainSeq = (ctx.explainSeq || 0) + 1);
  ui.scoresExplain.hidden = false;
  ui.scoresExplainTitle.textContent = t('正在加载解释…');
  ui.scoresExplainBody.replaceChildren();
  try {
    const data = await request(
      `/api/harness-scores/${encodeURIComponent(harnessId)}/explain?${scoreQuery(ui).toString()}`,
      { timeout: 120_000 },
    );
    if (seq !== ctx.explainSeq) return;
    renderExplain(ctx, data.explain);
  } catch (error) {
    if (seq !== ctx.explainSeq) return;
    ui.scoresExplainBody.replaceChildren(elem('p', 'hint', errorText(error)));
  }
}

function bind(ctx) {
  const { ui } = ctx;
  const reload = () => loadScores(ctx);
  ui.scoresType?.addEventListener('change', reload);
  ui.scoresRole?.addEventListener('change', reload);
  ui.scoresMode?.addEventListener('change', reload);
  ui.scoresDays?.addEventListener('change', reload);
  ui.scoresBody?.addEventListener('click', (event) => {
    const button = event.target?.closest?.('.score-explain-btn');
    if (!button) return;
    loadExplain(ctx, button.dataset.harness);
  });
  ui.scoresExplainClose?.addEventListener('click', () => {
    ui.scoresExplain.hidden = true;
  });
}
