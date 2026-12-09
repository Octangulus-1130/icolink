import { EventEmitter } from 'node:events';
import path from 'node:path';
import {
  HOME_DATA_DIR,
  MAX_ROUNDS,
  clampInt,
  newId,
  normalizeRounds,
  nowIso,
  redact,
} from './util.js';
import { summarizeTitle } from './title.js';
import {
  RUN_SCHEMA, buildArtifactIndex, relationProblems, toIndexEntry,
} from './storage/records.js';
import { SessionFiles } from './storage/session-files.js';
import {
  OUTCOMES,
  STATES,
  canTransition,
  isActive,
  isTerminal,
  normalizeState,
} from './status.js';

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
// 状态事件是给界面看「刚才发生了什么」的，不是完整审计日志：一次运行刷出
// 上千条排队/出队事件既没人读，也会把会话文件撑大。留最近 200 条足够回溯。
export const MAX_EVENTS = 200;

/**
 * 把「历史保留条数」收敛到合法区间。
 *
 * 配置层与存储层共用这一个函数：两处各写一套 clamp，迟早会出现「设置里存了
 * 200、存储层又按 40 裁」这种对不上的情况。
 */
export function normalizeRetentionRuns(value, fallback = MAX_RUNS) {
  return clampInt(value, MIN_RETENTION_RUNS, MAX_RETENTION_RUNS, fallback);
}

/** 允许 0：0 是「没指定」，不能当成 10 秒的下限。 */
function safeTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return clampInt(n, 10_000, 3_600_000, 0);
}
/**
 * 单步输出的上限，内存与落盘共用同一个数。
 *
 * 以前这里是两个值：内存留 2 MB，落盘却截到 6000 字符。于是「会话记录已经
 * 完整保存」这句话只对结构成立——把盘上的记录重新读出来，看到的是被截断的
 * 正文。而界面刷新、续跑、导出、统计全都读盘，等于全都在看截断版。
 *
 * 现在落盘与内存对齐；总量仍由 MAX_STORE_BYTES（64 MiB）与保留策略约束，
 * 不会因为单步变大就无上限地长。
 */
export const MAX_STEP_OUTPUT = 2_000_000;

const DISK_OUTPUT_LIMIT = MAX_STEP_OUTPUT;
// 一次运行不可能挂这么久。超过这个岁数还在 running，就别再信 ownerPid 了 ——
// 进程号会被回收，机器重启后同一个号很可能已经发给别的进程。
const ORPHAN_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** 这个进程号现在还活着吗。EPERM 说明进程在、只是不归我管，同样算活着。 */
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

export function publicEvent(event) {
  if (!event || typeof event !== 'object') return null;
  return {
    seq: Number(event.seq) || 0,
    at: typeof event.at === 'string' ? event.at : '',
    kind: typeof event.kind === 'string' ? event.kind : 'run',
    id: typeof event.id === 'string' ? event.id : '',
    name: typeof event.name === 'string' ? event.name : '',
    harnessId: typeof event.harnessId === 'string' ? event.harnessId : '',
    from: typeof event.from === 'string' ? event.from : null,
    state: typeof event.state === 'string' ? event.state : '',
    reason: typeof event.reason === 'string' ? event.reason : '',
    // 被状态机拒绝的回退：只应出现在排查里，正常流程不该有。
    rejected: event.rejected === true,
    attempted: typeof event.attempted === 'string' ? event.attempted : '',
    // 恢复事件（A-406）：原因、第几次、恢复到哪条运行。只在有值时出现，
    // 既有事件的形状保持不变。
    ...(typeof event.detail === 'string' && event.detail ? { detail: event.detail.slice(0, 300) } : {}),
    ...(Number(event.attempt) > 0 ? { attempt: Number(event.attempt) } : {}),
    ...(typeof event.childRunId === 'string' && event.childRunId
      ? { childRunId: event.childRunId.slice(0, 40) }
      : {}),
  };
}

function publicStep(step) {
  if (!step) return null;
  return {
    id: step.id,
    harnessId: step.harnessId,
    name: step.name,
    monogram: step.monogram,
    role: step.role,
    round: step.round,
    // 汇总可能换人重试，第几次得让前端看得见：不然并排几张「汇总」卡片
    // 分不出谁先谁后，排查时也没有序号可对。
    attempt: Number(step.attempt) || 1,
    label: step.label,
    // 失败分类：{ kind, reason, retryable }。取消与成功时为 null。
    failure: step.failure || null,
    // 这一步对应任务图的哪个任务。空串表示广播/接力这类没有图的任务。
    taskId: typeof step.taskId === 'string' ? step.taskId : '',
    // false 表示这一步是排产（主管的拆解），不是交付物。界面可以照常显示，
    // 但「这次任务有没有结果」不能把它算进分母。
    deliverable: step.deliverable !== false,
    // 统一状态。前端只认这一个字段，不再猜 ok / empty / failed 的差别。
    state: step.state,
    // 最后一次状态变化的时间。界面上的「最后更新」读它，不读输出流的写入时间。
    stateAt: step.stateAt || null,
    // 排队时在等什么：lane=同一 Harness 的闸门，slot=全局并发槽。
    // 这不是新状态，只是把「排队」拆开说清楚，避免用户以为卡死了。
    waitingOn: step.waitingOn || null,
    startedAt: step.startedAt,
    endedAt: step.endedAt,
    durationMs: step.durationMs,
    exitCode: step.exitCode,
    error: step.error,
    // 结构化退出原因：前端要做判断时读它，不要去匹配 error 里的中文句子。
    reason: typeof step.reason === 'string' ? step.reason : '',
    truncated: Boolean(step.truncated),
    stdinMode: Boolean(step.stdinMode),
    outputLength: typeof step.output === 'string' ? step.output.length : 0,
    // 这一步的上下文压缩记录（O-211）。null 表示没有注入材料，不是「没压缩」。
    context: step.context || null,
    // 这一次 spawn 是否被资源上限包住（A-407）。汇总是另一次真实调用，
    // 不把它带上，「汇总有没有被限住」就只能靠读代码回答。
    limits: step.limits || null,
  };
}

