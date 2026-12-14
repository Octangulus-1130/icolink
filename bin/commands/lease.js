/**
 * CLI 侧的租约入口。
 *
 * 所有会写数据目录的子命令都从这里取租约，而不是各写一份「检查名册」的代码：
 * 只有一个入口，才能保证将来新增的命令不会漏登记。取不到租约时打印原因、
 * 置退出码 1、**不执行命令**——拒绝一次命令，比让备份拿到混合快照便宜得多。
 *
 * 备份与恢复不在这里取：`createBackup` / `restoreBackup` 内部持维护租约，
 * 取两次会撞上自己。
 */

import process from 'node:process';
import path from 'node:path';

import { acquireWriteLease } from '../../src/data-lease.js';

/** 数据目录由 store 的落盘文件反推：两者必须同一个目录。 */
function dataDirOf(core) {
  return path.dirname(core.store.file);
}

/**
 * 取写入租约；失败时返回 null（已经打印原因并置了退出码）。
 *
 * @param {{store: {file: string}}} core
 * @param {string} label 名册与错误文案里的角色
 */
export function beginWrite(core, label = 'CLI 命令') {
  try {
    const lease = acquireWriteLease(dataDirOf(core), label);
    // 命令自己会释放；这个钩子兜住 process.exit 与未捕获异常，
    // 别把「进程已经没了」的租约留给下一次运行去清理。
    process.once('exit', lease.release);
    return lease;
  } catch (error) {
    console.error(error?.message || error);
    process.exitCode = 1;
    return null;
  }
}

/**
 * 用写入租约包住一个会写盘的动作。
 *
 * @param {{store: {file: string}}} core
 * @param {string} label
 * @param {(lease: object) => any} task
 */
export async function withWrite(core, label, task) {
  const lease = beginWrite(core, label);
  if (!lease) return undefined;
  try {
    return await task(lease);
  } finally {
    lease.release();
  }
}
