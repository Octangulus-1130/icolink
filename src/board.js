import path from 'node:path';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { HOME_DATA_DIR, redact } from './util.js';
import { isInsideRoot } from './security.js';
import { scheduleAclPin } from './acl.js';

const BOARD_ROOT = path.join(HOME_DATA_DIR, 'board');
const PER_FILE_LIMIT = 2_000_000;
const FLUSH_MS = 180;
const RENDER_MS = 500;
// 黑板保留最近 20 次；知识条目持久化保留最近 200 次（见 knowledge-store.js）。
// 两者不同步是为了控制体积：黑板按参与者保存完整流式输出，单次可到数 MB。
export const BOARD_KEEP_RUNS = 20;
const KEEP_RUNS = BOARD_KEEP_RUNS;
const SAFE_RUN_ID = /^run_[A-Za-z0-9_-]{4,40}$/;
// index.json 只是索引：正常只有几 KB，给到 1 MB 已经非常宽松。
const INDEX_LIMIT = 1_000_000;
// 与 store 的 sanitize（harnessId.slice(0, 40)）同口径：黑板快照里的 harnessId
// 只认有长度上限的字符串，避免旧索引或调用方把对象/超长串原样带进接口。
const HARNESS_ID_LIMIT = 40;
// POSIX 上让 open 直接拒绝跟随链接；Windows 没有这个语义，取到 0 就退回
// 「先 lstat 再 open」——窗口更窄，但不宣称已经消除。
const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/** 黑板里的非法文件：带上 code，调用方据此给出明确提示而不是当成空内容。 */
function boardFileError(message) {
  const error = new Error(message);
  error.code = 'board_file_invalid';
  return error;
}

/** 目录本身不可信（是链接、不是目录、跑到根外面）：与「文件不可信」分开。 */
function boardDirError(message) {
  const error = new Error(message);
  error.code = 'board_dir_invalid';
  return error;
}

