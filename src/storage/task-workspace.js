/**
 * 批次 7 / C2：任务级工作区隔离（opt-in，默认关闭）与确定性合并。
 *
 * 它不是操作系统安全沙箱：只对会写文件的 maker 任务提供独立工作目录
 * `.icolink/tasks/<runId>/<taskId>/`、有界白名单复制、changeSet 与按路径
 * 合并/冲突交人。Agent 进程自身的系统权限仍由 sandbox/权限设置决定。
 *
 * 硬约束（与设计 §C2 一致）：
 * - 所有路径都在授权根真实路径内，每层 lstat + realpath，拒绝符号链接/接合点；
 * - 只做白名单复制，不整树拷贝，不执行任何 git 写命令，不采用 git worktree；
 * - 超限（500 文件 / 64MB）记 skipped，不静默少复制/少扫描；
 * - 不自动删除隔离目录（只清理自己本轮合并用的临时目录）；
 * - 合并只自动应用无重叠且基线哈希未变的路径；冲突写 conflicts 并交人；
 * - 公开记录永远只含相对路径，不含隔离目录绝对路径。
 */

import fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { createHash } from 'node:crypto';
import path from 'node:path';

import { isInsideRoot } from '../security.js';
import {
  WORKSPACE_ISOLATION_MODES,
  DEFAULT_WORKSPACE_ISOLATION,
  isFileWritingMakerTask,
  normalizeWorkspaceIsolation,
} from '../workspace-isolation-policy.js';
import {
  WORKSPACE_GUARD_LIMITS,
  assertSafePath,
  ensureDirInsideRoot,
  isProtectedRelativePath,
  normalizeRelativePath,
  pathKey,
  resolveRealRoot,
  safeCurrentFileHash,
  sha256File,
} from './workspace-guard.js';

export {
  WORKSPACE_ISOLATION_MODES,
  DEFAULT_WORKSPACE_ISOLATION,
  isFileWritingMakerTask,
  normalizeWorkspaceIsolation,
};

export const TASK_WORKSPACE_LIMITS = Object.freeze({
  maxFiles: WORKSPACE_GUARD_LIMITS.maxFiles,
  maxBytes: WORKSPACE_GUARD_LIMITS.maxBytes,
  maxSkipped: WORKSPACE_GUARD_LIMITS.maxSkipped,
  maxChangeSet: 200,
  maxConflicts: 100,
  maxCopied: 100,
  maxApplied: 200,
});

function safeSkipPath(value) {
  if (typeof value !== 'string') return '<invalid>';
  const normalized = normalizeRelativePath(value);
  return normalized || '<unsafe>';
}

function pushSkipped(list, max, pathValue, reason) {
  if (list.length >= max) return;
  list.push({ path: safeSkipPath(pathValue), reason: String(reason || 'skipped').slice(0, 40) });
}

function fingerprintOf(baseHashes) {
  const rows = [...baseHashes.values()].map((item) => `${pathKey(item.path)}\u0000${item.sha256}`).sort();
  return createHash('sha256').update(rows.join('\n')).digest('hex');
}

function workspaceRecordOf(info, limits = TASK_WORKSPACE_LIMITS) {
  return {
    baseFingerprint: info.baseFingerprint,
    copied: info.copied.slice(0, limits.maxCopied),
    skipped: info.skipped.slice(0, limits.maxSkipped),
    changeSet: (info.changeSet || []).slice(0, limits.maxChangeSet),
    mergedAt: info.mergedAt || null,
    mergeInto: 'baseline',
    conflicts: (info.conflicts || []).slice(0, limits.maxConflicts),
    truncated: info.truncated === true,
  };
}

/** 文档化记录格式：供 sanitizers / 测试复用。 */
export function createTaskWorkspaceRecord(info) {
  return workspaceRecordOf(info);
}

/* ── 隔离目录准备 ───────────────────────────────────────── */