/** 对外快照永不携带大段输出，输出只走 chunk 事件，避免每次更新都重传。 */
export function publicRun(run) {
  if (!run) return null;
  return {
    id: run.id,
    prompt: run.prompt,
    projectId: run.projectId || '',
    // 侧栏「最近」显示的是这句概括，不是原句。放在快照里算而不是落盘：
    // 规则改了之后，已有的历史记录下次读取就跟着变，不用做数据迁移。
    title: summarizeTitle(run.prompt),
    mode: run.mode,
    // 血缘（P-302）：这次是从哪次运行续下来的、复用了什么。
    // 没有血缘时是 null / 空数组，不补一个假的「自己」。
    parentRunId: typeof run.parentRunId === 'string' ? run.parentRunId : null,
    resumedFrom: run.resumedFrom || null,
    // 分支（P-303）：从哪次运行分出来、改了哪些参数。原运行只读，
    // 分支的成果与它彻底分开，只靠这两个字段指回去。
    branchOf: run.branchOf || null,
    cwd: run.cwd,
    harnessIds: [...run.harnessIds],
    state: run.state,
    // 只有跑完（COMPLETED）才有意义：ok 还是 partial。失败原因另见 failures。
    outcome: run.outcome || null,
    note: run.note,
    cancelled: Boolean(run.cancelled),
    rounds: run.rounds,
    synthesize: Boolean(run.synthesize),
    synthesizerId: run.synthesizerId,
    timeoutMs: run.timeoutMs,
    // 预算用量（O-210）。历史记录里没有这一项时是 null，表示「这次没有记录」，
    // 不等于「没有超预算」。
    budget: run.budget || null,
    // 规划失败后的处置方式（O-202）。老记录没有这一项时按 stop 读：
    // 现在默认就是停止，历史行为不该反过来影响新的判断。
    planFallback: run.planFallback === 'broadcast' ? 'broadcast' : 'stop',
    // 任务图与质量报告（O-201/O-208）。老记录没有这两项时是 null，
    // 表示「这次没有记录」，不是「一切正常」。
    graph: publicGraph(run.graph),
    // 恢复结论要给界面看：是「已恢复」「等人确认」还是「放弃了」。
    recovery: run.recovery ? { ...run.recovery } : null,
    // 产物索引：界面要答「这次产出了哪些文件、归谁」。条数由任务数决定，
    // 最多几十条，跟着 run 一起下发比再开一个接口简单。
    artifacts: buildArtifactIndex(run),
    // 输入材料与结论引用（A-408）。所有对外出口都走 publicRun，漏了这两项
    // 的后果不是「少个字段」：前端拿不到清单 → 「材料」按钮永远隐藏、
    // 按份拉正文的入口在界面上不可达，验收里「用户可以查看」整条不成立。
    materials: Array.isArray(run.materials) ? run.materials : null,
    citations: Array.isArray(run.citations) ? run.citations : null,
    // 跨项目数据流向与依赖（A-409）。所有对外出口都走 publicRun：不投影
    // 这两项，HTTP 客户端就永远看不到「这次读了谁的数据、等了谁」。
    // 只给引用与**路径条数**，不回传绝对路径——publicRun 同时是成果导出的
    // 入口，绝对路径会跟着导出的包一起离开这台机器。
    crossProject: Array.isArray(run.crossProject)
      ? run.crossProject.map((item) => ({
        shareId: item.shareId || '',
        fromProjectId: item.fromProjectId || '',
        toProjectId: item.toProjectId || '',
        fingerprint: item.fingerprint || '',
        mode: 'read',
        at: item.at || '',
        pathCount: Array.isArray(item.paths) ? item.paths.length : 0,
      }))
      : null,
    dependsOn: Array.isArray(run.dependsOn) ? run.dependsOn : null,
    quality: run.quality || null,
    sources: Array.isArray(run.sources) ? run.sources : [],
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    // 最后一次状态变化。界面用它回答「这条记录是什么时候停下来的」。
    updatedAt: run.updatedAt || run.createdAt,
    // 这次运行当时用的是哪一档权限、带了哪些环境变量名。审计用：HTTP/CLI
    // 客户端读到的就是当时的事实；值从不落盘，所以这里也不会有任何密钥。
    permission: run.permission || null,
    envPolicy: run.envPolicy || {},
    // 单个 Agent 的失败与整个任务失败是两件事：前者收进 failures，
    // 后者由 state=FAILED 表达。前端不该再把所有 step 失败都算成任务失败。
    failures: (run.failures || []).map((item) => ({ ...item })),
    // 只带最近 24 条：够界面画出「谁失败了、换谁重试」，又不至于每次快照重传全程。
    events: (run.events || []).slice(-24).map(publicEvent).filter(Boolean),
    // 正在重试时的上下文：第几次、从谁换到谁。失败重试结束后保留最后一次，
    // 让人能解释「为什么最终答案是另一个 Harness 给的」。
    retry: run.retry ? { ...run.retry } : null,
    steps: run.steps.map(publicStep),
    synthesis: publicStep(run.synthesis),
  };
}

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
    this.#load();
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
      console.warn(`[icolink] 非终态记录过多（${activeAll.length}），本次只加载最新的 ${MAX_ACTIVE_LOAD} 条；其余保留在磁盘上。`);
    }
    const terminal = sanitized.filter((run) => isTerminal(run.state)).sort(newestFirst);
    const room = Math.max(0, this.storage.maxRuns - active.length);
    for (const run of active) this.runs.set(run.id, run);
    for (const run of terminal.slice(0, room)) this.runs.set(run.id, run);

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
      console.warn(`[icolink] 会话记录已迁移到分文件存储，原文件保留为 ${this.archivedLegacy || '(未备份)'}。`);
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
    if (!canTransition(from, next)) {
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
    return {
      schema: RUN_SCHEMA,
      ...run,
      prompt: redact(run.prompt).slice(0, 4000),
      note: redact(String(run.note || '')),
      // 事件、失败清单、重试理由都是「一句话」，逐条过脱敏。它们进的是
      // 会话记录，而会话记录会被导出、被贴进工单——这是最容易漏的一层。
      events: Array.isArray(run.events) ? run.events.map(redactFields) : run.events,
      failures: Array.isArray(run.failures) ? run.failures.map(redactFields) : run.failures,
      retry: run.retry ? redactFields(run.retry) : run.retry,
      steps: run.steps.map((step) => ({
        ...redactFields(step),
        // failure 是嵌套对象，redactFields 只洗顶层字符串；reason 走一次脱敏，
        // 免得将来某个 kind 的说明回填了原始报文。
        failure: step.failure
          ? { ...step.failure, reason: redact(String(step.failure.reason || '')) }
          : (step.failure ?? null),
        output: typeof step.output === 'string' ? step.output.slice(0, DISK_OUTPUT_LIMIT) : '',
      })),
      synthesis: run.synthesis
        ? { ...redactFields(run.synthesis), output: String(run.synthesis.output || '').slice(0, DISK_OUTPUT_LIMIT) }
        : null,
      // 产物索引不是新的事实来源，是 `graph.tasks[].artifacts` 的投影：
      // 读的时候不必自己反推「这个文件是谁写的」。
      artifacts: buildArtifactIndex(run),
    };
  }

  persist() {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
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
        else if (!this.storage.removeRun(runId)) {
          // 删不掉就留到下次再试；不能假装成功，否则索引与磁盘会对不上。
          this.dirty.add(runId);
          this.lastPersistError = `删除历史记录失败：${runId}`;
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
    const protectedIds = [...this.runs.values()]
      .filter((run) => !isTerminal(run.state))
      .map((run) => run.id);
    try {
      // prune 现在把「删不掉的」单独交回：删不掉的那条要留在索引里，
      // 否则重启时它会被当成索引外记录重新扫回来——看起来像已删记录复活。
      const pruned = this.storage.prune({ entries, protectedIds }) || {};
      const removed = Array.isArray(pruned.removed) ? pruned.removed : [];
      const failed = new Set(Array.isArray(pruned.failed) ? pruned.failed : []);
      if (removed.length) {
        // 内存与磁盘必须一致：只删文件不删内存，下一次 persist 会把它们写回来，
        // 「保留策略」就成了每 1.2 秒复活一次的笑话。
        for (const runId of removed) this.runs.delete(runId);
      }
      if (failed.size) this.lastPersistError = `有 ${failed.size} 条历史记录删不掉，已保留索引`;
      const gone = new Set(removed);
      this.storage.saveIndex(entries.filter((entry) => !gone.has(entry.id) || failed.has(entry.id)));
    } catch (error) {
      this.lastPersistError = String(error?.message || error);
    }
  }

  createRun(input) {
    const run = {
      id: newId('run_'),
      prompt: redact(String(input.prompt || '')).slice(0, 20000),
      mode: input.mode,
      // 项目归属（P-309）。空串表示「没有指定项目」的历史 / CLI 运行，
      // 不是「默认项目」——两者在筛选时要分开，否则旧记录会被算进某个项目。
      projectId: typeof input.projectId === 'string' && /^prj_[a-z0-9]{8,20}$/.test(input.projectId)
        ? input.projectId
        : '',
      cwd: input.cwd,
      harnessIds: [...input.harnessIds],
      // 统一状态：创建即 PENDING，交给调度器时转 QUEUED。
      state: STATES.PENDING,
      // 只有 COMPLETED 才写 outcome；其余终态由 state 本身说明问题。
      outcome: null,
      note: '',
      cancelled: false,
      rounds: normalizeRounds(input.rounds),
      synthesize: Boolean(input.synthesize),
      synthesizerId: input.synthesizerId || null,
      // 0 表示「这次没指定」，由每个 Harness 自己的配置决定；非 0 才是用户点名的上限。
      timeoutMs: safeTimeout(input.timeoutMs),
      timeoutExplicit: input.timeoutExplicit === true && safeTimeout(input.timeoutMs) > 0,
      // 主管规划连续失败后怎么办：`stop`（默认，停下来让人改规划）或
      // `broadcast`（退回旧行为，把原任务发给所有人）。放在 run 上而不是
      // 全局设置里：它表达的是「这一次我认不认退化」。
      planFallback: input.planFallback === 'broadcast' ? 'broadcast' : 'stop',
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
      parentRunId: typeof input.parentRunId === 'string' && /^run_[A-Za-z0-9_-]{4,40}$/.test(input.parentRunId)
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
    const terminal = [...this.runs.values()]
      .filter((run) => isTerminal(run.state))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    // 活跃运行先占额度；剩下的才轮到最新的终态记录。
    const room = Math.max(0, this.storage.maxRuns - active.length);
    const removed = [];
    for (const run of terminal.slice(room)) {
      // removeRun 失败时返回 false（不抛）：不能把内存删掉、磁盘留着。
      // 否则重启时 index 外的文件会被 scan 回来，「已清理」的记录复活。
      const ok = this.storage.removeRun(run.id);
      if (!ok) {
        this.lastPersistError = `清理历史记录失败：${run.id}`;
        continue;
      }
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
    const ordered = sanitized
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    // 磁盘 + 内存合并：落盘是防抖的，刚落定的那条运行磁盘上可能还没有，
    // 内存里的那份也可能是更新的快照。同 id 以内存为准——它一定是较新的。
    const byId = new Map(ordered.map((run) => [run.id, run]));
    for (const run of this.runs.values()) byId.set(run.id, run);
    const merged = [...byId.values()]
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const active = merged.filter((run) => !isTerminal(run.state));
    // 活跃运行优先，且不允许 limit 超过保留上限造成无界返回。
    const cap = Math.max(this.storage.maxRuns, active.length);
    const asked = Number(limit) > 0
      ? Math.min(Math.max(1, Math.trunc(Number(limit))), cap)
      : cap;
    // 统计同样不能只按 createdAt 切：较新的终态记录会把活跃运行挤出 cap。
    const picked = new Set();
    for (const run of active) {
      if (picked.size >= asked) break;
      picked.add(run.id);
    }
    for (const run of merged) {
      if (picked.size >= asked) break;
      if (!picked.has(run.id)) picked.add(run.id);
    }
    const missing = Number(loaded?.missing) || 0;
    const degraded = Boolean(loaded?.unsupported) || missing > 0 || skipped > 0;
    const reason = loaded?.unsupported
      ? '索引格式无法识别'
      : (missing > 0
        ? `有 ${missing} 条记录文件丢失`
        : (skipped > 0 ? `跳过 ${skipped} 条损坏记录` : ''));
    return {
      runs: merged.filter((run) => picked.has(run.id)),
      degraded,
      reason,
    };
  }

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
   * @returns {object|null} 内存里的运行记录（读不到返回 null）
   */
  ensureRun(runId) {
    const cached = this.runs.get(runId);
    if (cached) return cached;
    let loaded = null;
    try {
      loaded = this.storage?.readRun?.(runId) || null;
    } catch {
      loaded = null;
    }
    if (!loaded || typeof loaded !== 'object') return null;
    // 读盘结果已经过 storage 的清洗；这里再兜一层公开形状，避免把半截记录塞进内存。
    const run = { ...loaded, steps: Array.isArray(loaded.steps) ? loaded.steps : [] };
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
    let loaded = null;
    try {
      loaded = this.storage?.readRun?.(runId) || null;
    } catch {
      loaded = null;
    }
    if (!loaded || typeof loaded !== 'object') return cached;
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
      for (const step of run.steps) {
        if (!isActive(step.state)) continue;
        this.#record(run, 'step', step, step.cancelled || run.cancelled ? STATES.CANCELLED : STATES.FAILED, {
          reason: 'orphan',
          at: endedAt,
        });
        step.error = reason;
        step.endedAt = step.endedAt || endedAt;
      }
      if (run.synthesis && isActive(run.synthesis.state)) {
        this.#record(run, 'synthesis', run.synthesis, finalState === STATES.CANCELLED ? STATES.CANCELLED : STATES.FAILED, {
          reason: 'orphan',
          at: endedAt,
        });
        run.synthesis.error = reason;
        run.synthesis.endedAt = run.synthesis.endedAt || endedAt;
      }
      this.#record(run, 'run', run, finalState, { reason: 'orphan', at: endedAt });
      run.outcome = finalState === STATES.COMPLETED ? OUTCOMES.OK : null;
      run.endedAt = run.endedAt || endedAt;
      run.note = reason.slice(0, 400);
      this.#collectFailures(run);
      adopted.push(run.id);
    }
    if (adopted.length) this.persist();
    return adopted;
  }

  list(limit = 20) {
    const all = [...this.runs.values()]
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
        mode: run.mode,
        // 侧栏按项目筛选（P-309）读的是这条列表，不是落盘索引；
        // 少这一项，界面会永远显示「这个项目还没有会话」。
        projectId: run.projectId || '',
        state: run.state,
        outcome: run.outcome || null,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt || run.createdAt,
        endedAt: run.endedAt,
        prompt: run.prompt.slice(0, 120),
        title: summarizeTitle(run.prompt),
        harnessIds: [...run.harnessIds],
        stepCount: run.steps.length,
      }));
  }

  updateRun(runId, patch) {
    const run = this.runs.get(runId);
    if (!run) return null;
    if (patch.state) this.#record(run, 'run', run, normalizeState(patch.state, run.state), {
      reason: patch.reason || '',
    });
    if (patch.outcome !== undefined) run.outcome = patch.outcome || null;
    if (patch.note !== undefined) run.note = String(patch.note).slice(0, 400);
    // A-408：输入材料清单。只存引用与结论，正文不落库——会话文件不该被
    // 一份 PDF 的全文撑大，正文本来就有独立副本。
    if (patch.materials !== undefined) run.materials = sanitizeMaterials(patch.materials);
    // A-408：结论对材料的引用（含无效引用与原因）。
    if (patch.citations !== undefined) run.citations = sanitizeCitations(patch.citations);
    if (patch.cancelled !== undefined) run.cancelled = Boolean(patch.cancelled);
    if (patch.startedAt !== undefined) run.startedAt = patch.startedAt;
    if (patch.endedAt !== undefined) run.endedAt = patch.endedAt;
    if (patch.retry !== undefined) run.retry = patch.retry ? { ...patch.retry } : null;
    // 预算快照每步刷新一次：界面要在任务还在跑的时候就能看到用得怎么样，
    // 而不是等结束。清洗在这里做，避免任意对象被写进会话文件。
    if (patch.budget !== undefined) run.budget = sanitizeBudget(patch.budget);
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
      role: data.role || 'member',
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

  updateStep(runId, stepId, patch) {
    const run = this.runs.get(runId);
    if (!run) return null;
    const step = run.steps.find((item) => item.id === stepId);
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
          failure: patch.failure && typeof patch.failure === 'object'
            ? { kind: patch.failure.kind || '', retryable: patch.failure.retryable === true }
            : undefined,
        },
      });
    }
    if (patch.waitingOn !== undefined) step.waitingOn = patch.waitingOn || null;
    const allowed = [
      'startedAt', 'endedAt', 'durationMs', 'exitCode',
      'error', 'reason', 'truncated', 'stdinMode', 'output', 'label', 'round',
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
    ];
    for (const key of allowed) {
      if (patch[key] === undefined) continue;
      if (key === 'context') step[key] = sanitizeContextStats(patch[key]);
      else if (key === 'failure') step[key] = sanitizeFailure(patch[key]);
      else if (key === 'sandbox') step[key] = sanitizeSandbox(patch[key]);
      else if (key === 'limits') step[key] = sanitizeLimits(patch[key]);
      else step[key] = patch[key];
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
    const step = run.steps.find((item) => item.id === stepId);
    if (!step) return;
    const chunk = String(text ?? '');
    if (!chunk) return;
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
  recordToolCall(runId, stepId, info = {}) {
    const run = this.runs.get(runId);
    if (!run) return;
    // 汇总也是一次 Harness 调用：它不在 steps 里，但在 synthesis 上，
    // 找不到就把 scope 里的 stepId 留空，而不是当成「没有这一步」。
    const step = (run.steps || []).find((item) => item.id === stepId)
      || (run.synthesis && run.synthesis.id === stepId ? run.synthesis : null);
    this.#notify('onToolCall', run, step, info && typeof info === 'object' ? info : {});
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
      role: 'synthesis',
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
      'startedAt', 'endedAt', 'durationMs', 'exitCode', 'error', 'reason', 'truncated', 'stdinMode',
      'sandbox', 'failure', 'limits',
    ]) {
      if (patch[key] !== undefined) run.synthesis[key] = patch[key];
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
  finishRun(runId, state, note = '', outcome = null) {
    const run = this.runs.get(runId);
    if (!run) return null;
    // 同状态二次收尾时 #record 不产生事件（也就没人标脏），但 outcome / note /
    // endedAt 仍然会变。少这一行，磁盘和内存从此各说一套。
    this.dirty.add(runId);
    const next = normalizeState(state, STATES.FAILED);
    this.#record(run, 'run', run, next, { reason: outcome || '' });
    run.outcome = next === STATES.COMPLETED ? (outcome || OUTCOMES.OK) : null;
    run.endedAt = nowIso();
    if (note) run.note = String(note).slice(0, 400);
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

/** 失败清单：单个 Agent 的失败，不是整次任务失败。 */
function collectFailures(run) {
  const list = [];
  for (const step of run.steps || []) {
    // 排产步骤失败不是「某个交付者失败」。它的后果是退化成广播，已经写在
    // note 里；混进失败清单会让「三个 worker 都成功」的运行看起来有故障。
    if (step.deliverable === false) continue;
    if (!isTerminal(step.state) || step.state === STATES.COMPLETED) continue;
    list.push({
      stepId: step.id,
      harnessId: step.harnessId,
      name: step.name,
      role: step.role,
      state: step.state,
      reason: step.reason || '',
      error: step.error || '',
    });
  }
  const synthesis = run.synthesis;
  if (synthesis && isTerminal(synthesis.state) && synthesis.state !== STATES.COMPLETED) {
    list.push({
      stepId: synthesis.id,
      harnessId: synthesis.harnessId,
      name: synthesis.name,
      role: 'synthesis',
      state: synthesis.state,
      reason: synthesis.reason || '',
      error: synthesis.error || '',
      synthesis: true,
    });
  }
  return list.slice(0, 24);
}

/** 磁盘上的内容可能被手工改过，逐字段重建，避免原型污染或超大对象。 */
function sanitizeStoredRun(item) {
  if (!item || typeof item !== 'object') return null;
  if (typeof item.id !== 'string' || !/^run_[A-Za-z0-9_-]{4,40}$/.test(item.id)) return null;
  const steps = Array.isArray(item.steps) ? item.steps.slice(0, 24).map(sanitizeStoredStep).filter(Boolean) : [];
  const synthesis = sanitizeStoredStep(item.synthesis);
  // 旧记录只有小写 status。done/partial 都归 COMPLETED，差别落在 outcome 上——
  // 状态只有一套，前端不必再为「partial 算不算完成」写一次判断。
  const legacy = typeof item.status === 'string' ? item.status : '';
  const state = normalizeState(item.state || legacy, STATES.FAILED);
  const outcome = state !== STATES.COMPLETED
    ? null
    : (item.outcome === OUTCOMES.PARTIAL || (!item.outcome && legacy === 'partial')
      ? OUTCOMES.PARTIAL
      : OUTCOMES.OK);
  const events = Array.isArray(item.events)
    ? item.events.slice(-MAX_EVENTS).map(publicEvent).filter(Boolean)
    : [];
  const createdAt = typeof item.createdAt === 'string' ? item.createdAt : nowIso();
  const run = {
    id: item.id,
    prompt: typeof item.prompt === 'string' ? redact(item.prompt).slice(0, 20000) : '',
    mode: typeof item.mode === 'string' ? item.mode.slice(0, 20) : 'broadcast',
    projectId: typeof item.projectId === 'string' && /^prj_[a-z0-9]{8,20}$/.test(item.projectId)
      ? item.projectId
      : '',
    parentRunId: typeof item.parentRunId === 'string' && /^run_[A-Za-z0-9_-]{4,40}$/.test(item.parentRunId)
      ? item.parentRunId
      : null,
    resumedFrom: sanitizeResume(item.resumedFrom),
    branchOf: sanitizeBranch(item.branchOf),
    cwd: typeof item.cwd === 'string' ? item.cwd.slice(0, 400) : '',
    // 谁在跑这次运行。必须在读取时保留：编排层的 cancel 靠它判断「这条运行
    // 属于别的进程，不要在本地写 CANCELLED」。丢了它，跨进程取消就会假装
    // 成功，而对方还在跑并把状态覆盖回去。
    ownerPid: Number.isInteger(Number(item.ownerPid)) && Number(item.ownerPid) > 0
      ? Number(item.ownerPid)
      : 0,
    harnessIds: Array.isArray(item.harnessIds)
      ? item.harnessIds.filter((id) => typeof id === 'string').slice(0, 12)
      : [],
    state,
    outcome,
    note: typeof item.note === 'string' ? item.note.slice(0, 400) : '',
    cancelled: Boolean(item.cancelled),
    rounds: normalizeRounds(item.rounds),
    synthesize: Boolean(item.synthesize),
    synthesizerId: typeof item.synthesizerId === 'string' ? item.synthesizerId.slice(0, 40) : null,
    timeoutMs: safeTimeout(item.timeoutMs),
    // 老会话没有这个字段，一律按「没指定」读，别把历史值当成用户的意思。
    timeoutExplicit: item.timeoutExplicit === true && safeTimeout(item.timeoutMs) > 0,
    budget: sanitizeBudget(item.budget),
    planFallback: item.planFallback === 'broadcast' ? 'broadcast' : 'stop',
    graph: sanitizeTaskGraph(item.graph),
    // 设计图（A-404）：读取时也要走同一套清洗，否则「存了一次、重启就没了」。
    design: sanitizeDesignGraph(item.design),
    // 输入材料清单（A-408）：不再存正文，只留引用与结论。
    materials: sanitizeMaterials(item.materials),
    crossProject: sanitizeCrossProject(item.crossProject),
    dependsOn: sanitizeDependsOn(item.dependsOn),
    // 结论对材料的引用（A-408）：旧记录没有就是 null。
    citations: sanitizeCitations(item.citations),
    recovery: sanitizeRecovery(item.recovery),
    quality: sanitizeQuality(item.quality),
    sources: sanitizeSources(item.sources),
    createdAt,
    updatedAt: typeof item.updatedAt === 'string'
      ? item.updatedAt
      : (events[events.length - 1]?.at || createdAt),
    startedAt: typeof item.startedAt === 'string' ? item.startedAt : null,
    endedAt: typeof item.endedAt === 'string' ? item.endedAt : null,
    // 老会话没有授权快照。null 表示「当时没有记录」，不等于「用的是默认权限」——
    // 不能在读取时补一个 workspace，那会把「未知」伪装成「已确认」。
    permission: sanitizePermission(item.permission),
    envPolicy: sanitizeEnvPolicy(item.envPolicy),
    events,
    seq: clampInt(item.seq, 0, Number.MAX_SAFE_INTEGER, events.length),
    failures: [],
    retry: sanitizeRetry(item.retry),
    steps,
    synthesis,
  };
  run.failures = collectFailures(run);
  return run;
}

/**
 * 预算快照（O-210）。
 *
 * 这是 `RunBudget#toJSON()` 的落盘版本，读取时**不重新计算**：一次历史运行用了
 * 多少、当时的上限是多少，是既成事实，换算规则以后再变也不该改写它。所以这里
 * 只做白名单与长度约束，不做推导。
 *
 * `used: null` 必须原样保留：它表示「这一项判断不了」（CLI 没回报 token），
 * 读盘时补成 0 会把未知伪装成「用了零」。
 */
function sanitizeBudget(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const num = (value) => (Number.isFinite(Number(value)) && value !== null && value !== ''
    ? Number(value)
    : null);
  const text = (value, max = 160) => (typeof value === 'string' ? value.slice(0, max) : '');
  const policy = ['stop', 'ask', 'degrade'].includes(raw.policy) ? raw.policy : 'stop';

  const limits = {};
  for (const [key, value] of Object.entries(raw.limits || {})) {
    if (!/^max[A-Z][A-Za-z]{2,24}$/.test(key)) continue;
    const n = num(value);
    limits[key] = n != null && n > 0 ? n : null;
  }

  const usage = Array.isArray(raw.usage)
    ? raw.usage.slice(0, 8).map((row) => {
      if (!row || typeof row !== 'object') return null;
      return {
        key: text(row.key, 30),
        label: text(row.label, 20),
        unit: text(row.unit, 10),
        limit: num(row.limit),
        // 未知就是 null，不补 0。
        used: num(row.used),
        source: ['measured', 'estimated', 'unknown'].includes(row.source) ? row.source : 'unknown',
        status: ['ok', 'warning', 'exceeded', 'unknown', 'unset'].includes(row.status) ? row.status : 'unknown',
        note: text(row.note, 120),
        text: text(row.text, 80),
      };
    }).filter(Boolean)
    : [];

  const events = Array.isArray(raw.events)
    ? raw.events.slice(-40).map((event) => {
      if (!event || typeof event !== 'object') return null;
      return {
        at: text(event.at, 30),
        kind: text(event.kind, 12),
        key: text(event.key, 30),
        label: text(event.label, 20),
        detail: text(event.detail, 200),
        policy: ['stop', 'ask', 'degrade'].includes(event.policy) ? event.policy : policy,
      };
    }).filter(Boolean)
    : [];

  const decision = raw.decision && typeof raw.decision === 'object'
    ? {
      action: ['stop', 'pause', 'degrade', 'continue'].includes(raw.decision.action)
        ? raw.decision.action
        : 'stop',
      note: text(raw.decision.note, 200),
      breach: raw.decision.breach && typeof raw.decision.breach === 'object'
        ? {
          key: text(raw.decision.breach.key, 30),
          label: text(raw.decision.breach.label, 20),
          text: text(raw.decision.breach.text, 80),
        }
        : null,
    }
    : null;

  const measure = (value) => (value && typeof value === 'object'
    ? {
      value: num(value.value),
      source: ['measured', 'estimated', 'unknown'].includes(value.source) ? value.source : 'unknown',
      note: text(value.note, 120),
    }
    : { value: null, source: 'unknown', note: '' });

  return {
    policy,
    limits,
    usage,
    status: ['ok', 'warning', 'exceeded'].includes(raw.status) ? raw.status : 'ok',
    unknown: Array.isArray(raw.unknown)
      ? raw.unknown.filter((key) => typeof key === 'string').slice(0, 8).map((key) => key.slice(0, 30))
      : [],
    decision,
    degraded: raw.degraded && typeof raw.degraded === 'object'
      ? {
        reason: text(raw.degraded.reason, 200),
        stopNewRounds: Boolean(raw.degraded.stopNewRounds),
        skipSynthesis: Boolean(raw.degraded.skipSynthesis),
        concurrency: num(raw.degraded.concurrency),
        freezeAgents: Boolean(raw.degraded.freezeAgents),
      }
      : null,
    paused: Boolean(raw.paused),
    events,
    tokens: measure(raw.tokens),
    cost: measure(raw.cost),
    steps: clampInt(raw.steps, 0, 100_000, 0),
    elapsedMs: clampInt(raw.elapsedMs, 0, 86_400_000, 0),
  };
}

/**
 * 任务图快照（O-201 / O-202 / O-206 / O-207）。
 *
 * 运行结束后要能回答三个问题：本来打算怎么拆、每个任务派给了谁、哪一步没过。
 * 只在内存里的话，这些答案会随进程消失，用户手上只剩一段汇总文字。
 *
 * 这里刻意**不存完整输出**（只留 200 字摘要）：任务图是索引，不是内容仓库；
 * 正文在对应 step 里，重复存一份只会让会话文件翻倍。
 */
/**
 * 汇总的来源索引（O-212 第 4、5 条）。
 *
 * 它回答的是「最终答案里这句来自哪个任务」——把任务 id、执行者与产物放在
 * 一起，用户才能从结论回到原始输出。没有 id 的条目一律丢弃：一个不能回到
 * 具体任务的「来源」只是装饰。
 */
/**
 * 下发给界面的任务图投影。
 *
 * 完整图里带着续跑要用的 `expectedOutput` / `requires` / `retryPolicy` /
 * `reviewPolicy`，还有最长 1200 字的描述。它们对界面没用，却会随每一次
 * `updateStep` 进 SSE——16 个任务就能把单条事件推到几十 KB，侧栏会明显变卡。
 * 存储里保留完整字段，这里只挑界面真正会读的。
 */
function publicGraph(graph) {
  if (!graph || !Array.isArray(graph.tasks)) return graph || null;
  return {
    ...graph,
    tasks: graph.tasks.map((task) => ({
      id: task.id,
      title: task.title,
      description: typeof task.description === 'string' ? task.description.slice(0, 200) : '',
      status: task.status,
      ok: task.ok,
      assignedHarness: task.assignedHarness,
      dependencies: task.dependencies,
      // 汇合策略跟着图一起下发：界面上「这个任务在等几条分支、够几条就开跑」
      // 只能从这一项读，不能靠依赖条数猜（any 与 quorum 的依赖是同一组边）。
      join: task.join || null,
      attempts: task.attempts,
      needsHuman: task.needsHuman,
      error: task.error,
      artifacts: task.artifacts,
      provenance: task.provenance || null,
      sharedArtifacts: task.sharedArtifacts,
      artifactsShared: task.artifactsShared,
      reviews: task.reviews,
      assignmentReasons: task.assignmentReasons,
      outputDigest: task.outputDigest,
      // A-404：条件跳过要能被界面看到，不能与「完成」混在一起。
      skipped: task.skipped === true,
    })),
  };
}

function sanitizeSources(raw) {
  if (!Array.isArray(raw)) return [];
  const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
  return raw.slice(0, 16).map((item) => {
    if (!item || typeof item !== 'object') return null;
    const id = text(item.id, 40);
    if (!id) return null;
    return {
      id,
      harnessId: text(item.harnessId, 40),
      name: text(item.name, 60),
      artifacts: Array.isArray(item.artifacts)
        ? item.artifacts.filter((file) => typeof file === 'string').slice(0, 6).map((file) => file.slice(0, 200))
        : [],
    };
  }).filter(Boolean);
}

/**
 * 续跑血缘（P-302）。只保留「从哪次、复用了哪些已完成任务与文件」，
 * 不复制上一次的原文：原文留在父运行的记录里，指过去就行。
 */
function sanitizeResume(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const runId = typeof raw.runId === 'string' && /^run_[A-Za-z0-9_-]{4,40}$/.test(raw.runId)
    ? raw.runId
    : '';
  if (!runId) return null;
  const tasks = Array.isArray(raw.tasks)
    ? raw.tasks
      .filter((item) => item && typeof item.id === 'string')
      .slice(0, 32)
      .map((item) => ({
        id: item.id.slice(0, 40),
        title: typeof item.title === 'string' ? item.title.slice(0, 80) : '',
        artifacts: Array.isArray(item.artifacts)
          ? item.artifacts.filter((f) => typeof f === 'string').slice(0, 8).map((f) => f.slice(0, 200))
          : [],
      }))
    : [];
  return {
    runId,
    at: typeof raw.at === 'string' ? raw.at.slice(0, 40) : '',
    tasks,
    artifacts: Array.isArray(raw.artifacts)
      ? raw.artifacts.filter((f) => typeof f === 'string').slice(0, 32).map((f) => f.slice(0, 200))
      : [],
  };
}

/**
 * 分支血缘（P-303）。只记「从哪次分出来、改了哪几项」。
 *
 * 不存改前改后的值：父运行就在那里，对比要看原文直接读它；
 * 复制一份「旧值」只会在两边不一致时多一个说不清的第三份事实。
 */
function sanitizeBranch(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const runId = typeof raw.runId === 'string' && /^run_[A-Za-z0-9_-]{4,40}$/.test(raw.runId)
    ? raw.runId
    : '';
  if (!runId) return null;
  const allowed = new Set(['prompt', 'harnessIds', 'mode', 'rounds', 'cwd', 'synthesize']);
  const changes = Array.isArray(raw.changes)
    ? raw.changes.filter((item) => allowed.has(item)).slice(0, 6)
    : [];
  return {
    runId,
    at: typeof raw.at === 'string' ? raw.at.slice(0, 40) : '',
    changes,
  };
}

/** 跨项目任务依赖（A-409）：只记运行 id 与项目归属，不复制任何数据。 */
function sanitizeDependsOn(raw) {
  if (!Array.isArray(raw)) return null;
  const list = raw
    .filter((item) => item && typeof item === 'object')
    .slice(0, 8)
    .map((item) => ({
      runId: typeof item.runId === 'string' && /^run_[A-Za-z0-9_-]{4,60}$/.test(item.runId) ? item.runId : '',
      projectId: typeof item.projectId === 'string' ? item.projectId.slice(0, 40) : '',
      stateAtStart: typeof item.stateAtStart === 'string' ? item.stateAtStart.slice(0, 20) : '',
    }))
    .filter((item) => item.runId);
  return list.length ? list : null;
}

/**
 * 跨项目数据流向（A-409）。只记引用与指纹：不复制文件内容，撤销授权后仍可追。
 * 旧记录没有这个字段就是 `null`。
 */
function sanitizeCrossProject(raw) {
  if (!Array.isArray(raw)) return null;
  const list = raw
    .filter((item) => item && typeof item === 'object')
    .slice(0, 8)
    .map((item) => ({
      shareId: typeof item.shareId === 'string' ? item.shareId.slice(0, 40) : '',
      fromProjectId: typeof item.fromProjectId === 'string' ? item.fromProjectId.slice(0, 40) : '',
      toProjectId: typeof item.toProjectId === 'string' ? item.toProjectId.slice(0, 40) : '',
      paths: Array.isArray(item.paths)
        ? item.paths.filter((file) => typeof file === 'string' && file).slice(0, 8).map((file) => file.slice(0, 600))
        : [],
      fingerprint: typeof item.fingerprint === 'string' ? item.fingerprint.slice(0, 32) : '',
      mode: 'read',
      at: typeof item.at === 'string' ? item.at.slice(0, 40) : '',
    }))
    .filter((item) => item.shareId && item.paths.length);
  return list.length ? list : null;
}

/**
 * 输入材料清单的落盘形状（A-408）。
 *
 * 只留引用与结论，**不留正文**：一份 PDF 的全文会把会话文件撑大几个量级，而
 * 正文本来就有独立的纯文本副本（`textPath`）。旧记录没有这个字段就是 `null`。
 */
function sanitizeMaterials(raw) {
  if (!Array.isArray(raw)) return null;
  const list = raw
    .filter((item) => item && typeof item === 'object')
    .slice(0, 12)
    .map((item) => ({
      id: typeof item.id === 'string' ? item.id.slice(0, 8) : '',
      name: typeof item.name === 'string' ? item.name.slice(0, 200) : '',
      kind: typeof item.kind === 'string' ? item.kind.slice(0, 20) : '',
      mediaCategory: typeof item.mediaCategory === 'string' ? item.mediaCategory.slice(0, 20) : '',
      status: typeof item.status === 'string' ? item.status.slice(0, 20) : '',
      reason: typeof item.reason === 'string' ? item.reason.slice(0, 200) : '',
      path: typeof item.path === 'string' ? item.path.slice(0, 400) : '',
      textPath: typeof item.textPath === 'string' ? item.textPath.slice(0, 400) : '',
      textChars: Number.isFinite(Number(item.textChars)) ? Math.max(0, Number(item.textChars)) : 0,
      truncated: item.truncated === true,
    }))
    .filter((item) => item.id);
  return list.length ? list : null;
}

/**
 * 沙箱结论的落盘形状（A-407）。
 *
 * 只记「这次隔离没有、用的什么、可写到哪」，不记探测细节与本机路径列表之外的
 * 东西。旧记录没有这个字段就是 null——不按「没隔离」补默认值，那会把
 * 「没记录」说成一次确定的事实。
 */
function sanitizeSandbox(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const mode = raw.mode === 'enforced' ? 'enforced' : (raw.mode === 'off' ? 'off' : '');
  if (!mode) return null;
  return {
    mode,
    mechanism: typeof raw.mechanism === 'string' ? raw.mechanism.slice(0, 40) : '',
    allowNetwork: raw.allowNetwork !== false,
    writableRoots: Array.isArray(raw.writableRoots)
      ? raw.writableRoots.filter((item) => typeof item === 'string' && item).slice(0, 8).map((item) => item.slice(0, 300))
      : [],
    reason: typeof raw.reason === 'string' ? raw.reason.slice(0, 200) : '',
  };
}

/**
 * 结论对材料的引用（A-408）。条数有界、字段固定；无效引用保留并带原因。
 * 旧记录没有这个字段就是 `null`。
 */
function sanitizeCitations(raw) {
  if (!Array.isArray(raw)) return null;
  const list = raw
    .filter((item) => item && typeof item === 'object' && item.id)
    .slice(0, 32)
    .map((item) => ({
      id: String(item.id).slice(0, 4),
      from: Number.isFinite(Number(item.from)) ? Math.max(0, Number(item.from)) : 0,
      to: Number.isFinite(Number(item.to)) ? Math.max(0, Number(item.to)) : 0,
      valid: item.valid === true,
      reason: typeof item.reason === 'string' ? item.reason.slice(0, 200) : '',
      excerpt: typeof item.excerpt === 'string' ? item.excerpt.slice(0, 240) : '',
    }));
  return list.length ? list : null;
}

/** 资源上限的落盘形状（A-407）：只记生效的数值，不记探测细节。 */
function sanitizeLimits(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const mode = raw.mode === 'enforced' ? 'enforced' : (raw.mode === 'off' ? 'off' : '');
  if (!mode) return null;
  const number = (value, max) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.min(Math.floor(parsed), max) : 0;
  };
  const limits = raw.limits && typeof raw.limits === 'object' ? raw.limits : {};
  return {
    mode,
    backend: typeof raw.backend === 'string' ? raw.backend.slice(0, 40) : '',
    limits: {
      memoryMb: number(limits.memoryMb, 32 * 1024),
      tasks: number(limits.tasks, 4096),
      cpuPercent: number(limits.cpuPercent, 400),
    },
    reason: typeof raw.reason === 'string' ? raw.reason.slice(0, 200) : '',
  };
}

/** 失败分类的落盘形状。字段少、长度固定，旧记录没有它就是 null。 */
function sanitizeFailure(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const kind = typeof raw.kind === 'string' ? raw.kind.slice(0, 20) : '';
  if (!kind) return null;
  return {
    kind,
    reason: typeof raw.reason === 'string' ? raw.reason.slice(0, 200) : '',
    retryable: raw.retryable === true,
  };
}

/** 任务来源追踪的落盘形状。字段固定、条数有界，旧记录没有它就是 null。 */
function sanitizeProvenance(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const artifacts = Array.isArray(raw.artifacts)
    ? raw.artifacts
      .filter((item) => item && typeof item.path === 'string' && item.path)
      .slice(0, 16)
      .map((item) => ({
        path: item.path.slice(0, 300),
        by: typeof item.by === 'string' ? item.by.slice(0, 40) : '',
        at: typeof item.at === 'string' ? item.at.slice(0, 40) : '',
        shared: item.shared === true,
        ...(item.claimedBy ? { claimedBy: String(item.claimedBy).slice(0, 40) } : {}),
      }))
    : [];
  return {
    harnessId: typeof raw.harnessId === 'string' ? raw.harnessId.slice(0, 40) : '',
    startedAt: typeof raw.startedAt === 'string' ? raw.startedAt.slice(0, 40) : '',
    endedAt: typeof raw.endedAt === 'string' ? raw.endedAt.slice(0, 40) : '',
    tracked: raw.tracked === true,
    truncated: raw.truncated === true,
    sharedCount: Number.isFinite(Number(raw.sharedCount)) ? Math.max(0, Number(raw.sharedCount)) : 0,
    artifacts,
  };
}

/** 设计节点 → 运行时任务的映射（A-404）。两处都用它，避免口径分叉。 */
function sanitizeNodeMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return Object.fromEntries(Object.entries(raw)
    .filter(([key]) => typeof key === 'string')
    .slice(0, 40)
    .map(([key, value]) => [
      key.slice(0, 40),
      Array.isArray(value)
        // 一个子工作流节点最多能展开 32 个任务（节点硬上限），截到 16
        // 会让后半段任务的状态贴不回那个节点。
        ? value.filter((id) => typeof id === 'string').slice(0, 32).map((id) => id.slice(0, 40))
        : [],
    ]));
}

