import fs from 'node:fs';
import path from 'node:path';
import { HttpError } from './security.js';
import { atomicWriteJson, redact } from './util.js';
import { pidAlive } from './store.js';
import { isTerminal } from './status.js';
import { notePatch } from './note-parts.js';
import { normalizeReviewIndependence, sanitizeReviewHistory } from './task-graph/review.js';
import {
  sanitizeDesignGraph,
  sanitizeQuality,
  sanitizeRecovery,
  readSanitizedRun,
} from './store/sanitizers.js';

/**
 * 工作流自动恢复（A-406）。
 *
 * 问题：编排层只在**运行结束**时把完整任务图写进运行记录。进程在第三个任务
 * 上被杀掉时，记录里既没有前两个任务的状态，也没有它们产出的文件引用——
 * 重启后除了「这次失败了」，什么都不知道，只能从头再跑一遍。
 *
 * 解法：任务状态一变就落一份检查点到独立文件。检查点与运行记录分家的理由：
 * 崩溃时 `sessions.json` 可能正写到一半，而检查点要能被频繁、原子地更新；
 * 它也只是「过程数据」，跑完就该删掉，不该跟历史记录抢空间。
 *
 * 恢复策略刻意保守：
 * - 只有「没有任何节点处于未知状态」才自动继续（后续任务是 PENDING，或
 *   被中断的任务被标了 `recoverySafe`）。
 * - 崩溃瞬间正在执行的节点，写盘结果未知。默认**不**自动重跑，而是要求
 *   人确认——这正是「防止恢复过程重复写入文件」的落点。
 * - 每次恢复都写清原因与依据，记在运行记录和事件流里。
 */

export const CHECKPOINT_SCHEMA = 1;
const MAX_CHECKPOINTS = 50;
/** 单份检查点的字节上限：32 个节点 + 设计图，正常远小于这个数。 */
const MAX_CHECKPOINT_BYTES = 2 * 1024 * 1024;
/** list() 一次最多解析的总字节预算：防止极端目录里 200 个 2MB 文件读爆内存/CPU。 */
export const MAX_CHECKPOINT_LIST_BYTES = 16 * 1024 * 1024;

const text = (value, max) => (typeof value === 'string' ? redact(value).slice(0, max) : '');
const list = (value, maxItems, maxLength) =>
  Array.isArray(value)
    ? value
        .filter((item) => typeof item === 'string')
        .slice(0, maxItems)
        .map((item) => redact(item).slice(0, maxLength))
    : [];

/** 检查点里的 nodeMap：条目/字段限长并脱敏，保留设计节点→任务 id 映射。 */
function compactNodeMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entries = Object.entries(raw)
    .filter(([key]) => typeof key === 'string')
    .slice(0, 40)
    .map(([key, value]) => [
      redact(key).slice(0, 40),
      Array.isArray(value)
        ? value
            .filter((id) => typeof id === 'string')
            .slice(0, 32)
            .map((id) => redact(id).slice(0, 40))
        : [],
    ]);
  return Object.fromEntries(entries);
}

/** 检查点里的 progress：只留有限数值，条数与键长有界。 */
function compactProgress(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entries = Object.entries(raw)
    .filter(([key, value]) => typeof key === 'string' && typeof value === 'number' && Number.isFinite(value))
    .slice(0, 16)
    .map(([key, value]) => [redact(key).slice(0, 20), value]);
  return entries.length ? Object.fromEntries(entries) : null;
}

/** 检查点里的 recovery 结论：白名单 + 脱敏限长（含 patchRecovery 传入的 error/note）。 */
function compactCheckpointRecovery(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const base = sanitizeRecovery(raw) || {};
  for (const key of ['error', 'note']) {
    if (typeof raw[key] === 'string') base[key] = redact(raw[key]).slice(0, 300);
  }
  return base;
}

