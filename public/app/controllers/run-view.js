/* icolink · 运行视图（P-310 / U02 / A-406 / O-208）
   标题与预算、运行概况、任务/时间线、历史轮询、恢复条、质量面板。
   这一层把运行快照画成人能读的东西，不负责建立连接或取消运行。

   迁移说明：函数体从 app.js 原样搬来，依赖经 ctx 注入、别名保持原调用名。 */

import { t } from '../../i18n.js';
import {
  buildTaskRows,
  buildTimelineRows,
  mergeTimelineRows,
  OVERVIEW_KIND_TEXT,
  overviewCounts,
  overviewBuckets,
  overviewStats,
  taskRowsSignature,
  timelineRowsSignature,
} from '../../run-views.js';
import { progressOf } from '../../progress.js';
import { elem, openSheet, setButtonsBusy } from '../dom.js';
import { askConfirm } from '../../confirm.js';
import { explainFailure, shortFailureText } from '../../diagnostics.js';
import { joinView } from '../../workflow-preview.js';
import { createActionRunner, noteBackgroundError } from '../action-runner.js';
import { syncRunProjectNote } from '../ui.js';
import { eventReasonText, qualityReasonLines, runNoteText, threadRootPrompt } from '../format.js';

let ui, state, prefs, PROJECT_KEY, TERMINAL, RUN_TEXT;
let api, toast, errText, runAction;
let firstLine, modeName, runText, stepText, relativeTime, isRunActive;
let loadRun, renderHistory, syncRunControls, refreshBoard, stopBoardRefresh;
let channelsController, composerController, projectsController, recoveryBusy;
// 渲染指纹（R2-16）与恢复条在途标志（C-05）。
let tasksSig = '',
  timelineSig = '',
  roCountsSig = '',
  roProgressSig = '';
export function createRunViewController(ctx) {
  ({
    ui,
    state,
    prefs,
    PROJECT_KEY,
    TERMINAL,
    RUN_TEXT,
    channelsController,
    composerController,
    projectsController,
  } = ctx);
  api = ctx.request;
  toast = ctx.notify;
  errText = ctx.errorText;
  runAction = createActionRunner({ notify: toast, errorText: errText });
  firstLine = ctx.firstLine;
  modeName = ctx.modeName;
  runText = ctx.runText;
  stepText = ctx.stepText;
  relativeTime = ctx.relativeTime;
  isRunActive = ctx.isRunActive;
  loadRun = ctx.loadRun;
  renderHistory = ctx.renderHistory;
  syncRunControls = ctx.syncRunControls;
  refreshBoard = ctx.refreshBoard;
  stopBoardRefresh = ctx.stopBoardRefresh;
  startIdleHistoryWatch();
  return {
    updateHeader,
    applyRun,
    settleRunUI,
    mergeRunList,
    loadRecovery,
    refreshHistory,
    startHistoryWatch,
    stopHistoryWatch,
    renderRecoveryBadge,
    setRunView,
    loadOlderEvents,
    resetRenderCaches,
    applyRecovery,
    dropRecovery,
    refreshBudget: renderBudget,
    decideBudget,
    openQuality,
  };
}

function runProgressText(run) {
  const progress = progressOf(run);
  const bits = [];
  if (progress.completed) bits.push(t('已完成 {n}', { n: progress.completed }));
  if (progress.running) bits.push(t('执行中 {n}', { n: progress.running }));
  if (progress.waiting) bits.push(t('等待中 {n}', { n: progress.waiting }));
  if (progress.rounds > 1 || progress.round > 1) {
    bits.push(t('第 {n}/{total} 轮', { n: progress.round, total: progress.rounds }));
  }
  if (progress.retry) bits.push(t('换 {name} 重试', { name: progress.retry.to }));
  // 全局队伍：本地的「等待中 N」只数得到这次任务自己，看不出前面还压着什么。
  // 只给数字，不给预计时间 —— 模型跑多久没人能提前算出来，编一个就是骗人。
  const queue = run.queue?.global;
  if (queue && (queue.active || queue.waiting)) {
    bits.push(t('全局 {active}/{limit} 运行', { active: queue.active, limit: queue.limit }));
    if (queue.waiting) bits.push(t('全局 {n} 排队', { n: queue.waiting }));
  }
  if (progress.updatedAt) bits.push(t('{time}更新', { time: relativeTime(progress.updatedAt) }));
  return bits.join(' · ');
}

/* ── 运行级动作：续跑 / 分支 ───────────────────────────── */

/** 续跑的前提：看的是存档、且这次运行有任务图。 */
function canResumeRun() {
  const run = state.run;
  return Boolean(run) && !isRunActive() && Array.isArray(run.graph?.tasks) && run.graph.tasks.length > 0;
}

/** 任何存档都能分出一支——分支本来就是为了换参数重跑。 */
function canBranchRun() {
  return Boolean(state.run) && !isRunActive();
}

/* ── 输入材料（A-408） ─────────────────────────────────── */