/**
 * 工作流的设计图（A-404）。
 *
 * 运行图是**编译产物**：验证节点变成了上游任务的 reviewer，条件节点变成了
 * 下游任务的 when，文件节点变成了文件清单，`kind` 这些设计字段在编译时
 * 就没了。所以「保存运行的任务图为模板」如果只读运行图，画布上的条件分支、
 * 验证节点、文件节点会全部退化成一排普通任务——用户跑了十分钟再存回去，
 * 拿到的是另一个流程。
 *
 * 只有从模板启动的运行才带这份数据；普通运行是 null，不占体积。
 */
function sanitizeDesignGraph(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
  const list = (value, maxItems, maxLength) => (Array.isArray(value)
    ? value.filter((item) => typeof item === 'string').slice(0, maxItems).map((item) => item.slice(0, maxLength))
    : []);
  const rawTasks = Array.isArray(raw.tasks) ? raw.tasks : [];
  const tasks = rawTasks.slice(0, 32).map((task) => {
    if (!task || typeof task !== 'object' || typeof task.id !== 'string') return null;
    return {
      id: text(task.id, 40),
      // kind 必须留下：它决定画布把这个节点画成什么，也决定重新保存时的编译。
      kind: text(task.kind, 12) || 'agent',
      title: text(task.title, 80),
      description: text(task.description, 1200),
      assignedHarness: text(task.assignedHarness, 40),
      dependencies: list(task.dependencies, 32, 40),
      requires: list(task.requires, 9, 20),
      expectedOutput: list(task.expectedOutput, 16, 200),
      inputArtifacts: list(task.inputArtifacts, 16, 200),
      files: list(task.files, 16, 200),
      reviewer: text(task.reviewer, 40),
      reviewPolicy: task.reviewPolicy && typeof task.reviewPolicy === 'object'
        ? { maxRevisions: clampInt(task.reviewPolicy.maxRevisions, 0, 8, 0) }
        : { maxRevisions: 0 },
      retryPolicy: task.retryPolicy && typeof task.retryPolicy === 'object'
        ? {
          maxAttempts: clampInt(task.retryPolicy.maxAttempts, 1, 5, 2),
          fallbackHarness: text(task.retryPolicy.fallbackHarness, 40) || null,
        }
        : { maxAttempts: 1, fallbackHarness: null },
      condition: task.condition && typeof task.condition === 'object'
        ? { op: text(task.condition.op, 16), value: text(task.condition.value, 200) }
        : null,
      joinMode: task.kind === 'join' && ['all', 'any', 'quorum'].includes(task.joinMode)
        ? task.joinMode
        : null,
      joinCount: clampInt(task.joinCount, 0, 32, 0),
      // 子工作流的模板引用：丢了它，跑完一次再「保存为模板」，
      // 画布上的子工作流节点会变成「没选模板」。
      templateId: task.kind === 'subflow' ? text(task.templateId, 40) : '',
      branch: task.branch && typeof task.branch === 'object'
        ? { ref: text(task.branch.ref, 40), matches: task.branch.matches !== false }
        : null,
      when: task.when && typeof task.when === 'object'
        ? {
          ref: text(task.when.ref, 40),
          op: text(task.when.op, 16),
          value: text(task.when.value, 200),
          negate: task.when.negate === true,
        }
        : null,
      // 坐标是界面数据，但它决定「用户回来时看到的还是不是那张图」。
      position: task.position
        && Number.isFinite(Number(task.position.x))
        && Number.isFinite(Number(task.position.y))
        ? { x: clampInt(task.position.x, -100000, 100000, 0), y: clampInt(task.position.y, -100000, 100000, 0) }
        : null,
    };
  }).filter(Boolean);
  if (!tasks.length) return null;
  return { tasks, nodeMap: sanitizeNodeMap(raw.nodeMap) };
}

