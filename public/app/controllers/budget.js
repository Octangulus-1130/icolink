/* icolink · 成本预检与项目/工作区累计（P1-3 阶段 A1）
   发送前只读展示：本次生效的预算上限、不可控的 usage 项、项目/工作区累计与剩余、
   同类历史运行的耗时/用量参考区间（明确标注仅参考、不构成承诺）。
   所有动态文案走 t()，DOM 全部 textContent / createElement，不拼 HTML。 */

import { getLocale, t } from '../../i18n.js';

const LIMIT_KEYS = [
  'maxDurationMs',
  'maxRounds',
  'maxAgents',
  'maxOutputChars',
  'maxConcurrent',
  'maxTokens',
  'maxCostUsd',
];

const LIMIT_LABEL_KEY = {
  maxDurationMs: '总时长',
  maxRounds: '协作轮数',
  maxAgents: '参与 Agent',
  maxOutputChars: '输出总量',
  maxConcurrent: '并发任务',
  maxTokens: 'Token 用量',
  maxCostUsd: '费用',
};

const POLICY_TEXT = {
  stop: '停止',
  ask: '停下来等授权',
  degrade: '不再开新任务，用已有产出收尾',
};

function finiteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return null;
    const n = Number(text);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function fmtTokens(value) {
  const n = finiteNumber(value);
  if (n === null || n < 0) return t('未知');
  return Math.round(n).toLocaleString('en-US');
}

export function fmtCost(value) {
  const n = finiteNumber(value);
  if (n === null) return t('未知');
  return `$${n.toFixed(4)}`;
}

export function fmtMs(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value < 0) return t('未知');
  if (value < 1000) return t('不到 1 秒');
  const total = Math.round(value / 1000);
  if (total < 60) return t('{n} 秒', { n: total });
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes < 60) return t('{m} 分 {s} 秒', { m: minutes, s: String(seconds).padStart(2, '0') });
  return t('{h} 时 {m} 分', { h: Math.floor(minutes / 60), m: minutes % 60 });
}

export function limitLabel(key) {
  return t(LIMIT_LABEL_KEY[key] || '预算');
}

export function budgetRowLabel(row) {
  return LIMIT_LABEL_KEY[row?.key] ? t(LIMIT_LABEL_KEY[row.key]) : t(row?.label || '预算');
}

export function budgetRowValue(row) {
  const key = row?.key || '';
  const source = ['measured', 'estimated', 'unknown'].includes(row?.source) ? row.source : 'unknown';
  const used = finiteNumber(row?.used);
  if (source === 'unknown' || row?.used == null || used === null)
    return key === 'maxCostUsd' ? t('未知（API 未返回计价）') : t('未知');
  if (row.limit == null) {
    if (key === 'maxCostUsd') return fmtCost(used);
    if (key === 'maxTokens') return fmtTokens(used);
    if (key === 'maxDurationMs') return fmtMs(used);
    if (key === 'maxOutputChars') return t('{n} 字', { n: Math.round(used) });
    return String(Math.round(used));
  }
  const limit = Number(row.limit);
  if (!Number.isFinite(limit)) return t('未知');
  if (key === 'maxDurationMs') return `${fmtMs(used)} / ${fmtMs(limit)}`;
  if (key === 'maxCostUsd') return `${fmtCost(used)} / ${fmtCost(limit)}`;
  if (key === 'maxTokens') return `${fmtTokens(used)} / ${fmtTokens(limit)} token`;
  if (key === 'maxOutputChars') {
    return t('{n} 字', {
      n: `${Math.round(used).toLocaleString('en-US')} / ${Math.round(limit).toLocaleString('en-US')}`,
    });
  }
  return `${Math.round(used)} / ${Math.round(limit)}`;
}

export function budgetRowNote(row, sourceOverride = '') {
  const source = ['measured', 'estimated', 'unknown'].includes(sourceOverride)
    ? sourceOverride
    : ['measured', 'estimated', 'unknown'].includes(row?.source)
      ? row.source
      : 'unknown';
  const fallback = () => {
    if (row?.key === 'maxTokens') return t('该 CLI 没有回报 token 用量');
    if (row?.key === 'maxCostUsd') return t('费用未知（API 未返回计价）');
    return t('这一项没有数据，无法判断是否超限');
  };
  const raw = String(row?.note || '').trim();
  if (raw) {
    const translated = t(raw);
    if (getLocale() === 'en' && /[\u4e00-\u9fff]/.test(translated)) {
      return source === 'unknown' ? fallback() : '';
    }
    return translated;
  }
  return source === 'unknown' ? fallback() : '';
}

