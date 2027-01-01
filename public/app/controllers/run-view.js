/* eslint-disable max-lines -- 运行视图渲染集中一处，新增待人工处理入口后略超 800 行。 */
/* icolink · 运行视图（P-310 / A-406 / O-208）
   标题与预算、运行概况（含可折叠任务明细）、历史轮询、恢复条、质量面板。
   这一层把运行快照画成人能读的东西，不负责建立连接或取消运行。

   迁移说明：函数体从 app.js 原样搬来，依赖经 ctx 注入、别名保持原调用名。 */

import { t } from '../../i18n.js';
import {
  buildTaskRows,
  OVERVIEW_KIND_TEXT,
  overviewCounts,
  overviewBuckets,
  overviewStats,
  participantCount,
  taskRowsSignature,
} from '../../run-views.js';
import { progressOf } from '../../progress.js';
import { elem, openSheet, setButtonsBusy } from '../dom.js';
import { askConfirm } from '../../confirm.js';
import { explainFailure, shortFailureText } from '../../diagnostics.js';
import { joinView } from '../../workflow-preview.js';
import { buildQualityDetailSections } from '../quality-details.js';
import { createActionRunner, noteBackgroundError } from '../action-runner.js';
import { appendUsageChips, budgetRowLabel, budgetRowNote, budgetRowValue } from './budget.js';
import { createDecisionController } from './decision.js';
import { activityLine, taskWaitLine } from '../activity-model.js';
import {
  qualityModelReviewDetails,
  qualityModelReviewHeadline,
  qualityReasonLines,
  qualityStatusItems,
  runNoteText,
  threadRootPrompt,
} from '../format.js';

let ui, state, TERMINAL, RUN_TEXT;
let api, toast, errText, runAction;
let firstLine, runText, stepText, isRunActive;
let harnessLabel = (id) => id;
let loadRun, renderHistory, syncRunControls, refreshBoard, stopBoardRefresh;
let channelsController, composerController, recoveryBusy, evidenceController;
let trackActiveRun, syncActiveRuns;
let decisionController = null;
let onRunUpdated = () => {};
let onRunSettled = () => {};
// 渲染指纹（R2-16）与恢复条在途标志（C-05）。
let tasksSig = '',
  roCountsSig = '',
  roProgressSig = '';
export function createRunViewController(ctx) {
  ({ ui, state, TERMINAL, RUN_TEXT, channelsController, composerController, evidenceController } = ctx);
  harnessLabel = typeof ctx.harnessLabel === 'function' ? ctx.harnessLabel : (id) => id;
  api = ctx.request;
  toast = ctx.notify;
  errText = ctx.errorText;
  decisionController = createDecisionController({
    request: api,
    notify: toast,
    errorText: errText,
    state,
    ui,
    applyRun: (run) => applyRun(run),
    refreshStats: ctx.refreshStats,
    loadRun: ctx.loadRun,
  });
  decisionController.bind();
  runAction = createActionRunner({ notify: toast, errorText: errText });
  firstLine = ctx.firstLine;
  runText = ctx.runText;
  stepText = ctx.stepText;
  isRunActive = ctx.isRunActive;
  loadRun = ctx.loadRun;
  renderHistory = ctx.renderHistory;
  syncRunControls = ctx.syncRunControls;
  refreshBoard = ctx.refreshBoard;
  stopBoardRefresh = ctx.stopBoardRefresh;
  trackActiveRun = ctx.trackActiveRun;
  syncActiveRuns = ctx.syncActiveRuns;
  onRunUpdated = typeof ctx.onRunUpdated === 'function' ? ctx.onRunUpdated : () => {};
  onRunSettled = typeof ctx.onRunSettled === 'function' ? ctx.onRunSettled : () => {};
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
    resetRenderCaches,
    applyRecovery,
    dropRecovery,
    refreshBudget: (run) => renderBudget(run || state.run),
    decideBudget,
    openQuality,
  };
}

