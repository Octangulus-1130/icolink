/**
 * 数据目录备份与恢复。
 *
 * 备份的是整个 `~/.icolink`（配置、运行记录、工作流、触发器、审计、产物索引
 * 与看板文件），不是某一类记录。运行记录与配置之间有引用关系，只备份一半，
 * 恢复后会出现「运行还在、工作流模板没了」这种半截状态。
 *
 * 三条硬约束：
 * - 备份包含凭据（config.json 里的密钥），目录按 0700、文件按 0600 写，并且
 *   **写完要回读确认**——POSIX 看权限位与属主，Windows 看 DACL 里还有没有
 *   Everyone / Authenticated Users / Users。收紧失败就不许报成功，
 *   细节都在 `backup-permissions.js`；
 * - 恢复前必须验证清单里的每个文件，损坏或越界路径直接拒绝；
 * - 恢复前先给当前数据目录做一份安全备份，恢复失败时人还能退回去。
 *
 * 不做压缩包：Windows 上没有可靠的系统 tar，自己写 zip 又会多一套解析器。
 * 备份是一个带 manifest 的目录，用户要压缩自己压即可。
 */

import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import { holdsMaintenanceLease, withMaintenanceLease } from './data-lease.js';
import {
  BACKUP_DIR_MODE,
  BACKUP_FILE_MODE,
  prepareBackupDir,
  protectBackupFile,
  protectBackupSubdir,
  verifyBackupPermissions,
} from './backup-permissions.js';
import { installDirectory, prepareTarget } from './transaction.js';

export const BACKUP_FORMAT = 1;

const LOCK_RE = /\.lock(?:\.[^\\/]*)?$/;
const SKIP_DIRS = new Set(['tmp', '.cache', '.tmp']);
/** O_NOFOLLOW 只有 POSIX 有；Windows 上取 0，靠逐级 lstat 拦住链接。 */
const NOFOLLOW = fsConstants.O_NOFOLLOW || 0;

/** 备份目录默认落在数据目录旁边的 `icolink-backups/`，不塞进数据目录里。 */
export function defaultBackupRoot(dataDir) {
  return path.join(path.dirname(path.resolve(dataDir)), 'icolink-backups');
}

export function stampOf(now = Date.now()) {
  return new Date(now).toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

async function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject);
  });
}

/** 递归列出要备份的文件；符号链接一律跳过——它可能指向数据目录之外。 */
async function listFiles(root, rel = '', out = []) {
  const entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
  for (const entry of entries) {
    const next = rel ? path.join(rel, entry.name) : entry.name;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      await listFiles(root, next, out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (LOCK_RE.test(entry.name)) continue;
    out.push(next);
  }
  return out;
}

async function assertDataDir(dataDir) {
  let stat;
  try {
    stat = await fs.stat(dataDir);
  } catch {
    throw new Error(`数据目录不存在：${dataDir}。先启动一次 icolink，让它把配置写出来。`);
  }
  if (!stat.isDirectory()) throw new Error(`数据目录不是文件夹：${dataDir}`);
}

/**
 * 创建一份备份。
 *
 * `lease` 只给恢复流程内部用：它已经持有维护租约，再取一次会撞上自己。
 * 其余调用方一律走默认值——备份的「检查空闲 + 开始复制」必须在同一把
 * 维护租约里完成，否则检查完到复制之间还会有新写进程进来。
 *
 * `deps` 是平台调用的注入点，**只给测试**：真实文件系统造不出「chmod 必然失败」
 * 「ACL 回读为空」这类现场，而这几条失败路径恰恰是 fail-closed 的关键。生产调用
 * 一律不传，走 `backup-permissions.js` 里的默认实现。
 *
 * @param {{dataDir: string, outDir: string, version?: string, now?: number, lease?: boolean}} options
 * @returns {Promise<{outDir: string, manifest: object}>}
 */
export async function createBackup({
  dataDir,
  outDir,
  version = '',
  now = Date.now(),
  lease = true,
  deps = null,
}) {
  await assertDataDir(dataDir);
  if (!lease) {
    // 「跳过取租约」只有一个合法理由：调用方已经在维护租约里。没有这个前提，
    // 跳过就是绕过了唯一的互斥机制。
    if (!holdsMaintenanceLease(dataDir)) {
      throw new Error('内部错误：备份跳过租约时必须由维护租约包裹');
    }
    return copyDataDir({ dataDir, outDir, version, now, deps });
  }
  return withMaintenanceLease(dataDir, '备份', () => copyDataDir({ dataDir, outDir, version, now, deps }));
}

/**
 * 备份失败时收拾自己造出来的东西。
 *
 * 两条界线必须同时守住：
 * - 目录是我们建的 → 整份删掉，别留半份「看起来能用」的备份；
 * - 目录是用户早先建好的空目录 → 只删本次写进去的文件，目录本身留着，
 *   更不许碰它原来的内容（它本来必须是空的，但「本来空」不等于「可以删」）。
 *
 * 删除失败不掩盖原始错误：把删不掉的路径回报给调用方，由它写进错误信息。
 *
 * @returns {Promise<string[]>} 没能清理掉的路径
 */
async function cleanupPartialBackup(target, { createdByUs, written }) {
  if (createdByUs) {
    try {
      await fs.rm(target, { recursive: true, force: true });
      return [];
    } catch {
      return [target];
    }
  }
  const residue = [];
  const dirs = new Set();
  for (const file of [...written].reverse()) {
    try {
      await fs.rm(file, { force: true });
      dirs.add(path.dirname(file));
    } catch {
      residue.push(file);
    }
  }
  // 深处先删：空目录才收得掉，非空会失败，那是别人的东西，留着。
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    if (path.resolve(dir) === target) continue;
    try {
      await fs.rmdir(dir);
    } catch {
      /* 非空或已被删：不用管 */
    }
  }
  return residue;
}