/** 检查点里的任务：与落盘图同一个形状，续跑计划可以直接读。 */
function compactTask(task) {
  if (!task || typeof task !== 'object' || typeof task.id !== 'string') return null;
  return {
    id: text(task.id, 40),
    title: text(task.title, 80),
    // 描述必须带上：续跑是拿它当执行指令的，只剩标题等于换了个任务。
    description: text(task.description, 1200),
    status: text(task.status, 20),
    assignedHarness: text(task.assignedHarness, 40),
    dependencies: list(task.dependencies, 32, 40),
    requires: list(task.requires, 9, 20),
    expectedOutput: list(task.expectedOutput, 16, 200),
    // 复核与重试策略也要带：丢了它们，恢复出来的任务会静默跳过复核、
    // 备用执行者也失效——用户以为「接着跑」，实际换了另一套规则。
    reviewer: text(task.reviewer, 40),
    reviewPolicy:
      task.reviewPolicy && typeof task.reviewPolicy === 'object'
        ? {
            maxRevisions: Math.max(0, Math.min(8, Number(task.reviewPolicy.maxRevisions) || 0)),
            independence: normalizeReviewIndependence(task.reviewPolicy.independence),
          }
        : { maxRevisions: 0, independence: normalizeReviewIndependence() },
    retryPolicy:
      task.retryPolicy && typeof task.retryPolicy === 'object'
        ? {
            maxAttempts: Math.max(1, Math.min(5, Number(task.retryPolicy.maxAttempts) || 1)),
            fallbackHarness: text(task.retryPolicy.fallbackHarness, 40) || null,
          }
        : null,
    // 审查历史（含身份、策略、结构化结论与失败原因）随检查点带走；限长限量。
    reviews: sanitizeReviewHistory(task.reviews),
    artifacts: list(task.artifacts, 12, 200),
    attempts: Number.isFinite(Number(task.attempts)) ? Number(task.attempts) : 0,
    error: text(task.error, 200),
    needsHuman: task.needsHuman === true,
    skipped: task.skipped === true,
    conditionEvaluated: task.conditionEvaluated === true,
    when:
      task.when && typeof task.when === 'object'
        ? {
            ref: text(task.when.ref, 40),
            op: text(task.when.op, 16),
            value: text(task.when.value, 200),
            negate: task.when.negate === true,
          }
        : null,
    // 汇合策略同样要带回：丢了它，恢复出来的图会退回「都等齐」。
    join:
      task.join && (task.join.mode === 'any' || task.join.mode === 'quorum')
        ? {
            mode: task.join.mode,
            count: Math.max(1, Math.min(32, Number(task.join.count) || 1)),
            ...(task.join.done ? { done: Math.min(task.join.done, Number(task.join.count) || 1) } : {}),
          }
        : null,
    // 完整输出不进检查点：每任务 4000 字 × 32 个，写一次就是 128 KB，
    // 而恢复判断只用得到状态与文件引用。摘要足够表明「它交出过东西」。
    outputDigest: text(task.output ?? task.outputDigest, 120),
    // 幂等声明（A-406 第 6 条）：标明「这一步重跑不会重复产生副作用」，
    // 恢复时才敢自动重跑被判为中断的节点。
    recoverySafe: task.recoverySafe === true,
  };
}

/** 从运行 + 图快照造一份检查点。 */
export function buildCheckpoint(run, snapshot, { now = new Date().toISOString() } = {}) {
  if (!run || !snapshot) return null;
  const tasks = (Array.isArray(snapshot.tasks) ? snapshot.tasks : []).map(compactTask).filter(Boolean);
  return {
    schema: CHECKPOINT_SCHEMA,
    runId: run.id,
    prompt: text(run.prompt, 400),
    cwd: text(run.cwd, 400),
    projectId: text(run.projectId, 30),
    mode: text(run.mode, 20),
    harnessIds: list(run.harnessIds, 8, 40),
    parentRunId: typeof run.parentRunId === 'string' && run.parentRunId ? text(run.parentRunId, 40) : null,
    // 设计图与节点映射原样带走：恢复出来的运行要能继续在编辑器里看状态、
    // 也要能再存回模板。先统一脱敏并限量，避免模板文本里的凭据进入检查点。
    design: sanitizeDesignGraph(run.design) || null,
    nodeMap: compactNodeMap(snapshot.nodeMap || run.graph?.nodeMap || null),
    // A-03：质量报告（含规则明细与模型评审原文）随检查点保留（已清洗脱敏）。
    quality: run.quality ? sanitizeQuality(run.quality) : null,
    createdAt: text(run.createdAt, 40),
    updatedAt: now,
    // 上一次恢复的记录：用来限制「恢复之后又崩了」不要无限自动重试。
    recovery: compactCheckpointRecovery(run.recovery),
    tasks,
    progress: compactProgress(snapshot.progress),
  };
}

/**
 * 清洗一份检查点（含旧版磁盘文件）：自由文本脱敏限长、任务/设计图/质量/
 * 映射/进度全部走同一套有界形状，损坏或超界条目被安全丢弃。
 */
function sanitizeCheckpoint(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.schema !== CHECKPOINT_SCHEMA || !Array.isArray(raw.tasks)) return null;
  const runId = text(raw.runId, 40);
  if (!runId) return null;
  return {
    schema: CHECKPOINT_SCHEMA,
    runId,
    prompt: text(raw.prompt, 400),
    cwd: text(raw.cwd, 400),
    projectId: text(raw.projectId, 30),
    mode: text(raw.mode, 20),
    harnessIds: list(raw.harnessIds, 8, 40),
    parentRunId:
      typeof raw.parentRunId === 'string' && raw.parentRunId ? redact(raw.parentRunId).slice(0, 40) : null,
    design: sanitizeDesignGraph(raw.design) || null,
    nodeMap: compactNodeMap(raw.nodeMap),
    quality: raw.quality ? sanitizeQuality(raw.quality) : null,
    createdAt: text(raw.createdAt, 40),
    updatedAt: text(raw.updatedAt, 40),
    recovery: compactCheckpointRecovery(raw.recovery),
    tasks: raw.tasks.slice(0, 32).map(compactTask).filter(Boolean),
    progress: compactProgress(raw.progress),
  };
}