/** 材料状态的界面文案。状态码来自 src/materials.js，这里只负责说出来。 */
/** 「更多」里全是隐藏项时，连入口一起收起。 */
function syncRunMore(ui) {
  if (!ui.runMore) return;
  const moreEmpty =
    ui.resumeBtn.hidden && ui.saveTemplateBtn.hidden && ui.branchBtn.hidden && ui.exportBtn.hidden;
  ui.runMore.hidden = moreEmpty;
  if (moreEmpty && ui.runMoreMenu) {
    ui.runMoreMenu.hidden = true;
    ui.runMoreBtn?.setAttribute('aria-expanded', 'false');
  }
}

function hasQualityIssue(run) {
  return Boolean(run.quality && run.quality.verdict && run.quality.verdict !== 'ok');
}

/** 运行抬头的事实串：模式、参与者、状态、任务数、质量、血缘与备注。 */
function headerSummaryParts(run) {
  const parts = [modeName(run.mode), ...(run.turn > 1 ? [t('第 {n} 轮对话', { n: run.turn })] : [])];
  if (Array.isArray(run.harnessIds)) parts.push(t('{n} 个参与者', { n: run.harnessIds.length }));
  parts.push(runText(run.state, run.outcome));
  if (Array.isArray(run.graph?.tasks) && run.graph.tasks.length) {
    parts.push(t('{n} 个任务', { n: run.graph.tasks.length }));
  }
  if (hasQualityIssue(run)) {
    parts.push(
      t('质量：{verdict}', {
        verdict: run.quality.verdict === 'defective' ? t('有问题') : t('需要留意'),
      }),
    );
  }
  if (run.parentRunId) {
    const short = String(run.parentRunId).slice(-6);
    parts.push(run.branchOf ? t('分支自 {id}', { id: short }) : t('续跑自 {id}', { id: short }));
  }
  if (runNoteText(run)) parts.push(runNoteText(run));
  return parts;
}

/** 打开历史运行时，项目选择跟着它走：否则输入区目录与当前运行的归属会打架。 */
function syncHeaderProject(run) {
  if (
    run.projectId &&
    run.projectId !== state.projectId &&
    state.projects.some((project) => project.id === run.projectId)
  ) {
    state.projectId = run.projectId;
    prefs.set(PROJECT_KEY, state.projectId);
    projectsController.render();
    renderHistory();
  }
}

function updateHeader(run) {
  // 标题用原始指令的第一行，而不是侧栏那份标题摘要：摘要为了列表整齐会截到
  // 十几个字，放到详情页的 h1 上就变成「明明有空间却只显示半句」。
  const title = firstLine(threadRootPrompt(run, state.threadTurns)) || run.title || t('新会话');
  ui.runTitle.textContent = title.length > 46 ? `${title.slice(0, 45)}…` : title;
  ui.runTitle.title = threadRootPrompt(run, state.threadTurns);
  ui.runSubtitle.textContent = headerSummaryParts(run).join(' · ');
  // 只有「有问题」才给入口：一切正常时多一个按钮只是噪声。
  if (ui.qualityBtn) ui.qualityBtn.hidden = !hasQualityIssue(run);

  // 运行级动作：只在看存档时出现。跑着的时候露出「续跑」只会让人误点。
  const artifacts = Array.isArray(run.artifacts) ? run.artifacts : [];
  ui.artifactsBtn.hidden = artifacts.length === 0;
  const materials = Array.isArray(run.materials) ? run.materials : [];
  ui.materialsBtn.hidden = materials.length === 0;
  if (ui.materialsCount) ui.materialsCount.textContent = materials.length ? String(materials.length) : '';
  syncHeaderProject(run);
  if (ui.artifactsCount) ui.artifactsCount.textContent = artifacts.length ? String(artifacts.length) : '';
  ui.resumeBtn.hidden = !canResumeRun();
  // 存为模板：跑完的、有任务图的运行才谈得上「把流程留下来」。
  ui.saveTemplateBtn.hidden = !(
    run &&
    !isRunActive() &&
    Array.isArray(run.graph?.tasks) &&
    run.graph.tasks.length > 0
  );
  ui.branchBtn.hidden = !canBranchRun();
  // 工作空间（P-308）与导出（P-307）：只要在看一次运行就可用。
  ui.workspaceBtn.hidden = false;
  ui.exportBtn.hidden = false;
  syncRunMore(ui);

  const progress = runProgressText(run);
  ui.runProgress.textContent = progress;
  ui.runProgress.hidden = !progress;
  renderBudget(run);
}

/**
 * 预算条（O-210 第 9 条）。
 *
 * 只显示**真的设了上限**的项：没设上限还画一排「未限制」，用户会以为系统在
 * 限制他。token 与费用是例外——它们即使没设上限也要显示「未知」，因为那正是
 * 这一版最容易被误读的地方：不看就以为「没超」，其实是没有数据。
 */