async function copyDataDir({ dataDir, outDir, version, now, deps = null }) {
  // 应用还在跑时逐文件复制，会得到「旧索引 + 新分文件」这种不一致快照；
  // 每个文件的哈希都对，但它不代表任何一个时刻。宁可不备份，也不给用户
  // 一份看起来成功、恢复后却自相矛盾的备份。
  const target = path.resolve(outDir);
  // 目录本身、已存在的空目录的旧权限、符号链接，都在这里一次性处理：
  // 收紧不到位就直接抛，不会先复制一堆文件再发现存不了。
  const prepared = await prepareBackupDir(target, { deps });
  const written = [];
  const touchedDirs = new Set();
  try {
    const files = [];
    let totalBytes = 0;
    for (const rel of await listFiles(dataDir)) {
      const source = path.join(dataDir, rel);
      const destination = path.join(target, rel);
      const parent = path.dirname(destination);
      await fs.mkdir(parent, { recursive: true, mode: BACKUP_DIR_MODE });
      // 递归 mkdir 可能一次建出多层，都要收紧：只收紧根目录挡不住组和其他用户
      // 进入子目录（文件本身是 0600，但目录列表同样是信息）。
      for (let dir = parent; dir !== target && dir.startsWith(`${target}${path.sep}`);) {
        if (!touchedDirs.has(dir)) {
          touchedDirs.add(dir);
          await protectBackupSubdir(dir, { deps });
        }
        dir = path.dirname(dir);
      }
      // 用带 O_NOFOLLOW 的复制，而不是 fs.copyFile：copyFile 会跟随链接，于是
      // 「列目录时还是普通文件、复制时被换成链接」的同 uid 竞态会读到目录外。
      await copySourceFile(source, destination, rel);
      written.push(destination);
      // copySourceFile 以 0600 新建目标文件；这里再收紧一次并回读确认。
      await protectBackupFile(destination, { deps });
      const stat = await fs.stat(destination);
      files.push({
        path: rel.split(path.sep).join('/'),
        size: stat.size,
        sha256: await sha256File(destination),
      });
      totalBytes += stat.size;
    }

    const manifest = {
      format: BACKUP_FORMAT,
      app: 'icolink',
      version,
      createdAt: new Date(now).toISOString(),
      source: dataDir,
      files,
      totals: { files: files.length, bytes: totalBytes },
    };
    const manifestFile = path.join(target, 'manifest.json');
    await fs.writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, {
      encoding: 'utf8',
      mode: BACKUP_FILE_MODE,
    });
    written.push(manifestFile);
    await protectBackupFile(manifestFile, { deps });

    // 最后整体复核一次：收紧动作是否真的落地，以回读为准，不以调用成功为准。
    const proof = await verifyBackupPermissions(target, written, { deps });
    if (!proof.ok) throw new Error(`备份权限校验未通过：${proof.problems.join('；')}`);
    return { outDir: target, manifest };
  } catch (error) {
    const residue = await cleanupPartialBackup(target, { createdByUs: prepared.created, written });
    const message = `${error?.message || error}${
      residue.length ? `\n未能清理的残留（请手工删除）：${residue.join('、')}` : ''
    }`;
    const wrapped = new Error(message, { cause: error });
    throw wrapped;
  }
}

