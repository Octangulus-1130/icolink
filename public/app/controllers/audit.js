/* icolink · 统计与审计面板
   两块共用一个 sheet：页签决定看哪边，筛选各管各的。放在一个控制器里，
   是因为「切页签」这件事本身就需要同时知道两边的面板与导出按钮。

   审计读的是 `/api/audit`：只给已脱敏的摘要，所以界面这边不需要再做一次
   过滤——**能显示什么，在写入时就已经决定了**。 */

import { t } from '../../i18n.js';
import { elem, saveBlob } from '../dom.js';
import { createActionRunner } from '../action-runner.js';
import { handleApiResponse } from '../../error-i18n.js';
import { auditReasonText, statsSourceText } from '../format.js';

export function createAuditController(ctx) {
  // 分页游标是这一块自己的状态：复制一份依赖，换实例就从头读，不串状态，
  // 也不改调用方传进来的对象。
  // 序号与在途标志（R2-09）：快速改范围 / 连点加载更多时旧响应一律丢弃。
  const local = { ...ctx, cursor: '', statsSeq: 0, auditSeq: 0, auditLoading: false, exportPending: false };
  const runAction = createActionRunner(local);
  return {
    openStats: () => openStats(local),
    loadStats: () => loadStats(local),
    loadAudit: (options) => loadAudit(local, options),
    exportAudit: () => exportAudit(local),
    setTab: (name) => setTab(local, name),
    bind: () => bind(local, runAction),
  };
}

function pctText(value) {
  return value == null ? t('未知') : `${Math.round(value * 100)}%`;
}

