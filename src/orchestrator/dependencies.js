/* icolink · 等待依赖运行
   一次运行可以声明「等另一条运行结束再开始」（A-409）。真正的等待发生在这里：
   逐个依赖轮询到终态，失败或超时都让本次运行以依赖失败收尾，而不是悄悄照跑。

   三条容易写错的地方，都留了注释：
   - 必须用 peekRun（读盘），只看内存缓存的话别的进程跑完也看不到；
   - 除了取消，运行也可能被别的路径收尾，要一并当终止条件；
   - 轮询间隔 250ms、上限 30 分钟。 */

import { HttpError } from '../security.js';
import { STATES, isTerminal } from '../status.js';
import { notePatch } from '../note-parts.js';

const POLL_MS = 250;
const TIMEOUT_MS = 30 * 60 * 1000;

/**
 * @param {object} deps
 * @param {string} deps.runId            本次运行
 * @param {Array<{runId:string}>} deps.dependsOn
 * @param {object} deps.store            运行存储
 */
export async function awaitDependencies({ runId, dependsOn, store }) {
  const deadline = Date.now() + TIMEOUT_MS;
  const ids = dependsOn.map((item) => item.runId);
  store.updateRun(runId, {
    ...notePatch(
      'dependencies_waiting',
      { count: ids.length, ids: ids.slice(0, 12) },
      `等待 ${ids.length} 个依赖运行结束：${ids.join('、')}`.slice(0, 400),
    ),
  });
  for (const dep of dependsOn) {
    for (;;) {
      const current = store.get(runId);
      // 除了取消，运行也可能被别的路径收尾（孤儿清理、别的请求）。
      // 只等 cancelled 的话，它会顶着终态空转到 30 分钟超时。
      if (!current || current.cancelled || isTerminal(current.state)) {
        throw new HttpError(409, '运行已结束，停止等待依赖', 'dependency_cancelled');
      }
      // peekRun 会读盘：只看 get() 的缓存时，另一个进程跑完的依赖永远
      // 不会变成终态，等待必然拖到 30 分钟超时。
      const target =
        store.peekRun?.(dep.runId) || store.get(dep.runId) || store.ensureRun?.(dep.runId) || null;
      if (!target) {
        throw new HttpError(409, `依赖的运行 ${dep.runId} 已经不在记录里`, 'dependency_missing');
      }
      if (isTerminal(target.state)) {
        if (target.state !== STATES.COMPLETED) {
          throw new HttpError(
            409,
            `依赖的运行 ${dep.runId} 没有成功（${target.state}）`,
            'dependency_failed',
          );
        }
        break;
      }
      if (Date.now() > deadline) {
        throw new HttpError(409, `等待依赖运行 ${dep.runId} 超过 30 分钟`, 'dependency_timeout');
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  }
  store.updateRun(runId, { note: '依赖运行已完成，开始执行' });
}