function assertSafeRelative(rel) {
  if (typeof rel !== 'string' || !rel) throw new Error('备份清单里有空路径');
  if (rel.includes('\0')) throw new Error(`备份清单里有 NUL 字符：${rel}`);
  // 清单统一用 POSIX 相对路径。反斜杠在 Windows 上同样是分隔符，只按 `/`
  // 分段会让 `..\\evil` 混过去，随后 path.join 又把它解释成父目录。
  if (rel.includes('\\')) throw new Error(`备份清单里有反斜杠路径：${rel}`);
  if (/^[A-Za-z]:/.test(rel) || rel.startsWith('/') || path.isAbsolute(rel) || path.win32.isAbsolute(rel)) {
    throw new Error(`备份清单里有绝对路径：${rel}`);
  }
  const parts = rel.split('/');
  // `.` 与 `..` 都是路径段，不是普通文件名；空段来自 `a//b` 或结尾斜杠。
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error(`备份清单里有越界路径：${rel}`);
  }
}

/**
 * 把清单里的相对路径解析到 root 下，并再次确认没有越界。
 *
 * 前面已经拒绝了 `..`、盘符与反斜杠；这里用 resolve 兜住所有平台差异，
 * 作为最后一道包含性检查。
 */
function resolveInside(root, rel) {
  const base = path.resolve(root);
  const full = path.resolve(base, ...rel.split('/'));
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  if (full !== base && !full.startsWith(prefix)) {
    throw new Error(`备份清单里有越界路径：${rel}`);
  }
  return full;
}