function durationText(value) {
  if (value == null) return t('未知');
  return value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(1)} s`;
}

function statsTable(title, headers, rows) {
  const wrap = elem('section', 'stats-section');
  wrap.append(elem('h3', 'ws-heading', title));
  const table = elem('table', 'stats-table');
  const head = elem('thead');
  const headRow = elem('tr');
  for (const header of headers) headRow.append(elem('th', '', header));
  head.append(headRow);
  const body = elem('tbody');
  for (const row of rows) {
    const tr = elem('tr');
    for (const cell of row) tr.append(elem('td', '', cell));
    body.append(tr);
  }
  table.append(head, body);
  wrap.append(table);
  return wrap;
}

function tokenText(value) {
  const n = strictNumber(value);
  return n === null ? t('未知') : Math.round(n).toLocaleString('en-US');
}

function costText(value) {
  const n = strictNumber(value);
  if (n === null) return t('未知（API 未返回计价）');
  const fixed = n.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  return `$${fixed || '0'}`;
}

function strictNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return null;
    const n = Number(text);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** 三态来源标记：实测 / 估算 / 含估算（未知时值本身已显示「未知」）。 */
function usageSourceLabel(summary) {
  if (!summary?.known) return '';
  if (summary.source === 'estimated') return ` ${t('（估算）')}`;
  if (summary.source === 'mixed') return ` ${t('（含估算）')}`;
  return ` ${t('（实测）')}`;
}

function tokenCell(summary) {
  if (!summary?.known) return t('未知');
  return `${tokenText(summary.value)}${usageSourceLabel(summary)}`;
}

function costCell(summary) {
  if (!summary?.known) return t('未知（API 未返回计价）');
  return `${costText(summary.value)}${usageSourceLabel(summary)}`;
}

/** 活跃热力图：按周列排布的日历格子（GitHub 风格），悬停/聚焦可读每天数据。 */
function renderHeatmap(stats) {
  const daily = stats.daily;
  const cells = Array.isArray(daily?.cells) ? daily.cells : [];
  if (!cells.length) return null;
  const max = Math.max(1, Number(daily.max) || 1);
  const active = cells.filter((cell) => cell.runs > 0).length;
  const wrap = elem('section', 'stats-section stats-heatmap');
  wrap.append(elem('h3', 'ws-heading', t('活跃热力图')));
  const grid = elem('div', 'heat-grid');
  // 用 group 而不是 img：每格保留可读的 aria-label，读屏可以逐日浏览。
  grid.setAttribute('role', 'group');
  grid.setAttribute(
    'aria-label',
    t('活跃热力图：{n} 天里有 {active} 天运行过，单日最多 {max} 次。', {
      n: cells.length,
      active,
      max,
    }),
  );
  for (const cell of cells) {
    const runs = Number(cell.runs) || 0;
    const level = runs === 0 ? 0 : Math.max(1, Math.min(4, Math.ceil((runs / max) * 4)));
    const box = elem('span', `heat-cell heat-l${level}`);
    box.setAttribute('role', 'img');
    box.dataset.date = cell.date;
    box.dataset.runs = String(runs);
    const tip = t('{date}：{runs} 次运行，{done} 次完成，{steps} 个步骤', {
      date: cell.date,
      runs,
      done: Number(cell.completed) || 0,
      steps: Number(cell.steps) || 0,
    });
    box.title = tip;
    box.setAttribute('aria-label', tip);
    grid.append(box);
  }
  const legend = elem('div', 'heat-legend');
  legend.append(elem('span', 'heat-legend-label', t('少')));
  for (const level of [0, 1, 2, 3, 4]) {
    legend.append(elem('span', `heat-cell heat-l${level}`));
  }
  legend.append(elem('span', 'heat-legend-label', t('多')));
  wrap.append(grid, legend);
  return wrap;
}

function workflowLabelOf(item) {
  if (item.unattributed) return t('未归属（历史）');
  return item.workflowName || item.workflowId || t('未知工作流');
}

function versionLabelOf(item) {
  return item.versionKnown === false || item.version === null ? t('未知版本') : `v${item.version}`;
}

function confirmationTextOf(item) {
  const confirmation = item.userConfirmation;
  if (!confirmation?.known) return t('暂无记录');
  return t('接受 {a} · 修改 {m} · 拒绝 {r}', {
    a: confirmation.accepted || 0,
    m: confirmation.modified || 0,
    r: confirmation.rejected || 0,
  });
}

function workflowRowOf(item, texts) {
  const { pctText, durationText, tokenCell, costCell } = texts;
  const revisions = item.revisions?.avgPerTask;
  return [
    workflowLabelOf(item),
    versionLabelOf(item),
    String(item.runs?.total || 0),
    pctText(item.runs?.successRate),
    durationText(item.runs?.avgDurationMs),
    pctText(item.tasks?.completionRate ?? item.taskCompletionRate),
    revisions == null ? t('未知') : Number(revisions).toFixed(2),
    String(item.tasks?.retries || 0),
    String(item.reviewer?.unreviewed || 0),
    tokenCell(item.resources?.tokens),
    costCell(item.resources?.cost),
    confirmationTextOf(item),
    item.insufficient ? t('样本不足') : t('充足'),
  ];
}

function renderStats(ctx, stats) {
  const { ui, harnessLabel } = ctx;
  if (!stats) return;
  ui.statsSub.textContent = stats.range?.from
    ? t('{from} 至 {to}', { from: stats.range.from.slice(0, 10), to: stats.range.to.slice(0, 10) })
    : t('全部时间');
  if (stats.insufficient) {
    ui.statsBody.replaceChildren(elem('p', 'hint', t('所选范围内没有运行记录，暂时无法统计。')));
    return;
  }
  const overall = stats.overall || {};
  const tasks = overall.tasks || {};
  const execution = overall.execution || {};
  const reviewer = overall.reviewer || {};
  const runs = overall.runs || {};
  const cards = elem('div', 'stats-cards');
  const card = (label, value, note = '') => {
    const box = elem('div', 'stats-card');
    box.append(elem('span', 'stats-label', label), elem('strong', 'stats-value', value));
    if (note) box.append(elem('span', 'stats-note', note));
    return box;
  };
  // 用量类指标只有 Harness 真正回报才计入：说明「没有数据」或「部分运行有回报」，
  // 避免用户把汇总值当成所有运行的总量，也解释为什么新构建之前的历史运行显示「未知」。
  const usageNote = (summary, emptyText) => {
    const total = Number(runs.total) || 0;
    const withData = Number(summary?.runsWithData) || 0;
    const measured = Number(summary?.measuredRuns) || 0;
    const estimated = Number(summary?.estimatedRuns) || 0;
    const unknown = Number(summary?.unknownRuns) || Math.max(0, total - withData);
    const breakdown = t('实测 {m} 次 · 估算 {e} 次 · 未知 {u} 次', {
      m: measured,
      e: estimated,
      u: unknown,
    });
    if (!total) return breakdown;
    if (withData >= total) return breakdown;
    const coverage = withData > 0 ? t('{n}/{total} 次运行有回报', { n: withData, total }) : emptyText;
    return `${coverage} · ${breakdown}`;
  };
  cards.append(
    card(t('运行次数'), String(runs.total || 0)),
    card(t('任务成功率'), pctText(tasks.successRate)),
    card(t('平均单步耗时'), durationText(execution.avgDurationMs)),
    card(t('超时比例'), pctText(execution.timeoutRate)),
    card(t('任务重试'), String(tasks.retries || 0)),
    card(t('复核通过率'), pctText(reviewer.passRate)),
    card(t('Token 用量'), tokenCell(overall.tokens), usageNote(overall.tokens, t('暂无运行回报 Token 用量'))),
    card(t('费用'), costCell(overall.cost), usageNote(overall.cost, t('费用未知（API 未返回计价）'))),
  );

  const harnessRows = (stats.byHarness || []).map((item) => [
    item.harnessId ? harnessLabel(item.harnessId) : t('未分配'),
    String(item.tasks.total || 0),
    String(item.tasks.completed || 0),
    String(item.tasks.failed || 0),
    pctText(item.tasks.successRate),
    durationText(item.execution.avgDurationMs),
    pctText(item.execution.timeoutRate),
    pctText(item.reviewer.passRate),
  ]);
  const typeRows = (stats.byTaskType || []).map((item) => [
    // 服务端把没有类型的任务归到「未标注」这个哨兵值上；它同样是给人看的文案，
    // 英文界面不该出现中文。
    t(item.type || '未标注'),
    String(item.tasks.total || 0),
    String(item.tasks.completed || 0),
    String(item.tasks.failed || 0),
    pctText(item.tasks.successRate),
    durationText(item.execution.avgDurationMs),
    String(item.tasks.retries || 0),
  ]);

  const workflowRows = (stats.byWorkflowVersion || []).map((item) =>
    workflowRowOf(item, { pctText, durationText, tokenCell, costCell }),
  );

  const heatmap = renderHeatmap(stats);
  ui.statsBody.replaceChildren(
    cards,
    ...(heatmap ? [heatmap] : []),
    statsTable(
      t('按 Harness 比较'),
      [t('Harness'), t('任务'), t('完成'), t('失败'), t('成功率'), t('平均耗时'), t('超时次数'), t('复核')],
      harnessRows,
    ),
    statsTable(
      t('按任务类型'),
      [t('类型'), t('任务'), t('完成'), t('失败'), t('成功率'), t('平均耗时'), t('重试')],
      typeRows,
    ),
    statsTable(
      t('按工作流与版本比较'),
      [
        t('工作流'),
        t('版本'),
        t('运行'),
        t('运行成功率'),
        t('平均完成时间'),
        t('任务完成率'),
        t('平均修订次数'),
        t('重试'),
        t('未复核'),
        t('Token'),
        t('费用'),
        t('用户确认'),
        t('样本'),
      ],
      workflowRows,
    ),
    ...(Number(stats.excludedTrials) > 0
      ? [elem('p', 'hint', t('试运行未计入正式统计：{n} 次', { n: Number(stats.excludedTrials) }))]
      : []),
    elem('p', 'hint', statsSourceText(stats)),
  );
}

async function loadStats(ctx) {
  const { request, ui, errorText } = ctx;
  const query = new URLSearchParams({ days: ui.statsDays.value || '30' });
  const seq = (ctx.statsSeq = (ctx.statsSeq || 0) + 1);
  try {
    const data = await request(`/api/stats?${query.toString()}`, { timeout: 120_000 });
    // 快速改「时间范围」时，先发的请求晚回不能覆盖后选范围的结果（R2-09）。
    if (seq !== ctx.statsSeq) return;
    renderStats(ctx, data.stats);
  } catch (error) {
    if (seq !== ctx.statsSeq) return;
    ui.statsBody.replaceChildren(elem('p', 'hint', errorText(error)));
  }
}

async function openStats(ctx) {
  const { ui, showSheet } = ctx;
  setTab(ctx, 'stats');
  ui.statsBody.replaceChildren(elem('p', 'hint', t('正在统计…')));
  showSheet(ui.statsDialog);
  await loadStats(ctx);
}

/** 事件码是稳定的技术标识；这层只负责把它说成人话。未收录的原样显示。 */
const AUDIT_EVENT_TEXT = {
  'run.created': '运行创建',
  'run.state': '状态变化',
  'run.sandbox': '沙箱结论',
  'run.end': '运行结束',
  'agent.queue': '排队',
  'agent.spawn': '启动',
  'agent.stop': '结束',
  'agent.retry': '重试换人',
  'tool.call': '工具调用',
  'budget.snapshot': '预算快照',
  'budget.exceeded': '预算超限',
  'perm.change': '权限变更',
  'error.raised': '出错',
  'error.orphan': '中断未收尾',
  'recovery.resume': '恢复续跑',
  'knowledge.review': '知识裁决',
  'finding.decision': '复核问题人工处理',
  'assignment.decided': '自动分配执行者',
  'review.finding': '复核问题状态变化',
  'steer.queued': '插话排队',
  'steer.applied': '插话已应用',
  'node.steered': '节点插话',
};

function setTab(ctx, name) {
  const { ui } = ctx;
  const audit = name === 'audit';
  const scores = name === 'scores';
  const stats = !audit && !scores;
  ui.tabStats.classList.toggle('is-active', stats);
  ui.tabAudit.classList.toggle('is-active', audit);
  ui.tabScores?.classList.toggle('is-active', scores);
  ui.tabStats.setAttribute('aria-selected', String(stats));
  ui.tabAudit.setAttribute('aria-selected', String(audit));
  ui.tabScores?.setAttribute('aria-selected', String(scores));
  ui.tabStats.tabIndex = stats ? 0 : -1;
  ui.tabAudit.tabIndex = audit ? 0 : -1;
  if (ui.tabScores) ui.tabScores.tabIndex = scores ? 0 : -1;
  ui.statsPanel.hidden = !stats;
  ui.auditPanel.hidden = !audit;
  if (ui.scoresPanel) ui.scoresPanel.hidden = !scores;
  ui.auditExport.hidden = !audit;
  if (audit) loadAudit(ctx, { reset: true });
  if (scores && typeof ctx.onOpenScores === 'function') ctx.onOpenScores();
}

function auditFrom(ui) {
  const days = Number(ui.auditDays.value || 30);
  if (!days) return '';
  return new Date(Date.now() - days * 86400000).toISOString();
}

function auditQuery(ui, extra = {}) {
  const query = new URLSearchParams({ limit: '50', ...extra });
  const from = auditFrom(ui);
  if (from) query.set('from', from);
  if (ui.auditType.value) query.set('type', ui.auditType.value);
  const keyword = ui.auditQ.value.trim();
  if (keyword) query.set('q', keyword);
  return query;
}

function auditRow(record) {
  const row = elem('div', 'audit-row');
  const head = elem('div', 'audit-row-head');
  const when = record.at ? new Date(record.at).toLocaleString() : '';
  head.append(
    elem('span', 'audit-time', when),
    elem(
      'span',
      `audit-event audit-${record.type || 'run'}`,
      t(AUDIT_EVENT_TEXT[record.event] || record.event),
    ),
  );
  if (record.outcome) {
    head.append(
      elem(
        'span',
        `audit-outcome audit-outcome-${record.outcome}`,
        t(
          record.outcome === 'ok'
            ? '成功'
            : record.outcome === 'failed'
              ? '失败'
              : record.outcome === 'cancelled'
                ? '已停止'
                : record.outcome === 'skipped'
                  ? '跳过'
                  : '未知',
        ),
      ),
    );
  }
  row.append(head);

  const scope = record.scope || {};
  const meta = [scope.runId, scope.harnessId, scope.taskId || scope.stepId].filter(Boolean).join(' · ');
  if (meta) row.append(elem('div', 'audit-meta', meta));
  const reason = auditReasonText(record);
  if (reason) row.append(elem('div', 'audit-reason', reason));
  if (record.detail) {
    const detail = { ...record.detail };
    // truncated 是「这条记录被压缩过」的技术标记，不是业务字段；
    // 当成普通 key 显示会让人以为运行里真有一个叫 truncated 的东西。
    const trimmed = detail.truncated === true;
    delete detail.truncated;
    const text = Object.entries(detail)
      .filter(([, value]) => value !== '' && value !== null && value !== false)
      .map(([key, value]) => `${key}=${value === true ? t('是') : value}`)
      .join(' · ');
    if (text) row.append(elem('div', 'audit-detail', trimmed ? `${text} · ${t('（已截断）')}` : text));
  }
  return row;
}

/** 「实际读了什么」：扫描上限、跳过的坏行、读不了的月份文件（R2-09 抽出来降复杂度）。 */
function auditScanNotes(data) {
  const notes = [];
  if (data.scanned) notes.push(t('扫描 {n} 行', { n: data.scanned }));
  if (data.skipped) notes.push(t('跳过 {n} 行无法解析', { n: data.skipped }));
  if (data.unreadable) notes.push(t('{n} 个审计文件整份读不了', { n: data.unreadable }));
  if (data.truncated) notes.push(t('已到扫描上限，收窄时间范围能看到更早的记录'));
  if (data.staleCursor) notes.push(t('自上次翻页以来审计文件有变化，重新打开面板可从头读'));
  return notes;
}

/** 审计健康：写盘失败时列表只会显示「没有记录」，必须单独说清。 */
async function auditHealthNote(ctx, seq) {
  try {
    const health = await ctx.request('/api/audit/status');
    if (seq !== ctx.auditSeq) return '';
    if (health?.writable === false || health?.lastError) {
      return health.writable === false
        ? t('审计当前不可写：{msg}', { msg: health.lastError || '' })
        : t('审计写入曾失败：{msg}', { msg: health.lastError });
    }
  } catch {
    /* 状态读不到不影响列表本身 */
  }
  return '';
}

async function loadAudit(ctx, { reset = false } = {}) {
  const { request, ui, errorText } = ctx;
  // 加载更多在途时再点直接忽略；筛选/翻页共用一个序号，后发起的独占（R2-09）。
  if (!reset && ctx.auditLoading) return;
  const seq = (ctx.auditSeq = (ctx.auditSeq || 0) + 1);
  ctx.auditLoading = true;
  if (ui.auditMore) {
    ui.auditMore.disabled = true;
    if (!reset) ui.auditMore.textContent = t('正在加载…');
  }
  if (reset) {
    ctx.cursor = '';
    ui.auditBody.replaceChildren(elem('p', 'hint', t('正在读取审计…')));
    ui.auditNote.textContent = '';
    ui.auditMore.hidden = true;
  }
  try {
    const data = await request(
      `/api/audit?${auditQuery(ui, reset || !ctx.cursor ? {} : { cursor: ctx.cursor })}`,
    );
    if (seq !== ctx.auditSeq) return;
    const rows = (data.records || []).map(auditRow);
    if (reset || !ctx.cursor) ui.auditBody.replaceChildren(...rows);
    else ui.auditBody.append(...rows);
    ctx.cursor = data.nextCursor || '';
    ui.auditMore.hidden = !ctx.cursor;
    if (!ui.auditBody.children.length) {
      ui.auditBody.replaceChildren(elem('p', 'hint', t('所选范围内还没有审计记录。')));
    }
    // 把「实际读了什么」说清楚：扫描上限、跳过的坏行，都不是用户能猜到的。
    const notes = auditScanNotes(data);
    const healthNote = await auditHealthNote(ctx, seq);
    if (seq !== ctx.auditSeq) return;
    if (healthNote) notes.unshift(healthNote);
    ui.auditNote.textContent = notes.join(' · ');
  } catch (error) {
    if (seq !== ctx.auditSeq) return;
    ui.auditBody.replaceChildren(elem('p', 'hint', errorText(error)));
  } finally {
    if (seq === ctx.auditSeq) {
      ctx.auditLoading = false;
      if (ui.auditMore) {
        ui.auditMore.disabled = false;
        ui.auditMore.textContent = t('加载更多');
      }
    }
  }
}

async function exportAudit(ctx) {
  const { ui, notify, errorText, token, http } = ctx;
  // 在途禁用（R2-23）：连点两次不该发两个导出请求。
  if (ctx.exportPending) return;
  ctx.exportPending = true;
  const button = ui.auditExport;
  if (button) {
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
  }
  // 必须走 fetch + Bearer：服务端的令牌只认 header，window.open 会 401
  // 且没有任何提示（用户只会看到「下载没反应」）。响应处理交给共享
  // handleApiResponse（C-01）：401 回启动页、离线亮连接条、错误按 code 本地化。
  const query = auditQuery(ui, { format: 'jsonl' });
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 120_000);
  try {
    let response;
    try {
      response = await fetch(`/api/audit/export?${query.toString()}`, {
        headers: { Authorization: `Bearer ${token()}` },
        cache: 'no-store',
        signal: controller.signal,
      });
    } catch {
      if (controller.signal.aborted) {
        notify(t('导出失败：{msg}', { msg: t('请求超时，本地服务没有在预期时间内响应') }), 'error');
      } else {
        http.setConn(false);
        notify(t('导出失败：{msg}', { msg: t('连不上本地服务，进程可能已经退出了') }), 'error');
      }
      return;
    }
    let blob;
    try {
      blob = await handleApiResponse(response, {
        showBoot: http.showBoot,
        setConn: http.setConn,
        timeoutAborted: controller.signal.aborted,
        blob: true,
      });
    } catch (error) {
      if (error?.code !== 'unauthorized') {
        const reason = controller.signal.aborted
          ? t('请求超时，本地服务没有在预期时间内响应')
          : errorText(error);
        notify(t('导出失败：{msg}', { msg: reason }), 'error');
      }
      return;
    }
    const disposition = response.headers.get('Content-Disposition') || '';
    const match = /filename="([^"]+)"/.exec(disposition);
    const filename = match ? match[1] : 'icolink-audit.jsonl';
    saveBlob(blob, filename);
    const lines = response.headers.get('X-Audit-Lines') || '0';
    notify(
      response.headers.get('X-Audit-Truncated') === '1'
        ? t('已导出 {n} 条（触到上限，不是全量）', { n: lines })
        : t('已导出 {n} 条', { n: lines }),
    );
  } finally {
    window.clearTimeout(timer);
    ctx.exportPending = false;
    if (button) {
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }
  }
}

/** 统计/审计页签的方向键 / Home / End（R2-18），与运行视图页签保持同一套键位。 */
function bindTabs(ctx) {
  const { ui } = ctx;
  const list = ui.tabStats?.closest('[role="tablist"]');
  const tabs = [ui.tabStats, ui.tabAudit].filter(Boolean);
  if (!list || tabs.length < 2) return;
  list.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const current = Math.max(
      0,
      tabs.findIndex((tab) => tab.getAttribute('aria-selected') === 'true'),
    );
    let next = current;
    if (event.key === 'ArrowLeft') next = (current - 1 + tabs.length) % tabs.length;
    else if (event.key === 'ArrowRight') next = (current + 1) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else next = tabs.length - 1;
    event.preventDefault();
    setTab(ctx, next === 1 ? 'audit' : 'stats');
    tabs[next].focus();
  });
}

function bind(ctx, runAction) {
  const { ui, hideSheet } = ctx;
  /* 统计（P-310） */
  ui.statsBtn?.addEventListener('click', () => {
    runAction(() => openStats(ctx), { label: '打开统计' });
  });
  ui.statsDays?.addEventListener('change', () => {
    runAction(() => loadStats(ctx), { label: '加载统计' });
  });
  ui.statsDone?.addEventListener('click', () => hideSheet(ui.statsDialog));
  ui.closeStats?.addEventListener('click', () => hideSheet(ui.statsDialog));
  /* 审计（A-410）：页签与筛选共用一套加载 */
  ui.tabStats?.addEventListener('click', () => setTab(ctx, 'stats'));
  ui.tabAudit?.addEventListener('click', () => setTab(ctx, 'audit'));
  ui.tabScores?.addEventListener('click', () => setTab(ctx, 'scores'));
  bindTabs(ctx);
  ui.auditDays?.addEventListener('change', () => {
    runAction(() => loadAudit(ctx, { reset: true }), { label: '加载审计记录' });
  });
  ui.auditType?.addEventListener('change', () => {
    runAction(() => loadAudit(ctx, { reset: true }), { label: '加载审计记录' });
  });
  ui.auditMore?.addEventListener('click', () => {
    runAction(() => loadAudit(ctx), { label: '加载审计记录' });
  });
  ui.auditExport?.addEventListener('click', () => {
    runAction(() => exportAudit(ctx), { label: '导出审计' });
  });
  // 关键词按回车或失焦再查：每敲一个字都请求一次，扫描成本不值。
  ui.auditQ?.addEventListener('change', () => {
    runAction(() => loadAudit(ctx, { reset: true }), { label: '加载审计记录' });
  });
}