export async function prepareTaskWorkspace({ root, runId, taskId, seeds = [], limits = {} }) {
  const caps = { ...TASK_WORKSPACE_LIMITS, ...limits };
  const rootReal = await resolveRealRoot(root);
  if (!/^run_[A-Za-z0-9_-]{4,40}$/.test(String(runId || ''))) {
    throw new Error('任务隔离目录的 runId 不合法');
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(String(taskId || ''))) {
    throw new Error('任务隔离目录的 taskId 不合法');
  }
  const dirRel = `.icolink/tasks/${runId}/${taskId}`;
  const dir = await ensureDirInsideRoot(rootReal, dirRel);
  const dirReal = await fs.realpath(dir);
  if (!isInsideRoot(rootReal, dirReal)) throw new Error('任务隔离目录落到了授权根之外');

  const copied = [];
  const skipped = [];
  const baseHashes = new Map();
  const seen = new Set();
  let bytes = 0;

  for (const seed of Array.isArray(seeds) ? seeds : []) {
    const rawPath = seed && typeof seed === 'object' ? seed.path : seed;
    const normalized = normalizeRelativePath(rawPath);
    if (!normalized) {
      pushSkipped(skipped, caps.maxSkipped, rawPath, 'unsafe_path');
      continue;
    }
    if (isProtectedRelativePath(normalized)) {
      pushSkipped(skipped, caps.maxSkipped, normalized, 'protected');
      continue;
    }
    const key = pathKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);

    const sourceRootInput = seed && typeof seed === 'object' && seed.root ? seed.root : rootReal;
    let sourceRootReal;
    try {
      sourceRootReal = await fs.realpath(path.resolve(String(sourceRootInput)));
    } catch {
      pushSkipped(skipped, caps.maxSkipped, normalized, 'missing');
      continue;
    }
    if (!isInsideRoot(rootReal, sourceRootReal)) {
      pushSkipped(skipped, caps.maxSkipped, normalized, 'outside');
      continue;
    }
    // 种子来源根只能是授权根本身，或上游隔离任务目录 .icolink/tasks/<runId>/<taskId>。
    // 拒绝把 .git / 其它 .icolink 子目录（或其短名/链接别名）当作种子来源绕过路径检查。
    const sameRoot = sourceRootReal.toLowerCase() === rootReal.toLowerCase();
    if (!sameRoot) {
      let sourceRootSafe = null;
      try {
        const relRoot = path.relative(rootReal, sourceRootReal).split(path.sep).join('/');
        if (!/^\.icolink\/tasks\/run_[A-Za-z0-9_-]{4,40}\/[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/i.test(relRoot)) {
          throw taskGuardError('unsafe_path', '种子来源目录不在允许范围内', 'outside');
        }
        const checkedRoot = await assertSafePath(rootReal, relRoot);
        if (!checkedRoot.exists) throw taskGuardError('unsafe_path', '种子来源目录不存在', 'missing');
        const rootInfo = await fs.lstat(checkedRoot.full);
        if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
          throw taskGuardError('unsafe_path', '种子来源目录不合法', 'symlink');
        }
        const realRoot = await fs.realpath(checkedRoot.full);
        if (!isInsideRoot(rootReal, realRoot)) {
          throw taskGuardError('unsafe_path', '种子来源目录越出授权根', 'outside');
        }
        sourceRootSafe = realRoot;
      } catch (error) {
        pushSkipped(skipped, caps.maxSkipped, normalized, error?.reason || 'outside');
        continue;
      }
      if (sourceRootSafe) sourceRootReal = sourceRootSafe;
    }
    let source;
    try {
      source = await assertSafePath(sourceRootReal, normalized);
    } catch (error) {
      pushSkipped(skipped, caps.maxSkipped, normalized, error?.reason || 'unsafe_path');
      continue;
    }
    if (!source.exists) {
      if (seed && typeof seed === 'object' && seed.optional === true) continue;
      pushSkipped(skipped, caps.maxSkipped, normalized, 'missing');
      continue;
    }
    let info;
    try {
      info = await fs.lstat(source.full);
    } catch {
      if (seed && typeof seed === 'object' && seed.optional === true) continue;
      pushSkipped(skipped, caps.maxSkipped, normalized, 'missing');
      continue;
    }
    if (info.isSymbolicLink()) {
      pushSkipped(skipped, caps.maxSkipped, normalized, 'symlink');
      continue;
    }
    if (!info.isFile()) {
      pushSkipped(skipped, caps.maxSkipped, normalized, 'not_file');
      continue;
    }
    if (copied.length >= caps.maxFiles || bytes + info.size > caps.maxBytes) {
      pushSkipped(skipped, caps.maxSkipped, normalized, 'budget');
      continue;
    }
    let sha;
    try {
      sha = await sha256File(source.full);
    } catch {
      pushSkipped(skipped, caps.maxSkipped, normalized, 'unreadable');
      continue;
    }
    let target;
    try {
      target = await assertSafePath(dirReal, normalized);
    } catch (error) {
      pushSkipped(skipped, caps.maxSkipped, normalized, error?.reason || 'unsafe_path');
      continue;
    }
    if (!target.exists) {
      const parentRel = normalized.split('/').slice(0, -1).join('/');
      try {
        if (parentRel) await ensureDirInsideRoot(dirReal, parentRel);
        await fs.copyFile(source.full, target.full);
      } catch {
        pushSkipped(skipped, caps.maxSkipped, normalized, 'copy_failed');
        continue;
      }
    } else {
      try {
        const targetInfo = await fs.lstat(target.full);
        if (!targetInfo.isFile()) {
          pushSkipped(skipped, caps.maxSkipped, normalized, 'not_file');
          continue;
        }
      } catch {
        pushSkipped(skipped, caps.maxSkipped, normalized, 'copy_failed');
        continue;
      }
    }
    bytes += info.size;
    copied.push(normalized);
    baseHashes.set(key, { path: normalized, sha256: sha });
  }

  return {
    dir: dirReal,
    copied,
    skipped,
    baseHashes,
    baseFingerprint: fingerprintOf(baseHashes),
    truncated: false,
  };
}

/* ── 扫描隔离目录生成 changeSet ─────────────────────────── */

function taskGuardError(code, message, reason) {
  const error = new Error(message || code);
  error.code = code;
  if (reason) error.reason = reason;
  return error;
}

/**
 * 解析并校验隔离目录：必须逐层 lstat 无链接/接合点、realpath 在授权根内，
 * 且真实路径等于期望的 `.icolink/tasks/<runId>/<taskId>`（防止扫描前/扫描中被替换）。
 * 兼容旧直接调用（不传 root/runId/taskId 时至少拒绝目录本身是链接）。
 */
