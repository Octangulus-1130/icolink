/**
 * 触发器状态推导（C03-1）。
 *
 * 调度器只按间隔触发，没有持久化「下一次触发时间」；界面能给出的是
 * 基于上次运行的估计值，措辞要按估计值来（「约」），不能写成承诺。
 *
 * 没跑过、被停用、非定时触发、间隔非法时一律返回 null：编一个时间出来
 * 比不显示更糟——用户会按那个时间去等。
 */
export function estimateNextRun(trigger, now = Date.now()) {
  if (!trigger || trigger.type !== 'schedule' || !trigger.schedule) return null;
  if (trigger.enabled === false) return null;
  const everySec = Number(trigger.schedule.everySec);
  if (!Number.isFinite(everySec) || everySec <= 0) return null;
  const last = Date.parse(trigger.lastRunAt || '');
  if (!Number.isFinite(last)) return null;
  const at = last + everySec * 1000;
  return { at, overdue: at <= now, everySec };
}
