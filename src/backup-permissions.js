/**
 * 备份目录与备份文件的权限保护（T06）。
 *
 * 备份里含凭据（`config.json` 的密钥、审计与运行记录），所以「写完了」不等于
 * 「可以报告成功」：目录和文件必须真的只有本人能读。两件事以前做不到：
 *
 * 1. `mkdir(..., { mode: 0o700 })` 对**已存在**的空目录没有任何作用，旧权限照旧；
 * 2. `chmod().catch(() => {})` 把失败吞掉，备份照样报成功。
 *
 * 而且两个平台的安全语义不是一回事：
 * - POSIX：权限位是权威，`0700` / `0600` + 属主校验就能证明；
 * - Windows：`chmod` 在 NTFS 上只改「只读」属性位，`0o700` 什么也没发生。那边
 *   靠 DACL：断开继承、摘掉 Everyone / Authenticated Users / Users，再回读 SDDL
 *   确认——**不回读就不算数**，`icacls` 退出码 0 不代表最终 ACL 合规。
 *
 * 因此这里只提供一条路径：`prepareBackupDir()` / `protectBackupFile()` 要么把
 * 权限做到位并验证通过，要么抛错。没有「尽力而为」分支——备份失败可以重来，
 * 把含密钥的目录留在 Everyone 可读的位置上不行。
 *
 * 无法验证的情况（比如这台机器读不出 ACL）一律按**不安全**处理：`verdict` 里会写
 * 「无法证明」，调用方据此拒绝报告成功。
 */

import { chmod, lstat, mkdir, readdir, rm, stat } from 'node:fs/promises';

import { ACL_SUPPORTED, broadAclEntries, pinWindowsAcl, readAclSddl, readAclSddlMany } from './acl.js';

/** 备份目录：仅所有者可进入。 */
export const BACKUP_DIR_MODE = 0o700;
/** 备份文件：仅所有者可读写。 */
export const BACKUP_FILE_MODE = 0o600;
/**
 * Windows 上一次最多核对多少个文件的 DACL。
 *
 * 路径是打包进**一次** PowerShell 调用的，所以核对 64 个与核对 3 个的进程开销
 * 几乎一样；之前的 3 是白白少给了证据。超过这个数才退回等距抽样——再往上命令
 * 行长度和单次调用的耗时开始不可控。
 */
const ACL_SAMPLE = 64;

/**
 * 平台调用的注入点。
 *
 * 生产路径永远用默认实现；测试需要「chmod 失败」「ACL 回读为空」这些现场，而
 * 真实文件系统在多数机器上造不出来（POSIX 上 chmod 自己拥有的文件几乎不会失败，
 * Windows 上 chmod 根本不拦 unlink）。注入只替换调用，不替换断言——真实文件系统
 * 的整链路仍然由其它用例覆盖。
 */
const DEFAULT_DEPS = {
  chmod,
  lstat,
  mkdir,
  readdir,
  rm,
  stat,
  pinAcl: pinWindowsAcl,
  readAcl: readAclSddl,
  readAclMany: readAclSddlMany,
};

function depsOf(overrides) {
  return { ...DEFAULT_DEPS, ...(overrides || {}) };
}

function modeText(mode) {
  return `0${Number(mode).toString(8)}`;
}

/* ── 校验 ─────────────────────────────────────────────── */

function posixProblems(info, target, want) {
  const problems = [];
  const actual = info.mode & 0o777;
  if (actual !== want) problems.push(`${target} 的实际权限是 ${modeText(actual)}，期望 ${modeText(want)}`);
  if (actual & 0o077) problems.push(`${target} 对组或其他用户开放（${modeText(actual)}）`);
  return problems;
}

/**
 * Windows：SDDL 能不能证明「只有本人（以及系统/管理员）」。
 *
 * `D:P` 表示 DACL 已被保护（不再从父目录继承）——只有**目录**该满足这一条；
 * 子文件本来就应该继承目录的显式 ACE，它的 SDDL 不带 `P` 是正常的，仍然要查
 * 宽主体。读不到 SDDL 时返回「无法证明」，不是「没有问题」——空字符串恰好也能
 * 让解析结果为空数组，那样就成了假绿。
 */
