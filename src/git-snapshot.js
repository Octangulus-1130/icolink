/**
 * D1 Git 只读快照。
 *
 * 只对运行记录里的 cwd / 工作区做只读采集：固定参数数组、无 shell、超时、
 * 最小环境与有界输出；不执行任何写操作或网络命令。返回内容只含分支名、
 * HEAD sha、脏状态计数与相对运行目录的仓库根（repoRoot：cwd 即仓库根时为
 * `.`，子目录时为 `../…`），不暴露绝对路径或变更文件名。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const GIT_SNAPSHOT_LIMITS = Object.freeze({
  timeoutMs: 4000,
  maxOutputBytes: 64 * 1024,
  maxStatusBytes: 128 * 1024,
  maxBranchChars: 200,
  maxEntries: 5000,
});

const HEX_SHA_RE = /^[0-9a-f]{40}$/i;
const NOT_REPO_RE = /not a git repository/i;

function slashLower(value) {
  const normalized = String(value || '')
    .replace(/\\/g, '/')
    .replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function insideRoot(root, target) {
  const a = slashLower(root);
  const b = slashLower(target);
  if (!b) return false;
  // POSIX 根 `/` 归一化后为空串：只放行位于 `/` 下的绝对路径。
  if (!a) return process.platform !== 'win32' && b.startsWith('/');
  if (a === b) return true;
  return b.startsWith(`${a}/`);
}

function cleanBranch(value) {
  return String(value || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, GIT_SNAPSHOT_LIMITS.maxBranchChars);
}

function degraded(reason, extra = {}) {
  return {
    schema: 1,
    readOnly: true,
    available: false,
    reason,
    isRepo: extra.isRepo === true,
    branch: '',
    head: '',
    shortHead: '',
    detached: false,
    dirty: false,
    changes: {
      total: 0,
      untracked: 0,
      staged: 0,
      unstaged: 0,
      modified: 0,
      deleted: 0,
      renamed: 0,
      conflicted: 0,
      truncated: false,
    },
    repoRoot: '',
  };
}

/**
 * 校验 cwd 在允许根内并做 realpath 复核，拒绝符号链接/Junction 越界。
 * 路径必须先通过词法归属，再通过真实路径归属。
 */
export function resolveAllowedDir(cwd, roots) {
  if (typeof cwd !== 'string' || !cwd.trim()) return { ok: false, reason: 'no_cwd' };
  const list = (Array.isArray(roots) ? roots : [])
    .filter((item) => typeof item === 'string' && item.trim())
    .map((item) => path.resolve(item.trim()));
  if (!list.length) return { ok: false, reason: 'no_roots' };
  const candidate = path.resolve(cwd.trim());
  const lexicallyInside = list.some((root) => insideRoot(root, candidate));
  if (!lexicallyInside) return { ok: false, reason: 'not_allowed' };
  let realDir;
  try {
    realDir = fs.realpathSync.native(candidate);
  } catch (error) {
    return { ok: false, reason: error?.code === 'ENOENT' ? 'missing' : 'not_allowed' };
  }
  let stat;
  try {
    stat = fs.statSync(realDir);
  } catch {
    return { ok: false, reason: 'missing' };
  }
  if (!stat.isDirectory()) return { ok: false, reason: 'not_directory' };
  let realAllowed = false;
  for (const root of list) {
    try {
      const realRoot = fs.realpathSync.native(root);
      if (insideRoot(realRoot, realDir)) {
        realAllowed = true;
        break;
      }
    } catch {
      /* 不存在的允许根跳过：不能因为配置残留把路径判为允许 */
    }
  }
  if (!realAllowed) return { ok: false, reason: 'not_allowed' };
  return { ok: true, dir: realDir };
}

/** 只给 git 子进程最小环境：不透传父进程里的密钥或代理配置。 */
export function buildGitEnv(baseEnv = process.env) {
  const source = baseEnv && typeof baseEnv === 'object' ? baseEnv : {};
  const pick = (key) => (typeof source[key] === 'string' ? source[key] : '');
  const env = {
    PATH: pick('PATH') || pick('Path'),
    SystemRoot: pick('SystemRoot'),
    COMSPEC: pick('COMSPEC'),
    PATHEXT: pick('PATHEXT'),
    HOME: pick('HOME') || pick('USERPROFILE'),
    USERPROFILE: pick('USERPROFILE'),
    TEMP: pick('TEMP'),
    TMP: pick('TMP'),
    LANG: 'C',
    LC_ALL: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  };
  return Object.fromEntries(Object.entries(env).filter(([, value]) => value !== ''));
}

/** 执行一次固定参数的只读 git 命令；无 shell，输出/时长有界。 */
export function runGit(args, options = {}) {
  const {
    cwd,
    timeoutMs = GIT_SNAPSHOT_LIMITS.timeoutMs,
    maxBytes = GIT_SNAPSHOT_LIMITS.maxOutputBytes,
    spawnImpl = spawn,
    baseEnv = process.env,
  } = options;
  return new Promise((resolve) => {
    let child;
    let settled = false;
    let timer = null;
    const stdoutChunks = [];
    const stderrChunks = [];
    let total = 0;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    try {
      child = spawnImpl(
        'git',
        [
          '--no-optional-locks',
          '-c',
          'core.fsmonitor=false',
          '-c',
          'core.untrackedCache=false',
          '-c',
          'gc.auto=0',
          '-c',
          'protocol.allow=never',
          '-C',
          cwd,
          ...args,
        ],
        {
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: buildGitEnv(baseEnv),
          cwd,
        },
      );
    } catch {
      finish({ ok: false, reason: 'git_unavailable', stdout: '', stderr: '', code: null });
      return;
    }
    const onData = (chunks) => (chunk) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      total += buffer.length;
      if (total > maxBytes) {
        try {
          child.kill?.();
        } catch {
          /* 进程已退出 */
        }
        finish({ ok: false, reason: 'output_too_large', stdout: '', stderr: '', code: null });
        return;
      }
      chunks.push(buffer);
    };
    child.stdout?.on('data', onData(stdoutChunks));
    child.stderr?.on('data', onData(stderrChunks));
    child.on?.('error', (error) => {
      finish({
        ok: false,
        reason: error?.code === 'ENOENT' ? 'git_unavailable' : 'error',
        stdout: '',
        stderr: '',
        code: null,
      });
    });
    child.on?.('close', (code) => {
      if (settled) return;
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (code === 0) finish({ ok: true, reason: '', stdout, stderr, code });
      else finish({ ok: false, reason: 'error', stdout, stderr, code });
    });
    timer = setTimeout(
      () => {
        try {
          child.kill?.();
        } catch {
          /* 进程已退出 */
        }
        finish({ ok: false, reason: 'timeout', stdout: '', stderr: '', code: null });
      },
      Math.max(1, Number(timeoutMs) || GIT_SNAPSHOT_LIMITS.timeoutMs),
    );
  });
}