/**
 * 恢复记录（A-406）。
 *
 * `state` 是结论而不是过程：`resumed` 表示已经恢复出新的运行，`manual` 表示
 * 停下来等人确认，`nothing` 表示没有可继续的部分，`dropped` 表示用户放弃。
 */
const RECOVERY_STATES = new Set(['resumed', 'manual', 'nothing', 'dropped', 'available']);
function sanitizeRecovery(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
  const ids = (value, max) => (Array.isArray(value)
    ? value.filter((item) => typeof item === 'string').slice(0, max).map((item) => item.slice(0, 40))
    : []);
  const counts = raw.counts && typeof raw.counts === 'object'
    ? Object.fromEntries(Object.entries(raw.counts)
      .filter(([, value]) => Number.isFinite(Number(value)))
      .slice(0, 6)
      .map(([key, value]) => [key.slice(0, 16), Number(value)]))
    : null;
  return {
    state: RECOVERY_STATES.has(raw.state) ? raw.state : 'manual',
    reason: text(raw.reason, 300),
    at: text(raw.at, 40),
    attempt: clampInt(raw.attempt, 0, 20, 0),
    childRunId: text(raw.childRunId, 40),
    fromRunId: text(raw.fromRunId, 40),
    blocked: ids(raw.blocked, 12),
    rerun: ids(raw.rerun, 32),
    reused: ids(raw.reused, 32),
    forced: raw.forced === true,
    counts,
  };
}

