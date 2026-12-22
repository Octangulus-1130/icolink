/**
 * 成果来源追踪（O-212）：任务到底产出了哪些文件。
 *
 * 在这之前，主管路径里的 `artifacts` 是拿 `task.expectedOutput` 填的——
 * 也就是「期望产出什么」被当成了「实际产出了什么」。那是个假等式：任务失败
 * 或被模型敷衍时，下游依然会被告知「这里有 a.md 可以读」，而文件根本不存在。
 * 质量评估（O-208）如果建立在这份数据上，评的就是空气。
 *
 * 这里换成可观测的事实：任务执行前后各拍一次文件树快照，diff 出新增与修改。
 * 有两件事必须说清楚，否则它会以另一种方式撒谎：
 *
 * 1. **并发任务会互相看到对方的文件。** 同一时刻两个任务都在写工作目录时，
 *    A 结束时的快照必然包含 B 已经落盘的部分。所以记录的是「**这一时间窗口内
 *    出现或变化**的文件」，不是「只有它写的」。这仍然比空想可靠，但界面上不能
 *    说成「该任务的独立产出」。
 * 2. **拍不到就是拍不到。** 目录太大、没有权限时返回空快照而不是抛错——
 *    一次追踪失败不该让任务失败。这时 `tracked` 为 false，调用方据此把来源
 *    标成「未知」而不是「没有产出」。
 */

import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

/**
 * 不参与追踪的目录。
 *
 * `node_modules` / `.git` 是性能杀手（几万个文件，且不可能是一个任务的「成果」）；
 * `.icolink` 是我们的数据目录（上传、黑板），它里面的变化属于系统行为，算进
 * 任务产出会把「上传了一个附件」误报成「任务产出了文件」。
 */
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '.icolink',
  '__pycache__',
  '.venv',
  'venv',
  '.next',
  '.cache',
  'dist',
  'build',
]);

const DEFAULTS = Object.freeze({
  /**
   * 单次快照最多记多少个文件。
   *
   * 600 而不是几千：一次任务的产出几乎不可能超过这个数，而每多扫一个文件
   * 就要多一次 stat。这个上限直接决定「追踪」会不会拖慢任务——在临时目录
   * 那种几万文件的地方，取大会让一次任务凭空多等好几秒。
   */
  maxFiles: 600,
  maxDepth: 4,
  /**
   * 最多进多少个目录。
   *
   * 只限文件数不够：临时目录这种地方往往「目录多、文件少」，`walk` 会为了凑够
   * 文件数把所有空目录都 readdir 一遍，一次扫描能跑上一秒。加上这个上限，
   * 扫描成本就与目录规模脱钩了。
   */
  maxDirs: 200,
  /** stat 的并发度。串行 stat 是这里唯一的性能瓶颈。 */
  batch: 32,
  skipDirs: SKIP_DIRS,
});

/**
 * 给一棵目录树拍快照。
 *
 * @returns {Promise<{files: Map<string, {size: number, mtimeMs: number}>, tracked: boolean, truncated: boolean}>}
 *   `tracked: false` 表示这次没拍成（目录不存在、没权限），不是「目录是空的」。
 */
export async function snapshotTree(root, options = {}) {
  const {
    maxFiles = DEFAULTS.maxFiles,
    maxDepth = DEFAULTS.maxDepth,
    maxDirs = DEFAULTS.maxDirs,
    batch = DEFAULTS.batch,
    skipDirs = DEFAULTS.skipDirs,
  } = options;
  const files = new Map();
  if (!root || typeof root !== 'string') return { files, tracked: false, truncated: false };

  let truncated = false;
  // 先确认根目录本身可读：不可读时返回 tracked:false，让调用方区分
  // 「目录是空的」与「我根本看不到」。
  try {
    const info = await stat(root);
    if (!info.isDirectory()) return { files, tracked: false, truncated: false };
  } catch {
    return { files, tracked: false, truncated: false };
  }

  // 先把路径收集完，再成批 stat。串行 stat 是这里唯一的性能瓶颈：
  // 同一个目录下几百个文件各 stat 一次，串行能跑出上百毫秒。
  const pending = [];
  let dirs = 0;
  const walk = async (dir, depth) => {
    if (pending.length >= maxFiles || depth > maxDepth || dirs >= maxDirs) return;
    dirs += 1;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (pending.length >= maxFiles) {
        truncated = true;
        return;
      }
      // 不跟随符号链接：可能指向外部目录，也可能成环。
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) continue;
        await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      pending.push(full);
    }
  };

  await walk(root, 0);
  if (pending.length >= maxFiles || dirs >= maxDirs) truncated = true;

  for (let start = 0; start < pending.length; start += batch) {
    const slice = pending.slice(start, start + batch);
    const infos = await Promise.all(slice.map((full) => stat(full).catch(() => null)));
    for (const [index, info] of infos.entries()) {
      if (!info) continue;
      files.set(path.relative(root, slice[index]), { size: info.size, mtimeMs: info.mtimeMs });
    }
  }

  return { files, tracked: true, truncated };
}