function runProgressText(run) {
  // F1：执行中只报“在做什么”的计数；轮次/更新时间/全局队列等元信息不再堆在标题下。
  if (TERMINAL.has(String(run?.state || ''))) return '';
  const progress = progressOf(run);
  const bits = [];
  if (progress.completed) bits.push(t('已完成 {n}', { n: progress.completed }));
  if (progress.running) bits.push(t('执行中 {n}', { n: progress.running }));
  if (progress.waiting) bits.push(t('等待中 {n}', { n: progress.waiting }));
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

/** P1-7：无任务图运行有失败/未完成/未执行参与者时可原地重跑。 */
function canRerunSteps(run) {
  if (!run || isRunActive()) return false;
  if (Array.isArray(run.graph?.tasks) && run.graph.tasks.length) return false;
  if (!['broadcast', 'relay', 'roundtable'].includes(String(run.mode || ''))) return false;
  const steps = (Array.isArray(run.steps) ? run.steps : []).filter((step) => step.deliverable !== false);
  const harnessCount = Array.isArray(run.harnessIds) ? run.harnessIds.length : 0;
  if (!steps.length) return harnessCount > 0;
  const incomplete = steps.some((step) => step.state !== 'COMPLETED' || Number(step.outputLength) === 0);
  const relayMissing = String(run.mode) === 'relay' && steps.length < harnessCount;
  return incomplete || relayMissing;
}

/* ── 输入材料（A-408） ─────────────────────────────────── */

/** 材料状态的界面文案。状态码来自 src/materials.js，这里只负责说出来。 */
/** 「更多」里全是隐藏项时，连入口一起收起。 */
function syncRunMore(ui) {
  if (!ui.runMore) return;
  const moreEmpty =
    ui.resumeBtn.hidden &&
    (!ui.rerunStepsBtn || ui.rerunStepsBtn.hidden) &&
    ui.saveTemplateBtn.hidden &&
    ui.branchBtn.hidden &&
    ui.exportBtn.hidden &&
    (!ui.eventsPersistBtn || ui.eventsPersistBtn.hidden) &&
    (!ui.compareBtn || ui.compareBtn.hidden) &&
    (!ui.runCompareBtn || ui.runCompareBtn.hidden);
  ui.runMore.hidden = moreEmpty;
  if (moreEmpty && ui.runMoreMenu) {
    ui.runMoreMenu.hidden = true;
    ui.runMoreBtn?.setAttribute('aria-expanded', 'false');
  }
}

/** C3：运行级事件落盘开关与状态提示（显式 true/false，null 跟随全局设置）。 */
function renderEventsPersist(run) {
  const explicit = typeof run?.persistEvents === 'boolean' ? run.persistEvents : null;
  const globalOn = state.settings?.events?.persist === 'on';
  const active = explicit === true || (explicit !== false && globalOn);
  if (ui.eventsPersistBtn) {
    ui.eventsPersistBtn.hidden = !run;
    if (ui.eventsPersistLabel) {
      ui.eventsPersistLabel.textContent = active ? t('关闭事件落盘') : t('开启事件落盘');
    }
  }
  if (!ui.roEventsPersist) return;
  if (!run) {
    ui.roEventsPersist.hidden = true;
    ui.roEventsPersist.textContent = '';
    return;
  }
  let text = '';
  if (explicit === true) text = t('事件落盘：已开启（本运行）');
  else if (explicit === false) text = t('事件落盘：已关闭（本运行）');
  else if (globalOn) text = t('事件落盘：跟随全局设置（开启）');
  else text = t('事件落盘：关闭（默认）');
  const result = state.eventsPersistResult;
  if (result && result.runId === run.id && result.enabled) {
    if (result.persisted) {
      text += ` ${result.truncated ? t('· 已落盘（达到上限，较早事件未保留）') : t('· 已落盘')}`;
    } else {
      text += ` ${t('· 落盘失败：{reason}', { reason: eventSpillReason(result.reason) })}`;
    }
  }
  ui.roEventsPersist.hidden = false;
  ui.roEventsPersist.textContent = text;
}

function eventSpillReason(code) {
  if (code === 'write_failed') return t('无法写入事件文件，请检查数据目录是否可写');
  if (code === 'corrupt') return t('已有事件文件损坏或不可读');
  if (code === 'missing') return t('尚未生成事件文件');
  return code ? t('原因：{reason}', { reason: code }) : t('未知原因');
}

function hasQualityIssue(run) {
  return Boolean(run.quality && run.quality.verdict && run.quality.verdict !== 'ok');
}

/** 运行抬头的事实串（F1 极简）：状态 + 参与者数量 + 质量提示，不堆模式/轮次/任务数。 */
function headerSummaryParts(run) {
  // G4.2：简单只读直跑抬头只留状态，不显示参与者数量等技术信息。
  if (run?.simpleRun === true) return [runText(run.state, run.outcome)];
  const followupLabel =
    run.followup && run.followup.mode === 'continue' && run.state === 'CANCELLED'
      ? runNoteText(run) || t('已中断 · 已按你的新要求接续')
      : '';
  const parts = [followupLabel || runText(run.state, run.outcome)];
  const participants = participantCount(run);
  if (participants > 1 || Array.isArray(run.harnessIds)) {
    parts.push(t('{n} 个参与者', { n: participants }));
  }
  if (hasQualityIssue(run)) {
    parts.push(
      t('质量：{verdict}', {
        verdict: run.quality.verdict === 'defective' ? t('有问题') : t('需要留意'),
      }),
    );
  }
  return parts;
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
  if (ui.artifactsCount) ui.artifactsCount.textContent = artifacts.length ? String(artifacts.length) : '';
  ui.resumeBtn.hidden = !canResumeRun();
  if (ui.rerunStepsBtn) ui.rerunStepsBtn.hidden = !canRerunSteps(run);
  // 存为模板：跑完的、有任务图的运行才谈得上「把流程留下来」。
  ui.saveTemplateBtn.hidden = !(
    run &&
    !isRunActive() &&
    Array.isArray(run.graph?.tasks) &&
    run.graph.tasks.length > 0
  );
  ui.branchBtn.hidden = !canBranchRun();
  if (ui.compareBtn) ui.compareBtn.hidden = !run;
  if (ui.runCompareBtn) ui.runCompareBtn.hidden = !run;
  // 工作空间（P-308）与导出（P-307）：只要在看一次运行就可用。
  ui.workspaceBtn.hidden = false;
  ui.exportBtn.hidden = false;
  renderEventsPersist(run);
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
  // 只有真的配置了预算上限（或正在等待预算授权）才在顶栏显示预算条；
  // 没设上限时连 Token/费用「未知」与周/月累计都不常驻，明细收进「成本与预算」popover。
  const configured = rows.some((row) => row.limit != null);
  const usage = state.runBudgetUsage?.forRunId === run?.id ? state.runBudgetUsage : null;
  if (!configured && !budget?.paused) {
    strip.hidden = true;
    strip.replaceChildren();
    return;
  }
  // 已配置预算时，Token/费用即使没有单项上限也显示（有回报显示真实用量，没回报显示「未知」）。
  const shown = rows.filter(
    (row) =>
      row.limit != null || row.key === 'maxTokens' || row.key === 'maxCostUsd' || row.source === 'unknown',
  );
  strip.hidden = false;
  const frag = document.createDocumentFragment();
  for (const row of shown) {
    const source = ['measured', 'estimated', 'unknown'].includes(row.source) ? row.source : 'unknown';
    const chip = elem('span', `budget-chip budget-${row.status} budget-source-${source}`);
    chip.dataset.source = source;
    // 三态在界面上明确区分：未知直接显示「未知」，估算/实测带文字标记，
    // 不再把只有 Token 的旧记录显示成确定的 $0.0000。
    const showsSource = (row.key === 'maxTokens' || row.key === 'maxCostUsd') && source !== 'unknown';
    const baseValue = budgetRowValue(row);
    const valueText =
      showsSource && source === 'estimated'
        ? `${baseValue}${t('（估算）')}`
        : showsSource && source === 'measured'
          ? `${baseValue}${t('（实测）')}`
          : baseValue;
    const noteText = budgetRowNote(row, source);
    chip.append(elem('span', 'budget-label', budgetRowLabel(row)), elem('span', 'budget-value', valueText));
    // 说明放 title 而不是铺在界面上：正常状态下没人要读它，但怀疑的时候
    // 必须能查「这个数是怎么来的」。
    chip.title = noteText;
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
  if (usage && configured) appendUsageChips(frag, usage, { compact: true });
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
 * 质量面板（O-208 / A-03）。
 *
 * 运行说明里只放得下第一条原因，而规则检查通常一次给出好几条。这里把完整
 * 报告摊开：状态标签、每条规则原因、规则明细与模型评审原文——模型评审的
 * 真实字段只在 present 时显示，缺了写「未做」，不补 0、也不参与规则 verdict。
 */
function openQuality() {
  const run = state.run;
  if (!run || !run.quality) return;
  const quality = run.quality;
  ui.qualitySub.textContent =
    quality.verdict === 'defective' ? t('规则检查发现需要修正的问题') : t('规则检查发现需要留意的地方');
  const frag = document.createDocumentFragment();
  const statuses = qualityStatusItems(run);
  if (statuses.length) {
    frag.append(elem('p', 'field-note quality-status', statuses.map((item) => item.label).join(' · ')));
  }
  const reasons = qualityReasonLines(quality);
  if (!reasons.length) {
    frag.append(elem('p', 'field-note', t('这次检查没有记下具体原因。')));
  } else {
    const list = elem('ol', 'quality-list');
    for (const line of reasons) list.append(elem('li', null, line));
    frag.append(list);
  }
  const model = quality.modelReview;
  frag.append(elem('p', 'field-note quality-model-headline', qualityModelReviewHeadline(model)));
  const details = qualityModelReviewDetails(model);
  if (details.length) {
    const list = elem('ul', 'quality-model-details');
    for (const line of details) list.append(elem('li', null, line));
    frag.append(list);
  }
  frag.append(...buildQualityDetailSections(run, quality, { harnessLabel }));
  if (ui.qualityDialog) {
    const jump = elem('button', 'btn btn-quiet btn-sm quality-evidence-link', t('在证据面板查看任务与质量'));
    jump.type = 'button';
    jump.addEventListener('click', () => {
      if (ui.qualityDialog.open) ui.qualityDialog.close();
      evidenceController?.open?.({ tab: 'tasks' });
    });
    frag.append(jump);
  }
  ui.qualityBody.replaceChildren(frag);
  openSheet(ui.qualityDialog);
}
/* ── 运行概况（对话 + 任务明细整合在概况里，不再有独立页签） ── */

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
      const segLabel = t('{label} {value} / {total}（{percent}%）', {
        label,
        value,
        total: counts.total,
        percent,
      });
      seg.setAttribute('aria-label', segLabel);
      seg.title = segLabel;
      return seg;
    }),
  );
  if (focusedKind) {
    [...ui.roProgress.querySelectorAll('.ro-seg')]
      .find((seg) => seg.dataset.kind === focusedKind)
      ?.focus({ preventScroll: true });
  }
}