function sanitizeTaskGraph(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
  const list = (value, maxItems, maxLength) => (Array.isArray(value)
    ? value.filter((item) => typeof item === 'string').slice(0, maxItems).map((item) => item.slice(0, maxLength))
    : []);
  // 体积纪律：这个快照会随每次 `updateStep` 进入 `publicRun`，由 SSE 推给界面。
  // 32 个任务 × 12 个
  // 产物路径能让单次事件涨到百 KB 量级，推送会明显变卡。任务图是索引，
  // 不是内容仓库：保留前 16 个任务、每个任务 6 个产物，够解释「怎么拆的」。
  const rawTasks = Array.isArray(raw.tasks) ? raw.tasks : [];
  // 上限与 task-graph 的硬上限一致（32）：模板编辑器允许 32 个节点，
  // 这里截到 16 会让 17..32 号任务在落盘后消失，续跑时被判图被截断。
  const tasks = rawTasks
    .slice(0, 32).map((task) => {
      if (!task || typeof task !== 'object' || typeof task.id !== 'string') return null;
      return {
        id: text(task.id, 40),
        title: text(task.title, 80),
        // 保留任务描述：人工接管、续跑与事后排查都要知道「这一步本来要做什么」。
        // 600 字不够：续跑直接拿它当执行指令，砍在中途等于换了个任务。
        description: text(task.description, 1200),
        status: text(task.status, 20),
        assignedHarness: text(task.assignedHarness, 40),
        // 32 个节点时一个节点最多可能有 31 条依赖；截到 8 会让续跑图
        // 少边，任务在错误的时机开跑。
        dependencies: list(task.dependencies, 32, 40),
        attempts: clampInt(task.attempts, 0, 100, 0),
        // 续跑会用到的执行策略。旧版只存「展示字段」，于是续跑时 reviewer 恒为空，
        // 复核被静默跳过——正是 O-207 一直在消除的那种静默。
        reviewer: text(task.reviewer, 40),
        reviewPolicy: task.reviewPolicy && typeof task.reviewPolicy === 'object'
          ? { maxRevisions: clampInt(task.reviewPolicy.maxRevisions, 0, 8, 0) }
          : { maxRevisions: 0 },
        retryPolicy: task.retryPolicy && typeof task.retryPolicy === 'object'
          ? {
            maxAttempts: clampInt(task.retryPolicy.maxAttempts, 1, 5, 2),
            fallbackHarness: text(task.retryPolicy.fallbackHarness, 40) || null,
          }
          : null,
        requires: list(task.requires, 9, 20),
        expectedOutput: list(task.expectedOutput, 16, 200),
        // 来源追踪：落盘保留，界面才能答「这个文件是谁写的、是不是共享的」。
        provenance: sanitizeProvenance(task.provenance),
        needsHuman: task.needsHuman === true,
        // 派生字段：界面要判断「这一步成没成」时不必再对状态枚举做映射。
        ok: task.status === 'COMPLETED',
        error: text(task.error, 200),
        artifacts: list(task.artifacts, 6, 200),
        // 与别人共享的文件（O-212）：不加这一项，`classifyArtifacts` 的结果
        // 只写不读，用户事后完全看不到「这个文件可能是别人写的」。
        sharedArtifacts: list((Array.isArray(task.artifactsShared) ? task.artifactsShared : [])
          .filter((item) => item && typeof item.path === 'string')
          .map((item) => item.path), 6, 200),
        // 只存路径的话，「和谁共享」就丢了：界面能标「共享」，却回答不了
        // 「那是谁写的」。两个字段并存：路径给列表用，对象给追溯用。
        artifactsShared: Array.isArray(task.artifactsShared)
          ? task.artifactsShared
            .filter((item) => item && typeof item.path === 'string')
            .slice(0, 6)
            .map((item) => ({
              path: item.path.slice(0, 200),
              owner: typeof item.owner === 'string' ? item.owner.slice(0, 40) : '',
            }))
          : [],
        reviews: Array.isArray(task.reviews)
          ? task.reviews.slice(0, 8).map((item) => ({
            revision: clampInt(item?.revision, 0, 32, 0),
            status: text(item?.status, 20),
          }))
          : [],
        assignmentReasons: list(task.assignmentReasons, 4, 120),
        outputDigest: text(task.output, 120),
        // 条件执行（A-404）：续跑与重跑都要沿用条件；跳过状态要让界面
        // 把「跳过了」和「做完了」分开显示。
        when: task.when && typeof task.when === 'object'
          ? {
            ref: text(task.when.ref, 40),
            op: text(task.when.op, 16),
            value: text(task.when.value, 200),
            negate: task.when.negate === true,
          }
          : null,
        // 汇合策略（C04）：不落盘的话，续跑出来的图会退回「都等齐」，
        // any/quorum 的下游明明够数却永远不开始。
        join: task.join && (task.join.mode === 'any' || task.join.mode === 'quorum')
          ? {
            mode: task.join.mode,
            count: clampInt(task.join.count, 1, 32, 1),
            ...(task.join.done ? { done: clampInt(task.join.done, 1, 32, 1) } : {}),
          }
          : null,
        // 条件是否求过值：续跑据此判断「跳过/通过」是记录还是未知。
        conditionEvaluated: task.conditionEvaluated === true,
        // 崩溃恢复策略（A-406）：落盘才能让「可安全重跑」的声明跨进程生效。
        recoverySafe: task.recoverySafe === true,
        skipped: task.skipped === true,
      };
    }).filter(Boolean);
  return {
    tasks,
    // 设计节点 → 运行时任务的映射（A-404）：验证节点没有自己的任务，
    // 界面靠它把「被验证任务的复核结果」贴回验证节点。
    nodeMap: sanitizeNodeMap(raw.nodeMap),
    // 被裁掉的任务数：界面看到 `truncated` 才知道「这不是全部」，
    // 不会以为主管只拆了 16 步。
    truncated: Math.max(0, rawTasks.length - tasks.length),
    ok: Boolean(raw.ok),
    progress: raw.progress && typeof raw.progress === 'object'
      ? Object.fromEntries(Object.entries(raw.progress)
        .filter(([, value]) => Number.isFinite(Number(value)))
        .slice(0, 8)
        .map(([key, value]) => [key.slice(0, 20), Number(value)]))
      : null,
  };
}

