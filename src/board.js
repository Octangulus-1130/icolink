import path from 'node:path';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { HOME_DATA_DIR, redact } from './util.js';

const BOARD_ROOT = path.join(HOME_DATA_DIR, 'board');
const PER_FILE_LIMIT = 2_000_000;
const FLUSH_MS = 180;
const RENDER_MS = 500;
const KEEP_RUNS = 20;
const SAFE_RUN_ID = /^run_[A-Za-z0-9_-]{4,40}$/;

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

/** 从黑板目录里读某个文件的末尾若干字；读不到就当空，不影响其他条目。 */
function readTail(dir, file, limit) {
  if (!file) return '';
  // 文件名来自本地 index.json，仍然拒绝任何带路径的写法，避免被拼出目录跳跃。
  const name = String(file);
  if (name.includes('..') || /[\\/]/.test(name)) return '';
  try {
    return tail(readFileSync(path.join(dir, name), 'utf8'), limit).trim();
  } catch {
    return '';
  }
}

/**
 * 权限只在「创建那一刻」由 mode 决定，对已经存在的文件不生效。
 * 升级前写下的黑板是 0755/0644，这里在启动时补一次收紧。
 * Windows 走 ACL，POSIX mode 本来就不起作用，直接跳过。
 */
function hardenTree(root) {
  if (process.platform === 'win32') return;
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
      info = statSync(full);
    } catch {
      continue;
    }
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
    for (const file of files) tighten(path.join(full, file), 0o600);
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
    // 黑板里是各家 Agent 的原始输出，不该让同机其他用户读到。
    // config.json 已经是 0600，这里的目录与文件按同一档处理。
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const state = {
      runId,
      dir,
      // 指令原文可能带着用户粘进来的密钥。会话记录那侧在 store 里脱敏过，
      // 黑板是第二处落盘点，必须在入口就抹掉，不能指望调用方记得先处理。
      meta: { prompt: redact(meta.prompt || ''), cwd: meta.cwd || '' },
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
    return dir;
  }

  /** 参与者一确定就登记，这样先启动的 Agent 也能看到还没说话的同伴。 */
  declare(runId, step) {
    const state = this.#state(runId);
    if (!state || !step?.id) return null;
    const seq = String(state.entries.size + 1).padStart(2, '0');
    // 名字与标签也会被写进 index.json、board.md 和文件名：label 可能是
    // 主管模型生成的子任务标题，name 可能是用户填的自定义 Harness 名，
    // 两处都可能带出密钥，因此和 prompt 同一档处理。
    const name = redact(step.name || 'Agent');
    const label = redact(step.label || '');
    const file = `${seq}-${safeName(name)}-${step.id.slice(-6)}.md`;
    const entry = {
      stepId: step.id,
      harnessId: step.harnessId || '',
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
    try {
      writeFileSync(path.join(state.dir, file), `# ${entry.name}${entry.label ? ` · ${entry.label}` : ''}\n\n`, { encoding: 'utf8', mode: 0o600 });
    } catch {
      /* 磁盘不可写时静默降级，黑板不是核心链路 */
    }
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

    const body = stream === 'sub'
      ? String(text).split(/(?<=\n)/).map((line) => (line ? `> ${line}` : line)).join('')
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
        appendFileSync(path.join(state.dir, file), chunks.join(''), { encoding: 'utf8', mode: 0o600 });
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
      writeFileSync(path.join(state.dir, 'index.json'), JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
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
      const stateText = {
        waiting: '尚未开始',
        running: '输出中',
        ok: '已完成',
        failed: '失败',
        empty: '无输出',
        cancelled: '已取消',
      }[entry.status] || entry.status;
      lines.push(`- ${entry.name}${entry.label ? ` · ${entry.label}` : ''}（${stateText}，${entry.chars} 字）→ ${entry.file}`);
    }
    lines.push('', '## 各参与者最新片段');
    for (const entry of state.entries.values()) {
      const text = this.#readEntryText(state, entry, 900);
      if (!text) continue;
      lines.push('', `### ${entry.name}${entry.label ? ` · ${entry.label}` : ''}`, text);
    }
    try {
      writeFileSync(path.join(state.dir, 'board.md'), lines.join('\n'), { encoding: 'utf8', mode: 0o600 });
    } catch {
      /* 同上 */
    }
  }

  /**
   * 给 Agent 看的开场说明。这里只负责把在场的人凑出来，措辞的来由见 preambleText ——
   * 那里写着为什么不能给路径、为什么不能用陈述句说「别人的结论已经给了」。
   */
  preamble(runId, step) {
    const state = this.#state(runId);
    if (!state) return '';
    // 按 harness 排除自己，不能按 step：圆桌第 2 轮、主管派的多个子任务，都会
    // 给同一个 harness 生成新的 step。按 step 比会把「你」列进「同时参与的还有」。
    // 拿不到 harnessId 时才退回比 step，至少不会把所有人当同伴。
    const selfId = String(step.harnessId || '');
    const peers = [...state.entries.values()]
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
        const index = JSON.parse(readFileSync(path.join(dir, 'index.json'), 'utf8'));
        // 磁盘上可能是旧版本写的黑板，那时还没有在写入侧脱敏。
        // 读取侧统一再抹一遍，不能假设历史数据是干净的。
        const entries = (index.entries || []).map((entry) => ({
          ...entry,
          name: redact(entry.name || ''),
          label: redact(entry.label || ''),
          excerpt: redact(readTail(dir, entry.file, limitPerEntry)),
        }));
        return {
          runId,
          dir,
          createdAt: index.createdAt,
          prompt: redact(index.prompt || ''),
          entries,
          text: redact(readTail(dir, 'board.md', 20000)),
        };
      } catch {
        return null;
      }
    }
    const entries = [...state.entries.values()].map((entry) => ({
      stepId: entry.stepId,
      name: entry.name,
      label: entry.label,
      role: entry.role,
      round: entry.round,
      status: entry.status,
      chars: entry.chars,
      file: entry.file,
      excerpt: this.#readEntryText(state, entry, limitPerEntry),
    }));
    return {
      runId,
      dir: state.dir,
      createdAt: state.createdAt,
      prompt: state.meta.prompt,
      entries,
    };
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
      const dirs = readdirSync(this.root, { withFileTypes: true })
        // 只清理本应用建的运行目录，别人放进来的东西不动。
        .filter((item) => item.isDirectory() && SAFE_RUN_ID.test(item.name))
        .map((item) => {
          const full = path.join(this.root, item.name);
          let at = 0;
          try {
            at = statSync(full).mtimeMs;
          } catch {
            at = 0;
          }
          return { full, at };
        })
        .sort((a, b) => b.at - a.at);
      for (const item of dirs.slice(KEEP_RUNS)) {
        rmSync(item.full, { recursive: true, force: true });
      }
    } catch {
      /* 目录还不存在时忽略 */
    }
  }
}
