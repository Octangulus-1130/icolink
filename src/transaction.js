/**
 * 目录整体替换的**事务日志**。
 *
 * 恢复、更新安装、构建安装器三处都要做同一件事：把准备好的新目录换到正式位置，
 * 旧目录先挪开、成功后再删。只写 `try/catch` 只能兜住「函数里抛异常」，兜不住
 * 「进程在两次 rename 之间被杀」：
 *
 *   dataDir → old       ← 到这里崩溃
 *   stage   → dataDir   ← 这一行没执行
 *
 * 结果就是正式目录不存在、旧目录还在，而启动流程不知道该怎么办。日志把每一步
 * 落盘，下一次运行能据实判断：该继续换、该把旧的放回去，还是该保留现场。
 *
 * 三条规矩：
 *
 * 1. **状态只是提示，事实以磁盘为准。** 崩溃可能发生在「rename 成功、日志没来得及
 *    更新」之间，所以恢复时先看 target / stage / old 三个目录在不在，再决定动作。
 * 2. **旧目录不能无条件删。** 只有确认新目录已经就位（且校验通过）才删旧目录；
 *    删不掉（Windows 上被杀毒或索引占用）就留着日志，下次再清。
 * 3. **回滚不销毁现场。** 新目录校验失败时改名成 `<target>.failed-<stamp>` 留着，
 *    再把旧目录放回去——用户能回退，也能把坏的那份交出来排查。
 */

import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';

export const TXN_STATES = Object.freeze({
  /** 日志已写，目录还没动。 */
  PREPARED: 'PREPARED',
  /** 正式目录已改名成旧目录，新目录还没就位。 */
  OLD_MOVED: 'OLD_MOVED',
  /** 新目录已改名到正式位置。 */
  NEW_INSTALLED: 'NEW_INSTALLED',
  /** 新目录校验通过。 */
  VERIFIED: 'VERIFIED',
  /** 全部完成，旧目录已清理。 */
  COMMITTED: 'COMMITTED',
});

const JOURNAL_VERSION = 1;
const JOURNAL_SUFFIX = '.txn.json';

/** 日志落在目标目录**旁边**：目标目录本身会被换掉，日志不能跟着走。 */
export function transactionFileFor(target) {
  const resolved = path.resolve(target);
  return path.join(path.dirname(resolved), `${path.basename(resolved)}${JOURNAL_SUFFIX}`);
}

function readJournal(file) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (!raw || raw.version !== JOURNAL_VERSION) return null;
  if (typeof raw.target !== 'string' || typeof raw.stage !== 'string' || typeof raw.old !== 'string') {
    return null;
  }
  return raw;
}

/**
 * 原子写日志：临时文件 + fsync + rename。
 *
 * fsync 不是洁癖：这里防的就是「断电/强杀」，日志没落盘等于没写。
 */
function writeJournal(file, journal) {
  const payload = `${JSON.stringify(
    { ...journal, version: JOURNAL_VERSION, updatedAt: new Date().toISOString() },
    null,
    2,
  )}\n`;
  const temp = `${file}.tmp`;
  const fd = openSync(temp, 'w', 0o600);
  try {
    writeSync(fd, payload);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, file);
}

function advance(file, journal, state) {
  writeJournal(file, { ...journal, state });
}

