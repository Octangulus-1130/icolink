/**
 * 目录整体替换的**事务日志**（v2）。
 *
 * 恢复、更新安装、构建安装器三处都要做同一件事：把准备好的新目录换到正式位置，
 * 旧目录先挪开、成功后再删。只写 `try/catch` 只能兜住「函数里抛异常」，兜不住
 * 「进程在两次 rename 之间被杀」：
 *
 *   dataDir → old       ← 到这里崩溃
 *   stage   → dataDir   ← 这一行没执行
 *
 * 日志把每一步落盘，下一次运行据实判断该继续、该回滚，还是该停下来等人工。
 *
 * ## 六条规矩
 *
 * 1. **状态只是提示，事实以磁盘为准。** 崩溃可能发生在「rename 成功、日志没来得及
 *    更新」之间，所以先看 target / stage / old 三个目录在不在，再决定动作。
 * 2. **失败一律保留日志。** 只有「事务正式提交」或「旧目录成功放回」才删日志；
 *    其余情况（隔离失败、回滚失败、清理失败、日志损坏）都必须留着现场。
 * 3. **无法解决的旧事务拦住新事务。** `blocked` / `invalid` 时 `installDirectory`
 *    直接抛错，不写新日志覆盖旧日志。
 * 4. **校验信息必须随日志持久化。** 恢复进程重启后没有原来的闭包，所以每个事务
 *    把自己的校验描述符写进日志：`restore` 是文件清单（大小 + SHA-256），
 *    `update` / `install` 是应用指纹。旧事务永远按它自己的描述符校验。
 * 5. **不拿「目录存在」当成功。** 换名只是结构证据；内容对不对要按描述符复算。
 * 6. **旧目录不能无条件删。** 只有新目录校验通过才删；删不掉就记 `pendingCleanup`，
 *    日志留着，下次再清。
 *
 * ## 落盘顺序（T08）
 *
 * 每一步都按「先让事实成立并落盘，再做下一步破坏性操作」排：
 *
 * 1. 写 PREPARED 日志：临时文件 → `fsync` 文件 → `rename` → **`fsync` 父目录**；
 * 2. `target → old` 改名 → **同步父目录**；
 * 3. 写 OLD_MOVED 日志（含父目录同步）；
 * 4. `stage → target` 改名 → **同步父目录**；
 * 5. 写 NEW_INSTALLED → 按描述符复核 → 写 VERIFIED（含父目录同步）；
 * 6. **这时才**删旧目录，删完同步父目录；
 * 7. 写 COMMITTED → 删日志 → 同步父目录。
 *
 * 目录同步真的失败（EIO 一类）时立刻抛 `DurabilityError` 并保留现场：旧目录不会被删、
 * 日志不会被删；下一次恢复按日志收尾。平台/文件系统不支持目录同步（Windows、部分
 * 网络盘）时**显式降级**，把 `durability` 记进日志与结果，绝不宣称断电安全。
 *
 * ## 保证等级（别把它读成同一档）
 *
 * | 故障 | 能力 | 依据 |
 * | --- | --- | --- |
 * | 进程被杀 / 异常退出 / `Ctrl+C` | 能自动恢复 | 日志先在磁盘上，恢复按事实判断 |
 * | 突然断电（POSIX） | 目录项已同步，日志与关键 rename 都落盘后才会做下一步 | `fsync` 父目录 |
 * | 突然断电（Windows） | **只保证文件级**：目录项由 NTFS 决定 | 显式降级，不承诺 |
 *
 * 「已同步」不等于「已经证明」：这些保证来自 POSIX 的 `fsync(dir)` 语义，本仓库
 * 没有在真实断电/文件系统故障注入环境下验证过。极端情况（磁盘掉电缓存、坏道）仍然
 * 需要人工按 `docs/operations.md`「事务恢复」处理。
 */

import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { appFingerprint } from './app-fingerprint.js';
import { DurabilityError } from './durability.js';
import {
  JOURNAL_VERSION,
  advance,
  newContext,
  noteSyncSoft,
  probeDurability,
  removeDir,
  removeJournal,
  renameDurable,
  renameSafe,
  writeJournal,
} from './transaction-fs.js';
import { resolveEntry, verifyRestoreTree } from './transaction-verify.js';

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
  /** 已回滚完成。只作为「日志删不掉」时的终态残留。 */
  ROLLED_BACK: 'ROLLED_BACK',
});

/** 恢复结果。调用方不需要靠布尔值猜发生了什么。 */
export const RECOVERY_STATES = Object.freeze({
  /** 没有待恢复事务。 */
  NONE: 'none',
  /** 新目录已确认有效，事务提交完成。 */
  COMMITTED: 'committed',
  /** 旧目录已成功放回正式位置。 */
  ROLLED_BACK: 'rolled_back',
  /** 中断事务已推进到可用状态，但还有残留（旧目录 / 隔离不掉的暂存目录）待清理；日志保留。 */
  RECOVERED: 'recovered',
  /** 有现场，但无法安全继续或回滚；日志保留，需要人工处理。 */
  BLOCKED: 'blocked',
  /** 日志损坏 / 与目标不匹配 / 描述符不可校验；日志保留，什么都没动。 */
  INVALID: 'invalid',
});