/** 读取并校验清单形状；不含文件内容校验。 */
export async function readManifest(backupDir) {
  const file = path.join(backupDir, 'manifest.json');
  // 清单本身也可能是链接：指向别处的同名文件同样能把「验证」变成读取工具。
  let info;
  try {
    info = await fs.lstat(file);
  } catch {
    throw new Error(`不是一份 icolink 备份：找不到 ${file}`);
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error(`备份清单不是普通文件：${file}`);
  }
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch {
    throw new Error(`不是一份 icolink 备份：读不了 ${file}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch {
    throw new Error('备份清单不是合法 JSON');
  }
  if (!manifest || manifest.app !== 'icolink' || manifest.format !== BACKUP_FORMAT) {
    throw new Error('备份清单格式不认识（可能来自更新的版本）');
  }
  if (!Array.isArray(manifest.files)) throw new Error('备份清单缺少文件列表');
  for (const item of manifest.files) {
    assertSafeRelative(item?.path);
    if (!/^[a-f0-9]{64}$/i.test(String(item.sha256 || ''))) {
      throw new Error(`备份清单里的哈希不合法：${item.path}`);
    }
  }
  return manifest;
}

/**
 * 逐级确认「备份目录里的这条相对路径」是普通文件，中途没有符号链接。
 *
 * 清单只写明相对路径，备份目录却是用户给的：攻击者可以把 `config.json`
 * 做成指向 `~/.ssh/id_rsa` 的链接，或者把整个 `artifacts/` 换成指向别处的
 * 目录。`stat` 与 `copyFile` 都会顺着链接走，验证器与恢复器于是变成了
 * 「读目录外文件」的通道——目标目录的链接问题已经修过，源这边同样要拒绝。
 *
 * 返回 `{ok:false, missing:true}` 让调用方把它记进「缺少」，其余一律抛错：
 * 链接与特殊文件是攻击面，不该和「这份备份不完整」共用一条提示。
 */
async function inspectSourcePath(root, rel) {
  const parts = rel.split('/');
  let current = path.resolve(root);
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]);
    const shown = parts.slice(0, index + 1).join('/');
    const isLeaf = index === parts.length - 1;
    let info;
    try {
      info = await fs.lstat(current);
    } catch (error) {
      if (error?.code === 'ENOENT') return { ok: false, missing: true };
      throw error;
    }
    if (info.isSymbolicLink()) throw new Error(`备份里含符号链接，已拒绝：${shown}`);
    if (isLeaf ? !info.isFile() : !info.isDirectory()) {
      throw new Error(`备份里有非普通文件，已拒绝：${shown}`);
    }
  }
  return { ok: true };
}

/**
 * 校验备份：文件是否齐全、大小与哈希是否一致。
 * 不通过时把差异全部列出来，而不是遇到第一个就停。
 */
export async function verifyBackup(backupDir) {
  const manifest = await readManifest(backupDir);
  const missing = [];
  const tampered = [];
  for (const item of manifest.files) {
    const shape = await inspectSourcePath(backupDir, item.path);
    if (!shape.ok) {
      missing.push(item.path);
      continue;
    }
    const file = resolveInside(backupDir, item.path);
    let stat;
    try {
      stat = await fs.stat(file);
    } catch {
      missing.push(item.path);
      continue;
    }
    if (!stat.isFile() || stat.size !== item.size) {
      tampered.push(item.path);
      continue;
    }
    if ((await sha256File(file)) !== item.sha256.toLowerCase()) tampered.push(item.path);
  }
  return { ok: !missing.length && !tampered.length, missing, tampered, manifest };
}

/**
 * 恢复一份备份。
 *
 * @param {{backupDir: string, dataDir: string, backupRoot?: string, now?: number}} options
 * @returns {Promise<{restored: number, safetyBackup: string|null}>}
 */
/** 数据目录可能是符号链接：恢复替换它指向的真实目录，保留链接本身。 */
async function resolveRestoreTarget(dataDir) {
  const asked = path.resolve(dataDir);
  let target = asked;
  try {
    target = await fs.realpath(asked);
  } catch {
    /* 还不存在：按字面路径创建 */
  }
  try {
    if (!(await fs.stat(target)).isDirectory()) throw new Error(`数据目录不是文件夹：${target}`);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  return target;
}

/**
 * 从备份里读出一个普通文件写进暂存目录。
 *
 * 用 `O_NOFOLLOW` 打开源文件：POSIX 上链接会在 open 时直接 ELOOP，比「先
 * lstat 再 copy」少一个 TOCTOU 窗口；Windows 没有这个标志，靠前面逐级
 * lstat 兜住。写入后还要按清单再算一次哈希，内容对不上同样整份拒绝。
 */
async function copySourceFile(source, destination, rel) {
  let handle;
  let target = null;
  try {
    // O_NOFOLLOW：POSIX 上链接会在 open 时直接 ELOOP，比「先 lstat 再 copy」
    // 少一个 TOCTOU 窗口；Windows 没有这个标志，靠调用方逐级 lstat 兜住。
    handle = await fs.open(source, fsConstants.O_RDONLY | NOFOLLOW);
  } catch (error) {
    if (error?.code === 'ELOOP' || error?.code === 'EMLINK') {
      throw new Error(`源文件是符号链接，已拒绝：${rel}`);
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`源文件不是普通文件，已拒绝：${rel}`);
    target = await fs.open(destination, 'w', 0o600);
    try {
      const buffer = Buffer.allocUnsafe(64 * 1024);
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (!bytesRead) break;
        await target.write(buffer, 0, bytesRead);
      }
    } finally {
      await target.close();
    }
  } finally {
    await handle.close();
  }
}

/** 把备份完整展开到暂存目录，逐个校验；不动现有数据目录。 */
async function stageRestoreFiles(backupDir, stage, files) {
  for (const item of files) {
    const source = resolveInside(backupDir, item.path);
    const destination = resolveInside(stage, item.path);
    await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    // copySourceFile 已经用 0600 新建目标文件（umask 只会更紧），不需要再 chmod。
    // 原来那行 `chmod(...).catch(() => {})` 会静默吞掉失败，与备份侧的 fail-closed
    // 口径不一致；去掉它反而没有可失败的步骤。
    await copySourceFile(source, destination, item.path);
    if ((await sha256File(destination)) !== item.sha256.toLowerCase()) {
      throw new Error(`恢复后校验失败：${item.path}`);
    }
  }
}

/** 恢复前给当前数据做一份安全备份；全新目录返回 null。 */
async function safetyBackupFor({ target, backupRoot, stamp, version, now }) {
  try {
    const result = await createBackup({
      dataDir: target,
      outDir: path.join(backupRoot, `pre-restore-${stamp}`),
      version,
      now,
      // 恢复过程已经持有维护租约，这份内部备份复用它，不再另取一次。
      lease: false,
    });
    return result.outDir;
  } catch (error) {
    if (!/数据目录不存在/.test(String(error?.message))) throw error;
    return null;
  }
}

/**
 * 恢复一份备份。
 *
 * 校验放在取租约之前：几 GB 的备份要逐个算哈希，那段时间不必禁止写入。
 * 真正会动文件的整段（展开、安全备份、换目录）在维护租约里，中途任何新写
 * 进程都会被拒绝启动，不会出现「恢复完又被旧内存状态写回去」。
 *
 * @param {{backupDir: string, dataDir: string, backupRoot?: string, now?: number}} options
 * @returns {Promise<{restored: number, safetyBackup: string|null}>}
 */
export async function restoreBackup({
  backupDir,
  dataDir,
  backupRoot = defaultBackupRoot(dataDir),
  now = Date.now(),
}) {
  const checked = await verifyBackup(backupDir);
  if (!checked.ok) {
    const detail = [
      checked.missing.length ? `缺少 ${checked.missing.length} 个文件` : '',
      checked.tampered.length ? `哈希不符 ${checked.tampered.length} 个文件` : '',
    ]
      .filter(Boolean)
      .join('，');
    throw new Error(`备份校验失败：${detail}。拒绝覆盖当前数据。`);
  }

  // 恢复会整体替换数据目录，运行中的服务持有旧内存状态，恢复后会继续写盘，
  // 把结果又覆盖回去。维护租约同时拒绝「已经在写」和「现在开始写」两类进程。
  return withMaintenanceLease(dataDir, '恢复', () =>
    restoreUnderLease({ backupDir, checked, dataDir, backupRoot, now }),
  );
}

async function restoreUnderLease({ backupDir, checked, dataDir, backupRoot, now }) {
  const target = await resolveRestoreTarget(dataDir);
  const parent = path.dirname(target);
  await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  // 上一次恢复到一半被杀：先按事务日志收尾（继续换名或把旧目录放回），
  // 再开始这一次。目标被卡住（blocked / invalid）时在暂存前就失败——
  // 不然要先把几 GB 文件复制一遍才发现根本不能动。
  const say = (message) => console.error(`[icolink] ${message}`);
  const prior = prepareTarget(target, { log: say });
  const stamp = `${stampOf(now)}-${randomUUID().slice(0, 8)}`;
  const stage = path.join(parent, `${path.basename(target)}.restore-${stamp}`);
  await fs.rm(stage, { recursive: true, force: true });
  await fs.mkdir(stage, { recursive: true, mode: 0o700 });

  try {
    // 先在一个全新目录里完整展开并校验。成功之前不碰现有数据目录：
    // 中途磁盘满、文件被占用，最多留下一个暂存目录，原数据保持原样。
    // 这同时挡掉了「沿目标目录里的符号链接写出去」——暂存目录是新建的。
    await stageRestoreFiles(backupDir, stage, checked.manifest.files);
    const safetyBackup = await safetyBackupFor({
      target,
      backupRoot,
      stamp,
      version: checked.manifest.version,
      now,
    });
    // 换名走事务日志：崩在两次 rename 之间时，下一次恢复或启动能自己收尾，
    // 不会留下「正式目录不存在、旧目录还在」这种没人认领的状态。
    // 校验描述符（每个文件的大小与 SHA-256）随事务日志落盘：换名后要按它复核，
    // 崩溃后下一次恢复也要按它复核，两者都不能只凭「目录存在」。
    installDirectory({
      target,
      stage,
      kind: 'restore',
      expect: { kind: 'restore', files: checked.manifest.files },
      log: say,
      // 上面刚按同一份日志收过尾，这里复用结果：大目录按描述符复核要重算全量
      // 哈希，没必要在换名之前再算一遍。
      prior,
    });
    return { restored: checked.manifest.files.length, safetyBackup };
  } catch (error) {
    await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
