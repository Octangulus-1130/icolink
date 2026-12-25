/**
 * 共享工作空间路由（Batch 2 第五组）。
 *
 * 结束的运行第一次访问就冻结；归档必须作用在确定的快照上，所以先冻结
 * 再改条目。运行中不允许冻结或归档。
 */

import { HttpError } from '../security.js';
import { readJsonBody } from '../http/body.js';
import { sendJson } from '../http/response.js';
import { isTerminal } from '../status.js';
import { collectWorkspace } from '../workspace.js';
import { scopedBudgetView } from './budget.js';

function withBudgetUsage(core, run, result) {
  const budgetUsage = scopedBudgetView(core, {
    projectId: run.projectId || '',
    budgetProjectId: run.budget?.projectId || '',
    workspace: run.workspace || '',
    cwd: run.cwd || '',
  });
  return budgetUsage ? { ...result, budgetUsage } : result;
}

export function createWorkspaceRoutes({ core }) {
  return async function handleWorkspace(req, res, { pathname, method }) {
    const workspaceMatch = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/workspace(\/freeze|\/archive)?$/.exec(
      pathname,
    );
    if (workspaceMatch) {
      const run = core.store.get(workspaceMatch[1]);
      if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
      const action = workspaceMatch[2] || '';

      if (!action && method === 'GET') {
        // 结束的运行第一次访问就冻结：用户「打开工作空间」这个动作，
        // 本身就是「把这次结果定下来」的时机。
        const result = await collectWorkspace(core, run, { freeze: isTerminal(run.state) });
        sendJson(res, 200, withBudgetUsage(core, run, result));
        return true;
      }

      if (action === '/freeze' && method === 'POST') {
        if (!isTerminal(run.state)) {
          throw new HttpError(409, '运行还没有结束，等它停下再冻结', 'run_not_terminal');
        }
        const result = await collectWorkspace(core, run, { freeze: true });
        sendJson(res, 200, withBudgetUsage(core, run, result));
        return true;
      }

      if (action === '/archive' && method === 'POST') {
        if (!isTerminal(run.state)) {
          throw new HttpError(409, '运行中不能归档条目', 'run_not_terminal');
        }
        const body = await readJsonBody(req);
        const kind = body.kind === 'files' ? 'files' : body.kind === 'knowledge' ? 'knowledge' : '';
        if (!kind) {
          throw new HttpError(400, 'kind 只能是 knowledge 或 files', 'workspace_kind_invalid');
        }
        // 还没有冻结时先冻一份：归档必须作用在一份确定的快照上。
        await collectWorkspace(core, run, { freeze: true });
        const updated = core.workspaces.archive(run.id, {
          kind,
          id: typeof body.id === 'string' ? body.id : '',
          archived: body.archived !== false,
        });
        if (!updated) throw new HttpError(404, '找不到要归档的条目', 'workspace_entry_missing');
        sendJson(res, 200, { workspace: updated, frozen: true });
        return true;
      }
    }

    return false;
  };
}