function renderBudget(run) {
  const strip = ui.budgetStrip;
  if (!strip) return;
  const budget = run?.budget;
  const rows = Array.isArray(budget?.usage) ? budget.usage : [];
  const shown = rows.filter((row) => row.limit != null || row.source === 'unknown');
  if (!shown.length) {
    strip.hidden = true;
    strip.replaceChildren();
    return;
  }
  strip.hidden = false;
  const frag = document.createDocumentFragment();
  for (const row of shown) {
    const chip = elem('span', `budget-chip budget-${row.status}`);
    chip.append(elem('span', 'budget-label', row.label), elem('span', 'budget-value', row.text));
    // 说明放 title 而不是铺在界面上：正常状态下没人要读它，但怀疑的时候
    // 必须能查「这个数是怎么来的」。
    chip.title = row.note || (row.status === 'unknown' ? t('这一项没有数据，无法判断是否超限') : '');
    frag.append(chip);
  }
  if (budget?.paused) {
    const box = elem('span', 'budget-actions');
    const more = elem('button', 'btn btn-quiet budget-btn', t('继续（放宽一倍）'));
    more.addEventListener('click', () => decideBudget('grant'));
    const stop = elem('button', 'btn btn-quiet budget-btn', t('停止'));
    stop.addEventListener('click', () => decideBudget('deny'));
    box.append(more, stop);
    frag.append(box);
  }
  strip.replaceChildren(frag);
}

/** 预算用尽后的两个选择。只对「正在等授权」的运行有效，服务端会再验一次。 */
async function decideBudget(action) {
  const runId = state.currentRunId;
  if (!runId || state.budgetPending) return;
  state.budgetPending = true;
  try {
    const result = await api(`/api/runs/${encodeURIComponent(runId)}/budget`, {
      method: 'POST',
      body: { action },
    });
    if (result?.run) applyRun(result.run);
  } catch (error) {
    toast(errText(error));
  } finally {
    state.budgetPending = false;
  }
}

/**
 * 质量面板（O-208）。
 *
 * 运行说明里只放得下第一条原因，而规则检查通常一次给出好几条。这里把完整
 * 报告摊开：结论、每条原因、以及模型评分的**是否存在**——没评分写「未做」，
 * 不补 0。
 */
function openQuality() {
  const run = state.run;
  if (!run || !run.quality) return;
  const quality = run.quality;
  ui.qualitySub.textContent =
    quality.verdict === 'defective' ? t('规则检查发现需要修正的问题') : t('规则检查发现需要留意的地方');
  const frag = document.createDocumentFragment();
  const reasons = qualityReasonLines(quality);
  if (!reasons.length) {
    frag.append(elem('p', 'field-note', t('这次检查没有记下具体原因。')));
  } else {
    const list = elem('ol', 'quality-list');
    for (const line of reasons) list.append(elem('li', null, line));
    frag.append(list);
  }
  const model = quality.modelReview;
  frag.append(
    elem(
      'p',
      'field-note',
      model
        ? t('模型评审：{verdict}{score}', {
            verdict: model.verdict || t('已评分'),
            score: model.score == null ? t('（未给分）') : t('，{score} 分', { score: model.score }),
          })
        : t('模型评审：未做（结论只由规则决定）'),
    ),
  );
  ui.qualityBody.replaceChildren(frag);
  openSheet(ui.qualityDialog);
}
/* ── 运行视图：对话 / 任务 / 时间线（C03-2） ─────────────── */

function setRunView(view) {
  const next = ['chat', 'tasks', 'timeline'].includes(view) ? view : 'chat';
  if (state.runView !== next && ui.stage) ui.stage.scrollTop = 0;
  state.runView = next;
  for (const button of ui.runViews?.querySelectorAll('[data-run-view]') || []) {
    button.classList.toggle('is-active', button.dataset.runView === next);
    button.setAttribute('aria-selected', String(button.dataset.runView === next));
    button.tabIndex = button.dataset.runView === next ? 0 : -1;
  }
  const chat = next === 'chat';
  const hasSteps = Boolean(state.run?.steps?.length);
  ui.channels.hidden = !chat || !hasSteps;
  ui.synthesis.hidden = !chat || !state.run?.synthesis;
  if (ui.runTasks) ui.runTasks.hidden = next !== 'tasks';
  if (ui.runTimeline) ui.runTimeline.hidden = next !== 'timeline';
  syncTimelineControls();
}

function renderOverviewState(run) {
  if (!ui.roState) return;
  const runState = String(run.state || '').toUpperCase();
  ui.roState.hidden = !runState;
  ui.roState.dataset.state = runState;
  ui.roState.textContent = t(RUN_TEXT[runState] || runState);
}

function renderOverviewCounts(counts) {
  if (!ui.roCounts) return;
  const stats = overviewStats(counts).map(({ kind, value }) => [
    value,
    t(OVERVIEW_KIND_TEXT[kind] || kind),
    kind,
  ]);
  const countsSig = JSON.stringify(stats);
  if (countsSig === roCountsSig) return;
  roCountsSig = countsSig;
  ui.roCounts.replaceChildren(
    ...stats.map(([value, label, kind]) => {
      const box = elem('div', `ro-stat ro-${kind}`);
      box.append(elem('strong', '', String(value)), elem('span', '', label));
      return box;
    }),
  );
}

