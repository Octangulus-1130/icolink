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
import { closeSync, openSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';

import { HttpError, SENSITIVE_FILE_RE, isInsideRoot } from '../security.js';
import { writeJsonDurable } from '../storage/session-files.js';
import { readJsonFile } from '../util.js';

export const SHARE_SCHEMA = 1;
export const SHARE_ID_RE = /^shr_[a-z0-9]{8,20}$/;
export const SHARE_LIMITS = Object.freeze({
  maxShares: 64,
  maxPaths: 8,
  maxNoteChars: 160,
});

/** 授权文件的大小上限。64 条记录不到 100 KB；超过就是坏了，不是「很多授权」。 */
const MAX_SHARE_FILE_BYTES = 4 * 1024 * 1024;

/**
 * 目录共享的敏感文件预检。
 *
 * 只用于「创建授权前的提醒」，不是运行时边界：目录共享本来就不逐层扫描
 * （成本见 security.js），这里给一个有深度与条数上限的提示，让用户在授权前
 * 看见「这个目录里有 .env / id_rsa」。超出上限就明说只扫了一部分。
 */
const SENSITIVE_SCAN_LIMITS = Object.freeze({ maxEntries: 400, maxDepth: 3 });

function scanSensitiveEntries(root) {
  const files = [];
  const queue = [{ dir: root, depth: 0 }];
  let scanned = 0;
  let truncated = false;
  while (queue.length) {
    const { dir, depth } = queue.shift();
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (scanned >= SENSITIVE_SCAN_LIMITS.maxEntries) {
        truncated = true;
        break;
      }
      const full = path.join(dir, entry.name);
      scanned += 1;
      if (SENSITIVE_FILE_RE.test(full)) files.push(path.relative(root, full));
      if (entry.isDirectory() && depth + 1 <= SENSITIVE_SCAN_LIMITS.maxDepth) {
        queue.push({ dir: full, depth: depth + 1 });
      }
    }
    if (truncated) break;
  }
  return { files, scanned, truncated };
}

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

