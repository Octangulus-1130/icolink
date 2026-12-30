/* icolink · 前端格式化助手
   跨控制器共用的展示层转换：输入服务端原值，输出给人看的字符串。
   这里不碰 DOM、不读写共享状态，所以谁都可以引用。 */

import { getLocale, t } from '../i18n.js';

/** 内建 Harness 的显示名兜底：样式夹具或旧状态里 roster 名称可能还没带全。 */
const HARNESS_NAME_FALLBACK = { workbuddy: 'WorkBuddy', dsh: 'DeepSeek Harness' };

/** 统一用 roster 显示名；未知/自定义回退 id，内建 id 在名称缺失时用固定显示名。 */
export function harnessDisplayName(id, harnesses = []) {
  const key = typeof id === 'string' ? id : '';
  if (!key) return '';
  const list = Array.isArray(harnesses) ? harnesses : [];
  const hit = list.find((item) => item && item.id === key);
  const name = hit && typeof hit.name === 'string' ? hit.name.trim() : '';
  if (name && name !== key) return name;
  return HARNESS_NAME_FALLBACK[key] || name || key;
}

/**
 * 未找到安装位置的说明（C-10）。
 *
 * 安装根目录里有真实路径，不可能预先写进翻译表：服务端给稳定的
 * `missingCode + missingRoots`，这里按当前语言拼句；只有旧服务端或
 * 自定义来源才回退中文整句 `missingHint`。
 */
export function missingHintText(harness) {
  if (!harness) return '';
  const roots = Array.isArray(harness.missingRoots) ? harness.missingRoots.filter(Boolean) : [];
  if (harness.missingCode === 'harness_install_missing' && roots.length) {
    const separator = getLocale() === 'en' ? ', ' : '、';
    return t('没有在这些位置找到安装：{roots}', { roots: roots.join(separator) });
  }
  return harness.missingHint ? t(harness.missingHint) : '';
}

const STATS_REASON_TEXT = {
  history_index_unsupported: '索引格式无法识别',
  history_read_failed: '历史记录读取失败',
};

/** 统计降级原因的 code + 参数 → 当前语言短句；没有 code 时退回通用「读取失败」。 */
function statsReasonText(params) {
  const values = params?.reasonParams || {};
  if (params?.reasonCode === 'history_records_missing') {
    return t('有 {missing} 条记录文件丢失', { missing: values.missing ?? 0 });
  }
  if (params?.reasonCode === 'history_records_skipped') {
    return t('跳过 {skipped} 条损坏记录', { skipped: values.skipped ?? 0 });
  }
  const key = STATS_REASON_TEXT[params?.reasonCode];
  return key ? t(key) : t('读取失败');
}

/**
 * 服务端自由文本摘要（A-10）：能查 EN 表就翻译，英文界面查不到的中文摘要
 * 不直接裸露（返回空串，由调用方决定是否省略这一行）；中文界面原样返回。
 */
export function serverNoteText(text) {
  const value = String(text || '');
  if (!value) return '';
  const mapped = t(value);
  if (getLocale() !== 'en' || !/[\u4e00-\u9fff]/.test(mapped)) return mapped;
  return '';
}

/**
 * 统计数据来源说明（C-10）。服务端 `source.note` 含数字与降级原因，英文界面
 * 不能用中文原文；优先按 `code + params` 套当前语言模板，旧返回再回退 note。
 */
/* ── 运行说明的结构化拼句（A-10 收尾） ───────────────────────────────
   服务端每条运行说明都同时带 `noteParts`：稳定的 code + 参数。中文界面直接
   显示 `note`（原句最准）；英文界面按 code 套英文模板拼句，带数字、执行者
   名字、路径的句子不再因为「查不到中文整句」被整条吞掉。 */

const CJK_TEXT = /[\u4e00-\u9fff]/;

/** 预算项的界面名称；与服务端 LIMIT_SPECS.label 一一对应。 */
const BUDGET_LABELS = {
  maxDurationMs: '总时长',
  maxRounds: '协作轮数',
  maxAgents: '参与 Agent',
  maxOutputChars: '输出总量',
  maxConcurrent: '并发任务',
  maxTokens: 'Token 用量',
  maxCostUsd: '费用',
};