/** 质量报告（O-208）。规则结论是既成事实，落盘时不重新推导。 */
function sanitizeQuality(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const reasons = Array.isArray(raw.reasons)
    ? raw.reasons.filter((item) => typeof item === 'string').slice(0, 20).map((item) => item.slice(0, 240))
    : [];
  return {
    verdict: ['ok', 'attention', 'defective'].includes(raw.verdict) ? raw.verdict : 'attention',
    reasons,
    // 模型评分只作附加信息，缺了就留 null——不补 0，那会被读成「评分为零」。
    modelReview: raw.modelReview && typeof raw.modelReview === 'object'
      ? {
        // null 必须原样保留：Number(null) === 0，会把「没评分」显示成「评分为零」。
        score: raw.modelReview.score == null
          ? null
          : (Number.isFinite(Number(raw.modelReview.score)) ? Number(raw.modelReview.score) : null),
        verdict: typeof raw.modelReview.verdict === 'string' ? raw.modelReview.verdict.slice(0, 20) : '',
      }
      : null,
  };
}

/**
 * 上下文压缩记录（O-211 第 9 条）。
 *
 * 只留「压了什么、为什么、从多少字到多少字」三件事。`from/to` 是解释压缩
 * 幅度的唯一凭据，缺了这两个数，一条 «summary» 记录说明不了任何问题。
 */
