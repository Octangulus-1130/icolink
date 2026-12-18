/**
 * 产物索引（P-304）：一份可查询的「这个文件是什么」清单。
 *
 * 它和运行记录的分工必须说清楚，否则很快会出现两份互相矛盾的真相：
 *
 * - 运行记录回答「这次跑出了哪些路径」——它是调度事实，跟着 run 走；
 * - 产物索引回答「这个路径对应的文件现在是什么样」——它是文件事实，跟着
 *   文件走，同一个文件被两次运行写到，索引里仍然只有一条。
 *
 * 因此索引的键是「绝对路径」，不是 runId。删掉一次运行记录，产物元数据
 * 还在；反过来，索引被清理，运行记录里的路径也不会消失——两边都不是对方
 * 的备份，各自回答不同的问题。
 *
 * 落盘用 `writeJsonDurable`（fsync + rename）。索引坏了只影响「元数据」，
 * 不会影响用户的文件；这是刻意的：宁可重建索引，也不能让一次写坏牵连工作区。
 *
 * 多进程（桌面端 / CLI / MCP）共写这一份文件时，规则是：
 * - 只把**本进程改过**的记录并进磁盘，不整份回写内存——否则别的进程刚
 *   裁掉的记录会被我们「复活」；
 * - 删除用墓碑（`#deleted`）带一次，写盘时从合并结果里去掉；
 * - 「读—合并—写」之间的窗口仍在，最后写入者会覆盖同一毫秒内的另一条更新。
 * 索引不是账本，丢一条元数据可以由运行记录重建，所以没有引入文件锁。
 */

import { existsSync, readFileSync, renameSync, statSync } from 'node:fs';

import { ARTIFACT_LIMITS, ARTIFACT_SCHEMA } from './metadata.js';
import { sanitizeRecord } from './validation.js';
import { writeJsonDurable } from '../storage/session-files.js';

/** 索引文件格式版本。 */
export const REGISTRY_SCHEMA = 1;

