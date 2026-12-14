/**
 * 事务日志的文件系统管线：原子写、目录项同步、改名/删除的持久化包装。
 *
 * 抽成独立模块有两个原因：`transaction.js` 已经接近项目的 800 行上限，而这一层
 * 与「事务状态机」本身没有关系；另外它是唯一需要被测试注入平台调用的地方
 * （真实文件系统上造不出「父目录 fsync 返回 EIO」这种现场）。
 *
 * 持久性分档（细节见 `durability.js`）：
 * - POSIX：日志写入 = 临时文件 → fsync → rename → **fsync 父目录**；关键 rename
 *   之后同样同步父目录，断电后不会出现「内容在、名字不在」；
 * - Windows：只能做到文件级，`dirSync` 返回 `fsync-only`，如实记账，不假装。
 */

import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';

import { DurabilityError, durabilityProfile, syncDirectory } from './durability.js';

/** 日志格式版本。写日志时钉进去，读时据此判断要不要迁移。 */
export const JOURNAL_VERSION = 2;

/**
 * 文件系统调用的默认实现。
 *
 * 只有测试需要替换它们；注入的只是调用，判定逻辑一条不少。
 */
const DEFAULT_OPS = {
  openSync,
  writeSync,
  fsyncSync,
  closeSync,
  renameSync,
  rmSync,
  lstatSync,
  rmdirSync,
  unlinkSync,
  dirSync: (dir) => syncDirectory(dir),
};

export function opsOf(deps) {
  return deps ? { ...DEFAULT_OPS, ...deps } : DEFAULT_OPS;
}

/**
 * 一次事务/恢复过程中累积的持久性结论。
 *
 * `degraded` 一旦为真，这次动作就不能再宣称「断电也能恢复到正确状态」；它会随
 * 结果返回、并写进日志的 `durability` 字段。
 */
export function newContext(deps) {
  return { ops: opsOf(deps), dur: { degraded: false, reason: '' } };
}

/**
 * 记下一次目录同步的结论。三种走向：
 * - 成功：什么都不做；
 * - 平台/文件系统不支持：降级记账，事务继续（文档里明写这一档没有断电保证）；
 * - 真的失败：抛 `DurabilityError`，调用方必须停在原地，不能再做破坏性动作。
 */
export function noteSync(ctx, sync, what) {
  if (sync.ok) return;
  if (!sync.supported) {
    ctx.dur.degraded = true;
    if (!ctx.dur.reason) ctx.dur.reason = `${what}：${sync.reason}`;
    return;
  }
  throw new DurabilityError(`${what} 之后父目录同步失败（${sync.reason}），现场是否落盘无法确定`);
}

/** 同步目录但不因失败中止：用于「破坏已经发生、只能记账」的收尾动作。 */
export function noteSyncSoft(ctx, sync, what) {
  if (sync.ok) return;
  ctx.dur.degraded = true;
  if (!ctx.dur.reason) ctx.dur.reason = `${what}：${sync.reason}`;
}

/** 探测父目录能不能同步；真的失败时在动手之前就抛，避免后面白做一遍再发现落不了盘。 */
export function probeDurability(parentDir, ctx) {
  const sync = ctx.ops.dirSync(parentDir);
  if (sync.ok) return { level: sync.level || durabilityProfile().level, dirSync: sync.supported !== false };
  if (!sync.supported) {
    ctx.dur.degraded = true;
    ctx.dur.reason = `父目录同步不可用：${sync.reason}`;
    return { level: 'fsync-only', dirSync: false, reason: sync.reason };
  }
  throw new DurabilityError(`父目录同步失败（${sync.reason}），事务现场无法确认落盘，已中止`);
}

export function renameSafe(from, to, ops = DEFAULT_OPS) {
  try {
    ops.renameSync(from, to);
    return true;
  } catch {
    return false;
  }
}

/** 改名 + 父目录同步；同步失败按 `noteSync` 的规则处理（真失败会抛）。 */
export function renameDurable(from, to, ctx, what) {
  if (!renameSafe(from, to, ctx.ops)) return false;
  noteSync(ctx, ctx.ops.dirSync(path.dirname(to)), what);
  return true;
}

/**
 * 删除一个路径。**遇到链接只删链接本身**。
 *
 * `rmSync(path, { recursive: true })` 在 Windows 上会穿过 junction：实测删掉链接的
 * 同时，把链接目标里的文件也删了。日志里的 old / trash / pendingCleanup 全部来自
 * 可被改写的 json，这个行为等于「一份日志就能删掉数据目录之外的内容」。所以先
 * `lstat`：是链接就只摘链接（`rmdir` 处理目录链接、`unlink` 处理文件链接）。
 */
export function removeDir(dir, ops = DEFAULT_OPS) {
  const lstat = ops.lstatSync || lstatSync;
  const rmdir = ops.rmdirSync || rmdirSync;
  const unlink = ops.unlinkSync || unlinkSync;
  let info;
  try {
    info = lstat(dir);
  } catch {
    return false;
  }
  if (info.isSymbolicLink()) {
    try {
      rmdir(dir);
      return true;
    } catch {
      try {
        unlink(dir);
        return true;
      } catch {
        return false;
      }
    }
  }
  try {
    ops.rmSync(dir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * 删日志。失败不抛：调用方要把「删日志失败」和「事务失败」分开报告。
 *
 * 日志已经成为终态（COMMITTED / ROLLED_BACK）时，删不掉只是留下一条可诊断记录；
 * 事务本身是成功的，不能因为清理残留就把结果改判成失败。
 */
export function removeJournal(file, ops = DEFAULT_OPS) {
  try {
    ops.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * 原子写日志：临时文件 + fsync + rename，**再同步父目录**。
 *
 * fsync 覆盖的是「日志内容与这个文件自身的元数据」；`rename` 只是换了目录项，
 * 那条目录项要再 `fsync` 父目录才算落盘。少了这一步，断电后可能出现
 * 「日志内容在、名字不在」，恢复就看不到这份事务了。
 */
export function writeJournal(file, journal, ctx) {
  const payload = `${JSON.stringify(
    { ...journal, version: JOURNAL_VERSION, updatedAt: new Date().toISOString() },
    null,
    2,
  )}\n`;
  const temp = `${file}.tmp`;
  const { ops } = ctx;
  try {
    const fd = ops.openSync(temp, 'w', 0o600);
    try {
      ops.writeSync(fd, payload);
      ops.fsyncSync(fd);
    } finally {
      ops.closeSync(fd);
    }
    ops.renameSync(temp, file);
  } catch (error) {
    // 写/同步/改名任何一步失败都不要留下半个 .tmp：它既不是日志，也会让
    // 「这里到底有没有事务」变得含糊。真正的日志文件不动。
    try {
      ops.rmSync(temp, { force: true });
    } catch {
      /* 清不掉也不影响判断 */
    }
    throw error;
  }
  noteSync(ctx, ops.dirSync(path.dirname(file)), '写事务日志');
}

/** 推进状态；返回新的日志对象（调用方继续持有它，后续写入不会丢字段）。 */
export function advance(file, journal, state, ctx, extra = {}) {
  const next = { ...journal, ...extra, state };
  writeJournal(file, next, ctx);
  return next;
}