function policyLabel(policy) {
  return t(POLICY_TEXT[policy] || '停止');
}

function limitValueText(key, value) {
  if (value == null) return t('不限');
  if (key === 'maxTokens') return `${fmtTokens(value)} token`;
  if (key === 'maxCostUsd') return fmtCost(value);
  if (key === 'maxDurationMs') return fmtMs(value);
  if (key === 'maxOutputChars') return t('{n} 字', { n: Math.floor(Number(value)) });
  return String(Math.round(Number(value)));
}

function measureText(kind, view) {
  if (!view || view.source === 'unknown' || view.value == null) {
    return kind === 'cost' ? t('未知（API 未返回计价）') : t('未知');
  }
  const base = kind === 'tokens' ? `${fmtTokens(view.value)} token` : fmtCost(view.value);
  if (view.source === 'estimated') return `${base}${t('（估算）')}`;
  if (view.source === 'mixed') return `${base}${t('（含估算）')}`;
  return `${base}${t('（实测）')}`;
}

function remainingText(key, entry) {
  if (!entry || entry.limit == null) return '';
  if (entry.status === 'unknown' || entry.remaining == null) return t('未知（不可得）');
  const left = limitValueText(key, entry.remaining);
  const limit = limitValueText(key, entry.limit);
  const base = `${left} / ${limit}`;
  return entry.status === 'exhausted' ? `${base}${t('（已用尽）')}` : base;
}

/** 追加一个胶囊片段；返回创建好的元素。 */
function appendChip(frag, label, value, tone = '', title = '') {
  const chip = document.createElement('span');
  chip.className = `budget-chip${tone ? ` ${tone}` : ''}`;
  if (title) chip.title = title;
  const labelEl = document.createElement('span');
  labelEl.className = 'budget-label';
  labelEl.textContent = `${label}：`;
  const valueEl = document.createElement('span');
  valueEl.className = 'budget-value';
  valueEl.textContent = value;
  chip.append(labelEl, valueEl);
  frag.append(chip);
  return chip;
}

/**
 * 追加项目/工作区周月累计与周期剩余。
 * 口径固定写在 title 里：按 UTC 自然周/月；不可得显示未知，不写成 0。
 */
// eslint-disable-next-line complexity -- 逐周/月与剩余胶囊线性拼接，拆分反而割裂口径。
export function appendUsageChips(frag, data, { compact = false } = {}) {
  if (!frag || !data) return;
  const note = t(
    '口径：按 UTC 自然周/月汇总；只有 Harness 回报的 Token/费用计入（分实测/估算/未知）；周期剩余 = 项目默认上限 − 本周期累计，仅作参考，单次运行仍按自身预算执行。',
  );
  const week = data.week;
  const month = data.month;
  if (week) {
    appendChip(
      frag,
      t('本周累计'),
      t('{runs} 次 · Token {tokens} · 费用 {cost} · 耗时 {duration}', {
        runs: Number(week.runs) || 0,
        tokens: measureText('tokens', week.tokens),
        cost: measureText('cost', week.cost),
        duration: Number(week.runs) > 0 ? fmtMs(Number(week.durationMs) || 0) : t('{n} 秒', { n: 0 }),
      }),
      '',
      note,
    );
  }
  if (month) {
    appendChip(
      frag,
      t('本月累计'),
      t('{runs} 次 · Token {tokens} · 费用 {cost} · 耗时 {duration}', {
        runs: Number(month.runs) || 0,
        tokens: measureText('tokens', month.tokens),
        cost: measureText('cost', month.cost),
        duration: Number(month.runs) > 0 ? fmtMs(Number(month.durationMs) || 0) : t('{n} 秒', { n: 0 }),
      }),
      '',
      note,
    );
  }
  const remaining = data.remaining || {};
  const periods = compact ? ['month'] : ['week', 'month'];
  for (const period of periods) {
    const table = remaining[period] || {};
    for (const key of ['maxTokens', 'maxCostUsd', 'maxDurationMs']) {
      const entry = table[key];
      if (!entry || entry.limit == null) continue;
      const label = t(period === 'week' ? '本周剩余' : '本月剩余');
      const tone =
        entry.status === 'unknown' ? 'budget-unknown' : entry.status === 'exhausted' ? 'budget-exceeded' : '';
      appendChip(frag, label, `${limitLabel(key)} ${remainingText(key, entry)}`, tone, note);
    }
  }
  const limits = data.budget?.limits || {};
  if (!LIMIT_KEYS.some((key) => limits[key] != null) && !compact) {
    appendChip(frag, t('周期剩余'), t('未设置项目默认上限（仅累计展示）'), '', note);
  }
}