/**
 * 比较两次快照，找出新增与修改。
 *
 * `mtimeMs` 与 `size` 任一变化就算修改：只看 size 会漏掉「等长重写」，
 * 只看 mtime 会被编辑器「打开即刷新时间戳」骗到，两个一起看够用。
 */
export function diffTree(before, after) {
  const added = [];
  const modified = [];
  const removed = [];
  const beforeFiles = before?.files || new Map();
  const afterFiles = after?.files || new Map();

  for (const [rel, info] of afterFiles) {
    const prev = beforeFiles.get(rel);
    if (!prev) {
      added.push(rel);
      continue;
    }
    if (prev.size !== info.size || prev.mtimeMs !== info.mtimeMs) modified.push(rel);
  }
  for (const rel of beforeFiles.keys()) {
    if (!afterFiles.has(rel)) removed.push(rel);
  }
  // 稳定排序：同一批文件在两次运行里顺序一致，日志才好比对。
  added.sort();
  modified.sort();
  removed.sort();
  return { added, modified, removed };
}

/**
 * 包住一次任务执行，返回它在这段时间窗口内动过的文件。
 *
 * 典型用法：
 *   const tracked = await trackArtifacts(cwd, () => runOne(task));
 *   tracked.result       // 原封不动的执行结果
 *   tracked.artifacts    // 相对路径数组，可直接进 task.artifacts
 *
 * **失败也要返回中间成果**（O-206 第 3 条）：执行抛错时同样做 diff，把已落盘的
 * 文件带出来。任务失败但产出了一半，那半个结果对排查与人工接管都有用，
 * 不能因为抛错就一起丢掉。
 */
export async function trackArtifacts(cwd, run, options = {}) {
  const before = await snapshotTree(cwd, options);
  let result;
  let error = null;
  try {
    result = await run();
  } catch (caught) {
    error = caught;
  }
  const after = await snapshotTree(cwd, options);
  const diff = diffTree(before, after);
  const tracked = before.tracked && after.tracked;
  const artifacts = tracked ? [...diff.added, ...diff.modified] : [];

  const report = {
    artifacts,
    added: diff.added,
    modified: diff.modified,
    removed: diff.removed,
    // 追踪失败 ≠ 没有产出。调用方必须能分辨这两件事。
    tracked,
    truncated: before.truncated || after.truncated,
  };
  if (error) {
    const wrapped = new Error(error?.message || String(error));
    wrapped.cause = error;
    wrapped.artifacts = report;
    throw wrapped;
  }
  return { result, ...report };
}

/**
 * 单次扫描版：找出「某个时间点之后被写过」的文件。
 *
 * 为什么编排层用这个而不是 `trackArtifacts`：后者需要在**执行前**拍一次快照，
 * 而那次 `await` 会把任务的注册推迟一个事件循环。编排层里 run 的结算判定
 * 就趁这个空隙把它判成终态了，等真正开始注册 step 时已经晚了——表现是整次
 * 运行永远停在「进行中」。
 *
 * 代价是精度：只认 mtime，而且要把时钟粒度算进去（`slackMs`）。换来的是
 * **不改变任何时序**，这对调度层是必须的。
 *
 * @param {number} sinceMs 起点时间戳（毫秒）。任务开始时取一次即可。
 */