const JOURNAL_SUFFIX = '.txn.json';
const HASH_RE = /^[a-f0-9]{64}$/i;

/** 旧目录 / 隔离目录名里的时间戳 + 短随机串：同一毫秒里连开两个事务也不会撞。 */
function stamp() {
  return `${Date.now()}-${randomUUID().slice(0, 6)}`;
}

/* ── 路径与日志文件 ───────────────────────────────────── */

export function transactionFileFor(target) {
  const resolved = path.resolve(target);
  return path.join(path.dirname(resolved), `${path.basename(resolved)}${JOURNAL_SUFFIX}`);
}

/** Windows 上路径大小写不敏感：比较前统一小写，避免同一条路径被判成两个。 */
function samePath(left, right) {
  const a = path.resolve(String(left || ''));
  const b = path.resolve(String(right || ''));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * 「这个路径本身是不是一个真目录」。
 *
 * 用 `lstat` 而不是 `stat`：符号链接 / Windows junction 会被 `stat` 跟进去，于是
 * 「正式目录是个链接」会被当成正常目录——恢复据此把**链接指向的外部目录**当成
 * 正式数据、通过校验、再把真实的旧副本删掉（实测：报 committed，旧目录消失）。
 * 链接不算「目录在这儿」，恢复必须按「现场不一致」处理。
 */
function isDirectory(value) {
  try {
    return lstatSync(value).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 旧版（v1）日志迁移。
 *
 * v1 只存了「文件个数」或「指纹」：更新/安装的指纹够用，恢复的文件个数不够——
 * 数量对得上但内容可能被换过。那种日志必须判成不可校验，交给人确认，不能猜。
 */
function migrateV1(raw) {
  const kind = raw.kind === 'install' ? 'install' : raw.kind === 'update' ? 'update' : 'restore';
  const fingerprint = raw?.expect?.fingerprint;
  if (kind === 'restore') return null;
  if (typeof fingerprint !== 'string' || !HASH_RE.test(fingerprint)) return null;
  return { ...raw, version: JOURNAL_VERSION, expect: { kind, fingerprint }, trash: [] };
}

function parseJournal(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { missing: true };
    return { ok: false, problems: [`读不了事务日志：${error?.message || error}`] };
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, problems: ['事务日志不是合法 JSON'] };
  }
  if (!raw || typeof raw !== 'object') return { ok: false, problems: ['事务日志不是对象'] };
  if (raw.version === 1) {
    const migrated = migrateV1(raw);
    if (!migrated) return { ok: false, problems: ['旧版事务日志没有可校验的信息，需要人工确认现场'] };
    raw = migrated;
  }
  if (raw.version !== JOURNAL_VERSION) {
    return { ok: false, problems: [`不认识的事务日志版本：${raw.version}`] };
  }
  for (const key of ['target', 'stage', 'old']) {
    if (typeof raw[key] !== 'string' || !raw[key]) return { ok: false, problems: [`事务日志缺少 ${key}`] };
  }
  return { ok: true, journal: raw };
}

/* ── 校验描述符 ───────────────────────────────────────── */

function validateExpect(kind, expect) {
  const problems = [];
  if (!expect || typeof expect !== 'object') return ['事务日志缺少校验描述符'];
  if (kind === 'restore') {
    if (expect.kind !== 'restore') problems.push(`描述符类型 ${expect.kind} 与事务类型 restore 不一致`);
    const files = expect.files;
    if (!Array.isArray(files) || !files.length) {
      problems.push('恢复事务的描述符里没有文件清单');
      return problems;
    }
    for (const item of files) {
      try {
        resolveEntry('/probe', item?.path);
      } catch (error) {
        problems.push(error.message);
        break;
      }
      if (!Number.isInteger(item?.size) || item.size < 0) {
        problems.push(`文件大小不合法：${item?.path}`);
        break;
      }
      if (!HASH_RE.test(String(item?.sha256 || ''))) {
        problems.push(`文件哈希不合法：${item?.path}`);
        break;
      }
    }
    return problems;
  }
  if (kind === 'update' || kind === 'install') {
    if (expect.kind !== kind) problems.push(`描述符类型 ${expect.kind} 与事务类型 ${kind} 不一致`);
    if (!HASH_RE.test(String(expect.fingerprint || ''))) problems.push('应用事务缺少合法指纹');
    return problems;
  }
  return [`未知事务类型：${kind}`];
}

function verifyAppTree(root, expect) {
  const want = String(expect?.fingerprint || '').toLowerCase();
  let actual = '';
  try {
    actual = appFingerprint(root);
  } catch (error) {
    return { ok: false, problems: [`算不出应用指纹：${error?.message || error}`], checked: 1 };
  }
  if (actual !== want)
    return {
      ok: false,
      problems: [`应用指纹不符（${actual.slice(0, 12)}… != ${want.slice(0, 12)}…）`],
      checked: 1,
    };
  return { ok: true, problems: [], checked: 1 };
}

/** 按事务自己的类型校验目标目录。不接收调用方传入的闭包，跨进程恢复才成立。 */
function verifyTree(journal, root) {
  const kind = journal.kind;
  if (kind === 'restore') return verifyRestoreTree(root, journal.expect);
  if (kind === 'update' || kind === 'install') return verifyAppTree(root, journal.expect);
  return { ok: false, problems: [`未知事务类型：${kind}`], checked: 0 };
}

/** 新目录是不是真的就位：结构（stage 消失、target 是目录）+ 内容（描述符）。 */
function verifyInstalled(journal) {
  const problems = [];
  if (!isDirectory(journal.target)) problems.push('正式目录不存在');
  if (existsSync(journal.stage)) problems.push('暂存目录仍然存在（换名没有完成）');
  if (problems.length) return { ok: false, problems, checked: 0 };
  return verifyTree(journal, journal.target);
}

/* ── 日志与目标的匹配校验 ─────────────────────────────── */

/**
 * 日志必须描述「当前这个目标目录」上的事务。
 *
 * 防止损坏或被篡改的日志把恢复动作引向无关目录：stage / old 只能落在目标同一个
 * 父目录下、名字必须以 `<目标名>.` 开头。这条规则同时挡住 `C:\\Windows` 这种值。
 */
/**
 * 事务自己会生成的兄弟目录名。日志里的 stage / old / trash 只允许落在这个集合里。
 *
 * 光有「同父目录 + `<目标>.` 前缀」还不够：那等于把 `<目标>.bak`（用户自己起的
 * 备份名）、`<目标>.anything` 都划进了可以 `rm -rf` 的范围。日志是可被改写的
 * 文件，删除指令的来源越窄越好——真实前缀只有下面这五个，全由我们自己生成；
 * 带不带 `-` 后缀都收（测试夹具与早期版本用过裸名）。
 */
const SIBLING_KINDS = ['old', 'new', 'stage', 'restore', 'failed'];

function layoutProblem(value, dir, key) {
  if (typeof value !== 'string' || !value) return `日志缺少 ${key}`;
  const parent = path.dirname(dir);
  const base = path.basename(dir);
  const resolved = path.resolve(value);
  if (!samePath(path.dirname(resolved), parent)) return `${key} 不在目标同一目录：${resolved}`;
  const name = path.basename(resolved);
  const prefix = `${base}.`;
  if (!name.startsWith(prefix)) return `${key} 命名不符合事务布局：${resolved}`;
  const kind = name.slice(prefix.length);
  const known = SIBLING_KINDS.some((item) => kind === item || kind.startsWith(`${item}-`));
  if (!known) return `${key} 不是事务自己生成的目录名：${resolved}`;
  if (samePath(resolved, dir)) return `${key} 不能等于目标目录`;
  return '';
}

function validateJournal(journal, dir) {
  const problems = [];
  if (!samePath(journal.target, dir)) {
    problems.push(`日志目标 ${journal.target} 与当前目标 ${dir} 不一致`);
    return problems;
  }
  for (const key of ['stage', 'old']) {
    const problem = layoutProblem(journal[key], dir, key);
    if (problem) problems.push(problem);
  }
  // `trash` / `pendingCleanup` 里的路径会被直接 rm：它们和 stage/old 一样必须落在
  // 目标同一个父目录下、名字带 `<目标>.` 前缀。否则一份被改过的日志就能让恢复
  // 去删任意目录——「现场证据」和「删除指令」是两种东西，不能都听日志的。
  for (const key of ['trash', 'pendingCleanup']) {
    const list = journal[key];
    if (list === undefined) continue;
    if (!Array.isArray(list)) {
      problems.push(`日志的 ${key} 不是数组`);
      continue;
    }
    for (let index = 0; index < list.length; index += 1) {
      const problem = layoutProblem(list[index], dir, `${key}[${index}]`);
      if (problem) {
        problems.push(problem);
        break;
      }
    }
  }
  if (samePath(journal.stage, journal.old)) problems.push('stage 与 old 不能是同一个目录');
  if (!Object.values(TXN_STATES).includes(journal.state)) {
    problems.push(`未知事务状态：${journal.state}`);
  }
  problems.push(...validateExpect(journal.kind, journal.expect));
  return problems;
}

/* ── 恢复 ─────────────────────────────────────────────── */

function result(state, action, detail = {}) {
  return {
    state,
    action,
    journal: detail.journal || null,
    journalFile: detail.journalFile || '',
    target: detail.target || '',
    reason: detail.reason || '',
    problems: detail.problems || [],
    pendingCleanup: detail.pendingCleanup || [],
  };
}

/** 清理旧目录与继承来的待清理目录；返回删不掉的路径。 */
function cleanupTrash(journal, ctx) {
  const pending = [];
  const seen = new Set();
  const candidates = [
    journal.old,
    ...(Array.isArray(journal.trash) ? journal.trash : []),
    ...(Array.isArray(journal.pendingCleanup) ? journal.pendingCleanup : []),
  ];
  for (const item of candidates) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    if (!existsSync(item)) continue;
    if (!removeDir(item, ctx.ops)) {
      pending.push(item);
      continue;
    }
    // 删除也要落盘：否则断电后旧目录会「复活」，而日志可能已经删了。
    // 这一步失败不中止（删除已经发生），只记档——下一次恢复会重清。
    noteSyncSoft(ctx, ctx.ops.dirSync(path.dirname(item)), `删除 ${path.basename(item)}`);
  }
  return pending;
}