/** 把累计/剩余直接渲染进容器（项目弹窗、工作空间面板、运行预算条）。 */
export function renderUsageInto(container, data, { compact = false } = {}) {
  if (!container) return;
  if (!data) {
    container.hidden = true;
    container.replaceChildren();
    return;
  }
  const frag = document.createDocumentFragment();
  appendUsageChips(frag, data, { compact });
  if (!frag.childNodes.length) {
    container.hidden = true;
    container.replaceChildren();
    return;
  }
  container.replaceChildren(frag);
  container.hidden = false;
}

/**
 * 运行前预检面板与项目累计加载。
 * 依赖经 ctx 注入（request/state/ui/errorText/onRunScopeUpdated）。
 */
// eslint-disable-next-line max-lines-per-function -- 预检/累计渲染共享同一份本地序号与状态。
export function createBudgetController(ctx) {
  const { request, state, ui } = ctx;
  let timer = 0;
  let seq = 0;
  let runSeq = 0;
  let lastKey = '';
  let lastRunKey = '';

  function selectedIds() {
    return [...(state.selected instanceof Set ? state.selected : [])]
      .filter((id) => typeof id === 'string')
      .sort();
  }

  function keyOf(ids) {
    const settingsBudget = state.settings?.budget || {};
    const projects = Array.isArray(state.projects)
      ? state.projects.map((item) => [item.id, item.cwd || '', item.budget || null])
      : [];
    return JSON.stringify({
      ids,
      cwd: state.cwd || '',
      mode: state.mode || '',
      budget: settingsBudget,
      projects,
    });
  }

  function harnessName(id, fallback = '') {
    const found = (state.harnesses || []).find((item) => item.id === id);
    return found?.name || fallback || id;
  }

  function setCostEmpty(text) {
    if (!ui.costBody) return;
    const p = document.createElement('p');
    p.className = 'popover-empty';
    p.textContent = text;
    ui.costBody.replaceChildren(p);
  }

  function setPreflightNotice(text, tone = '') {
    const strip = ui.preflightStrip;
    if (!strip) return;
    if (!text) {
      strip.hidden = true;
      strip.replaceChildren();
      return;
    }
    const line = document.createElement('p');
    line.className = `preflight-line${tone ? ` is-${tone}` : ''}`;
    line.textContent = text;
    strip.replaceChildren(line);
    strip.hidden = false;
  }

  // eslint-disable-next-line complexity -- 逐类胶囊（上限/不可控/累计/历史）线性拼接，拆分反而割裂口径。
  function renderPreflight() {
    const strip = ui.preflightStrip;
    const detail = ui.costBody;
    if (!strip && !detail) return;
    const ids = selectedIds();
    if (!ids.length) {
      setPreflightNotice('');
      setCostEmpty(t('暂无成本信息'));
      if (ui.costBtn) ui.costBtn.classList.remove('has-notice');
      return;
    }
    const currentKey = keyOf(ids);
    const preflight = state.preflight;
    if (preflight && state.preflightKey && state.preflightKey !== currentKey) {
      // 选择/目录/预算已经变化但新预检还没回来：先收起旧结果，避免误导确认框。
      setPreflightNotice('');
      setCostEmpty(t('正在更新成本信息…'));
      return;
    }
    const frag = document.createDocumentFragment();
    if (!preflight) {
      if (state.preflightError) {
        appendChip(
          frag,
          t('成本预检'),
          t('暂时不可用：{reason}', { reason: state.preflightError }),
          'budget-warning',
        );
        if (detail) detail.replaceChildren(frag);
        setPreflightNotice('');
        if (ui.costBtn) ui.costBtn.classList.add('has-notice');
      } else {
        setCostEmpty(t('正在读取成本信息…'));
        setPreflightNotice('');
        if (ui.costBtn) ui.costBtn.classList.remove('has-notice');
      }
      return;
    }
    const budget = preflight.budget || {};
    const limits = budget.limits || {};
    const active = LIMIT_KEYS.filter((key) => limits[key] != null);
    if (active.length) {
      for (const key of active) {
        appendChip(
          frag,
          t('本次上限：{label}', { label: limitLabel(key) }),
          limitValueText(key, limits[key]),
        );
      }
      appendChip(frag, t('超限策略'), policyLabel(budget.policy));
    } else {
      appendChip(frag, t('本次预算'), t('未设置上限（可在设置中配置）'));
    }

    const support = Array.isArray(preflight.usageSupport) ? preflight.usageSupport : [];
    const summary = preflight.usageSupportControllable || {};
    if (limits.maxTokens != null) {
      if (summary.tokens === 'none') {
        appendChip(
          frag,
          t('Token 上限不可控'),
          t('所选 Harness 都不回报 Token 用量'),
          'budget-warning',
          t('不回报 usage 的 Harness 对应上限不可控；不会按字符数估算'),
        );
      } else if (summary.tokens === 'partial') {
        appendChip(
          frag,
          t('Token 上限仅部分可控'),
          t('不回报 Token 的 Harness 不会触发这一项'),
          '',
          t('不回报 usage 的 Harness 对应上限不可控；不会按字符数估算'),
        );
      }
    }
    if (limits.maxCostUsd != null) {
      if (summary.cost === 'none') {
        appendChip(
          frag,
          t('费用上限不可控'),
          t('所选 Harness 都不回报费用'),
          'budget-warning',
          t('不回报 usage 的 Harness 对应上限不可控；不会按字符数估算'),
        );
      } else if (summary.cost === 'partial') {
        appendChip(
          frag,
          t('费用上限仅部分可控'),
          t('不回报费用的 Harness 不会触发这一项'),
          '',
          t('不回报 usage 的 Harness 对应上限不可控；不会按字符数估算'),
        );
      }
    }
    const gaps = [];
    for (const item of support) {
      const name = harnessName(item.harnessId, item.name || '');
      if (!item.controllable?.tokens && !item.controllable?.cost) {
        gaps.push(t('{name}：不回报 Token 与费用', { name }));
      } else if (!item.controllable?.tokens) {
        gaps.push(t('{name}：不回报 Token', { name }));
      } else if (!item.controllable?.cost) {
        gaps.push(t('{name}：不回报费用', { name }));
      }
    }
    if (gaps.length) {
      appendChip(
        frag,
        t('usage 不可控'),
        gaps.join('、'),
        'budget-warning',
        t('不回报 usage 的 Harness 对应上限不可控；不会按字符数估算'),
      );
    }

    appendUsageChips(frag, preflight.usage, { compact: true });

    const history = preflight.history;
    const disclaimer = t('（基于历史记录，仅参考、不构成承诺）');
    if (history && Number(history.sampleCount) > 0) {
      const parts = [t('同类运行 {n} 次', { n: Number(history.sampleCount) || 0 })];
      if (history.durationMs) {
        parts.push(
          t('耗时 {min}–{max}', {
            min: fmtMs(history.durationMs.min),
            max: fmtMs(history.durationMs.max),
          }),
        );
      }
      if (history.tokens) {
        const suffix =
          history.tokens.source === 'estimated'
            ? t('（估算）')
            : history.tokens.source === 'mixed'
              ? t('（含估算）')
              : t('（实测）');
        parts.push(
          `${t('Token {min}–{max}', {
            min: fmtTokens(history.tokens.min),
            max: fmtTokens(history.tokens.max),
          })}${suffix}`,
        );
      }
      if (history.costUsd) {
        const suffix =
          history.costUsd.source === 'estimated'
            ? t('（估算）')
            : history.costUsd.source === 'mixed'
              ? t('（含估算）')
              : t('（实测）');
        parts.push(
          `${t('费用 {min}–{max}', {
            min: fmtCost(history.costUsd.min),
            max: fmtCost(history.costUsd.max),
          })}${suffix}`,
        );
        if (Number(history.costUsd.unknownRuns) > 0) {
          parts.push(t('另有 {n} 次费用未知', { n: Number(history.costUsd.unknownRuns) }));
        }
      } else if (Number(history.sampleCount) > 0 && Number(history.costUnknownRuns) > 0) {
        parts.push(`${t('费用')} ${t('未知（API 未返回计价）')}`);
      }
      if (!history.durationMs && !history.tokens && !history.costUsd) {
        parts.push(t('没有可用的耗时或用量数据'));
      }
      appendChip(frag, t('历史参考'), `${parts.join(' · ')}${disclaimer}`, 'preflight-history');
    } else {
      appendChip(
        frag,
        t('历史参考'),
        `${t('暂无同类历史运行，无法给出耗时/用量参考')}${disclaimer}`,
        'preflight-history',
      );
    }
    if (detail) detail.replaceChildren(frag);

    // 主界面只保留一行极简提示：只有真的配置了预算上限时才出现；
    // 成本明细面板已从输入区移除，不再向 preflight 条倾倒整组胶囊。
    if (active.length) {
      const parts = active.map((key) => `${limitLabel(key)} ${limitValueText(key, limits[key])}`);
      const warn =
        (limits.maxTokens != null && summary.tokens !== 'all') ||
        (limits.maxCostUsd != null && summary.cost !== 'all');
      setPreflightNotice(t('预算上限：{summary}', { summary: parts.join(' · ') }), warn ? 'warn' : '');
      if (ui.costBtn) ui.costBtn.classList.add('has-notice');
    } else {
      setPreflightNotice('');
      if (ui.costBtn) ui.costBtn.classList.remove('has-notice');
    }
  }

  async function fetchPreflight(ids, key) {
    const current = ++seq;
    try {
      const data = await request('/api/budget/preflight', {
        method: 'POST',
        body: {
          harnessIds: ids,
          cwd: state.cwd || '',
          mode: state.mode || '',
        },
      });
      if (current !== seq) return;
      if (keyOf(selectedIds()) !== key) return;
      lastKey = key;
      state.preflight = data;
      state.preflightKey = key;
      state.preflightError = '';
      renderPreflight();
    } catch (error) {
      if (current !== seq) return;
      if (error?.code === 'unauthorized') return;
      if (keyOf(selectedIds()) !== key) return;
      lastKey = '';
      state.preflight = null;
      state.preflightKey = '';
      state.preflightError = ctx.errorText ? ctx.errorText(error) : String(error?.message || error || '');
      renderPreflight();
    }
  }

  function refresh() {
    const ids = selectedIds();
    if (!ids.length) {
      if (timer) window.clearTimeout(timer);
      timer = 0;
      state.preflight = null;
      state.preflightKey = '';
      state.preflightError = '';
      lastKey = '';
      renderPreflight();
      return;
    }
    const key = keyOf(ids);
    if (key === lastKey && state.preflight && state.preflightKey === key) {
      if (timer) window.clearTimeout(timer);
      timer = 0;
      renderPreflight();
      return;
    }
    if (timer) window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = 0;
      void fetchPreflight(ids, key);
    }, 120);
  }

  async function refreshRunScope(run) {
    if (!run || !run.id) return;
    const projectId = typeof run.projectId === 'string' && run.projectId ? run.projectId : '';
    const key = `${run.id}|${projectId}`;
    if (key === lastRunKey) return;
    lastRunKey = key;
    const current = ++runSeq;
    try {
      const params = new URLSearchParams();
      if (projectId) params.set('projectId', projectId);
      else if (run.cwd) params.set('cwd', String(run.cwd));
      const query = params.toString();
      const data = await request(`/api/budget/usage${query ? `?${query}` : ''}`);
      if (current !== runSeq) return;
      if (state.run?.id !== run.id) return;
      state.runBudgetUsage = {
        forRunId: run.id,
        week: data.usage?.week,
        month: data.usage?.month,
        remaining: data.usage?.remaining,
        budget: data.budget,
      };
      ctx.onRunScopeUpdated?.();
    } catch (error) {
      if (error?.code === 'unauthorized') return;
      // 累计读取失败不打断运行视图；下一次打开会重试。
      lastRunKey = '';
    }
  }

  function confirmDetail() {
    const preflight = state.preflight;
    if (!preflight) return '';
    if (state.preflightKey && state.preflightKey !== keyOf(selectedIds())) return '';
    const lines = [];
    const budget = preflight.budget || {};
    const limits = budget.limits || {};
    const active = LIMIT_KEYS.filter((key) => limits[key] != null);
    lines.push(
      active.length
        ? `${t('本次预算上限')}：${active.map((key) => `${limitLabel(key)} ${limitValueText(key, limits[key])}`).join('；')}（${t('超限策略')}：${policyLabel(budget.policy)}）`
        : t('本次未设置预算上限。'),
    );
    const gaps = (Array.isArray(preflight.usageSupport) ? preflight.usageSupport : [])
      .filter((item) => !item.controllable?.tokens || !item.controllable?.cost)
      .map((item) => harnessName(item.harnessId, item.name || ''));
    if (gaps.length) {
      lines.push(
        t('这些 Harness 不回报部分或全部 usage，对应上限不可控：{names}', { names: gaps.join('、') }),
      );
    }
    if (limits.maxCostUsd != null) {
      lines.push(
        t(
          '使用不返回计价的 API（如学校 API）时费用显示未知（API 未返回计价），可用 Token/时长上限控制成本。',
        ),
      );
    }
    const history = preflight.history;
    if (history && Number(history.sampleCount) > 0) {
      lines.push(
        t('同类历史运行 {n} 次（基于历史记录，仅参考、不构成承诺）。', {
          n: Number(history.sampleCount) || 0,
        }),
      );
    } else {
      lines.push(t('暂无同类历史运行（基于历史记录，仅参考、不构成承诺）。'));
    }
    return lines.join('\n');
  }

  return {
    refresh,
    renderPreflight,
    refreshRunScope,
    confirmDetail,
  };
}