/**
 * 可恢复性判定（纯函数）。
 *
 * @returns {{action: 'auto'|'manual'|'nothing', reuse: string[], pending: string[],
 *   interrupted: string[], failed: string[], blocked: string[], reason: string,
 *   reasonCode: string, reasonParams: object}}
 *   - `auto`：没有任何未知状态的节点，可以直接续跑；
 *   - `manual`：有节点在崩溃瞬间正在执行、或已经失败，需要人确认后才重跑；
 *   - `nothing`：没有可继续的部分（全完成，或压根还没拆解任务）。
 */
/** 自动续跑的一句说明与稳定 code（A-10 收尾）：独立函数，避免判定函数变复杂。 */
function autoResumeReason(interruptedCount, pendingCount) {
  if (interruptedCount > 0) {
    const total = pendingCount + interruptedCount;
    return {
      reason: `被中断的任务已标记可重跑，继续执行剩余 ${total} 个节点`,
      reasonCode: 'recovery_resume_interrupted',
      reasonParams: { total, pending: pendingCount },
    };
  }
  return {
    reason: `继续执行剩余 ${pendingCount} 个节点（已复用的成果不重跑）`,
    reasonCode: 'recovery_resume_pending',
    reasonParams: { total: pendingCount, pending: pendingCount },
  };
}

/** 恢复结论的结构化字段：外部给的原因按 custom 记，否则沿用计划里的 code。 */
function recoveryReasonRef(reason, plan) {
  if (reason) {
    return { reasonCode: 'recovery_custom', reasonParams: { text: String(reason).slice(0, 120) } };
  }
  return { reasonCode: plan.reasonCode || '', reasonParams: plan.reasonParams || {} };
}

export function planRecovery(checkpoint, { maxAutoAttempts = 1 } = {}) {
  // 非对象项直接跳过：一份「合法 JSON、错误形状」的检查点不该让整个
  // 恢复列表 500，那样前端连提示条都出不来。
  const tasks = (Array.isArray(checkpoint?.tasks) ? checkpoint.tasks : []).filter(
    (task) => task && typeof task === 'object' && typeof task.id === 'string',
  );
  const reuse = [];
  const pending = [];
  const interrupted = [];
  const failed = [];
  const blocked = [];
  for (const task of tasks) {
    switch (task.status) {
      case 'COMPLETED':
        // 条件跳过也是 COMPLETED，但它不是成果；续跑计划会自己处理这一类，
        // 这里只统计「真正可复用的」。
        if (!task.skipped) reuse.push(task.id);
        break;
      case 'RUNNING':
      case 'RETRYING':
        interrupted.push(task.id);
        break;
      case 'FAILED':
      case 'TIMED_OUT':
        failed.push(task.id);
        break;
      case 'BLOCKED':
      case 'CANCELLED':
        blocked.push(task.id);
        break;
      default:
        pending.push(task.id);
        break;
    }
  }

  if (!tasks.length) {
    return {
      action: 'nothing',
      reuse,
      pending,
      interrupted,
      failed,
      blocked,
      reason: '这次运行还没拆解出任务，直接重新发起即可',
      reasonCode: 'recovery_no_tasks',
      reasonParams: {},
    };
  }

  const attempt = Number(checkpoint?.recovery?.attempt) || 0;
  if (attempt >= maxAutoAttempts) {
    return {
      action: 'manual',
      reuse,
      pending,
      interrupted,
      failed,
      blocked,
      reason: `已经自动恢复过 ${attempt} 次，再崩一次就不再自动重试`,
      reasonCode: 'recovery_attempts_exhausted',
      reasonParams: { attempt },
    };
  }

  // 崩溃瞬间正在跑的节点：写盘结果未知，默认不能自动重跑。
  const unsafe = interrupted.filter((id) => {
    const task = tasks.find((item) => item.id === id);
    return !task?.recoverySafe;
  });
  if (unsafe.length) {
    return {
      action: 'manual',
      reuse,
      pending,
      interrupted,
      failed,
      blocked,
      reason: `任务「${unsafe.join('、')}」在中断时正在执行，无法确定是否已写入文件`,
      reasonCode: 'recovery_unsafe_tasks',
      reasonParams: { tasks: unsafe.slice(0, 24) },
    };
  }
  if (blocked.length) {
    return {
      action: 'manual',
      reuse,
      pending,
      interrupted,
      failed,
      blocked,
      reason: `任务「${blocked.join('、')}」的结束原因无法自动判断`,
      reasonCode: 'recovery_blocked_tasks',
      reasonParams: { tasks: blocked.slice(0, 24) },
    };
  }
  if (failed.length) {
    return {
      action: 'manual',
      reuse,
      pending,
      interrupted,
      failed,
      blocked,
      reason: `任务「${failed.join('、')}」在中断前已经失败，重跑前请先确认原因`,
      reasonCode: 'recovery_failed_tasks',
      reasonParams: { tasks: failed.slice(0, 24) },
    };
  }
  if (pending.length || interrupted.length) {
    return {
      action: 'auto',
      reuse,
      pending,
      interrupted,
      failed,
      blocked,
      ...autoResumeReason(interrupted.length, pending.length),
    };
  }
  return {
    action: 'nothing',
    reuse,
    pending,
    interrupted,
    failed,
    blocked,
    reason: '所有节点都已完成，没有需要恢复的部分',
    reasonCode: 'recovery_nothing_to_resume',
    reasonParams: {},
  };
}

