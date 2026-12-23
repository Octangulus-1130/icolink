/**
 * 跨项目共享路由（Batch 2 第十组）。
 *
 * 授权、撤销、列表与预检。撤销必须立刻生效：正在使用该授权的运行一并取消，
 * 取消失败要如实回给调用方，不能从结果里消失。建授权进审计，只记条数不记
 * 路径原文与备注。
 */

import { HttpError } from '../security.js';
import { isTerminal } from '../status.js';
import { readJsonBody } from '../http/body.js';
import { sendJson } from '../http/response.js';
import { browseProjectFiles } from '../projects/browse.js';

/**
 * 撤销时要检查全部活跃运行，包含 trial：试运行同样可能持有跨项目共享读取
 * 授权，不能因为默认运行列表过滤 trial 就漏取消。
 */
function activeRunsOf(core) {
  const store = core.store;
  if (store?.runs instanceof Map) return [...store.runs.values()];
  const listed = typeof store?.list === 'function' ? store.list(500, { includeTrials: true }) || [] : [];
  return listed.map((item) => store?.get?.(item.id) || null).filter(Boolean);
}

export function createShareRoutes({ core }) {
  return async function handleShares(req, res, { url, pathname, method }) {
    if (
      (pathname.startsWith('/api/shares/') ||
        /^\/api\/projects\/[^/]+\/shares(?:\/preview)?$/.test(pathname)) &&
      !core.projectShares
    ) {
      throw new HttpError(409, '跨项目共享没有初始化', 'share_unavailable');
    }

    const shareMatch = /^\/api\/shares\/(shr_[a-z0-9]{8,20})$/.exec(pathname);
    if (shareMatch) {
      const shareId = shareMatch[1];
      if (method !== 'DELETE') throw new HttpError(405, '只支持删除共享授权', 'method_not_allowed');
      const result = core.projectShares?.revoke(shareId);
      if (!result?.ok) throw new HttpError(404, '找不到这个共享授权', 'share_missing');
      // 权限撤销要立刻生效：正在使用这条授权的运行一并取消，而不是等它跑完。
      const canceled = [];
      const cancelFailed = [];
      for (const run of activeRunsOf(core)) {
        if (!run || isTerminal(run.state)) continue;
        if (
          !(Array.isArray(run.crossProject) ? run.crossProject : []).some(
            (entry) => entry.shareId === shareId,
          )
        )
          continue;
        try {
          core.orchestrator.cancel(run.id);
          canceled.push(run.id);
        } catch (error) {
          // 别的进程持有的运行取消不了：这是「没有停」而不是「已停」，
          // 不能悄悄从 canceledRuns 里消失。
          cancelFailed.push({ runId: run.id, reason: error?.message || '取消失败' });
        }
      }
      sendJson(res, 200, {
        revoked: true,
        share: result.share,
        canceledRuns: canceled,
        cancelFailed,
      });
      // 撤销是权限变更里最该留痕的一种：它把「谁能读谁的数据」改回去了。
      // 只记项目与路径条数，不记路径原文——审计要能长期保留。
      core.audit?.append({
        type: 'perm',
        event: 'perm.change',
        reason: 'share.revoke',
        detail: {
          shareId,
          from: result.share.fromProjectId,
          to: result.share.toProjectId,
          paths: Array.isArray(result.share.paths) ? result.share.paths.length : 0,
          canceled: canceled.length,
        },
      });
      return true;
    }

    // 共享表单的只读目录浏览（U04 尾项）：纯 Web 没有原生选择器，
    // 只把「项目工作目录里有什么」列出来。与共享创建共用项目根校验：
    // 浏览不到的地方，也共享不出去。
    const projectBrowseMatch = /^\/api\/projects\/(prj_[a-z0-9]{8,20})\/browse$/.exec(pathname);
    if (projectBrowseMatch) {
      if (method !== 'GET') throw new HttpError(405, '只支持 GET 浏览', 'method_not_allowed');
      sendJson(res, 200, browseProjectFiles(core, projectBrowseMatch[1], url.searchParams.get('path') || ''));
      return true;
    }

    // 共享创建前的预检（U03）：不落盘，返回规范路径、类型与目录里的疑似
    // 凭据文件。与 create 共用同一套校验，预检报的错就是创建会报的错。
    const projectSharePreviewMatch = /^\/api\/projects\/(prj_[a-z0-9]{8,20})\/shares\/preview$/.exec(
      pathname,
    );
    if (projectSharePreviewMatch) {
      if (method !== 'POST') throw new HttpError(405, '只支持 POST 预检', 'method_not_allowed');
      const fromProjectId = projectSharePreviewMatch[1];
      const project = core.projects.get(fromProjectId);
      if (!project) throw new HttpError(404, '找不到这个项目', 'project_missing');
      const body = await readJsonBody(req);
      sendJson(
        res,
        200,
        core.projectShares.preview({
          fromProjectId,
          toProjectId: body.toProjectId,
          paths: body.paths,
        }),
      );
      return true;
    }

    const projectShareMatch = /^\/api\/projects\/(prj_[a-z0-9]{8,20})\/shares$/.exec(pathname);
    if (projectShareMatch) {
      const fromProjectId = projectShareMatch[1];
      const project = core.projects.get(fromProjectId);
      if (!project) throw new HttpError(404, '找不到这个项目', 'project_missing');
      if (method === 'GET') {
        sendJson(res, 200, {
          outgoing: core.projectShares.list({ fromProjectId }),
          incoming: core.projectShares.list({ toProjectId: fromProjectId }),
        });
        return true;
      }
      if (method === 'POST') {
        const body = await readJsonBody(req);
        const share = core.projectShares.create({
          fromProjectId,
          toProjectId: body.toProjectId,
          paths: body.paths,
          note: body.note,
          // 目录里有疑似凭据时必须显式确认；界面上的勾选框就是这一位。
          allowSensitive: body.allowSensitive === true,
        });
        // 建授权同样是权限变更：谁把哪个项目的数据授权给了谁、几条路径。
        // 不记路径原文与备注——备注是自由文本，可能带客户名。
        core.audit?.append({
          type: 'perm',
          event: 'perm.change',
          reason: 'share.create',
          detail: {
            shareId: share.id,
            from: share.fromProjectId,
            to: share.toProjectId,
            paths: share.paths.length,
          },
        });
        sendJson(res, 201, { share });
        return true;
      }
      throw new HttpError(405, '不支持的方法', 'method_not_allowed');
    }

    return false;
  };
}
