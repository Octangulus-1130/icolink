/**
 * 崩溃恢复路由（Batch 2 第三组）。
 *
 * 默认只读：GET 只扫描「哪些运行被打断了」；真正的恢复必须显式 POST，
 * 一个巡检请求不该在后台悄悄启动一队 CLI。需要确认时回 409 并带上计划。
 */

import { HttpError } from '../security.js';
import { readJsonBody } from '../http/body.js';
import { sendJson } from '../http/response.js';
import { redact } from '../util.js';
import { redactBoundedText, redactValue } from '../redact-value.js';
import { publicRun } from '../store/public-shape.js';

const safeText = (value, max) => redactBoundedText(value, max);
const safeIds = (value, max = 12) =>
  Array.isArray(value)
    ? value
        .filter((id) => typeof id === 'string')
        .slice(0, max)
        .map((id) => redact(id).slice(0, 40))
    : [];

function safeCounts(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const key of ['reuse', 'pending', 'interrupted', 'failed', 'blocked']) {
    if (key in raw) out[key] = Number.isFinite(Number(raw[key])) ? Math.max(0, Number(raw[key])) : 0;
  }
  return out;
}

/** GET /api/recovery 的条目投影：字段固定，全部脱敏限长，不展开任意字段。 */
function publicRecoveryEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const counts = safeCounts(entry.counts);
  return {
    runId: safeText(entry.runId, 40),
    prompt: safeText(entry.prompt, 400),
    cwd: safeText(entry.cwd, 400),
    projectId: safeText(entry.projectId, 30),
    updatedAt: safeText(entry.updatedAt, 40),
    action: ['auto', 'manual', 'nothing'].includes(entry.action) ? entry.action : 'manual',
    reason: safeText(entry.reason, 300),
    ...(counts ? { counts } : {}),
    blockedTasks: safeIds(entry.blockedTasks),
    needsConfirmation: entry.needsConfirmation === true,
  };
}

export function createRecoveryRoutes({ core }) {
  return async function handleRecovery(req, res, { pathname, method }) {
    // 默认只读：给出「哪些运行被打断了、能不能自动续」。真正的恢复要显式
    // 调用 POST —— 一个巡检请求不该在后台悄悄启动一队 CLI。
    if (pathname === '/api/recovery' && method === 'GET') {
      const entries = (core.recovery ? core.recovery.scan() : [])
        .slice(0, 50)
        .map(publicRecoveryEntry)
        .filter(Boolean);
      sendJson(res, 200, {
        entries,
        // 检查点写失败时恢复能力已经降级，但列表看起来一切正常：
        // 把这个信号带出来，界面/CLI 才有得解释。
        degraded: redact(String(core.checkpoints?.degraded || '')).slice(0, 300),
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
            error: safeText(result.error, 300),
            code: 'recovery_needs_confirmation',
            plan: redactValue(result.plan),
          });
          return true;
        }
        if (result.nothing) {
          sendJson(res, 200, { nothing: true, reason: safeText(result.plan?.reason, 300) });
          return true;
        }
        sendJson(res, 201, { run: publicRun(result.run), plan: redactValue(result.plan) });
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
