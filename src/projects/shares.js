/**
 * 跨项目数据共享（A-409）。
 *
 * 「项目之间可以协作，但文件、凭据和执行权限不会自动扩散」——这条验收决定了
 * 这里的设计必须是**显式、单向、只读**：
 *
 * 1. **显式**：没有任何默认共享。每一条授权都是用户为「源项目 → 目标项目」
 *    单独建立的记录，运行必须逐条引用（shareId）。
 * 2. **单向**：授权只让目标项目**读**源项目的指定路径；不会反过来，也不会
 *    把目标项目的写权限扩到源项目。
 * 3. **只读**：路径只会进沙箱/授权的只读列表，绝不改变运行的 cwd 或写权限。
 * 4. **不共享凭据**：记录里没有、也不接受任何凭据字段；运行用的 Harness 密钥
 *    仍按本项目的配置解析。这条靠**形状白名单**保证，而不是靠调用方自觉。
 * 5. **可撤销**：删除授权立即生效；正在使用它的运行会被取消（见 revoke()）。
 */

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

import { HttpError, isInsideRoot } from '../security.js';
import { atomicWriteJson, readJsonFile } from '../util.js';

export const SHARE_SCHEMA = 1;
export const SHARE_ID_RE = /^shr_[a-z0-9]{8,20}$/;
export const SHARE_LIMITS = Object.freeze({
  maxShares: 64,
  maxPaths: 8,
  maxNoteChars: 160,
});