/**
 * 路径集指纹：授权指向的还是不是同一组路径。
 *
 * 只哈希路径、不读内容——同一路径换了内容它不会变。要检测内容变化得存
 * 摘要或 mtime+size，那会在每次启动时读一遍共享文件，代价不值得。
 */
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

  // 上次读到/写下的文件戳（mtime+size）。长驻进程（MCP、第二个服务实例）
  // 不会收到别人的写入通知；不比对的话，一次 create 会把陈旧 Map 整份写回，
  // 已撤销的授权原样复活。
  #stamp = '';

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

  #fileStamp() {
    try {
      const info = statSync(this.#file);
      return `${info.mtimeMs}:${info.size}`;
    } catch {
      return '';
    }
  }

  load() {
    this.#items = new Map();
    // 坏掉的大文件先备份再从空开始：不然下一次 create 会把它整份覆盖，
    // 连「原本写了什么」都查不了。
    try {
      if (statSync(this.#file).size > MAX_SHARE_FILE_BYTES) {
        renameSync(this.#file, `${this.#file}.corrupt-${Date.now()}.bak`);
      }
    } catch {
      /* 文件不存在或不可读：按空集处理 */
    }
    const data = readJsonFile(this.#file, null);
    if (data && Array.isArray(data.shares)) {
      for (const raw of data.shares.slice(0, SHARE_LIMITS.maxShares)) {
        const share = sanitizeShare(raw);
        if (share) this.#items.set(share.id, share);
      }
    }
    this.#loaded = true;
    this.#stamp = this.#fileStamp();
    return { shares: this.list() };
  }

  #ensure() {
    if (!this.#loaded) {
      this.load();
      return;
    }
    const stamp = this.#fileStamp();
    // 文件变了就重读：否则这一进程的 create/revoke 会拿旧 Map 覆盖别人的写入。
    if (stamp && stamp !== this.#stamp) this.load();
  }

  #save() {
    // durable：临时文件 + fsync + rename。共享授权是权限决定，掉电后不该
    // 「复活」或「凭空消失」；普通 atomicWriteJson 只保证 rename 原子。
    writeJsonDurable(
      this.#file,
      {
        version: SHARE_SCHEMA,
        shares: [...this.#items.values()],
      },
      { mode: 0o600 },
    );
    this.#stamp = this.#fileStamp();
  }

  /**
   * 把「读盘 → 改内存 → 写盘」包成一次临界区。
   *
   * 两个进程同时建/撤授权时，只靠 mtime 重读仍有一个窗口：都读完、各自写，
   * 后写的会把前一个的改动整份盖掉。这里用 O_EXCL 锁文件把窗口关掉；锁的
   * 持有时间只有一次同步写盘，拿不到就明确 409 让调用方重试，不排队。
   * 崩溃留下的锁超过 5 秒按陈旧处理。
   */
  #withFileLock(action) {
    const lock = `${this.#file}.lock`;
    let fd = null;
    const openLock = () => {
      try {
        fd = openSync(lock, 'wx', 0o600);
        return true;
      } catch (error) {
        if (error?.code === 'EEXIST') return false;
        throw new HttpError(500, `无法锁定共享授权文件：${error?.message || error}`, 'share_lock_failed');
      }
    };
    if (!openLock()) {
      // 陈旧锁：崩溃进程不会自己释放。超过 5 秒按残留处理，重试一次。
      try {
        if (Date.now() - statSync(lock).mtimeMs > 5000) unlinkSync(lock);
      } catch {
        /* 被别人清掉或不可读：下面再试一次 */
      }
      if (!openLock()) {
        throw new HttpError(409, '另一个进程正在修改共享授权，请稍后重试', 'share_busy');
      }
    }
    try {
      return action();
    } finally {
      try {
        closeSync(fd);
      } catch {
        /* 已关闭 */
      }
      try {
        unlinkSync(lock);
      } catch {
        /* 已被清理 */
      }
    }
  }

  list({ fromProjectId = '', toProjectId = '' } = {}) {
    this.#ensure();
    return [...this.#items.values()]
      .filter((item) => !fromProjectId || item.fromProjectId === fromProjectId)
      .filter((item) => !toProjectId || item.toProjectId === toProjectId)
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
  create(raw, options = {}) {
    return this.#withFileLock(() => this.#createUnlocked(raw, options));
  }

  /**
   * 创建前的预检：不落盘，只回答「这些路径会共享出去什么」。
   *
   * 与 create 共用同一套校验（越界、凭据文件、硬链接、目标重叠都会直接报
   * 同一个错），额外给出每个路径的规范形式与类型，并对目录做一次**有上限**的
   * 敏感文件扫描——目录共享本来就不逐层扫，预检是让用户在授权前看见风险。
   */
  preview(raw) {
    const checked = this.#validate(raw);
    const paths = [];
    const warnings = [];
    for (const real of checked.resolved) {
      let info = null;
      try {
        info = statSync(real);
      } catch {
        continue;
      }
      const isDir = info.isDirectory();
      paths.push({
        path: real,
        type: isDir ? 'dir' : 'file',
        size: isDir ? 0 : Number(info.size) || 0,
        sensitive: !isDir && SENSITIVE_FILE_RE.test(real),
      });
      if (isDir) {
        const scan = scanSensitiveEntries(real);
        if (scan.files.length) {
          warnings.push({
            path: real,
            files: scan.files,
            scanned: scan.scanned,
            truncated: scan.truncated,
          });
        }
      }
    }
    return {
      ok: true,
      fromProjectId: checked.from.id,
      toProjectId: checked.toProjectId,
      paths,
      warnings,
      // 目录里有疑似凭据时，创建必须显式 allowSensitive；预览先告诉界面。
      requiresSensitiveConfirmation: warnings.length > 0,
    };
  }

  #validate(raw) {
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
    const to = this.#project(toProjectId, '目标');
    const declared = Array.isArray(payload.paths) ? payload.paths.map((item) => text(item, 600)) : [];
    if (!declared.length) {
      throw new HttpError(400, '至少要指定一个共享路径', 'share_paths_required');
    }
    // 空字符串会被 path.resolve 解析成源项目的 cwd——等于一键共享整个项目，
    // 而调用方很可能只是拼错了一个变量。要共享根目录就明确写 `.`。
    if (declared.some((item) => !item)) {
      throw new HttpError(400, '共享路径不能是空字符串（要共享项目根请写 `.`）', 'share_path_empty');
    }
    if (declared.length > SHARE_LIMITS.maxPaths) {
      throw new HttpError(400, `共享路径最多 ${SHARE_LIMITS.maxPaths} 个`, 'share_paths_too_many');
    }
    const resolved = [...new Set(declared.map((item) => this.#resolveSourcePath(from, item)))];
    // 直接共享一个凭据文件（.env / id_rsa / *.pem）与验收里「凭据不会扩散」
    // 正面冲突。目录共享不逐层扫描（成本见 security.js 的注释），但文件名
    // 已经写明了是密钥的，不该靠「用户是故意的」来放行。
    const sensitive = resolved.find((file) => {
      try {
        return statSync(file).isFile() && SENSITIVE_FILE_RE.test(file);
      } catch {
        return false;
      }
    });
    if (sensitive) {
      throw new HttpError(
        400,
        '不能直接共享凭据文件（.env、私钥、证书等）；要共享请改为共享它所在的项目目录',
        'share_sensitive_file',
      );
    }
    // 硬链接没有「路径」可校验：项目里一个指向 ~/.ssh/id_rsa 的硬链接，
    // realpath 仍是项目内的普通文件，读到的却是区外 inode。文件级共享
    // 直接拒绝 nlink>1；目录共享不逐层扫描（见 README 边界）。
    const hardlinked = resolved.find((file) => {
      try {
        const info = statSync(file);
        return info.isFile() && Number(info.nlink) > 1;
      } catch {
        return false;
      }
    });
    if (hardlinked) {
      throw new HttpError(
        400,
        '不能共享硬链接文件（同一份数据有多个路径，无法确认它属于本项目）',
        'share_hardlink',
      );
    }
    // 共享路径不能是**目标项目工作区的祖先**：目标要能写自己的 cwd，
    // 而这条授权又说这块数据只读——两个承诺互相矛盾。嵌套项目（B 在 A
    // 里面）很容易踩到，建的时候拒绝，比运行时解释「为什么它其实能写」
    // 更诚实。目标自己就在共享目录里时，这条共享本来也没有意义。
    const targetRoots = this.#projects.rootsFor(to, this.#globalRoots());
    const overlaps = resolved.some((file) =>
      targetRoots.some((root) => {
        try {
          return isInsideRoot(file, realpathSync.native(root));
        } catch {
          return false;
        }
      }),
    );
    if (overlaps) {
      throw new HttpError(
        400,
        '共享路径包含了目标项目的工作区：目标项目需要写自己的目录，无法同时保证这块数据只读',
        'share_overlaps_target',
      );
    }
    return {
      payload,
      from,
      to,
      toProjectId,
      resolved,
    };
  }

  #createUnlocked(raw, { now = () => new Date() } = {}) {
    const checked = this.#validate(raw);
    const { payload, from, toProjectId, resolved } = checked;
    // 目录共享不逐层拦截（运行时成本），但创建时给一次有上限的扫描：
    // 目录里躺着 .env / id_rsa 时默认拒绝，必须显式 allowSensitive 才放行。
    // 只警告不拦的话，「共享一个目录」仍然可能把凭据递给另一个项目。
    const sensitiveDirs = [];
    for (const real of resolved) {
      let info = null;
      try {
        info = statSync(real);
      } catch {
        continue;
      }
      if (!info.isDirectory()) continue;
      const scan = scanSensitiveEntries(real);
      if (scan.files.length) {
        sensitiveDirs.push({ path: real, files: scan.files, truncated: scan.truncated });
      }
    }
    if (sensitiveDirs.length && payload.allowSensitive !== true) {
      const names = sensitiveDirs
        .flatMap((item) => item.files)
        .slice(0, 6)
        .join('、');
      throw new HttpError(
        400,
        `共享目录里有疑似凭据文件（${names}${names.length >= 6 ? ' 等' : ''}）；` +
          '确认这些文件可以共享，请显式允许后再创建',
        'share_sensitive_files',
      );
    }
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
    try {
      this.#save();
    } catch (error) {
      // 写盘失败不能留下「内存里有、磁盘上没有」的授权：进程重启后它
      // 会消失，而用户已经看到「创建成功」。
      this.#items.delete(id);
      throw error;
    }
    return share;
  }

  /**
   * 撤销授权。
   *
   * 返回值里带 `revoked`：是否真的存在并删除。调用方（HTTP/CLI）据此决定要不要
   * 取消正在使用它的运行——这里不依赖 orchestrator，保持存储层无副作用。
   */
  revoke(shareId) {
    return this.#withFileLock(() => this.#revokeUnlocked(shareId));
  }

  #revokeUnlocked(shareId) {
    this.#ensure();
    const share = this.get(shareId);
    if (!share) return { ok: false, revoked: false, reason: '找不到这个共享授权' };
    this.#items.delete(share.id);
    try {
      this.#save();
    } catch (error) {
      // 写不进去就把内存里的删掉动作撤回：否则本次请求报错、授权却已经
      // 「消失」，重启后它又回来了，两端都不是用户以为的状态。
      this.#items.set(share.id, share);
      throw error;
    }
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
      // 根为空时下面每个路径都会被判「跑出源项目范围」，那条提示会误导
      // （看起来像用户选了越界路径，实际是项目的工作区范围失效了）。
      if (!roots.length) {
        throw new HttpError(409, `共享授权 ${id} 的源项目没有可用的工作区范围`, 'share_source_roots_empty');
      }
      const files = [];
      // dev/ino 供运行期复核：realpath 只说明「resolve 那一刻」是什么，
      // 挂载发生在之后。同一个路径被换成另一份数据（或另一个目录）时，
      // 路径字符串可能不变，但 inode 变了。
      const entries = [];
      for (const raw of share.paths) {
        let real = '';
        let info = null;
        try {
          real = realpathSync.native(raw);
          info = statSync(real);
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
        entries.push({
          path: real,
          dev: Number(info?.dev) || 0,
          ino: Number(info?.ino) || 0,
        });
      }
      resolved.push({
        shareId: share.id,
        fromProjectId: share.fromProjectId,
        toProjectId: share.toProjectId,
        paths: files,
        entries,
        fingerprint: pathFingerprint(files),
        mode: 'read',
        at: now().toISOString(),
      });
    }
    return resolved;
  }
}
