import { EventEmitter } from 'node:events';
import path from 'node:path';
import {
  HOME_DATA_DIR,
  MAX_ROUNDS,
  atomicWriteJson,
  clampInt,
  newId,
  normalizeRounds,
  nowIso,
  readJsonFile,
  redact,
} from './util.js';
import { summarizeTitle } from './title.js';

const MAX_RUNS = 40;

/** 允许 0：0 是「没指定」，不能当成 10 秒的下限。 */
function safeTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return clampInt(n, 10_000, 3_600_000, 0);
}
const DISK_OUTPUT_LIMIT = 6000;
// 一次运行不可能挂这么久。超过这个岁数还在 running，就别再信 ownerPid 了 ——
// 进程号会被回收，机器重启后同一个号很可能已经发给别的进程。
const ORPHAN_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** 这个进程号现在还活着吗。EPERM 说明进程在、只是不归我管，同样算活着。 */
function pidAlive(pid) {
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

const RUN_STATUSES = new Set(['queued', 'running', 'done', 'partial', 'failed', 'cancelled']);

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
    status: step.status,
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
  };
}

/** 对外快照永不携带大段输出，输出只走 chunk 事件，避免每次更新都重传。 */
export function publicRun(run) {
  if (!run) return null;
  return {
    id: run.id,
    prompt: run.prompt,
    // 侧栏「最近」显示的是这句概括，不是原句。放在快照里算而不是落盘：
    // 规则改了之后，已有的历史记录下次读取就跟着变，不用做数据迁移。
    title: summarizeTitle(run.prompt),
    mode: run.mode,
    cwd: run.cwd,
    harnessIds: [...run.harnessIds],
    status: run.status,
    note: run.note,
    cancelled: Boolean(run.cancelled),
    rounds: run.rounds,
    synthesize: Boolean(run.synthesize),
    synthesizerId: run.synthesizerId,
    timeoutMs: run.timeoutMs,
    createdAt: run.createdAt,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    // 这次运行当时用的是哪一档权限、带了哪些环境变量名。审计用：HTTP/CLI
    // 客户端读到的就是当时的事实；值从不落盘，所以这里也不会有任何密钥。
    permission: run.permission || null,
    envPolicy: run.envPolicy || {},
    steps: run.steps.map(publicStep),
    synthesis: publicStep(run.synthesis),
  };
}

export class Store {
  constructor(file = SESSIONS_FILE) {
    this.file = file;
    this.runs = new Map();
    this.bus = new EventEmitter();
    this.bus.setMaxListeners(64);
    this.persistTimer = null;
    this.#load();
  }