/**
 * 事务已提交：先清旧目录，清干净才删日志；清不干净就留在 VERIFIED 里等下次重试。
 *
 * 这里绝不「删不掉也当成功」——日志保留时，下一次恢复会重新走一遍清理。
 */
function commitJournal(file, journal, note, say, ctx) {
  const pending = cleanupTrash(journal, ctx);
  if (pending.length) {
    const next = advance(file, journal, TXN_STATES.VERIFIED, ctx, { pendingCleanup: pending });
    say(`${note} 但旧目录删不掉，已记录待清理：${pending.join('、')}`);
    return result(RECOVERY_STATES.RECOVERED, 'commit-pending-cleanup', {
      journal: next,
      journalFile: file,
      target: journal.target,
      reason: `${note}（待清理 ${pending.length} 项）`,
      pendingCleanup: pending,
    });
  }
  advance(file, journal, TXN_STATES.COMMITTED, ctx, { pendingCleanup: [] });
  const cleaned = removeJournal(file, ctx.ops);
  if (cleaned) noteSyncSoft(ctx, ctx.ops.dirSync(path.dirname(file)), '删除事务日志');
  if (!cleaned) say(`事务日志删不掉，已保留（COMMITTED），下次启动会再清：${file}`);
  say(note);
  return result(RECOVERY_STATES.COMMITTED, 'commit', {
    journal,
    journalFile: cleaned ? '' : file,
    target: journal.target,
    reason: note,
  });
}