/** 这条运行是被启动时的孤儿收敛收掉的吗？（正常结束的不算） */
function orphanedByStartup(run) {
  const events = Array.isArray(run?.events) ? run.events : [];
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.kind === 'run') return event.reason === 'orphan';
  }
  return false;
}

/**
 * 检查点的落盘。
 *
 * 不做节流：检查点只在节点状态变化时写，一次运行最多几十次、每次十几 KB，
 * 比「为了省几次 IO 而丢掉最后一个任务的完成记录」划算。
 */
export class CheckpointStore {
  #dir;

  #writes = 0;

  /** 待恢复的运行：这些检查点不能被数量裁剪删掉。 */
  #protected = new Set();

  /** 写失败的原因。空串 = 正常；非空说明「崩溃恢复能力已降级」。 */
  degraded = '';

  #warned = false;

  constructor(dir, { maxListBytes } = {}) {
    if (typeof dir !== 'string' || !dir) throw new Error('CheckpointStore 需要目录');
    this.#dir = dir;
    // list() 的总字节预算：默认 16MB；嵌入式/测试可传更小值验证截断路径。
    const asked = Number(maxListBytes);
    this.maxListBytes =
      Number.isFinite(asked) && asked > 0
        ? Math.min(Math.floor(asked), MAX_CHECKPOINT_LIST_BYTES)
        : MAX_CHECKPOINT_LIST_BYTES;
  }

  get dir() {
    return this.#dir;
  }

