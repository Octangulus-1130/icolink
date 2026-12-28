import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { atomicWriteJson, readJsonFile } from '../util.js';
import { templateFingerprint } from '../workflows/fingerprint.js';
import { sanitizeNoteParams, sanitizeNoteParts } from '../note-parts.js';
import { TRIGGER_ID_RE, TRIGGER_LIMITS, newTriggerId, normalizeTrigger, triggerSummary } from './schema.js';

/**
 * 触发器的持久化（A-405）。
 *
 * 与项目、模板、MCP 权限同一套做法：配置单独一份文件，不和运行记录混在一起，
 * 也不会被一次「保存设置」顺带写回旧值。
 */
const SCHEMA_VERSION = 1;
const MAX_FILE_BYTES = 512 * 1024;

/** 等锁的上限：临界区只有一次小文件读写，5 秒足够。 */
const LOCK_WAIT_MS = 5000;
/** 读不出持锁 PID 时按 mtime 兜底：30 秒还没释放，才认为它陈旧。 */
const LOCK_UNKNOWN_STALE_MS = 30_000;
/**
 * 持锁 PID 看起来还活着，但锁已经握了 10 分钟。
 *
 * 临界区不可能这么慢；更常见的是进程崩溃后 PID 被系统复用，导致一个
 * 死锁永远“看起来有人持有”。给一个远高于正常持锁时间的上限，避免
 * 陈旧锁把写入永久堵死。
 */
const LOCK_MAX_HOLD_MS = 600_000;

/**
 * 锁文件的持有者是否还活着。
 *
 * @returns {boolean|null} true=活着，false=已退出，null=读不出/判断不了
 */
function lockOwnerAlive(lock) {
  let pid = 0;
  try {
    pid = Number.parseInt(readFileSync(lock, 'utf8').trim(), 10);
  } catch {
    return null;
  }
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM：进程存在但没有信号权限，仍然算活着（保守处理）。
    if (error?.code === 'EPERM') return true;
    if (error?.code === 'ESRCH') return false;
    return null;
  }
}

function withAuthorizationPin(trigger, workflow) {
  const out = { ...trigger };
  if (workflow && typeof workflow === 'object') {
    out.automationVersion = 2;
    if (!out.workflowVersion) {
      const version = Number(workflow.version);
      out.workflowVersion = Number.isInteger(version) && version >= 1 ? Math.min(9999, version) : 1;
    }
    if (!out.workflowFingerprint && workflow.id) {
      try {
        const fp = templateFingerprint(workflow);
        if (fp) out.workflowFingerprint = fp;
      } catch {
        /* ignore */
      }
    }
    const prior = out.permissions && typeof out.permissions === 'object' ? out.permissions : {};
    out.permissions = {
      fullAccess: false,
      sandboxMode: ['inherit', 'off', 'prefer', 'required'].includes(prior.sandboxMode)
        ? prior.sandboxMode
        : 'inherit',
    };
    if (!out.authorizedBy) out.authorizedBy = 'local-user';
    if (!out.authorizedAt) out.authorizedAt = new Date().toISOString();
  }
  return out;
}

export class TriggerStore {
  #file;

  #items = new Map();

  #loaded = false;

  #blocked = false;

  /** 上次读到/写下的文件 mtime，用于发现「别的进程改了配置」。 */
  #stamp = 0;

  #lockWaitMs;

  #unknownStaleMs;

  #maxHoldMs;

  constructor(
    file,
    { lockWaitMs = LOCK_WAIT_MS, unknownStaleMs = LOCK_UNKNOWN_STALE_MS, maxHoldMs = LOCK_MAX_HOLD_MS } = {},
  ) {
    if (typeof file !== 'string' || !file) throw new Error('TriggerStore 需要文件路径');
    this.#file = file;
    this.#lockWaitMs = lockWaitMs;
    this.#unknownStaleMs = unknownStaleMs;
    this.#maxHoldMs = maxHoldMs;
  }

  get file() {
    return this.#file;
  }

  /**
   * 当前文件内容摘要。
   *
   * 不用 mtime 判变更：原子写是「临时文件 + rename」，两次写可能落在同一毫秒，
   * 而不同文件系统的时间戳分辨率不一样——CI 上真的出现过「改了但没重载」。
   * 文件有 512 KB 上限，30 秒算一次 sha1 的代价可以忽略。
   */
  #digestOfFile() {
    try {
      return createHash('sha1').update(readFileSync(this.#file)).digest('hex');
    } catch {
      return '';
    }
  }

  #rememberStamp() {
    this.#stamp = this.#digestOfFile();
  }