const BUDGET_ACTION_TEXT = {
  new_rounds: '不再开启新的协作轮',
  skip_synthesis: '跳过最终汇总，直接用已有产出收尾',
  concurrency_one: '并发降到 1',
  no_new_agents: '不再引入新的执行者',
};

const BRANCH_CHANGE_TEXT = {
  prompt: '指令',
  harnessIds: '执行者',
  mode: '模式',
  rounds: '轮数',
  cwd: '工作目录',
};

/** 与 public/i18n.js 的 EN 表配对的模板键；导出给 i18n 守卫测试逐条查表。 */
export const RUN_NOTE_TEMPLATE = Object.freeze({
  budget_stopped: '预算用尽（{why}），已按停止策略结束',
  budget_paused: '预算用尽（{why}），等待授权继续',
  budget_degraded: '预算用尽（{label}）：{changes}',
  budget_granted: '已授权追加预算：{applied}',
  dependencies_waiting: '等待 {count} 个依赖运行结束：{ids}',
  synthesis_retry: '第 {index} 个汇总者没给出内容（{error}），正在换人重试',
  synthesis_failed: '汇总失败：{error}{tried}',
  review_needs_human: '{count} 个任务复核到修改上限仍未通过，需要人工处理：{titles}',
  quality_failed: '质量检查：{reason}',
  relay_empty: '{name} 没有产出，接力在这里停下',
  roundtable_consensus: '第 {round} 轮全员给出 [共识]，讨论提前结束',
  lead_task_failed: '任务「{taskId}」失败，连带 {blocked} 个后续任务未执行',
  lead_review_exhausted: '任务「{taskId}」改满 {revisions} 次仍未通过复核，已标记为待人工确认',
  lead_plan_invalid: '主管的任务图没有通过校验（{problem}），正在请它修正一次',
  lead_plan_fallback: '主管两次都没给出合法的任务图（{why}），已按你的设置退化为广播',
  lead_plan_gave_up:
    '主管两次都没给出合法的任务图：{why}。已停止，未执行任何子任务。如果确实希望把原任务直接发给所有人，可在这次请求里设置 planFallback=broadcast。',
  resume_graph_invalid: '续跑计划无法转成任务图：{detail}',
  orchestration_failed: '编排失败：{detail}',
  sandbox_unavailable: '要求沙箱但无法提供',
  limits_unavailable: '要求资源上限但无法提供',
  resume_demoted: '这些已完成任务的产出文件已经不在了，本次重新执行：{ids}',
  resume_missing: '有 {count} 个复用文件缺失（{paths}），已从材料清单里移除',
  resume_reused: '复用 {done} 个已完成任务{files}，继续执行 {todo} 个未完成任务{skipped}',
  resume_plan_missing: '{missing} 个历史成果文件已不存在{action}',
  run_recovered: '恢复：{reason}',
  run_branched: '分支自 {parentId}{changes}{workspace}{carry}',
  decision_gate_timeout_cancel: '等待用户决定超时（{minutes} 分钟），已自动取消运行',
  decision_gate_timeout_complete: '等待用户决定超时（{minutes} 分钟），未记录用户确认，按原判定收尾',
  followup_interrupting: '已中断，正在按你的新要求续规划',
  followup_planned: '已中断 · 已按你的新要求接续',
  followup_continued: '已中断 · 已按你的新要求接续',
  followup_abandoned: '已中断 · 已放弃续规划',
});

/** 恢复计划原因（recovery.reasonCode）→ 模板键。 */
const RECOVERY_REASON_TEMPLATE = {
  recovery_no_tasks: '这次运行还没拆解出任务，直接重新发起即可',
  recovery_attempts_exhausted: '已经自动恢复过 {attempt} 次，再崩一次就不再自动重试',
  recovery_unsafe_tasks: '任务「{tasks}」在中断时正在执行，无法确定是否已写入文件',
  recovery_blocked_tasks: '任务「{tasks}」的结束原因无法自动判断',
  recovery_failed_tasks: '任务「{tasks}」在中断前已经失败，重跑前请先确认原因',
  recovery_resume_interrupted: '被中断的任务已标记可重跑，继续执行剩余 {total} 个节点',
  recovery_resume_pending: '继续执行剩余 {pending} 个节点（已复用的成果不重跑）',
  recovery_nothing_to_resume: '所有节点都已完成，没有需要恢复的部分',
};