function renderOverviewNotes(counts, list) {
  if (ui.roProgressNote) {
    ui.roProgressNote.hidden = !counts.total;
    ui.roProgressNote.textContent = counts.total
      ? t('按任务状态分布 · 共 {n} 个任务', { n: counts.total })
      : '';
  }
  if (ui.roHuman) {
    ui.roHuman.hidden = !counts.waiting;
    ui.roHuman.replaceChildren();
    if (counts.waiting) {
      ui.roHuman.append(
        document.createTextNode(t('有 {n} 个步骤没有顺利完成，需要你决定怎么继续。', { n: counts.waiting })),
      );
      const first = (Array.isArray(list) ? list : []).find((row) => row?.needsHuman === true);
      if (!first) return;
      const handle = document.createElement('button');
      handle.type = 'button';
      handle.className = 'btn btn-primary btn-sm ro-human-btn';
      handle.dataset.action = 'needs-human-overview';
      handle.textContent = t('去处理');
      handle.addEventListener('click', () => {
        window.dispatchEvent(
          new CustomEvent('icolink:open-node', {
            detail: { runId: state.currentRunId || state.run?.id || '', nodeId: first.id },
          }),
        );
      });
      ui.roHuman.append(handle);
    }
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
  renderOverviewNotes(counts, list);
  renderOverviewProblem(run, list);
  renderRunConflicts(run);

  const canTasks = list.length > 0;
  if (ui.roDetails) ui.roDetails.hidden = !canTasks;
  if (ui.roDetailsCount) ui.roDetailsCount.textContent = list.length ? String(list.length) : '';
  // 产物入口只在真的有时才给：直接读本次运行数据，不依赖尚未更新的顶部按钮。
  const hasArtifacts = Array.isArray(run?.artifacts) && run.artifacts.length > 0;
  if (ui.roArtifacts) ui.roArtifacts.hidden = !hasArtifacts;
  // 动作区只服务「查看已有产物」；没有产物时整行收起，不留一条空行。
  if (ui.roActions) ui.roActions.hidden = !hasArtifacts;
}

const CONFLICT_REASON_TEXT = {
  overlap: '重叠写入',
  base_changed: '基线已变化',
  unsafe_path: '路径不安全',
  unsafe_target: '目标路径不安全',
  source_missing: '任务文件缺失',
  source_changed: '任务文件已变化',
  merge_failed: '合并失败',
  merge_rollback_failed: '回滚未完成',
  conflict: '其他冲突',
};

function conflictReasonText(reason) {
  return t(CONFLICT_REASON_TEXT[reason] || CONFLICT_REASON_TEXT.conflict);
}

function renderRunConflicts(run) {
  if (!ui.roConflicts) return;
  const conflicts = Array.isArray(run?.mergeReport?.conflicts) ? run.mergeReport.conflicts : [];
  ui.roConflicts.hidden = conflicts.length === 0;
  if (!conflicts.length) {
    ui.roConflictsList?.replaceChildren();
    if (ui.roConflictsList) ui.roConflictsList.dataset.sig = '';
    return;
  }
  const open = conflicts.filter((item) => item && item.resolved !== true).length;
  if (ui.roConflictsCount) {
    ui.roConflictsCount.textContent = open ? t('{n} 个待处理', { n: open }) : t('已处理');
  }
  if (!ui.roConflictsList) return;
  const sig = JSON.stringify(
    conflicts.map((item) => [
      item.path,
      item.taskId,
      item.otherTaskId || '',
      item.reason,
      item.resolved === true,
    ]),
  );
  if (ui.roConflictsList.dataset.sig === sig) return;
  ui.roConflictsList.dataset.sig = sig;
  const frag = document.createDocumentFragment();
  const note = document.createElement('p');
  note.className = 'ro-conflict-note';
  note.textContent = t(
    '冲突不会自动覆盖；请选择保留基线、采用任务结果或标记已处理。工作区隔离只是文件可见范围与冲突控制，不是安全沙箱。',
  );
  frag.append(note);
  for (const item of conflicts) {
    const row = document.createElement('div');
    row.className = `conflict-row${item.resolved === true ? ' is-resolved' : ''}`;
    row.dataset.conflictPath = item.path || '';
    row.dataset.conflictTask = item.taskId || '';
    const head = document.createElement('div');
    head.className = 'conflict-head';
    const pathEl = document.createElement('code');
    pathEl.className = 'conflict-path';
    pathEl.textContent = item.path || '';
    const meta = document.createElement('span');
    meta.className = 'conflict-meta';
    meta.textContent = [
      conflictReasonText(item.reason),
      t('任务：{id}', { id: item.taskId || '' }),
      item.otherTaskId ? t('另一任务：{id}', { id: item.otherTaskId }) : '',
    ]
      .filter(Boolean)
      .join(' · ');
    head.append(pathEl, meta);
    row.append(head);
    const actions = document.createElement('div');
    actions.className = 'conflict-actions';
    if (item.resolved === true) {
      const done = document.createElement('span');
      done.className = 'conflict-done';
      done.textContent = t('已处理');
      actions.append(done);
    } else {
      const choices = [
        ['keep-base', '保留基线'],
        ['accept-task', '采用任务结果'],
        ['mark-resolved', '标记已处理'],
      ];
      for (const [action, label] of choices) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `btn btn-quiet btn-sm conflict-action-${action}`;
        btn.dataset.conflictAction = action;
        btn.textContent = t(label);
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          const runId = state.currentRunId || run.id;
          try {
            const data = await api(`/api/runs/${encodeURIComponent(runId)}/conflicts`, {
              method: 'POST',
              body: { taskId: item.taskId, path: item.path, action },
            });
            if (data?.run) applyRun(data.run);
            else await loadRun(runId);
            toast(t('已记录'));
          } catch (error) {
            toast(errText(error), 'error');
          } finally {
            btn.disabled = false;
          }
        });
        actions.append(btn);
      }
    }
    row.append(actions);
    frag.append(row);
  }
  ui.roConflictsList.replaceChildren(frag);
}

