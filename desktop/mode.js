/**
 * 启动模式分流。
 *
 * 单独一个模块的理由只有一条：要能被测试。分流本身内联在 main.js 里也够，
 * 但 main.js 一 import 就要 electron，`node --test` 里根本加载不了——于是
 * 「--write-shortcut 会不会漏进正常启动」这个最可能回归的点只能靠人肉冒烟。
 *
 * 取锁动作做成回调而不是布尔值，是为了保证「写快捷方式」这条路上**真的**不去
 * 碰单实例锁：应用正开着的时候正是最需要重写快捷方式的时刻，而
 * requestSingleInstanceLock() 拿到锁的同时还会把消息发给已有实例，纯属副作用。
 *
 *   shortcut  只写快捷方式，不起窗口
 *   smoke     打包冒烟：不取锁、不开服务，主进程就绪后立即以 0 退出
 *   delegate  已有一个实例在跑，交棒给它
 *   boot      正常启动
 */
import { SHORTCUT_FLAG } from './shortcut.js';

export const SMOKE_FLAG = '--smoke-exit';

export function routeMode(argv = [], acquireLock = () => true) {
  if (argv.includes(SHORTCUT_FLAG)) return 'shortcut';
  if (argv.includes(SMOKE_FLAG)) return 'smoke';
  return acquireLock() ? 'boot' : 'delegate';
}
