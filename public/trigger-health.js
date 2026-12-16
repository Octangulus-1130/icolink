/**
 * 触发器「现在到底有没有在监听」的判定（UI-03）。
 *
 * 开关打开不等于它在跑：调度只在桌面服务运行时挂着；文件路径可能越界；
 * 一次触发可能被去重或限频挡掉。界面上只写「已启用」会让用户以为一切正常，
 * 所以这里把「状态」拆成两件事——**是否在监听**，以及**上次为什么没跑**。
 *
 * 纯函数、不碰 DOM：判定逻辑要能被单测直接覆盖，界面只负责翻译与排版。
 */

/** 结构化的跳过码 → 健康原因码（A-10 收尾）。有稳定 code 时不猜中文。 */
const SKIP_CODE_MAP = {
  trigger_disabled: 'disabled',
  trigger_deduped: 'deduped',
  trigger_min_interval: 'rate-limited',
  trigger_max_runs: 'rate-limited',
  trigger_template_missing: 'template-missing',
  watch_missing: 'watcher-invalid',
  watch_no_scope: 'watcher-invalid',
  watch_outside: 'watcher-invalid',
  watch_runtime_error: 'watcher-invalid',
  watch_error: 'watcher-invalid',
  watch_truncated: 'partial-watch',
};

/** 最近一次跳过原因 → 稳定的原因码。顺序有意义：限频文案里也含「秒」。 */
const SKIP_RULES = [
  { code: 'disabled', match: /已停用/ },
  { code: 'deduped', match: /去抖|去重|同一事件/ },
  { code: 'rate-limited', match: /不足 \d+ 秒|每小时已触发|达到上限/ },
  { code: 'template-missing', match: /模板 .*不存在|已经不存在/ },
  { code: 'harness-missing', match: /执行者|Harness|harness/ },
  { code: 'watcher-invalid', match: /无法监听|不在授权|越界|没有配置路径|监听 .*出错/ },
  { code: 'partial-watch', match: /目录过多|层级过深|只监听了前/ },
];

function classifySkip(reason) {
  const text = String(reason || '');
  if (!text) return '';
  for (const rule of SKIP_RULES) {
    if (rule.match.test(text)) return rule.code;
  }
  return 'skipped';
}

/**
 * @param {object} trigger 触发器摘要（`GET /api/triggers` 的一项）
 * @param {{now?: number, serviceRunning?: boolean}} options
 *   serviceRunning=false 表示调度器没在跑（应用已退出 / 还没启动）。
 * @returns {{
 *   state: 'listening'|'disabled'|'not-armed'|'blocked',
 *   reasons: Array<{code: string, level: 'warn'|'error'|'info', detail: string}>,
 *   next: {at: number, overdue: boolean, remainingMs: number}|null,
 * }}
 */
/** 跳过原因条目：有稳定 code 时带上结构化字段，供界面按语言拼句。 */
function skipReason(trigger) {
  const skipCode = String(trigger.lastSkipCode || '');
  const detail = String(trigger.lastError || '');
  const code = SKIP_CODE_MAP[skipCode] || classifySkip(detail);
  if (!skipCode) return { code, level: 'warn', detail };
  return {
    code,
    level: 'warn',
    detail,
    skip: { lastSkipCode: skipCode, lastSkipParams: trigger.lastSkipParams || {}, lastError: detail },
  };
}

export function triggerHealth(trigger, { now = Date.now(), serviceRunning = true } = {}) {
  if (!trigger) return { state: 'disabled', reasons: [], next: null };
  const status = trigger.status || {};
  const reasons = [];

  const templateMissing = status.templateMissing === true;
  const missingHarness = Array.isArray(status.missingHarness) ? status.missingHarness : [];
  if (templateMissing) {
    reasons.push({ code: 'template-missing', level: 'error', detail: trigger.workflowId || '' });
  }
  if (missingHarness.length) {
    reasons.push({ code: 'harness-missing', level: 'error', detail: missingHarness.join('、') });
  }

  // 只有「跳过」才需要解释「为什么没跑」；成功或失败的原因面板另有展示。
  if (trigger.lastState === 'SKIPPED') reasons.push(skipReason(trigger));

  let state = 'listening';
  if (trigger.enabled === false) state = 'disabled';
  else if (!serviceRunning || status.armed !== true) state = 'not-armed';
  else if (templateMissing || missingHarness.length) state = 'blocked';

  let next = null;
  if (trigger.type === 'schedule' && trigger.enabled !== false && trigger.schedule) {
    const everySec = Number(trigger.schedule.everySec);
    const last = Date.parse(trigger.lastRunAt || '');
    if (Number.isFinite(everySec) && everySec > 0) {
      // 还没跑过：把「现在起算一个间隔」标成预计，而不是不显示。
      // 但它只能是预计——调度器按间隔轮询，没有持久化 nextAt。
      const base = Number.isFinite(last) ? last : now;
      const at = base + everySec * 1000;
      next = { at, overdue: at <= now, remainingMs: at - now };
    }
  }

  return { state, reasons, next };
}

/** 倒计时文案用的档位：只给「约多久」，不假装精确到秒。 */
export function remainingUnit(ms) {
  const value = Math.max(0, Number(ms) || 0);
  if (value >= 3600_000) return { unit: 'hour', n: Math.round(value / 3600_000) };
  if (value >= 60_000) return { unit: 'minute', n: Math.round(value / 60_000) };
  return { unit: 'second', n: Math.round(value / 1000) };
}
