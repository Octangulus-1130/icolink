/**
 * H1.3 模型实时活动行（前端纯函数）：
 * 把步骤/等待状态投影成一行克制状态（已思考 N 秒 / 已运行 N 条命令 · 当前命令 / 正在读写文件 /
 * 正在等待审批或输入 / 已工作 N 秒 · 正在执行）。只读摘要字段，不读原始日志；文案经 t() 本地化。
 */
import { t } from '../i18n.js';

export const ACTIVITY_SUMMARY_MAX = 60;

const HOME_PATH_RE =
  /(?:\b[A-Za-z]:[\\/]Users[\\/][^\\/\s"'<>|]+|\/Users\/[^/\s"'<>|]+|\/home\/[^/\s"'<>|]+|\b[A-Za-z]:[\\/]Documents and Settings[\\/][^\\/\s"'<>|]+)/gi;

export function sanitizeActivityText(raw, max = ACTIVITY_SUMMARY_MAX) {
  let text = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(HOME_PATH_RE, '~')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > max) text = `${text.slice(0, Math.max(1, max - 1))}…`;
  return text;
}

function timeOf(value, fallback = 0) {
  const ms = Date.parse(String(value || ''));
  return Number.isFinite(ms) ? ms : fallback;
}

function seconds(ms) {
  const value = Math.max(0, Number(ms) || 0);
  return Math.max(0, Math.floor(value / 1000));
}

function waitReasonText(reason) {
  const key = String(reason || '');
  if (key === 'approval') return t('审批');
  if (key === 'input') return t('你的回答');
  if (key === 'lane') return t('同一 Harness 收工');
  if (key === 'slot') return t('全局并发槽');
  if (key === 'start') return t('启动');
  return '';
}

/**
 * 步骤 → { visible, kind, text }。
 * 收尾后隐藏（卡片保留总耗时）；没有细粒度事件时降级为「已工作 N 秒 · 正在执行」。
 */
// eslint-disable-next-line complexity -- 活动行按动作类型分支拼句，集中一处便于核对文案。
export function activityLine(step, { now = Date.now() } = {}) {
  if (!step || typeof step !== 'object') return { visible: false, kind: '', text: '' };
  const state = String(step.state || 'PENDING');
  const activity = step.activity && typeof step.activity === 'object' ? step.activity : null;
  const startMs = timeOf(activity?.startedAt) || timeOf(step.startedAt) || timeOf(step.stateAt) || now;
  const elapsed = Math.max(0, now - startMs);
  if (['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED', 'SKIPPED', 'BLOCKED'].includes(state)) {
    return { visible: false, kind: 'done', text: '' };
  }
  if (state === 'PENDING' || state === 'QUEUED') {
    const wait = waitReasonText(
      step.waitingOn === 'lane' ? 'lane' : step.waitingOn === 'slot' ? 'slot' : 'start',
    );
    const text = t('已等待 {n} 秒 · 等待{reason}', { n: seconds(elapsed), reason: wait });
    return { visible: true, kind: 'waiting', text };
  }
  const workSec = seconds(elapsed);
  if (!activity) {
    // 跨 Harness 降级：纯文本/无结构化事件的 Harness 不假装知道思考/命令/文件细节。
    return { visible: true, kind: 'running', text: t('已工作 {n} 秒 · 正在执行', { n: workSec }) };
  }
  const kind = ['thinking', 'command', 'file_read', 'file_write', 'waiting', 'running'].includes(
    activity.kind,
  )
    ? activity.kind
    : 'running';
  const summary = sanitizeActivityText(activity.summary || '', ACTIVITY_SUMMARY_MAX);
  if (kind === 'thinking') {
    const startedThink = timeOf(activity.thoughtStartedAt);
    const thoughtMs =
      Math.max(0, Number(activity.thoughtMs) || 0) + (startedThink ? Math.max(0, now - startedThink) : 0);
    return { visible: true, kind, text: t('已思考 {n} 秒', { n: seconds(thoughtMs) }) };
  }
  if (kind === 'command') {
    const count = Math.max(1, Number(activity.commandCount) || 1);
    return {
      visible: true,
      kind,
      text: summary
        ? t('已工作 {n} 秒 · 已运行 {count} 条命令 · {cmd}', { n: workSec, count, cmd: summary })
        : t('已工作 {n} 秒 · 已运行 {count} 条命令', { n: workSec, count }),
    };
  }
  if (kind === 'file_read') {
    return {
      visible: true,
      kind,
      text: summary
        ? t('已工作 {n} 秒 · 正在读取文件 {path}', { n: workSec, path: summary })
        : t('已工作 {n} 秒 · 正在读取文件', { n: workSec }),
    };
  }
  if (kind === 'file_write') {
    return {
      visible: true,
      kind,
      text: summary
        ? t('已工作 {n} 秒 · 正在写入文件 {path}', { n: workSec, path: summary })
        : t('已工作 {n} 秒 · 正在写入文件', { n: workSec }),
    };
  }
  if (kind === 'waiting') {
    const reason = waitReasonText(activity.waitReason || step.waitingOn || '');
    return {
      visible: true,
      kind,
      text: reason
        ? t('已工作 {n} 秒 · 正在等待{reason}', { n: workSec, reason })
        : t('已工作 {n} 秒 · 正在等待', { n: workSec }),
    };
  }
  return { visible: true, kind: 'running', text: t('已工作 {n} 秒 · 正在执行', { n: workSec }) };
}

/** 供 aria-live 区域播报的离散动作文本：不含每秒耗时，纯秒数变化不会重复播报。 */
// eslint-disable-next-line complexity -- 按活动类型直白分支拼一句人话，拆散反而更难读
export function activityAnnouncement(step) {
  if (!step || typeof step !== 'object') return '';
  const state = String(step.state || 'PENDING');
  if (['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED', 'SKIPPED', 'BLOCKED'].includes(state)) return '';
  if (state === 'PENDING' || state === 'QUEUED') {
    const reason = waitReasonText(
      step.waitingOn === 'lane' ? 'lane' : step.waitingOn === 'slot' ? 'slot' : 'start',
    );
    return t('等待{reason}', { reason });
  }
  const activity = step.activity && typeof step.activity === 'object' ? step.activity : null;
  if (!activity) return t('正在执行');
  const kind = ['thinking', 'command', 'file_read', 'file_write', 'waiting', 'running'].includes(
    activity.kind,
  )
    ? activity.kind
    : 'running';
  const summary = sanitizeActivityText(activity.summary || '', ACTIVITY_SUMMARY_MAX);
  if (kind === 'thinking') return t('正在思考');
  if (kind === 'command') {
    const count = Math.max(1, Number(activity.commandCount) || 1);
    return summary
      ? t('已运行 {count} 条命令 · {cmd}', { count, cmd: summary })
      : t('已运行 {count} 条命令', { count });
  }
  if (kind === 'file_read') {
    return summary ? t('正在读取文件 {path}', { path: summary }) : t('正在读取文件');
  }
  if (kind === 'file_write') {
    return summary ? t('正在写入文件 {path}', { path: summary }) : t('正在写入文件');
  }
  if (kind === 'waiting') {
    const reason = waitReasonText(activity.waitReason || step.waitingOn || '');
    return reason ? t('正在等待{reason}', { reason }) : t('正在等待');
  }
  return t('正在执行');
}

/** 任务行（可能没有独立 step，如人工确认/向你提问）的一行等待说明。 */
export function taskWaitLine(row) {
  if (!row || typeof row !== 'object') return '';
  const state = String(row.state || '');
  if (['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED', 'SKIPPED', 'BLOCKED'].includes(state)) return '';
  if (row.askUserState === 'pending') return t('正在等待你的回答');
  if (row.approvalState === 'pending') return t('正在等待人工确认');
  return '';
}

export function activityIntervalMs() {
  return 1000;
}