/**
 * 回滚到旧目录：旧目录放回成功才算成功，失败保留现场。
 *
 * `leftover` 是「回滚成功了、但还有搬不走的残留」（例如校验不过又隔离不掉的暂存
 * 目录）。这时正式目录内容是对的，但残留还在磁盘上，所以**不能删日志**：记进
 * `trash`，下一次恢复重试清理。
 */
function rollbackTo(file, dir, journal, say, { note, quarantined = '', leftover = [] } = {}, ctx) {
  // 旧目录放回也要同步父目录：这一步不落盘，断电后可能「日志说回滚了、目录没回」。
  // 同步真的失败时判 blocked（保留日志），不能假装回滚完成。
  if (!renameSafe(journal.old, dir, ctx.ops)) {
    say('旧目录放回失败，现场保留。');
    return result(RECOVERY_STATES.BLOCKED, 'rollback-failed', {
      journal,
      journalFile: file,
      target: dir,
      reason: `旧目录 ${journal.old} 没能放回 ${dir}`,
      problems: ['旧目录 rename 失败（可能被占用或权限不足）'],
    });
  }
  const sync = ctx.ops.dirSync(path.dirname(dir));
  if (!sync.ok && sync.supported) {
    say('旧目录已放回，但父目录同步失败，现场无法确认落盘。');
    return result(RECOVERY_STATES.BLOCKED, 'rollback-sync-failed', {
      journal,
      journalFile: file,
      target: dir,
      reason: `旧目录已放回 ${dir}，但父目录同步失败：${sync.reason}`,
      problems: ['目录项同步失败，回滚结果是否落盘无法确定'],
    });
  }
  noteSyncSoft(ctx, sync, '回滚');
  const trash = [...new Set([...(journal.trash || []), ...leftover].filter(Boolean))];
  if (trash.length) {
    const next = advance(file, journal, TXN_STATES.ROLLED_BACK, ctx, { trash, pendingCleanup: trash });
    say(`${note} 还有 ${trash.length} 项残留没清掉，日志保留，下次恢复重试。`);
    return result(RECOVERY_STATES.RECOVERED, 'rollback-pending-cleanup', {
      journal: next,
      journalFile: file,
      target: dir,
      reason: quarantined ? `${note}（坏的那份在 ${quarantined}）` : note,
      pendingCleanup: trash,
    });
  }
  advance(file, journal, TXN_STATES.ROLLED_BACK, ctx);
  const cleaned = removeJournal(file, ctx.ops);
  if (cleaned) noteSyncSoft(ctx, ctx.ops.dirSync(path.dirname(file)), '删除事务日志');
  if (!cleaned) say(`事务日志删不掉，已保留（ROLLED_BACK），下次启动会再清：${file}`);
  say(note);
  return result(RECOVERY_STATES.ROLLED_BACK, 'rollback', {
    journal,
    journalFile: cleaned ? '' : file,
    target: dir,
    reason: quarantined ? `${note}（坏的那份在 ${quarantined}）` : note,
  });
}

/**
 * 按日志收尾上一次没走完的替换。
 *
 * 返回 `{state, action, ...}`：`state` 是 RECOVERY_STATES 之一。**只有 committed 与
 * rolled_back 会删除日志**；recovered 表示还有待清理项、blocked / invalid 表示现场
 * 必须留给人工。
 *
 * @param {string} target 正式目录（也可以直接给日志文件路径）
 * @param {{log?: (message: string) => void, deps?: object}} [options]
 */
