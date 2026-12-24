/**
 * 展示过滤器的结构化统计（P0-1 / P0-1a / P0-2a）。
 *
 * 输出过滤器只负责记录发生了什么：丢掉了多少正文（droppedAnswer / 原因）、
 * 有多少诊断续行因预算被截断。runner 把这些数字与 raw-vs-visible 的差集合并
 * 后交给编排层落盘；界面据此在卡片上明示「内容被过滤/丢弃」。
 */

const DROP_PRIORITY = {
  codex_unsafe_fence: 4,
  codex_tentative_discarded: 3,
  codex_unconfirmed_answer: 2,
  codex_duplicate_stderr: 1,
};

function nonNegativeInt(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.min(Math.floor(number), 1_000_000_000) : 0;
}

export function createFilterStats() {
  const state = {
    droppedAnswer: false,
    dropReason: '',
    droppedChars: 0,
    droppedLines: 0,
    diagnosticsTruncated: 0,
  };
  return {
    dropAnswer(reason, chars = 0, lines = 0) {
      const code = String(reason || '')
        .replace(/[^A-Za-z0-9_-]/g, '_')
        .slice(0, 60);
      if (!code) return;
      const priority = DROP_PRIORITY[code] || 0;
      if (!state.droppedAnswer || priority > (DROP_PRIORITY[state.dropReason] || 0)) {
        state.droppedAnswer = true;
        state.dropReason = code;
      }
      state.droppedChars = nonNegativeInt(state.droppedChars + nonNegativeInt(chars));
      state.droppedLines = nonNegativeInt(state.droppedLines + nonNegativeInt(lines));
    },
    noteDiagTruncated(count = 1) {
      const amount = nonNegativeInt(count);
      if (amount) {
        state.diagnosticsTruncated = nonNegativeInt(state.diagnosticsTruncated + amount);
      }
    },
    snapshot() {
      return { ...state };
    },
  };
}

/** 收尾时暂定回答体被丢弃：按原因记入统计（stderr 与 stdout 重复不算丢失）。 */
export function recordCodexDrop(stats, info = {}) {
  if (!stats || typeof stats.dropAnswer !== 'function') return;
  if (!info.dropped || !info.trimmedBody) return;
  let reason = 'codex_unconfirmed_answer';
  if (info.channel === 'err' && (info.shared?.outAnswer === true || info.trimmedBody === info.trimmedOut)) {
    reason = 'codex_duplicate_stderr';
  } else if (info.fenceOutcome === 'drop' || (info.sawBodyFence && !info.markerTrusted)) {
    reason = 'codex_unsafe_fence';
  }
  if (reason === 'codex_duplicate_stderr') return;
  stats.dropAnswer(reason, info.bodyChars || 0, info.bodyLines || 0);
}

/** 合并输出 / 错误两个流过滤器的统计：取最高优先级的丢弃原因，计数累加。 */
export function mergeFilterStats(statsList = []) {
  const merged = {
    droppedAnswer: false,
    dropReason: '',
    droppedChars: 0,
    droppedLines: 0,
    diagnosticsTruncated: 0,
  };
  for (const stats of Array.isArray(statsList) ? statsList : []) {
    if (!stats || typeof stats !== 'object') continue;
    if (stats.droppedAnswer === true) {
      const code = String(stats.dropReason || 'codex_filtered').slice(0, 60);
      const priority = DROP_PRIORITY[code] || 0;
      if (!merged.droppedAnswer || priority > (DROP_PRIORITY[merged.dropReason] || 0)) {
        merged.droppedAnswer = true;
        merged.dropReason = code;
      }
    }
    merged.droppedChars = nonNegativeInt(merged.droppedChars + nonNegativeInt(stats.droppedChars));
    merged.droppedLines = nonNegativeInt(merged.droppedLines + nonNegativeInt(stats.droppedLines));
    merged.diagnosticsTruncated = nonNegativeInt(
      merged.diagnosticsTruncated + nonNegativeInt(stats.diagnosticsTruncated),
    );
  }
  return merged;
}
