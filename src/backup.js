/**
 * 数据目录备份与恢复。
 *
 * 备份的是整个 `~/.icolink`（配置、运行记录、工作流、触发器、审计、产物索引
 * 与看板文件），不是某一类记录。运行记录与配置之间有引用关系，只备份一半，
 * 恢复后会出现「运行还在、工作流模板没了」这种半截状态。
 *
 * 三条硬约束：
 * - 备份包含凭据（config.json 里的密钥），目录按 0700、文件按 0600 写；
 * - 恢复前必须验证清单里的每个文件，损坏或越界路径直接拒绝；
 * - 恢复前先给当前数据目录做一份安全备份，恢复失败时人还能退回去。
 *
 * 不做压缩包：Windows 上没有可靠的系统 tar，自己写 zip 又会多一套解析器。
 * 备份是一个带 manifest 的目录，用户要压缩自己压即可。
 */

import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

export const BACKUP_FORMAT = 1;

const LOCK_RE = /\.lock(?:\.[^\\/]*)?$/;
const SKIP_DIRS = new Set(['tmp', '.cache', '.tmp']);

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
 * @param {{dataDir: string, outDir: string, version?: string, now?: number}} options
 * @returns {Promise<{outDir: string, manifest: object}>}
 */
export async function createBackup({ dataDir, outDir, version = '', now = Date.now() }) {
  await assertDataDir(dataDir);
  const target = path.resolve(outDir);
  try {
    const existing = await fs.readdir(target);
    if (existing.length) throw new Error(`备份目录不是空的：${target}`);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  await fs.mkdir(target, { recursive: true, mode: 0o700 });

  const files = [];
  let totalBytes = 0;
  for (const rel of await listFiles(dataDir)) {
    const source = path.join(dataDir, rel);
    const destination = path.join(target, rel);
    await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    await fs.copyFile(source, destination);
    // copyFile 不保留权限位；备份里可能含密钥，必须收紧到仅本人可读。
    await fs.chmod(destination, 0o600).catch(() => {});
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
  await fs.writeFile(path.join(target, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  return { outDir: target, manifest };
}

function assertSafeRelative(rel) {
  if (typeof rel !== 'string' || !rel) throw new Error('备份清单里有空路径');
  if (path.isAbsolute(rel)) throw new Error(`备份清单里有绝对路径：${rel}`);
  const parts = rel.split('/');
  if (parts.some((part) => part === '..' || part === '')) {
    throw new Error(`备份清单里有越界路径：${rel}`);
  }
}

/** 读取并校验清单形状；不含文件内容校验。 */
export async function readManifest(backupDir) {
  const file = path.join(backupDir, 'manifest.json');
  let raw;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch {
    throw new Error(`不是一份 icolink 备份：找不到 ${file}`);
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
 * 校验备份：文件是否齐全、大小与哈希是否一致。
 * 不通过时把差异全部列出来，而不是遇到第一个就停。
 */
export async function verifyBackup(backupDir) {
  const manifest = await readManifest(backupDir);
  const missing = [];
  const tampered = [];
  for (const item of manifest.files) {
    const file = path.join(backupDir, ...item.path.split('/'));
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

  // 恢复前先备份当前数据：用户点错、备份本身有问题时还能退回去。
  let safetyBackup = null;
  try {
    await assertDataDir(dataDir);
    const result = await createBackup({
      dataDir,
      outDir: path.join(backupRoot, `pre-restore-${stampOf(now)}`),
      version: checked.manifest.version,
      now,
    });
    safetyBackup = result.outDir;
  } catch (error) {
    if (!/数据目录不存在/.test(String(error?.message))) throw error;
    // 全新机器上恢复：没有当前数据可备份，直接建目录。
  }

  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  for (const item of checked.manifest.files) {
    const source = path.join(backupDir, ...item.path.split('/'));
    const destination = path.join(dataDir, ...item.path.split('/'));
    await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    await fs.copyFile(source, destination);
    await fs.chmod(destination, 0o600).catch(() => {});
    if ((await sha256File(destination)) !== item.sha256.toLowerCase()) {
      throw new Error(`恢复后校验失败：${item.path}。当前数据的安全备份在 ${safetyBackup || '（无）'}`);
    }
  }
  return { restored: checked.manifest.files.length, safetyBackup };
}