async function resolveScanIsolatedDir({
  root = '',
  runId = '',
  taskId = '',
  expectedRelative = '',
  dir = '',
}) {
  if (root && (runId || expectedRelative)) {
    const rootReal = await resolveRealRoot(root);
    const rel = expectedRelative || `.icolink/tasks/${runId}/${taskId}`;
    const normalized = normalizeRelativePath(rel);
    if (!normalized) throw taskGuardError('unsafe_path', '隔离目录相对路径不合法', 'invalid_path');
    const safe = await assertSafePath(rootReal, normalized);
    if (!safe.exists) throw taskGuardError('unsafe_path', '任务隔离目录不存在', 'missing');
    const info = await fs.lstat(safe.full);
    if (info.isSymbolicLink()) throw taskGuardError('unsafe_path', '任务隔离目录是符号链接', 'symlink');
    if (!info.isDirectory()) throw taskGuardError('unsafe_path', '任务隔离目录不是目录', 'not_directory');
    const real = await fs.realpath(safe.full);
    if (!isInsideRoot(rootReal, real)) {
      throw taskGuardError('unsafe_path', '任务隔离目录真实位置越出授权根', 'outside');
    }
    if (dir) {
      const asked = path.resolve(String(dir));
      let askedReal;
      try {
        const askedInfo = await fs.lstat(asked);
        if (askedInfo.isSymbolicLink()) {
          throw taskGuardError('unsafe_path', '任务隔离目录被替换为链接', 'symlink');
        }
        askedReal = await fs.realpath(asked);
      } catch (error) {
        if (error?.code === 'unsafe_path') throw error;
        throw taskGuardError('unsafe_path', '任务隔离目录不可用', 'missing');
      }
      if (askedReal.toLowerCase() !== real.toLowerCase()) {
        throw taskGuardError('unsafe_path', '任务隔离目录路径与期望不一致', 'alias');
      }
    }
    return real;
  }
  const asked = path.resolve(String(dir || '.'));
  let askedInfo;
  try {
    askedInfo = await fs.lstat(asked);
  } catch {
    throw taskGuardError('unsafe_path', '任务隔离目录不可用', 'missing');
  }
  if (askedInfo.isSymbolicLink()) throw taskGuardError('unsafe_path', '任务隔离目录是符号链接', 'symlink');
  if (!askedInfo.isDirectory()) throw taskGuardError('unsafe_path', '任务隔离目录不是目录', 'not_directory');
  return await fs.realpath(asked);
}

export async function scanTaskWorkspace({
  dir,
  baseHashes,
  limits = {},
  root = '',
  runId = '',
  taskId = '',
  expectedRelative = '',
}) {
  const caps = { ...TASK_WORKSPACE_LIMITS, ...limits };
  const skipped = [];
  const files = new Map();
  let bytes = 0;
  let truncated = false;
  let dirCount = 0;

  const dirReal = await resolveScanIsolatedDir({ root, runId, taskId, expectedRelative, dir });
  const walk = async (current, relDir, depth) => {
    if (truncated) return;
    if (depth > WORKSPACE_GUARD_LIMITS.maxDepth) {
      truncated = true;
      pushSkipped(skipped, caps.maxSkipped, relDir || '*', 'depth');
      return;
    }
    dirCount += 1;
    if (dirCount > caps.maxFiles * 4) {
      truncated = true;
      pushSkipped(skipped, caps.maxSkipped, relDir || '*', 'budget');
      return;
    }
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      truncated = true;
      pushSkipped(skipped, caps.maxSkipped, relDir || '*', 'unreadable');
      return;
    }
    for (const entry of entries) {
      if (truncated) return;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const normalized = normalizeRelativePath(rel);
      if (!normalized) {
        pushSkipped(skipped, caps.maxSkipped, '<unsafe>', 'invalid_name');
        continue;
      }
      const full = path.join(current, entry.name);
      let info;
      try {
        info = await fs.lstat(full);
      } catch {
        pushSkipped(skipped, caps.maxSkipped, normalized, 'unreadable');
        continue;
      }
      if (info.isSymbolicLink()) {
        pushSkipped(skipped, caps.maxSkipped, normalized, 'symlink');
        continue;
      }
      if (info.isDirectory()) {
        if (isProtectedRelativePath(normalized)) {
          pushSkipped(skipped, caps.maxSkipped, normalized, 'protected');
          continue;
        }
        let dirEntryReal;
        try {
          dirEntryReal = await fs.realpath(full);
        } catch {
          pushSkipped(skipped, caps.maxSkipped, normalized, 'unreadable');
          continue;
        }
        if (!isInsideRoot(dirReal, dirEntryReal)) {
          pushSkipped(skipped, caps.maxSkipped, normalized, 'outside');
          continue;
        }
        if (path.basename(dirEntryReal).toLowerCase() !== entry.name.toLowerCase()) {
          pushSkipped(skipped, caps.maxSkipped, normalized, 'alias');
          continue;
        }
        await walk(full, normalized, depth + 1);
        continue;
      }
      if (!info.isFile()) {
        pushSkipped(skipped, caps.maxSkipped, normalized, 'not_file');
        continue;
      }
      if (isProtectedRelativePath(normalized)) {
        pushSkipped(skipped, caps.maxSkipped, normalized, 'protected');
        continue;
      }
      if (files.size >= caps.maxFiles || bytes + info.size > caps.maxBytes) {
        truncated = true;
        pushSkipped(skipped, caps.maxSkipped, normalized, 'budget');
        return;
      }
      let real;
      try {
        real = await fs.realpath(full);
      } catch {
        pushSkipped(skipped, caps.maxSkipped, normalized, 'unreadable');
        continue;
      }
      if (!isInsideRoot(dirReal, real)) {
        pushSkipped(skipped, caps.maxSkipped, normalized, 'outside');
        continue;
      }
      if (path.basename(real).toLowerCase() !== entry.name.toLowerCase()) {
        pushSkipped(skipped, caps.maxSkipped, normalized, 'alias');
        continue;
      }
      let sha;
      try {
        sha = await sha256File(full);
      } catch {
        pushSkipped(skipped, caps.maxSkipped, normalized, 'unreadable');
        continue;
      }
      bytes += info.size;
      files.set(pathKey(normalized), { path: normalized, sha256: sha, size: info.size });
    }
  };
  await walk(dirReal, '', 0);

  const base = baseHashes instanceof Map ? baseHashes : new Map();
  const changeSet = [];
  const artifacts = [];
  for (const [key, file] of files) {
    const prev = base.get(key);
    if (!prev) {
      changeSet.push({ path: file.path, op: 'add', sha256: file.sha256, size: file.size });
      artifacts.push(file.path);
    } else if (prev.sha256 !== file.sha256) {
      changeSet.push({ path: file.path, op: 'modify', sha256: file.sha256, size: file.size });
      artifacts.push(file.path);
    }
  }
  if (!truncated) {
    const skippedKeys = new Set(skipped.map((item) => pathKey(item.path)));
    for (const [key, prev] of base) {
      if (files.has(key) || skippedKeys.has(key)) continue;
      changeSet.push({ path: prev.path, op: 'delete', sha256: '', size: 0 });
    }
  }
  changeSet.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const capped = changeSet.slice(0, caps.maxChangeSet);
  if (changeSet.length > caps.maxChangeSet) truncated = true;
  return {
    changeSet: capped,
    artifacts: artifacts.slice(0, caps.maxChangeSet),
    skipped,
    truncated,
  };
}

