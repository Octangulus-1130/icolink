/**
 * 崩溃恢复路由（Batch 2 第三组）。
 *
 * 默认只读：GET 只扫描「哪些运行被打断了」；真正的恢复必须显式 POST，
 * 一个巡检请求不该在后台悄悄启动一队 CLI。需要确认时回 409 并带上计划。
 */

import { HttpError } from '../security.js';
import { readJsonBody } from '../http/body.js';
import { sendJson } from '../http/response.js';

export function createRecoveryRoutes({ core }) {
  return async function handleRecovery(req, res, { pathname, method }) {
    // 默认只读：给出「哪些运行被打断了、能不能自动续」。真正的恢复要显式
    // 调用 POST —— 一个巡检请求不该在后台悄悄启动一队 CLI。
    if (pathname === '/api/recovery' && method === 'GET') {
      sendJson(res, 200, {
        entries: core.recovery ? core.recovery.scan() : [],
        // 检查点写失败时恢复能力已经降级，但列表看起来一切正常：
        // 把这个信号带出来，界面/CLI 才有得解释。
        degraded: core.checkpoints?.degraded || '',
      });
      return true;
    }

    const recoveryMatch = /^\/api\/recovery\/(run_[A-Za-z0-9_-]{4,40})$/.exec(pathname);
    if (recoveryMatch) {
      const runId = recoveryMatch[1];
      if (method === 'POST') {
        const body = await readJsonBody(req);
        const result = await core.recovery.recover(runId, {
          force: body?.force === true,
          reason: typeof body?.reason === 'string' ? body.reason : '',
        });
        if (result.needsConfirmation) {
          // 409 而不是 400：请求本身合法，只是需要用户先确认「重跑可能重复写文件」。
          sendJson(res, 409, {
            error: result.error,
            code: 'recovery_needs_confirmation',
            plan: result.plan,
          });
          return true;
        }
        if (result.nothing) {
          sendJson(res, 200, { nothing: true, reason: result.plan.reason });
          return true;
        }
        sendJson(res, 201, { run: result.run, plan: result.plan });
        return true;
      }
      if (method === 'DELETE') {
        sendJson(res, 200, core.recovery.drop(runId));
        return true;
      }
      throw new HttpError(405, '这个恢复接口不支持该操作', 'method_not_allowed');
    }

    return false;
  };
}