function isDirectory(value) {
  try {
    return statSync(value).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 新目录是不是真的就位了。
 *
 * 换名的直接证据是「stage 不在了、target 在」。`verify` 是调用方的额外确认
 * （更新用指纹、恢复用文件是否齐全），返回 false 或抛错都算没通过。
 */
function installedOk(target, stage, verify, journal) {
  if (!isDirectory(target)) return false;
  if (existsSync(stage)) return false;
  if (typeof verify !== 'function') return true;
  try {
    return verify(target, journal) !== false;
  } catch {
    return false;
  }
}

function stamp() {
  return `${Date.now()}-${randomUUID().slice(0, 6)}`;
}

/** 把目录改名到一个不冲突的旁路位置，保留现场供排查。 */
function quarantine(target) {
  const failed = `${target}.failed-${stamp()}`;
  try {
    renameSync(target, failed);
    return { ok: true, path: failed };
  } catch {
    return { ok: false, path: '' };
  }
}

function removeDirQuietly(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * 按日志收尾上一次没走完的替换。
 *
 * @param {string} target 正式目录（也可以直接给日志文件路径）
 * @param {{verify?: (target: string, journal: object) => boolean, log?: (message: string) => void}} [options]
 * @returns {{recovered: boolean, action: string, state: string}}
 */
export function recoverTransaction(target, { verify = null, log = null } = {}) {
  const file = target.endsWith(JOURNAL_SUFFIX) ? target : transactionFileFor(target);
  const journal = readJournal(file);
  if (!journal) return { recovered: false, action: 'none', state: '' };

  const say = (message) => log?.(message);
  const { target: dir, stage, old } = journal;
  const facts = {
    target: isDirectory(dir),
    stage: existsSync(stage),
    old: isDirectory(old),
  };
  const finish = (action, note, recovered = true) => {
    say(note);
    rmSync(file, { force: true });
    return { recovered, action, state: journal.state || '' };
  };

  // 1) 两边都在：新目录已就位，旧目录还没删。校验通过就收尾，否则回滚。
  if (facts.target && facts.old) {
    if (installedOk(dir, stage, verify, journal)) {
      removeDirQuietly(old);
      return finish('commit', '上次替换已完成到一半：新目录就位，已清理旧目录。');
    }
    const moved = quarantine(dir);
    if (!moved.ok) {
      return finish('keep', '上次替换的新目录校验不通过，但改名失败，现场保留待人工处理。', false);
    }
    renameSync(old, dir);
    return finish('rollback', `上次替换的新目录校验不通过，已把旧目录放回（坏的那份在 ${moved.path}）。`);
  }

  // 2) 正式目录不在、旧目录在：换名做到一半。能继续就继续，不能就回滚。
  if (!facts.target && facts.old) {
    if (facts.stage) {
      renameSync(stage, dir);
      if (installedOk(dir, stage, verify, journal)) {
        removeDirQuietly(old);
        return finish('roll-forward', '上次替换中断在两次换名之间：已把新目录换到位。');
      }
      quarantine(dir);
    }
    renameSync(old, dir);
    return finish('rollback', '上次替换中断，已把旧目录放回正式位置。');
  }

  // 3) 正式目录在、旧目录不在：换名已完成，只是日志没删（或旧目录已清）。
  if (facts.target && !facts.old) {
    return finish('cleanup', '上次替换已完成，清理残留日志。');
  }

  // 4) 两个目录都不在：只剩暂存目录就装上去，否则日志只是残片。
  if (facts.stage) {
    renameSync(stage, dir);
    return finish('install', '上次替换中断在换名之前，已把暂存目录换到位。');
  }
  return finish('drop', '事务日志对应的目录都已不在，删除残片。');
}

/**
 * 把 `stage` 换到 `target`，全过程写日志。
 *
 * `stage` 必须是已经准备好的完整目录（恢复流程里是校验过文件的暂存目录，
 * 更新里是重建过的应用目录），且与目标同父目录——跨盘 rename 不是原子的，
 * 回滚也就无从谈起。
 *
 * @param {{target: string, stage: string, kind?: string, expect?: object,
 *          verify?: (target: string, journal: object) => boolean,
 *          log?: (message: string) => void}} options
 */
export function installDirectory({ target, stage, kind = 'swap', expect = null, verify = null, log = null }) {
  const dir = path.resolve(target);
  const prepared = path.resolve(stage);
  if (!isDirectory(prepared)) throw new Error(`暂存目录不存在或不完整：${prepared}`);
  if (path.dirname(prepared) !== path.dirname(dir)) {
    throw new Error(`暂存目录必须和目标在同一目录下：${prepared}`);
  }

  // 上一次没走完的替换先收尾：两次替换叠在一起，谁都说不清哪个目录是哪一版。
  recoverTransaction(dir, { verify, log });

  mkdirSync(path.dirname(dir), { recursive: true });
  const file = transactionFileFor(dir);
  const journal = {
    id: randomUUID(),
    kind,
    target: dir,
    stage: prepared,
    old: `${dir}.old-${stamp()}`,
    expect: expect || null,
    state: TXN_STATES.PREPARED,
    startedAt: new Date().toISOString(),
  };
  writeJournal(file, journal);

  let movedOld = false;
  if (existsSync(dir)) {
    renameSync(dir, journal.old);
    movedOld = true;
    advance(file, journal, TXN_STATES.OLD_MOVED);
  }

  try {
    renameSync(prepared, dir);
  } catch (error) {
    if (movedOld) {
      try {
        renameSync(journal.old, dir);
      } catch (rollbackError) {
        throw new Error(
          `替换失败（${error?.message || error}），且旧目录没能放回。` +
            `旧目录仍在 ${journal.old}，可手工改名回 ${dir}（${rollbackError?.message || rollbackError}）`,
        );
      }
    }
    rmSync(file, { force: true });
    throw error;
  }
  advance(file, journal, TXN_STATES.NEW_INSTALLED);

  if (!installedOk(dir, prepared, verify, journal)) {
    // 新目录不可用：把坏的那份改名留证，旧目录放回去。
    const moved = quarantine(dir);
    if (movedOld) renameSync(journal.old, dir);
    rmSync(file, { force: true });
    throw new Error(`新目录校验不通过，已回滚${moved.ok ? `（坏的那份在 ${moved.path}）` : ''}：${dir}`);
  }
  advance(file, journal, TXN_STATES.VERIFIED);

  const cleared = movedOld ? removeDirQuietly(journal.old) : true;
  if (cleared) {
    advance(file, journal, TXN_STATES.COMMITTED);
    rmSync(file, { force: true });
  } else {
    // 旧目录删不掉不影响结果：日志留着，下次启动按 VERIFIED 再清一次。
    log?.(`旧目录暂时删不掉，已留下事务日志，下次启动会清理：${journal.old}`);
  }
  return { target: dir, old: journal.old, cleared };
}

/** 有没有未收尾的事务（doctor 与诊断用）。 */
export function pendingTransaction(target) {
  return readJournal(transactionFileFor(target));
}