/** 舞台被 resetStage 清空时作废渲染指纹（R2-16）：否则重开同一条运行会跳过重建。 */
function resetRenderCaches() {
  tasksSig = '';
  roCountsSig = '';
  roProgressSig = '';
  if (ui.roConflictsList) ui.roConflictsList.dataset.sig = '';
  evidenceController?.reset();
  decisionController?.render(state.run);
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
  const focusable = target?.querySelector?.('.rt-main-btn') || target;
  if (focusable) focusable.focus({ preventScroll: true });
}

/** 构建全部任务行（R2-16 抽出：渲染入口只负责比对指纹与恢复焦点）。 */
// eslint-disable-next-line complexity -- 任务行按普通/需要人工/静态分支组装，集中一处。
function buildTaskList(tasks) {
  const taskFrag = document.createDocumentFragment();
  for (const row of tasks) {
    // 只有能定位到 Agent 输出卡片的才做成按钮。条件/文件/汇合这类没有独立
    // Step 的节点用普通展示行——按钮点了没反应，比不可点更让人困惑。
    const interactive = Boolean(row.stepId);
    const needsHuman = row.needsHuman === true;
    const item = document.createElement(needsHuman ? 'div' : interactive ? 'button' : 'div');
    if (interactive) {
      item.type = 'button';
      item.dataset.stepId = row.stepId;
    } else if (needsHuman && row.stepId) {
      item.dataset.stepId = row.stepId;
    }
    item.className = needsHuman
      ? 'run-task is-group is-needs-human'
      : interactive
        ? 'run-task'
        : 'run-task is-static';
    item.dataset.state = row.state;
    if (needsHuman) item.classList.add('is-needs-human');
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
    if (row.harness) bits.push(harnessLabel(row.harness) || row.harness);
    if (row.attempts > 1) bits.push(t('第 {n} 次', { n: row.attempts }));
    if (row.dependencies.length) bits.push(t('依赖 {list}', { list: row.dependencies.join('、') }));
    if (row.join) {
      const join = joinView(row.join);
      bits.push(t('汇合：{label}', { label: t(join.label) + (join.count ? ` ${join.count}` : '') }));
    }
    if (row.artifactCount) bits.push(t('{n} 个产物', { n: row.artifactCount }));
    if (row.workspace) {
      if (row.workspace.changeCount) bits.push(t('隔离：{n} 项变更', { n: row.workspace.changeCount }));
      if (row.workspace.conflictCount) bits.push(t('{n} 个冲突', { n: row.workspace.conflictCount }));
      if (row.workspace.skippedCount) bits.push(t('跳过 {n} 项', { n: row.workspace.skippedCount }));
    }
    meta.textContent = bits.join(' · ');
    main.append(title, meta);
    const waitText = taskWaitLine(row);
    const hasStep = Boolean(row.stepId) || Boolean(row.activity);
    const pseudoStep = {
      state: row.stepState || row.state,
      activity: row.activity || null,
      startedAt: row.stepStartedAt || null,
      stateAt: row.stepStateAt || null,
      waitingOn: row.waitingOn || null,
    };
    const line = hasStep
      ? activityLine(pseudoStep, { now: Date.now() })
      : { visible: false, kind: 'waiting', text: '' };
    const activityText = waitText || (line.visible ? line.text : '');
    if (activityText) {
      const activityEl = document.createElement('span');
      activityEl.className = 'rt-activity';
      activityEl.dataset.kind = waitText ? 'waiting' : line.kind;
      if (row.stepId && !waitText) activityEl.dataset.activityStepId = row.stepId;
      activityEl.textContent = activityText;
      main.append(activityEl);
    }

    // 状态与耗时固定靠右：逐行扫状态时不用在长度不同的 meta 里找。
    const aside = document.createElement('span');
    aside.className = 'rt-aside';
    const stateLabel = document.createElement('span');
    stateLabel.className = 'rt-state';
    stateLabel.textContent = row.needsHuman ? t('需要你决定') : stepText(row.state);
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
    const openNode = () => {
      window.dispatchEvent(
        new CustomEvent('icolink:open-node', {
          detail: { runId: state.currentRunId || state.run?.id || '', nodeId: row.id },
        }),
      );
    };
    if (needsHuman) {
      const mainBtn = document.createElement(row.stepId ? 'button' : 'div');
      if (row.stepId) {
        mainBtn.type = 'button';
        mainBtn.dataset.stepId = row.stepId;
        mainBtn.addEventListener('click', () => {
          const target = ui.channels.querySelector(`[data-step-id="${row.stepId}"]`);
          target?.scrollIntoView({ block: 'center' });
        });
      }
      mainBtn.className = 'rt-main-btn';
      mainBtn.append(dot, main, aside);
      const handle = document.createElement('button');
      handle.type = 'button';
      handle.className = 'btn btn-quiet btn-sm rt-human-btn';
      handle.dataset.action = 'needs-human-open';
      handle.dataset.nodeId = row.id;
      handle.textContent = t('去处理');
      handle.setAttribute('aria-label', t('去处理：{title}', { title: row.title }));
      handle.addEventListener('click', (event) => {
        event.stopPropagation();
        openNode();
      });
      item.append(mainBtn, handle);
    } else {
      item.append(dot, main, aside);
      if (interactive) {
        item.addEventListener('click', () => {
          const target = ui.channels.querySelector(`[data-step-id="${row.stepId}"]`);
          target?.scrollIntoView({ block: 'center' });
        });
      } else {
        // 没有输出卡片：说明它是什么，而不是留一个点了没反应的按钮。
        item.title = t('这一步没有独立的输出卡片：依赖、状态与产物见本行');
      }
    }
    taskFrag.append(item);
  }
  return taskFrag;
}