function renderOverviewProgress(counts) {
  if (!ui.roProgress) return;
  ui.roProgress.hidden = !counts.total;
  const buckets = overviewBuckets(counts);
  const progressSig =
    JSON.stringify(buckets.map(({ kind, value }) => [kind, value, t(OVERVIEW_KIND_TEXT[kind])])) +
    `|${counts.total}`;
  if (progressSig === roProgressSig) return;
  const active = document.activeElement;
  const focusedKind =
    active && ui.roProgress.contains(active) && active.classList?.contains('ro-seg')
      ? active.dataset.kind || ''
      : '';
  roProgressSig = progressSig;
  ui.roProgress.replaceChildren(
    ...buckets.map(({ kind, value }) => {
      const label = t(OVERVIEW_KIND_TEXT[kind]);
      const percent = Math.round((value / counts.total) * 100);
      const seg = elem('span', `ro-seg ro-seg-${kind}`);
      seg.style.width = `${(value / counts.total) * 100}%`;
      seg.tabIndex = 0;
      seg.dataset.kind = kind;
      seg.setAttribute('role', 'img');
      seg.setAttribute('aria-label', `${label} ${value} / ${counts.total}（${percent}%）`);
      seg.title = `${label} ${value} / ${counts.total}（${percent}%）`;
      return seg;
    }),
  );
  if (focusedKind) {
    [...ui.roProgress.querySelectorAll('.ro-seg')]
      .find((seg) => seg.dataset.kind === focusedKind)
      ?.focus({ preventScroll: true });
  }
}

function renderOverviewNotes(counts) {
  if (ui.roProgressNote) {
    ui.roProgressNote.hidden = !counts.total;
    ui.roProgressNote.textContent = counts.total
      ? t('按任务状态分布 · 共 {n} 个任务', { n: counts.total })
      : '';
  }
  if (ui.roHuman) {
    ui.roHuman.hidden = !counts.waiting;
    ui.roHuman.textContent = counts.waiting
      ? t('其中 {n} 个任务需要人工处理，不会自动重试。', { n: counts.waiting })
      : '';
  }
}

