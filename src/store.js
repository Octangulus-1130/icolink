import { EventEmitter } from 'node:events';
import path from 'node:path';
import { HOME_DATA_DIR, MAX_ROUNDS, clampInt, newId, normalizeRounds, nowIso, redact } from './util.js';
import { sanitizeNoteParts } from './note-parts.js';
import { sanitizeStepRole } from './roles.js';
import { redactBoundedText, redactValue } from './redact-value.js';
import { summarizeTitle } from './title.js';
import { RUN_SCHEMA, buildArtifactIndex, relationProblems, toIndexEntry } from './storage/records.js';
import { SessionFiles } from './storage/session-files.js';
import { OUTCOMES, STATES, canTransition, isActive, isTerminal, normalizeState } from './status.js';
import { MAX_EVENTS, MAX_STEP_OUTPUT, STEP_RAW_META_KEYS } from './store/constants.js';
import { publicEvent, publicRun } from './store/public-shape.js';
import { applyActivityEvent, sanitizeActivitySnapshot } from './activity.js';
import { sanitizeRawRecord } from './raw-store.js';
import {
  collectFailures,
  safeTimeout,
  sanitizeStoredRun,
  sanitizeBudget,
  sanitizeTaskGraph,
  sanitizeDesignGraph,
  sanitizeMaterials,
  sanitizeCrossProject,
  sanitizeDependsOn,
  sanitizeCitations,
  sanitizeRecovery,
  sanitizeQuality,
  sanitizeSources,
  sanitizeResume,
  sanitizeBranch,
  sanitizePermission,
  sanitizeEnvPolicy,
  sanitizeContextStats,
  sanitizeFailure,
  sanitizeStepRawMeta,
  sanitizeSandbox,
  sanitizeLimits,
  sanitizeUserDecision,
  sanitizeRunKind,
  sanitizeRunLineage,
  sanitizeApprovals,
  sanitizeAskUsers,
  clearOrphanApprovals,
  sanitizeSteerLog,
  sanitizeWorkspaceIsolation,
  sanitizeMergeReport,
} from './store/sanitizers.js';
import { sanitizeRunFollowup } from './store/followup-shape.js';
import { normalizeStepUsage } from './usage-normalize.js';
import { sanitizeForkMeta, sanitizeThreadBase, sanitizeThreadLocks, sanitizeThreadPins } from './thread.js';
import { sanitizeThreadRefs } from './thread-refs.js';
import { sanitizeWorkflowAttribution } from './workflows/run-meta.js';
import { sanitizeDecisionGate } from './decision-gate.js';
import { sanitizeFindingDecisions } from './task-graph/findings.js';
import {
  sanitizeStoredRelaySegments,
  sanitizeStoredRoundtableRoles,
  sanitizeRoundtableRoleSpec,
  sanitizeRoleFindings,
  sanitizeRoleVote,
} from './collab-inputs.js';
import { EventSpillWriter, eventsEnabledForRun, sanitizeEventsSettings } from './event-spill.js';

const persistFlag = (value) => (typeof value === 'boolean' ? value : null);

export { MAX_EVENTS, MAX_STEP_OUTPUT, publicEvent, publicRun };

const DISK_OUTPUT_LIMIT = MAX_STEP_OUTPUT;

/** P1-6：进程重启后决定闸门没有等待者，孤儿收尾时清掉 pending。 */
function clearOrphanDecisionGate(run) {
  if (run.decisionGate && typeof run.decisionGate === 'object') {
    run.decisionGate = { ...run.decisionGate, pending: false, cancelled: true };
  }
}

const MAX_RUNS = 40;
// 保留策略的可调范围（P-301）。下限 4 是「侧栏至少还能看出趋势」；
// 上限 500 是「统计要读得完、单个会话文件不至于离谱」，不是技术极限。
const MIN_RETENTION_RUNS = 4;
const MAX_RETENTION_RUNS = 500;
// 非终态记录不参与保留裁剪，但也不能无限加载：崩溃残留/手工文件可能堆积。
const MAX_ACTIVE_LOAD = 500;
// 磁盘上的第二道闸（P-301）：条数之外再看总字节。
//
// 这条注释以前写的是「单步输出上限 6000 字」，那已经是旧值：C03 之后单步与
// 汇总都与内存对齐到 2 MB。一次跑满 32 个任务的运行，光输出就能到几十 MB——
// 条数管不住体积，所以字节闸必须独立存在；裁剪时还会优先保住运行中的记录
// （见 prune 的 protectedIds）。
const MAX_STORE_BYTES = 64 * 1024 * 1024;
/**
 * 把「历史保留条数」收敛到合法区间。
 *
 * 配置层与存储层共用这一个函数：两处各写一套 clamp，迟早会出现「设置里存了
 * 200、存储层又按 40 裁」这种对不上的情况。
 */
export function normalizeRetentionRuns(value, fallback = MAX_RUNS) {
  return clampInt(value, MIN_RETENTION_RUNS, MAX_RETENTION_RUNS, fallback);
}

// 一次运行不可能挂这么久。超过这个岁数还在 running，就别再信 ownerPid 了 ——
// 进程号会被回收，机器重启后同一个号很可能已经发给别的进程。
const ORPHAN_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** 这个进程号现在还活着吗。EPERM 说明进程在、只是不归我管，同样算活着。 */
/** 写入 ownerPid 补丁：只接受正整数 pid，非法值保留旧值（P1-7）。 */
function applyOwnerPidPatch(run, patch) {
  if (!patch || patch.ownerPid === undefined) return;
  const ownerPid = Number(patch.ownerPid);
  if (Number.isInteger(ownerPid) && ownerPid > 0) run.ownerPid = ownerPid;
}

