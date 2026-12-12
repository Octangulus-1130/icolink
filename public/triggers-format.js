/**
 * 触发器视图的纯格式化：类型标签、提示语、时间/间隔/状态文案。
 *
 * 这些函数不碰 DOM、不读 state，只依赖 i18n；视图与向导共用同一份，
 * 避免「列表里说每 15 分钟、状态面板说每 900 秒」这种口径漂移。
 */
import { t } from './i18n.js';

export const TYPE_LABEL = {
  schedule: '定时',
  file: '文件变化',
  webhook: '外部事件',
  manual: '仅手动',
};

/** 每种触发方式的一句话说明。跟着语言走，所以是函数不是常量表。 */
export function typeHint(type) {
  if (type === 'schedule') return t('按间隔自动跑。桌面端在跑的时候才生效。');
  if (type === 'file') return t('监听路径变化，去抖后跑一次。');
  if (type === 'webhook') return t('外部系统调用 /fire 时跑，可设口令。');
  return t('不自动跑，只在点「立即触发」时执行。');
}

export function formatEvery(sec) {
  const n = Number(sec) || 0;
  if (n % 3600 === 0) return t('{n} 小时', { n: n / 3600 });
  if (n % 60 === 0) return t('{n} 分钟', { n: n / 60 });
  return t('{n} 秒', { n });
}

export function subtitleOf(trigger) {
  if (trigger.type === 'schedule' && trigger.schedule) {
    return t('每 {span}', { span: formatEvery(trigger.schedule.everySec) });
  }
  if (trigger.type === 'file' && trigger.files) {
    return trigger.files.paths.join('、');
  }
  if (trigger.type === 'webhook') return t('外部事件');
  return t('仅手动');
}

/** ISO 时间 → 「今天 14:32 / 12-08 14:32」。状态面板里不该出现带 Z 的时区串。 */
export function formatTime(iso) {
  const at = Date.parse(iso || '');
  if (!Number.isFinite(at)) return String(iso || '');
  const date = new Date(at);
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (date.toDateString() === now.toDateString()) return t('今天 {clock}', { clock });
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`;
}

export function stateLabel(value) {
  const map = {
    RUNNING: '进行中',
    COMPLETED: '完成',
    FAILED: '失败',
    TIMED_OUT: '超时',
    CANCELLED: '已停止',
    SKIPPED: '已跳过',
  };
  return map[value] ? t(map[value]) : (value || t('已触发'));
}

/** 跳过原因 → 一句能指导下一步的话。详情保留原文，英文界面也不吞证据。 */
export function describeReason(reason) {
  const detail = String(reason?.detail || '');
  switch (reason?.code) {
    case 'template-missing':
      return t('绑定的模板已不存在，触发会被拒绝。');
    case 'harness-missing':
      return t('执行者已卸载：{list}', { list: detail });
    case 'deduped':
      return t('事件被去重：同一事件在去抖窗口内只算一次。');
    case 'rate-limited':
      return t('触发被限频：{detail}', { detail });
    case 'watcher-invalid':
      return t('文件监听路径无效：{detail}', { detail });
    case 'partial-watch':
      return t('监听范围不完整：{detail}', { detail });
    case 'disabled':
      return t('触发器已停用，自动触发不会跑。');
    default:
      return t('上次被跳过：{detail}', { detail });
  }
}

export function listeningDetail(trigger) {
  if (trigger.type === 'schedule') {
    return t('每 {span}检查一次；只在应用运行时生效。', {
      span: formatEvery(trigger.schedule?.everySec),
    });
  }
  if (trigger.type === 'file') {
    const count = Array.isArray(trigger.files?.paths) ? trigger.files.paths.length : 0;
    return t('正在监听 {n} 个路径{scope}。', {
      n: count,
      scope: trigger.files?.recursive !== false ? t('（含子目录）') : t('（仅根目录）'),
    });
  }
  if (trigger.type === 'webhook') return t('外部系统 POST /fire 时会触发。');
  return t('不自动触发，只在你点「立即触发」时执行。');
}