/* ── 合并事务（同路径/根串行） ───────────────────────────── */

const ROOT_LOCKS = new Map();

const delay = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** 跨进程合并锁：伯克利式 mkdir 互斥，只锁内部 .icolink/tasks/.merge.lock。 */
async function acquireFileLock(rootReal) {
  const tasksDir = await ensureDirInsideRoot(rootReal, '.icolink/tasks');
  const lockDir = path.join(tasksDir, '.merge.lock');
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      await fs.mkdir(lockDir);
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let stale = false;
      try {
        const info = await fs.lstat(lockDir);
        if (info.isSymbolicLink()) {
          throw Object.assign(new Error('合并锁是链接，拒绝使用'), { code: 'unsafe_target' });
        }
        if (Date.now() - info.mtimeMs > 120_000) stale = true;
      } catch (statError) {
        if (statError?.code === 'ENOENT') continue;
        if (statError?.code === 'unsafe_target') throw statError;
      }
      if (stale) {
        try {
          await fs.rm(lockDir, { recursive: true, force: false });
        } catch {
          /* 另一个进程可能刚好释放 */
        }
        continue;
      }
      if (Date.now() > deadline) {
        throw Object.assign(new Error('另一个进程正在合并同一工作区'), { code: 'merge_busy' });
      }
      await delay(25);
    }
  }
  return async () => {
    try {
      await fs.rmdir(lockDir);
    } catch {
      /* 释放失败不影响已完成合并；锁会在过期后被清理 */
    }
  };
}

async function withRootLock(rootReal, fn) {
  const previous = ROOT_LOCKS.get(rootReal) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => gate);
  ROOT_LOCKS.set(rootReal, chained);
  await previous;
  let releaseFile = null;
  try {
    releaseFile = await acquireFileLock(rootReal);
    return await fn();
  } finally {
    if (releaseFile) await releaseFile();
    release();
    if (ROOT_LOCKS.get(rootReal) === chained) ROOT_LOCKS.delete(rootReal);
  }
}

function conflictEntry({
  path: rel,
  taskId,
  otherTaskId = '',
  reason,
  baseSha256 = '',
  taskSha256 = '',
  otherSha256 = '',
  currentSha256 = '',
  rollbackErrors = [],
}) {
  const trimHash = (value) => (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : '');
  const safeRollback = Array.isArray(rollbackErrors)
    ? rollbackErrors.slice(0, 20).map((item) => ({
        path: safeSkipPath(typeof item === 'string' ? item : item?.path),
        reason: String(item?.reason || 'restore_failed').slice(0, 40),
      }))
    : [];
  return {
    path: rel,
    taskId: String(taskId || '').slice(0, 40),
    ...(otherTaskId ? { otherTaskId: String(otherTaskId).slice(0, 40) } : {}),
    reason: String(reason || 'conflict').slice(0, 40),
    baseSha256: trimHash(baseSha256),
    taskSha256: trimHash(taskSha256),
    ...(otherSha256 ? { otherSha256: trimHash(otherSha256) } : {}),
    currentSha256: trimHash(currentSha256),
    ...(safeRollback.length ? { rollbackErrors: safeRollback } : {}),
    resolved: false,
  };
}

