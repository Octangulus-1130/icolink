/* icolink · 前端项目归属匹配（P1-01）
   仅用于把界面当前工作目录对应到项目 id 并随创建运行请求发送；
   最终归属仍由服务端校验/推断，前端不扩大任何权限。 */

function normPath(value) {
  const raw = String(value || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  if (!raw) return '';
  return /^[a-zA-Z]:/.test(raw) ? raw.toLowerCase() : raw;
}

function insideRoot(root, target) {
  const base = normPath(root);
  const full = normPath(target);
  if (!base || !full) return false;
  if (full === base) return true;
  return full.startsWith(base === '/' ? '/' : `${base}/`);
}

export function projectIdForCwd(projects, cwd) {
  const target = normPath(cwd);
  if (!target || !Array.isArray(projects)) return '';
  let best = '';
  let bestLen = -1;
  for (const project of projects) {
    if (!project || !project.id || project.archivedAt) continue;
    const roots =
      Array.isArray(project.allowedRoots) && project.allowedRoots.length
        ? project.allowedRoots
        : project.cwd
          ? [project.cwd]
          : [];
    for (const root of roots) {
      if (!insideRoot(root, target)) continue;
      const length = normPath(root).length;
      if (length > bestLen) {
        best = project.id;
        bestLen = length;
      }
    }
  }
  return best;
}
