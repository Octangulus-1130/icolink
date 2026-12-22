/**
 * ArtifactManager（P-304）：附件、任务产出与最终交付的统一入口。
 *
 * 之前三样东西各走各的路：
 * - 附件是上传响应里的一段 JSON，刷新页面就没了；
 * - 任务产出是运行记录里的相对路径数组，只有「路径」没有「文件」；
 * - 最终交付物根本不存在这个概念。
 *
 * 这个类把它们收进同一张表，并且只回答三类问题：
 * 1. 这个文件是什么（类型、大小、哈希、谁产出的）；
 * 2. 它现在还在不在（每次读都重新 lstat，不缓存「存在」这个结论）；
 * 3. 能不能看、能看多少（路径归属 + 分页上限）。
 *
 * 它**不**删除用户文件。清理只作用于索引记录，因为索引里的路径都在用户的
 * 工作区里——那是成果本身，不是我们的缓存。这条边界在 `prune` 与 README
 * 里都写死了，避免以后有人顺手加一句 `rm`。
 *
 * 授权根是动态的：`resolveRoots()` 每次调用都重新读配置，用户在设置里删掉
 * 一个工作区之后，旧产物的预览会立刻被拒绝。运行级的完全访问是例外：只有
 * 那次运行确实被授予 fullAccess，它的 cwd 才会被当作额外根——授权跟着运行
 * 走，不跟着索引走。
 */

import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';

import {
  ARTIFACT_ID_RE,
  ARTIFACT_LIMITS,
  artifactIdOf,
  isTextMediaType,
  normalizeName,
  sha256File,
  sniffMedia,
} from './metadata.js';
import { ArtifactRegistry } from './registry.js';
import { readArtifactBytes as readFileBytes, readPreviewSlice } from './storage.js';
import { ArtifactError, assertArtifactFile, normalizeRoots, sameFileState } from './validation.js';
import { buildArtifactIndex } from '../storage/records.js';
import { isInsideRoot, isTooBroadRoot } from '../security.js';

const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW || 0);

