/**
 * D1 Git 只读集成路由。
 *
 * GET /api/runs/:id/git         只读 Git 快照（旧运行/非 git/越界明确降级）
 * GET /api/runs/:id/pr-draft    PR 摘要草稿（JSON；.md 直接下载）
 *
 * 路径只来自运行记录本身，不接受查询参数传路径；采集层再做允许根/realpath 校验。
 */

import { HttpError, SECURITY_HEADERS } from '../security.js';
import { sendJson } from '../http/response.js';
import { readSanitizedRun } from '../store/sanitizers.js';
import { collectGitSnapshot } from '../git-snapshot.js';
import { buildPrDraft } from '../pr-draft.js';

const RUN_ID_PATH = 'run_[A-Za-z0-9_-]{4,40}';
const GIT_PATH = new RegExp(`^/api/runs/(${RUN_ID_PATH})/git$`);
const DRAFT_PATH = new RegExp(`^/api/runs/(${RUN_ID_PATH})/pr-draft(?:\\.(md))?$`);

function allowedRootsFor(core, run) {
  const globalRoots = Array.isArray(core?.config?.settings?.workspaceRoots)
    ? core.config.settings.workspaceRoots
    : [];
  if (run?.projectId) {
    const project = core?.projects?.get?.(run.projectId) || null;
    if (!project) return { ok: false, roots: [] };
    return { ok: true, roots: core.projects.rootsFor?.(project, globalRoots) || [] };
  }
  return { ok: true, roots: globalRoots };
}

async function gitSnapshotFor(core, run) {
  const allowed = allowedRootsFor(core, run);
  if (!allowed.ok) {
    return {
      schema: 1,
      readOnly: true,
      available: false,
      reason: 'project_missing',
      isRepo: false,
      branch: '',
      head: '',
      shortHead: '',
      detached: false,
      dirty: false,
      changes: {
        total: 0,
        untracked: 0,
        staged: 0,
        unstaged: 0,
        modified: 0,
        deleted: 0,
        renamed: 0,
        conflicted: 0,
        truncated: false,
      },
      repoRoot: '',
    };
  }
  return collectGitSnapshot({
    cwd: typeof run?.cwd === 'string' && run.cwd ? run.cwd : run?.workspace || '',
    roots: allowed.roots,
  });
}

function artifactsFor(core, run) {
  try {
    const list = core?.artifacts?.list?.({ runId: run.id });
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function createGitRoutes({ core }) {
  return async function handleGit(req, res, { url, pathname, method }) {
    if (method !== 'GET') return false;
    const gitMatch = GIT_PATH.exec(pathname);
    if (gitMatch) {
      const run = readSanitizedRun(core.store, gitMatch[1]);
      if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
      const snapshot = await gitSnapshotFor(core, run);
      sendJson(res, 200, snapshot);
      return true;
    }
    const draftMatch = DRAFT_PATH.exec(pathname);
    if (!draftMatch) return false;
    const run = readSanitizedRun(core.store, draftMatch[1]);
    if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
    const git = await gitSnapshotFor(core, run);
    const draft = buildPrDraft({
      run,
      artifacts: artifactsFor(core, run),
      git,
      generatedAt: new Date().toISOString(),
    });
    if (draftMatch[2] === 'md' || url.searchParams.get('format') === 'md') {
      const body = Buffer.from(draft.markdown, 'utf8');
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Length': body.length,
        'Content-Disposition': `attachment; filename="pr-draft-${run.id}.md"`,
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return true;
    }
    sendJson(res, 200, { ...draft, git });
    return true;
  };
}