function sanitizeContextStats(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
  const actions = Array.isArray(raw.actions)
    ? raw.actions.slice(0, 20).map((item) => {
      if (!item || typeof item !== 'object') return null;
      return {
        action: ['summary', 'truncate', 'reference', 'dedupe', 'drop'].includes(item.action)
          ? item.action
          : 'summary',
        source: text(item.source, 40),
        from: clampInt(item.from, 0, 10_000_000, 0),
        to: clampInt(item.to, 0, 10_000_000, 0),
        note: text(item.note, 160),
      };
    }).filter(Boolean)
    : [];
  return {
    budgetChars: clampInt(raw.budgetChars, 0, 1_000_000, 0),
    usedChars: clampInt(raw.usedChars, 0, 1_000_000, 0),
    blocks: clampInt(raw.blocks, 0, 64, 0),
    budgetSource: ['harness', 'settings', 'default'].includes(raw.budgetSource)
      ? raw.budgetSource
      : 'default',
    actions,
  };
}

/** 重试上下文只保留能解释「换了谁」的字段，不接受任意对象。 */
function sanitizeRetry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const text = (value) => (typeof value === 'string' ? value.slice(0, 60) : '');
  return {
    attempt: clampInt(raw.attempt, 1, 16, 1),
    from: text(raw.from),
    fromId: text(raw.fromId),
    to: text(raw.to),
    toId: text(raw.toId),
    reason: text(raw.reason),
  };
}