  pathFor(runId) {
    return path.join(this.#dir, `${String(runId).replace(/[^A-Za-z0-9_-]/g, '')}.json`);
  }

  write(run, snapshot) {
    const checkpoint = buildCheckpoint(run, snapshot);
    if (!checkpoint) return null;
    try {
      fs.mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
      atomicWriteJson(this.pathFor(checkpoint.runId), checkpoint, 0o600);
      this.#writes += 1;
      if (this.degraded) {
        this.degraded = '';
        // 恢复后再出故障要能再警告一次：只警告一次等于第二次故障完全静默。
        this.#warned = false;
      }
      if (this.#writes % 20 === 0) this.prune();
    } catch (error) {
      // 写不了检查点不该让运行失败：它是崩溃后的补救，不是执行的前置条件。
      // 但也不能静默：磁盘满/目录只读时恢复能力已经不存在了，必须留下信号
      // （status 通过 `degraded` 暴露；只警告一次，避免每次写入刷屏）。
      this.degraded = redact(String(error?.message || error)).slice(0, 300);
      if (!this.#warned) {
        this.#warned = true;
        console.warn('[icolink] 检查点写不进去，崩溃恢复能力降级：', this.degraded);
      }
    }
    return checkpoint;
  }

  read(runId) {
    try {
      const file = this.pathFor(runId);
      if (fs.statSync(file).size > MAX_CHECKPOINT_BYTES) return null;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      return sanitizeCheckpoint(raw);
    } catch {
      return null;
    }
  }

  /**
   * 列出可用检查点：旧文件也走脱敏/限量清洗；最多解析 200 个候选，
   * 返回条数默认 50（可调但封顶 200），避免超量文件导致长时间/大响应。
   */
  list(limit = MAX_CHECKPOINTS) {
    let names = [];
    try {
      names = fs.readdirSync(this.#dir).filter((name) => name.endsWith('.json'));
    } catch {
      return [];
    }
    const cap = Math.max(
      1,
      Math.min(200, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : MAX_CHECKPOINTS),
    );
    const candidates = [];
    for (const name of names) {
      try {
        const full = path.join(this.#dir, name);
        const info = fs.statSync(full);
        // 与 read() 同一份 2MB 上限：超限/非常规文件直接跳过，不读爆内存。
        if (!info.isFile() || info.size > MAX_CHECKPOINT_BYTES) continue;
        candidates.push({ name, full, size: info.size, mtimeMs: info.mtimeMs || 0 });
      } catch {
        /* 读不到 stat：忽略这个文件 */
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const out = [];
    let bytesRead = 0;
    const byteBudget = Math.max(1, Number(this.maxListBytes) || MAX_CHECKPOINT_LIST_BYTES);
    for (const item of candidates.slice(0, 200)) {
      // 总字节预算：按 mtime 从新到旧读，预算用完就停，保证最新检查点优先。
      if (bytesRead + item.size > byteBudget) break;
      bytesRead += item.size;
      try {
        const raw = JSON.parse(fs.readFileSync(item.full, 'utf8'));
        const clean = sanitizeCheckpoint(raw);
        if (clean) out.push(clean);
      } catch {
        // 半截文件（崩溃时正在写）：忽略。它对应的运行下次启动仍会被
        // 当成孤儿收掉，只是没有精细恢复信息。
      }
    }
    return out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, cap);
  }

  remove(runId) {
    this.#protected.delete(String(runId || ''));
    try {
      fs.rmSync(this.pathFor(runId), { force: true });
      return true;
    } catch {
      return false;
    }
  }

  /** 保护一份检查点不被数量裁剪删掉（待恢复的运行最需要的就是它）。 */
  protect(runId) {
    const key = String(runId || '');
    if (key) this.#protected.add(key);
  }

  unprotect(runId) {
    this.#protected.delete(String(runId || ''));
  }

  /**
   * 恢复失败后回写 `recovery.attempt`。
   *
   * 只改 recovery 字段，其余保持原样：节点状态是最新的，不能被这次写回覆盖。
   */
  patchRecovery(runId, recovery) {
    const checkpoint = this.read(runId);
    if (!checkpoint) return false;
    try {
      // 自由文本/error/note 全部脱敏并限长，不允许 patch 写入未清洗内容。
      const safeRecovery = compactCheckpointRecovery(recovery) || {};
      atomicWriteJson(this.pathFor(runId), { ...checkpoint, recovery: safeRecovery }, 0o600);
      return true;
    } catch {
      return false;
    }
  }

  /** 只保留最近 N 份：被删掉运行记录的检查点不该无限堆积。 */
  prune(max = MAX_CHECKPOINTS) {
    let names = [];
    try {
      names = fs.readdirSync(this.#dir).filter((name) => name.endsWith('.json'));
    } catch {
      return 0;
    }
    if (names.length <= max) return 0;
    const stats = names
      // 待恢复的运行受保护：按 mtime 裁剪会把「等用户确认」的那份最先删掉。
      .filter((name) => !this.#protected.has(name.replace(/\.json$/, '')))
      .map((name) => {
        const full = path.join(this.#dir, name);
        let at = 0;
        try {
          at = fs.statSync(full).mtimeMs;
        } catch {
          at = 0;
        }
        return { full, at };
      })
      .sort((a, b) => b.at - a.at);
    let removed = 0;
    // 受保护项占总量：预算要扣掉它们，否则「50 份上限」会被保护项顶穿。
    const present = new Set(names.map((name) => name.replace(/\.json$/, '')));
    const protectedCount = [...this.#protected].filter((id) => present.has(id)).length;
    const budget = Math.max(0, max - protectedCount);
    for (const item of stats.slice(budget)) {
      try {
        fs.rmSync(item.full, { force: true });
        removed += 1;
      } catch {
        /* 删不掉就留着，下次再试 */
      }
    }
    return removed;
  }
}

/**
 * 恢复的执行者。
 *
 * 它不直接跑任务：先把检查点里的节点状态回灌进运行记录，再交给既有的
 * `resumeRun` —— 复用「已完成的不重跑、成果缺失就降级」那套已经验证过的
 * 逻辑，而不是另写一份调度。
 */
export class RecoveryManager {
  /** 正在恢复中的运行：并发请求只允许一个真的动手。 */
  #inflight = new Set();

  constructor({ store, orchestrator, checkpoints, autoResume = false, maxAutoAttempts = 1 }) {
    this.store = store;
    this.orchestrator = orchestrator;
    this.checkpoints = checkpoints;
    this.autoResume = autoResume;
    this.maxAutoAttempts = maxAutoAttempts;
  }

  /** 这条运行是不是正由当前进程执行。 */
  #isRunning(run) {
    try {
      return this.orchestrator?.isRunning?.(run.id) === true;
    } catch {
      return false;
    }
  }

  /** 读运行记录：内存里没有时再读盘，并**装进内存**（后续写路径要靠它）。 */
  #runOf(runId) {
    const cached = this.store.get(runId);
    if (cached) return cached;
    try {
      // ensureRun 既读盘又注入内存；没有这个方法时也统一走清洗读取。
      if (typeof this.store.ensureRun === 'function') return this.store.ensureRun(runId);
      return readSanitizedRun(this.store, runId) || null;
    } catch {
      return null;
    }
  }

  /**
   * 扫描可恢复的运行。**纯读**：不创建运行、不改运行状态、不删文件。
   *
   * 清理交给 `CheckpointStore.prune`（数量）与 `drop`（用户显式放弃）：
   * 以前这里顺手删陈旧检查点，导致 GET /api/recovery 有写副作用——A 进程刷新
   * 一次就可能删掉 B 进程正要处理的那份。
   */
  scan({ limit = MAX_CHECKPOINTS } = {}) {
    const maxEntries = Math.max(
      1,
      Math.min(200, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : MAX_CHECKPOINTS),
    );
    const entries = [];
    for (const checkpoint of this.checkpoints.list(maxEntries)) {
      if (entries.length >= maxEntries) break;
      const run = this.#runOf(checkpoint.runId);
      if (!run) {
        // 内存与磁盘都没有：可能是被保留策略清掉了，也可能是另一个进程
        // 刚建、还没来得及落盘。不删——一个只读的列表请求不该删别人的文件。
        continue;
      }
      // 本进程正在执行：这不是「被打断」。只看 ownerPid 会把它列进来，
      // 用户刷新一下页面就多出一条提示，点下去就是双跑。
      if (this.#isRunning(run)) continue;
      if (run.ownerPid && run.ownerPid !== process.pid && pidAlive(run.ownerPid)) continue;
      const plan = planRecovery(checkpoint, { maxAutoAttempts: this.maxAutoAttempts });
      // 用户点过停止（或被取消）的运行不该被建议「继续」。
      if (run.cancelled) continue;
      // 启动时 `adoptOrphanRuns` 已经把非终态记录统一收敛成 FAILED。所以
      // 「终态」不能直接当成「不需要恢复」——要看它是正常结束，还是被当成
      // 孤儿收掉的。后者恰恰是最需要恢复的那一类。
      if (isTerminal(run.state)) {
        if (!orphanedByStartup(run) || plan.action === 'nothing') continue;
      } else if (plan.action === 'nothing') {
        // 还在跑、但检查点里没有任务：多半是正在拆解。不能删它的检查点
        // （那等于把正在发生的运行踢出恢复列表），也不该列成「可恢复」。
        continue;
      }
      // 列出来的都受保护：等用户确认的那份不该被后续运行的数量裁剪挤掉。
      this.checkpoints.protect(run.id);
      entries.push({
        runId: run.id,
        prompt: checkpoint.prompt,
        cwd: checkpoint.cwd,
        projectId: checkpoint.projectId,
        updatedAt: checkpoint.updatedAt,
        action: plan.action,
        reason: plan.reason,
        counts: {
          reuse: plan.reuse.length,
          pending: plan.pending.length,
          interrupted: plan.interrupted.length,
          failed: plan.failed.length,
          blocked: plan.blocked.length,
        },
        blockedTasks: [...plan.interrupted, ...plan.failed, ...plan.blocked].slice(0, 12),
        // 让界面与 CLI 能区分「可以一键恢复」和「需要先确认」。
        needsConfirmation: plan.action === 'manual',
      });
    }
    return entries;
  }

  /** 自动恢复所有 `auto` 条目。默认关闭，只在显式开启时调用。 */
  async autoRecoverAll({ limit = 3 } = {}) {
    const done = [];
    for (const entry of this.scan()
      .filter((item) => item.action === 'auto')
      .filter((item) => {
        // 自动恢复不能无人值守地重跑 trial（消耗真实 Harness/写工作区）；
        // 用户仍可在恢复列表里手动确认。旧记录无 kind 时按正式 run 处理。
        try {
          return this.#runOf(item.runId)?.kind !== 'trial';
        } catch {
          return true;
        }
      })
      .slice(0, limit)) {
      try {
        const result = await this.recover(entry.runId, { reason: '进程异常退出后自动恢复' });
        done.push({ runId: entry.runId, ok: result.ok !== false, childRunId: result.run?.id || null });
      } catch (error) {
        done.push({ runId: entry.runId, ok: false, error: String(error?.message || error) });
      }
    }
    return done;
  }

  /**
   * 启动时的自动恢复入口（A-406 第 4、5 条）。
   *
   * 这是一道**开关闸**：`autoResume` 没打开就什么都不做，且返回 `skipped` 让
   * 调用方知道「没跑」而不是「跑了 0 个」。以前这个开关只存进了构造函数、
   * 没有任何地方读——README 里「还没接线」说的就是这件事。
   *
   * 只动 `action === 'auto'` 的条目：有中断/失败节点、需要人工确认的那类
   * 不会自己开跑，否则等于替用户决定「可以重跑那些可能已经写了半截的东西」。
   */
  async maybeAutoRecover({ limit = 3 } = {}) {
    if (this.autoResume !== true) return { skipped: true, done: [] };
    return { skipped: false, done: await this.autoRecoverAll({ limit }) };
  }

  /**
   * 恢复一次运行。
   *
   * @param {string} runId 被打断的运行
   * @param {{force?: boolean, reason?: string}} options
   *   `force` 表示用户已经确认「中断的节点可以重跑」，跳过安全检查。
   */
  async recover(runId, { force = false, reason = '' } = {}) {
    // 同一父运行同时只允许一次恢复：两个并发请求都会读到「还没恢复」，
    // 各自把节点回灌一遍并起一个子运行——正是本功能要防的重复执行。
    if (this.#inflight.has(runId)) {
      throw new HttpError(409, '这次运行已经在恢复中，等它开始后再试', 'recovery_in_progress');
    }
    // 进程内互斥挡不住第二个进程：CLI 与桌面端共用同一份检查点目录时，
    // 两边都会通过校验并各起一个子运行。用 O_EXCL 的锁文件做跨进程闸。
    const lock = this.#acquireLock(runId);
    if (!lock.ok) {
      throw new HttpError(409, lock.reason || '这次运行已经在恢复中，等它开始后再试', 'recovery_in_progress');
    }
    this.#inflight.add(runId);
    try {
      return await this.#recoverUnlocked(runId, { force, reason });
    } finally {
      this.#inflight.delete(runId);
      this.#releaseLock(lock.path);
    }
  }

  /** 跨进程恢复锁：目录里一个 `.lock.<runId>` 文件，O_EXCL 创建。 */
  #acquireLock(runId) {
    const file = path.join(this.checkpoints.dir, `.lock.${runId}`);
    const tryCreate = () => {
      try {
        const fd = fs.openSync(file, 'wx', 0o600);
        fs.writeSync(fd, String(process.pid));
        fs.closeSync(fd);
        return { ok: true, path: file };
      } catch (error) {
        return { ok: false, path: file, code: error?.code || '', error };
      }
    };
    let result = tryCreate();
    if (result.ok) return result;
    if (result.code !== 'EEXIST')
      return { ok: false, path: '', reason: `无法创建恢复锁：${result.error?.message || result.error}` };
    // 锁可能是崩溃进程留下的：读 pid，进程已死就清掉重试一次。
    try {
      const pid = Number(fs.readFileSync(file, 'utf8').trim());
      const stale = Number.isFinite(pid) && pid > 0 ? !pidAlive(pid) : true;
      if (stale) {
        fs.unlinkSync(file);
        result = tryCreate();
        if (result.ok) return result;
      }
    } catch {
      /* 读不到/删不掉：按“有人正在恢复”处理 */
    }
    return { ok: false, path: '', reason: '另一个 icolink 进程正在恢复这次运行' };
  }

  #releaseLock(file) {
    if (!file) return;
    try {
      fs.unlinkSync(file);
    } catch {
      /* 已经没了或删不掉：下次启动按陈旧锁处理 */
    }
  }

  async #recoverUnlocked(runId, { force = false, reason = '' } = {}) {
    const checkpoint = this.checkpoints.read(runId);
    if (!checkpoint) {
      throw new HttpError(404, '没有这次运行的检查点，无法恢复', 'checkpoint_missing');
    }
    // 别的进程创建的运行不在本进程内存里：走与 scan() 同一条读盘回退。
    // 以前这里只查内存，查不到就**把检查点删掉**再报 404——列表里明明显示
    // 可恢复，点下去却把逐节点状态毁了。
    const run = this.#runOf(runId);
    if (!run) {
      throw new HttpError(404, '找不到这次运行', 'run_missing');
    }
    if (this.#isRunning(run)) {
      throw new HttpError(409, '这次运行还在本进程里执行，不能恢复', 'run_running');
    }
    // ownerPid 检查不再以「非终态」为前提：终态只说明 worker 跑完了，
    // 不代表另一个进程没有在它上面做恢复。
    if (run.ownerPid && run.ownerPid !== process.pid && pidAlive(run.ownerPid)) {
      throw new HttpError(409, '这次运行由另一个 icolink 进程持有，不能在这里恢复', 'run_owned_elsewhere');
    }

    const plan = planRecovery(checkpoint, { maxAutoAttempts: this.maxAutoAttempts });
    if (plan.action === 'nothing') {
      this.#settle(run, { state: 'nothing', reason: plan.reason, plan });
      this.checkpoints.remove(runId);
      return { ok: true, nothing: true, plan };
    }
    if (plan.action === 'manual' && !force) {
      this.#settle(run, {
        state: 'manual',
        reason: plan.reason,
        plan,
        blocked: [...plan.interrupted, ...plan.failed, ...plan.blocked],
      });
      return {
        ok: false,
        needsConfirmation: true,
        plan,
        error: plan.reason,
      };
    }

    // 检查点里的节点状态比运行记录新（记录只在结束时写全图），先回灌：
    // 否则续跑计划看到的还是「什么都没跑」，会把完成过的任务全部重做。
    this.#rehydrate(run, checkpoint);
    if (!isTerminal(run.state)) {
      this.store.finishRun(run.id, 'FAILED', '进程中断，准备恢复');
    }

    const attempt = (Number(checkpoint.recovery?.attempt) || 0) + 1;
    const recovery = {
      // 子运行自己的结论就是「已恢复」。漏了这个字段，store 的清洗会把它
      // 默认成 manual，界面会把一条正常的恢复显示成「等人确认」。
      state: 'resumed',
      fromRunId: run.id,
      reason: reason || plan.reason,
      // 稳定 code + 参数（A-10 收尾）：界面按当前语言拼恢复说明，不反查中文整句。
      ...recoveryReasonRef(reason, plan),
      attempt,
      at: new Date().toISOString(),
      // 恢复时重跑的范围：中断的（可能半写）与失败的任务。已完成的上游复用。
      rerun: [...plan.interrupted, ...plan.failed].slice(0, 32),
      reused: plan.reuse.slice(0, 32),
      forced: force === true,
    };

    let child = null;
    try {
      child = await this.orchestrator.resumeRun(run.id, {
        harnessIds: checkpoint.harnessIds,
        ...notePatch(
          'run_recovered',
          {
            reasonCode: recovery.reasonCode,
            reasonParams: recovery.reasonParams,
            reason: recovery.reason,
          },
          `恢复：${recovery.reason}`,
        ),
        recovery,
      });
    } catch (error) {
      // 续跑起不来（例如成果核对判定无法继续）：保留检查点，把原因说清楚。
      // `attempt` 必须跟着落进记录与检查点：否则确定性失败（执行者全卸载之类）
      // 每次启动都会被 autoRecoverAll 重试一遍，maxAutoAttempts 形同虚设。
      this.#settle(run, {
        state: 'manual',
        reason: String(error?.message || error),
        plan,
        blocked: [...plan.interrupted, ...plan.failed],
        attempt,
      });
      this.checkpoints.patchRecovery(run.id, {
        state: 'failed',
        reason: String(error?.message || error).slice(0, 300),
        attempt,
        at: new Date().toISOString(),
      });
      throw error;
    }

    this.#settle(run, {
      state: 'resumed',
      reason: recovery.reason,
      plan,
      childRunId: child.id,
      at: recovery.at,
      attempt,
    });
    // 父运行的检查点到此为止：恢复出来的运行有自己的检查点，留着旧的只会
    // 让「可恢复列表」里多一条已经处理过的记录。
    this.checkpoints.remove(run.id);
    return { ok: true, plan, run: child };
  }

  /** 放弃恢复：删检查点，把原因记在运行上。 */
  drop(runId, { reason = '用户放弃了恢复' } = {}) {
    // 与 recover() 同一把跨进程锁：另一个进程正在恢复这条运行的时候，
    // 本进程不能把同一份检查点删掉——两边会得出互相矛盾的结论。
    const lock = this.#acquireLock(runId);
    if (!lock.ok) {
      throw new HttpError(409, lock.reason || '另一个 icolink 进程正在处理这次运行', 'recovery_in_progress');
    }
    try {
      const run = this.#runOf(runId);
      // 别的进程正在跑 / 本进程正在跑：不许删它的检查点，也不许把它收成失败。
      if (run) {
        if (this.#isRunning(run)) {
          throw new HttpError(409, '这次运行还在本进程里执行，不能放弃恢复', 'run_running');
        }
        if (run.ownerPid && run.ownerPid !== process.pid && pidAlive(run.ownerPid)) {
          throw new HttpError(409, '这次运行由另一个 icolink 进程持有', 'run_owned_elsewhere');
        }
      }
      this.checkpoints.remove(runId);
      if (run) {
        if (!isTerminal(run.state)) {
          this.store.finishRun(run.id, 'FAILED', reason);
        }
        this.#settle(run, { state: 'dropped', reason });
      }
      return { ok: true };
    } finally {
      this.#releaseLock(lock.path);
    }
  }

  /** 把检查点里的节点状态、设计图与质量报告回灌进运行记录。 */
  #rehydrate(run, checkpoint) {
    const tasks = (Array.isArray(checkpoint.tasks) ? checkpoint.tasks : []).map((task) => ({
      ...task,
      // 恢复前把中断中的节点标成失败：否则续跑会把它当成「还在跑」而阻塞下游。
      status: task.status === 'RUNNING' || task.status === 'RETRYING' ? 'FAILED' : task.status,
      error: task.error || (task.status === 'RUNNING' || task.status === 'RETRYING' ? '进程中断' : ''),
    }));
    const patch = {
      graph: {
        tasks,
        nodeMap: checkpoint.nodeMap || null,
        progress: checkpoint.progress || null,
        truncated: 0,
        ok: false,
      },
    };
    // A-03：检查点里带了 quality 就回灌；运行记录已有更新结果时不覆盖。
    // 旧检查点没有该字段时保持原样（兼容），恢复后重跑会重新计算质量。
    if (!run.quality && checkpoint.quality && typeof checkpoint.quality === 'object') {
      patch.quality = checkpoint.quality;
    }
    this.store.updateRun(run.id, patch);
  }

  /** 在运行记录上写恢复结论，并推一条事件。 */
  #settle(
    run,
    { state, reason, plan = null, childRunId = '', blocked = [], at = new Date().toISOString(), attempt = 0 },
  ) {
    const recovery = {
      state,
      reason: String(reason || '').slice(0, 300),
      at,
      attempt: Number(attempt) || Number(run.recovery?.attempt) || 0,
      childRunId: childRunId || '',
      blocked: blocked.slice(0, 12),
      counts: plan
        ? {
            reuse: plan.reuse.length,
            pending: plan.pending.length,
            interrupted: plan.interrupted.length,
            failed: plan.failed.length,
            blocked: plan.blocked.length,
          }
        : null,
    };
    this.store.setRecovery(run.id, recovery);
    return recovery;
  }
}