const listSep = (zh = '、') => (getLocale() === 'en' ? ', ' : zh);
const clauseSep = () => (getLocale() === 'en' ? '; ' : '；');

function budgetLabel(key, fallback = '') {
  return t(BUDGET_LABELS[key] || fallback || key || '预算');
}

function durationEn(ms) {
  const value = Math.max(0, Number(ms) || 0);
  if (value < 60_000) return `${Math.round(value / 1000)}s`;
  const minutes = Math.floor(value / 60_000);
  const seconds = Math.round((value % 60_000) / 1000);
  if (minutes < 60) return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

function budgetBreachText(breach) {
  if (!breach?.key) return '';
  const label = budgetLabel(breach.key);
  if (breach.used == null || breach.limit == null) return label;
  if (breach.key === 'maxDurationMs') {
    return `${label} ${durationEn(breach.used)} / ${durationEn(breach.limit)}`;
  }
  if (breach.key === 'maxCostUsd') {
    return `${label} ${Number(breach.used).toFixed(4)} / ${Number(breach.limit).toFixed(2)}`;
  }
  const used = Math.round(Number(breach.used)).toLocaleString('en-US');
  const limit = Math.round(Number(breach.limit)).toLocaleString('en-US');
  return `${label} ${used} / ${limit}`;
}

function budgetWhyText(params) {
  if (params?.breach?.key) return budgetBreachText(params.breach);
  if (params?.whyCode === 'no_degrade') return t('没有可降级的内容，按停止处理');
  if (params?.whyCode === 'denied') return t('用户未授权追加预算');
  if (params?.why) {
    const raw = String(params.why);
    if (getLocale() === 'en' && CJK_TEXT.test(raw)) return t('预算用尽');
    return raw;
  }
  return t('预算用尽');
}

function budgetActionsText(actions) {
  const list = Array.isArray(actions) ? actions : [];
  return list
    .map((code) => (BUDGET_ACTION_TEXT[code] ? t(BUDGET_ACTION_TEXT[code]) : ''))
    .filter(Boolean)
    .join(clauseSep());
}

function budgetGrantedText(params) {
  const items = Array.isArray(params?.applied) ? params.applied : [];
  if (!items.length) return t('继续执行');
  return items
    .map((item) => {
      const label = budgetLabel(item.key);
      if (item.widenedTo != null) return t('{label} 放宽到 {value}', { label, value: item.widenedTo });
      return `${label} +${item.delta ?? 0}`;
    })
    .join(clauseSep());
}

function branchNoteText(params) {
  const changes = Array.isArray(params.changes) ? params.changes : [];
  const changeText = changes.length
    ? t('，改动：{changes}', {
        changes: changes
          .map((c) => (BRANCH_CHANGE_TEXT[c] ? t(BRANCH_CHANGE_TEXT[c]) : String(c)))
          .join(listSep()),
      })
    : t('，未改参数');
  const workspace = params.workspace
    ? t('；分支工作区 {dir}（复制 {copied} 个文件{skipped}）', {
        dir: params.workspace.dir || '',
        copied: params.workspace.copied ?? 0,
        skipped:
          Number(params.workspace.skipped) > 0 ? t('，跳过 {n} 个', { n: params.workspace.skipped }) : '',
      })
    : '';
  const carry =
    Number(params.carry) > 0
      ? t('；原运行带了 {count} 份输入材料，本次没有自动继承；需要时请按原路径读取，或重新上传后再发起。', {
          count: params.carry,
        })
      : '';
  return { parentId: params.parentId || '', changes: changeText, workspace, carry };
}

function resumeReusedText(params) {
  const files = Number(params.files) > 0 ? t('（{files} 个文件）', { files: params.files }) : '';
  const skipped =
    Number(params.skipped) > 0 ? t('；{n} 个任务在条件不成立的一侧，本次不执行', { n: params.skipped }) : '';
  return { done: params.done ?? 0, files, todo: params.todo ?? 0, skipped };
}

function recoveryReasonText(params) {
  const reasonCode = String(params?.reasonCode || '');
  const values = params?.reasonParams || {};
  if (reasonCode === 'recovery_custom') {
    const raw = String(values.text || params?.reason || '');
    if (!raw) return t('进程被中断，已恢复');
    const mapped = t(raw);
    return getLocale() === 'en' && CJK_TEXT.test(mapped) ? t('进程被中断，已恢复') : mapped;
  }
  const template = RECOVERY_REASON_TEMPLATE[reasonCode];
  if (!template) return serverNoteText(params?.reason) || t('进程被中断，已恢复');
  const { tasks, ...rest } = values;
  return t(template, { ...rest, tasks: Array.isArray(tasks) ? tasks.join(listSep()) : '' });
}

const RUN_NOTE_PARAMS = {
  budget_stopped: (p) => ({ why: budgetWhyText(p) }),
  budget_paused: (p) => ({ why: budgetWhyText(p) }),
  budget_degraded: (p) => ({
    label: budgetBreachText(p.breach) || budgetLabel(p?.breach?.key),
    changes: budgetActionsText(p.actions),
  }),
  budget_granted: (p) => ({ applied: budgetGrantedText(p) }),
  dependencies_waiting: (p) => ({ count: p.count ?? 0, ids: (p.ids || []).join(listSep()) }),
  synthesis_retry: (p) => ({ index: p.index ?? 1, error: p.error || t('没有输出') }),
  synthesis_failed: (p) => ({
    error: p.error || t('没有输出'),
    tried: Number(p.failures) > 1 ? t('（试了 {n} 个 Harness）', { n: p.failures }) : '',
  }),
  review_needs_human: (p) => ({ count: p.count ?? 0, titles: (p.titles || []).join(listSep()) }),
  quality_failed: (p) => ({ reason: p.reason || '' }),
  relay_empty: (p) => ({ name: p.name || '' }),
  roundtable_consensus: (p) => ({ round: p.round ?? 1 }),
  lead_task_failed: (p) => ({ taskId: p.taskId || '', blocked: p.blocked ?? 0 }),
  lead_review_exhausted: (p) => ({ taskId: p.taskId || '', revisions: p.revisions ?? 0 }),
  lead_plan_invalid: (p) => ({ problem: p.problem || '' }),
  lead_plan_fallback: (p) => ({ why: p.why || '' }),
  resume_demoted: (p) => ({ ids: (p.ids || []).join(listSep()) }),
  resume_missing: (p) => ({
    count: p.count ?? 0,
    paths: (p.paths || []).join(listSep()) + (p.more ? '…' : ''),
  }),
  resume_reused: (p) => resumeReusedText(p),
  run_recovered: (p) => ({ reason: recoveryReasonText(p) }),
  run_branched: (p) => branchNoteText(p),
  decision_gate_timeout_cancel: (p) => ({ minutes: p.minutes ?? 0 }),
  decision_gate_timeout_complete: (p) => ({ minutes: p.minutes ?? 0 }),
  resume_plan_missing: (p) => ({
    missing: p.missing ?? 0,
    action: Number(p.demoted) > 0 ? t('，{n} 个任务将重新执行', { n: p.demoted }) : t('，已从材料清单移除'),
  }),
  followup_interrupting: () => ({}),
  followup_planned: () => ({}),
  followup_continued: () => ({}),
  followup_abandoned: () => ({}),
};

function notePartText(part) {
  const template = RUN_NOTE_TEMPLATE[part?.code];
  if (!template) return '';
  const build = RUN_NOTE_PARAMS[part.code];
  return t(template, build ? build(part.params || {}) : {});
}

/** 把 noteParts 数组按当前语言拼成一段句子（英文界面与审计/自动化共用）。 */
export function notePartsText(parts) {
  const list = Array.isArray(parts) ? parts.filter((part) => part && typeof part.code === 'string') : [];
  if (!list.length) return '';
  return list.map(notePartText).filter(Boolean).join(clauseSep());
}

/**
 * 运行说明（A-10 收尾）：中文界面返回服务端原句；英文界面按 noteParts 拼英文句，
 * 没有结构化片段的旧记录仍走 serverNoteText 兜底（能查表就翻译，查不到不裸露）。
 */
export function runNoteText(run) {
  const note = String(run?.note || '');
  if (getLocale() !== 'en') return note;
  const rendered = notePartsText(run?.noteParts);
  return rendered || serverNoteText(note);
}

/* ── 质量检查理由（第三轮 B-01） ─────────────────────────────── */

function artifactReasonText(code) {
  const table = {
    missing: '文件不存在',
    not_file: '不是普通文件',
    unreadable: '无法读取',
    too_large: '文件过大',
    timeout: '检查超时',
    unsafe_path: '路径不安全',
    outside_cwd: '路径越出工作目录',
  };
  const value = String(code || '');
  const key = table[value] || (/[\u4e00-\u9fff]/.test(value) ? value : '无法读取');
  return t(key);
}

/** 规则 id → 中文模板（与 task-graph/quality.js 的 check.id 一一对应）。 */
export const QUALITY_REASON_TEMPLATE = Object.freeze({
  failed_tasks: '有 {count} 个任务失败：{ids}',
  blocked_tasks: '有 {count} 个任务因上游失败未执行',
  unreviewed_review: '任务 {taskId} 要求独立复核，但复核未完成',
  missing_expected: '任务 {taskId} 声明要产出 {files}，但没有记录到这些文件',
  empty_output: '任务 {taskId} 已完成但输出为空',
  untracked: '任务 {taskId} 的产出没有被追踪到（目录不可读或过大），来源未知',
  duplicate_output: '任务 {prev} 与任务 {taskId} 的输出开头完全相同，疑似重复内容',
  shared_output: '{owners} 都声明要产出 {file}，可能互相覆盖',
  dependency_unsatisfied: '任务 {taskId} 的依赖尚未全部完成：{deps}',
  expected_file_missing: '任务 {taskId} 声明的产出文件不存在：{file}',
  expected_file_unreadable: '任务 {taskId} 的产出文件不可读：{file}（{reason}）',
  expected_file_unsafe: '任务 {taskId} 的产出路径不安全（{reason}）',
  invalid_citations: '有 {count} 条无效引用：{refs}',
});

const QUALITY_REASON_PARAMS = {
  failed_tasks: (p) => ({ count: p.count ?? 0, ids: (p.ids || []).join(listSep()) }),
  blocked_tasks: (p) => ({ count: p.count ?? 0 }),
  unreviewed_review: (p) => ({ taskId: p.taskId || '' }),
  missing_expected: (p) => ({ taskId: p.taskId || '', files: (p.files || []).join(listSep()) }),
  empty_output: (p) => ({ taskId: p.taskId || '' }),
  untracked: (p) => ({ taskId: p.taskId || '' }),
  duplicate_output: (p) => ({ prev: p.prev || '', taskId: p.taskId || '' }),
  shared_output: (p) => ({ owners: (p.owners || []).join(listSep()), file: p.file || '' }),
  dependency_unsatisfied: (p) => ({ taskId: p.taskId || '', deps: (p.deps || []).join(listSep()) }),
  expected_file_missing: (p) => ({ taskId: p.taskId || '', file: p.file || '' }),
  expected_file_unreadable: (p) => ({
    taskId: p.taskId || '',
    file: p.file || '',
    reason: artifactReasonText(p.reason),
  }),
  expected_file_unsafe: (p) => ({
    taskId: p.taskId || '',
    reason: artifactReasonText(p.reason),
  }),
  invalid_citations: (p) => ({ count: p.count ?? 0, refs: (p.refs || []).join(listSep()) }),
};

function qualityReasonText(item) {
  const template = QUALITY_REASON_TEMPLATE[item?.id];
  if (!template) return '';
  const build = QUALITY_REASON_PARAMS[item.id];
  return t(template, build ? build(item.params || {}) : {});
}

/** 质量检查弹窗的理由列表：中文原样返回；英文按 reasonItems 拼句，旧记录不裸露中文。 */
export function qualityReasonLines(quality) {
  const reasons = Array.isArray(quality?.reasons) ? quality.reasons : [];
  if (getLocale() !== 'en') return reasons;
  const items = Array.isArray(quality?.reasonItems) ? quality.reasonItems : [];
  if (items.length) return items.map(qualityReasonText).filter(Boolean);
  return reasons.filter((line) => !CJK_TEXT.test(String(line)));
}

/**
 * 质量弹窗的状态标签（A-03）：把「确定性检查 / 独立复核 / 部分未验证 /
 * 存在待处理问题 / 未完成复核」明确分开，旧运行没有 ruleChecks 也能显示。
 */
export function qualityStatusItems(run) {
  const items = [];
  const push = (code, label) => {
    if (label && !items.some((item) => item.label === label)) items.push({ code, label });
  };
  const verdict = run?.quality?.verdict;
  if (verdict === 'ok') push('deterministic_ok', t('已通过确定性检查'));
  else if (verdict === 'attention') push('partial_unverified', t('部分未验证'));
  else push('has_problems', t('存在待处理问题'));

  const tasks = Array.isArray(run?.graph?.tasks) ? run.graph.tasks : [];
  const reviewed = tasks.filter((task) => Array.isArray(task?.reviews) && task.reviews.length);
  const unreviewed = reviewed.filter((task) =>
    task.reviews.some((review) => review?.status === 'UNREVIEWED'),
  );
  if (unreviewed.length) {
    push('unreviewed', t('未完成复核'));
  } else if (reviewed.length) {
    const latest = reviewed.map((task) => task.reviews.at(-1));
    const allPass = latest.every((review) => review?.status === 'PASS');
    // 只有显式 independenceOk === true 的 PASS 才算「已通过独立复核」；
    // 旧记录/伪造记录缺少该字段时按「部分未验证」显示，绝不误报通过。
    const allIndependent = latest.every(
      (review) => review?.status === 'PASS' && review?.independenceOk === true,
    );
    const hasProblem =
      latest.some((review) => ['REQUEST_CHANGES', 'REJECT'].includes(review?.status)) ||
      tasks.some((task) => task?.needsHuman === true);
    if (allPass && allIndependent && !hasProblem) {
      push('reviewed_ok', t('已通过独立复核'));
    } else if (hasProblem) {
      push('review_problem', t('存在待处理问题'));
    } else {
      push('review_unverified', t('部分未验证'));
    }
  }
  return items;
}

/** 模型评审标题：兼容旧 score/verdict，也支持只有新结构化字段的记录。 */
export function qualityModelReviewHeadline(model) {
  if (!model || typeof model !== 'object') return t('模型评审：未做（结论只由规则决定）');
  if (model.verdict || model.score != null) {
    return t('模型评审：{verdict}{score}', {
      verdict: model.verdict || t('已评分'),
      score: model.score == null ? t('（未给分）') : t('，{score} 分', { score: model.score }),
    });
  }
  return t('模型评审：已提供评审意见');
}

/** 模型评审的结构化明细（A-03）：真实字段原样展示，不参与规则 verdict。 */
export function qualityModelReviewDetails(model) {
  if (!model || typeof model !== 'object') return [];
  const lines = [];
  if (typeof model.coversRequest === 'boolean') {
    lines.push(t(model.coversRequest ? '覆盖用户要求：是' : '覆盖用户要求：否'));
  }
  if (Array.isArray(model.contradictions) && model.contradictions.length) {
    lines.push(t('矛盾点：{items}', { items: model.contradictions.join(listSep()) }));
  }
  if (model.actionable) lines.push(t('可执行建议：{text}', { text: model.actionable }));
  if (model.notes) lines.push(t('其他观察：{text}', { text: model.notes }));
  return lines;
}

/* ── 续跑弹窗摘要（第三轮 B-02） ─────────────────────────────── */

function resumeProblemText(problem) {
  const p = problem?.params || {};
  switch (problem?.kind) {
    case 'no_graph':
      return t('这次运行没有任务图，无法按任务续跑');
    case 'graph_truncated':
      return t('这次运行只记录了前 {tasks} 个任务，另外 {truncated} 个没有存下来，无法安全续跑', {
        tasks: p.tasks ?? 0,
        truncated: p.truncated ?? 0,
      });
    case 'nothing_to_resume':
      return p.variant === 'skipped'
        ? t('剩下的任务都在条件不成立的一侧，本次没有需要执行的部分')
        : t('所有任务都已完成，没有需要继续的部分');
    case 'condition_unverified':
      return t('任务「{taskId}」没有条件求值记录（上游「{whenRef}」不会重跑），请连同条件上游一起重跑', {
        taskId: p.taskId || '',
        whenRef: p.whenRef || '',
      });
    case 'missing_dependency':
      return t('任务「{taskId}」依赖的「{dep}」既没有完成，也不在可以重跑的列表里', {
        taskId: p.taskId || '',
        dep: p.dep || '',
      });
    case 'cycle':
      return t('任务依赖成环：{path}', { path: p.path || '' });
    default:
      return '';
  }
}

/** 续跑弹窗 / 不可续跑提示：中文原句；英文按 summaryParts 或 problems 拼句。 */
export function resumeSummaryText(plan) {
  if (!plan) return '';
  if (getLocale() !== 'en') return String(plan.summary || '');
  if (plan.ok) {
    const parts = Array.isArray(plan.summaryParts) ? plan.summaryParts : [];
    if (parts.length) return notePartsText(parts);
    return notePartText({
      code: 'resume_reused',
      params: {
        done: Array.isArray(plan.completed) ? plan.completed.length : 0,
        files: Array.isArray(plan.artifacts) ? plan.artifacts.length : 0,
        todo: Array.isArray(plan.tasks) ? plan.tasks.length : 0,
        skipped: Array.isArray(plan.skipped) ? plan.skipped.length : 0,
      },
    });
  }
  const problems = Array.isArray(plan.problems) ? plan.problems : [];
  return problems.map(resumeProblemText).filter(Boolean).join('; ');
}

/* ── 材料原因（第三轮 B-05） ─────────────────────────────────── */

/** 材料原因：英文按稳定 code 拼句，其余（静态句）走 serverNoteText 查表。 */
export function materialReasonText(item) {
  if (!item) return '';
  if (getLocale() === 'en') {
    const params = item.reasonParams || {};
    if (item.reasonCode === 'material_unknown_status') {
      return t('未知的解析状态「{status}」', { status: params.status || '(empty)' });
    }
    if (item.reasonCode === 'material_sniffed_binary') {
      return t('内容实际是 {mediaType}，不是文本；已按原文件处理', {
        mediaType: params.mediaType || '',
      });
    }
  }
  return serverNoteText(item.reason);
}

/* ── 审计记录原因（第三轮 B-07） ─────────────────────────────── */

/** 运行结果码 → 统一的界面措辞；旧审计记录的 run.end reason 可能直接是这些码。 */
export const AUDIT_OUTCOME_TEXT = Object.freeze({
  ok: '完成',
  partial: '部分完成',
  failed: '失败',
  cancelled: '已停止',
  timed_out: '超时',
  skipped: '跳过',
});

/**
 * 审计记录的原因（第三轮 B-07 收尾）：
 * - 有结构化 reasonParts：英文按 code 拼句；中文仍用原句（最准确）。
 * - 旧记录 reason 是 outcome 码：按当前语言显示结果措辞，而不是裸露 partial。
 * - 旧记录只有中文自由文本：英文不再整行省略，明确标注这是历史原始原因，
 *   保留证据；当前产品生成的新记录都应有 reasonParts，不依赖这条兜底。
 */
export function auditReasonText(record) {
  const raw = String(record?.reason || '');
  const parts = Array.isArray(record?.reasonParts) ? record.reasonParts : [];
  const outcome = AUDIT_OUTCOME_TEXT[raw];
  if (getLocale() !== 'en') {
    if (outcome) return t(outcome);
    if (!raw && parts.length) return notePartsText(parts);
    return serverNoteText(raw);
  }
  if (parts.length) {
    const rendered = notePartsText(parts);
    if (rendered) return rendered;
  }
  if (outcome) return t(outcome);
  const mapped = serverNoteText(raw);
  if (mapped) return mapped;
  if (raw && CJK_TEXT.test(raw)) return t('历史记录中的原始原因：{reason}', { reason: raw });
  return raw;
}

/* ── 时间线事件原因（第三轮 B-06） ───────────────────────────── */

/** 事件 reason 内部码 → 一句人话；导出给 i18n 守卫测试逐条查表。 */
export const EVENT_REASON_TEXT = Object.freeze({
  dispatch: '排队派发',
  started: '开始执行',
  synthesis_started: '开始汇总',
  synthesis_retry: '汇总换人重试',
  cancelled_by_user: '用户取消',
  cancelled: '已取消',
  cancel_requested: '已请求停止',
  budget_exceeded: '预算用尽',
  budget_degraded: '预算降级',
  orphan: '上次退出时未收尾',
  state_regression: '状态回退被拒绝',
  ok: '完成',
  partial: '部分完成',
  timeout: '超时',
  timeout_hard: '总时长超时',
  timeout_idle: '空闲超时',
  kill_timeout: '终止超时',
  output_limit_raw: '输出超过原始字节上限',
  output_limit_chars: '输出超过字数上限',
  crashed: '进程被信号终止',
  not_ready: 'Harness 未就绪',
  output_filtered: '输出被过滤丢弃',
  empty_output: '没有输出',
  exit_code: '进程非零退出',
  prompt_too_long: '指令过长',
  invalid_invocation: '调用参数不合法',
  sandbox_unavailable: '沙箱不可用',
  resource_limits_unavailable: '资源上限不可用',
  cwd_changed: '工作目录授权失效',
  spawn_error: '无法启动进程',
  command_not_found: '找不到命令',
  process_error: '进程错误',
  resumed: '已恢复',
  manual: '等待人工确认',
  nothing: '无需恢复',
  dropped: '已忽略恢复',
  failed: '恢复失败',
});

/** 时间线事件原因：已知码给本地化短句，未知码保留原样（便于排查，不要丢信息）。 */
export function eventReasonText(code) {
  const key = String(code || '');
  if (!key) return '';
  const label = EVENT_REASON_TEXT[key];
  return label ? t(label) : key;
}

export function statsSourceText(stats) {
  const source = stats?.source || {};
  const params = source.params || {};
  if (source.code === 'stats_source_coverage') {
    return t(
      '数据来源：统计覆盖磁盘上保留的历史运行（保留上限 {retentionRuns} 条，本次读到 {scanned} 条，落在所选范围内 {selected} 条）；更早的记录按保留策略已清理，不参与统计。',
      params,
    );
  }
  if (source.code === 'stats_source_degraded') {
    return t('数据来源：历史记录读取不完整（{reason}），本次只统计了可读到的运行；结论可能不完整。', {
      reason: statsReasonText(params),
    });
  }
  return t('数据来源：{note}', { note: source.note || '' });
}

/** 体积格式化：产出行、工作空间、共享选择器都用它，够读就行，不做精确换算。 */
export function formatBytes(value) {
  const size = Number(value);
  if (!Number.isFinite(size) || size < 0) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

/* 抽取状态 → 界面文案（P-305）。空串表示不需要提示：`text` 本来就无需抽取。 */
const EXTRACT_STATUS_TEXT = {
  extracted: '已转文本',
  unsupported: '未提取',
  empty: '未抽出正文',
  timeout: '解析超时',
  crashed: '解析失败',
  busy: '解析队列已满',
  too_large: '超过解析上限',
  deadline: '超出本批解析预算',
  write_failed: '正文副本未写成',
  cancelled: '解析已取消',
  // OCR 的四种结局要分开显示：用户需要知道「没引擎」「跑空」「超时」
  // 与「不需要抽取」是四件事，否则只会觉得文件坏了。
  ocr_unavailable: '未装 OCR 引擎',
  ocr_empty: 'OCR 未识别出文字',
  ocr_timeout: 'OCR 超时',
  ocr_failed: 'OCR 失败',
  ocr_budget: '本次 OCR 张数已用完',
};

export function extractLabel(status) {
  const key = EXTRACT_STATUS_TEXT[status];
  return key ? t(key) : '';
}

/**
 * 同一话题的标题问题：多轮对话的首轮 prompt 才是「这条话题在问什么」，
 * 最新一轮只是追问；旧记录 / 单轮没有历史时回退到当前轮。
 */
export function threadRootPrompt(run, turns) {
  const first = Array.isArray(turns) && turns.length ? turns[0]?.run?.prompt : '';
  return String(first || run?.prompt || '');
}