export function recoverTransaction(target, { log = null, deps = null } = {}) {
  const dir = path.resolve(target);
  const file = transactionFileFor(dir);
  const say = (message) => log?.(message);
  const ctx = newContext(deps);
  const parsed = parseJournal(file);
  if (parsed.missing) return result(RECOVERY_STATES.NONE, 'none', { target: dir });
  if (!parsed.ok) {
    return result(RECOVERY_STATES.INVALID, 'keep', {
      journalFile: file,
      target: dir,
      reason: '事务日志损坏或无法识别，未做任何目录操作',
      problems: parsed.problems,
    });
  }
  const journal = parsed.journal;
  const problems = validateJournal(journal, dir);
  if (problems.length) {
    return result(RECOVERY_STATES.INVALID, 'keep', {
      journal,
      journalFile: file,
      target: dir,
      reason: '事务日志与当前目标不匹配，未做任何目录操作',
      problems,
    });
  }
  try {
    return planRecovery({ dir, file, journal, say, ctx });
  } catch (error) {
    // 目录同步真的失败：现场是否落盘无法确定，按 blocked 收场并保留日志。
    if (error instanceof DurabilityError) {
      say(`恢复中止：${error.message}。日志与现场都保留。`);
      return result(RECOVERY_STATES.BLOCKED, 'durability-failed', {
        journal,
        journalFile: file,
        target: dir,
        reason: error.message,
        problems: ['目录项同步失败，现场是否落盘无法确定'],
      });
    }
    throw error;
  }
}

/** 恢复的分支表。拆成独立函数只为让每个分支都能单独读懂。 */
function planRecovery({ dir, file, journal, say, ctx }) {
  const facts = {
    target: isDirectory(journal.target),
    stage: existsSync(journal.stage),
    old: isDirectory(journal.old),
  };

  // 0) 终态残片：目录早已处理完，只是日志没删掉。删日志前先把记在案上的残留
  //    清一遍——「终态」是说目录替换结束了，不是说明残留一定清干净了。
  if (journal.state === TXN_STATES.COMMITTED || journal.state === TXN_STATES.ROLLED_BACK) {
    const pending = cleanupTrash(journal, ctx);
    if (pending.length) {
      say(`终态事务仍有 ${pending.length} 项残留没清掉，保留日志等下次重试：${pending.join('、')}`);
      return result(RECOVERY_STATES.RECOVERED, 'cleanup-pending', {
        journal,
        journalFile: file,
        target: dir,
        reason: `上次事务已是终态（${journal.state}），但残留删不掉`,
        pendingCleanup: pending,
      });
    }
    const cleaned = removeJournal(file, ctx.ops);
    if (cleaned) noteSyncSoft(ctx, ctx.ops.dirSync(path.dirname(file)), '删除终态日志');
    if (!cleaned) say(`终态事务日志删不掉，继续保持：${file}`);
    const state =
      journal.state === TXN_STATES.COMMITTED ? RECOVERY_STATES.COMMITTED : RECOVERY_STATES.ROLLED_BACK;
    return result(state, 'cleanup', {
      journal,
      journalFile: cleaned ? '' : file,
      target: dir,
      reason: `上次事务已是终态（${journal.state}），清理残留日志。`,
    });
  }

  // 1) 换名还没在磁盘上发生：stage 在、old 不在。
  //
  //    能丢暂存目录的前提是「正式目录还在」（换名没开始，或者回滚已经把旧目录放回
  //    且崩在清日志之前）——两者之一成立时，丢掉的只是一份尚未生效的副本。
  //    如果正式目录和旧目录都不在，暂存目录可能就是**仅剩的一份数据**：
  //    这时候删它就是拿用户数据去换一次「干净」，必须停下来。
  if (facts.stage && !facts.old) {
    if (!facts.target && journal.state !== TXN_STATES.PREPARED) {
      say('正式目录与旧目录都不在，暂存目录可能是仅剩的一份数据，未做任何删除。');
      return result(RECOVERY_STATES.BLOCKED, 'keep', {
        journal,
        journalFile: file,
        target: dir,
        reason: `正式目录 ${dir} 与旧目录 ${journal.old} 都不在，暂存目录 ${journal.stage} 可能是仅剩的副本`,
        problems: ['现场与事务记录不一致：没有可回滚的旧目录，也没有已就位的正式目录'],
      });
    }
    if (!removeDir(journal.stage, ctx.ops)) {
      return result(RECOVERY_STATES.BLOCKED, 'discard-stage-failed', {
        journal,
        journalFile: file,
        target: dir,
        reason: `暂存目录删不掉：${journal.stage}`,
        problems: ['无法清理暂存目录'],
      });
    }
    noteSyncSoft(ctx, ctx.ops.dirSync(path.dirname(journal.stage)), '丢弃暂存目录');
    advance(file, journal, TXN_STATES.ROLLED_BACK, ctx);
    const cleaned = removeJournal(file, ctx.ops);
    say('上次替换还没开始，已丢弃暂存目录。');
    return result(RECOVERY_STATES.ROLLED_BACK, 'discard-stage', {
      journal,
      journalFile: cleaned ? '' : file,
      target: dir,
      reason: '事务尚未开始换名，正式目录未改动。',
    });
  }

  // 2) 两边都在：新目录已就位，旧目录还没删。
  if (facts.target && facts.old) return recoverBoth({ dir, file, journal, say, ctx });

  // 3) 正式目录不在、旧目录在：换名做到一半。
  if (!facts.target && facts.old) return recoverOldOnly({ dir, file, journal, say, ctx });

  // 4) 正式目录在、旧目录不在。
  if (facts.target) return recoverTargetOnly({ dir, file, journal, say, ctx });

  // 5) 三个目录都不在：PREPARED 阶段是残片，其余状态说明有人动过现场。
  if (journal.state === TXN_STATES.PREPARED) {
    const cleaned = removeJournal(file, ctx.ops);
    if (cleaned) noteSyncSoft(ctx, ctx.ops.dirSync(path.dirname(file)), '删除残片日志');
    say('事务还没开始，相关目录都不在，清掉残片。');
    return result(RECOVERY_STATES.ROLLED_BACK, 'drop', {
      journal,
      journalFile: cleaned ? '' : file,
      target: dir,
      reason: '日志对应的目录从未建立。',
    });
  }
  return result(RECOVERY_STATES.BLOCKED, 'keep', {
    journal,
    journalFile: file,
    target: dir,
    reason: '日志状态与磁盘不符：正式目录、旧目录、暂存目录都不在',
    problems: ['现场缺失，需要人工确认后再处理日志'],
  });
}