function parseStatus(stdout) {
  const changes = {
    total: 0,
    untracked: 0,
    staged: 0,
    unstaged: 0,
    modified: 0,
    deleted: 0,
    renamed: 0,
    conflicted: 0,
    truncated: false,
  };
  const entries = String(stdout || '').split('\0');
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry || entry.length < 4) continue;
    if (changes.total >= GIT_SNAPSHOT_LIMITS.maxEntries) {
      changes.truncated = true;
      break;
    }
    const xy = entry.slice(0, 2);
    changes.total += 1;
    if (xy === '??') {
      changes.untracked += 1;
      continue;
    }
    if (xy === '!!') continue;
    const x = xy[0];
    const y = xy[1];
    if (x !== ' ' && x !== '?') changes.staged += 1;
    if (y !== ' ' && y !== '?') {
      changes.unstaged += 1;
      changes.modified += 1;
    }
    if (x === 'D' || y === 'D') changes.deleted += 1;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      changes.renamed += 1;
      index += 1;
    }
    if (x === 'U' || y === 'U' || xy === 'AA' || xy === 'DD') changes.conflicted += 1;
  }
  return changes;
}

function gitFailure(result) {
  if (NOT_REPO_RE.test(result?.stderr || '')) return 'not_git';
  if (result?.reason === 'timeout') return 'timeout';
  if (result?.reason === 'output_too_large') return 'output_too_large';
  if (result?.reason === 'git_unavailable') return 'git_unavailable';
  return 'error';
}

/**
 * 采集只读 Git 快照。失败/非 Git/越界均返回 available:false + reason，
 * 不抛异常、不阻断调用方。
 */
export async function collectGitSnapshot({
  cwd,
  roots,
  timeoutMs = GIT_SNAPSHOT_LIMITS.timeoutMs,
  maxOutputBytes = GIT_SNAPSHOT_LIMITS.maxOutputBytes,
  maxStatusBytes = GIT_SNAPSHOT_LIMITS.maxStatusBytes,
  spawnImpl = spawn,
  baseEnv = process.env,
} = {}) {
  const resolved = resolveAllowedDir(cwd, roots);
  if (!resolved.ok) return degraded(resolved.reason);
  const dir = resolved.dir;
  const base = { cwd: dir, timeoutMs, maxBytes: maxOutputBytes, spawnImpl, baseEnv };
  const top = await runGit(['rev-parse', '--show-toplevel'], base);
  if (!top.ok) return degraded(gitFailure(top));

  let realTop;
  try {
    realTop = fs.realpathSync.native(path.resolve(top.stdout.trim()));
  } catch {
    return degraded('error');
  }
  const allowedRoots = (Array.isArray(roots) ? roots : [])
    .map((item) => {
      try {
        return fs.realpathSync.native(path.resolve(String(item)));
      } catch {
        return '';
      }
    })
    .filter(Boolean);
  if (!allowedRoots.some((root) => insideRoot(root, realTop))) {
    return degraded('repo_outside_workspace', { isRepo: true });
  }

  const [headRun, branchRun, statusRun] = await Promise.all([
    runGit(['rev-parse', '--verify', 'HEAD'], base),
    runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], base),
    runGit(['status', '--porcelain=v1', '-z', '--untracked-files=normal'], {
      ...base,
      maxBytes: maxStatusBytes,
    }),
  ]);
  if (statusRun.reason === 'timeout' || statusRun.reason === 'output_too_large') {
    return degraded(statusRun.reason, { isRepo: true });
  }
  if (!statusRun.ok) return degraded(gitFailure(statusRun), { isRepo: true });
  if (headRun.reason === 'timeout' || headRun.reason === 'output_too_large') {
    return degraded(headRun.reason, { isRepo: true });
  }
  if (branchRun.reason === 'timeout' || branchRun.reason === 'output_too_large') {
    return degraded(branchRun.reason, { isRepo: true });
  }

  const headRaw = headRun.ok ? headRun.stdout.trim() : '';
  const head = HEX_SHA_RE.test(headRaw) ? headRaw.toLowerCase() : '';
  const branch = branchRun.ok ? cleanBranch(branchRun.stdout) : '';
  const changes = parseStatus(statusRun.stdout);
  const rel = path.relative(dir, realTop).replace(/\\/g, '/');
  return {
    schema: 1,
    readOnly: true,
    available: true,
    reason: '',
    isRepo: true,
    branch,
    head,
    shortHead: head ? head.slice(0, 7) : '',
    detached: Boolean(head && !branch),
    dirty: changes.total > 0,
    changes,
    repoRoot: rel || '.',
  };
}
