/**
 * 触发器里的「盯一个路径」（A-405）。
 *
 * 为什么需要单独一层：Node 的 `fs.watch(dir, { recursive: true })` 只在 macOS
 * 与 Windows 上可用，**Linux 会同步抛出 ERR_FEATURE_UNAVAILABLE_ON_PLATFORM**。
 * 而「盯一个目录」在用户心里默认就是递归的——不递归的话，`watch .` 只能看到
 * 根目录里新出现的文件，改 `src/a.js` 一条都不会触发。之前 README 把这条写成
 * 「边界」，其实它是产品缺口。
 *
 * 做法：优先用平台原生递归；不可用时回退到「逐子目录挂监听」，并带两条边界
 * （深度、目录数），截断时显式回调 `onSkip`——不静默少监听。
 *
 * 三个刻意的取舍：
 * - **不跟随符号链接目录**：`readdir` 拿到的 dirent 对链接报告的是链接本身，
 *   `isDirectory()` 为 false，正好天然跳过；跟随会让监听跑到工作区外。
 * - 上限只影响**监听范围**，不影响触发后的权限判定——那些仍然走 authorizeCwd。
 * - `persistent: false`：监听是后台能力，不该拖住进程退出。
 */

import fs from 'node:fs';
import path from 'node:path';

/** 回退实现的边界。512 个目录已经覆盖正常项目；再大就该显式避开 node_modules。 */
export const WATCH_LIMITS = Object.freeze({
  maxDepth: 8,
  maxDirs: 512,
});

/**
 * 建一个监听。
 *
 * @param {string} target 文件或目录（绝对路径）
 * @param {{onFile?: (relative: string) => void, onSkip?: (info: {reason: string}) => void,
 *   recursive?: boolean, limits?: object}} options
 * @returns {{close: () => void, kind: 'file'|'native'|'manual'|'flat', dirs: number, truncated: boolean}}
 */