export async function applyTaskEntriesTransactional({
  rootReal,
  sourceDirReal,
  runId,
  taskId,
  entries,
  baseHashes,
  caps,
  ops = {},
}) {
  const rename = typeof ops.rename === 'function' ? ops.rename : fs.rename;
  const rm = typeof ops.rm === 'function' ? ops.rm : fs.rm;
  const applied = [];
  const conflicts = [];
  const rollbackErrors = [];
  let keepTemp = false;
  const tempRel = `.icolink/tmp/merge-${runId}-${taskId}-${randomBytes(4).toString('hex')}`;
  let tempDir = '';
  try {
    tempDir = await ensureDirInsideRoot(rootReal, tempRel);
    const staged = [];
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      const rel = normalizeRelativePath(entry.path);
      if (!rel || isProtectedRelativePath(rel)) {
        conflicts.push(conflictEntry({ path: safeSkipPath(entry.path), taskId, reason: 'unsafe_path' }));
        continue;
      }
      const key = pathKey(rel);
      if (entry.op === 'delete') {
        staged.push({ entry, rel, index, tempFile: '', target: '' });
        continue;
      }
      let source;
      try {
        source = await assertSafePath(sourceDirReal, rel);
      } catch (error) {
        conflicts.push(
          conflictEntry({
            path: rel,
            taskId,
            reason: error?.reason === 'symlink' ? 'unsafe_path' : 'source_missing',
            baseSha256: baseHashes.get(key)?.sha256 || '',
            taskSha256: entry.sha256,
          }),
        );
        continue;
      }
      if (!source.exists) {
        conflicts.push(
          conflictEntry({
            path: rel,
            taskId,
            reason: 'source_missing',
            baseSha256: baseHashes.get(key)?.sha256 || '',
            taskSha256: entry.sha256,
          }),
        );
        continue;
      }
      let sha;
      try {
        sha = await sha256File(source.full);
      } catch {
        sha = '';
      }
      if (sha !== entry.sha256) {
        conflicts.push(
          conflictEntry({
            path: rel,
            taskId,
            reason: 'source_changed',
            baseSha256: baseHashes.get(key)?.sha256 || '',
            taskSha256: entry.sha256,
          }),
        );
        continue;
      }
      const tempFile = path.join(tempDir, `stage-${index}`);
      try {
        await fs.copyFile(source.full, tempFile);
      } catch {
        conflicts.push(
          conflictEntry({
            path: rel,
            taskId,
            reason: 'merge_failed',
            baseSha256: baseHashes.get(key)?.sha256 || '',
            taskSha256: entry.sha256,
          }),
        );
        continue;
      }
      staged.push({ entry, rel, index, tempFile, target: '' });
    }

    const committed = [];
    try {
      for (const stage of staged) {
        const rel = stage.rel;
        const parentRel = rel.split('/').slice(0, -1).join('/');
        if (parentRel) await ensureDirInsideRoot(rootReal, parentRel);
        const target = await assertSafePath(rootReal, rel);
        const backup = path.join(tempDir, `backup-${stage.index}`);
        let hadExisting = false;
        if (target.exists) {
          const info = await fs.lstat(target.full);
          if (info.isSymbolicLink() || !info.isFile()) {
            throw Object.assign(new Error('目标不是普通文件'), { reason: 'unsafe_target' });
          }
          await rename(target.full, backup);
          hadExisting = true;
        }
        if (stage.entry.op === 'delete') {
          committed.push({ ...stage, full: target.full, backup, hadExisting });
          continue;
        }
        try {
          await rename(stage.tempFile, target.full);
        } catch (error) {
          // 这个文件的目标已被挪到 backup，但新文件没换上去：先恢复它，再由外层回滚之前已提交的项。
          if (hadExisting) {
            try {
              await rename(backup, target.full);
            } catch (restoreError) {
              rollbackErrors.push({
                path: rel,
                reason: String(restoreError?.code || restoreError?.message || 'restore_failed').slice(0, 40),
              });
              keepTemp = true;
            }
          }
          throw error;
        }
        committed.push({ ...stage, full: target.full, backup, hadExisting });
      }
    } catch (error) {
      for (const item of [...committed].reverse()) {
        try {
          if (item.entry.op === 'delete') {
            if (item.hadExisting) await rename(item.backup, item.full);
            continue;
          }
          if (item.hadExisting) {
            await rm(item.full, { force: true });
            await rename(item.backup, item.full);
          } else {
            await rm(item.full, { force: true });
          }
        } catch (rollbackError) {
          // 回滚失败必须如实上报；保留内部临时目录里的备份，避免掩盖基线可能未恢复的状态。
          rollbackErrors.push({
            path: item.rel,
            reason: String(rollbackError?.code || rollbackError?.message || 'rollback_failed').slice(0, 40),
          });
          keepTemp = true;
        }
      }
      const failureReason = rollbackErrors.length ? 'merge_rollback_failed' : error?.reason || 'merge_failed';
      for (const stage of staged) {
        conflicts.push(
          conflictEntry({
            path: stage.rel,
            taskId,
            reason: failureReason,
            baseSha256: baseHashes.get(pathKey(stage.rel))?.sha256 || '',
            taskSha256: stage.entry.sha256,
            currentSha256: '',
            rollbackErrors,
          }),
        );
      }
      return {
        applied: [],
        conflicts: conflicts.slice(0, caps.maxConflicts),
        rollbackErrors: rollbackErrors.slice(0, 20),
      };
    }

    for (const stage of committed) {
      applied.push({
        path: stage.rel,
        taskId,
        op: stage.entry.op,
        sha256: stage.entry.op === 'delete' ? '' : stage.entry.sha256,
      });
    }
    return {
      applied: applied.slice(0, caps.maxApplied),
      conflicts: conflicts.slice(0, caps.maxConflicts),
      rollbackErrors: [],
    };
  } catch {
    for (const entry of entries) {
      const rel = normalizeRelativePath(entry.path);
      if (!rel || isProtectedRelativePath(rel)) continue;
      conflicts.push(
        conflictEntry({
          path: rel,
          taskId,
          reason: rollbackErrors.length ? 'merge_rollback_failed' : 'merge_failed',
          baseSha256: baseHashes.get(pathKey(rel))?.sha256 || '',
          taskSha256: entry.sha256,
          rollbackErrors,
        }),
      );
    }
    return {
      applied: [],
      conflicts: conflicts.slice(0, caps.maxConflicts),
      rollbackErrors: rollbackErrors.slice(0, 20),
    };
  } finally {
    if (tempDir && !keepTemp) {
      const relTemp = path.relative(rootReal, tempDir).split(path.sep).join('/');
      if (relTemp.startsWith('.icolink/tmp/merge-')) {
        try {
          await fs.rm(tempDir, { recursive: true, force: true });
        } catch {
          /* 临时目录清理失败不影响结果；不碰任何隔离目录 */
        }
      }
    }
  }
}