export async function collectRecentArtifacts(cwd, sinceMs, options = {}) {
  const { slackMs = 1500, ...rest } = options;
  const snapshot = await snapshotTree(cwd, rest);
  if (!snapshot.tracked) {
    return { artifacts: [], tracked: false, truncated: false };
  }
  // 留一点余量：不同文件系统的时间精度能差到秒级，卡得太紧会漏掉刚写的文件。
  const floor = Number(sinceMs) - slackMs;
  const picked = [];
  for (const [rel, info] of snapshot.files) {
    if (info.mtimeMs >= floor) picked.push(rel);
  }
  picked.sort();
  return { artifacts: picked, tracked: true, truncated: snapshot.truncated };
}

/**
 * 把一次追踪结果记进任务（O-212 第 1、3 条：来源与生成时间）。
 *
 * 单独一个函数而不是散在编排层里，是因为「谁产出的、什么时候产出的」将来
 * 还要被 Reviewer（O-207）与质量评估（O-208）读取，格式必须稳定。
 */
/**
 * 并发归因（O-212）。
 *
 * 一次运行里并行任务共用同一个工作目录，而追踪只能看「这段时间窗里哪些文件
 * 变了」——A 的窗口很可能把 B 刚写的文件一起圈进来。只按时间戳判断，会把
 * 别人写的东西记成自己的产出，事后追责与质量检查都会跟着错。
 *
 * 这里维护一张「谁先认领了这个文件」的表：第一个在窗口里看到它的任务算独占，
 * 之后再看到的标成 shared 并记下原始认领者。它不能做到百分之百准确（真正的
 * 归因需要文件系统层面的事件流），但能把「明明是我写的却算在别人头上」这类
 * 错误从默认行为变成显式标注。
 */
export function classifyArtifacts(claims, taskId, files = []) {
  const owned = [];
  const shared = [];
  for (const file of Array.isArray(files) ? files : []) {
    if (typeof file !== 'string' || !file) continue;
    const owner = claims.get(file);
    if (owner && owner !== taskId) {
      shared.push({ path: file, owner });
      continue;
    }
    claims.set(file, taskId);
    owned.push(file);
  }
  return { owned, shared };
}

export function attachProvenance(
  task,
  {
    runId = '',
    projectId = '',
    harnessId = '',
    files = null,
    shared = [],
    tracked = false,
    truncation = false,
    startedAt = '',
    endedAt = '',
  } = {},
) {
  if (!task) return null;
  const at = endedAt || new Date().toISOString();
  // 显式收 file 清单而不是读 `task.artifacts`：调度层随后会用 `complete()`
  // 覆盖那个字段，时序上晚一步就会记进一份和最终结果对不上的清单。
  const list = Array.isArray(files) ? files : Array.isArray(task.artifacts) ? task.artifacts : [];
  const claimedByOthers = new Map(
    (Array.isArray(shared) ? shared : [])
      .filter((item) => item && typeof item.path === 'string')
      .map((item) => [item.path, String(item.owner || '')]),
  );
  task.provenance = {
    runId: typeof runId === 'string' ? runId : '',
    projectId: typeof projectId === 'string' ? projectId : '',
    harnessId,
    startedAt,
    endedAt: at,
    tracked,
    truncated: Boolean(truncation),
    artifactCount: list.length,
    artifactsTruncated: list.length > 16,
    artifacts: list.map((file) => ({
      path: file,
      // 生成者就是执行者。将来如果有人工接管的产物，这里会是另一个值。
      by: harnessId,
      at,
      // 与别人共享的文件：可能不是它写的，不能当成它的独占成果。
      shared: claimedByOthers.has(file),
      ...(claimedByOthers.has(file) ? { claimedBy: claimedByOthers.get(file) } : {}),
    })),
    sharedCount: claimedByOthers.size,
  };
  return task.provenance;
}

/** 从任务里取出「谁产出的」摘要，给汇总与界面用。 */
export function provenanceOf(task) {
  const info = task?.provenance;
  if (!info) return { known: false, by: '', at: '', files: [] };
  return {
    // known=false 表示这次没追踪成功，不是「没有文件」。
    known: Boolean(info.tracked),
    by: info.harnessId || '',
    at: info.endedAt || '',
    files: (info.artifacts || []).map((item) => item.path),
  };
}
