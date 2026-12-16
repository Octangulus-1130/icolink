/**
 * 触发器视图的纯格式化：类型标签、提示语、时间/间隔/状态文案。
 *
 * 这些函数不碰 DOM、不读 state，只依赖 i18n；视图与向导共用同一份，
 * 避免「列表里说每 15 分钟、状态面板说每 900 秒」这种口径漂移。
 */
import { getLocale, t } from './i18n.js';
import { notePartsText, serverNoteText } from './app/format.js';
import { localizeApiError } from './error-i18n.js';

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
  return map[value] ? t(map[value]) : value || t('已触发');
}

/* ── 结构化原因拼句（A-10 收尾） ───────────────────────────────────
   服务端把「这次为什么没跑 / 为什么被跳过」的稳定 code 与参数一起带下来
   （lastReasonCode / lastSkipCode）。英文界面按模板拼句，不再靠中文整句
   正则识别后才显示中文原文。导出模板表给 i18n 守卫测试逐条查表。 */

/** 模板键与 public/i18n.js 的 EN 表配对。 */
export const TRIGGER_REASON_TEMPLATE = Object.freeze({
  trigger_reason_manual: '手动触发',
  trigger_reason_schedule: '定时触发（每 {sec} 秒）',
  trigger_reason_file: '文件变化：{path}',
});

export const SKIP_DETAIL_TEMPLATE = Object.freeze({
  trigger_firing: '上一次触发还在启动中',
  trigger_disabled: '触发器已停用',
  trigger_deduped: '同一事件已在去抖窗口内触发过',
  trigger_min_interval: '距离上次触发不足 {min} 秒，还要等 {wait} 秒',
  trigger_max_runs: '一小时内已触发 {recent} 次，达到上限 {max}',
  trigger_template_missing: '绑定的模板 {templateId} 已经不存在',
  watch_missing: '无法监听 {target}：路径不存在或不可访问',
  watch_no_scope: '无法监听 {target}：没有可用的工作区范围',
  watch_outside: '无法监听 {target}：不在授权的工作区范围内',
  watch_runtime_error: '监听 {target} 出错：{error}',
  watch_error: '无法监听 {target}：{error}',
  watch_truncated: '目录过多或层级过深，只监听了前 {dirs} 个目录（上限 {maxDirs} 个 / 深度 {maxDepth}）',
});

/** 触发器「测试」检查项（第三轮 B-03）：code → 中文模板，英文界面按模板拼。 */
export const TRIGGER_TEST_TEMPLATE = Object.freeze({
  trg_test_disabled: {
    label: '触发器已停用',
    detail: '自动触发不会跑；「立即触发」仍可人工跑一次（不会重新启用自动触发）',
  },
  trg_test_template_missing: { label: '模板', detail: '绑定的模板 {templateId} 已经不存在' },
  trg_test_ready: {
    label: '权限与模板',
    detail: '{tasks} 个任务 · 执行者 {harnesses} · 模式 {mode}',
  },
  trg_test_sandbox_failed: { label: '沙箱', detail: '要求隔离但本机做不到' },
  trg_test_blocked: { label: '权限与模板', detail: '当前设置无法启动这个工作流' },
  trg_test_no_paths: { label: '监听路径', detail: '文件触发器没有配置路径' },
  trg_test_watch: { label: '监听路径 {target}', detail: '' },
  trg_test_webhook_secret_ok: {
    label: 'webhook 口令',
    detail: '已配置：/fire 必须带匹配的 x-icolink-trigger-secret',
  },
  trg_test_webhook_secret_warn: { label: 'webhook 口令', detail: '未配置：知道地址就能触发' },
  trg_test_webhook_events_last: {
    label: '最近一次事件',
    detail: '{eventId} · {at}（同一 eventId 在 600 秒内只跑一次）',
  },
  trg_test_webhook_events_none: { label: '最近一次事件', detail: '本进程内还没有收到过事件' },
  trg_test_schedule: { label: '定时', detail: '每 {everySec} 秒；只在桌面端常驻时生效' },
});