/**
 * 合并一组任务：只自动应用无重叠路径；基线哈希变了或同路径被多个任务写 -> 冲突交人。
 * 传进来的 task 需带 status/id 等运行时字段；workspace 会原地更新为公开安全形状。
 */
export async function mergeWorkspaceTasks({
  root,
  runId,
  tasks = [],
  infos = new Map(),
  limits = {},
  onReport = null,
  ops = {},
}) {
  const caps = { ...TASK_WORKSPACE_LIMITS, ...limits };
  const rootReal = await resolveRealRoot(root);
  const list = (Array.isArray(tasks) ? tasks : []).filter((task) => task && typeof task.id === 'string');
  const report = { applied: [], conflicts: [], needsHuman: false, decisions: [] };
  return mergeWithInfos({ rootReal, runId, list, caps, infos, onReport, report, ops });
}

async function mergeWithInfos({ rootReal, runId, list, caps, infos, onReport, report, ops = {} }) {
  const mergeable = [];
  for (const task of list) {
    const info = infos.get(task.id);
    if (!info) continue;
    if (
      task.status === 'COMPLETED' &&
      task.skipped !== true &&
      Array.isArray(info.changeSet) &&
      info.changeSet.length
    ) {
      mergeable.push({ task, info });
    } else {
      task.workspace = workspaceRecordOf(info, caps);
    }
  }

  const claims = new Map();
  for (const { task, info } of mergeable) {
    for (const entry of info.changeSet) {
      const rel = normalizeRelativePath(entry.path);
      if (!rel || isProtectedRelativePath(rel)) continue;
      const key = pathKey(rel);
      const bucket = claims.get(key) || [];
      if (!bucket.some((item) => item.taskId === task.id)) bucket.push({ taskId: task.id, entry });
      claims.set(key, bucket);
    }
  }

  const nowIso = () => new Date().toISOString();
  await withRootLock(rootReal, async () => {
    for (const { task, info } of mergeable) {
      const conflicts = [];
      const applicable = [];
      for (const entry of info.changeSet) {
        const rel = normalizeRelativePath(entry.path);
        if (!rel || isProtectedRelativePath(rel)) {
          conflicts.push(
            conflictEntry({
              path: safeSkipPath(entry.path),
              taskId: task.id,
              reason: 'unsafe_path',
              taskSha256: entry.sha256,
            }),
          );
          continue;
        }
        const key = pathKey(rel);
        const bucket = claims.get(key) || [];
        const others = bucket.filter((item) => item.taskId !== task.id);
        if (others.length) {
          const current = await safeCurrentFileHash(rootReal, rel);
          conflicts.push(
            conflictEntry({
              path: rel,
              taskId: task.id,
              otherTaskId: others[0].taskId,
              reason: 'overlap',
              baseSha256: info.baseHashes.get(key)?.sha256 || '',
              taskSha256: entry.sha256,
              otherSha256: others[0].entry?.sha256 || '',
              currentSha256: current.safe ? current.sha256 : '',
            }),
          );
          continue;
        }
        const current = await safeCurrentFileHash(rootReal, rel);
        if (!current.safe) {
          conflicts.push(
            conflictEntry({
              path: rel,
              taskId: task.id,
              reason: 'unsafe_target',
              baseSha256: info.baseHashes.get(key)?.sha256 || '',
              taskSha256: entry.sha256,
            }),
          );
          continue;
        }
        const base = info.baseHashes.get(key)?.sha256 || '';
        if (entry.op === 'add') {
          if (current.exists) {
            conflicts.push(
              conflictEntry({
                path: rel,
                taskId: task.id,
                reason: 'base_changed',
                baseSha256: '',
                taskSha256: entry.sha256,
                currentSha256: current.sha256,
              }),
            );
            continue;
          }
        } else if (entry.op === 'modify' || entry.op === 'delete') {
          if (!base || !current.exists || current.sha256 !== base) {
            conflicts.push(
              conflictEntry({
                path: rel,
                taskId: task.id,
                reason: 'base_changed',
                baseSha256: base,
                taskSha256: entry.sha256,
                currentSha256: current.sha256,
              }),
            );
            continue;
          }
        } else {
          conflicts.push(
            conflictEntry({
              path: rel,
              taskId: task.id,
              reason: 'unsafe_path',
              baseSha256: base,
              taskSha256: entry.sha256,
            }),
          );
          continue;
        }
        applicable.push(entry);
      }

      let applied = [];
      let validatedSourceDir = '';
      if (applicable.length) {
        // 合并前再按同一守卫验证隔离目录本身（逐层无链接/短名，真实路径在根内且与任务目录一致）。
        let sourceError = null;
        try {
          const relTaskDir = `.icolink/tasks/${runId}/${task.id}`;
          const taskDir = await assertSafePath(rootReal, relTaskDir);
          if (!taskDir.exists) {
            throw taskGuardError('unsafe_path', '任务隔离目录不存在', 'source_missing');
          }
          const taskDirInfo = await fs.lstat(taskDir.full);
          if (taskDirInfo.isSymbolicLink() || !taskDirInfo.isDirectory()) {
            throw taskGuardError('unsafe_path', '任务隔离目录被替换为链接或非目录', 'symlink');
          }
          const real = await fs.realpath(taskDir.full);
          if (!isInsideRoot(rootReal, real)) {
            throw taskGuardError('unsafe_path', '任务隔离目录越出授权根', 'outside');
          }
          if (real.toLowerCase() !== path.resolve(String(info.dir)).toLowerCase()) {
            throw taskGuardError('unsafe_path', '任务隔离目录与预期不一致', 'alias');
          }
          validatedSourceDir = real;
        } catch (error) {
          sourceError = error;
        }
        if (sourceError) {
          const reason = sourceError?.reason === 'source_missing' ? 'source_missing' : 'unsafe_path';
          for (const entry of applicable) {
            const rel = normalizeRelativePath(entry.path);
            if (!rel) continue;
            conflicts.push(
              conflictEntry({
                path: rel,
                taskId: task.id,
                reason,
                baseSha256: info.baseHashes.get(pathKey(rel))?.sha256 || '',
                taskSha256: entry.sha256,
              }),
            );
          }
          applicable.length = 0;
        }
      }
      if (applicable.length && validatedSourceDir) {
        const outcome = await applyTaskEntriesTransactional({
          rootReal,
          sourceDirReal: validatedSourceDir,
          runId,
          taskId: task.id,
          entries: applicable,
          baseHashes: info.baseHashes,
          caps,
          ops,
        });
        applied = outcome.applied;
        conflicts.push(...outcome.conflicts);
      }
      const mergedAt = info.changeSet.length ? nowIso() : null;
      info.mergedAt = mergedAt;
      info.conflicts = conflicts.slice(0, caps.maxConflicts);
      if (conflicts.length) task.needsHuman = true;
      task.workspace = workspaceRecordOf(info, caps);
      report.applied.push(...applied);
      report.conflicts.push(...info.conflicts);
    }
  });

  report.applied = report.applied.slice(0, caps.maxApplied);
  report.conflicts = report.conflicts.slice(0, caps.maxConflicts);
  report.needsHuman = report.conflicts.some((item) => item.resolved !== true);
  if (typeof onReport === 'function') {
    try {
      onReport({ ...report, applied: [...report.applied], conflicts: [...report.conflicts] });
    } catch {
      /* 落库回调失败不影响已完成合并的事实；调用方另行记录 */
    }
  }
  return report;
}