  /**
   * 文件被别的进程改过就重载。
   *
   * CLI（`icolink triggers disable`）与服务端共用一个文件：服务端不重载的话，
   * 它下一次 `recordRun` 会把内存里的旧表整份写回，静默把 CLI 的停用/删除覆盖掉。
   *
   * @returns {boolean} 是否真的重载了
   */
  reloadIfChanged() {
    const digest = this.#digestOfFile();
    if (!this.#loaded) {
      this.load();
      return true;
    }
    if (digest === this.#stamp) return false;
    if (!digest && !this.#stamp) return false;
    this.load();
    return true;
  }

  load() {
    this.#items = new Map();
    let data = null;
    let broken = false;
    try {
      if (statSync(this.#file).size > MAX_FILE_BYTES) broken = true;
    } catch {
      // 文件不存在：正常，按空表开始。
    }
    if (broken) {
      this.#backup();
    } else {
      data = readJsonFile(this.#file, null);
    }
    if (!broken && data && Array.isArray(data.triggers)) {
      for (const raw of data.triggers.slice(0, TRIGGER_LIMITS.maxTriggers)) {
        if (!raw || !TRIGGER_ID_RE.test(raw.id || '')) continue;
        this.#items.set(raw.id, normalizeTrigger(raw, { id: raw.id }));
      }
    } else if (existsSync(this.#file)) {
      // 认不出的形状：先备份再按空表起，不能让它覆盖用户原来的文件。
      this.#backup();
    }
    this.#loaded = true;
    this.#rememberStamp();
    return { triggers: this.list(), blocked: this.#blocked };
  }

  #backup() {
    try {
      renameSync(this.#file, `${this.#file}.corrupt-${Date.now()}.bak`);
    } catch {
      this.#blocked = true;
    }
  }

  #ensure() {
    if (!this.#loaded) this.load();
  }

  #save() {
    atomicWriteJson(
      this.#file,
      {
        version: SCHEMA_VERSION,
        triggers: [...this.#items.values()],
      },
      0o600,
    );
    this.#rememberStamp();
  }

  /**
   * 跨进程读—改—写锁。
   *
   * atomicWriteJson 只保证「不会写出半份 JSON」，不保证「两个进程各自读到
   * 旧表再整表覆盖」不会互相丢更新。服务端与 CLI 共用 triggers.json，
   * recordOutcome / recordRun 这类后台回写也走这里；必须把
   * 「重读磁盘 → 修改内存 → 写回」整体放进锁里。
   */
  #withLock(fn) {
    const lock = `${this.#file}.lock`;
    const deadline = Date.now() + this.#lockWaitMs;
    for (;;) {
      try {
        const fd = openSync(lock, 'wx', 0o600);
        try {
          writeFileSync(fd, String(process.pid));
        } finally {
          closeSync(fd);
        }
        break;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        // 只按 mtime 回收会误删活锁：持锁进程可能只是慢（网络盘、长 GC、
        // 系统换页），超过时间窗后另一进程闯进临界区，互斥就失效了。
        // 先看持锁 PID：已退出就立即回收；还活着就不抢；读不出 PID 或
        // 疑似 PID 被复用时才按 mtime 兜底。
        const owner = lockOwnerAlive(lock);
        let age = Infinity;
        try {
          age = Date.now() - statSync(lock).mtimeMs;
        } catch {
          /* 锁刚好被释放 */
        }
        try {
          if (owner === false) unlinkSync(lock);
          else if (owner === null && age > this.#unknownStaleMs) unlinkSync(lock);
          else if (owner === true && age > this.#maxHoldMs) unlinkSync(lock);
        } catch {
          /* 锁刚好被释放 */
        }
        if (Date.now() > deadline) {
          throw new Error('触发器文件正在被另一个进程修改，请稍后重试');
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
    try {
      // 必须是锁内重读：调用方进入锁之前读到的可能是旧表。
      this.reloadIfChanged();
      return fn();
    } finally {
      try {
        unlinkSync(lock);
      } catch {
        /* 已经释放 */
      }
    }
  }

  /** 列表要带模板名：只给一个 wf_xxx，界面还得再查一次才能显示。 */
  list(workflowNameOf = () => '') {
    this.#ensure();
    return [...this.#items.values()]
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .map((item) => triggerSummary(item, workflowNameOf(item.workflowId)));
  }

  all() {
    this.#ensure();
    return [...this.#items.values()];
  }

  get(id) {
    this.#ensure();
    if (!TRIGGER_ID_RE.test(String(id || ''))) return null;
    return this.#items.get(id) || null;
  }

  create(raw, { workflow = null, harnessIds = [], validate } = {}) {
    return this.#withLock(() => this.#create(raw, { workflow, harnessIds, validate }));
  }

  #create(raw, { workflow = null, harnessIds = [], validate } = {}) {
    this.#ensure();
    // 写回是整表覆盖：先对齐磁盘，避免把别的进程刚做的改动顶掉。
    this.reloadIfChanged();
    if (this.#blocked) {
      return { ok: false, error: '触发器文件无法读写，请检查数据目录权限', code: 'trigger_blocked' };
    }
    const trigger = withAuthorizationPin(normalizeTrigger(raw), workflow);
    const verdict = validate(trigger, { workflow, harnessIds });
    if (!verdict.ok) return { ok: false, error: verdict.problems.join('；'), code: 'trigger_invalid' };
    if (this.#items.size >= TRIGGER_LIMITS.maxTriggers) {
      return {
        ok: false,
        error: `触发器最多 ${TRIGGER_LIMITS.maxTriggers} 个，先删掉一些再建`,
        code: 'trigger_limit',
      };
    }
    trigger.id = newTriggerId();
    while (this.#items.has(trigger.id)) trigger.id = newTriggerId();
    this.#items.set(trigger.id, trigger);
    this.#save();
    return { ok: true, trigger };
  }

  update(id, patch, { workflow = null, harnessIds = [], validate } = {}) {
    return this.#withLock(() => this.#update(id, patch, { workflow, harnessIds, validate }));
  }

  #update(id, patch, { workflow = null, harnessIds = [], validate } = {}) {
    this.#ensure();
    this.reloadIfChanged();
    const existing = this.get(id);
    if (!existing) return { ok: false, error: '找不到这个触发器', code: 'trigger_missing' };
    const source = patch && typeof patch === 'object' ? patch : {};
    const next = {
      ...existing,
      ...source,
      // 统计归统计：局部更新（改个名字、开关一下）不该把历史清空。
      stats: source.stats === undefined ? existing.stats : source.stats,
      createdAt: existing.createdAt,
    };
    // 口令是只写字段：摘要从不返回明文，所以编辑表单里那一栏永远是空的。
    // 空串 / 未提供都表示「保持原值」，只有显式的 clearSecret 才清除——
    // 否则改个名字就会把 webhook 的口令静默删掉。
    if (source.clearSecret === true) next.secret = '';
    else if (source.secret === undefined || String(source.secret).trim() === '') {
      next.secret = existing.secret;
    }
    delete next.clearSecret;
    const merged = withAuthorizationPin(normalizeTrigger(next, { id: existing.id }), workflow);
    const verdict = validate(merged, { workflow, harnessIds });
    if (!verdict.ok) return { ok: false, error: verdict.problems.join('；'), code: 'trigger_invalid' };
    this.#items.set(merged.id, merged);
    this.#save();
    return { ok: true, trigger: merged };
  }

  setEnabled(id, enabled) {
    return this.#withLock(() => this.#setEnabled(id, enabled));
  }

  #setEnabled(id, enabled) {
    this.#ensure();
    this.reloadIfChanged();
    const existing = this.get(id);
    if (!existing) return { ok: false, error: '找不到这个触发器', code: 'trigger_missing' };
    existing.enabled = enabled === true;
    existing.updatedAt = new Date().toISOString();
    this.#save();
    return { ok: true, trigger: existing };
  }

  remove(id) {
    return this.#withLock(() => this.#remove(id));
  }

  #remove(id) {
    this.#ensure();
    this.reloadIfChanged();
    const key = String(id || '');
    if (!this.#items.has(key)) return { ok: false, error: '找不到这个触发器', code: 'trigger_missing' };
    this.#items.delete(key);
    this.#save();
    return { ok: true };
  }

  /** 记一次「真的启动了运行」。频率限制读的就是这份记录。 */
  recordRun(
    id,
    { runId, threadId = '', reason, code = '', params = {}, at = new Date().toISOString(), eventKey = '' },
  ) {
    return this.#withLock(() => this.#recordRun(id, { runId, threadId, reason, code, params, at, eventKey }));
  }

  #recordRun(
    id,
    { runId, threadId = '', reason, code = '', params = {}, at = new Date().toISOString(), eventKey = '' },
  ) {
    // 结算类写入最容易复活别人的改动（运行结束回写整表）：先对齐磁盘。
    this.reloadIfChanged();
    const trigger = this.get(id);
    if (!trigger) return null;
    const stamp = Date.parse(at);
    trigger.stats.lastRunAt = at;
    trigger.stats.lastRunId = runId;
    if (threadId) {
      trigger.stats.lastThreadId = String(threadId).slice(0, 60);
      trigger.stats.threadIds = [
        ...(trigger.stats.threadIds || []).filter((v) => v !== trigger.stats.lastThreadId),
        trigger.stats.lastThreadId,
      ].slice(-TRIGGER_LIMITS.maxThreadIds);
    }
    if (eventKey) {
      trigger.stats.eventKeys = [
        ...(trigger.stats.eventKeys || []).filter((v) => v !== eventKey),
        String(eventKey).slice(0, 120),
      ].slice(-TRIGGER_LIMITS.maxEventKeys);
    }
    trigger.stats.lastReason = String(reason || '').slice(0, 120);
    trigger.stats.lastReasonCode = String(code || '').slice(0, 60);
    trigger.stats.lastReasonParams = sanitizeNoteParams(params);
    trigger.stats.lastSkipCode = '';
    trigger.stats.lastSkipParams = {};
    trigger.stats.lastErrorParts = [];
    trigger.stats.lastState = 'RUNNING';
    trigger.stats.runs = [{ at, runId, reason: String(reason || '').slice(0, 120), ok: true }]
      .concat(trigger.stats.runs)
      .slice(0, TRIGGER_LIMITS.maxRunsKept);
    // 小时计数单独一份：只留最近一小时的时刻，条数按上限保留。
    // 展示环（runs）只有 10 条，用它计数会把 maxRunsPerHour 压成 10。
    const hourAgo = Date.now() - 3600_000;
    trigger.stats.runTimes = [...(trigger.stats.runTimes || []), Number.isFinite(stamp) ? stamp : Date.now()]
      .filter((item) => item >= hourAgo)
      .slice(-TRIGGER_LIMITS.maxRunsPerHourCeiling);
    this.#save();
    return trigger;
  }

  /**
   * 恢复运行产生子运行后，把触发器的「当前运行」从父运行改指向子运行。
   *
   * 只在 lastRunId 仍等于父运行时改：如果这期间触发器又启动了新运行，
   * 不能被旧的恢复链覆盖回去。
   */
  retargetRun(id, fromRunId, toRunId) {
    return this.#withLock(() => this.#retargetRun(id, fromRunId, toRunId));
  }

  #retargetRun(id, fromRunId, toRunId) {
    this.reloadIfChanged();
    const trigger = this.get(id);
    if (!trigger) return null;
    if (trigger.stats.lastRunId !== fromRunId) return trigger;
    trigger.stats.lastRunId = String(toRunId || '').slice(0, 40);
    trigger.stats.lastState = 'RUNNING';
    trigger.stats.lastError = '';
    trigger.updatedAt = new Date().toISOString();
    this.#save();
    return trigger;
  }

  /** 记录最终状态；失败时同时进 failures 环，供界面与 CLI 显示。 */
  recordOutcome(id, { runId, state, error = '', parts = [], at = new Date().toISOString() }) {
    return this.#withLock(() => this.#recordOutcome(id, { runId, state, error, parts, at }));
  }

  #recordOutcome(id, { runId, state, error = '', parts = [], at = new Date().toISOString() }) {
    this.reloadIfChanged();
    const trigger = this.get(id);
    if (!trigger) return null;
    // 只让「最近一次」更新 last*：长任务跑着的时候，上一条结束的运行
    // 不该把界面上的状态改成它的结论。
    const latest = trigger.stats.lastRunId === runId;
    const failed = state === 'FAILED' || state === 'TIMED_OUT';
    if (latest) {
      trigger.stats.lastState = String(state || '').slice(0, 20);
      trigger.stats.lastError = failed ? String(error || state).slice(0, 200) : '';
      // 运行说明的结构化片段（第三轮 B-04）：英文界面按 code 拼失败原因。
      trigger.stats.lastErrorParts = failed ? sanitizeNoteParts(parts) : [];
    }
    if (failed) {
      // 失败环不区分新旧：哪一次失败都值得留下。
      trigger.stats.failures = [
        {
          at,
          runId,
          error: String(error || state).slice(0, 200),
        },
      ]
        .concat(trigger.stats.failures)
        .slice(0, TRIGGER_LIMITS.maxFailuresKept);
      const entry = trigger.stats.runs.find((item) => item.runId === runId);
      if (entry) entry.ok = false;
    }
    this.#save();
    return trigger;
  }

  /** 记录一次「没跑成」的触发（频率限制、模板失效、权限不足…）。 */
  recordSkip(id, { reason, code = '', params = {}, at = new Date().toISOString() }) {
    return this.#withLock(() => this.#recordSkip(id, { reason, code, params, at }));
  }

  #recordSkip(id, { reason, code = '', params = {}, at = new Date().toISOString() }) {
    this.reloadIfChanged();
    const trigger = this.get(id);
    if (!trigger) return null;
    const text = String(reason || '').slice(0, 200);
    // 同一个原因连着来（一条坏路径每次 refresh 都失败、外部事件被限频后
    // 反复重试）不该每次都重写整份文件。
    if (trigger.stats.lastState === 'SKIPPED' && trigger.stats.lastError === text) return trigger;
    trigger.stats.lastError = text;
    trigger.stats.lastSkipCode = String(code || '').slice(0, 60);
    trigger.stats.lastSkipParams = sanitizeNoteParams(params);
    trigger.stats.lastState = 'SKIPPED';
    trigger.updatedAt = at;
    this.#save();
    return trigger;
  }
}