function renderRunViews(run) {
  const tasks = buildTaskRows(run);
  renderRunOverview(run, tasks);
  if (ui.roDetails) {
    ui.roDetails.hidden = tasks.length === 0;
    if (!tasks.length) {
      ui.roDetails.open = false;
      ui.runTasks?.replaceChildren();
    }
  }
  const nextTasksSig = taskRowsSignature(run.id, tasks);
  if (nextTasksSig !== tasksSig) {
    const focusStep = focusedTaskStep();
    ui.runTasks?.replaceChildren(buildTaskList(tasks));
    tasksSig = nextTasksSig;
    restoreTaskFocus(focusStep);
  }
}

function applyRun(run) {
  if (!run) return;
  trackActiveRun?.(run);
  state.run = run;
  state.currentRunId = run.id;
  // G4.2：简单只读直跑用对话单栏结果视图：隐藏右栏工作流、画布开关与证据/工作空间/黑板工具。
  document.body.classList.toggle('is-simple-run', run.simpleRun === true);

  for (const step of Array.isArray(run.steps) ? run.steps : []) channelsController.syncChannel(step);
  channelsController.syncChannelLayout(run);
  channelsController.syncSynthesis(run);
  channelsController.syncCitations?.(run);
  renderRunViews(run);

  const hasSteps = Array.isArray(run.steps) && run.steps.length > 0;
  // 只要这个 run 已经建立就让出舞台，不再等第一个字符到达——
  // 否则排队那几秒里中央还挂着模式说明，看着像没发出去。
  ui.emptyState.hidden = true;
  ui.channels.hidden = !hasSteps;

  updateHeader(run);
  evidenceController?.renderSummary(run);
  decisionController?.render(run);
  syncRunControls();
  composerController.refresh();
  onRunUpdated(run);
}