/** 一份索引最多多大。超过它就不解析：那不是一个索引，是一份被塞满的日志。 */
const MAX_INDEX_BYTES = 16 * 1024 * 1024;

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function sortByUpdatedAsc(a, b) {
  // 字符串比较而不是 localeCompare：后者在边界字符上依赖 ICU，跨平台不一致。
  const left = String(a.updatedAt);
  const right = String(b.updatedAt);
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export class ArtifactRegistry {
  #file;

  #maxEntries;

  #records = new Map();

  /** 本进程改过、还没落盘的 id。只有它们有资格覆盖磁盘上的同名记录。 */
  #dirty = new Set();

  /** 本进程删掉的 id。写盘时从合并结果里剔除，否则会被磁盘内容带回来。 */
  #deleted = new Set();

  #loaded = false;

  /** 坏索引备份失败时置位：继续写会覆盖唯一一份残骸，必须停下。 */
  #blocked = false;

  constructor(file, { maxEntries = ARTIFACT_LIMITS.maxEntries } = {}) {
    if (typeof file !== 'string' || !file) throw new Error('产物索引需要文件路径');
    this.#file = file;
    this.#maxEntries = Math.max(50, Math.trunc(Number(maxEntries) || ARTIFACT_LIMITS.maxEntries));
  }

  get file() {
    return this.#file;
  }

  /**
   * 读盘。损坏或过大的文件整份改名备份，再从空索引开始。
   *
   * 不尝试「逐条抢救」：半截 JSON 里剩下的条目无法证明自己完整，按它恢复
   * 只会让界面显示一批大小/哈希都对不上的记录。备份留着，需要时人工看。
   * 备份失败（Windows 文件被占用等）时置 `#blocked`，后续写入直接拒绝，
   * 绝不在没有备份的情况下覆盖原文件。
   */
  load() {
    let data = null;
    let oversized = false;
    try {
      if (statSync(this.#file).size > MAX_INDEX_BYTES) oversized = true;
    } catch {
      /* 文件不存在：正常情况 */
    }
    if (!oversized) data = readJson(this.#file);

    const records = [];
    let repaired = false;
    if (!oversized && data && Array.isArray(data.artifacts)) {
      const seen = new Set();
      for (const raw of data.artifacts) {
        const record = sanitizeRecord(raw);
        if (!record || seen.has(record.artifactId)) continue;
        seen.add(record.artifactId);
        records.push(record);
      }
      if (records.length !== data.artifacts.length) repaired = true;
    } else if (existsSync(this.#file)) {
      repaired = true;
      if (!this.#quarantine()) this.#blocked = true;
    }

    this.#records = new Map(records.map((record) => [record.artifactId, record]));
    this.#dirty.clear();
    this.#deleted.clear();
    this.#loaded = true;
    return { records: [...this.#records.values()], repaired, blocked: this.#blocked };
  }

  #quarantine() {
    try {
      renameSync(this.#file, `${this.#file}.corrupt-${Date.now()}.bak`);
      return true;
    } catch {
      return false;
    }
  }

  #ensureLoaded() {
    if (!this.#loaded) this.load();
  }

  all() {
    this.#ensureLoaded();
    return [...this.#records.values()];
  }

  get(artifactId) {
    this.#ensureLoaded();
    return this.#records.get(artifactId) || null;
  }

  listByRun(runId) {
    this.#ensureLoaded();
    const id = String(runId || '');
    return [...this.#records.values()].filter((record) => record.runId === id);
  }

  /** 内容相同、但不是同一条记录：重复文件识别的依据。 */
  findDuplicates(sha256, exceptId = '') {
    this.#ensureLoaded();
    if (!sha256) return [];
    return [...this.#records.values()].filter(
      (record) => record.sha256 === sha256 && record.artifactId !== exceptId,
    );
  }

  /**
   * 批量写入。返回真正落盘的记录（已合并重复项与旧 createdAt）。
   *
   * 合并规则是「本进程的改动优先」：磁盘上新增的记录带进来，但磁盘上**缺少**
   * 的记录不会被内存补回去——那可能是另一个进程刚裁掉的，补回去就是复活。
   */
  upsertMany(records = [], { now = new Date().toISOString() } = {}) {
    this.#ensureLoaded();
    if (this.#blocked) throw new Error('产物索引损坏且无法备份，已停止写入');
    const map = this.#mergeFromDisk(now);

    for (const incoming of records) {
      const record = sanitizeRecord(incoming, { now });
      if (!record) continue;
      const previous = map.get(record.artifactId);
      const merged = {
        ...record,
        createdAt: previous?.createdAt || record.createdAt,
        duplicateOf: record.duplicateOf || previous?.duplicateOf || '',
      };
      map.set(merged.artifactId, merged);
      this.#dirty.add(merged.artifactId);
      this.#deleted.delete(merged.artifactId);
    }

    const capped = this.#cap(map);
    for (const id of capped) this.#dirty.delete(id);
    // 先更新内存再落盘：写盘失败时至少本次进程还能回答「它是什么」，
    // 而磁盘上的旧索引仍然是一份自洽的（虽然少一条的）清单。
    this.#records = map;
    this.#persist(now);

    return records.map((record) => this.#records.get(record?.artifactId)).filter(Boolean);
  }

  remove(artifactId) {
    this.#ensureLoaded();
    if (this.#blocked) return false;
    if (!this.#records.has(artifactId)) return false;
    this.#records.delete(artifactId);
    this.#dirty.delete(artifactId);
    this.#deleted.add(artifactId);
    this.#persist();
    return true;
  }

  /** 删除某个运行的全部产物索引记录（只删元数据，不删用户工作区里的文件）。 */
  removeByRun(runId) {
    const id = String(runId || '');
    if (!/^run_[A-Za-z0-9_-]{4,60}$/.test(id)) return 0;
    this.#ensureLoaded();
    if (this.#blocked) return 0;
    const gone = [];
    for (const [artifactId, record] of this.#records) {
      if (record?.runId !== id) continue;
      this.#records.delete(artifactId);
      this.#dirty.delete(artifactId);
      this.#deleted.add(artifactId);
      gone.push(artifactId);
    }
    if (gone.length) this.#persist();
    return gone.length;
  }

  /**
   * 保留策略：先按天数，再按条数。
   *
   * **只删索引记录，不删用户的文件。** 索引里的路径位于用户的工作区，那是
   * 用户的成果；「清理元数据」和「删成果」是两件事，后者必须由用户显式
   * 发起（P-307 的导出/清理入口），不能藏在一次保留策略里。
   */
  prune({
    retentionDays = ARTIFACT_LIMITS.retentionDays,
    maxEntries = this.#maxEntries,
    protectedRunIds = [],
    now = Date.now(),
  } = {}) {
    this.#ensureLoaded();
    if (this.#blocked) return [];
    const keep = new Set((Array.isArray(protectedRunIds) ? protectedRunIds : []).filter(Boolean));
    const days = Number(retentionDays);
    const cutoff = Number.isFinite(days) && days > 0 ? now - days * 24 * 60 * 60 * 1000 : null;
    const removed = [];
    for (const record of [...this.#records.values()]) {
      if (record.runId && keep.has(record.runId)) continue;
      const at = Date.parse(record.updatedAt);
      if (cutoff !== null && Number.isFinite(at) && at < cutoff) {
        this.#records.delete(record.artifactId);
        this.#dirty.delete(record.artifactId);
        this.#deleted.add(record.artifactId);
        removed.push(record.artifactId);
      }
    }
    const capped = this.#cap(this.#records, { maxEntries });
    for (const id of capped) this.#dirty.delete(id);
    if (removed.length || capped.length) this.#persist();
    return removed;
  }

  /** 清空索引（诊断与测试用）。不动任何文件。 */
  clear() {
    this.#ensureLoaded();
    for (const id of this.#records.keys()) this.#deleted.add(id);
    this.#records = new Map();
    this.#dirty.clear();
    this.#persist();
  }

  stats() {
    this.#ensureLoaded();
    let bytes = 0;
    let inputs = 0;
    let outputs = 0;
    let missingHash = 0;
    for (const record of this.#records.values()) {
      bytes += Number(record.size) || 0;
      if (record.scope === 'input') inputs += 1;
      else outputs += 1;
      if (!record.sha256) missingHash += 1;
    }
    return { count: this.#records.size, inputs, outputs, bytes, missingHash };
  }

  /** 磁盘内容 + 本进程未落盘的改动 − 本进程的删除。 */
  #mergeFromDisk(now) {
    const map = new Map();
    const fileExists = existsSync(this.#file);
    const disk = readJson(this.#file);
    if (fileExists && !disk) {
      // 文件在、但读不出（EMFILE / EBUSY / 半截写入）。不能当成「盘上没有
      // 记录」——那样这次写入会把整份索引覆盖成只剩本批改动。宁可让本次
      // 写入失败，也不能把别人的索引吃掉。
      throw new Error('产物索引暂时无法读取，本次写入已放弃');
    }
    if (disk && Array.isArray(disk.artifacts)) {
      for (const raw of disk.artifacts) {
        const record = sanitizeRecord(raw, { now });
        if (record) map.set(record.artifactId, record);
      }
    }
    for (const id of this.#dirty) {
      const record = this.#records.get(id);
      if (!record) continue;
      const onDisk = map.get(id);
      if (!onDisk || String(record.updatedAt) >= String(onDisk.updatedAt)) map.set(id, record);
    }
    for (const id of this.#deleted) map.delete(id);
    return map;
  }

  #cap(map, { maxEntries = this.#maxEntries } = {}) {
    if (map.size <= maxEntries) return [];
    const ordered = [...map.values()].sort(sortByUpdatedAsc);
    const removed = [];
    for (const record of ordered.slice(0, map.size - maxEntries)) {
      map.delete(record.artifactId);
      this.#deleted.add(record.artifactId);
      removed.push(record.artifactId);
    }
    return removed;
  }

  #persist(now = new Date().toISOString()) {
    if (this.#blocked) throw new Error('产物索引损坏且无法备份，已停止写入');
    const map = this.#mergeFromDisk(now);
    writeJsonDurable(this.#file, {
      schema: REGISTRY_SCHEMA,
      artifactSchema: ARTIFACT_SCHEMA,
      updatedAt: now,
      artifacts: [...map.values()],
    });
    this.#dirty.clear();
    this.#deleted.clear();
  }
}