/* ── 管理器：在编排层持有任务级内部目录与 run 合并报告 ──── */

export class TaskWorkspaceManager {
  constructor({ root, runId, limits = {}, onReport = null }) {
    this.root = path.resolve(String(root || '.'));
    this.runId = runId;
    this.limits = { ...TASK_WORKSPACE_LIMITS, ...limits };
    this.onReport = onReport;
    this.rootReal = null;
    this.tasks = new Map();
    this.report = { applied: [], conflicts: [], needsHuman: false, decisions: [] };
  }

  async #ensureRoot() {
    if (!this.rootReal) this.rootReal = await resolveRealRoot(this.root);
    return this.rootReal;
  }

  async prepare(taskId, seeds = []) {
    const existing = this.tasks.get(taskId);
    if (existing) return existing;
    const rootReal = await this.#ensureRoot();
    const prepared = await prepareTaskWorkspace({
      root: rootReal,
      runId: this.runId,
      taskId,
      seeds,
      limits: this.limits,
    });
    const info = {
      taskId,
      ...prepared,
      changeSet: [],
      mergedAt: null,
      conflicts: [],
      truncated: false,
    };
    this.tasks.set(taskId, info);
    return info;
  }

  get(taskId) {
    return this.tasks.get(taskId) || null;
  }

  workspaceOf(taskId) {
    const info = this.tasks.get(taskId);
    return info ? workspaceRecordOf(info, this.limits) : null;
  }

  async scan(taskId) {
    const info = this.tasks.get(taskId);
    if (!info) return null;
    const rootReal = await this.#ensureRoot();
    let result;
    try {
      result = await scanTaskWorkspace({
        dir: info.dir,
        baseHashes: info.baseHashes,
        limits: this.limits,
        root: rootReal,
        runId: this.runId,
        taskId,
      });
    } catch (error) {
      info.changeSet = [];
      info.mergedAt = null;
      info.truncated = true;
      info.skipped = [
        ...info.skipped,
        {
          path: '<unsafe>',
          reason: String(error?.reason || 'unsafe_isolation_dir').slice(0, 40),
        },
      ].slice(0, this.limits.maxSkipped);
      throw error;
    }
    info.changeSet = result.changeSet;
    info.skipped = [...info.skipped, ...result.skipped].slice(0, this.limits.maxSkipped);
    info.truncated = info.truncated === true || result.truncated === true;
    return { info, ...result };
  }

  isolatedDirFor(taskId) {
    const info = this.tasks.get(taskId);
    return info?.dir || '';
  }

  firstIsolatedDir() {
    for (const info of this.tasks.values()) {
      if (info?.dir) return info.dir;
    }
    return '';
  }

  async mergeAll(tasks) {
    const rootReal = await this.#ensureRoot();
    const infos = new Map();
    for (const [id, info] of this.tasks) infos.set(id, info);
    this.report = await mergeWithInfos({
      rootReal,
      runId: this.runId,
      list: Array.isArray(tasks) ? tasks : [],
      caps: this.limits,
      infos,
      onReport: (snapshot) => {
        this.report = snapshot;
        if (typeof this.onReport === 'function') this.onReport(snapshot);
      },
      report: this.report,
    });
    for (const task of Array.isArray(tasks) ? tasks : []) {
      if (!task || typeof task.id !== 'string') continue;
      const info = this.tasks.get(task.id);
      if (info) task.workspace = workspaceRecordOf(info, this.limits);
    }
    return this.report;
  }
}