/** 新目录已就位：校验通过就提交，不通过就隔离新版、放回旧版。 */
function recoverBoth({ dir, file, journal, say, ctx }) {
  const verified = verifyInstalled(journal);
  if (verified.ok)
    return commitJournal(file, journal, '上次替换已完成：新目录校验通过，收尾清理。', say, ctx);

  const failedPath = `${dir}.failed-${stamp()}`;
  if (!renameDurable(dir, failedPath, ctx, '隔离校验不通过的新目录')) {
    say('新目录校验不通过，且无法隔离现场。');
    return result(RECOVERY_STATES.BLOCKED, 'quarantine-failed', {
      journal,
      journalFile: file,
      target: dir,
      reason: `新目录校验不通过，且改名隔离失败：${dir}`,
      problems: verified.problems,
    });
  }
  return rollbackTo(
    file,
    dir,
    journal,
    say,
    {
      note: '上次替换的新目录校验不通过，已把旧目录放回。',
      quarantined: failedPath,
    },
    ctx,
  );
}

/** 正式目录不在、旧目录在：暂存目录可信就继续换名，否则回滚。 */
function recoverOldOnly({ dir, file, journal, say, ctx }) {
  if (!existsSync(journal.stage)) {
    return rollbackTo(file, dir, journal, say, { note: '上次替换中断，已把旧目录放回正式位置。' }, ctx);
  }
  const stageCheck = verifyTree(journal, journal.stage);
  if (!stageCheck.ok) {
    // 暂存目录本身不可信：改名留证，别让它留在原地被当成下一次的候选。
    // 改名失败时它还得留在磁盘上，于是这次回滚不算「收尾干净」：日志保留，
    // 把原路径记成待清理，下一次恢复再试——不能隔离却说成已解决。
    const failedPath = `${journal.stage}.failed-${stamp()}`;
    const quarantined = renameSafe(journal.stage, failedPath, ctx.ops);
    if (quarantined) noteSyncSoft(ctx, ctx.ops.dirSync(path.dirname(failedPath)), '隔离暂存目录');
    say(
      quarantined
        ? '暂存目录校验不通过，已隔离并回滚。'
        : '暂存目录校验不通过，且隔离失败：保留原路径待清理。',
    );
    return rollbackTo(
      file,
      dir,
      journal,
      say,
      {
        note: '上次替换的暂存目录校验不通过，已把旧目录放回。',
        quarantined: quarantined ? failedPath : '',
        leftover: quarantined ? [] : [journal.stage],
      },
      ctx,
    );
  }
  if (!renameDurable(journal.stage, dir, ctx, '暂存目录换名到正式位置')) {
    return result(RECOVERY_STATES.BLOCKED, 'roll-forward-failed', {
      journal,
      journalFile: file,
      target: dir,
      reason: `暂存目录 ${journal.stage} 换名到 ${dir} 失败`,
      problems: ['rename 失败（可能被占用或权限不足）'],
    });
  }
  // 换名是原子的：stage 已按描述符校验过，换过去的就是那一份。
  const installed = verifyInstalled(journal);
  if (!installed.ok) {
    return result(RECOVERY_STATES.BLOCKED, 'installed-invalid', {
      journal,
      journalFile: file,
      target: dir,
      reason: '换名后复核未通过',
      problems: installed.problems,
    });
  }
  return commitJournal(file, journal, '上次替换中断在两次换名之间：已把新目录换到位。', say, ctx);
}

/** 正式目录在、旧目录不在：可能已提交，也可能只是日志残片。 */
function recoverTargetOnly({ dir, file, journal, say, ctx }) {
  if (journal.state === TXN_STATES.PREPARED) {
    // 还没开始换名、暂存目录也不在了：正式目录就是原来那份，清掉日志即可。
    const cleaned = removeJournal(file, ctx.ops);
    if (cleaned) noteSyncSoft(ctx, ctx.ops.dirSync(path.dirname(file)), '删除事务日志');
    say('事务还没开始换名，正式目录保持原样，清掉日志。');
    return result(RECOVERY_STATES.ROLLED_BACK, 'discard', {
      journal,
      journalFile: cleaned ? '' : file,
      target: dir,
      reason: '事务尚未开始，正式目录未被替换。',
    });
  }
  const verified = verifyInstalled(journal);
  if (verified.ok) return commitJournal(file, journal, '上次替换已完成，清理残留日志。', say, ctx);
  return result(RECOVERY_STATES.BLOCKED, 'keep', {
    journal,
    journalFile: file,
    target: dir,
    reason: '正式目录内容与该事务的记录不符，且没有可回滚的旧目录',
    problems: verified.problems,
  });
}