function windowsProblems(sddl, target, { requireProtected }) {
  if (!sddl) return [`读不到 ${target} 的 ACL，无法证明只有本人可访问`];
  const problems = [];
  const broad = broadAclEntries(sddl);
  if (broad.length) problems.push(`${target} 仍对 ${broad.join('、')} 开放`);
  if (requireProtected && !/D:P/.test(sddl)) problems.push(`${target} 的 DACL 仍在继承父目录权限`);
  return problems;
}

/** 校验一个目录当前的权限；返回问题列表（空 = 可以证明安全）。 */
export async function checkBackupDir(dir, { deps } = {}) {
  const d = depsOf(deps);
  if (ACL_SUPPORTED) return windowsProblems(d.readAcl(dir), dir, { requireProtected: true });
  const info = await d.stat(dir);
  const problems = posixProblems(info, dir, BACKUP_DIR_MODE);
  const uid = process.getuid?.();
  if (Number.isInteger(uid) && info.uid !== uid) problems.push(`${dir} 不属于当前用户（uid ${info.uid}）`);
  return problems;
}

/** 校验一个备份文件的权限。 */
export async function checkBackupFile(file, { deps } = {}) {
  const d = depsOf(deps);
  const info = await d.lstat(file);
  if (info.isSymbolicLink() || !info.isFile()) return [`${file} 不是普通文件`];
  if (ACL_SUPPORTED) return windowsProblems(d.readAcl(file), file, { requireProtected: false });
  const problems = posixProblems(info, file, BACKUP_FILE_MODE);
  const uid = process.getuid?.();
  if (Number.isInteger(uid) && info.uid !== uid) problems.push(`${file} 不属于当前用户（uid ${info.uid}）`);
  return problems;
}

/* ── 收紧 ─────────────────────────────────────────────── */

/**
 * 把目录权限收到位，并**立刻回读**确认。
 *
 * 出错一律抛：调用方（备份）据此拒绝报告成功。Windows 上 `pinAcl` 负责断开继承
 * 并摘掉宽主体，`readAcl` 负责证明结果；POSIX 上 `chmod` + `stat` 就是全部证据。
 */
async function hardenDir(dir, d) {
  if (ACL_SUPPORTED) {
    const pinned = await d.pinAcl(dir);
    if (pinned && pinned.ok === false) {
      throw new Error(`无法收紧备份目录的 ACL：${dir}：${pinned.reason || '未知原因'}`);
    }
  } else {
    try {
      await d.chmod(dir, BACKUP_DIR_MODE);
    } catch (error) {
      throw new Error(`无法收紧备份目录权限：${dir}：${error?.message || error}`);
    }
  }
  const problems = await checkBackupDir(dir, { deps: d });
  if (problems.length) throw new Error(`备份目录权限保护未完成：${problems.join('；')}`);
}

/**
 * 准备备份输出目录，返回它是不是本次新建的。
 *
 * 已存在的路径必须**是真实目录**：符号链接会让「备份到这里」变成「写到链接指向的
 * 任何地方」，而且之后收紧权限收紧的是别人那个目录。非空目录继续拒绝（旧行为），
 * 空目录则主动收紧权限——这正是旧代码漏掉的一步。
 */