  #load() {
    const raw = readJsonFile(this.file, null);
    if (!raw || !Array.isArray(raw.runs)) return;
    for (const item of raw.runs.slice(0, MAX_RUNS)) {
      const run = sanitizeStoredRun(item);
      if (run) this.runs.set(run.id, run);
    }
  }

  #emit(runId, event) {
    const run = this.runs.get(runId);
    if (run) this.bus.emit(runId, event);
  }

  #schedulePersist() {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.persist();
    }, 1200);
    this.persistTimer.unref?.();
  }

  persist() {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    const runs = [...this.runs.values()]
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .slice(-MAX_RUNS)
      .map((run) => ({
        ...run,
        prompt: redact(run.prompt).slice(0, 4000),
        steps: run.steps.map((step) => ({
          ...step,
          output: typeof step.output === 'string' ? step.output.slice(0, DISK_OUTPUT_LIMIT) : '',
        })),
        synthesis: run.synthesis
          ? { ...run.synthesis, output: String(run.synthesis.output || '').slice(0, DISK_OUTPUT_LIMIT) }
          : null,
      }));
    atomicWriteJson(this.file, { version: 1, runs }, 0o600);
  }

  createRun(input) {
    const run = {
      id: newId('run_'),
      prompt: redact(String(input.prompt || '')).slice(0, 20000),
      mode: input.mode,
      cwd: input.cwd,
      harnessIds: [...input.harnessIds],
      status: 'queued',
      note: '',
      cancelled: false,
      rounds: normalizeRounds(input.rounds),
      synthesize: Boolean(input.synthesize),
      synthesizerId: input.synthesizerId || null,
      // 0 表示「这次没指定」，由每个 Harness 自己的配置决定；非 0 才是用户点名的上限。
      timeoutMs: safeTimeout(input.timeoutMs),
      timeoutExplicit: input.timeoutExplicit === true && safeTimeout(input.timeoutMs) > 0,
      createdAt: nowIso(),
      startedAt: null,
      endedAt: null,
      // 谁在跑这次运行。桌面端、CLI、MCP 共用同一个 sessions.json，
      // 收敛孤儿记录时必须能分辨「上一个进程留下的」和「隔壁进程正在跑的」。
      ownerPid: process.pid,
      // 授权快照：跑完之后这里就是「当时到底放开了什么」的唯一凭据。
      permission: sanitizePermission(input.permission),
      // 每个 Harness 实际带进子进程的变量名（不含值）。
      envPolicy: sanitizeEnvPolicy(input.envPolicy),
      steps: [],
      synthesis: null,
    };
    this.runs.set(run.id, run);
    this.#emit(run.id, { t: 'run', run: publicRun(run) });
    this.#schedulePersist();
    return run;
  }

  get(runId) {
    return this.runs.get(runId) || null;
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
  adoptOrphanRuns(note = '上次退出时没有收尾') {
    const adopted = [];
    const now = Date.now();
    for (const run of this.runs.values()) {
      if (run.status !== 'queued' && run.status !== 'running') continue;
      const age = now - Date.parse(run.createdAt || '');
      const stale = !Number.isFinite(age) || age > ORPHAN_MAX_AGE_MS;
      if (!stale && run.ownerPid && pidAlive(run.ownerPid)) continue;
      // 用户点过停止的运行，落盘时可能还是 running（子进程没在关窗窗口内退出）。
      // 按 failed 收掉会和「我明明按了停止」对不上，所以保留 cancelled 语义。
      const finalStatus = run.cancelled ? 'cancelled' : 'failed';
      const reason = run.cancelled ? '已停止' : note;
      for (const step of run.steps) {
        if (step.status === 'running' || step.status === 'queued') {
          step.status = step.cancelled || run.cancelled ? 'cancelled' : 'failed';
          step.error = reason;
          step.endedAt = step.endedAt || nowIso();
        }
      }
      if (run.synthesis && (run.synthesis.status === 'running' || run.synthesis.status === 'queued')) {
        run.synthesis.status = finalStatus === 'cancelled' ? 'cancelled' : 'failed';
        run.synthesis.error = reason;
        run.synthesis.endedAt = run.synthesis.endedAt || nowIso();
      }
      run.status = finalStatus;
      run.endedAt = run.endedAt || nowIso();
      run.note = reason.slice(0, 400);
      adopted.push(run.id);
    }
    if (adopted.length) this.persist();
    return adopted;
  }

  list(limit = 20) {
    return [...this.runs.values()]
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, clampInt(limit, 1, MAX_RUNS, 20))
      .map((run) => ({
        id: run.id,
        mode: run.mode,
        status: run.status,
        createdAt: run.createdAt,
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
    if (patch.status && RUN_STATUSES.has(patch.status)) run.status = patch.status;
    if (patch.note !== undefined) run.note = String(patch.note).slice(0, 400);
    if (patch.cancelled !== undefined) run.cancelled = Boolean(patch.cancelled);
    if (patch.startedAt !== undefined) run.startedAt = patch.startedAt;
    if (patch.endedAt !== undefined) run.endedAt = patch.endedAt;
    this.#emit(runId, { t: 'run', run: publicRun(run) });
    this.#schedulePersist();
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
      status: 'queued',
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
    this.#emit(runId, { t: 'run', run: publicRun(run) });
    this.#schedulePersist();
    return step;
  }

  updateStep(runId, stepId, patch) {
    const run = this.runs.get(runId);
    if (!run) return null;
    const step = run.steps.find((item) => item.id === stepId);
    if (!step) return null;
    const allowed = [
      'status', 'startedAt', 'endedAt', 'durationMs', 'exitCode',
      'error', 'reason', 'truncated', 'stdinMode', 'output', 'label', 'round',
    ];
    for (const key of allowed) {
      if (patch[key] !== undefined) step[key] = patch[key];
    }
    if (typeof step.output === 'string' && step.output.length > 400_000) {
      step.output = step.output.slice(0, 400_000);
    }
    this.#emit(runId, { t: 'run', run: publicRun(run) });
    this.#schedulePersist();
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
    if (step.output.length > 2_000_000) step.output = step.output.slice(0, 2_000_000);
    this.#emit(runId, { t: 'chunk', stepId, harnessId: step.harnessId, s: stream, d: chunk });
    this.#schedulePersist();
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
      status: 'queued',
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
    this.#emit(runId, { t: 'run', run: publicRun(run) });
    this.#schedulePersist();
    return run.synthesis;
  }

  appendSynthesis(runId, text, stream = 'out') {
    const run = this.runs.get(runId);
    if (!run || !run.synthesis) return;
    const chunk = String(text ?? '');
    if (!chunk) return;
    run.synthesis.output += chunk;
    this.#emit(runId, {
      t: 'chunk',
      stepId: run.synthesis.id,
      harnessId: run.synthesis.harnessId,
      s: stream,
      d: chunk,
      synthesis: true,
    });
    this.#schedulePersist();
  }

  updateSynthesis(runId, patch) {
    const run = this.runs.get(runId);
    if (!run || !run.synthesis) return null;
    for (const key of ['status', 'startedAt', 'endedAt', 'durationMs', 'exitCode', 'error', 'reason', 'truncated', 'stdinMode']) {
      if (patch[key] !== undefined) run.synthesis[key] = patch[key];
    }
    this.#emit(runId, { t: 'run', run: publicRun(run) });
    this.#schedulePersist();
    return run.synthesis;
  }

  finishRun(runId, status, note = '') {
    const run = this.runs.get(runId);
    if (!run) return null;
    run.status = RUN_STATUSES.has(status) ? status : 'failed';
    run.endedAt = nowIso();
    if (note) run.note = String(note).slice(0, 400);
    this.#emit(runId, { t: 'end', run: publicRun(run) });
    this.persist();
    return run;
  }

  subscribe(runId, listener) {
    this.bus.on(runId, listener);
    return () => this.bus.off(runId, listener);
  }
}