/* ── 新事务 ───────────────────────────────────────────── */

function blockedMessage(dir, prior) {
  const journal = prior.journal;
  const lines = [
    `目标目录上还有一个未解决的事务，拒绝继续：${dir}`,
    `事务日志：${prior.journalFile || transactionFileFor(dir)}`,
  ];
  if (journal) {
    lines.push(`状态：${journal.state}`, `旧目录：${journal.old}`, `暂存目录：${journal.stage}`);
  }
  if (prior.reason) lines.push(`原因：${prior.reason}`);
  if (prior.problems?.length) lines.push(`问题：${prior.problems.join('；')}`);
  lines.push('先按 docs/operations.md「事务恢复」处理现场，再重试。');
  return lines.join('\n');
}

/**
 * 收尾旧事务并确认目标可以开新事务。
 *
 * `blocked` / `invalid` 一律抛错：这两种状态下任何新替换都会覆盖掉唯一能说明
 * 现场的证据。返回的 `pendingCleanup` 由调用方继承到新事务的日志里。
 *
 * @param {string} target
 * @param {{log?: (message: string) => void, deps?: object}} [options]
 */
export function prepareTarget(target, { log = null, deps = null } = {}) {
  const dir = path.resolve(target);
  const prior = recoverTransaction(dir, { log, deps });
  if (prior.state === RECOVERY_STATES.BLOCKED || prior.state === RECOVERY_STATES.INVALID) {
    throw new Error(blockedMessage(dir, prior));
  }
  return prior;
}

/** 收尾旧事务并确认目标可以开新事务；`prior` 只用于复用同一租约内的收尾结果。 */
function readyForInstall(dir, prior, log, deps) {
  const ready =
    prior && prior.target && samePath(prior.target, dir) ? prior : prepareTarget(dir, { log, deps });
  if (ready.state === RECOVERY_STATES.BLOCKED || ready.state === RECOVERY_STATES.INVALID) {
    throw new Error(blockedMessage(dir, ready));
  }
  return ready;
}

/**
 * 把 `stage` 换到 `target`，全过程写日志。
 *
 * `stage` 必须是已经准备好的完整目录，且与目标同父目录——跨盘 rename 不是原子的，
 * 回滚也就无从谈起。`expect` 是该事务的**校验描述符**（`restore` 传文件清单，
 * `update` / `install` 传应用指纹），它会随日志落盘，供跨进程恢复使用。
 *
 * 目标上有 `blocked` / `invalid` 的旧事务时直接抛错，不写新日志覆盖旧日志。
 *
 * `prior` 只给「刚在同一个维护租约里跑过 `prepareTarget`」的调用方（恢复流程）用：
 * 大目录按描述符复核要重算全量哈希，连着算两遍纯属浪费。传进来仍然要过同样的
 * blocked / invalid 判定，而且必须是**同一个目标**的结果——拿别的目录的收尾结果
 * 来跳过恢复，等于把拦截关掉。
 *
 * @param {{target: string, stage: string, kind: 'restore'|'update'|'install',
 *          expect: object, log?: (message: string) => void,
 *          prior?: object, deps?: object}} options
 */