function keyOf(file) {
  const resolved = path.resolve(String(file || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 只读文件头部：判断类型不需要整份文件。 */
async function sniffFile(file, name, maxBytes = ARTIFACT_LIMITS.sniffBytes) {
  let handle;
  try {
    handle = await open(file, READ_FLAGS);
    const info = await handle.stat();
    if (!info.isFile()) return sniffMedia(Buffer.alloc(0), name);
    const size = Math.min(info.size, maxBytes);
    const buffer = Buffer.alloc(size);
    if (size > 0) await handle.read(buffer, 0, size, 0);
    return sniffMedia(buffer, name);
  } catch {
    // 读不到头部时按「未知二进制」记，不猜类型：猜错会让预览把二进制当文本。
    return { mediaType: 'application/octet-stream', category: 'binary', kind: '', detectedBy: 'fallback' };
  } finally {
    await handle?.close().catch(() => {});
  }
}

function publicArtifact(record) {
  if (!record) return null;
  return {
    artifactId: record.artifactId,
    scope: record.scope,
    name: record.name,
    mediaType: record.mediaType,
    size: record.size,
    sha256: record.sha256,
    hashSkipped: record.hashSkipped,
    path: record.path,
    projectId: record.projectId,
    runId: record.runId,
    taskId: record.taskId,
    stepId: record.stepId,
    sourceHarness: record.sourceHarness,
    shared: record.shared,
    duplicateOf: record.duplicateOf,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    extractStatus: record.extractStatus,
    // 版本（P-308）：旧内容的指纹，最近 5 版。空数组表示「只见过这一版」，
    // 不是「没有版本概念」。
    versions: Array.isArray(record.history) ? record.history.map((item) => ({ ...item })) : [],
    text: record.text
      ? {
          kind: record.text.kind,
          status: record.text.status,
          chars: record.text.chars,
          extractorVersion: record.text.extractorVersion,
          // 路径要能点到磁盘上，但不在预览响应里重复给出绝对路径的副本。
          hasTextPath: Boolean(record.text.path),
        }
      : null,
  };
}

/**
 * 文件变了才留一版旧指纹。
 *
 * 只比 sha256 / size / mtime：三项都没变就是同一个文件，写一条重复历史
 * 只会把 5 个位置浪费在完全相同的记录上。
 */
function nextHistory(previous, state) {
  const list = Array.isArray(previous?.history) ? [...previous.history] : [];
  if (
    previous &&
    (previous.sha256 !== state.sha256 || previous.size !== state.size || previous.mtimeMs !== state.mtimeMs)
  ) {
    list.push({
      sha256: previous.sha256 || '',
      size: previous.size || 0,
      mtimeMs: previous.mtimeMs || 0,
      updatedAt: previous.updatedAt || '',
      runId: previous.runId || '',
    });
  }
  return list.slice(-5);
}

export class ArtifactManager {
  #registry;

  #resolveRoots;

  #isRunRootAllowed;

  #retentionDays;

  #hashMaxBytes;

  #hashBudgetBytes;

  /** 正在扫描的 runId → Promise。同一个运行被连点两次时不重复全量哈希。 */
  #indexing = new Map();

  constructor({
    file,
    registry = null,
    // 由装配层注入：读配置里的 workspaceRoots，不在这里 import config。
    resolveRoots = () => [],
    // 运行结束后是否仍允许把那次运行的 cwd 当作额外根。返回该运行的 cwd，
    // 空串表示不允许。返回布尔值无法说明「是哪个目录」，因此不接受。
    isRunRootAllowed = () => '',
    maxEntries = ARTIFACT_LIMITS.maxEntries,
    // 可以是数字，也可以是函数（运行中改了设置要立刻生效）。
    retentionDays = ARTIFACT_LIMITS.retentionDays,
    maxHashBytes = ARTIFACT_LIMITS.maxHashBytes,
    // 一次 indexRun 最多哈希多少字节。200 个文件各 16 MB 会让一次「打开
    // 产出面板」变成 3.2 GB 的读盘，这里给它一个总预算。
    hashBudgetBytes = 64 * 1024 * 1024,
  } = {}) {
    this.#registry = registry || new ArtifactRegistry(file, { maxEntries });
    this.#resolveRoots = typeof resolveRoots === 'function' ? resolveRoots : () => [];
    this.#isRunRootAllowed = typeof isRunRootAllowed === 'function' ? isRunRootAllowed : () => '';
    this.#retentionDays = typeof retentionDays === 'function' ? retentionDays : () => retentionDays;
    const hashCap = Number(maxHashBytes);
    this.#hashMaxBytes = Number.isFinite(hashCap) && hashCap > 0 ? hashCap : ARTIFACT_LIMITS.maxHashBytes;
    const budget = Number(hashBudgetBytes);
    this.#hashBudgetBytes = Number.isFinite(budget) && budget > 0 ? budget : 64 * 1024 * 1024;
  }

  get file() {
    return this.#registry.file;
  }

  stats() {
    return this.#registry.stats();
  }

  async #roots() {
    let roots = [];
    try {
      roots = await normalizeRoots(this.#resolveRoots());
    } catch {
      roots = [];
    }
    return roots;
  }

  /**
   * 某条记录允许被读取的根。
   *
   * 当前工作区 + （仅当那次运行被授予完全访问时）它当时的 cwd。
   *
   * 额外根来自 **运行记录**，不是索引里的 `root`：索引可以被手工编辑，
   * 一条「root 写成 C:\」的记录配上任意 fullAccess runId 就是任意文件读取。
   * 这里要求记录里写的 root 与 run.cwd 一致，且目录本身不是链接、不是 home
   * 或磁盘根。
   */
  async #rootsFor(record) {
    const roots = await this.#roots();
    if (!record?.runId) return roots;
    let runCwd = '';
    try {
      runCwd = this.#isRunRootAllowed(record.runId) || '';
    } catch {
      runCwd = '';
    }
    if (typeof runCwd !== 'string' || !runCwd) return roots;
    try {
      const info = await lstat(runCwd);
      if (info.isSymbolicLink() || !info.isDirectory()) return roots;
      const real = await realpath(runCwd);
      if (isTooBroadRoot(real)) return roots;
      if (record.root && keyOf(record.root) !== keyOf(real)) return roots;
      if (!roots.some((root) => keyOf(root) === keyOf(real))) roots.push(real);
    } catch {
      /* 运行目录不在了：不加根，预览会按未授权处理 */
    }
    return roots;
  }

  /* ── 注册 ─────────────────────────────────────────────── */

  /**
   * 登记一批刚上传的附件。
   *
   * 返回与入参等长的数组，每条都带上 `artifactId`（登记失败时为空串）。
   * 上传本身绝不能因为登记失败而回滚：附件已经落盘，登记只是给它补一份
   * 元数据；把「元数据没写成」升级成「上传失败」会让用户丢掉文件。
   *
   * @param {Array<object>} files handleUpload 返回的 files
   */
  async registerUploads(files = []) {
    const list = Array.isArray(files) ? files : [];
    if (!list.length) return list;
    const roots = await this.#roots();
    const now = new Date().toISOString();
    const records = [];
    // 用**入参下标**做键，而不是路径字符串。
    // 同一个文件可以有很多种写法：macOS 的 /var 与 /private/var、Windows 的
    // 8.3 短名、中间某一级是 junction。`assertArtifactFile` 拿到的是 realpath，
    // 原始 entry.path 未必等于它；按字符串回查会「登记成功但返回空 artifactId」，
    // 预览随即 404。下标是唯一不依赖路径写法的稳定标识。
    const seen = new Map();
    // 登记失败的原因要带回去：`registered:false` 本身说不清是「不在授权根」
    // 还是「文件刚好被删」。用户不该只能猜。
    const failures = new Map();
    // 同一批里出现两份内容相同的文件时，registry 里还查不到彼此：
    // 用这张表补上「批内重复」，否则只有第二批上传才会被认出来。
    const batchBySha = new Map();

    const limit = Math.min(list.length, 128);
    for (let index = 0; index < limit; index += 1) {
      const entry = list[index];
      if (!entry || typeof entry.path !== 'string') continue;
      let info;
      try {
        info = await assertArtifactFile(entry.path, { roots, allowMissing: true });
      } catch (error) {
        failures.set(index, error?.code || 'artifact_invalid');
        continue;
      }
      if (!info) {
        failures.set(index, 'artifact_missing');
        continue;
      }

      const media = entry.mediaType
        ? {
            mediaType: entry.mediaType,
            category: entry.mediaCategory || '',
            kind: entry.kind || '',
            detectedBy: entry.detectedBy || 'content',
          }
        : await sniffFile(info.real, entry.name);

      // 优先用上传链路已经算好的哈希：附件刚在内存里，重算一遍纯属浪费。
      const sha =
        typeof entry.sha256 === 'string' && /^[a-f0-9]{64}$/.test(entry.sha256)
          ? entry.sha256
          : await sha256File(info.real, { maxBytes: this.#hashMaxBytes });

      const artifactId = artifactIdOf(info.real);
      const previous = this.#registry.get(artifactId);
      const record = {
        artifactId,
        scope: 'input',
        name: normalizeName(entry.name || path.basename(info.real)),
        mediaType: media.mediaType,
        size: info.size,
        sha256: sha,
        hashSkipped: !sha && info.size > 0,
        path: info.real,
        // 归属根由校验层给：它已经比对过真实路径，这里再按字符串找一次
        // 会在根是别名时写进一个对不上的值。
        root: info.root || '',
        projectId: '',
        runId: '',
        taskId: '',
        stepId: '',
        sourceHarness: '',
        shared: false,
        duplicateOf: '',
        mtimeMs: info.mtimeMs,
        createdAt: previous?.createdAt || now,
        updatedAt: now,
        history: nextHistory(previous, { sha256: sha, size: info.size, mtimeMs: info.mtimeMs }),
        text: entry.textPath
          ? {
              // 可读副本与原件同目录。它也走一次校验：索引里的路径同样不可信。
              path: entry.textPath,
              kind: entry.textKind || media.kind || '',
              status: entry.textStatus || '',
              chars: Number(entry.textChars) || 0,
              extractorVersion: entry.extractorVersion || '',
            }
          : null,
        extractStatus: entry.textStatus || '',
      };

      // 内容重复是「同一个文件出现在两个地方」，不是同一条记录被写两次。
      const duplicate = this.#registry.findDuplicates(sha, artifactId)[0];
      if (duplicate) record.duplicateOf = duplicate.artifactId;
      else if (sha && batchBySha.has(sha)) record.duplicateOf = batchBySha.get(sha);
      if (sha && !batchBySha.has(sha)) batchBySha.set(sha, artifactId);
      records.push(record);
      seen.set(index, record);
    }

    if (records.length) {
      try {
        this.#registry.upsertMany(records, { now });
      } catch {
        // 索引写不进去（磁盘满、目录只读）不该让整次上传返回 500。
        // 调用方仍能拿到文件与 textStatus，界面会显示「未登记」而不是「失败」。
        return list.map((entry) => ({
          ...entry,
          artifactId: '',
          registered: false,
          registerReason: 'index_write_failed',
        }));
      }
    }

    return list.map((entry, index) => {
      if (!entry || typeof entry.path !== 'string') return entry;
      const record = seen.get(index);
      if (!record) {
        return {
          ...entry,
          artifactId: '',
          registered: false,
          registerReason: failures.get(index) || 'artifact_not_registered',
        };
      }
      return {
        ...entry,
        artifactId: record.artifactId,
        sha256: record.sha256,
        mediaType: record.mediaType,
        duplicateOf: record.duplicateOf,
        registered: true,
      };
    });
  }

  /**
   * 把一次运行的产物登记进索引。
   *
   * 同一运行正在扫描时复用同一条 Promise：产出面板被连点两下，不该同时
   * 发起两次「最多 200 个文件 × 16 MB」的哈希。
   */
  async indexRun(run) {
    if (!run || typeof run.id !== 'string')
      return { artifacts: [], skipped: [], indexedAt: new Date().toISOString() };
    const running = this.#indexing.get(run.id);
    if (running) return running;
    const task = this.#indexRun(run).finally(() => this.#indexing.delete(run.id));
    this.#indexing.set(run.id, task);
    return task;
  }

  async #indexRun(run) {
    const empty = { artifacts: [], skipped: [], indexedAt: new Date().toISOString() };
    if (!run || typeof run.id !== 'string' || !run.cwd) return empty;
    let cwd;
    try {
      cwd = await realpath(run.cwd);
    } catch {
      return { ...empty, skipped: [{ path: run.cwd, reason: 'cwd_missing' }] };
    }

    const roots = await this.#roots();
    const allowed = [...roots];
    // 权限快照的真实字段是 `mode`（'full' | 'workspace'）。不再兼容
    // `permission.fullAccess`：那个字段没有任何写入方，留着只会变成
    // 第二条没人审计的授权依据。
    const fullAccess = run.permission?.mode === 'full';
    if (fullAccess && !isTooBroadRoot(cwd) && !allowed.some((root) => keyOf(root) === keyOf(cwd))) {
      // 完全访问是「这一次运行」的授权：它当时的 cwd 可以被读，但不会
      // 被写回配置，也不会让别的运行跟着获得同一个根。
      allowed.push(cwd);
    }

    const items = buildArtifactIndex(run).slice(0, ARTIFACT_LIMITS.maxListPerRun);
    const now = new Date().toISOString();
    const records = [];
    const skipped = [];
    // 同一文件被多个任务认领时只留一条记录；同批里内容相同但路径不同的
    // 文件，也要能互相认出「这是同一份内容」。
    const seenIds = new Set();
    const batchBySha = new Map();
    // 本次扫描已经花在哈希上的字节。超出预算的文件只登记「大小 + 类型」，
    // 不算哈希——否则打开一次产出面板可能触发几个 GB 的读盘。
    let hashedBytes = 0;

    for (const item of items) {
      const abs = path.resolve(cwd, item.path);
      if (!isInsideRoot(cwd, abs)) {
        skipped.push({ path: item.path, reason: 'outside_run' });
        continue;
      }
      let info;
      try {
        info = await assertArtifactFile(abs, { roots: allowed, allowMissing: true });
      } catch (error) {
        skipped.push({ path: item.path, reason: error?.code || 'invalid' });
        continue;
      }
      if (!info) {
        skipped.push({ path: item.path, reason: 'missing' });
        continue;
      }

      const artifactId = artifactIdOf(info.real);
      if (seenIds.has(artifactId)) continue;
      seenIds.add(artifactId);
      const previous = this.#registry.get(artifactId);
      if (
        previous &&
        sameFileState(previous, info) &&
        previous.taskId === (item.taskId || '') &&
        previous.sourceHarness === (item.harnessId || '') &&
        previous.shared === (item.shared === true) &&
        // 项目归属也算「变了」：B16 之前登记的老记录 projectId 为空，
        // 不补这一次，导出会按「不属于这个项目」把产物全部跳过。
        (previous.projectId || '') === (run.projectId || '')
      ) {
        continue;
      }

      const media = await sniffFile(info.real, item.path);
      // 同一个文件被两个任务认领时，哈希只需要算一次：按 key 复用。
      let sha = previous && sameFileState(previous, info) && previous.sha256 ? previous.sha256 : '';
      if (
        !sha &&
        info.size > 0 &&
        info.size <= this.#hashMaxBytes &&
        info.size <= this.#hashBudgetBytes - hashedBytes
      ) {
        sha = await sha256File(info.real, { maxBytes: this.#hashMaxBytes });
        if (sha) hashedBytes += info.size;
      }
      const duplicate = this.#registry.findDuplicates(sha, artifactId)[0];
      const duplicateId = duplicate?.artifactId || (sha ? batchBySha.get(sha) || '' : '');
      if (sha && !batchBySha.has(sha)) batchBySha.set(sha, artifactId);

      records.push({
        artifactId,
        scope: previous?.scope === 'final' ? 'final' : 'output',
        name: normalizeName(path.basename(info.real)),
        mediaType: media.mediaType,
        size: info.size,
        sha256: sha,
        hashSkipped: !sha && info.size > 0,
        path: info.real,
        root: cwd,
        projectId: run.projectId || previous?.projectId || '',
        runId: run.id,
        taskId: item.taskId || '',
        stepId: item.stepId || '',
        sourceHarness: item.harnessId || '',
        shared: item.shared === true,
        duplicateOf: previous?.duplicateOf || duplicateId || '',
        mtimeMs: info.mtimeMs,
        createdAt: previous?.createdAt || now,
        updatedAt: now,
        history: nextHistory(previous, { sha256: sha, size: info.size, mtimeMs: info.mtimeMs }),
        text: previous?.text || null,
        extractStatus: previous?.extractStatus || '',
      });
    }

    if (records.length) this.#registry.upsertMany(records, { now });
    const registered = records.map((record) => this.#registry.get(record.artifactId)).filter(Boolean);
    return { artifacts: registered.map(publicArtifact), skipped, indexedAt: now };
  }

  /* ── 查询 ─────────────────────────────────────────────── */

  list({ runId = '', scope = '' } = {}) {
    const records = runId ? this.#registry.listByRun(runId) : this.#registry.all();
    const filtered = scope ? records.filter((record) => record.scope === scope) : records;
    return filtered.map(publicArtifact);
  }

  get(artifactId) {
    if (!ARTIFACT_ID_RE.test(String(artifactId || ''))) {
      throw new ArtifactError('artifact_id_invalid', '产物 id 不合法', 400);
    }
    return publicArtifact(this.#registry.get(artifactId));
  }

  /**
   * 读一页正文。
   *
   * 顺序很重要：先取记录 → 再算授权根 → 再验证路径 → 最后才读。反过来
   * （先读再验证）等于把「文件存在」这个信息泄露给未授权的调用方。
   */
  async preview(artifactId, { offset = 0, limit = ARTIFACT_LIMITS.previewChars } = {}) {
    if (!ARTIFACT_ID_RE.test(String(artifactId || ''))) {
      throw new ArtifactError('artifact_id_invalid', '产物 id 不合法', 400);
    }
    const record = this.#registry.get(artifactId);
    if (!record) throw new ArtifactError('artifact_not_found', '找不到这个产物', 404);
    const roots = await this.#rootsFor(record);
    // 路径必须可读；这一句同时把「不存在」与「不在授权范围」区分开。
    const info = await assertArtifactFile(record.path, { roots });

    const wantsText = isTextMediaType(record.mediaType);
    const extracted = record.text?.path && record.text.status === 'extracted' ? record.text.path : '';

    let source = '';
    let sourceInfo = info;
    let kind = 'text';
    if (extracted) {
      try {
        sourceInfo = await assertArtifactFile(extracted, { roots });
        source = extracted;
        kind = 'extracted';
      } catch {
        // 可读副本被删了：退回原文件。原件是文本时仍可预览，否则报二进制。
        source = '';
      }
    }
    if (!source && wantsText) {
      source = info.real;
      sourceInfo = info;
    }

    if (!source) {
      return {
        artifact: publicArtifact(record),
        kind: 'binary',
        text: null,
        offset: 0,
        limit: 0,
        total: 0,
        fileBytes: info.size,
        truncated: false,
        nextOffset: null,
        // 抽不出来时把原因带出去：超时与「格式不支持」是两件事。
        reason: record.extractStatus || 'binary',
      };
    }

    const slice = await readPreviewSlice(source, {
      offset,
      limit,
      kind,
      // open 之后复核 dev/ino：检查与读取之间路径被换掉时，拒绝这次读取。
      expected: sourceInfo,
    });
    return { artifact: publicArtifact(record), ...slice };
  }

  /**
   * 校验并返回原件的可读路径（下载用）。
   *
   * 与预览 / 导出共用同一套边界检查（授权根、链接、dev/ino），区别只是
   * 不把文件读进内存：下载可能几十 MB，流式发出去即可。
   */
  async artifactFile(artifactId) {
    if (!ARTIFACT_ID_RE.test(String(artifactId || ''))) {
      throw new ArtifactError('artifact_id_invalid', '产物 id 不合法', 400);
    }
    const record = this.#registry.get(artifactId);
    if (!record) throw new ArtifactError('artifact_not_found', '找不到这个产物', 404);
    const roots = await this.#rootsFor(record);
    const info = await assertArtifactFile(record.path, { roots });
    return { artifact: publicArtifact(record), file: info.real, size: Number(info.size) || 0 };
  }

  /**
   * 读取完整字节（P-307 导出）。
   *
   * 授权、符号链接与 dev/ino 复核全部复用预览那条路径；唯一的区别是
   * 上限由调用方给（导出 32 MB），而预览固定 2 MB。导出会把文件带出应用
   * 边界，所以这里的检查不能比预览松。
   */
  async readArtifactBytes(artifactId, { maxBytes = 32 * 1024 * 1024 } = {}) {
    if (!ARTIFACT_ID_RE.test(String(artifactId || ''))) {
      throw new ArtifactError('artifact_id_invalid', '产物 id 不合法', 400);
    }
    const record = this.#registry.get(artifactId);
    if (!record) throw new ArtifactError('artifact_not_found', '找不到这个产物', 404);
    const roots = await this.#rootsFor(record);
    const info = await assertArtifactFile(record.path, { roots });
    const buffer = await readFileBytes(info.real, { expected: info, maxBytes });
    return { artifact: publicArtifact(record), buffer };
  }

  /** 标记为最终交付（P-307 导出时会调用；现在只提供入口）。 */
  setScope(artifactId, scope = 'final') {
    if (!ARTIFACT_ID_RE.test(String(artifactId || ''))) {
      throw new ArtifactError('artifact_id_invalid', '产物 id 不合法', 400);
    }
    if (!['input', 'output', 'final'].includes(scope)) {
      throw new ArtifactError('artifact_scope_invalid', '归属只能是 input / output / final', 400);
    }
    const record = this.#registry.get(artifactId);
    if (!record) throw new ArtifactError('artifact_not_found', '找不到这个产物', 404);
    const [saved] = this.#registry.upsertMany([{ ...record, scope }]);
    return publicArtifact(saved);
  }

  /* ── 维护 ─────────────────────────────────────────────── */

  /**
   * 保留策略。只删索引，不删文件——见文件头与 registry.prune 的说明。
   * 正在运行的 run 一律保护：用户回来还要看它的产出。
   */
  prune({ protectedRunIds = [] } = {}) {
    // 保留天数每次重新读：用户在设置里改了 30 → 7，不该等到下次重启。
    let days = ARTIFACT_LIMITS.retentionDays;
    try {
      const value = Number(this.#retentionDays());
      if (Number.isFinite(value) && value >= 0) days = value;
    } catch {
      /* 读配置失败：按默认 30 天，不因为一个读不到的值把清理关掉 */
    }
    return this.#registry.prune({
      retentionDays: days,
      maxEntries: ARTIFACT_LIMITS.maxEntries,
      protectedRunIds,
    });
  }

  forget(artifactId) {
    if (!ARTIFACT_ID_RE.test(String(artifactId || ''))) return false;
    return this.#registry.remove(artifactId);
  }

  /** 会话删除时清掉该运行的产物索引条目（不删用户文件）。 */
  forgetRun(runId) {
    if (!/^run_[A-Za-z0-9_-]{4,40}$/.test(String(runId || ''))) return 0;
    return this.#registry.removeByRun(runId);
  }
}