/* ── 人工冲突决定（接受任务侧时安全写回） ───────────────── */

/**
 * 人工决定采用任务侧结果：严格校验根内、每层无链接、任务侧哈希匹配且目标
 * 自冲突记录以来未被再次改动，然后用临时文件+rename 原子写回。
 */
export async function applyAcceptTaskConflict({ root, runId, taskId, path: rawPath, conflict }) {
  const rel = normalizeRelativePath(rawPath);
  if (!rel) {
    const error = new Error('冲突路径不合法');
    error.code = 'unsafe_path';
    throw error;
  }
  if (isProtectedRelativePath(rel)) {
    const error = new Error('不允许写回受保护目录');
    error.code = 'unsafe_path';
    throw error;
  }
  if (!/^run_[A-Za-z0-9_-]{4,40}$/.test(String(runId || ''))) {
    const error = new Error('运行 id 不合法');
    error.code = 'unsafe_path';
    throw error;
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(String(taskId || ''))) {
    const error = new Error('任务 id 不合法');
    error.code = 'unsafe_path';
    throw error;
  }
  if (
    !conflict ||
    typeof conflict !== 'object' ||
    !/^[a-f0-9]{64}$/.test(String(conflict.taskSha256 || ''))
  ) {
    const error = new Error('冲突记录缺少可校验的任务侧哈希');
    error.code = 'conflict_unresolvable';
    throw error;
  }
  const rootReal = await resolveRealRoot(root);
  const taskDirSafe = await assertSafePath(rootReal, `.icolink/tasks/${runId}/${taskId}`);
  if (!taskDirSafe.exists) {
    const error = new Error('隔离目录不存在或已不可用');
    error.code = 'conflict_source_missing';
    throw error;
  }
  const taskDirInfo = await fs.lstat(taskDirSafe.full);
  if (taskDirInfo.isSymbolicLink() || !taskDirInfo.isDirectory()) {
    const error = new Error('隔离目录不合法');
    error.code = 'unsafe_path';
    throw error;
  }
  const taskDirReal = await fs.realpath(taskDirSafe.full);
  if (!isInsideRoot(rootReal, taskDirReal)) {
    const error = new Error('隔离目录越出授权根');
    error.code = 'unsafe_path';
    throw error;
  }
  const source = await assertSafePath(taskDirReal, rel);
  if (!source.exists) {
    const error = new Error('任务侧文件已不存在');
    error.code = 'conflict_source_missing';
    throw error;
  }
  const sourceInfo = await fs.lstat(source.full);
  if (sourceInfo.isSymbolicLink() || !sourceInfo.isFile()) {
    const error = new Error('任务侧文件不是普通文件');
    error.code = 'unsafe_path';
    throw error;
  }
  const sourceSha = await sha256File(source.full);
  if (sourceSha !== conflict.taskSha256) {
    const error = new Error('任务侧文件哈希与冲突记录不一致');
    error.code = 'conflict_source_changed';
    throw error;
  }
  const current = await safeCurrentFileHash(rootReal, rel);
  if (!current.safe) {
    const error = new Error('目标路径不安全或含链接');
    error.code = 'unsafe_target';
    throw error;
  }
  const expectedCurrent = typeof conflict.currentSha256 === 'string' ? conflict.currentSha256 : '';
  if ((current.exists ? current.sha256 : '') !== expectedCurrent) {
    const error = new Error('目标文件在冲突记录后已被修改，请重新检查');
    error.code = 'target_changed';
    throw error;
  }

  const tempRel = `.icolink/tmp/conflict-${runId}-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
  const tempDir = await ensureDirInsideRoot(rootReal, tempRel);
  const tempFile = path.join(tempDir, 'content');
  const backup = path.join(tempDir, 'backup');
  try {
    await fs.copyFile(source.full, tempFile);
    const stagedSha = await sha256File(tempFile);
    if (stagedSha !== conflict.taskSha256) {
      const error = new Error('临时副本校验失败');
      error.code = 'conflict_source_changed';
      throw error;
    }
    const parentRel = rel.split('/').slice(0, -1).join('/');
    if (parentRel) await ensureDirInsideRoot(rootReal, parentRel);
    const target = await assertSafePath(rootReal, rel);
    if (target.exists) {
      const info = await fs.lstat(target.full);
      if (info.isSymbolicLink() || !info.isFile()) {
        const error = new Error('目标不是普通文件');
        error.code = 'unsafe_target';
        throw error;
      }
      await fs.rename(target.full, backup);
      try {
        await fs.rename(tempFile, target.full);
      } catch (error) {
        await fs.rename(backup, target.full).catch(() => {});
        throw error;
      }
    } else {
      await fs.rename(tempFile, target.full);
    }
    return { applied: true, sha256: conflict.taskSha256 };
  } finally {
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch {
      /* 临时目录清理失败不影响决定本身 */
    }
  }
}