/** 磁盘上的内容可能被手工改过，逐字段重建，避免原型污染或超大对象。 */
function sanitizeStoredRun(item) {
  if (!item || typeof item !== 'object') return null;
  if (typeof item.id !== 'string' || !/^run_[A-Za-z0-9_-]{4,40}$/.test(item.id)) return null;
  const steps = Array.isArray(item.steps) ? item.steps.slice(0, 24).map(sanitizeStoredStep).filter(Boolean) : [];
  const synthesis = sanitizeStoredStep(item.synthesis);
  return {
    id: item.id,
    prompt: typeof item.prompt === 'string' ? redact(item.prompt).slice(0, 20000) : '',
    mode: typeof item.mode === 'string' ? item.mode.slice(0, 20) : 'broadcast',
    cwd: typeof item.cwd === 'string' ? item.cwd.slice(0, 400) : '',
    harnessIds: Array.isArray(item.harnessIds)
      ? item.harnessIds.filter((id) => typeof id === 'string').slice(0, 12)
      : [],
    status: RUN_STATUSES.has(item.status) ? item.status : 'failed',
    note: typeof item.note === 'string' ? item.note.slice(0, 400) : '',
    cancelled: Boolean(item.cancelled),
    rounds: normalizeRounds(item.rounds),
    synthesize: Boolean(item.synthesize),
    synthesizerId: typeof item.synthesizerId === 'string' ? item.synthesizerId.slice(0, 40) : null,
    timeoutMs: safeTimeout(item.timeoutMs),
    // 老会话没有这个字段，一律按「没指定」读，别把历史值当成用户的意思。
    timeoutExplicit: item.timeoutExplicit === true && safeTimeout(item.timeoutMs) > 0,
    createdAt: typeof item.createdAt === 'string' ? item.createdAt : nowIso(),
    startedAt: typeof item.startedAt === 'string' ? item.startedAt : null,
    endedAt: typeof item.endedAt === 'string' ? item.endedAt : null,
    // 老会话没有授权快照。null 表示「当时没有记录」，不等于「用的是默认权限」——
    // 不能在读取时补一个 workspace，那会把「未知」伪装成「已确认」。
    permission: sanitizePermission(item.permission),
    envPolicy: sanitizeEnvPolicy(item.envPolicy),
    steps,
    synthesis,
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
  return {
    id: step.id.slice(0, 40),
    harnessId: typeof step.harnessId === 'string' ? step.harnessId.slice(0, 40) : '',
    name: typeof step.name === 'string' ? step.name.slice(0, 60) : '',
    monogram: typeof step.monogram === 'string' ? step.monogram.slice(0, 2) : '',
    role: typeof step.role === 'string' ? step.role.slice(0, 20) : 'member',
    round: clampInt(step.round, 1, MAX_ROUNDS, 1),
    attempt: clampInt(step.attempt, 1, 16, 1),
    label: typeof step.label === 'string' ? step.label.slice(0, 60) : '',
    status: ['queued', 'running', 'ok', 'empty', 'failed', 'cancelled'].includes(step.status)
      ? step.status
      : 'failed',
    startedAt: typeof step.startedAt === 'string' ? step.startedAt : null,
    endedAt: typeof step.endedAt === 'string' ? step.endedAt : null,
    durationMs: Number.isFinite(Number(step.durationMs)) ? Number(step.durationMs) : null,
    exitCode: Number.isFinite(Number(step.exitCode)) ? Number(step.exitCode) : null,
    error: typeof step.error === 'string' ? step.error.slice(0, 300) : '',
    // 老会话没有这个字段：读成空串，绝不按「成功」补默认值。
    reason: typeof step.reason === 'string' ? step.reason.slice(0, 40) : '',
    truncated: Boolean(step.truncated),
    stdinMode: Boolean(step.stdinMode),
    output: typeof step.output === 'string' ? step.output.slice(0, DISK_OUTPUT_LIMIT) : '',
  };
}