function triggerWatchCheckText(meta, p) {
  const label = t(meta.label, { target: String(p.target || '') });
  if (p.ok === true) {
    const scope = p.recursive === false ? t('仅根目录') : t('递归');
    const linuxNote = p.linux ? t('；Linux 回退实现最多 512 个目录 / 深度 8，超出会记录') : '';
    return {
      label,
      detail: t('{path}（{scope}{linuxNote}）', { path: p.path || '', scope, linuxNote }),
    };
  }
  const tpl = SKIP_DETAIL_TEMPLATE[p.verdictCode];
  return { label, detail: tpl ? t(tpl, p.verdictParams || {}) : t('监听路径不可用') };
}

function triggerTestParams(code, p) {
  switch (code) {
    case 'trg_test_ready':
      return {
        tasks: p.tasks ?? 0,
        harnesses: (p.harnessIds || []).join(', '),
        mode: p.mode || t('未指定'),
      };
    case 'trg_test_template_missing':
      return { templateId: p.templateId || '' };
    case 'trg_test_webhook_events_last':
      return { eventId: p.eventId || '', at: p.at || '' };
    case 'trg_test_schedule':
      return { everySec: p.everySec ?? 0 };
    default:
      return {};
  }
}

/** 自检检查项按当前语言显示；没有 code 的旧服务端直接回退原文。 */
export function triggerTestCheckText(check) {
  const meta = TRIGGER_TEST_TEMPLATE[check?.code];
  if (!meta) {
    return { label: String(check?.label || ''), detail: String(check?.detail || '') };
  }
  if (getLocale() !== 'en') {
    return { label: String(check.label || ''), detail: String(check.detail || '') };
  }
  const p = check.params || {};
  if (check.code === 'trg_test_watch') return triggerWatchCheckText(meta, p);
  return { label: t(meta.label), detail: t(meta.detail, triggerTestParams(check.code, p)) };
}

/** 最近一次触发原因（手动 / 定时 / 文件变化）：优先按 code 拼句，旧记录回退原文。 */
export function triggerReasonText(trigger) {
  const code = String(trigger?.lastReasonCode || '');
  const params = trigger?.lastReasonParams || {};
  if (code === 'trigger_reason_manual') return t(TRIGGER_REASON_TEMPLATE.trigger_reason_manual);
  if (code === 'trigger_reason_schedule') {
    return t(TRIGGER_REASON_TEMPLATE.trigger_reason_schedule, { sec: params.everySec ?? 0 });
  }
  if (code === 'trigger_reason_file') {
    const base = String(params.path || '');
    const relative = String(params.relative || '');
    return t(TRIGGER_REASON_TEMPLATE.trigger_reason_file, {
      path: relative ? `${base}/${relative}` : base,
    });
  }
  return serverNoteText(trigger?.lastReason) || t('未记录');
}

/** 跳过 / 失败原因：结构化 code 优先，纯 code 的错误走错误码本地化，旧记录回退原文。 */
export function skipDetailText(trigger) {
  const code = String(trigger?.lastSkipCode || '');
  const params = trigger?.lastSkipParams || {};
  const template = SKIP_DETAIL_TEMPLATE[code];
  if (template) return t(template, params);
  const parts = Array.isArray(trigger?.lastErrorParts) ? trigger.lastErrorParts : [];
  if (getLocale() === 'en' && parts.length) {
    const rendered = notePartsText(parts);
    if (rendered) return rendered;
  }
  const raw = String(trigger?.lastError || '');
  if (code) return localizeApiError(code, raw || '');
  return serverNoteText(raw);
}

/** 跳过原因 → 一句能指导下一步的话。详情保留原文，英文界面也不吞证据。 */
export function describeReason(reason) {
  const detail = reason?.skip ? skipDetailText(reason.skip) : String(reason?.detail || '');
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