function renderOverviewProblem(run, list) {
  // 主要问题只挑一条：同一次运行里五个失败并列，用户只会更不知道先修哪个。
  const bad = list.find((row) => row.failure || ['FAILED', 'TIMED_OUT'].includes(String(row.state)));
  const runError = String(run.error || '');
  let info = null;
  if (bad) {
    info = explainFailure(bad.failure, bad.error);
    if (ui.roProblemTitle) ui.roProblemTitle.textContent = bad.title;
    if (ui.roProblemKind) {
      ui.roProblemKind.textContent = [info.title, info.retryable ? t('可重试') : t('需要修改配置')]
        .filter(Boolean)
        .join(' · ');
    }
  } else if (runError) {
    info = explainFailure(run.synthesis?.failure || null, runError);
    if (ui.roProblemTitle) ui.roProblemTitle.textContent = info.title;
    if (ui.roProblemKind) {
      ui.roProblemKind.textContent = info.retryable ? t('可重试') : t('需要修改配置');
    }
  }
  if (ui.roProblem) ui.roProblem.hidden = !info;
  if (!info) return;
  if (ui.roProblemHelp) ui.roProblemHelp.textContent = info.help;
  if (ui.roTechnical) ui.roTechnical.hidden = !info.raw;
  if (ui.roTechnicalText) {
    ui.roTechnicalText.textContent = [
      info.raw,
      `kind: ${info.kind}`,
      `retryable: ${info.retryable}`,
      bad?.stepId ? `step: ${bad.stepId}` : '',
      run.id ? `run: ${run.id}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }
}

/**
 * 运行概况（UI-04）：把「完成 / 失败 / 跳过 / 阻断 / 待人工」分开报，
 * 再指出主要问题与下一步。一个「完成率」会把失败混进「完成」里。
 */
function renderRunOverview(run, rows) {
  if (!ui.runOverview) return;
  const list = Array.isArray(rows) ? rows : [];
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  const show = Boolean(run) && (list.length > 0 || steps.length > 0);
  ui.runOverview.hidden = !show;
  if (!show) return;

  const counts = overviewCounts(list);
  renderOverviewState(run);
  renderOverviewCounts(counts);
  renderOverviewProgress(counts);
  renderOverviewNotes(counts);
  renderOverviewProblem(run, list);

  const canTasks = list.length > 0;
  if (ui.roActions) ui.roActions.hidden = !canTasks;
  if (ui.roTasks) ui.roTasks.hidden = !canTasks;
  // 产物入口只在真的有时才给：没有产物的按钮点进去是空列表。
  if (ui.roArtifacts) ui.roArtifacts.hidden = ui.artifactsBtn?.hidden !== false;
}

/** 舞台被 resetStage 清空时作废渲染指纹（R2-16）：否则重开同一条运行会跳过重建。 */
function resetRenderCaches() {
  tasksSig = '';
  timelineSig = '';
  roCountsSig = '';
  roProgressSig = '';
}

function focusedTaskStep() {
  const active = document.activeElement;
  if (!active || !ui.runTasks?.contains(active)) return '';
  const row = active.closest?.('.run-task');
  return row?.dataset?.stepId || '';
}

function restoreTaskFocus(stepId) {
  if (!stepId) return;
  const target = [...(ui.runTasks?.querySelectorAll('.run-task[data-step-id]') || [])].find(
    (item) => item.dataset.stepId === stepId,
  );
  if (target) target.focus({ preventScroll: true });
}

/** 构建全部任务行（R2-16 抽出：渲染入口只负责比对指纹与恢复焦点）。 */
function buildTaskList(tasks) {
  const taskFrag = document.createDocumentFragment();
  for (const row of tasks) {
    // 只有能定位到 Agent 输出卡片的才做成按钮。条件/文件/汇合这类没有独立
    // Step 的节点用普通展示行——按钮点了没反应，比不可点更让人困惑。
    const interactive = Boolean(row.stepId);
    const item = document.createElement(interactive ? 'button' : 'div');
    if (interactive) {
      item.type = 'button';
      item.dataset.stepId = row.stepId;
    }
    item.className = interactive ? 'run-task' : 'run-task is-static';
    item.dataset.state = row.state;
    if (row.needsHuman) item.classList.add('is-needs-human');
    const dot = document.createElement('span');
    dot.className = 'rt-dot';
    const main = document.createElement('span');
    main.className = 'rt-main';
    const title = document.createElement('span');
    title.className = 'rt-title';
    title.textContent = row.title;
    const meta = document.createElement('span');
    meta.className = 'rt-meta';
    const bits = [];
    if (row.harness) bits.push(row.harness);
    if (row.attempts > 1) bits.push(t('第 {n} 次', { n: row.attempts }));
    if (row.dependencies.length) bits.push(t('依赖 {list}', { list: row.dependencies.join('、') }));
    if (row.join) {
      const join = joinView(row.join);
      bits.push(t('汇合：{label}', { label: t(join.label) + (join.count ? ` ${join.count}` : '') }));
    }
    if (row.artifactCount) bits.push(t('{n} 个产物', { n: row.artifactCount }));
    meta.textContent = bits.join(' · ');
    main.append(title, meta);

    // 状态与耗时固定靠右：逐行扫状态时不用在长度不同的 meta 里找。
    const aside = document.createElement('span');
    aside.className = 'rt-aside';
    const stateLabel = document.createElement('span');
    stateLabel.className = 'rt-state';
    stateLabel.textContent = row.needsHuman ? t('待人工') : stepText(row.state);
    if (row.needsHuman) stateLabel.classList.add('is-human');
    aside.append(stateLabel);
    if (row.durationMs) {
      const duration = document.createElement('span');
      duration.className = 'rt-duration';
      duration.textContent = t('{s} 秒', { s: (row.durationMs / 1000).toFixed(1) });
      aside.append(duration);
    }
    if (row.error || row.failure) {
      const error = document.createElement('span');
      error.className = 'rt-error';
      // 先说人话（标题 + 原因），原文留在 title 里，展开技术详情才看全文。
      error.textContent = shortFailureText(row.failure, row.error);
      if (row.error) error.title = row.error;
      main.append(error);
    }
    item.append(dot, main, aside);
    if (interactive) {
      item.addEventListener('click', () => {
        setRunView('chat');
        const target = ui.channels.querySelector(`[data-step-id="${row.stepId}"]`);
        target?.scrollIntoView({ block: 'center' });
      });
    } else {
      // 没有输出卡片：说明它是什么，而不是留一个点了没反应的按钮。
      item.title = t('这一步没有独立的输出卡片：依赖、状态与产物见本行');
    }
    taskFrag.append(item);
  }
  return taskFrag;
}

function renderRunViews(run) {
  if (!ui.runViews) return;
  const tasks = buildTaskRows(run);
  renderRunOverview(run, tasks);
  const incoming = buildTimelineRows(run);
  if (state.timelineRunId !== run.id) {
    // 换了一次运行：时间线从头开始；快照满 24 条才认为「可能还有更早的」。
    state.timelineRunId = run.id;
    state.timelineRows = incoming;
    const events = Array.isArray(run.events) ? run.events : [];
    state.timelineCursor = events.length >= 24 ? Number(events[0]?.seq) : null;
    if (!Number.isFinite(state.timelineCursor)) state.timelineCursor = null;
    state.timelineKept = 0;
    state.timelineCapped = false;
  } else {
    // 同一运行的轮询：合并快照里更新过的事件，保留已加载的更早分页。
    state.timelineRows = mergeTimelineRows(state.timelineRows, incoming);
  }
  const timeline = state.timelineRows;
  const has = tasks.length > 0 || timeline.length > 0;
  ui.runViews.hidden = !has;
  if (!has) {
    ui.runTasks.replaceChildren();
    ui.runTimeline.replaceChildren();
    tasksSig = '';
    timelineSig = '';
    roCountsSig = '';
    roProgressSig = '';
    if (ui.runTimelineNote) ui.runTimelineNote.hidden = true;
    if (ui.runTimelineMore) ui.runTimelineMore.hidden = true;
    setRunView('chat');
    return;
  }

  const nextTasksSig = taskRowsSignature(run.id, tasks);
  if (nextTasksSig !== tasksSig) {
    const focusStep = focusedTaskStep();
    ui.runTasks.replaceChildren(buildTaskList(tasks));
    tasksSig = nextTasksSig;
    restoreTaskFocus(focusStep);
  }
  renderTimelineList();
  setRunView(state.runView);
}

/** 时间线列表与「加载更早」按钮共用同一份 state.timelineRows。 */
function renderTimelineList() {
  const sig = timelineRowsSignature(state.timelineRunId, state.timelineRows);
  if (sig !== timelineSig) {
    timelineSig = sig;
    const items = state.timelineRows.map((row) => {
      const li = document.createElement('li');
      li.dataset.state = row.state || '';
      li.dataset.kind = row.kind || '';
      const dot = document.createElement('span');
      dot.className = 'tl-dot';
      const time = document.createElement('span');
      time.className = 'tl-time';
      time.textContent = row.at
        ? new Date(row.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
        : '';
      const text = document.createElement('span');
      text.className = 'tl-text';
      text.textContent = [row.name || row.id || row.kind, row.harnessId, stepText(row.state)]
        .filter(Boolean)
        .join(' · ');
      li.append(dot, time, text);
      if (row.reason) {
        const reason = document.createElement('span');
        reason.className = 'tl-reason';
        reason.textContent = eventReasonText(row.reason);
        li.append(reason);
      }
      return li;
    });
    ui.runTimeline.replaceChildren(...items);
  }
  syncTimelineControls();
}

/** 时间线的完整性说明与翻页按钮：只在时间线视图里出现。 */
function syncTimelineControls() {
  const inView = state.runView === 'timeline';
  const hasRows = state.timelineRows.length > 0;
  if (ui.runTimelineMore) {
    ui.runTimelineMore.hidden = !inView || !hasRows || state.timelineCursor == null;
    ui.runTimelineMore.disabled = state.timelineLoading;
    ui.runTimelineMore.textContent = state.timelineLoading ? t('正在加载…') : t('加载更早的事件');
  }
  if (!ui.runTimelineNote) return;
  ui.runTimelineNote.hidden = !inView;
  const parts = [
    hasRows
      ? t('时间线已加载 {n} 条；快照只带最近 24 条，更早的完整历史见审计记录。', {
          n: state.timelineRows.length,
        })
      : t('这次运行还没有可显示的事件。'),
  ];
  if (state.timelineCapped) {
    parts.push(t('（本次运行内存里最多保留最近 {n} 条事件）', { n: 200 }));
  }
  ui.runTimelineNote.textContent = parts.join(' ');
}

/** U02：按 seq 游标向更早的方向翻页，合并进当前时间线。 */
async function loadOlderEvents() {
  const run = state.run;
  if (!run || state.timelineCursor == null || state.timelineLoading) return;
  state.timelineLoading = true;
  syncTimelineControls();
  try {
    const data = await api(
      `/api/runs/${encodeURIComponent(run.id)}/events?limit=50&before=${state.timelineCursor}`,
    );
    const older = buildTimelineRows({ events: data.events || [] });
    // 已加载的行更新（快照更新过状态），重复时以现有行为准。
    state.timelineRows = mergeTimelineRows(older, state.timelineRows);
    state.timelineCursor = data.nextBefore ?? null;
    state.timelineKept = Number(data.kept) || 0;
    state.timelineCapped = data.capped === true;
    renderTimelineList();
  } catch (error) {
    toast(errText(error), 'error');
  } finally {
    state.timelineLoading = false;
    syncTimelineControls();
  }
}

function applyRun(run) {
  if (!run) return;
  state.run = run;
  state.currentRunId = run.id;

  for (const step of Array.isArray(run.steps) ? run.steps : []) channelsController.syncChannel(step);
  channelsController.syncChannelLayout(run);
  channelsController.syncSynthesis(run);
  renderRunViews(run);

  const hasSteps = Array.isArray(run.steps) && run.steps.length > 0;
  // 只要这个 run 已经建立就让出舞台，不再等第一个字符到达——
  // 否则排队那几秒里中央还挂着模式说明，看着像没发出去。
  ui.emptyState.hidden = true;
  // 任务/时间线视图下对话卡片是收起的：这里再无条件展开，每次轮询都会把
  // 两套内容同时铺在台上（视图切换立刻被下一次 applyRun 覆盖）。
  ui.channels.hidden = !hasSteps || state.runView !== 'chat';

  updateHeader(run);
  syncRunControls();
  composerController.refresh();
  syncRunProjectNote({ state, ui });
}

function settleRunUI(run, options = {}) {
  // 「谁在跑」必须最先收尾，而且不能被下面的 settled 短路掉：
  // 你可能正翻着别的会话，屏幕上这一张定格了，不等于后台那次跑完了。
  if (run && state.liveRunId === run.id) {
    state.liveRunId = null;
    stopHistoryWatch();
    // 用 refreshComposer 而不是 syncRunControls：发送按钮上的「运行中」要跟着变回「发送」。
    composerController.refresh();
  }
  if (state.settled) return;
  state.settled = true;
  syncRunControls();
  composerController.refresh();
  if (!TERMINAL.has(run.state)) return;
  // 只有整次任务失败才弹错误。单个 Agent 失败但整体跑完（partial）时，
  // 弹一个红框会把「有结果可用」说成「全挂了」。
  if (!options.silent && (run.state === 'FAILED' || run.state === 'TIMED_OUT')) {
    toast(
      t('本次协作{status}{note}', {
        status: runText(run.state, run.outcome),
        note: runNoteText(run) ? t('：{note}', { note: runNoteText(run) }) : '',
      }),
      'error',
    );
  }
  // 运行结束后停掉轮询，但如果面板还开着，再取一次最终状态。
  stopBoardRefresh();
  if (state.boardOpen) refreshBoard().catch((error) => noteBackgroundError('黑板刷新', error));
  refreshHistory().catch((error) => noteBackgroundError('历史刷新', error));
}

/**
 * 用服务端快照更新最近记录，但保住「服务端还没看到的那一次」。
 *
 * 刚发起的运行可能比快照晚几十毫秒；整表替换会让它在侧栏闪一下消失，
 * 更糟的是 live 判断查不到它，会把一个正在跑的会话当成已经结束、把底栏解锁。
 */
function mergeRunList(list) {
  const seen = new Set(list.map((item) => item.id));
  const pending = state.runs.filter((item) => item.id === state.liveRunId && !seen.has(item.id));
  state.runs = pending.length ? [...pending, ...list] : list;
}

/**
 * 崩溃恢复（A-406）。
 *
 * 只提示、不自动开跑：一次只读巡检不该在后台启动一队 CLI。用户点「继续执行」
 * 才真正创建恢复运行；需要确认的（中断时正在写的节点）先问一句。
 */
function setRecoveryBusy(busy) {
  recoveryBusy = busy;
  setButtonsBusy([ui.recoveryApply, ui.recoveryDrop], busy);
}

async function loadRecovery() {
  if (!ui.recoveryBar) return;
  let entries = [];
  try {
    const data = await api('/api/recovery');
    entries = Array.isArray(data.entries) ? data.entries : [];
  } catch (error) {
    // 老服务端没有这个接口（404）才是「没有可恢复的运行」。其它失败
    // （断网、超时、500）不能静默：留下诊断并保留恢复条现状（C-04）。
    if (error?.status === 404 || error?.code === 'not_found') ui.recoveryBar.hidden = true;
    else noteBackgroundError('恢复提示加载', error);
    return;
  }
  state.recoveryEntries = entries;
  renderRecoveryBadge();
  if (!entries.length) {
    ui.recoveryBar.hidden = true;
    return;
  }
  const first = entries[0];
  const counts = first.counts || {};
  ui.recoveryText.textContent =
    entries.length === 1
      ? t('上一次运行被打断：已完成 {reuse} 个节点，还有 {rest} 个没跑完。', {
          reuse: counts.reuse || 0,
          rest: (counts.pending || 0) + (counts.interrupted || 0) + (counts.failed || 0),
        })
      : t('有 {n} 次运行被打断，可以接着执行。', { n: entries.length });
  ui.recoveryBar.hidden = false;
}

async function applyRecovery() {
  const first = (state.recoveryEntries || [])[0];
  if (!first || recoveryBusy) return;
  if (first.needsConfirmation) {
    // 中断时正在执行：写盘结果未知。重跑可能重复写同一批文件，必须问一句。
    const ok = await askConfirm({
      title: t('继续中断的运行'),
      message: t('「{id}」在中断时正在执行。', { id: first.runId }),
      detail: t('重跑可能重复写入文件；不能确定写盘结果时，先检查产物再继续。'),
      confirmLabel: t('继续运行'),
      danger: true,
    });
    if (!ok || recoveryBusy) return;
  }
  setRecoveryBusy(true);
  try {
    const data = await api(`/api/recovery/${first.runId}`, {
      method: 'POST',
      body: first.needsConfirmation ? { force: true, reason: '桌面端确认恢复' } : {},
    });
    if (data.nothing) toast(t('没有需要继续的部分。'));
    else toast(t('已恢复为运行 {id}。', { id: data.run?.id || '' }));
    await loadRecovery();
    await refreshHistory();
    if (data.run?.id) runAction(() => loadRun(data.run.id), { label: '打开恢复的运行' });
  } catch (error) {
    toast(errText(error), 'error');
    // 失败也重扫一次：可能已经被别的窗口处理掉了。
    await loadRecovery();
  } finally {
    setRecoveryBusy(false);
  }
}

async function dropRecovery() {
  const first = (state.recoveryEntries || [])[0];
  if (!first || recoveryBusy) return;
  const ok = await askConfirm({
    title: t('忽略这次恢复'),
    message: t('忽略这次恢复？'),
    detail: t('运行会保持失败记录，已经产生的产物不会回滚。'),
    confirmLabel: t('忽略恢复'),
    danger: true,
  });
  if (!ok || recoveryBusy) return;
  setRecoveryBusy(true);
  try {
    await api(`/api/recovery/${first.runId}`, { method: 'DELETE' });
    await loadRecovery();
  } catch (error) {
    toast(errText(error), 'error');
  } finally {
    setRecoveryBusy(false);
  }
}

async function refreshHistory() {
  try {
    const data = await api('/api/state');
    if (Array.isArray(data.runs)) mergeRunList(data.runs);
    renderHistory();
  } catch {
    /* 历史刷新失败不影响当前视图 */
  }
}

/**
 * 运行期间让最近记录保持是活的。
 *
 * 两件事都靠它：
 *  1. 翻历史时列表不能是死的 —— 新会话要冒出来，状态要跟着变；
 *  2. 你切到别的会话后，那条流已经断了，没人再告诉你它跑完了。没有这个轮询，
 *     「运行中」会一直挂着，发送按钮永远解锁不了，停止按钮也一直显示着。
 */
function startHistoryWatch() {
  stopHistoryWatch();
  const watched = state.liveRunId;
  if (!watched) return;
  const seq = ++state.watchSeq;
  state.historyTimer = window.setInterval(async () => {
    if (seq !== state.watchSeq || state.liveRunId !== watched) {
      stopHistoryWatch();
      return;
    }
    try {
      const data = await api('/api/state');
      // 请求回来时这一份可能已经过期：表被停掉或重起过，或者 live 换了人。
      // clearInterval 拦不住在途的请求，只能在这里比对代号，过期就整份丢弃 ——
      // 否则上一轮的旧快照会把刚发起的那次运行清掉，底栏就此解锁。
      if (seq !== state.watchSeq || state.liveRunId !== watched) return;
      if (Array.isArray(data.runs)) mergeRunList(data.runs);
      const live = state.runs.find((item) => item.id === watched);
      if (!live || TERMINAL.has(live.state)) {
        // 屏幕上正看着它的话，流会自己把最后一帧和结束事件送到；这里只负责解锁。
        state.liveRunId = null;
        stopHistoryWatch();
        composerController.refresh();
      }
      renderHistory();
    } catch {
      /* 本地服务短暂不可用时不打断当前视图，下一轮再试 */
    }
  }, 3000);
}

function stopHistoryWatch() {
  if (state.historyTimer) window.clearInterval(state.historyTimer);
  state.historyTimer = null;
  // 停表也作废在途的那一次：它回来时不该再动任何状态。
  state.watchSeq += 1;
}

function runsSignature(list) {
  return (Array.isArray(list) ? list : [])
    .map((run) => [run.id, run.state, run.outcome || '', run.title || '', run.projectId || ''].join(':'))
    .join('|');
}

/** 空闲时只在列表真的变了才重绘，避免每 15 秒无谓重建侧栏。 */
async function refreshHistoryIfChanged() {
  try {
    const data = await api('/api/state');
    if (!Array.isArray(data.runs)) return;
    const before = runsSignature(state.runs);
    mergeRunList(data.runs);
    if (runsSignature(state.runs) !== before) renderHistory();
  } catch {
    /* 下一轮再试；不打断当前输入 */
  }
}

let idleHistoryTimer = null;

/**
 * 停留在会话视图且没有活动运行时，慢速补一次最近记录（R2-12 剩余）：
 * 触发器调度或别的窗口新建的运行，不必等下一次发送/刷新才出现在侧栏。
 */
function startIdleHistoryWatch() {
  if (idleHistoryTimer) return;
  idleHistoryTimer = window.setInterval(() => {
    if (document.body.dataset.view !== 'sessions') return;
    if (document.visibilityState && document.visibilityState !== 'visible') return;
    if (state.liveRunId) return; // 有活动运行时由 3 秒的 startHistoryWatch 负责
    refreshHistoryIfChanged();
  }, 15000);
}

/** 侧栏「会话」上的待恢复计数：别的视图里也能看见有事等着。 */
function renderRecoveryBadge() {
  const count = (state.recoveryEntries || []).length;
  if (ui.navRecoveryBadge) {
    ui.navRecoveryBadge.hidden = count === 0;
    ui.navRecoveryBadge.textContent = String(count);
  }
  ui.navSessions?.classList.toggle('is-alert', count > 0);
}
