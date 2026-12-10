/**
 * 项目目录的只读浏览（从 server 迁出）。
 *
 * 只列项目根内的前 400 项，链接一律不展开：它可能指到工作区外，列出来
 * 就会被当成可共享路径。越界、存在性、是否为目录分开报，但不借报错
 * 泄露根外是否存在。
 */

import path from 'node:path';
import { lstatSync, opendirSync, statSync } from 'node:fs';
import { HttpError, authorizeCwd } from '../security.js';

export function browseProjectFiles(core, projectId, askedPath = '') {
  const project = core.projects.get(projectId);
  if (!project) throw new HttpError(404, '找不到这个项目', 'project_missing');
  const roots = core.projects.rootsFor(project, core.config.settings.workspaceRoots);
  if (!roots.length) throw new HttpError(409, '这个项目没有可用的工作目录', 'roots_empty');
  const base = authorizeCwd(project.cwd || roots[0], roots).real;
  const asked = String(askedPath || '');
  if (!asked) {
    // 空 = 项目根。
  } else if (path.isAbsolute(asked)) {
    throw new HttpError(400, '浏览路径必须是相对路径', 'browse_path_invalid');
  }
  const target = asked ? path.resolve(base, asked) : base;
  let real;
  try {
    real = authorizeCwd(target, roots).real;
  } catch {
    // 越界与「不存在 / 不是目录」分开报，但不借报错泄露根外是否存在：
    // 只有字面路径就在项目根内时才继续判断，其余一律按越界处理。
    const lexical = path.resolve(target);
    const inside = lexical === base || lexical.startsWith(`${base}${path.sep}`);
    if (!inside) throw new HttpError(403, '这个路径不在项目的工作目录里', 'browse_forbidden');
    let probe = null;
    try {
      probe = statSync(lexical);
    } catch {
      // 不存在就是不存在。
    }
    if (probe && !probe.isDirectory()) {
      throw new HttpError(400, '只能浏览目录', 'browse_not_dir');
    }
    throw new HttpError(404, '这个目录不存在', 'browse_missing');
  }
  let info;
  try {
    info = statSync(real);
  } catch {
    throw new HttpError(404, '这个目录不存在', 'browse_missing');
  }
  if (!info.isDirectory()) throw new HttpError(400, '只能浏览目录', 'browse_not_dir');

  const toRelative = (absolute) => path.relative(base, absolute).split(path.sep).join('/');
  const entries = [];
  let truncated = false;
  // opendir + readSync 而不是 readdirSync：目录里可能有几十万项，
  // 一次读进数组会把主线程卡住；这里只需要前 400 条。
  let directory;
  try {
    directory = opendirSync(real);
  } catch {
    throw new HttpError(403, '这个目录不可读', 'browse_unreadable');
  }
  try {
    for (;;) {
      let item = null;
      try {
        item = directory.readSync();
      } catch {
        break;
      }
      if (!item) break;
      if (entries.length >= 400) {
        truncated = true;
        break;
      }
      if (item.name === '.icolink') continue;
      const full = path.join(real, item.name);
      let child;
      try {
        child = lstatSync(full);
      } catch {
        continue;
      }
      // 链接不展开：它可能指到工作区外，列出来就会被当成可共享路径。
      if (child.isSymbolicLink()) continue;
      if (!child.isDirectory() && !child.isFile()) continue;
      entries.push({
        name: item.name,
        path: toRelative(full),
        type: child.isDirectory() ? 'dir' : 'file',
        size: child.isFile() ? Number(child.size) || 0 : 0,
      });
    }
  } finally {
    try {
      directory.closeSync();
    } catch {
      // 已经关掉了。
    }
  }
  entries.sort((a, b) => (
    a.type === b.type ? a.name.localeCompare(b.name) : (a.type === 'dir' ? -1 : 1)
  ));

  // 上一级：到项目根就停，不允许借「上一级」走出授权范围。
  let parent = null;
  if (toRelative(real) !== '') {
    const up = path.dirname(real);
    try {
      authorizeCwd(up, roots);
      parent = toRelative(up);
    } catch {
      parent = null;
    }
  }
  return {
    path: toRelative(real),
    parent,
    entries,
    truncated,
  };
}