export function pidAlive(pid) {
  const value = Number(pid);
  if (!Number.isInteger(value) || value <= 0) return false;
  try {
    process.kill(value, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}
const SESSIONS_FILE = path.join(HOME_DATA_DIR, 'sessions.json');

/**
 * 落盘前要单独脱敏的字段名。
 *
 * 这些字段装的是**句子**：命令原文、网关报错、退出原因。它们最可能夹带密钥，
 * 而且没有人会给它们加一层脱敏——输出流有 StreamRedactor 守着，这些字段以前
 * 是裸写的。`output` 不在此列：它本来就是脱敏器的产物，MB 级字符串再扫一遍
 * 只会让每次落盘白白多花十几毫秒。
 */
const REDACTED_KEYS = ['error', 'reason', 'note', 'message', 'detail', 'label', 'title'];

function redactFields(source) {
  if (!source || typeof source !== 'object') return source;
  const out = { ...source };
  for (const key of REDACTED_KEYS) {
    if (typeof out[key] === 'string') out[key] = redact(out[key]);
  }
  return out;
}

/** 落盘步骤/汇总：顶层与失败原因都脱敏，输出按磁盘上限截断。 */
function serializeStoredStep(step) {
  if (!step || typeof step !== 'object') return step;
  const safe = redactFields(step);
  for (const key of [
    'id',
    'harnessId',
    'name',
    'monogram',
    'role',
    'taskId',
    'stateAt',
    'startedAt',
    'endedAt',
  ]) {
    if (typeof safe[key] === 'string') safe[key] = redact(safe[key]);
  }
  safe.failure = sanitizeFailure(step.failure);
  safe.output = typeof step.output === 'string' ? redactBoundedText(step.output, DISK_OUTPUT_LIMIT) : '';
  safe.thinking =
    typeof step.thinking === 'string' ? redactBoundedText(step.thinking, DISK_OUTPUT_LIMIT) : '';
  return safe;
}

/** 试运行（kind='trial'）不计入正式运行的保留/加载额度（C-02 复审修复）。 */
const isTrialRun = (run) => sanitizeRunKind(run?.kind) === 'trial';

export class Store {
  constructor(file = SESSIONS_FILE, options = {}) {
    this.file = file;
    this.runs = new Map();
    this.bus = new EventEmitter();
    this.bus.setMaxListeners(64);
    this.persistTimer = null;
    // 分文件存储（P-301）：索引仍写在 `file`（默认 sessions.json），
    // 每条运行落在同目录的 `runs/<id>.json`。
    this.storage = new SessionFiles(file, {
      // 构造层保留「想设多少就多少」的能力（测试与嵌入式调用需要小上限）；
      // 设置入口 setRetention 才按 4–500 收敛。生产装配传的是已 sanitize 的值。
      maxRuns: Number.isFinite(Number(options.maxRuns)) ? Number(options.maxRuns) : MAX_RUNS,
      maxBytes: Number.isFinite(Number(options.maxBytes)) ? Number(options.maxBytes) : MAX_STORE_BYTES,
    });
    // 脏集合：只重写这次真的变过的运行。没有它，「分文件」就只剩形式——
    // 每 1.2 秒仍然会把 40 份记录各写一遍。
    this.dirty = new Set();
    // 从 v1 迁移时的备份路径，给 doctor 与日志看。
    this.archivedLegacy = '';
    // 索引里有条目但文件不在（被手工删过 / 拷贝到一半），启动时重建过索引。
    this.storeRepaired = false;
    // 索引认不出来又读不到记录：保持现场不动，等人工处理。
    this.storeUnsupported = false;
    // 最近一次落盘失败的原因。定时器里吞掉异常不能让失败无声无息。
    this.lastPersistError = '';
    // 加载阶段跳过了多少坏记录/丢了多少文件（统计要据此标 degraded）。
    this.loadSkipped = 0;
    this.loadMissing = 0;
    // 观察者（A-410 的审计流）。刻意做成可选、且**只能收事件**：
    // Store 不反过来依赖审计模块，也就不会因为审计写坏而改变状态机行为。
    this.observer = null;
    // 观察者最近一次抛出的异常。审计是旁路，但它坏了必须能被发现。
    this.observerError = '';
    // Phase 4：跨运行的终态事件监听（runComplete 触发器）。集合有界且调用方
    // 自己负责退订；监听器抛错不影响状态机与持久化。
    this.eventListeners = new Set();
    // C3：事件按需落盘（默认关闭）；每个开启的运行持有小缓冲写入器。
    this.eventsSettingsProvider =
      typeof options.eventsSettings === 'function' ? options.eventsSettings : null;
    this.eventWriters = new Map();
    this.eventFlushTimer = null;
    this.lastEventSpillError = '';
    this.#load();
  }

  #eventSettings() {
    let raw = null;
    try {
      raw = this.eventsSettingsProvider ? this.eventsSettingsProvider() : null;
    } catch {
      raw = null;
    }
    return sanitizeEventsSettings(raw);
  }

  #closeEventWriter(runId, { flush = false } = {}) {
    const writer = this.eventWriters.get(runId);
    if (!writer) return;
    this.eventWriters.delete(runId);
    if (flush) {
      try {
        writer.flush();
      } catch (error) {
        this.lastEventSpillError = String(error?.message || error);
      }
    }
    writer.closed = true;
  }

  #scheduleEventFlush() {
    if (this.eventFlushTimer) return;
    this.eventFlushTimer = setTimeout(() => {
      this.eventFlushTimer = null;
      this.flushEventSpills();
    }, 30);
    this.eventFlushTimer.unref?.();
  }

  /** 强制刷新事件缓冲（persist/finish/对外切换都会调用）；失败只记录不抛。 */
  flushEventSpills() {
    if (this.eventFlushTimer) {
      clearTimeout(this.eventFlushTimer);
      this.eventFlushTimer = null;
    }
    for (const writer of this.eventWriters.values()) {
      try {
        writer.flush();
      } catch (error) {
        this.lastEventSpillError = String(error?.message || error);
      }
    }
  }

  /** 按需把一条事件排队进每 run 写入器；首次启用先回填当前内存窗口（按 seq 去重）。 */
  #spillEvent(run, item) {
    try {
      const settings = this.#eventSettings();
      const enabled = eventsEnabledForRun(run, settings);
      const existing = this.eventWriters.get(run.id) || null;
      if (!enabled) {
        if (existing) this.#closeEventWriter(run.id, { flush: true });
        return;
      }
      let writer = existing;
      if (!writer) {
        writer = new EventSpillWriter({ runsDir: this.storage.runsDir, runId: run.id, limits: settings });
        writer.init();
        this.eventWriters.set(run.id, writer);
        writer.enqueueMany(run.events);
      } else {
        writer.limits = settings;
        writer.enqueue(item);
      }
      this.#scheduleEventFlush();
    } catch (error) {
      this.lastEventSpillError = String(error?.message || error);
      this.eventWriters.delete(run.id);
    }
  }

  /**
   * 单 run 事件落盘开关（C3）。返回 `{ run, enabled, continued }` 或 null。
   * 开启时回填当前内存窗口并立即 flush；关闭时停止写入但保留已有文件。
   */
  setEventsPersist(runId, enabled) {
    const mem = this.runs.get(runId) || null;
    const run = mem || this.readSanitized(runId);
    if (!run) return null;
    const next = enabled === true;
    run.persistEvents = next;
    const settings = this.#eventSettings();
    if (next) {
      try {
        let writer = this.eventWriters.get(runId) || null;
        if (writer?.error) {
          this.eventWriters.delete(runId);
          writer = null;
        }
        if (!writer) {
          writer = new EventSpillWriter({ runsDir: this.storage.runsDir, runId, limits: settings });
          writer.init();
          this.eventWriters.set(runId, writer);
        }
        writer.limits = settings;
        writer.enqueueMany(run.events);
        writer.flush();
        this.lastEventSpillError = '';
      } catch (error) {
        this.lastEventSpillError = String(error?.message || error);
      }
    } else {
      this.#closeEventWriter(runId, { flush: true });
    }
    const continued = Boolean(mem) && !isTerminal(run.state);
    if (mem) {
      this.#emit(runId, { t: 'run', run: publicRun(run) });
      this.#schedulePersist(runId);
    } else {
      try {
        this.storage.saveRun(this.#serialize(run));
      } catch (error) {
        this.lastPersistError = String(error?.message || error);
      }
    }
    return { run, enabled: next, continued };
  }

  #load() {
    const { records, legacy, repaired, missing, unsupported } = this.storage.load();
    this.loadMissing = Number(missing) || 0;
    // 先 sanitize 再排序/截断。反过来的话，一条坏记录会占掉一个名额：
    // 排在它后面的合法老记录不加载，下一次 persist 还可能把它的文件裁掉。
    const sanitized = [];
    let skipped = 0;
    for (const item of records) {
      try {
        const run = sanitizeStoredRun(item);
        if (run) sanitized.push(run);
        else skipped += 1;
      } catch {
        skipped += 1;
      }
    }
    this.loadSkipped = skipped;

    const newestFirst = (a, b) => String(b.createdAt).localeCompare(String(a.createdAt));
    // 非终态优先：保留上限可以小到 4，而并发上限默认 6、最大 12。
    // 先按条数切原始记录，会把正在跑的运行切掉；重启后它们还会被当成孤儿删掉。
    const activeAll = sanitized.filter((run) => !isTerminal(run.state)).sort(newestFirst);
    const active = activeAll.slice(0, MAX_ACTIVE_LOAD);
    if (activeAll.length > active.length) {
      console.warn(
        `[icolink] 非终态记录过多（${activeAll.length}），本次只加载最新的 ${MAX_ACTIVE_LOAD} 条；其余保留在磁盘上。`,
      );
    }
    const activeFormal = active.filter((run) => !isTrialRun(run));
    const activeTrials = active.filter(isTrialRun);
    const terminalAll = sanitized.filter((run) => isTerminal(run.state)).sort(newestFirst);
    const terminalFormal = terminalAll.filter((run) => !isTrialRun(run));
    const terminalTrials = terminalAll.filter(isTrialRun);
    // 正式运行与 trial 各自使用独立额度：trial 再多也不能挤掉正式记录。
    const room = Math.max(0, this.storage.maxRuns - activeFormal.length);
    const trialRoom = Math.max(0, this.storage.maxRuns - activeTrials.length);
    for (const run of active) this.runs.set(run.id, run);
    for (const run of terminalFormal.slice(0, room)) this.runs.set(run.id, run);
    for (const run of terminalTrials.slice(0, trialRoom)) this.runs.set(run.id, run);

    if (unsupported) {
      // 索引存在但认不出（降级运行写的新 schema、字段被手工改错），且目录里
      // 也没有可读记录。此时**一个字节都不动**：按记录回写会把运行文件覆盖成
      // 空壳，而备份里只剩索引，救不回来。留给人看。
      this.storeUnsupported = true;
      console.warn(`[icolink] ${this.file} 的格式无法识别，已保持原样；新的运行会另写索引前先备份它。`);
      return;
    }

    if (!legacy && !repaired) return;
    if (missing > 0) {
      this.storeRepaired = true;
      console.warn('[icolink] 索引里有条目对应的记录文件已丢失，索引已按实际文件重建。');
    }

    if (legacy) {
      // 顺序很要紧：先把每条运行写成独立文件，再归档旧文件，最后写索引。
      // 任何一步崩了，sessions.json 仍是完整的 v1 文件，下次启动重跑迁移即可；
      // 反过来「先改名再回写」会在中途崩溃时留下半个历史，而且无从恢复。
      for (const run of [...this.runs.values()]) {
        // 磁盘上已经有更完整的一份（步骤更多），就不拿这份更空的去覆盖。
        // 这条守的是「降级程序回写的空壳 v1」：它会带着 0 步骤、空 prompt，
        // 一旦覆盖，真正的输出就没了——而备份里也只有空壳。
        const existing = this.storage.readRun(run.id);
        if (existing && (existing.steps?.length || 0) > (run.steps?.length || 0)) {
          const better = sanitizeStoredRun(existing);
          if (better) this.runs.set(run.id, better);
          continue;
        }
        this.storage.saveRun(this.#serialize(run));
      }
      const entries = [...this.runs.values()].map(toIndexEntry);
      this.archivedLegacy = this.storage.archiveLegacy();
      this.storage.saveIndex(entries);
      console.warn(
        `[icolink] 会话记录已迁移到分文件存储，原文件保留为 ${this.archivedLegacy || '(未备份)'}。`,
      );
      return;
    }

    // 自愈（索引丢了 / 有索引外的文件）：把内存里的每一条重新写一遍，
    // 只写索引会让下次启动找不到记录。
    for (const id of this.runs.keys()) this.dirty.add(id);
    this.persist();
  }

  #emit(runId, event) {
    const run = this.runs.get(runId);
    if (run) this.bus.emit(runId, event);
    if (this.eventListeners.size) {
      for (const listener of this.eventListeners) {
        try {
          listener(runId, event);
        } catch {
          /* 监听器异常不阻断运行状态机 */
        }
      }
    }
  }

  /** Phase 4：监听全部运行事件（runComplete 触发器使用）；返回退订函数。 */
  onEvent(listener) {
    if (typeof listener !== 'function') return () => {};
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  /**
   * 通知观察者（审计）。三层保护：
   *   1. 没有观察者就立刻返回；
   *   2. 观察者没有这个方法就跳过——它只需要实现关心的那几个；
   *   3. 抛异常一律吞掉并记下原因：审计写不进去，不能让正在跑的任务跟着挂。
   *
   * 反过来做的代价是：一次 EPERM 就能让整次运行停在「状态对但没人知道为什么」。
   */
  #notify(name, ...args) {
    const observer = this.observer;
    if (!observer || typeof observer[name] !== 'function') return;
    try {
      observer[name](...args);
      // 成功一次就清掉旧错误：否则「审计坏了」会永远挂在 status 上，
      // 运维学会忽略它之后，真坏了也没人看。
      if (this.observerError) this.observerError = '';
    } catch (error) {
      this.observerError = String(error?.message || error);
    }
  }

  #schedulePersist(runId = '') {
    if (runId) this.dirty.add(runId);
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      // 定时器里的异常没人接：一次 EPERM（杀软正在读文件）不该让整个进程退出。
      try {
        this.persist();
      } catch (error) {
        this.lastPersistError = String(error?.message || error);
      }
    }, 1200);
    this.persistTimer.unref?.();
  }

  /** 事件是状态机的副产品：任何一次真实变化都必须留下一条，前端才有得解释。 */
  #pushEvent(run, event) {
    this.dirty.add(run.id);
    const item = { ...event, seq: ++run.seq };
    run.events.push(item);
    if (run.events.length > MAX_EVENTS) run.events.splice(0, run.events.length - MAX_EVENTS);
    // 事件落盘只排队进小缓冲，不在状态机热路径做同步磁盘 I/O。
    this.#spillEvent(run, item);
    // 审计在裁剪之后拿：它要的是「发生过什么」，与内存里留不留得住无关。
    this.#notify('onEvent', item, run);
    this.bus.emit(run.id, { t: 'state', event: publicEvent(item) });
    return item;
  }

  /**
   * 状态变化的唯一入口。
   *
   * 所有 updateRun/updateStep/updateSynthesis/finishRun 都从这里过，才能保证
   * 「变化必有事件」和「终态不回退」不是靠调用方自觉。回退请求不会抛异常：
   * 一次编排正跑到一半，为了一条非法状态把整轮打断更糟。这里拒绝、记账、
   * 继续用旧状态，事件里带 rejected 标记，自查时能看见。
   */
  #record(run, kind, entity, next, meta = {}) {
    const from = entity.state || null;
    const at = meta.at || nowIso();
    const base = {
      kind,
      id: entity.id || '',
      name: entity.name || '',
      harnessId: entity.harnessId || '',
      from,
      at,
      reason: meta.reason || '',
    };
    if (from === next) return false;
    if (!canTransition(from, next, { reopen: meta.reopen === true })) {
      this.#pushEvent(run, {
        ...base,
        state: from,
        attempted: next,
        rejected: true,
        reason: 'state_regression',
      });
      return false;
    }
    entity.state = next;
    entity.stateAt = at;
    if (kind !== 'run' && (next === STATES.RUNNING || isTerminal(next))) entity.waitingOn = null;
    run.updatedAt = at;
    // `extra` 让「同一次 patch 里一起写进来的终态字段」跟着事件走。
    // 不加这条的话，观察者从 `entity` 上读到的是**赋值前**的值：
    // durationMs / exitCode / failure 会在 #record 之后才写，审计里全是 0 与空。
    this.#pushEvent(run, { ...base, state: next, ...(meta.extra || {}) });
    return true;
  }

  /** 一份运行记录落盘前的样子：脱敏、截断，并补上关系索引。 */
  #serialize(run) {
    const graph = sanitizeTaskGraph(run.graph);
    const events = (Array.isArray(run.events) ? run.events : []).map((event) => redactValue(event));
    const failures = (Array.isArray(run.failures) ? run.failures : []).map((item) => redactValue(item));
    const steps = (Array.isArray(run.steps) ? run.steps : []).map(serializeStoredStep);
    const synthesis = serializeStoredStep(run.synthesis);
    const text = (value, max) => (typeof value === 'string' ? redactBoundedText(value, max) : '');
    const workflow = sanitizeWorkflowAttribution(run);
    const lineage = sanitizeRunLineage(run, { legacyGraphVersion: null });
    const record = {
      schema: RUN_SCHEMA,
      id: run.id,
      kind: sanitizeRunKind(run.kind),
      workflowId: workflow.workflowId,
      workflowName: workflow.workflowName,
      workflowVersion: workflow.workflowVersion,
      workflowFingerprint: workflow.workflowFingerprint,
      workflow: workflow.workflow,
      workflowSnapshot: workflow.workflowSnapshot,
      ...lineage,
      steerLog: sanitizeSteerLog(run.steerLog),
      userDecision: sanitizeUserDecision(run.userDecision),
      findingDecisions: sanitizeFindingDecisions(run.findingDecisions),
      decisionGate: sanitizeDecisionGate(run.decisionGate),
      approvals: sanitizeApprovals(run.approvals, {
        terminal: isTerminal(run.state),
      }),
      reworkRunId:
        typeof run.reworkRunId === 'string' && /^run_[A-Za-z0-9_-]{4,40}$/.test(run.reworkRunId)
          ? run.reworkRunId
          : null,
      threadId: run.threadId,
      turn: run.turn,
      continuedFrom: run.continuedFrom ?? null,
      threadLocks: sanitizeThreadLocks(run.threadLocks),
      threadPins: sanitizeThreadPins(run.threadPins),
      threadBase: sanitizeThreadBase(run.threadBase),
      threadRefs: sanitizeThreadRefs(run.threadRefs),
      forkedFrom: sanitizeForkMeta(run.forkedFrom),
      prompt: redactBoundedText(String(run.prompt || ''), 4000),
      mode: text(run.mode, 20),
      simpleRun: run.simpleRun === true,
      projectId: text(run.projectId, 40),
      cwd: text(run.cwd, 400),
      workspace: text(typeof run.workspace === 'string' ? run.workspace : run.cwd || '', 400),
      archivedAt: typeof run.archivedAt === 'string' && run.archivedAt ? text(run.archivedAt, 40) : null,
      harnessIds: Array.isArray(run.harnessIds)
        ? run.harnessIds
            .filter((id) => typeof id === 'string')
            .slice(0, 12)
            .map((id) => redactBoundedText(id, 40))
        : [],
      state: run.state,
      outcome: run.outcome ? redactBoundedText(String(run.outcome), 20) : null,
      note: redactBoundedText(String(run.note || ''), 400),
      noteParts: sanitizeNoteParts(run.noteParts),
      cancelled: Boolean(run.cancelled),
      rounds: normalizeRounds(run.rounds),
      synthesize: Boolean(run.synthesize),
      synthesizerId: typeof run.synthesizerId === 'string' ? text(run.synthesizerId, 40) : null,
      ...(Array.isArray(run.relaySegments) && run.relaySegments.length
        ? { relaySegments: sanitizeStoredRelaySegments(run.relaySegments) }
        : {}),
      ...(Array.isArray(run.roundtableRoles) && run.roundtableRoles.length
        ? { roundtableRoles: sanitizeStoredRoundtableRoles(run.roundtableRoles) }
        : {}),
      timeoutMs: safeTimeout(run.timeoutMs),
      timeoutExplicit: run.timeoutExplicit === true && safeTimeout(run.timeoutMs) > 0,
      planFallback: run.planFallback === 'broadcast' ? 'broadcast' : 'stop',
      workspaceIsolation: sanitizeWorkspaceIsolation(run.workspaceIsolation),
      mergeReport: sanitizeMergeReport(run.mergeReport),
      parentRunId: typeof run.parentRunId === 'string' && run.parentRunId ? text(run.parentRunId, 40) : null,
      resumedFrom: sanitizeResume(run.resumedFrom),
      branchOf: sanitizeBranch(run.branchOf),
      // 任务图/设计图/材料/质量/引用/恢复/来源/预算全部走同一套落盘清洗：
      // 旧记录或内存里被塞进来的原始字段不能借 `...run` 直接写回磁盘。
      graph,
      design: sanitizeDesignGraph(run.design),
      materials: sanitizeMaterials(run.materials),
      crossProject: sanitizeCrossProject(run.crossProject),
      dependsOn: sanitizeDependsOn(run.dependsOn),
      citations: sanitizeCitations(run.citations),
      recovery: sanitizeRecovery(run.recovery),
      quality: sanitizeQuality(run.quality),
      sources: sanitizeSources(run.sources),
      budget: sanitizeBudget(run.budget),
      permission: sanitizePermission(run.permission),
      envPolicy: sanitizeEnvPolicy(run.envPolicy),
      createdAt: text(run.createdAt, 40),
      updatedAt: text(run.updatedAt, 40),
      startedAt: typeof run.startedAt === 'string' ? text(run.startedAt, 40) : null,
      endedAt: typeof run.endedAt === 'string' ? text(run.endedAt, 40) : null,
      ownerPid: Number.isInteger(Number(run.ownerPid)) && Number(run.ownerPid) > 0 ? Number(run.ownerPid) : 0,
      // 事件、失败清单、重试理由都是「一句话」，逐条过脱敏。它们进的是
      // 会话记录，而会话记录会被导出、被贴进工单——这是最容易漏的一层。
      events,
      persistEvents: persistFlag(run.persistEvents),
      seq: clampInt(run.seq, 0, Number.MAX_SAFE_INTEGER, events.length),
      failures,
      retry: run.retry ? redactValue(run.retry) : null,
      steps,
      synthesis,
    };
    // 产物索引不是新的事实来源，是 `graph.tasks[].artifacts` 的投影：
    // 读的时候不必自己反推「这个文件是谁写的」。
    record.artifacts = buildArtifactIndex(record);
    return record;
  }

  persist() {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    this.flushEventSpills();
    if (this.storeUnsupported) {
      // 认不出的索引马上会被这份新索引覆盖：先整份备份，再允许写。
      this.archivedLegacy = this.storage.archiveLegacy();
      this.storeUnsupported = false;
      console.warn(`[icolink] 无法识别的索引已备份为 ${this.archivedLegacy || '(备份失败)'}，将写入新索引。`);
    }
    const dirty = [...this.dirty];
    this.dirty.clear();
    for (const runId of dirty) {
      const run = this.runs.get(runId);
      try {
        if (run) this.storage.saveRun(this.#serialize(run));
        else {
          this.#closeEventWriter(runId);
          if (!this.storage.removeRun(runId)) {
            // 删不掉就留到下次再试；不能假装成功，否则索引与磁盘会对不上。
            this.dirty.add(runId);
            this.lastPersistError = `删除历史记录失败：${runId}`;
          }
        }
      } catch (error) {
        // 单条写失败不能拖垮其余记录：把它重新标脏，下次再试一次。
        if (run) this.dirty.add(runId);
        this.lastPersistError = String(error?.message || error);
      }
    }

    const entries = [...this.runs.values()].map(toIndexEntry);
    // 正在跑的记录不参与裁剪：删掉一条 running，用户回来只会看到「它不见了」。
    // 代价是极端情况下（并发 12 条 + 上限 5）会短暂超限，这是可接受的：
    // 丢正在进行的记录比多占几 MB 严重得多。
    const protectedIds = [...this.runs.values()].filter((run) => !isTerminal(run.state)).map((run) => run.id);
    try {
      // prune 现在把「删不掉的」单独交回：删不掉的那条要留在索引里，
      // 否则重启时它会被当成索引外记录重新扫回来——看起来像已删记录复活。
      const pruned = this.storage.prune({ entries, protectedIds }) || {};
      const removed = Array.isArray(pruned.removed) ? pruned.removed : [];
      const failed = new Set(Array.isArray(pruned.failed) ? pruned.failed : []);
      if (removed.length) {
        // 内存与磁盘必须一致：只删文件不删内存，下一次 persist 会把它们写回来，
        // 「保留策略」就成了每 1.2 秒复活一次的笑话。
        for (const runId of removed) {
          this.#closeEventWriter(runId);
          this.runs.delete(runId);
        }
      }
      if (failed.size) this.lastPersistError = `有 ${failed.size} 条历史记录删不掉，已保留索引`;
      const gone = new Set(removed);
      this.storage.saveIndex(entries.filter((entry) => !gone.has(entry.id) || failed.has(entry.id)));
    } catch (error) {
      this.lastPersistError = String(error?.message || error);
    }
  }

  /**
   * 新建一条运行记录并推第一条事件。
   *
   * 入参是编排层归一过的启动参数（见 `orchestrator/run-spec.js`），不是 HTTP body。
   *
   * @param {object} input
   * @returns {import('./types.js').RunRecord}
   */
  // eslint-disable-next-line complexity -- 新建运行记录按字段白名单归一化
  createRun(input, options = {}) {
    const askedId =
      typeof options?.id === 'string' && /^run_[A-Za-z0-9_-]{4,40}$/.test(options.id) ? options.id : '';
    const id = askedId || newId('run_');
    const runIdPattern = /^run_[A-Za-z0-9_-]{4,40}$/;
    const threadIdPattern = /^(?:thr_[a-z0-9]{8,16}|run_[A-Za-z0-9_-]{4,40})$/;
    const turn = Number(input.turn);
    const workflow = sanitizeWorkflowAttribution(input);
    const lineage = sanitizeRunLineage(
      {
        draftId: input.draftId,
        draftRevision: input.draftRevision,
        confirmedBy: input.confirmedBy,
        confirmedAt: input.confirmedAt,
        confirmedHash: input.confirmedHash,
        graphVersion:
          input.graphVersion === undefined || input.graphVersion === null ? 1 : input.graphVersion,
        origin: input.origin,
        automation: input.automation,
      },
      { legacyGraphVersion: 1 },
    );
    const run = {
      id,
      // 运行种类（C-02）：真实 Harness 试运行带 kind='trial'，不进正式统计。
      kind: sanitizeRunKind(input.kind),
      // 工作流溯源（C-03）：从模板启动时记录模板/版本/指纹/快照；普通运行留空。
      workflowId: workflow.workflowId,
      workflowName: workflow.workflowName,
      workflowVersion: workflow.workflowVersion,
      workflowFingerprint: workflow.workflowFingerprint,
      workflow: workflow.workflow,
      workflowSnapshot: workflow.workflowSnapshot,
      ...lineage,
      ...(input.steerLog ? { steerLog: sanitizeSteerLog(input.steerLog) } : {}),
      userDecision: sanitizeUserDecision(input.userDecision),
      findingDecisions: sanitizeFindingDecisions(input.findingDecisions),
      ...(input.decisionGate ? { decisionGate: sanitizeDecisionGate(input.decisionGate) } : {}),
      approvals: sanitizeApprovals(input.approvals, { terminal: false }),
      reworkRunId: null,
      // 同一话题的多轮对话（多轮协作）：每轮是一条独立运行记录，靠 threadId 串起来，
      // turn 从 1 递增，continuedFrom 指回上一轮。旧记录 / 首轮运行没有这个字段时，
      // threadId 就是自己的 id，turn 按第 1 轮读。
      threadId:
        typeof input.threadId === 'string' && threadIdPattern.test(input.threadId) ? input.threadId : id,
      turn: Number.isInteger(turn) && turn > 0 ? Math.min(turn, 9999) : 1,
      continuedFrom:
        typeof input.continuedFrom === 'string' && runIdPattern.test(input.continuedFrom)
          ? input.continuedFrom
          : null,
      threadLocks: sanitizeThreadLocks(input.threadLocks),
      threadPins: sanitizeThreadPins(input.threadPins),
      threadBase: sanitizeThreadBase(input.threadBase),
      threadRefs: sanitizeThreadRefs(input.threadRefs),
      forkedFrom: sanitizeForkMeta(input.forkedFrom),
      prompt: redactBoundedText(String(input.prompt || ''), 20000),
      mode: input.mode,
      // G4.2：简单任务只读直跑标记（隔离临时 cwd、无用户材料、受限提示词）。
      simpleRun: input.simpleReadonly === true,
      // 项目归属（P-309）。空串表示「没有指定项目」的历史 / CLI 运行，
      // 不是「默认项目」——两者在筛选时要分开，否则旧记录会被算进某个项目。
      projectId:
        typeof input.projectId === 'string' && /^prj_[a-z0-9]{8,20}$/.test(input.projectId)
          ? input.projectId
          : '',
      cwd: input.cwd,
      // 工作空间归属：与执行 cwd 分开记录——用户没指定工作空间时 cwd 仍有一个
      // 默认落点供 CLI 启动，但会话归到「无归属会话」而不是某个工作空间。
      workspace:
        typeof input.workspace === 'string'
          ? input.workspace.slice(0, 400)
          : typeof input.cwd === 'string'
            ? input.cwd.slice(0, 400)
            : '',
      archivedAt: null,
      harnessIds: Array.isArray(input.harnessIds) ? [...input.harnessIds] : [],
      // 统一状态：创建即 PENDING，交给调度器时转 QUEUED。
      state: STATES.PENDING,
      // 只有 COMPLETED 才写 outcome；其余终态由 state 本身说明问题。
      outcome: null,
      note: '',
      noteParts: [],
      cancelled: false,
      rounds: normalizeRounds(input.rounds),
      synthesize: Boolean(input.synthesize),
      synthesizerId: input.synthesizerId || null,
      ...(Array.isArray(input.relaySegments) && input.relaySegments.length
        ? { relaySegments: sanitizeStoredRelaySegments(input.relaySegments) }
        : {}),
      ...(Array.isArray(input.roundtableRoles) && input.roundtableRoles.length
        ? { roundtableRoles: sanitizeStoredRoundtableRoles(input.roundtableRoles) }
        : {}),
      // 0 表示「这次没指定」，由每个 Harness 自己的配置决定；非 0 才是用户点名的上限。
      timeoutMs: safeTimeout(input.timeoutMs),
      timeoutExplicit: input.timeoutExplicit === true && safeTimeout(input.timeoutMs) > 0,
      // 主管规划连续失败后怎么办：`stop`（默认，停下来让人改规划）或
      // `broadcast`（退回旧行为，把原任务发给所有人）。放在 run 上而不是
      // 全局设置里：它表达的是「这一次我认不认退化」。
      planFallback: input.planFallback === 'broadcast' ? 'broadcast' : 'stop',
      // 批次 7：工作区隔离（默认 shared；仅 task 模式对写文件 maker 任务启用）。
      workspaceIsolation: sanitizeWorkspaceIsolation(input.workspaceIsolation),
      mergeReport: sanitizeMergeReport(input.mergeReport),
      // 任务图与质量报告：跑完还能回答「怎么拆的、派给了谁、哪步没过」。
      graph: sanitizeTaskGraph(input.graph),
      // 设计图（A-404）：模板运行时把节点类型/条件/分支/文件/坐标一起存下来，
      // 「保存运行的任务图为模板」才能原样回到画布。普通运行是 null。
      design: sanitizeDesignGraph(input.design),
      // 输入材料清单（A-408）。createRun 不接收它——编排层在材料校验完之后
      // 用 updateRun 补写，因为「有没有材料」要到路径校验之后才知道。
      materials: sanitizeMaterials(input.materials),
      crossProject: sanitizeCrossProject(input.crossProject),
      dependsOn: sanitizeDependsOn(input.dependsOn),
      // 结论对材料的引用（A-408）：同样由编排层在汇总完成后补写。
      citations: sanitizeCitations(input.citations),
      // 恢复血缘（A-406）：从哪条运行、按什么原因、第几次恢复出来的。
      recovery: sanitizeRecovery(input.recovery),
      quality: sanitizeQuality(input.quality),
      // 汇总的来源索引：跑完之后「结论来自哪个任务」要靠它。
      sources: sanitizeSources(input.sources),
      // 血缘（P-302）：续跑出来的运行要能指回原运行，原运行保持只读。
      parentRunId:
        typeof input.parentRunId === 'string' && /^run_[A-Za-z0-9_-]{4,40}$/.test(input.parentRunId)
          ? input.parentRunId
          : null,
      resumedFrom: sanitizeResume(input.resumedFrom),
      branchOf: sanitizeBranch(input.branchOf),
      // 预算是「这一次花了多少、上限多少」的快照（O-210）。开跑前的第一份只有
      // 上限与策略，用量随每一步更新；没有它界面只能在任务结束后才知道超没超。
      budget: sanitizeBudget(input.budget),
      createdAt: nowIso(),
      updatedAt: null,
      startedAt: null,
      endedAt: null,
      // 谁在跑这次运行。桌面端、CLI、MCP 共用同一个 sessions.json，
      // 收敛孤儿记录时必须能分辨「上一个进程留下的」和「隔壁进程正在跑的」。
      ownerPid: process.pid,
      // 授权快照：跑完之后这里就是「当时到底放开了什么」的唯一凭据。
      permission: sanitizePermission(input.permission),
      // 每个 Harness 实际带进子进程的变量名（不含值）。
      envPolicy: sanitizeEnvPolicy(input.envPolicy),
      // 状态事件与失败清单：前端据此回答「刚才谁失败了、换了谁」。
      events: [],
      // C3：事件落盘按需开关（null=跟随全局设置，true/false=本运行显式状态）。
      persistEvents: typeof input.persistEvents === 'boolean' ? input.persistEvents : null,
      seq: 0,
      failures: [],
      retry: null,
      steps: [],
      synthesis: null,
    };
    run.updatedAt = run.createdAt;
    this.runs.set(run.id, run);
    this.#pushEvent(run, {
      kind: 'run',
      id: run.id,
      from: null,
      state: STATES.PENDING,
      reason: 'created',
      at: run.createdAt,
    });
    this.#emit(run.id, { t: 'run', run: publicRun(run) });
    this.#schedulePersist(run.id);
    return run;
  }

  /**
   * 调整历史保留策略（P-301）。
   *
   * 上限从「写死的 40」变成用户可配置之后，改完设置必须当场生效：只写进配置
   * 文件、等下次重启才生效，用户看到的是「设置保存了，但历史还是只有 40 条」。
   *
   * 两条约束不能违反：
   * 1. **正在跑的记录不删**。删掉它，界面会显示「这次运行不见了」，编排层
   *    后续的 updateRun 也写不回去——任务还在跑，成果却没人接。
   * 2. **磁盘与内存一起收**。只删内存里的对象，文件还在磁盘上；重启后会按
   *    索引重新加载回来，看起来像「保留了 4 条，重启变回 40 条」。
   */
  setRetention({ maxRuns, maxBytes } = {}) {
    if (Number.isFinite(Number(maxRuns)) && Number(maxRuns) > 0) {
      this.storage.maxRuns = clampInt(maxRuns, MIN_RETENTION_RUNS, MAX_RETENTION_RUNS, this.storage.maxRuns);
    }
    if (Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0) {
      this.storage.maxBytes = Math.max(1024 * 1024, Number(maxBytes));
    }

    const active = [...this.runs.values()].filter((run) => !isTerminal(run.state));
    const activeFormal = active.filter((run) => !isTrialRun(run));
    const terminal = [...this.runs.values()]
      .filter((run) => isTerminal(run.state) && !isTrialRun(run))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    // 活跃正式运行先占额度；trial 不占正式配额（trial 自己的额度由 prune 管）。
    const room = Math.max(0, this.storage.maxRuns - activeFormal.length);
    const removed = [];
    for (const run of terminal.slice(room)) {
      // removeRun 失败时返回 false（不抛）：不能把内存删掉、磁盘留着。
      // 否则重启时 index 外的文件会被 scan 回来，「已清理」的记录复活。
      const ok = this.storage.removeRun(run.id);
      if (!ok) {
        this.lastPersistError = `清理历史记录失败：${run.id}`;
        continue;
      }
      this.#closeEventWriter(run.id);
      this.runs.delete(run.id);
      removed.push(run.id);
    }

    // 再走一次完整的落盘：按条数/字节让磁盘层收一次（它自带「非终态不动」
    // 与孤儿文件处理），并把索引写成与内存一致。
    try {
      this.persist();
    } catch (error) {
      this.lastPersistError = `清理历史索引失败：${error?.message || error}`;
    }
    return { maxRuns: this.storage.maxRuns, maxBytes: this.storage.maxBytes, removed };
  }

  /**
   * 磁盘上的完整历史（P-310 的统计来源）。
   *
   * 为什么不直接用 `list()`：那条路径只覆盖**本进程内存里**的运行，条数受保留
   * 策略限制，且进程刚启动时可能一条都没加载完。统计要回答「过去 90 天这个
   * Agent 表现如何」，就必须去磁盘上把保留着的记录读出来。
   *
   * 读不出来时退回内存快照：少算几条比整个统计接口 500 好，调用方可以看
   * `source.note` 判断是不是降级了。
   */
  historyRuns({ limit = 0 } = {}) {
    let loaded = null;
    try {
      loaded = this.storage.load();
    } catch (error) {
      this.lastPersistError = `历史记录读取失败：${error?.message || error}`;
      return {
        runs: [...this.runs.values()],
        degraded: true,
        reason: '历史记录读取失败',
        reasonCode: 'history_read_failed',
        reasonParams: {},
      };
    }
    const raw = Array.isArray(loaded?.records) ? loaded.records : [];
    const sanitized = [];
    let skipped = 0;
    for (const item of raw) {
      // 单条坏记录不能把整个统计打崩：跳过并让调用方看到 degraded。
      try {
        const run = sanitizeStoredRun(item);
        if (run) sanitized.push(run);
        else skipped += 1;
      } catch {
        skipped += 1;
      }
    }
    const ordered = sanitized.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    // 磁盘 + 内存合并：落盘是防抖的，刚落定的那条运行磁盘上可能还没有，
    // 内存里的那份也可能是更新的快照。同 id 以内存为准——它一定是较新的。
    const byId = new Map(ordered.map((run) => [run.id, run]));
    for (const run of this.runs.values()) byId.set(run.id, run);
    const merged = [...byId.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    // 正式运行与 trial 分别按各自额度选取（trial 不挤占正式统计/版本对比名额）。
    const picked = new Set();
    const pickRuns = (list, limit) => {
      const activeList = list.filter((run) => !isTerminal(run.state));
      const cap = Math.max(limit, activeList.length);
      const asked = Number(limit) > 0 ? Math.min(Math.max(1, Number(limit)), cap) : cap;
      let count = 0;
      for (const run of activeList) {
        if (count >= asked) break;
        if (!picked.has(run.id)) {
          picked.add(run.id);
          count += 1;
        }
      }
      for (const run of list) {
        if (count >= asked) break;
        if (!picked.has(run.id)) {
          picked.add(run.id);
          count += 1;
        }
      }
    };
    const formalMerged = merged.filter((run) => !isTrialRun(run));
    const trialMerged = merged.filter(isTrialRun);
    pickRuns(
      formalMerged,
      limit > 0
        ? Math.min(Math.max(1, Math.trunc(Number(limit))), this.storage.maxRuns)
        : this.storage.maxRuns,
    );
    pickRuns(trialMerged, this.storage.maxRuns);
    const missing = Number(loaded?.missing) || 0;
    const degraded = Boolean(loaded?.unsupported) || missing > 0 || skipped > 0;
    const reason = loaded?.unsupported
      ? '索引格式无法识别'
      : missing > 0
        ? `有 ${missing} 条记录文件丢失`
        : skipped > 0
          ? `跳过 ${skipped} 条损坏记录`
          : '';
    // 稳定 code + 参数（C-10）：reason 仍是中文原句给非界面消费者；界面在
    // 英文语言下按 code 拼句，不会把「有 3 条记录文件丢失」原样丢进英文页面。
    const reasonCode = loaded?.unsupported
      ? 'history_index_unsupported'
      : missing > 0
        ? 'history_records_missing'
        : skipped > 0
          ? 'history_records_skipped'
          : '';
    const reasonParams = missing > 0 ? { missing } : skipped > 0 ? { skipped } : {};
    return {
      runs: merged.filter((run) => picked.has(run.id)),
      degraded,
      reason,
      reasonCode,
      reasonParams,
    };
  }

  /**
   * 内存里的运行记录。不读盘：历史记录要走 `ensureRun()` 或 `historyRuns()`。
   *
   * @param {string} runId
   * @returns {import('./types.js').RunRecord|null}
   */
  get(runId) {
    return this.runs.get(runId) || null;
  }

  /**
   * 把磁盘上的运行读进内存（幂等）。
   *
   * 恢复流程会遇到「另一个进程创建、本进程内存里没有」的运行：`scan()` 能靠
   * `storage.readRun` 列出它，但 `updateRun`/`finishRun`/`setRecovery` 都以
   * `this.runs` 为前提，后面必然 404。续跑之前先把记录装进内存，写路径才成立。
   *
   * @returns {import('./types.js').RunRecord|null} 内存里的运行记录（读不到返回 null）
   */
  /** 读盘并经过统一清洗；文件不可读/不可信时返回 null，绝不把原始 JSON 带入内存。 */
  #readSanitizedDisk(runId) {
    let loaded = null;
    try {
      loaded = this.storage?.readRun?.(runId) || null;
    } catch {
      loaded = null;
    }
    if (!loaded || typeof loaded !== 'object') return null;
    try {
      return sanitizeStoredRun(loaded);
    } catch {
      return null;
    }
  }

  /** 只读一条运行：内存优先，磁盘结果必须走 sanitizeStoredRun（但不写入缓存）。 */
  readSanitized(runId) {
    return this.runs.get(runId) || this.#readSanitizedDisk(runId);
  }

  ensureRun(runId) {
    const cached = this.runs.get(runId);
    if (cached) return cached;
    const run = this.#readSanitizedDisk(runId);
    if (!run) return null;
    this.runs.set(runId, run);
    return run;
  }

  /**
   * 读一眼运行的最新状态，但**不把它装进缓存**。
   *
   * 跨项目依赖等待（A-409）要看的是「另一个进程里那条运行结束了没有」。
   * `get()` 只返回本进程缓存，对方跑完不会通知我们；`ensureRun()` 命中缓存
   * 就直接返回，同样看不到盘上的终态——结果就是依赖明明已经完成，等的人
   * 仍然挂到 30 分钟超时。
   *
   * 规则：盘上是终态、内存里还不是，才说明写它的是别的进程；其余情况一律
   * 以内存为准（本进程写盘有节流，盘上的非终态可能比内存旧）。
   */
  peekRun(runId) {
    const cached = this.runs.get(runId) || null;
    const loaded = this.#readSanitizedDisk(runId);
    if (!loaded) return cached;
    if (!cached) return loaded;
    return isTerminal(loaded.state) && !isTerminal(cached.state) ? loaded : cached;
  }

  /**
   * 这次运行产出了哪些文件、分别归谁（P-301）。
   *
   * 结果由任务图与步骤现算，不另存一份状态：两份状态就会有两种真相。
   */
  artifactsOf(runId) {
    const run = this.runs.get(runId);
    // null 表示「这次运行不在内存里」（被保留策略裁掉了），空数组表示
    // 「确实没有产物」。两者混用会让界面把「记录已清理」显示成「没有产出」。
    return run ? buildArtifactIndex(run) : null;
  }

  /** 某次运行的记录文件路径。诊断、导出与测试要用。 */
  recordPath(runId) {
    return this.storage.runPath(runId);
  }

  /** 某一步原始输出 sidecar 的路径（P0-1；仅供诊断与测试）。 */
  rawPath(runId, stepId) {
    return this.storage.rawPath(runId, stepId);
  }

  /**
   * 保存某一步脱敏后的原始输出与 stderr（独立 sidecar，不进入公开快照/导出）。
   * 参数非法或写入失败返回 false；调用方据此把 rawSaved 标成 false。
   */
  saveStepRaw(runId, stepId, payload) {
    try {
      if (!this.runs.has(runId) && !this.#readSanitizedDisk(runId)) return false;
      const record = sanitizeRawRecord(payload);
      if (!record) return false;
      return this.storage.saveRaw(runId, stepId, record) === true;
    } catch (error) {
      this.lastPersistError = `原始输出留档失败：${runId} · ${error?.message || error}`;
      return false;
    }
  }

  /** 有界读取一步的原始输出 sidecar；不存在/超限/损坏都返回结构化失败。 */
  readStepRaw(runId, stepId) {
    let result;
    try {
      result = this.storage.readRaw(runId, stepId);
    } catch {
      return { ok: false, reason: 'invalid' };
    }
    if (!result?.ok) return result || { ok: false, reason: 'missing' };
    const data = sanitizeRawRecord(result.data, { savedAt: '' });
    if (!data) return { ok: false, reason: 'corrupt' };
    return { ok: true, data };
  }

  /** 外键自检：给 doctor 与测试用，不阻断任何流程。 */
  relationIssues(runId) {
    const run = this.runs.get(runId);
    return run ? relationProblems(run) : null;
  }

  /**
   * 进程启动时把「上次没跑完」的运行收敛掉。
   *
   * 控制器（AbortController）只活在旧进程里，新进程内存中一个都没有，所以任何
   * 非终态的记录都是孤儿。不收敛的话它会一直显示「运行中」：发送按钮解锁不了，
   * 点停止也没用（cancel 看到 step 还是 running 就只写 note，不 finishRun）。
   * 页面重载不会走到这里（同一个进程），所以「切换语言后接回正在跑的会话」不受影响。
   *
   * 但桌面端、CLI、MCP 共用同一个 sessions.json —— 光看「状态不是终态」就收掉，
   * 会让一条只读命令（icolink list）把隔壁正跑着的运行写成「失败」。所以要问一句
   * ownerPid 还活着没有：隔壁进程还在，就不是孤儿，一个字节都不许动。
   */
  /**
   * 记录一次恢复（A-406 第 9 条）。
   *
   * 恢复是安全事件：必须进事件流，事后才能回答「谁在什么时候、按什么依据
   * 把哪几个节点重跑了」。写事件而不是只改字段，是因为界面时间线与导出都读事件。
   */
  setRecovery(runId, recovery) {
    const run = this.runs.get(runId);
    if (!run) return null;
    run.recovery = sanitizeRecovery(recovery);
    if (!run.recovery) return null;
    this.#pushEvent(run, {
      kind: 'recovery',
      id: run.id,
      name: '',
      harnessId: '',
      from: run.state,
      state: run.state,
      reason: run.recovery.state,
      at: run.recovery.at || nowIso(),
      detail: run.recovery.reason,
      attempt: run.recovery.attempt,
      childRunId: run.recovery.childRunId,
    });
    this.#emit(runId, { t: 'run', run: publicRun(run) });
    this.#schedulePersist(runId);
    return run.recovery;
  }

  /**
   * 把单个 Agent 的失败收集成清单。
   *
   * 「某个 Harness 失败」和「整个任务失败」是两件事：广播里三个人有一个挂了，
   * 任务仍然是跑完了，只是 outcome=partial。清单让前端能指着说「是它」，
   * 而不必从一整片红色里猜。
   */
  #collectFailures(run) {
    run.failures = collectFailures(run);
    return run.failures;
  }

  adoptOrphanRuns(note = '上次退出时没有收尾') {
    const adopted = [];
    const now = Date.now();
    for (const run of this.runs.values()) {
      if (!isActive(run.state)) continue;
      const age = now - Date.parse(run.createdAt || '');
      const stale = !Number.isFinite(age) || age > ORPHAN_MAX_AGE_MS;
      if (!stale && run.ownerPid && pidAlive(run.ownerPid)) continue;
      // 用户点过停止的运行，落盘时可能还是 running（子进程没在关窗窗口内退出）。
      // 按 failed 收掉会和「我明明按了停止」对不上，所以保留 cancelled 语义。
      const finalState = run.cancelled ? STATES.CANCELLED : STATES.FAILED;
      const reason = run.cancelled ? '已停止' : note;
      const endedAt = nowIso();
      for (const step of Array.isArray(run.steps) ? run.steps : []) {
        if (!isActive(step.state)) continue;
        this.#record(run, 'step', step, step.cancelled || run.cancelled ? STATES.CANCELLED : STATES.FAILED, {
          reason: 'orphan',
          at: endedAt,
        });
        step.error = reason;
        step.endedAt = step.endedAt || endedAt;
      }
      if (run.synthesis && isActive(run.synthesis.state)) {
        this.#record(
          run,
          'synthesis',
          run.synthesis,
          finalState === STATES.CANCELLED ? STATES.CANCELLED : STATES.FAILED,
          {
            reason: 'orphan',
            at: endedAt,
          },
        );
        run.synthesis.error = reason;
        run.synthesis.endedAt = run.synthesis.endedAt || endedAt;
      }
      this.#record(run, 'run', run, finalState, { reason: 'orphan', at: endedAt });
      clearOrphanDecisionGate(run);
      clearOrphanApprovals(run);
      run.outcome = finalState === STATES.COMPLETED ? OUTCOMES.OK : null;
      run.endedAt = run.endedAt || endedAt;
      run.note = redact(String(reason || '')).slice(0, 400);
      run.noteParts = [];
      this.#collectFailures(run);
      adopted.push(run.id);
    }
    if (adopted.length) this.persist();
    return adopted;
  }

  /**
   * 最近的运行记录：活跃的始终可见，其余按创建时间倒序。
   *
   * @param {number} [limit]
   * @returns {import('./types.js').RunRecord[]}
   */
  list(limit = 20, { includeTrials = false } = {}) {
    // 真实 Harness 试运行（C-02）先从正式运行列表隔离；需要查看时显式传
    // includeTrials: true，或按 runId 直接读取。
    const all = [...this.runs.values()]
      .filter((run) => includeTrials || sanitizeRunKind(run.kind) !== 'trial')
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const active = all.filter((run) => !isTerminal(run.state));
    // 活跃运行必须始终可见：上限 4、并发 6 时，正在跑的 6 条一条都不能被隐藏。
    // 只抬高 cap 不够——按 createdAt 统一切的话，较新的终态记录仍会把活跃的挤出去。
    const cap = Math.max(this.storage.maxRuns, active.length);
    const take = clampInt(limit, 1, cap, 20);
    const picked = new Set();
    for (const run of active) {
      if (picked.size >= take) break;
      picked.add(run.id);
    }
    for (const run of all) {
      if (picked.size >= take) break;
      if (!picked.has(run.id)) picked.add(run.id);
    }
    return all
      .filter((run) => picked.has(run.id))
      .map((run) => ({
        id: run.id,
        // 话题串（多轮协作）：同一话题的每一轮共享 threadId，turn 递增。
        // 摘要行也带上，侧栏据此把多轮合并成一条会话。
        threadId: run.threadId || run.id,
        turn: Number.isInteger(Number(run.turn)) && Number(run.turn) > 0 ? Number(run.turn) : 1,
        continuedFrom: typeof run.continuedFrom === 'string' ? run.continuedFrom : null,
        // 试运行标记（C-02）：默认列表已隔离，显式 includeTrials 时也能区分。
        kind: sanitizeRunKind(run.kind),
        mode: run.mode,
        // 侧栏项目分组（P-309）按这条摘要的 projectId 把会话归到对应项目下；
        // 缺了这一项，会话会被错误归进「未归属项目」。
        projectId: run.projectId || '',
        // 侧栏按工作空间（工作目录）分组：摘要行必须带上归属与归档标记。
        cwd: run.cwd || '',
        workspace: typeof run.workspace === 'string' ? run.workspace : run.cwd || '',
        archivedAt: typeof run.archivedAt === 'string' && run.archivedAt ? run.archivedAt : null,
        // 重跑查重要按父运行筛选；摘要行缺这个字段会让查重永远落空。
        parentRunId: typeof run.parentRunId === 'string' ? run.parentRunId : null,
        state: run.state,
        outcome: run.outcome || null,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt || run.createdAt,
        endedAt: run.endedAt,
        prompt: String(run.prompt || '').slice(0, 120),
        title: summarizeTitle(run.prompt || ''),
        harnessIds: Array.isArray(run.harnessIds) ? [...run.harnessIds] : [],
        stepCount: Array.isArray(run.steps) ? run.steps.length : 0,
      }));
  }

  /**
   * 同一话题的全部轮次（多轮协作），按轮次升序返回完整记录。
   *
   * 只读内存里的运行记录：继续追问时最新一轮一定在内存里（活跃运行不会
   * 被保留上限收走），更早的轮次若已被保留策略清掉，调用方据缺省轮次自行
   * 说明，不在这里读盘假装还齐全。
   *
   * @param {string} threadId
   * @returns {import('./types.js').RunRecord[]}
   */
  runsOfThread(threadId) {
    const id = String(threadId || '');
    if (!id) return [];
    const picked = new Map();
    for (const run of this.runs.values()) {
      if ((run.threadId || run.id) === id) picked.set(run.id, run);
    }
    // 别的进程（CLI / MCP / 另一个窗口）创建、还没加载进本进程内存的轮次：
    // 按索引里登记的 threadId 找出来读进结果，否则继续追问会算重 turn 并丢历史。
    let entries = [];
    try {
      entries = this.storage?.indexEntries?.() || [];
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry || typeof entry.id !== 'string' || picked.has(entry.id)) continue;
      if (entry.threadId !== id) continue;
      let record = null;
      try {
        record = this.storage?.readRun?.(entry.id) || null;
      } catch {
        record = null;
      }
      if (!record) continue;
      const run = sanitizeStoredRun(record);
      if (run && (run.threadId || run.id) === id) picked.set(run.id, run);
    }
    return [...picked.values()].sort((a, b) => {
      const diff = (Number(a.turn) || 1) - (Number(b.turn) || 1);
      return diff !== 0 ? diff : String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
    });
  }

  /** 只读磁盘上的一条记录（不进内存缓存）：用于跨进程检查 / 修改，避免缓存陈旧状态。 */
  #readDiskRun(runId) {
    return this.#readSanitizedDisk(runId);
  }

  /**
   * 归档 / 取消归档整个话题（会话 = 同一 threadId 的各轮）。
   *
   * 话题级标记写在每一轮上：侧栏列表行是「最新一轮」的摘要，任何一轮
   * 在别的进程被读出来时也都能看出它属于已归档会话。返回更新后的公开形状。
   * 只存在于磁盘的轮次新鲜读一份写回、不进本进程缓存，也不会把别的进程
   * 正在写的运行快照覆盖成旧状态。
   */
  /**
   * 更新整个话题的上下文设置（锁定轮次与固定约束）。跨进程/磁盘旧轮次也要真正落盘；
   * 最新一轮保存新值，其余轮次清空旧值，避免合并时把已取消的锁定又复活。
   * @returns {{ok: boolean, threadId?: string, updated?: string[], failed?: string[]}}
   */
  // eslint-disable-next-line complexity -- 跨进程话题元数据更新按字段白名单线性处理
  setThreadContext(runId, { locks = [], pins = [], refs = [] } = {}) {
    const target = this.get(runId) || this.#readDiskRun(runId);
    if (!target) return { ok: false, reason: 'missing' };
    const threadId = target.threadId || target.id;
    const members = new Map();
    for (const item of this.runsOfThread(threadId)) {
      members.set(item.id, this.runs.get(item.id) || item);
    }
    members.set(target.id, this.runs.get(target.id) || target);
    const sorted = [...members.values()].sort((a, b) => {
      const diff = (Number(a.turn) || 1) - (Number(b.turn) || 1);
      return diff !== 0 ? diff : String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
    });
    const latest = sorted[sorted.length - 1];
    if (!latest) return { ok: false, reason: 'missing' };
    const nextLocks = sanitizeThreadLocks(locks);
    const nextPins = sanitizeThreadPins(pins);
    const nextRefs = sanitizeThreadRefs(refs);
    const updated = [];
    const failed = [];
    for (const [id, listed] of members) {
      const inMemory = this.runs.get(id) || null;
      const fresh = inMemory || this.#readDiskRun(id) || listed;
      if (!fresh) {
        failed.push(id);
        continue;
      }
      const applyLocks = id === latest.id ? nextLocks : [];
      const applyPins = id === latest.id ? nextPins : [];
      const applyRefs = id === latest.id ? nextRefs : [];
      const same =
        JSON.stringify(Array.isArray(fresh.threadLocks) ? fresh.threadLocks : []) ===
          JSON.stringify(applyLocks) &&
        JSON.stringify(Array.isArray(fresh.threadPins) ? fresh.threadPins : []) ===
          JSON.stringify(applyPins) &&
        JSON.stringify(Array.isArray(fresh.threadRefs) ? fresh.threadRefs : []) === JSON.stringify(applyRefs);
      if (same) continue;
      fresh.threadLocks = applyLocks;
      fresh.threadPins = applyPins;
      fresh.threadRefs = applyRefs;
      if (inMemory) {
        this.dirty.add(id);
        this.#emit(id, { t: 'run', run: publicRun(fresh) });
        this.#schedulePersist(id);
        updated.push(id);
        continue;
      }
      try {
        this.storage?.saveRun?.(fresh);
        updated.push(id);
      } catch (error) {
        failed.push(id);
        this.lastPersistError = `保存话题上下文失败：${id} · ${error?.message || error}`;
      }
    }
    return { ok: failed.length === 0, threadId, updated, failed };
  }

  setThreadArchived(runId, archived) {
    const target = this.get(runId) || this.#readDiskRun(runId);
    if (!target) return null;
    const threadId = target.threadId || target.id;
    const members = new Map();
    for (const item of this.runsOfThread(threadId)) {
      members.set(item.id, this.runs.get(item.id) || item);
    }
    members.set(target.id, this.runs.get(target.id) || target);
    const stamp = archived ? nowIso() : null;
    const updated = [];
    for (const [id, listed] of members) {
      const inMemory = this.runs.get(id);
      if (inMemory) {
        inMemory.archivedAt = stamp;
        this.#emit(inMemory.id, { t: 'run', run: publicRun(inMemory) });
        this.#schedulePersist(inMemory.id);
        updated.push(publicRun(inMemory));
        continue;
      }
      const fresh = this.#readDiskRun(id) || listed;
      if (!fresh) continue;
      fresh.archivedAt = stamp;
      try {
        this.storage?.saveRun?.(fresh);
        updated.push(publicRun(fresh));
      } catch (error) {
        this.lastPersistError = `归档跨进程轮次失败：${id} · ${error?.message || error}`;
      }
    }
    return updated;
  }

  /**
   * 删除整个话题（会话）的所有轮次。
   *
   * 有轮次仍在运行就整体拒绝：只删一半会让运行中的任务写回一半记录，
   * 还会让界面出现「正在跑的会话不见了」。检查覆盖只存在于磁盘 / 别的
   * 进程的轮次，而且不把它们装进内存（否则一次被拒绝的删除会留下
   * 永远「运行中」的陈旧缓存）。返回 { removed, failed } 或 { busy }。
   */
  deleteThread(runId) {
    const target = this.get(runId) || this.#readDiskRun(runId);
    if (!target) return null;
    const threadId = target.threadId || target.id;
    const resolved = new Map();
    for (const item of this.runsOfThread(threadId)) {
      resolved.set(item.id, this.runs.get(item.id) || item);
    }
    resolved.set(target.id, this.runs.get(target.id) || target);
    const busy = [...resolved.values()].filter((run) => !isTerminal(run.state)).map((run) => run.id);
    if (busy.length) return { busy, removed: [], failed: [] };
    const removed = [];
    const failed = [];
    for (const id of resolved.keys()) {
      this.#closeEventWriter(id);
      if (!this.storage.removeRun(id)) {
        failed.push(id);
        continue;
      }
      this.runs.delete(id);
      this.dirty.add(id);
      removed.push(id);
    }
    try {
      this.persist();
    } catch (error) {
      this.lastPersistError = `删除会话后落盘失败：${error?.message || error}`;
    }
    return { removed, failed };
  }

  // eslint-disable-next-line complexity -- 补丁字段多但都是线性白名单分支，统一入口便于审计。
  updateRun(runId, patch, options = {}) {
    const run = this.runs.get(runId);
    if (!run) return null;
    if (patch.state)
      this.#record(run, 'run', run, normalizeState(patch.state, run.state), {
        reason: patch.reason || '',
        reopen: options?.reopen === true,
      });
    if (patch.outcome !== undefined) run.outcome = patch.outcome || null;
    if (patch.note !== undefined) {
      run.note = redact(String(patch.note)).slice(0, 400);
      // 新文本没带结构化片段时必须一并清掉旧片段：否则界面会拿旧 code
      // 把新说明渲染成上一句（先「预算用尽」，后「汇总取消」）。
      run.noteParts = sanitizeNoteParts(patch.noteParts);
    } else if (patch.noteParts !== undefined) {
      // 仅更新结构化片段时也要走同一套脱敏/限长。
      run.noteParts = sanitizeNoteParts(patch.noteParts);
    }
    // A-408：输入材料清单。只存引用与结论，正文不落库——会话文件不该被
    // 一份 PDF 的全文撑大，正文本来就有独立副本。
    if (patch.materials !== undefined) run.materials = sanitizeMaterials(patch.materials);
    if (
      patch.workflowId !== undefined ||
      patch.workflow !== undefined ||
      patch.workflowSnapshot !== undefined
    ) {
      const workflow = sanitizeWorkflowAttribution({ ...run, ...patch });
      run.workflowId = workflow.workflowId;
      run.workflowName = workflow.workflowName;
      run.workflowVersion = workflow.workflowVersion;
      run.workflowFingerprint = workflow.workflowFingerprint;
      run.workflow = workflow.workflow;
      run.workflowSnapshot = workflow.workflowSnapshot;
    }
    if (patch.userDecision !== undefined) run.userDecision = sanitizeUserDecision(patch.userDecision);
    if (patch.findingDecisions !== undefined) {
      run.findingDecisions = sanitizeFindingDecisions(patch.findingDecisions);
    }
    if (patch.followup !== undefined) run.followup = sanitizeRunFollowup(patch.followup);
    if (patch.decisionGate !== undefined) run.decisionGate = sanitizeDecisionGate(patch.decisionGate);
    if (patch.steerLog !== undefined) run.steerLog = sanitizeSteerLog(patch.steerLog);
    if (patch.approvals !== undefined) {
      run.approvals = sanitizeApprovals(patch.approvals, { terminal: isTerminal(run.state) });
    }
    if (patch.askUsers !== undefined) {
      run.askUsers = sanitizeAskUsers(patch.askUsers, { terminal: isTerminal(run.state) });
    }
    if (patch.reworkRunId !== undefined) {
      run.reworkRunId =
        typeof patch.reworkRunId === 'string' && /^run_[A-Za-z0-9_-]{4,40}$/.test(patch.reworkRunId)
          ? patch.reworkRunId
          : null;
    }
    if (patch.threadLocks !== undefined) run.threadLocks = sanitizeThreadLocks(patch.threadLocks);
    if (patch.threadPins !== undefined) run.threadPins = sanitizeThreadPins(patch.threadPins);
    if (patch.threadBase !== undefined) run.threadBase = sanitizeThreadBase(patch.threadBase);
    if (patch.threadRefs !== undefined) run.threadRefs = sanitizeThreadRefs(patch.threadRefs);
    if (patch.forkedFrom !== undefined) run.forkedFrom = sanitizeForkMeta(patch.forkedFrom);
    // A-408：结论对材料的引用（含无效引用与原因）。
    if (patch.citations !== undefined) run.citations = sanitizeCitations(patch.citations);
    if (patch.cancelled !== undefined) run.cancelled = Boolean(patch.cancelled);
    if (patch.simpleRun !== undefined) run.simpleRun = patch.simpleRun === true;
    if (patch.persistEvents !== undefined) {
      run.persistEvents = typeof patch.persistEvents === 'boolean' ? patch.persistEvents : null;
    }
    applyOwnerPidPatch(run, patch);
    if (patch.startedAt !== undefined) run.startedAt = patch.startedAt;
    if (patch.endedAt !== undefined) run.endedAt = patch.endedAt;
    if (patch.retry !== undefined) run.retry = patch.retry ? { ...patch.retry } : null;
    // 预算快照每步刷新一次：界面要在任务还在跑的时候就能看到用得怎么样，
    // 而不是等结束。清洗在这里做，避免任意对象被写进会话文件。
    if (patch.budget !== undefined) run.budget = sanitizeBudget(patch.budget);
    if (patch.workspaceIsolation !== undefined) {
      run.workspaceIsolation = sanitizeWorkspaceIsolation(patch.workspaceIsolation);
    }
    if (patch.mergeReport !== undefined) run.mergeReport = sanitizeMergeReport(patch.mergeReport);
    if (patch.graph !== undefined) run.graph = sanitizeTaskGraph(patch.graph);
    if (patch.quality !== undefined) run.quality = sanitizeQuality(patch.quality);
    if (patch.sources !== undefined) run.sources = sanitizeSources(patch.sources);
    // 预算与重试不改状态，事件里看不到；观察者要在这之后读到已经清洗过的值。
    this.#notify('onUpdate', run, patch);
    this.#emit(runId, { t: 'run', run: publicRun(run) });
    this.#schedulePersist(runId);
    return run;
  }

  addStep(runId, data) {
    const run = this.runs.get(runId);
    if (!run) return null;
    const step = {
      id: newId('stp_'),
      harnessId: data.harnessId,
      name: data.name,
      monogram: data.monogram,
      role: sanitizeStepRole(data.role, 'member'),
      round: clampInt(data.round, 1, MAX_ROUNDS, 1),
      label: data.label || '',
      // 任务图里对应的任务（O-201）。主管模式才有值；广播/接力留空。
      // 不存这一项时，图知道「派了什么」，步骤记录却回不到具体任务——
      // 事后排查与 P-301 的 Run/Task/Step 关联都缺一条边。
      taskId: typeof data.taskId === 'string' ? data.taskId.slice(0, 40) : '',
      deliverable: data.deliverable !== false,
      // PENDING 的窗口很短：编排层拿到 step 后立刻转 QUEUED 去排队。
      // 它仍然值得存在——「已登记但还没进队列」和「在队列里等」是两件事。
      state: STATES.PENDING,
      stateAt: nowIso(),
      waitingOn: null,
      startedAt: null,
      endedAt: null,
      durationMs: null,
      exitCode: null,
      error: '',
      // 结构化退出原因：error 是给人看的句子，措辞会变；这个字段用来做判断。
      reason: '',
      truncated: false,
      stdinMode: false,
      output: '',
      // 思考过程（reasoning / thinking）：与正文分开存，不参与后续协作材料。
      thinking: '',
      // P1-7：重跑尝试的序号与来源步骤（普通首次尝试不带这两个字段，保持旧形状）。
      ...(Number(data.attempt) > 1 ? { attempt: clampInt(data.attempt, 1, 16, 1) } : {}),
      ...(typeof data.retryOf === 'string' && data.retryOf ? { retryOf: data.retryOf.slice(0, 40) } : {}),
    };
    run.steps.push(step);
    this.#pushEvent(run, {
      kind: 'step',
      id: step.id,
      name: step.name,
      harnessId: step.harnessId,
      from: null,
      state: STATES.PENDING,
      reason: 'created',
      at: step.stateAt,
    });
    this.#emit(runId, { t: 'run', run: publicRun(run) });
    this.#schedulePersist(runId);
    return step;
  }

  // eslint-disable-next-line complexity -- 步骤补丁字段线性白名单；activity 归一化保持唯一入口。
  updateStep(runId, stepId, patch) {
    const run = this.runs.get(runId);
    if (!run) return null;
    const step = (Array.isArray(run.steps) ? run.steps : []).find((item) => item.id === stepId);
    if (!step) return null;
    if (patch.state) {
      this.#record(run, 'step', step, normalizeState(patch.state, step.state), {
        reason: patch.reason || '',
        // 终态字段与状态在同一个 patch 里写入，但 #record 先推事件、
        // 赋值在后。随事件带出去，观察者才读得到真实数值。
        extra: {
          durationMs: patch.durationMs,
          exitCode: patch.exitCode,
          truncated: patch.truncated,
          failure:
            patch.failure && typeof patch.failure === 'object'
              ? { kind: patch.failure.kind || '', retryable: patch.failure.retryable === true }
              : undefined,
        },
      });
    }
    if (patch.waitingOn !== undefined) step.waitingOn = patch.waitingOn || null;
    const allowed = [
      'startedAt',
      'endedAt',
      'durationMs',
      'exitCode',
      'error',
      'reason',
      'truncated',
      'stdinMode',
      'output',
      'thinking',
      'label',
      'round',
      // P1-7：重跑关系（旧尝试标 supersededBy，新尝试带 retryOf）。
      'retryOf',
      'supersededBy',
      // 失败分类（kind / reason / retryable）：排查与界面都直接用它，
      // 不必再从 error 文案里截取关键词。
      'failure',
      // 上下文压缩记录（O-211 第 9 条）。跟着 step 走而不是另开一张表：
      // 用户问「这一步为什么只看到两行上游内容」时，答案就在这一行旁边。
      'context',
      // 沙箱结论（A-407）：这一步隔离没有、用的什么、可写到哪。
      'sandbox',
      // 资源上限（A-407）：内存 / 进程数 / CPU。
      'limits',
      // 步骤级用量三态（tokens/costUsd/tokensSource/costSource）。
      'usage',
      // H1.3：模型实时活动摘要（有界脱敏：kind/summary/commandCount/thoughtMs/waitReason）。
      'activity',
      // 批次 5：圆桌角色化评审的角色快照与结构化 finding/vote。
      'roundtableRole',
      'roleFindings',
      'roleVote',
    ];
    for (const key of allowed) {
      if (patch[key] === undefined) continue;
      if (key === 'context') step[key] = sanitizeContextStats(patch[key]);
      else if (key === 'failure') step[key] = sanitizeFailure(patch[key]);
      else if (key === 'sandbox') step[key] = sanitizeSandbox(patch[key]);
      else if (key === 'limits') step[key] = sanitizeLimits(patch[key]);
      else if (key === 'usage') step[key] = normalizeStepUsage(patch[key]);
      else if (key === 'activity') step[key] = sanitizeActivitySnapshot(patch[key]);
      else if (key === 'roundtableRole') {
        const spec = sanitizeRoundtableRoleSpec(patch[key]);
        if (spec) step[key] = spec;
      } else if (key === 'roleFindings') step[key] = sanitizeRoleFindings(patch[key]);
      else if (key === 'roleVote') {
        const vote = sanitizeRoleVote(patch[key]);
        if (vote) step[key] = vote;
      } else if (key === 'retryOf' || key === 'supersededBy')
        step[key] = String(patch[key] || '').slice(0, 40);
      else step[key] = patch[key];
    }
    const rawMeta = sanitizeStepRawMeta(patch);
    for (const key of STEP_RAW_META_KEYS) {
      if (patch[key] !== undefined) step[key] = rawMeta[key];
    }
    // 一次性写入的 output（非流式结果）以前另有一个 40 万字符的上限：
    // 同样是「输出上限」，却和流式路径（2 MB）不一致，用户看到的是
    // 「同一次运行里有的步骤保得住、有的保不住」。统一到 MAX_STEP_OUTPUT，
    // 40 万字符只留作**界面渲染**预算（见 public/app.js 的 MAX_RENDER）。
    if (typeof step.output === 'string' && step.output.length > MAX_STEP_OUTPUT) {
      step.output = step.output.slice(0, MAX_STEP_OUTPUT);
    }
    this.#emit(runId, { t: 'run', run: publicRun(run) });
    this.#schedulePersist(runId);
    return step;
  }

  appendOutput(runId, stepId, text, stream = 'out') {
    const run = this.runs.get(runId);
    if (!run) return;
    const step = (Array.isArray(run.steps) ? run.steps : []).find((item) => item.id === stepId);
    if (!step) return;
    const chunk = String(text ?? '');
    if (!chunk) return;
    // 只在「动作类型真的切换」时更新并推一次快照：逐 chunk 输出不刷屏、不反复重传运行快照。
    const currentKind = step.activity?.kind || '';
    const needsActivitySwitch =
      stream === 'think'
        ? currentKind !== 'thinking'
        : currentKind === 'thinking' ||
          currentKind === 'command' ||
          currentKind === 'file_read' ||
          currentKind === 'file_write' ||
          currentKind === 'waiting';
    if (needsActivitySwitch) {
      const nextActivity = applyActivityEvent(
        step.activity,
        { type: stream === 'think' ? 'thinking' : 'output' },
        Date.now(),
      );
      step.activity = nextActivity;
      this.#emit(runId, { t: 'run', run: publicRun(run) });
      this.#schedulePersist(runId);
    }
    if (stream === 'think') {
      // 思考过程单独落库、单独发事件：正文 output 保持干净，后续轮次、
      // 汇总、黑板都只读 output，不会把内心独白当成交付物。
      step.thinking = (step.thinking || '') + chunk;
      if (step.thinking.length > MAX_STEP_OUTPUT) step.thinking = step.thinking.slice(0, MAX_STEP_OUTPUT);
      this.#emit(runId, { t: 'chunk', stepId, harnessId: step.harnessId, s: 'think', d: chunk });
      this.#schedulePersist(runId);
      return;
    }
    step.output = (step.output || '') + chunk;
    if (step.output.length > MAX_STEP_OUTPUT) step.output = step.output.slice(0, MAX_STEP_OUTPUT);
    this.#emit(runId, { t: 'chunk', stepId, harnessId: step.harnessId, s: stream, d: chunk });
    this.#schedulePersist(runId);
  }

  /**
   * 工具调用摘要（A-410 的合流点）。
   *
   * 只通知观察者，**不进 `run.events`**：一次运行可能有几十次工具调用，
   * 全塞进内存事件会把真正重要的状态迁移挤出 200 条窗口。审计要的是
   * 「落盘留档」，不是「上屏滚动」。
   *
   * 找不到 run/step 就安静返回：执行层可能在收尾之后才送来最后一条，
   * 那不是错误，不值得让调用方处理。
   */
  /** H1.3：记录一次实时活动事件（工具开始/结束、思考/输出转换、等待），有界脱敏并推一次运行快照。 */
  recordActivity(runId, stepId, event = {}) {
    const run = this.runs.get(runId);
    if (!run) return null;
    const step =
      (run.steps || []).find((item) => item.id === stepId) ||
      (run.synthesis && run.synthesis.id === stepId ? run.synthesis : null);
    if (!step) return null;
    const activityKey = (value) =>
      JSON.stringify(
        value
          ? [
              value.kind,
              value.summary,
              value.commandCount,
              value.thoughtMs,
              value.waitReason,
              value.startedAt,
              value.thoughtStartedAt,
            ]
          : null,
      );
    const before = activityKey(step.activity);
    const next = applyActivityEvent(
      step.activity,
      event?.type === 'tool' || event?.type === 'tool_start'
        ? { type: 'tool_start', ...event, info: event?.info || event }
        : event,
      Date.now(),
    );
    // 只有离散动作/摘要变化才广播完整运行快照；纯 updatedAt 变化不刷屏。
    if (activityKey(next) === before) return next;
    step.activity = next;
    this.#emit(runId, { t: 'run', run: publicRun(run) });
    this.#schedulePersist(runId);
    return next;
  }

  recordToolCall(runId, stepId, info = {}) {
    const run = this.runs.get(runId);
    if (!run) return;
    // 汇总也是一次 Harness 调用：它不在 steps 里，但在 synthesis 上，
    // 找不到就把 scope 里的 stepId 留空，而不是当成「没有这一步」。
    const step =
      (run.steps || []).find((item) => item.id === stepId) ||
      (run.synthesis && run.synthesis.id === stepId ? run.synthesis : null);
    this.#notify('onToolCall', run, step, info && typeof info === 'object' ? info : {});
  }

  /**
   * 批次 6A：追加一条带代码的事件（assignment.decided / review.finding 等）。
   *
   * 与状态迁移事件共用同一个 200 条窗口与可选落盘通道；只接收调用方已收敛的
   * 代码/ID/计数，不在这里塞自由正文。返回入队后的事件（含 seq/at）。
   */
  recordRunEvent(runId, event = {}) {
    const run = this.runs.get(runId);
    if (!run || !event || typeof event !== 'object' || Array.isArray(event)) return null;
    const base = {
      kind: 'run',
      id: '',
      name: '',
      harnessId: '',
      from: null,
      state: '',
      reason: '',
      ...event,
    };
    if (!base.at) base.at = nowIso();
    return this.#pushEvent(run, base);
  }

  /**
   * 这次运行到底有没有隔离（A-407 × A-410）。
   *
   * 沙箱结论只存在内存计划里（`sandboxPlans`），运行结束就没了。审计如果
   * 不单独记一条，半年后回头看只能回答「跑过」，回答不了「隔离了没有」——
   * 而后者才是这条记录的用途。
   *
   * 只通知观察者：结论不进 `run.events`，也不改会话记录的字段表。
   */
  recordSandbox(runId, policy = {}) {
    const run = this.runs.get(runId);
    if (!run) return;
    this.#notify('onSandbox', run, policy && typeof policy === 'object' ? policy : {});
  }

  setSynthesis(runId, data) {
    const run = this.runs.get(runId);
    if (!run) return null;
    run.synthesis = {
      id: newId('syn_'),
      harnessId: data.harnessId,
      name: data.name,
      monogram: data.monogram,
      role: 'synthesizer',
      // 汇总可能换人重试，第几次要记下来：前端靠 id 变化重置输出缓冲，
      // 排查时也能一眼看出这条结论是第几个 Harness 交出来的。
      attempt: Number(data.attempt) || 1,
      round: 1,
      label: '汇总',
      state: STATES.PENDING,
      stateAt: nowIso(),
      waitingOn: null,
      startedAt: null,
      endedAt: null,
      durationMs: null,
      exitCode: null,
      error: '',
      // 结构化退出原因：error 是给人看的句子，措辞会变；这个字段用来做判断。
      reason: '',
      truncated: false,
      stdinMode: false,
      output: '',
      thinking: '',
    };
    this.#pushEvent(run, {
      kind: 'synthesis',
      id: run.synthesis.id,
      name: run.synthesis.name,
      harnessId: run.synthesis.harnessId,
      from: null,
      state: STATES.PENDING,
      reason: 'created',
      at: run.synthesis.stateAt,
    });
    this.#emit(runId, { t: 'run', run: publicRun(run) });
    this.#schedulePersist(runId);
    return run.synthesis;
  }

  appendSynthesis(runId, text, stream = 'out') {
    const run = this.runs.get(runId);
    if (!run || !run.synthesis) return;
    const chunk = String(text ?? '');
    if (!chunk) return;
    if (stream === 'think') {
      run.synthesis.thinking = (run.synthesis.thinking || '') + chunk;
      if (run.synthesis.thinking.length > MAX_STEP_OUTPUT) {
        run.synthesis.thinking = run.synthesis.thinking.slice(0, MAX_STEP_OUTPUT);
      }
      this.#emit(runId, {
        t: 'chunk',
        stepId: run.synthesis.id,
        harnessId: run.synthesis.harnessId,
        s: 'think',
        d: chunk,
        synthesis: true,
      });
      this.#schedulePersist(runId);
      return;
    }
    run.synthesis.output += chunk;
    // 汇总以前只截落盘、不截内存：一个话多的汇总者能把常驻内存撑到任意大。
    // 与单步共用同一个上限，内存与磁盘才是同一份规则。
    if (run.synthesis.output.length > MAX_STEP_OUTPUT) {
      run.synthesis.output = run.synthesis.output.slice(0, MAX_STEP_OUTPUT);
    }
    this.#emit(runId, {
      t: 'chunk',
      stepId: run.synthesis.id,
      harnessId: run.synthesis.harnessId,
      s: stream,
      d: chunk,
      synthesis: true,
    });
    this.#schedulePersist(runId);
  }

  updateSynthesis(runId, patch) {
    const run = this.runs.get(runId);
    if (!run || !run.synthesis) return null;
    if (patch.state) {
      this.#record(run, 'synthesis', run.synthesis, normalizeState(patch.state, run.synthesis.state), {
        reason: patch.reason || '',
      });
    }
    if (patch.waitingOn !== undefined) run.synthesis.waitingOn = patch.waitingOn || null;
    // `sandbox` / `failure` 与单步同一套字段：汇总是另一次真实调用，
    // 记录里看不到它有没有隔离、失败属于哪一类，就等于白跑。
    for (const key of [
      'startedAt',
      'endedAt',
      'durationMs',
      'exitCode',
      'error',
      'reason',
      'truncated',
      'stdinMode',
      'sandbox',
      'failure',
      'limits',
      'thinking',
      'usage',
    ]) {
      if (patch[key] !== undefined) run.synthesis[key] = patch[key];
    }
    if (patch.usage !== undefined) run.synthesis.usage = normalizeStepUsage(patch.usage);
    const rawMeta = sanitizeStepRawMeta(patch);
    for (const key of STEP_RAW_META_KEYS) {
      if (patch[key] !== undefined) run.synthesis[key] = rawMeta[key];
    }
    this.#emit(runId, { t: 'run', run: publicRun(run) });
    this.#schedulePersist(runId);
    return run.synthesis;
  }

  /**
   * 收尾一次运行。
   *
   * state 是统一状态，outcome 只在 COMPLETED 时有意义（ok / partial）。
   * 重复收尾是允许的：取消请求和编排层的 finally 都可能走到这里，第二次
   * 只补时间与说明，不再产生一条同状态事件。
   */
  finishRun(runId, state, note = '', outcome = null, noteParts = null) {
    const run = this.runs.get(runId);
    if (!run) return null;
    // 同状态二次收尾时 #record 不产生事件（也就没人标脏），但 outcome / note /
    // endedAt 仍然会变。少这一行，磁盘和内存从此各说一套。
    this.dirty.add(runId);
    const next = normalizeState(state, STATES.FAILED);
    this.#record(run, 'run', run, next, { reason: outcome || '' });
    run.outcome = next === STATES.COMPLETED ? outcome || OUTCOMES.OK : null;
    run.endedAt = nowIso();
    if (note) {
      run.note = redact(String(note)).slice(0, 400);
      run.noteParts = sanitizeNoteParts(noteParts);
    }
    this.#collectFailures(run);
    // 收尾时 outcome / endedAt 才刚被赋值——事件那一刻还读不到，所以单独通知。
    this.#notify('onFinish', run);
    this.#emit(runId, { t: 'end', run: publicRun(run) });
    this.persist();
    return run;
  }

  subscribe(runId, listener) {
    this.bus.on(runId, listener);
    return () => this.bus.off(runId, listener);
  }
}