/** 文件名里只留安全字符，中文保留可读性。 */
function safeName(value, fallback = 'agent') {
  const text = String(value || '')
    .replace(/[^A-Za-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 24);
  return text || fallback;
}

function tail(text, limit) {
  const value = String(text || '');
  return value.length > limit ? value.slice(-limit) : value;
}

/** harnessId 归一：只接受字符串，脱敏、去首尾空白并截到与运行记录一致的上限。 */
function safeHarnessId(value) {
  return typeof value === 'string' ? redact(value).trim().slice(0, HARNESS_ID_LIMIT) : '';
}

/**
 * 目录检查：必须是一个真实的目录。
 *
 * 三步，缺一不可：
 *  - `lstat` 而不是 `stat`：后者会顺着链接看目标，`board/run_x` 被换成指向
 *    `C:\Windows\Temp` 的 junction 时，它照样回「是个目录」。
 *  - 拒一切非目录：链接、文件、设备都不行，写进去的路径就不再由我们掌控了。
 *  - `realpath` 再确认落在黑板根内：防的是「根下面多加一级链接」这种绕法。
 */
function assertRealDir(target, { label = '黑板目录', inside = '' } = {}) {
  let info;
  try {
    info = lstatSync(target);
  } catch (error) {
    if (error?.code === 'ENOENT') throw boardDirError(`${label}不存在`);
    throw error;
  }
  if (info.isSymbolicLink()) throw boardDirError(`${label}是符号链接，拒绝写入`);
  if (!info.isDirectory()) throw boardDirError(`${label}不是目录，拒绝写入`);
  const real = realpathSync.native(target);
  if (inside && !isInsideRoot(inside, real)) {
    throw boardDirError(`${label}不在黑板根目录内，拒绝写入`);
  }
  return real;
}

/**
 * 每次敏感写入前都重新验一遍根目录与运行目录。
 *
 * 刻意不做成「初始化时查一次、之后一直信」：目录可以被换掉，而黑板是长时间
 * 存活的对象——一次运行的输出可能写十几分钟。检查成本是几次 lstat，跟一次
 * 落盘比可以忽略。仍然不是原子的（Node 没有 openat），但把「换掉目录就跟着
 * 写出去」这条最省事的路径堵死了。
 */
function assertBoardPaths(root, dir) {
  const realRoot = assertRealDir(root, { label: '黑板根目录' });
  return assertRealDir(dir, { label: '黑板运行目录', inside: realRoot });
}

/** 建出黑板根目录；已存在时必须是真实目录（BOARD_ROOT 是链接也一并拒绝）。 */
function ensureBoardRoot(root) {
  let info = null;
  try {
    info = lstatSync(root);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (info) {
    if (info.isSymbolicLink()) throw boardDirError('黑板根目录是符号链接，拒绝写入');
    if (!info.isDirectory()) throw boardDirError('黑板根目录不是目录，拒绝写入');
  } else {
    mkdirSync(root, { recursive: true, mode: 0o700 });
  }
  const real = assertRealDir(root, { label: '黑板根目录' });
  // Windows 的 DACL 单独处理：chmod 那套在这里只改只读位，等于没做。
  if (process.platform === 'win32') scheduleAclPin(real);
  return real;
}

/** 建出本次运行的目录；已存在时拒绝链接，并复核它仍在黑板根内。 */
function ensureRunDir(realRoot, dir) {
  let info = null;
  try {
    info = lstatSync(dir);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (!info) mkdirSync(dir, { recursive: false, mode: 0o700 });
  const real = assertRealDir(dir, { label: '黑板运行目录', inside: realRoot });
  if (process.platform === 'win32') scheduleAclPin(real);
  return real;
}

/**
 * 读一个黑板文件之前的统一检查。
 *
 * 用 lstat 而不是 stat：stat 会顺着链接看目标，`01-Agent-abc.md` 指向
 * `~/.ssh/id_rsa` 时它照样报「普通文件、大小正常」。这里检查四件事：
 * 不是链接、是普通文件、没超上限、真实路径仍在黑板目录里。
 */
function assertReadableFile(dir, name, limit = PER_FILE_LIMIT) {
  const full = path.join(dir, name);
  const info = lstatSync(full);
  if (info.isSymbolicLink()) throw boardFileError('是符号链接，拒绝读取');
  if (!info.isFile()) throw boardFileError('不是普通文件，拒绝读取');
  if (info.size > limit) throw boardFileError(`超过 ${limit} 字节上限，拒绝读取`);
  const real = realpathSync.native(full);
  if (!isInsideRoot(dir, real)) throw boardFileError('真实路径不在黑板目录内，拒绝读取');
  return full;
}

/**
 * 从黑板目录里读某个文件的末尾若干字。
 *
 * 返回 `{ text, problem }`：文件被删了（ENOENT）算正常，problem 为空；是链接、
 * 不是普通文件、或跑到目录外时给出明确原因，由上层标记「这个文件不可信」，
 * 而不是把它当成「还没有输出」静默吞掉。
 */
function readTail(dir, file, limit) {
  if (!file) return { text: '', problem: '' };
  // 文件名来自本地 index.json，仍然拒绝任何带路径的写法，避免被拼出目录跳跃。
  const name = String(file);
  if (name.includes('..') || /[\\/]/.test(name)) {
    return { text: '', problem: '文件名带路径，拒绝读取' };
  }
  let full;
  try {
    full = assertReadableFile(dir, name);
  } catch (error) {
    if (error?.code === 'ENOENT') return { text: '', problem: '' };
    if (error?.code === 'board_file_invalid') return { text: '', problem: error.message };
    return { text: '', problem: '读取失败' };
  }
  try {
    return { text: tail(readFileSync(full, 'utf8'), limit).trim(), problem: '' };
  } catch {
    return { text: '', problem: '读取失败' };
  }
}

/**
 * 权限只在「创建那一刻」由 mode 决定，对已经存在的文件不生效。
 * 升级前写下的黑板是 0755/0644，这里在启动时补一次收紧。
 * Windows 走 ACL，POSIX mode 本来就不起作用，直接跳过。
 */
function hardenTree(root) {
  // 先确认根是真目录再动手：chmod / icacls 都会顺着链接作用到目标上，
  // 根目录是链接时等于替别人改了目标目录的权限。宁可不收紧，也不越界。
  try {
    const info = lstatSync(root);
    if (info.isSymbolicLink() || !info.isDirectory()) return;
  } catch {
    return; // 还没建出来
  }
  if (process.platform === 'win32') {
    // Windows 没有 POSIX mode 可收紧，改走 DACL 固定（见 acl.js）。缓存过，
    // 重复构造 Board 不会反复 spawn icacls。
    scheduleAclPin(root);
    let runs = [];
    try {
      runs = readdirSync(root);
    } catch {
      return;
    }
    for (const name of runs) {
      const full = path.join(root, name);
      try {
        // lstat：不能顺着链接去改目标目录的 ACL。
        if (lstatSync(full).isDirectory()) scheduleAclPin(full);
      } catch {
        continue;
      }
    }
    return;
  }
  const tighten = (target, mode) => {
    try {
      chmodSync(target, mode);
    } catch {
      /* 不是自己建的、或没有权限，跳过就好 */
    }
  };
  tighten(root, 0o700);
  let names = [];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    const full = path.join(root, name);
    let info;
    try {
      // lstat：hardenTree 不能顺着链接去 chmod 目标文件，那等于替攻击者
      // 改了他指定文件的权限。
      info = lstatSync(full);
    } catch {
      continue;
    }
    if (info.isSymbolicLink()) continue;
    if (!info.isDirectory()) {
      tighten(full, 0o600);
      continue;
    }
    tighten(full, 0o700);
    let files = [];
    try {
      files = readdirSync(full);
    } catch {
      continue;
    }
    for (const file of files) {
      const target = path.join(full, file);
      try {
        if (lstatSync(target).isSymbolicLink()) continue;
      } catch {
        continue;
      }
      tighten(target, 0o600);
    }
  }
}

/**
 * 排他创建一个文件；同名时换序号，绝不覆盖。
 *
 * `wx` 在 open 那一刻就要求「目标不存在」，所以即使有人提前在那个位置放了
 * 一个指向别处的链接，也只会拿到 EEXIST，而不会顺着链接写出去。
 */
function createExclusive(root, dir, name, content) {
  // 每次建文件前重验目录：父目录可能在两次写入之间被换成 junction。
  const realDir = assertBoardPaths(root, dir);
  const ext = path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  for (let index = 0; index < 32; index += 1) {
    const target = index === 0 ? name : `${stem}-${index}${ext}`;
    try {
      writeFileSync(path.join(realDir, target), content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      return target;
    } catch (error) {
      if (error?.code === 'EEXIST') continue;
      throw error;
    }
  }
  throw new Error('同名黑板文件过多');
}

/**
 * 覆盖写一个由我们完全掌管的小文件（index.json / board.md）。
 *
 * 直接 writeFileSync 会跟随目标位置的符号链接：把 index.json 换成指向
 * `~/.bashrc` 的链接，一次 flush 就改了用户家目录里的文件。这里先删掉
 * 非普通文件，再「写临时文件 + rename 覆盖」——rename 替换的是目录项本身，
 * 不解析目标，链接和旧文件都被整体换掉。
 */
function replaceFile(root, dir, name, content) {
  const realDir = assertBoardPaths(root, dir);
  const full = path.join(realDir, name);
  try {
    const info = lstatSync(full);
    if (info.isSymbolicLink() || !info.isFile()) unlinkSync(full);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const tmp = path.join(realDir, `.${name}.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  renameSync(tmp, full);
}

/**
 * 追加到某个参与者的记录文件。
 *
 * 先校验目标确实是目录内的普通文件（POSIX 上再用 O_NOFOLLOW 兜一层），
 * 再 open + write。仍不是原子的，但把「被换成链接后顺着写进别人家」这条路
 * 挡住了。
 */
function appendToEntry(root, dir, name, text) {
  // 追加是最频繁的一类写入（每 180ms 一批），同样是每批重验一次目录。
  const realDir = assertBoardPaths(root, dir);
  let full;
  try {
    // 追加时文件本身可能已经接近 2 MB（按字符限，UTF-8 下字节更多），
    // 这里放宽到 4 倍，避免把「正常写满」误判成非法文件。
    full = assertReadableFile(realDir, name, PER_FILE_LIMIT * 4);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    // 文件被删了：重新排他建一个，绝不顺着可能存在的链接写。
    full = path.join(realDir, name);
    writeFileSync(full, '', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  }
  const fd = openSync(
    full,
    fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW,
    0o600,
  );
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

/**
 * 黑板前言的正文。抽成纯函数是为了能被断言 —— 这段文字直接决定 Agent 会不会
 * 跑去读一个它读不到、也不该读的目录，写错一次就是一整轮白跑。
 *
 * 两条硬约束，都是踩过的坑：
 *  1. **不给绝对路径，也不邀请去读**。黑板目录在 workspaceRoots 之外，沙箱会拒；
 *     工具全关的 Harness 连读的能力都没有。摆在眼前的路径会诱使工具型 Agent
 *     反复换写法重试，把一轮 turn 耗光，只交回一句「我去读一下别人的文件」。
 *  2. **不许声称「别人的结论已经写在任务里」**。广播、主管派活、圆桌第 1 轮都
 *     没有同伴产出，说成「已经给了」会和同一份 prompt 里的协作前言直接打架。
 *     所以这里用条件句：给了就是给了，没给就是没有，别去找。
 */
export function preambleText(peers = []) {
  const names = [...new Set((peers || []).filter(Boolean))];
  // 写法与 collabBrief 对齐：给总数、给完整名单（含自己），不写「还有」。
  // 「同时参与的还有：X」是加法措辞，配上另一处的「2 个 Agent」，模型会数成三个人。
  return [
    '[协作台黑板]',
    '这次运行由协作台统一记录：你的回复会被自动同步，不需要你自己写任何文件。',
    names.length
      ? `参与者共 ${names.length + 1} 人：你、${names.join('、')}。名单之外没有其他参与者。`
      : '目前只有你一个参与者。',
    '别人上一轮的发言如果需要你参考，会直接给在下面的任务里；没给就是没有，不用去找。',
  ].join('\n');
}

/**
 * 共享黑板：把每个 Agent 的实时输出落成文件，让同一轮里并行工作的
 * 其他 Agent 能主动读到。写操作按 180ms 批量落盘，避免高频小写入。
 */
export class Board {
  constructor({ root = BOARD_ROOT } = {}) {
    this.root = root;
    this.runs = new Map();
    hardenTree(this.root);
  }

  #state(runId) {
    return this.runs.get(runId) || null;
  }

  #dirFor(runId) {
    if (!SAFE_RUN_ID.test(runId)) throw new Error('非法的运行 id');
    return path.join(this.root, runId);
  }

  /** 开一次新黑板；顺带清理最早的若干次，避免无限增长。 */
  open(runId, meta = {}) {
    const dir = this.#dirFor(runId);
    // 黑板里是各家 Agent 的原始输出，不该让同机其他用户读到。目录必须是
    // 真实目录：BOARD_ROOT 或本次运行目录被换成链接时，宁可不记这一次，
    // 也不能顺着链接把输出写到外面去。黑板不是核心链路，失败不影响编排。
    let realDir;
    try {
      const realRoot = ensureBoardRoot(this.root);
      realDir = ensureRunDir(realRoot, dir);
    } catch (error) {
      console.warn(`[icolink] 黑板不可用：${error?.message || '目录校验失败'}`);
      return null;
    }
    const listed = Array.isArray(meta.participants)
      ? meta.participants
          .map((item) => (typeof item === 'string' ? { name: item } : item || {}))
          .map((item) => ({
            harnessId: safeHarnessId(item.harnessId ?? item.id ?? ''),
            name: redact(String(item.name || item.harnessId || item.id || '')),
          }))
          .filter((item) => item.name)
      : [];
    // 空名单视同未提供，让 preamble 回落到已登记条目（旧调用方的兜底口径）。
    const participants = listed.length ? listed : null;
    const state = {
      runId,
      dir: realDir,
      // 指令原文可能带着用户粘进来的密钥。会话记录那侧在 store 里脱敏过，
      // 黑板是第二处落盘点，必须在入口就抹掉，不能指望调用方记得先处理。
      meta: { prompt: redact(meta.prompt || ''), cwd: meta.cwd || '' },
      // 整轮参与者名单（开跑前一次给全）。preamble 用它而不是「已登记条目」，
      // 否则并发启动时先到者只会看到先登记的几个人（见 preamble 注释）。
      participants,
      entries: new Map(),
      pending: new Map(),
      dirty: false,
      timer: null,
      renderTimer: null,
      createdAt: Date.now(),
    };
    this.runs.set(runId, state);
    this.#prune();
    this.#writeIndex(state);
    return realDir;
  }

  /** 登记一个参与者卡片；整轮名单已在 open 时给全，这里只负责黑板条目。 */
  declare(runId, step) {
    const state = this.#state(runId);
    if (!state || !step?.id) return null;
    const seq = String(state.entries.size + 1).padStart(2, '0');
    // 名字与标签也会被写进 index.json、board.md 和文件名：label 可能是
    // 主管模型生成的子任务标题，name 可能是用户填的自定义 Harness 名，
    // 两处都可能带出密钥，因此和 prompt 同一档处理。
    const name = redact(step.name || 'Agent');
    const label = redact(step.label || '');
    const baseFile = `${seq}-${safeName(name)}-${step.id.slice(-6)}.md`;
    // 先排他创建再登记：同名（或有人提前埋了链接）时换序号，绝不覆盖。
    // 磁盘不可写时静默降级，黑板不是核心链路。
    let file = baseFile;
    try {
      file = createExclusive(this.root, state.dir, baseFile, `# ${name}${label ? ` · ${label}` : ''}\n\n`);
    } catch {
      /* 保留基础文件名，后续 append 会再试 */
    }
    const entry = {
      stepId: step.id,
      harnessId: safeHarnessId(step.harnessId),
      name,
      role: step.role || 'member',
      round: Number(step.round) || 1,
      label,
      file,
      chars: 0,
      status: 'waiting',
      updatedAt: Date.now(),
    };
    state.entries.set(step.id, entry);
    this.#writeIndex(state);
    this.#scheduleRender(state);
    return { dir: state.dir, file };
  }

  markStatus(runId, stepId, status) {
    const state = this.#state(runId);
    const entry = state?.entries.get(stepId);
    if (!entry) return;
    entry.status = status;
    entry.updatedAt = Date.now();
    state.dirty = true;
    this.#scheduleRender(state);
  }

  append(runId, stepId, text, stream = 'out') {
    const state = this.#state(runId);
    if (!state || !text) return null;
    const entry = state.entries.get(stepId);
    if (!entry || entry.chars >= PER_FILE_LIMIT) return null;

    const body =
      stream === 'sub'
        ? String(text)
            .split(/(?<=\n)/)
            .map((line) => (line ? `> ${line}` : line))
            .join('')
        : String(text);

    const key = `${stepId}:${stream}`;
    const buffer = state.pending.get(key) || '';
    state.pending.set(key, buffer + body);
    entry.chars += body.length;
    entry.updatedAt = Date.now();
    state.dirty = true;
    this.#schedule(state);
    return entry;
  }

  #schedule(state) {
    if (state.timer) return;
    state.timer = setTimeout(() => {
      state.timer = null;
      this.#flush(state);
    }, FLUSH_MS);
    state.timer.unref?.();
  }

  #flush(state) {
    if (!state.pending.size) return;
    const grouped = new Map();
    for (const [key, text] of state.pending) {
      const stepId = key.slice(0, key.lastIndexOf(':'));
      const entry = state.entries.get(stepId);
      if (!entry || !text) continue;
      const list = grouped.get(entry.file) || [];
      list.push(text);
      grouped.set(entry.file, list);
    }
    state.pending.clear();
    for (const [file, chunks] of grouped) {
      try {
        // 黑板是「共享工作空间」：别的 Agent、界面、导出包都会读它。
        // 输出流本来已经过一次脱敏，这里再过一道是为了兜住「登记之后才出现的
        // 密钥」——比如本次运行注入的网关令牌，它在中途才被 registerSecrets 收录。
        appendToEntry(this.root, state.dir, file, redact(chunks.join('')));
      } catch {
        /* 忽略：黑板写失败不应影响编排 */
      }
    }
    this.#writeIndex(state);
    this.#scheduleRender(state);
  }

  #scheduleRender(state) {
    if (state.renderTimer) return;
    state.renderTimer = setTimeout(() => {
      state.renderTimer = null;
      this.#render(state);
    }, RENDER_MS);
    state.renderTimer.unref?.();
  }

  #writeIndex(state) {
    const payload = {
      runId: state.runId,
      prompt: state.meta.prompt,
      cwd: state.meta.cwd,
      createdAt: state.createdAt,
      updatedAt: Date.now(),
      entries: [...state.entries.values()].map((entry) => ({
        stepId: entry.stepId,
        harnessId: entry.harnessId,
        name: entry.name,
        role: entry.role,
        round: entry.round,
        label: entry.label,
        file: entry.file,
        chars: entry.chars,
        status: entry.status,
        updatedAt: entry.updatedAt,
      })),
    };
    try {
      replaceFile(this.root, state.dir, 'index.json', JSON.stringify(payload, null, 2));
    } catch {
      /* 同上 */
    }
    return payload;
  }

  #readEntryText(state, entry, limit = 1200) {
    return readTail(state.dir, entry.file, limit);
  }
  #render(state) {
    const lines = [
      `# 协作黑板 · ${state.runId}`,
      '',
      `任务：${String(state.meta.prompt || '').slice(0, 600) || '（未记录）'}`,
      `目录：${state.dir}`,
      `更新：${new Date().toISOString()}`,
      '',
      '## 参与者',
    ];
    for (const entry of state.entries.values()) {
      const stateText =
        {
          waiting: '尚未开始',
          running: '输出中',
          ok: '已完成',
          failed: '失败',
          empty: '无输出',
          timed_out: '超时',
          cancelled: '已取消',
        }[entry.status] || entry.status;
      lines.push(
        `- ${entry.name}${entry.label ? ` · ${entry.label}` : ''}（${stateText}，${entry.chars} 字）→ ${entry.file}`,
      );
    }
    lines.push('', '## 各参与者最新片段');
    for (const entry of state.entries.values()) {
      const read = this.#readEntryText(state, entry, 900);
      if (!read.text) continue;
      lines.push('', `### ${entry.name}${entry.label ? ` · ${entry.label}` : ''}`, read.text);
    }
    try {
      replaceFile(this.root, state.dir, 'board.md', lines.join('\n'));
    } catch {
      /* 同上 */
    }
  }

  /**
   * 给 Agent 看的开场说明。措辞的来由见 preambleText —— 那里写着为什么不能
   * 给路径、为什么不能用陈述句说「别人的结论已经给了」。
   *
   * 名单优先用 open 时一次给全的 participants：并发广播 / 圆桌第 1 轮 / 接力
   * 每一步都可能在其他同伴 declare 之前就拼好前言，按「已登记条目」反推会让
   * 先到者看到残缺人数（实测 1/2/3/4 人各不相同，与协作前言自相矛盾）。没有
   * 传入名单的旧调用方仍按已登记条目兜底。
   */
  preamble(runId, step) {
    const state = this.#state(runId);
    if (!state) return '';
    // 按 harness 排除自己，不能按 step：圆桌第 2 轮、主管派的多个子任务，都会
    // 给同一个 harness 生成新的 step。按 step 比会把「你」列进「同时参与的还有」。
    // 拿不到 harnessId 时才退回比 step，至少不会把所有人当同伴。
    const selfId = safeHarnessId(step.harnessId);
    const peers =
      selfId && Array.isArray(state.participants)
        ? state.participants.filter((item) => item.harnessId !== selfId).map((item) => item.name)
        : [...state.entries.values()]
            .filter((item) => (selfId ? item.harnessId !== selfId : item.stepId !== step.id))
            .map((item) => item.name);
    return preambleText(peers);
  }

  /** 结构化快照：MCP 工具与 HTTP 接口共用。 */
  snapshot(runId, { limitPerEntry = 4000 } = {}) {
    const state = this.#state(runId);
    if (!state) {
      // 服务重启后内存里没有，但磁盘可能还在。
      // 这里要把摘要和合并稿一起从磁盘读回来，否则面板上全是「还没有输出」。
      const dir = this.#dirFor(runId);
      if (!existsSync(dir)) return null;
      try {
        // 目录本身也要验：run 目录被换成 junction 时，里面的文件在字符串
        // 层面仍「在 dir 内」，只有 realpath 能看出它其实跑到了外面。
        const realRoot = assertRealDir(this.root, { label: '黑板根目录' });
        const realDir = assertRealDir(dir, { label: '黑板运行目录', inside: realRoot });
        // index.json 同样要过类型检查：它可能被换成指向别处的链接，
        // 读它等于把任意文件内容当索引解析。
        const indexPath = assertReadableFile(realDir, 'index.json', INDEX_LIMIT);
        const index = JSON.parse(readFileSync(indexPath, 'utf8'));
        // 磁盘上可能是旧版本写的黑板，那时还没有在写入侧脱敏。
        // 读取侧统一再抹一遍，不能假设历史数据是干净的。
        const entries = (Array.isArray(index.entries) ? index.entries : [])
          .map((entry) => {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
            const read = readTail(realDir, entry.file, limitPerEntry);
            return {
              stepId: redact(String(entry.stepId || '')).slice(0, 80),
              harnessId: safeHarnessId(entry.harnessId),
              name: redact(String(entry.name || '')).slice(0, 120),
              label: redact(String(entry.label || '')).slice(0, 120),
              role: redact(String(entry.role || '')).slice(0, 40),
              round: Number.isFinite(Number(entry.round)) ? Number(entry.round) : 0,
              status: redact(String(entry.status || '')).slice(0, 40),
              chars: Number.isFinite(Number(entry.chars)) ? Math.max(0, Number(entry.chars)) : 0,
              file: redact(String(entry.file || '')).slice(0, 200),
              excerpt: redact(read.text).slice(0, limitPerEntry),
              // 文件被换成链接 / 不是普通文件时，这里给出明确原因；
              // 面板据此显示「这个文件不可信」，而不是当成没有输出。
              problem: read.problem,
            };
          })
          .filter(Boolean);
        const boardText = readTail(realDir, 'board.md', 20000);
        return {
          runId: redact(String(runId || '')).slice(0, 80),
          dir: redact(String(realDir || '')).slice(0, 400),
          createdAt: redact(String(index.createdAt || '')).slice(0, 40),
          prompt: redact(String(index.prompt || '')).slice(0, 4000),
          entries,
          text: redact(boardText.text).slice(0, 20000),
        };
      } catch {
        return null;
      }
    }
    const entries = [...state.entries.values()].map((entry) => {
      const read = this.#readEntryText(state, entry, limitPerEntry);
      return {
        stepId: entry.stepId,
        harnessId: safeHarnessId(entry.harnessId),
        name: redact(String(entry.name || '')).slice(0, 120),
        label: redact(String(entry.label || '')).slice(0, 120),
        role: redact(String(entry.role || '')).slice(0, 40),
        round: entry.round,
        status: entry.status,
        chars: entry.chars,
        file: redact(String(entry.file || '')).slice(0, 200),
        excerpt: redact(read.text).slice(0, limitPerEntry),
        problem: read.problem,
      };
    });
    return {
      runId,
      dir: redact(String(state.dir || '')).slice(0, 400),
      createdAt: state.createdAt,
      prompt: redact(String(state.meta?.prompt || '')).slice(0, 4000),
      entries,
    };
  }

  /** 删除会话时一并清掉它的黑板目录（含中间输出）；只删根目录内、id 合法的目录。 */
  removeRun(runId) {
    if (!SAFE_RUN_ID.test(String(runId || ''))) return false;
    const state = this.#state(runId);
    if (state) {
      if (state.timer) clearTimeout(state.timer);
      if (state.renderTimer) clearTimeout(state.renderTimer);
      this.runs.delete(runId);
    }
    try {
      const realRoot = assertRealDir(this.root, { label: '黑板根目录' });
      const dir = path.join(realRoot, runId);
      if (!existsSync(dir)) return true;
      assertRealDir(dir, { label: '黑板运行目录', inside: realRoot });
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      return true;
    } catch {
      return false;
    }
  }

  close(runId) {
    const state = this.#state(runId);
    if (!state) return;
    if (state.timer) clearTimeout(state.timer);
    if (state.renderTimer) clearTimeout(state.renderTimer);
    state.timer = null;
    state.renderTimer = null;
    this.#flush(state);
    this.#render(state);
    this.#writeIndex(state);
    this.runs.delete(runId);
  }

  #prune() {
    try {
      // 清理是删除动作，同样要先确认根目录是真的：根被换成链接时，
      // 按字符串拼出来的「运行目录」全都在外面，删下去就是别人的数据。
      const realRoot = assertRealDir(this.root, { label: '黑板根目录' });
      const dirs = readdirSync(realRoot, { withFileTypes: true })
        // 只清理本应用建的运行目录，别人放进来的东西不动。
        .filter((item) => item.isDirectory() && SAFE_RUN_ID.test(item.name))
        .map((item) => {
          const full = path.join(realRoot, item.name);
          let at = 0;
          try {
            // lstat：目录项如果是链接，stat 会给出目标的时间，清理顺序会跟着乱。
            at = lstatSync(full).mtimeMs;
          } catch {
            at = 0;
          }
          return { full, at };
        })
        .sort((a, b) => b.at - a.at);
      for (const item of dirs.slice(KEEP_RUNS)) {
        try {
          // 读目录与删除之间还有窗口：再验一次它仍是根内的真实目录。
          assertRealDir(item.full, { label: '待清理的运行目录', inside: realRoot });
        } catch {
          continue;
        }
        // 后台 ACL 收紧可能还在跑，Windows 上这时删目录会拿到 EBUSY；
        // 重试几次等它松手，不把「暂时被占用」当成永久失败。
        rmSync(item.full, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    } catch {
      /* 目录还不存在时忽略 */
    }
  }
}
