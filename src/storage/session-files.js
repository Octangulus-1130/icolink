/**
 * 会话文件的分层存储（P-301）。
 *
 * v1 把最近 40 次运行塞进一个 `sessions.json`，每次状态变化都整份重写：
 *
 * - 写放大：一次运行在跑的时候，每 1.2 秒要把另外 39 次运行也重写一遍；
 * - 风险集中：一个字节坏掉，40 次历史一起打不开；
 * - 无法做保留策略：除了「留最近 40 条」，没有别的维度可用。
 *
 * 现在拆成两层：
 *
 *   sessions.json        索引（小，只放列表要用的字段）
 *   runs/<runId>.json    每次运行一份完整记录
 *
 * 写入只碰「这次真的变了的那份」，并且是 fsync + rename——落盘要么是旧内容，
 * 要么是新内容，不会出现半截 JSON。旧的 `sessions.json` 会被整份改名成
 * `sessions.json.v1.bak` 留在原地，出问题还能手工回退。
 */

import {
  closeSync,
  writeFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { MAX_RAW_SIDECAR_BYTES } from '../store/constants.js';
import { eventPathOf, removeEventFile } from '../event-spill.js';

/** 索引格式版本。 */
export const INDEX_SCHEMA = 2;

/** 运行 id 直接当文件名用，所以必须先过这一关——不接受 `../` 这类东西。 */
const RUN_ID_RE = /^run_[A-Za-z0-9_-]{4,40}$/;
const RUN_FILE_RE = /^(run_[A-Za-z0-9_-]{4,40})\.json$/;
const STEP_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 原子且持久地写一个 JSON 文件。
 *
 * 比 `util.atomicWriteJson` 多两步：写之前 fsync 文件、rename 之后 fsync 目录。
 * 少了它们，`rename` 只是「目录项改了」，断电后可能留下一个长度为 0 的新文件。
 */
export function writeJsonDurable(file, value, { mode = 0o600 } = {}) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  const data = JSON.stringify(value, null, 2);
  const fd = openSync(tmp, 'w', mode);
  try {
    // 用 writeFileSync 而不是 writeSync：后者可能短写（磁盘满、信号打断），
    // 半截 JSON 一旦被 rename 到位，下次启动就会把它当成「记录不存在」。
    writeFileSync(fd, data, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
  // 目录项也要落盘。Windows 上目录不能按文件打开，失败就跳过——
  // 那里由 NTFS 自己的日志保证 rename 的原子性。
  try {
    const dfd = openSync(path.dirname(file), 'r');
    try {
      fsyncSync(dfd);
    } finally {
      closeSync(dfd);
    }
  } catch {
    /* Windows / 某些文件系统不支持对目录 fsync */
  }
}

export class SessionFiles {
  constructor(indexFile, options = {}) {
    if (typeof indexFile !== 'string' || !indexFile) throw new Error('SessionFiles 需要索引文件路径');
    const { maxRuns = 40, maxBytes = 64 * 1024 * 1024 } = options;
    this.indexFile = indexFile;
    this.dir = path.dirname(indexFile);
    // 目录名跟着索引文件走，而不是一律叫 runs/：
    // 正式数据目录下它是 `~/.icolink/runs`；测试与调试常常把索引放在临时目录，
    // 若都写进同一个 runs/，几十个 Store 会互相看见对方的记录（并且互相裁剪）。
    this.runsDir =
      options.runsDir ||
      (path.basename(indexFile) === 'sessions.json' ? path.join(this.dir, 'runs') : `${indexFile}.runs`);
    this.maxRuns = maxRuns;
    this.maxBytes = maxBytes;
    // 附属文件清理失败原因（例如事件文件被换成链接/目录）。
    this.lastCleanupError = '';
    // 本进程的启动时间。裁剪时用它区分「我加载之前就存在的老记录」和
    // 「我启动之后别的进程新建的记录」——后者不在我的内存里，不能删。
    this.startedAt = Date.now();
  }

  runPath(runId) {
    if (!RUN_ID_RE.test(String(runId || ''))) throw new Error('非法的运行 id');
    return path.join(this.runsDir, `${runId}.json`);
  }

  /** 事件落盘文件路径：`<runsDir>/events/<runId>.jsonl`，只接受 RUN_ID_RE 白名单。 */
  eventPath(runId) {
    return eventPathOf(this.runsDir, runId);
  }

  /**
   * 原始输出 sidecar 路径（P0-1）：`runs/raw/<runId>/<stepId>.json`。
   * 运行与步骤 id 都过严格白名单，绝不拼接 `..` 或分隔符。
   */
  rawPath(runId, stepId) {
    if (!RUN_ID_RE.test(String(runId || ''))) throw new Error('非法的运行 id');
    if (!STEP_ID_RE.test(String(stepId || ''))) throw new Error('非法的步骤 id');
    return path.join(this.runsDir, 'raw', runId, `${stepId}.json`);
  }

  saveRaw(runId, stepId, record) {
    try {
      writeJsonDurable(this.rawPath(runId, stepId), record);
      return true;
    } catch {
      return false;
    }
  }

  /** 有界读取：拒绝目录 / 符号链接与超限文件，坏 JSON 当作损坏处理。 */
  readRaw(runId, stepId) {
    let file = '';
    try {
      file = this.rawPath(runId, stepId);
    } catch {
      return { ok: false, reason: 'invalid' };
    }
    let stats;
    try {
      stats = lstatSync(file);
    } catch {
      return { ok: false, reason: 'missing' };
    }
    if (!stats.isFile()) return { ok: false, reason: 'missing' };
    if (stats.size > MAX_RAW_SIDECAR_BYTES) return { ok: false, reason: 'too_large' };
    const data = readJson(file);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, reason: 'corrupt' };
    return { ok: true, data };
  }

  removeRaw(runId) {
    try {
      if (!RUN_ID_RE.test(String(runId || ''))) return;
      rmSync(path.join(this.runsDir, 'raw', runId), { recursive: true, force: true });
    } catch {
      /* 附属文件删除失败不推翻主记录处理 */
    }
  }

  /**
   * 读出全部运行记录。
   *
   * 四种情况都要能开得起来：
   * 1. 正常 v2：索引 + 分文件；
   * 2. v1 老文件：整份是一个数组，交给调用方迁移；
   * 3. 索引丢了但 runs/ 还在：扫回来（`repaired: true`）；
   * 4. 全新的空目录：返回空。
   */
  load() {
    this.#cleanTmp();
    const index = readJson(this.indexFile);

    if (index && index.schema === INDEX_SCHEMA && Array.isArray(index.runs)) {
      const records = [];
      const listed = new Set();
      let missing = 0;
      for (const entry of index.runs) {
        const id = typeof entry?.id === 'string' ? entry.id : '';
        if (!id) continue;
        listed.add(id);
        // 索引可以被手工编辑：非法 id 会让 runPath 抛错，不能让它拖垮启动。
        let record = null;
        try {
          record = this.#readRun(id);
        } catch {
          record = null;
        }
        if (record) records.push(record);
        else missing += 1;
      }
      // 索引外的文件（隔壁进程刚写的、上次写完记录但没来得及写索引）也要收：
      // 否则甲进程一次 persist 就会用旧索引把它们从历史里抹掉，文件却还在磁盘上。
      let extras = 0;
      for (const id of this.#scanIds()) {
        if (listed.has(id)) continue;
        let record = null;
        try {
          record = this.#readRun(id);
        } catch {
          record = null;
        }
        if (record) {
          records.push(record);
          extras += 1;
        }
      }
      return { records, legacy: false, repaired: missing > 0 || extras > 0, missing };
    }

    // 只有**真正的 v1**（version 1 且没有 schema 字段、条目里带步骤/prompt）才迁移。
    // 认不出的形态绝不能按记录回写：索引条目没有 steps，回写会把运行文件覆盖成
    // 空壳，而 .v1.bak 里只有索引，救不回来。
    if (index && Array.isArray(index.runs)) {
      // 空的 v1 文件（runs: []）也算 v1：它没有记录可丢，但**必须归档**，
      // 否则第一次写盘就会把它无声覆盖掉，连备份都没有。
      //
      // 非空时必须「确有内容」才算 v1：全空的 prompt + 0 步骤是**降级程序
      // 读不懂新索引后回写出来的空壳**，把它当 v1 会拿空记录覆盖真正的运行文件。
      const looksLikeRecords =
        index.runs.length === 0 ||
        index.runs.some(
          (item) =>
            item &&
            ((Array.isArray(item.steps) && item.steps.length > 0) ||
              (typeof item.prompt === 'string' && item.prompt.trim().length > 0)),
        );
      if (!('schema' in index) && index.version === 1 && looksLikeRecords) {
        return { records: index.runs, legacy: true, repaired: false, missing: 0 };
      }
      const records = this.#scan();
      return {
        records,
        legacy: false,
        repaired: records.length > 0,
        missing: 0,
        // 索引存在却认不出、目录里也没有记录：保持原样不动，等人工处理。
        unsupported: records.length === 0,
      };
    }

    const records = this.#scan();
    return { records, legacy: false, repaired: records.length > 0, missing: 0 };
  }

  /** 目录里的运行 id（不读内容）。 */
  #scanIds() {
    try {
      return readdirSync(this.runsDir)
        .map((name) => RUN_FILE_RE.exec(name))
        .filter(Boolean)
        .map((match) => match[1]);
    } catch {
      return [];
    }
  }

  /** 写失败留下的临时文件不会自己消失，超过一小时就清掉。 */
  #cleanTmp() {
    let names = [];
    try {
      names = readdirSync(this.runsDir);
    } catch {
      return;
    }
    const cutoff = Date.now() - 60 * 60 * 1000;
    // 只清 writeJsonDurable 自己留下的临时文件：`<run>.json.<pid>.<ts>.<rand>.tmp`。
    // 光看 `.tmp` 后缀会把自定义 sessionsFile 时别人的临时文件也删掉。
    const tmpRe = /^run_[A-Za-z0-9_-]{4,40}\.json\.\d+\.\d+\.[0-9a-f]+\.tmp$/;
    for (const name of names) {
      if (!tmpRe.test(name)) continue;
      const file = path.join(this.runsDir, name);
      try {
        if (statSync(file).mtimeMs < cutoff) rmSync(file, { force: true });
      } catch {
        /* 可能刚好被删 */
      }
    }
  }

  #readRun(runId) {
    const record = readJson(this.runPath(runId));
    return record && typeof record === 'object' && !Array.isArray(record) ? record : null;
  }

  /** 索引里的运行条目（只读小索引，不读任何运行文件）。 */
  indexEntries() {
    const index = readJson(this.indexFile);
    return index && Array.isArray(index.runs) ? index.runs : [];
  }

  /** 读单条运行记录。迁移前用来判断「要不要覆盖已有文件」。 */
  readRun(runId) {
    try {
      return this.#readRun(runId);
    } catch {
      return null;
    }
  }

  /** 索引损坏或丢失时，从目录把记录扫回来。坏掉的单份跳过，不连累其他。 */
  #scan() {
    let names = [];
    try {
      names = readdirSync(this.runsDir);
    } catch {
      return [];
    }
    const out = [];
    for (const name of names) {
      const match = RUN_FILE_RE.exec(name);
      if (!match) continue;
      const record = this.#readRun(match[1]);
      if (record) out.push(record);
    }
    return out;
  }

  saveRun(record) {
    if (!record || typeof record !== 'object') return false;
    writeJsonDurable(this.runPath(record.id), record);
    return true;
  }

  removeRun(runId) {
    try {
      const runFile = this.runPath(runId);
      rmSync(runFile, { force: true });
      this.removeRaw(runId);
      this.removeSpills(runId);
      this.removeEvents(runId);
      return true;
    } catch {
      return false;
    }
  }

  /** 删除事件文件：只认合法命名/真实 events 目录内的普通文件，拒绝链接与目录。 */
  removeEvents(runId) {
    try {
      if (!RUN_ID_RE.test(String(runId || ''))) return false;
      const ok = removeEventFile(this.runsDir, runId);
      if (!ok) this.lastCleanupError = `事件文件清理失败：${runId}`;
      return ok;
    } catch {
      this.lastCleanupError = `事件文件清理失败：${runId}`;
      return false;
    }
  }

  /** 删除这次运行的溢出落盘文件（<数据目录>/output-spills/<runId>-*.txt），只删普通文件。 */
  removeSpills(runId) {
    if (!RUN_ID_RE.test(String(runId || ''))) return;
    const dir = path.join(this.dir, 'output-spills');
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    const prefix = `${runId}-`;
    for (const name of names) {
      if (!name.startsWith(prefix) || !name.endsWith('.txt')) continue;
      const full = path.join(dir, name);
      try {
        const info = lstatSync(full);
        if (info.isSymbolicLink() || !info.isFile()) continue;
        rmSync(full, { force: true });
      } catch {
        /* 删不掉不影响运行记录删除 */
      }
    }
  }

  saveIndex(entries) {
    writeJsonDurable(this.indexFile, {
      schema: INDEX_SCHEMA,
      updatedAt: new Date().toISOString(),
      runs: Array.isArray(entries) ? entries : [],
    });
  }

  /** 旧版整份文件整份改名，不删。返回备份路径（没有旧文件时为空串）。 */
  archiveLegacy() {
    if (!existsSync(this.indexFile)) return '';
    let target = `${this.indexFile}.v1.bak`;
    if (existsSync(target)) target = `${this.indexFile}.v1.${Date.now()}.bak`;
    try {
      renameSync(this.indexFile, target);
      return target;
    } catch {
      return '';
    }
  }

  /** 运行文件占用的总字节数（索引不算：它本来就小）。 */
  totalBytes() {
    let total = 0;
    for (const file of this.#files()) total += file.size;
    return total;
  }

  #files() {
    let names = [];
    try {
      names = readdirSync(this.runsDir);
    } catch {
      return [];
    }
    const out = [];
    for (const name of names) {
      const match = RUN_FILE_RE.exec(name);
      if (!match) continue;
      const file = path.join(this.runsDir, name);
      try {
        const stat = statSync(file);
        out.push({ id: match[1], file, size: stat.size, mtimeMs: stat.mtimeMs });
      } catch {
        /* 刚好被删掉：跳过 */
      }
    }
    return out;
  }

  /**
   * 保留策略：按条数与总字节两个维度裁旧记录。
   *
   * 只裁**终态**记录，正在跑的一律不动——删掉一条 running 的记录，
   * 用户回来只会看到「这次运行不见了」。裁的顺序按 `createdAt` 从旧到新。
   */
  prune({ entries = [], protectedIds = [], remove = null } = {}) {
    // `remove` 只为测试注入删除失败；生产走 rmSync。
    const removeFile = typeof remove === 'function' ? remove : (file) => rmSync(file, { force: true });
    const keep = new Set(protectedIds);
    const known = new Map(
      (Array.isArray(entries) ? entries : [])
        .filter((entry) => entry && typeof entry.id === 'string')
        .map((entry) => [entry.id, entry]),
    );
    // 候选必须是**磁盘上的全部文件**，不能只用内存里的条目：索引外的孤儿文件
    // 既不可见也永远裁不掉，会一直占着额度，把还能看见的记录挤出去。
    const files = this.#files().map((file) => ({
      ...file,
      trial: known.get(file.id)?.kind === 'trial',
    }));
    const eligible = (list) =>
      list
        .filter((file) => {
          if (keep.has(file.id)) return false;
          // 不在我的索引里、又是本进程启动之后才出现的：那是隔壁进程刚建的
          // 运行，我没资格替它判断死活。删它等于把别人正在跑的记录抹掉。
          if (!known.has(file.id) && file.mtimeMs >= this.startedAt) return false;
          return true;
        })
        .map((file) => ({
          id: file.id,
          size: file.size,
          createdAt: known.get(file.id)?.createdAt || new Date(file.mtimeMs).toISOString(),
        }))
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));

    const formalFiles = files.filter((file) => !file.trial);
    const trialFiles = files.filter((file) => file.trial);
    const candidates = eligible(formalFiles);
    const trialCandidates = eligible(trialFiles);

    // 正式配额只统计正式运行：trial 的文件和字节数都不占正式保留额度。
    let count = formalFiles.length;
    let formalTotal = formalFiles.reduce((sum, file) => sum + file.size, 0);
    let trialCount = trialFiles.length;
    let trialTotal = trialFiles.reduce((sum, file) => sum + file.size, 0);
    const removed = [];
    const failed = [];
    const cleanupFailed = [];
    let failedBudget = 0;
    let failedBytes = 0;
    for (const entry of candidates) {
      // 删不掉的记录仍然占着磁盘：把它计入「豁免额度」，不为了补它的缺口
      // 去多删一条本来能留的记录。也不能直接 break——那会让后面所有能删的
      // 记录永远轮不到，保留策略整体停摆。
      if (count - failedBudget <= this.maxRuns && formalTotal - failedBytes <= this.maxBytes) break;
      try {
        removeFile(this.runPath(entry.id));
        // 只有真的删掉了才减：rmSync 对不存在的文件也返回成功，
        // 无条件减会让循环提前停下，看似裁过、其实没裁。
        this.removeRaw(entry.id);
        this.removeSpills(entry.id);
        if (!this.removeEvents(entry.id)) cleanupFailed.push({ id: entry.id, part: 'events' });
        count -= 1;
        formalTotal -= entry.size;
        removed.push(entry.id);
      } catch {
        failed.push(entry.id);
        failedBudget += 1;
        failedBytes += entry.size;
      }
    }

    // trial 有自己的数量额度；同时如果总字节超预算，也只裁最旧的 trial，
    // 顺序上正式记录已按自己的配额处理完，绝不会因为 trial 多而被删。
    let totalRemaining = formalTotal + trialTotal;
    for (const entry of trialCandidates) {
      if (trialCount <= this.maxRuns && totalRemaining <= this.maxBytes) break;
      try {
        removeFile(this.runPath(entry.id));
        this.removeRaw(entry.id);
        this.removeSpills(entry.id);
        if (!this.removeEvents(entry.id)) cleanupFailed.push({ id: entry.id, part: 'events' });
        trialCount -= 1;
        trialTotal -= entry.size;
        totalRemaining -= entry.size;
        removed.push(entry.id);
      } catch {
        failed.push(entry.id);
      }
    }
    return { removed, failed, cleanupFailed };
  }
}