function settleRunUI(run, options = {}) {
  // 「谁在跑」必须最先收尾，而且不能被下面的 settled 短路掉：
  // 你可能正翻着别的会话，屏幕上这一张定格了，不等于后台那次跑完了。
  if (run) {
    state.activeRuns?.delete(run.id);
    state.cancelPendingRuns?.delete(run.id);
    if (state.liveRunId === run.id) state.liveRunId = null;
    if (!state.activeRuns?.size) stopHistoryWatch();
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
  onRunSettled(run);
}

/**
 * 用服务端快照更新最近记录，但保住「服务端还没看到的那一次」。
 *
 * 刚发起的运行可能比快照晚几十毫秒；整表替换会让它在侧栏闪一下消失，
 * 更糟的是 live 判断查不到它，会把一个正在跑的会话当成已经结束、把底栏解锁。
 */
function mergeRunList(list) {
  const seen = new Set(list.map((item) => item.id));
  // 服务端快照可能还没看到刚发起的运行（或历史页只带部分记录）：保留本窗口
  // 已知的所有活跃 run，而不是只保留单个 liveRunId。
  const pending = state.runs.filter(
    (item) => (item.id === state.liveRunId || state.activeRuns?.has(item.id)) && !seen.has(item.id),
  );
  state.runs = pending.length ? [...pending, ...list] : list;
  syncActiveRuns?.(list);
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
  composerController?.refresh?.();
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
 * 运行期间让最近记录与活跃 run 集合保持是活的（P1-2 多会话并行）。
 *
 * 只要还有活跃 run（可能不止舞台上这一条）就每 3 秒同步一次 /api/state：
 * 刷新/重连后能恢复观察，切到别的会话后也能看到后台运行结束并解锁/移除。
 */
function startHistoryWatch() {
  if (state.historyTimer) return;
  if (!state.activeRuns?.size && !state.liveRunId) return;
  const seq = ++state.watchSeq;
  state.historyTimer = window.setInterval(async () => {
    if (seq !== state.watchSeq) return;
    if (!state.activeRuns?.size && !state.liveRunId) {
      stopHistoryWatch();
      return;
    }
    try {
      const data = await api('/api/state');
      // 请求回来时这一份可能已经过期：表被停掉或重起过，整份丢弃。
      if (seq !== state.watchSeq) return;
      if (Array.isArray(data.runs)) mergeRunList(data.runs);
      if (!state.activeRuns?.size) {
        if (state.liveRunId) {
          const live = state.runs.find((item) => item.id === state.liveRunId);
          if (!live || TERMINAL.has(live.state)) state.liveRunId = null;
        }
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
    .map((run) =>
      [
        run.id,
        run.state,
        run.outcome || '',
        run.title || '',
        run.projectId || '',
        run.mode || '',
        run.turn || 1,
        run.workspace || '',
        run.cwd || '',
        run.archivedAt || '',
      ].join(':'),
    )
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
 * 自动化调度或别的窗口新建的运行，不必等下一次发送/刷新才出现在侧栏。
 */
function startIdleHistoryWatch() {
  if (idleHistoryTimer) return;
  idleHistoryTimer = window.setInterval(() => {
    if (document.body.dataset.view !== 'sessions') return;
    if (document.visibilityState && document.visibilityState !== 'visible') return;
    if (state.activeRuns?.size || state.liveRunId) return; // 有活动运行时由 3 秒的 startHistoryWatch 负责
    refreshHistoryIfChanged();
  }, 15000);
}

/** 侧栏「会话」上的待恢复计数：别的视图里也能看见有事等着。 */
function renderRecoveryBadge() {
  const recovery = (state.recoveryEntries || []).length;
  const pending = Math.max(0, Number(state.inboxPendingCount) || 0);
  const count = recovery + pending;
  if (ui.navRecoveryBadge)
    Object.assign(ui.navRecoveryBadge, { hidden: recovery === 0, textContent: String(recovery) });
  if (ui.inboxBadge) {
    Object.assign(ui.inboxBadge, {
      hidden: count === 0,
      textContent: count > 99 ? '99+' : String(count),
    });
  }
  ui.navSessions?.classList.toggle('is-alert', count > 0);
  ui.railInbox?.classList.toggle('is-alert', count > 0);
}