export function installDirectory({ target, stage, kind, expect, log = null, prior = null, deps = null }) {
  const dir = path.resolve(target);
  const prepared = path.resolve(stage);
  const describe = validateExpect(kind, expect);
  if (describe.length) throw new Error(`事务校验描述符不合法：${describe.join('；')}`);
  if (!isDirectory(prepared)) throw new Error(`暂存目录不存在或不完整：${prepared}`);
  if (!samePath(path.dirname(prepared), path.dirname(dir))) {
    throw new Error(`暂存目录必须和目标在同一目录下：${prepared}`);
  }

  // 上一次没走完的替换先收尾。收尾失败（blocked / invalid）时必须停在这里：
  // 写一份新日志覆盖旧日志，等于把唯一能说明现场的证据丢掉。
  // 调用方已经收尾过（`prior` 且目标一致）就复用它，避免同一个大目录算两遍哈希；
  // 判定一条都不跳过。
  const ready = readyForInstall(dir, prior, log, deps);
  const trash = [...(ready.pendingCleanup || [])];

  mkdirSync(path.dirname(dir), { recursive: true });
  const file = transactionFileFor(dir);
  const ctx = newContext(deps);
  // 动手之前先确认父目录能不能同步：同步不了的话，后面每一次换名都只是「看起来
  // 生效」。这一步失败会在任何目录操作之前抛出，现场一点没动。
  const durability = probeDurability(path.dirname(dir), ctx);
  let journal = {
    version: JOURNAL_VERSION,
    id: randomUUID(),
    kind,
    target: dir,
    stage: prepared,
    old: `${dir}.old-${stamp()}`,
    expect,
    trash,
    durability,
    state: TXN_STATES.PREPARED,
    startedAt: new Date().toISOString(),
  };
  writeJournal(file, journal, ctx);

  const report = () => ({
    level: ctx.dur.degraded ? 'fsync-only' : journal.durability?.level || 'fsync-dir',
    degraded: ctx.dur.degraded,
    reason: ctx.dur.reason || journal.durability?.reason || '',
  });

  let movedOld = false;
  try {
    if (existsSync(dir)) {
      if (!renameDurable(dir, journal.old, ctx, '正式目录改名为旧目录')) {
        // 旧目录改名失败：正式目录原样还在，日志保留在 PREPARED，状态可读。
        throw new Error(`无法把正式目录改名到 ${journal.old}，事务未开始：${dir}`);
      }
      movedOld = true;
      journal = advance(file, journal, TXN_STATES.OLD_MOVED, ctx);
    }

    if (!renameDurable(prepared, dir, ctx, '暂存目录换名到正式位置')) {
      if (movedOld) {
        if (!renameDurable(journal.old, dir, ctx, '旧目录放回')) {
          throw new Error(
            `替换失败，且旧目录没能放回。旧目录仍在 ${journal.old}，可手工改名回 ${dir}（日志：${file}）`,
          );
        }
        journal = advance(file, journal, TXN_STATES.ROLLED_BACK, ctx);
      }
      removeJournal(file, ctx.ops);
      throw new Error(`无法把暂存目录改名到 ${dir}`);
    }
    journal = advance(file, journal, TXN_STATES.NEW_INSTALLED, ctx);

    const verified = verifyInstalled(journal);
    if (!verified.ok) {
      const failedPath = `${dir}.failed-${stamp()}`;
      if (!renameDurable(dir, failedPath, ctx, '隔离校验不通过的新目录')) {
        // 隔离失败：日志留在 NEW_INSTALLED，正式目录保持原样（内容是新的但不可信）。
        throw new Error(
          `新目录校验不通过，且无法隔离现场。正式目录 ${dir} 需要人工检查（${verified.problems.join('；')}）`,
        );
      }
      if (movedOld && !renameDurable(journal.old, dir, ctx, '旧目录放回')) {
        throw new Error(
          `新目录校验不通过，隔离成功，但旧目录没能放回。旧目录仍在 ${journal.old}（日志：${file}）`,
        );
      }
      if (movedOld) journal = advance(file, journal, TXN_STATES.ROLLED_BACK, ctx);
      removeJournal(file, ctx.ops);
      throw new Error(
        `新目录校验不通过，已回滚（坏的那份在 ${failedPath}；问题：${verified.problems.join('；')}）`,
      );
    }
    // 先让「新目录已验证」这件事落盘，再删旧目录：目录项同步失败会在这里抛出，
    // 旧目录因此一定还在。
    journal = advance(file, journal, TXN_STATES.VERIFIED, ctx);

    const pending = cleanupTrash(journal, ctx);
    if (pending.length) {
      journal = advance(file, journal, TXN_STATES.VERIFIED, ctx, { pendingCleanup: pending });
      log?.(`旧目录暂时删不掉，已记录待清理，下次启动会重试：${pending.join('、')}`);
      return { target: dir, old: journal.old, cleared: false, pendingCleanup: pending, durability: report() };
    }
    journal = advance(file, journal, TXN_STATES.COMMITTED, ctx, { pendingCleanup: [] });
    const cleaned = removeJournal(file, ctx.ops);
    if (cleaned) noteSyncSoft(ctx, ctx.ops.dirSync(path.dirname(file)), '删除事务日志');
    if (!cleaned) log?.(`事务日志删不掉，已保留（COMMITTED），下次启动会再清：${file}`);
    return { target: dir, old: journal.old, cleared: true, pendingCleanup: [], durability: report() };
  } catch (error) {
    if (error instanceof DurabilityError) {
      throw new DurabilityError(`${error.message}；事务日志留在 ${file}，下一次恢复会按它收尾。`, {
        code: error.code,
        cause: error,
      });
    }
    throw error;
  }
}

/** 读取日志（doctor 与诊断用）。损坏时返回 `{state:'invalid', problems}`。 */
export function inspectTransaction(target) {
  const dir = path.resolve(target);
  const file = transactionFileFor(dir);
  const parsed = parseJournal(file);
  if (parsed.missing) return { state: RECOVERY_STATES.NONE, journal: null, file, problems: [] };
  if (!parsed.ok) return { state: RECOVERY_STATES.INVALID, journal: null, file, problems: parsed.problems };
  const problems = validateJournal(parsed.journal, dir);
  if (problems.length) {
    return { state: RECOVERY_STATES.INVALID, journal: parsed.journal, file, problems };
  }
  return { state: 'pending', journal: parsed.journal, file, problems: [] };
}

/** 有没有未收尾的事务：返回日志对象（损坏时也返回，字段 `_invalid` 标出来）。 */
export function pendingTransaction(target) {
  const seen = inspectTransaction(target);
  if (seen.state === RECOVERY_STATES.NONE) return null;
  if (seen.state === RECOVERY_STATES.INVALID)
    return { ...(seen.journal || {}), _invalid: true, _problems: seen.problems };
  return seen.journal;
}