function text(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/** 只保留白名单字段：凭据字段即使被塞进来也会被丢光。 */
export function sanitizeShare(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = SHARE_ID_RE.test(String(raw.id || '')) ? String(raw.id) : '';
  const fromProjectId = text(raw.fromProjectId, 40);
  const toProjectId = text(raw.toProjectId, 40);
  if (!id || !fromProjectId || !toProjectId || fromProjectId === toProjectId) return null;
  const paths = Array.isArray(raw.paths)
    ? [...new Set(raw.paths.map((item) => text(item, 600)).filter(Boolean))].slice(0, SHARE_LIMITS.maxPaths)
    : [];
  if (!paths.length) return null;
  return {
    id,
    schema: SHARE_SCHEMA,
    fromProjectId,
    toProjectId,
    paths,
    note: text(raw.note, SHARE_LIMITS.maxNoteChars),
    createdAt: text(raw.createdAt, 40) || new Date().toISOString(),
  };
}

/** 新建 id：随机、可校验；不用递增序号（并发创建会撞）。 */
export function newShareId() {
  return `shr_${randomBytes(8).toString('hex')}`;
}

/** 路径指纹：撤销/轮换之后用于判断「还是不是同一份数据」，不存内容。 */
export function pathFingerprint(files) {
  const hash = createHash('sha1');
  for (const file of [...files].sort()) hash.update(file).update('\0');
  return hash.digest('hex').slice(0, 16);
}

export class ProjectShareStore {
  #file;

  #items = new Map();

  #loaded = false;

  #projects;

  #globalRoots;

  /**
   * @param {string} file
   * @param {{projects: object, globalRoots?: () => string[]}} options
   *   `projects` 是 ProjectStore；`globalRoots` 必须与它初始化时用的一致，
   *   否则 rootsFor 会把 allowedRoots 与空集求交，得到「没有工作区范围」。
   */
  constructor(file, { projects, globalRoots = () => [] }) {
    if (typeof file !== 'string' || !file) throw new Error('ProjectShareStore 需要文件路径');
    if (!projects || typeof projects.get !== 'function') throw new Error('ProjectShareStore 需要 projects');
    this.#file = file;
    this.#projects = projects;
    this.#globalRoots = typeof globalRoots === 'function' ? globalRoots : () => [];
  }

  get file() {
    return this.#file;
  }

  load() {
    this.#items = new Map();
    const data = readJsonFile(this.#file, null);
    if (data && Array.isArray(data.shares)) {
      for (const raw of data.shares.slice(0, SHARE_LIMITS.maxShares)) {
        const share = sanitizeShare(raw);
        if (share) this.#items.set(share.id, share);
      }
    }
    this.#loaded = true;
    return { shares: this.list() };
  }

  #ensure() {
    if (!this.#loaded) this.load();
  }

  #save() {
    atomicWriteJson(this.#file, {
      version: SHARE_SCHEMA,
      shares: [...this.#items.values()],
    }, 0o600);
  }

  list({ fromProjectId = '', toProjectId = '' } = {}) {
    this.#ensure();
    return [...this.#items.values()]
      .filter((item) => (!fromProjectId || item.fromProjectId === fromProjectId))
      .filter((item) => (!toProjectId || item.toProjectId === toProjectId))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  get(shareId) {
    this.#ensure();
    if (!SHARE_ID_RE.test(String(shareId || ''))) return null;
    return this.#items.get(String(shareId)) || null;
  }

  #project(projectId, role) {
    const project = this.#projects.get(projectId);
    if (!project) throw new HttpError(404, `找不到${role}项目`, 'project_missing');
    if (project.archivedAt) throw new HttpError(409, `${role}项目已归档，先取消归档`, 'project_archived');
    return project;
  }

  /**
   * 把一个路径解析成源项目根内的真实路径。
   *
   * 相对路径按源项目的 cwd 解析（项目没设 cwd 时用第一个根）。必须真实存在，
   * 且 realpath 之后仍在源项目根内——符号链接不能把共享范围带到项目外。
   */
  #resolveSourcePath(project, rawPath) {
    const roots = this.#projects.rootsFor(project, this.#globalRoots());
    if (!roots.length) throw new HttpError(409, '源项目没有可用的工作区范围', 'project_roots_empty');
    const base = project.cwd || roots[0];
    const candidate = path.resolve(base, rawPath);
    let real = '';
    try {
      real = realpathSync.native(candidate);
      statSync(real);
    } catch {
      throw new HttpError(400, `共享路径不存在或不可读：${rawPath}`, 'share_path_missing');
    }
    const inside = roots.some((root) => {
      try {
        const realRoot = realpathSync.native(root);
        return real === realRoot || isInsideRoot(realRoot, real);
      } catch {
        return false;
      }
    });
    if (!inside) {
      throw new HttpError(400, `共享路径不在源项目的工作区范围内：${rawPath}`, 'share_path_outside');
    }
    return real;
  }

  /** 建一条显式授权。只有「源项目 → 目标项目」+ 一组只读路径。 */
  create(raw, { now = () => new Date() } = {}) {
    this.#ensure();
    const payload = raw && typeof raw === 'object' ? raw : {};
    const fromProjectId = text(payload.fromProjectId, 40);
    const toProjectId = text(payload.toProjectId, 40);
    if (!fromProjectId || !toProjectId) {
      throw new HttpError(400, '必须同时指定源项目与目标项目', 'share_project_required');
    }
    if (fromProjectId === toProjectId) {
      throw new HttpError(400, '源项目与目标项目不能相同', 'share_same_project');
    }
    const from = this.#project(fromProjectId, '源');
    this.#project(toProjectId, '目标');
    const declared = Array.isArray(payload.paths) ? payload.paths : [];
    if (!declared.length) {
      throw new HttpError(400, '至少要指定一个共享路径', 'share_paths_required');
    }
    if (declared.length > SHARE_LIMITS.maxPaths) {
      throw new HttpError(400, `共享路径最多 ${SHARE_LIMITS.maxPaths} 个`, 'share_paths_too_many');
    }
    const resolved = [...new Set(declared.map((item) => this.#resolveSourcePath(from, text(item, 600))))];
    if (this.#items.size >= SHARE_LIMITS.maxShares) {
      throw new HttpError(409, `共享授权最多 ${SHARE_LIMITS.maxShares} 条`, 'share_limit');
    }
    let id = newShareId();
    while (this.#items.has(id)) id = newShareId();
    const share = {
      id,
      schema: SHARE_SCHEMA,
      fromProjectId: from.id,
      toProjectId,
      // 存真实绝对路径：续跑、重启后仍指向同一份数据；相对路径会随 cwd 漂移。
      paths: resolved,
      note: text(payload.note, SHARE_LIMITS.maxNoteChars),
      createdAt: now().toISOString(),
    };
    this.#items.set(id, share);
    this.#save();
    return share;
  }

  /**
   * 撤销授权。
   *
   * 返回值里带 `revoked`：是否真的存在并删除。调用方（HTTP/CLI）据此决定要不要
   * 取消正在使用它的运行——这里不依赖 orchestrator，保持存储层无副作用。
   */
  revoke(shareId) {
    this.#ensure();
    const share = this.get(shareId);
    if (!share) return { ok: false, revoked: false, reason: '找不到这个共享授权' };
    this.#items.delete(share.id);
    this.#save();
    return { ok: true, revoked: true, share };
  }

  /**
   * 解析一次运行的 imports。
   *
   * 只接受「目标项目 === 本次运行的项目」的授权；跨项目引用的路径在这里再校验
   * 一次（授权建好之后路径可能被移动/替换）。任何一条不成立就整体拒绝——
   * 不能因为三条里两条有效就把数据给出去。
   */
  resolveImports(rawShareIds, { projectId, now = () => new Date() } = {}) {
    this.#ensure();
    const raw = Array.isArray(rawShareIds) ? rawShareIds : [];
    const ids = [...new Set(raw.map((item) => text(item, 40)).filter(Boolean))];
    if (!ids.length) {
      // 传了 imports 却一条合法的都没有：不能当成「没有引用」静默继续。
      if (raw.length) {
        throw new HttpError(400, 'imports 里没有合法的共享授权编号', 'share_imports_invalid');
      }
      return [];
    }
    if (!projectId) {
      throw new HttpError(400, '引用跨项目数据必须先指定本项目（projectId）', 'share_project_required');
    }
    if (ids.length > SHARE_LIMITS.maxPaths) {
      throw new HttpError(400, `一次最多引用 ${SHARE_LIMITS.maxPaths} 条共享授权`, 'share_imports_too_many');
    }
    const resolved = [];
    for (const id of ids) {
      const share = this.get(id);
      if (!share) throw new HttpError(404, `找不到共享授权 ${id}`, 'share_missing');
      if (share.toProjectId !== projectId) {
        throw new HttpError(403, `共享授权 ${id} 没有授权给本项目`, 'share_not_granted');
      }
      const from = this.#projects.get(share.fromProjectId);
      if (!from || from.archivedAt) {
        throw new HttpError(409, `共享授权 ${id} 的源项目已不可用`, 'share_source_unavailable');
      }
      const roots = this.#projects.rootsFor(from, this.#globalRoots());
      const files = [];
      for (const raw of share.paths) {
        let real = '';
        try {
          real = realpathSync.native(raw);
          statSync(real);
        } catch {
          throw new HttpError(409, `共享路径已不存在：${raw}`, 'share_path_missing');
        }
        const inside = roots.some((root) => {
          try {
            const realRoot = realpathSync.native(root);
            return real === realRoot || isInsideRoot(realRoot, real);
          } catch {
            return false;
          }
        });
        if (!inside) {
          throw new HttpError(409, `共享路径已跑出源项目范围：${raw}`, 'share_path_outside');
        }
        files.push(real);
      }
      resolved.push({
        shareId: share.id,
        fromProjectId: share.fromProjectId,
        toProjectId: share.toProjectId,
        paths: files,
        fingerprint: pathFingerprint(files),
        mode: 'read',
        at: now().toISOString(),
      });
    }
    return resolved;
  }
}
