/**
 * 数据目录的「活动进程名册」。
 *
 * 这不是互斥锁：桌面服务端与 MCP 服务可以同时存在，都合法。它解决的是另一个
 * 问题——备份/恢复必须先知道「还有没有人在写这个目录」。
 *
 * - 备份时如果有活进程，逐文件复制得到的是新旧混合的快照；
 * - 恢复时如果有活进程，旧的内存状态会在恢复后继续写盘，把结果覆盖回去。
 *
 * 名册放在数据目录**旁边**（`<dataDir>.active/`），不放进目录内部：
 * 恢复会整体替换数据目录，名册不能跟着被换掉。每个进程一个文件，内容是
 * `{pid, role, startedAt}`；读取时用 PID 存活判断清理崩溃留下的残片。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { pidAlive } from './store.js';

function registryDir(dataDir) {
  return `${path.resolve(dataDir)}.active`;
}

function entryFile(dataDir, pid) {
  return path.join(registryDir(dataDir), `${pid}.json`);
}

function readEntry(file) {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    const pid = Number(raw?.pid);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    return { pid, role: String(raw.role || ''), startedAt: String(raw.startedAt || '') };
  } catch {
    return null;
  }
}

/**
 * 当前仍在使用该数据目录的进程。
 *
 * 死进程留下的文件顺手删掉；读不出内容的文件直接跳过。
 */
export function activeProcesses(dataDir) {
  const dir = registryDir(dataDir);
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const alive = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    const entry = readEntry(file);
    if (!entry) continue;
    if (entry.pid === process.pid) continue;
    if (pidAlive(entry.pid)) {
      alive.push(entry);
      continue;
    }
    try {
      unlinkSync(file);
    } catch {
      /* 别的进程刚好也在清理 */
    }
  }
  return alive;
}

/**
 * 登记当前进程正在使用数据目录。
 *
 * @returns {() => void} 释放函数；进程退出时也应调用（长驻入口会挂到 exit）。
 */
export function registerActiveProcess(dataDir, role) {
  const dir = registryDir(dataDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = entryFile(dataDir, process.pid);
  writeFileSync(
    file,
    `${JSON.stringify({ pid: process.pid, role: String(role || ''), startedAt: new Date().toISOString() })}\n`,
    { encoding: 'utf8', mode: 0o600 },
  );
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      unlinkSync(file);
    } catch {
      /* 已经不在（被当成死进程清理） */
    }
  };
}

/**
 * 备份/恢复前的守卫：有活进程就拒绝。
 *
 * @param {string} dataDir
 * @param {string} action 例如「备份」「恢复」
 */
export function assertDataDirIdle(dataDir, action) {
  const active = activeProcesses(dataDir);
  if (!active.length) return;
  const who = active.map((item) => `${item.role || 'icolink'} (PID ${item.pid})`).join('、');
  throw new Error(
    `检测到 icolink 仍在运行：${who}。请先退出应用与 MCP 服务再${action}，否则数据会被覆盖或写成混合状态。`,
  );
}

/** 测试与诊断：名册目录是否存在（不创建）。 */
export function hasRegistry(dataDir) {
  return existsSync(registryDir(dataDir));
}