/** 权限快照：只认这两种模式，其余一律当作「没有记录」。 */
function sanitizePermission(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    mode: raw.mode === 'full' ? 'full' : 'workspace',
    roots: Array.isArray(raw.roots)
      ? raw.roots.filter((value) => typeof value === 'string').slice(0, 8)
      : [],
    source: typeof raw.source === 'string' ? raw.source.slice(0, 20) : 'default',
    acknowledgedAt: typeof raw.acknowledgedAt === 'string' ? raw.acknowledgedAt : null,
  };
}

/** 环境变量授权快照：只保留名字，任何值都进不来。 */
function sanitizeEnvPolicy(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  const names = (list) => (Array.isArray(list)
    ? list.filter((name) => typeof name === 'string').slice(0, 32)
    : []);
  for (const [id, value] of Object.entries(raw).slice(0, 12)) {
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(id) || !value || typeof value !== 'object') continue;
    out[id] = {
      passthrough: names(value.passthrough),
      blocked: names(value.blocked),
      highPrivilege: names(value.highPrivilege),
    };
  }
  return out;
}

function sanitizeStoredStep(step) {
  if (!step || typeof step !== 'object') return null;
  if (typeof step.id !== 'string') return null;
  const legacy = typeof step.status === 'string' ? step.status : '';
  const state = normalizeState(step.state || legacy, STATES.FAILED);
  // 旧记录里 empty 是独立状态。它本质是「失败 + 没有输出」，原因补回去，
  // 黑板和界面才能继续把它说成「无输出」而不是笼统的失败。
  const reason = typeof step.reason === 'string' && step.reason
    ? step.reason.slice(0, 40)
    : (legacy === 'empty' ? 'empty_output' : '');
  return {
    id: step.id.slice(0, 40),
    harnessId: typeof step.harnessId === 'string' ? step.harnessId.slice(0, 40) : '',
    name: typeof step.name === 'string' ? step.name.slice(0, 60) : '',
    monogram: typeof step.monogram === 'string' ? step.monogram.slice(0, 2) : '',
    role: typeof step.role === 'string' ? step.role.slice(0, 20) : 'member',
    round: clampInt(step.round, 1, MAX_ROUNDS, 1),
    attempt: clampInt(step.attempt, 1, 16, 1),
    label: typeof step.label === 'string' ? step.label.slice(0, 60) : '',
    failure: sanitizeFailure(step.failure),
    // 老记录没有 taskId：读成空串，表示「不知道对应哪个任务」，
    // 不能补一个猜出来的 id。
    taskId: typeof step.taskId === 'string' ? step.taskId.slice(0, 40) : '',
    // 老记录没有这个字段。拆解步骤在旧数据里无法识别，只能按交付物读；
    // 它们都是已结束的运行，不会再参与一次收尾判定。
    deliverable: step.deliverable !== false,
    state,
    stateAt: typeof step.stateAt === 'string' ? step.stateAt : null,
    waitingOn: step.waitingOn === 'lane' || step.waitingOn === 'slot' ? step.waitingOn : null,
    startedAt: typeof step.startedAt === 'string' ? step.startedAt : null,
    endedAt: typeof step.endedAt === 'string' ? step.endedAt : null,
    durationMs: Number.isFinite(Number(step.durationMs)) ? Number(step.durationMs) : null,
    exitCode: Number.isFinite(Number(step.exitCode)) ? Number(step.exitCode) : null,
    error: typeof step.error === 'string' ? step.error.slice(0, 300) : '',
    // 老会话没有这个字段：读成空串，绝不按「成功」补默认值。
    reason,
    truncated: Boolean(step.truncated),
    stdinMode: Boolean(step.stdinMode),
    output: typeof step.output === 'string' ? step.output.slice(0, DISK_OUTPUT_LIMIT) : '',
    // 老记录没有这一项：读成 null。不补默认对象，那会把「没记录」说成「压缩过 0 项」。
    context: sanitizeContextStats(step.context),
    // 沙箱结论（A-407）：旧记录没有就是 null，按「没记录」而不是「没隔离」读。
    sandbox: sanitizeSandbox(step.sandbox),
    // 资源上限（A-407）：同上。
    limits: sanitizeLimits(step.limits),
  };
}