export function createPathWatcher(
  target,
  {
    onFile = null,
    onSkip = null,
    onError = null,
    // 默认递归：用户写的 `watch .` 期待的是整棵树。要旧行为可以显式设 false。
    recursive = true,
    limits = {},
  } = {},
) {
  const caps = { ...WATCH_LIMITS, ...limits };
  const info = fs.lstatSync(target);

  /** 监听器的运行时错误往上报（磁盘被拔、inotify 上限用尽都会走到这里）。 */
  const bindError = (watcher) => {
    watcher.on?.('error', (error) => {
      if (typeof onError !== 'function') return;
      try {
        onError(error);
      } catch {
        /* 上报失败不再抛 */
      }
    });
    return watcher;
  };

  const emit = (relative) => {
    if (typeof onFile !== 'function') return;
    try {
      onFile(String(relative || ''));
    } catch {
      /* 回调自己的异常不该把监听打挂 */
    }
  };

  // 目标本身是文件。
  //
  // 不直接盯这个文件，而是盯**父目录**再按文件名过滤，两个理由：
  // 1. macOS 上文件级 `fs.watch` 不可靠（FSEvents 以目录为单位，单个文件经常
  //   收不到事件）——CI 的 macOS 作业就是这么红过一次；
  // 2. 编辑器保存常用「写临时文件 + rename 覆盖」，inode 会变；盯着旧文件节点
  //    的监听器在第一次保存之后就失效了，而用户还以为它一直在盯。
  // 盯目录没有这两个问题：rename 落在同一个目录里，事件一定到。
  if (!info.isDirectory()) {
    const dir = path.dirname(target);
    const base = path.basename(target);
    const watcher = bindError(
      fs.watch(dir, { persistent: false }, (event, filename) => {
        const name = String(filename || '');
        // 名字为空（部分平台不报）时按「可能就是它」放行：宁可多触发一次，
        // 也不要在不报文件名的平台上永远不触发。
        if (name && name !== base) return;
        emit(name || base);
      }),
    );
    return {
      close: () => {
        try {
          watcher.close();
        } catch {
          /* 已关闭 */
        }
      },
      kind: 'file',
      dirs: 1,
      truncated: false,
    };
  }

  // 只要根目录：不递归，一个 watcher 就够。
  if (recursive === false) {
    const watcher = bindError(
      fs.watch(target, { persistent: false }, (event, filename) => emit(String(filename || ''))),
    );
    return {
      close: () => {
        try {
          watcher.close();
        } catch {
          /* 已关闭 */
        }
      },
      kind: 'flat',
      dirs: 1,
      truncated: false,
    };
  }

  // 平台原生递归：macOS / Windows。
  try {
    const watcher = bindError(
      fs.watch(target, { persistent: false, recursive: true }, (event, filename) =>
        emit(String(filename || '')),
      ),
    );
    return {
      close: () => {
        try {
          watcher.close();
        } catch {
          /* 已关闭 */
        }
      },
      kind: 'native',
      dirs: 1,
      truncated: false,
    };
  } catch (error) {
    const code = error?.code || '';
    // 只有「平台不支持」才回退；权限之类的错误必须原样抛给调用方。
    if (code !== 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' && code !== 'ERR_INVALID_ARG_VALUE') throw error;
  }

  // 平台不认识 recursive：走逐目录回退。
  return createManualWatcher(target, { onFile, onSkip, onError, limits: caps });
}

/**
 * 回退实现：逐个真实子目录挂监听，新目录出现时补挂。
 *
 * 导出它是为了让 Linux 上真正跑的那条路径也能在 Windows/macOS 上被测到——
 * 只在 CI 的 Linux 作业里覆盖，等于本地改坏了也不知道。
 */
export function createManualWatcher(
  target,
  { onFile = null, onSkip = null, onError = null, limits = {} } = {},
) {
  const caps = { ...WATCH_LIMITS, ...limits };
  const emit = (relative) => {
    if (typeof onFile !== 'function') return;
    try {
      onFile(String(relative || ''));
    } catch {
      /* 回调自己的异常不该把监听打挂 */
    }
  };
  const report = (error) => {
    if (typeof onError !== 'function') return;
    try {
      onError(error);
    } catch {
      /* 上报失败不再抛 */
    }
  };

  const dirs = new Map();
  let truncated = false;

  const addDir = (dir, depth) => {
    if (dirs.has(dir)) return;
    if (dirs.size >= caps.maxDirs) {
      truncated = true;
      return;
    }
    let watcher;
    try {
      watcher = fs.watch(dir, { persistent: false }, (event, filename) => {
        const name = String(filename || '');
        emit(name ? path.relative(target, path.join(dir, name)) : '');
        // 新建的子目录要补挂监听，否则「刚建一个目录再往里写」会漏。
        if (!name) return;
        const child = path.join(dir, name);
        try {
          if (fs.lstatSync(child).isDirectory()) addDir(child, depth + 1);
        } catch {
          /* 事件到的时候又没了：正常，忽略 */
        }
      });
    } catch (error) {
      // 单个子目录不可读（权限）不该让整条监听失败：跳过它，其余照常。
      report(error);
      return;
    }
    watcher.on?.('error', report);
    dirs.set(dir, watcher);

    if (depth >= caps.maxDepth) {
      truncated = true;
      return;
    }
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      report(error);
      return;
    }
    for (const entry of entries) {
      // 只收真实目录：dirent 对符号链接报告的是链接本身，isDirectory() 为 false。
      if (!entry.isDirectory()) continue;
      addDir(path.join(dir, entry.name), depth + 1);
    }
  };

  addDir(target, 0);
  if (truncated && typeof onSkip === 'function') {
    try {
      const detail = {
        dirs: dirs.size,
        maxDirs: caps.maxDirs,
        maxDepth: caps.maxDepth,
      };
      onSkip({
        reason: `目录过多或层级过深，只监听了前 ${dirs.size} 个目录（上限 ${caps.maxDirs} 个 / 深度 ${caps.maxDepth}）`,
        code: 'watch_truncated',
        params: detail,
      });
    } catch {
      /* 同上 */
    }
  }

  return {
    close: () => {
      for (const watcher of dirs.values()) {
        try {
          watcher.close();
        } catch {
          /* 已关闭 */
        }
      }
      dirs.clear();
    },
    kind: 'manual',
    dirs: dirs.size,
    truncated,
  };
}