export async function prepareBackupDir(target, { deps } = {}) {
  const d = depsOf(deps);
  let info = null;
  try {
    info = await d.lstat(target);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (info) {
    if (info.isSymbolicLink()) throw new Error(`备份目录不能是符号链接：${target}`);
    if (!info.isDirectory()) throw new Error(`备份目录不是文件夹：${target}`);
    const entries = await d.readdir(target);
    if (entries.length) throw new Error(`备份目录不是空的：${target}`);
  }
  const created = !info;
  if (created) await d.mkdir(target, { recursive: true, mode: BACKUP_DIR_MODE });
  try {
    await hardenDir(target, d);
  } catch (error) {
    // 目录是我们刚建的、现在还没收紧成功：留着它等于留下一份「谁都能进」的
    // 空目录。内容是我们自己造的，删掉不涉及用户数据。用户原有的空目录不动，
    // 只把失败原因抛出去。
    if (created) {
      try {
        await d.rm(target, { recursive: true, force: true });
      } catch {
        /* 删不掉就留在原地，错误信息里已经点明了路径 */
      }
    }
    throw error;
  }
  return { created };
}

/** 收紧备份里的一个子目录（POSIX 需要；Windows 由父目录的显式 ACE 继承下来）。 */
export async function protectBackupSubdir(dir, { deps } = {}) {
  const d = depsOf(deps);
  if (ACL_SUPPORTED) return;
  try {
    await d.chmod(dir, BACKUP_DIR_MODE);
  } catch (error) {
    throw new Error(`无法收紧备份子目录权限：${dir}：${error?.message || error}`);
  }
  const problems = await checkBackupDir(dir, { deps: d });
  if (problems.length) throw new Error(`备份子目录权限保护未完成：${problems.join('；')}`);
}

/**
 * 收紧一个刚写出来的备份文件。
 *
 * Windows 上文件继承目录的显式 ACE，这里只确认它是普通文件；真正的证据在
 * `verifyBackupPermissions()` 里按抽样回读。POSIX 上逐个 chmod + stat。
 */
export async function protectBackupFile(file, { deps } = {}) {
  const d = depsOf(deps);
  const info = await d.lstat(file);
  if (info.isSymbolicLink() || !info.isFile()) throw new Error(`备份文件不是普通文件：${file}`);
  if (ACL_SUPPORTED) return;
  try {
    await d.chmod(file, BACKUP_FILE_MODE);
  } catch (error) {
    throw new Error(`无法收紧备份文件权限：${file}：${error?.message || error}`);
  }
  const problems = await checkBackupFile(file, { deps: d });
  if (problems.length) throw new Error(`备份文件权限保护未完成：${problems.join('；')}`);
}

/* ── 整体复核 ─────────────────────────────────────────── */

/**
 * Windows 上不必逐个文件跑 Get-Acl 进程，但也不必只抽 3 个：路径是一次调用带上的，
 * 文件数不超过 `ACL_SAMPLE` 时**全部核对**，超过才等距抽样。
 */
function sample(list) {
  if (list.length <= ACL_SAMPLE) return [...list];
  const picked = [];
  for (let index = 0; index < ACL_SAMPLE; index += 1) {
    picked.push(list[Math.round((index * (list.length - 1)) / (ACL_SAMPLE - 1))]);
  }
  return [...new Set(picked)];
}

/**
 * 备份收尾时的整体复核：目录 + （POSIX 全部 / Windows 抽样）文件。
 *
 * Windows 上一次 PowerShell 把目录与抽样文件的 SDDL 一起读回来：逐个 `Get-Acl`
 * 每次要起一个进程（实测 1.5 秒上下），备份不该为「证明自己安全」付这份钱。
 *
 * 返回 `{ok, problems}`：`ok === false` 时调用方必须删掉这份备份并报错，不能
 * 把它当成一份成功的备份交给用户。
 */
export async function verifyBackupPermissions(dir, files = [], { deps } = {}) {
  const d = depsOf(deps);
  if (ACL_SUPPORTED) {
    const targets = [dir, ...sample(files)];
    const sddls = await d.readAclMany(targets);
    const problems = [];
    targets.forEach((target, index) => {
      problems.push(...windowsProblems(sddls[index] || '', target, { requireProtected: index === 0 }));
    });
    return { ok: problems.length === 0, problems };
  }
  const problems = [...(await checkBackupDir(dir, { deps: d }))];
  for (const file of files) {
    problems.push(...(await checkBackupFile(file, { deps: d })));
  }
  return { ok: problems.length === 0, problems };
}
