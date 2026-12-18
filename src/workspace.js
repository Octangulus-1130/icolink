/**
 * 共享工作空间（P-308）。
 *
 * 黑板回答「别人在说什么」，知识空间回答「沉淀了哪些结论」，产物索引回答
 * 「产出了哪些文件」——三份数据各有各的用途，但用户想做的一件事是：
 * **打开一次运行，看到它到底留下了什么。**
 *
 * 这个模块把三者合成一份视图，并且给它一个明确的生命周期：
 *
 * - 运行中：视图是实时的（`live: true`），每次请求重算；
 * - 运行结束：第一次访问时**冻结**成 `<数据目录>/workspaces/<runId>.json`，
 *   之后无论工作区里的文件怎么变，这份快照都保持当时的样子；
 * - 冻结之后仍然允许用户「归档某条知识 / 某个文件」——那是人对记录的
 *   处置，不是运行事实被改写。归档状态单独记在 `archived` 里。
 *
 * 冻结的意义不是省算力，而是**可追溯**：一周后回来看，任务状态、文件指纹、
 * 谁产出的、引用了哪条知识，都还是那次运行结束时的样子。没有冻结，产物可能
 * 被删除、知识空间可能被挤出内存，历史就变成了「当时大概是这样」。
 *
 * 权限边界：工作空间只汇总已经通过产物层登记的文件元数据，不在这里读正文；
 * 文件预览仍走 ArtifactManager 的授权检查。MCP 读取的是同一份视图，因此也
 * 受同一个项目/工作区范围约束。
 */

import { existsSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';

import { redact } from './util.js';
import { isTerminal } from './status.js';
import { writeJsonDurable } from './storage/session-files.js';

/** 工作空间快照格式版本。 */
export const WORKSPACE_SCHEMA = 1;

const RUN_ID_RE = /^run_[A-Za-z0-9_-]{4,60}$/;

/** 一份快照最多多大。超过就不解析：它可能被手工塞进了整份输出。 */
const MAX_SNAPSHOT_BYTES = 12 * 1024 * 1024;

function text(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** 知识条目：内容可能夹带凭据，落进快照前统一脱敏。 */
function publicKnowledge(entry, archived = new Set()) {
  if (!entry || typeof entry !== 'object') return null;
  return {
    id: text(entry.id, 40),
    type: text(entry.type, 20),
    // 先脱敏再截断：反过来会在边界处留下半条密钥（正则认不出被切开的凭据）。
    content: redact(String(entry.content || '').slice(0, 4000)).slice(0, 1200),
    sourceHarness: text(entry.sourceHarness, 40),
    sourceTask: text(entry.sourceTask, 40),
    stage: text(entry.stage, 20),
    verification: text(entry.verification, 20),
    references: Array.isArray(entry.references)
      ? entry.references.slice(0, 12).map((ref) => text(ref, 40))
      : [],
    createdAt: text(entry.createdAt, 40),
    updatedAt: text(entry.updatedAt, 40),
    archived: archived.has(text(entry.id, 40)),
  };
}

function publicTask(task) {
  if (!task || typeof task !== 'object') return null;
  return {
    id: text(task.id, 40),
    // 任务标题来自规划器，可能回显 prompt 里的密钥；进快照前先脱敏。
    title: redact(String(task.title || '').slice(0, 400)).slice(0, 120),
    status: text(task.status, 20),
    harnessId: text(task.assignedHarness, 40),
    attempts: Number(task.attempts) || 0,
    needsHuman: task.needsHuman === true,
    artifacts: Array.isArray(task.artifacts) ? task.artifacts.slice(0, 8).map((file) => text(file, 300)) : [],
  };
}

/** 把任务按执行者聚合：用户问的是「谁交了什么」，不是「一共有几个任务」。 */
function buildOutputs(tasks, files) {
  const byHarness = new Map();
  for (const task of tasks) {
    const key = task.harnessId || '';
    if (!byHarness.has(key)) byHarness.set(key, { harnessId: key, tasks: [], files: [] });
    byHarness.get(key).tasks.push({ id: task.id, title: task.title, status: task.status });
  }
  for (const file of files) {
    const key = file.harnessId || '';
    if (!byHarness.has(key)) byHarness.set(key, { harnessId: key, tasks: [], files: [] });
    byHarness.get(key).files.push({ path: file.path, name: file.name, size: file.size });
  }
  return [...byHarness.values()].map((item) => ({
    harnessId: item.harnessId,
    tasks: item.tasks.slice(0, 24),
    files: item.files.slice(0, 24),
    taskCount: item.tasks.length,
    fileCount: item.files.length,
  }));
}

/**
 * 构建一份工作空间视图。
 *
 * @param {object} options
 * @param {object} options.run 运行记录（内存里的完整记录）
 * @param {Array<object>} options.artifacts ArtifactManager.list() 的结果
 * @param {Array<object>} options.knowledge KnowledgeSpace.list() 的结果
 * @param {object|null} options.board Board.snapshot() 的结果
 * @param {{knowledge?: string[], files?: string[]}} options.archived
 * @param {string} options.frozenAt 空串表示实时视图
 */
export function buildWorkspace({
  run,
  artifacts = [],
  knowledge = [],
  board = null,
  archived = {},
  frozenAt = '',
} = {}) {
  if (!run) return null;
  const archivedKnowledge = new Set(Array.isArray(archived.knowledge) ? archived.knowledge : []);
  const archivedFiles = new Set(Array.isArray(archived.files) ? archived.files : []);

  const tasks = (Array.isArray(run.graph?.tasks) ? run.graph.tasks : []).map(publicTask).filter(Boolean);

  const files = (Array.isArray(artifacts) ? artifacts : []).map((item) => ({
    artifactId: text(item.artifactId, 40),
    name: text(item.name, 200),
    path: text(item.path, 500),
    size: Number(item.size) || 0,
    mediaType: text(item.mediaType, 120),
    sha256: text(item.sha256, 64),
    scope: text(item.scope, 20),
    taskId: text(item.taskId, 40),
    stepId: text(item.stepId, 40),
    harnessId: text(item.sourceHarness, 40),
    shared: item.shared === true,
    duplicateOf: text(item.duplicateOf, 40),
    versions: Array.isArray(item.versions) ? item.versions.slice(-5) : [],
    updatedAt: text(item.updatedAt, 40),
    archived: archivedFiles.has(text(item.artifactId, 40)),
  }));

  const knowledgeRows = (Array.isArray(knowledge) ? knowledge : [])
    .map((entry) => publicKnowledge(entry, archivedKnowledge))
    .filter(Boolean);

  const boardEntries = (Array.isArray(board?.entries) ? board.entries : []).map((entry) => ({
    name: text(entry.name, 80),
    label: text(entry.label, 120),
    status: text(entry.status, 20),
    chars: Number(entry.chars) || 0,
  }));
  const boardChars = boardEntries.reduce((sum, entry) => sum + entry.chars, 0);

  const taskCounts = { total: tasks.length, completed: 0, failed: 0, blocked: 0, running: 0, other: 0 };
  for (const task of tasks) {
    if (task.status === 'COMPLETED') taskCounts.completed += 1;
    else if (task.status === 'FAILED') taskCounts.failed += 1;
    else if (task.status === 'BLOCKED') taskCounts.blocked += 1;
    else if (task.status === 'RUNNING') taskCounts.running += 1;
    else taskCounts.other += 1;
  }

  return {
    schema: WORKSPACE_SCHEMA,
    runId: run.id,
    projectId: text(run.projectId, 40),
    title: text(run.title, 80) || '',
    state: text(run.state, 20),
    outcome: run.outcome ? text(run.outcome, 20) : null,
    cwd: text(run.cwd, 500),
    // 空串 = 实时视图；非空 = 冻结快照。界面据此显示「已冻结 · 时间」。
    frozenAt,
    live: !frozenAt,
    tasks,
    files,
    outputs: buildOutputs(tasks, files),
    knowledge: knowledgeRows,
    board: { entries: boardEntries, chars: boardChars },
    archived: { knowledge: [...archivedKnowledge], files: [...archivedFiles] },
    stats: {
      tasks: taskCounts,
      files: {
        total: files.length,
        input: files.filter((file) => file.scope === 'input').length,
        output: files.filter((file) => file.scope !== 'input').length,
        archived: files.filter((file) => file.archived).length,
      },
      knowledge: {
        total: knowledgeRows.length,
        confirmed: knowledgeRows.filter((entry) => entry.stage === 'confirmed').length,
        archived: knowledgeRows.filter((entry) => entry.archived).length,
      },
    },
  };
}

/**
 * 从磁盘读回的快照也要按「不可信输入」处理。
 *
 * 它可能由旧版本写入、被手工改过、或被别的程序替换。只检查 schema 与 runId
 * 就原样返回，等于把这些内容直接送进界面与 MCP。这里对条目做白名单与长度
 * 收敛，并重新脱敏文本字段。
 */
function sanitizeSnapshot(data) {
  const list = (value, max) => (Array.isArray(value) ? value.slice(0, max) : []);
  return {
    ...data,
    tasks: list(data.tasks, 100)
      .filter((task) => task && typeof task.id === 'string')
      .map((task) => ({
        ...task,
        title: redact(String(task.title || '').slice(0, 400)).slice(0, 120),
      })),
    files: list(data.files, 500)
      .filter((file) => file && /^art_[a-f0-9]{16}$/.test(String(file.artifactId)))
      .filter((file) => typeof file.path === 'string' && file.path.length <= 500)
      .map((file) => ({ ...file, name: String(file.name || '').slice(0, 200) })),
    knowledge: list(data.knowledge, 300)
      .filter((entry) => entry && typeof entry.id === 'string')
      .map((entry) => ({
        ...entry,
        content: redact(String(entry.content || '').slice(0, 4000)).slice(0, 1200),
      })),
    board: {
      entries: list(data.board?.entries, 100).map((entry) => ({
        ...entry,
        name: redact(String(entry.name || '').slice(0, 200)).slice(0, 80),
        label: redact(String(entry.label || '').slice(0, 400)).slice(0, 120),
      })),
      chars: Number(data.board?.chars) || 0,
    },
    archived: {
      knowledge: list(data.archived?.knowledge, 300).filter((id) => typeof id === 'string'),
      files: list(data.archived?.files, 500).filter((id) => typeof id === 'string'),
    },
  };
}

export class WorkspaceStore {
  #dir;

  constructor(dir) {
    if (typeof dir !== 'string' || !dir) throw new Error('WorkspaceStore 需要目录');
    this.#dir = dir;
  }

  get dir() {
    return this.#dir;
  }

  fileFor(runId) {
    if (!RUN_ID_RE.test(String(runId || ''))) throw new Error('非法的运行 id');
    return path.join(this.#dir, `${runId}.json`);
  }

  /** 删除冻结快照（会话被删除时调用）；文件不存在视为成功。 */
  remove(runId) {
    let file;
    try {
      file = this.fileFor(runId);
    } catch {
      return false;
    }
    try {
      if (!existsSync(file)) return true;
      unlinkSync(file);
      return true;
    } catch {
      return false;
    }
  }

  read(runId) {
    let file;
    try {
      file = this.fileFor(runId);
    } catch {
      return null;
    }
    try {
      if (statSync(file).size > MAX_SNAPSHOT_BYTES) return null;
    } catch {
      return null;
    }
    const data = readJson(file);
    if (!data || data.schema !== WORKSPACE_SCHEMA || data.runId !== runId) return null;
    return sanitizeSnapshot(data);
  }

  /**
   * 冻结一份快照。已经冻结过就原样返回旧的（`created: false`）。
   *
   * 幂等是刻意的：刷新页面、两个窗口同时打开、连点两次「冻结」，都不该
   * 让同一份历史出现两个版本。
   */
  freeze(runId, snapshot) {
    const existing = this.read(runId);
    if (existing) return { snapshot: existing, created: false };
    const frozen = { ...snapshot, frozenAt: snapshot?.frozenAt || new Date().toISOString(), live: false };
    writeJsonDurable(this.fileFor(runId), frozen);
    return { snapshot: frozen, created: true };
  }

  /**
   * 归档 / 取消归档一条知识或一个文件。
   *
   * 只改 `archived` 数组，不改任务状态、文件指纹与知识正文——冻结的事实不能
   * 被一次点击改写。返回值是更新后的完整快照。
   */
  archive(runId, { kind = '', id = '', archived = true } = {}) {
    const snapshot = this.read(runId);
    if (!snapshot) return null;
    if (kind !== 'knowledge' && kind !== 'files') return null;
    const key = text(id, 40);
    if (!key) return null;
    // 只允许归档快照里真实存在的条目：否则一次拼错的 id 会悄悄写进
    // `archived` 数组，永远匹配不到任何东西，却让快照多了一条假记录。
    const known =
      kind === 'knowledge'
        ? (snapshot.knowledge || []).some((entry) => entry.id === key)
        : (snapshot.files || []).some((file) => file.artifactId === key);
    if (!known) return null;
    const current = new Set(Array.isArray(snapshot.archived?.[kind]) ? snapshot.archived[kind] : []);
    if (archived) current.add(key);
    else current.delete(key);
    const next = {
      ...snapshot,
      archived: { ...snapshot.archived, [kind]: [...current] },
      // 归档是「后来人对记录的处理」，记下时间；frozenAt 不动。
      archivedAt: new Date().toISOString(),
    };
    // 同步把条目上的 archived 标记刷新，免得界面要自己再算一遍。
    if (kind === 'knowledge') {
      next.knowledge = (snapshot.knowledge || []).map((entry) => ({
        ...entry,
        archived: current.has(entry.id),
      }));
    } else {
      next.files = (snapshot.files || []).map((file) => ({
        ...file,
        archived: current.has(file.artifactId),
      }));
    }
    // 统计也要跟着变：界面上「已归档 N」读的是 stats，不是自己数数组。
    next.stats = {
      ...snapshot.stats,
      files: {
        ...(snapshot.stats?.files || {}),
        archived: (next.files || []).filter((file) => file.archived).length,
      },
      knowledge: {
        ...(snapshot.stats?.knowledge || {}),
        archived: (next.knowledge || []).filter((entry) => entry.archived).length,
      },
    };
    writeJsonDurable(this.fileFor(runId), next);
    return next;
  }
}

/** 工作空间是否存在（界面用来区分「还没冻结」与「冻结文件丢了」）。 */
export function workspaceFileExists(store, runId) {
  try {
    return existsSync(store.fileFor(runId));
  } catch {
    return false;
  }
}

/**
 * 收集一次运行的工作空间。HTTP 与 MCP 共用这一条路径。
 *
 * 有冻结快照就直接返回，**不再读当前文件**——冻结之后每次访问都重算，
 * 等于没有冻结。
 */
export async function collectWorkspace(core, run, { freeze = false } = {}) {
  if (!run) return null;
  const existing = core.workspaces.read(run.id);
  if (existing) return { workspace: existing, created: false, frozen: true };

  // 工作空间要列文件，而产物元数据是按需登记的。登记失败不该让整个视图
  // 打不开：至少任务、知识、黑板还在。
  try {
    await core.artifacts.indexRun(run);
  } catch {
    /* 元数据登记不是视图的前置条件 */
  }
  const knowledge = core.orchestrator?.knowledgeOf?.(run.id);
  let board = null;
  try {
    board = core.board?.snapshot?.(run.id) || null;
  } catch {
    board = null;
  }
  const snapshot = buildWorkspace({
    run,
    artifacts: core.artifacts.list({ runId: run.id }),
    knowledge: knowledge?.entries || [],
    board,
  });

  if (freeze && isTerminal(run.state)) {
    const result = core.workspaces.freeze(run.id, snapshot);
    return { workspace: result.snapshot, created: result.created, frozen: true };
  }
  return { workspace: snapshot, created: false, frozen: false };
}

/** 给 MCP 客户端看的纯文本摘要：只有元数据，不含文件正文。 */
export function formatWorkspace(snapshot) {
  if (!snapshot) return '找不到这个工作空间。';
  const lines = [
    `工作空间 ${snapshot.runId}${snapshot.projectId ? ` · 项目 ${snapshot.projectId}` : ''}`,
    `状态 ${snapshot.state}${snapshot.outcome ? ` (${snapshot.outcome})` : ''} · ${
      snapshot.frozenAt ? `已冻结 ${snapshot.frozenAt}` : '实时视图（运行未结束）'
    }`,
    `任务：${snapshot.stats.tasks.completed}/${snapshot.stats.tasks.total} 完成 · 失败 ${
      snapshot.stats.tasks.failed
    } · 阻断 ${snapshot.stats.tasks.blocked}`,
    '',
    `文件（${snapshot.stats.files.total}）：`,
  ];
  for (const file of (snapshot.files || []).slice(0, 40)) {
    const owner = file.harnessId ? ` · ${file.harnessId}` : '';
    const archived = file.archived ? ' · 已归档' : '';
    lines.push(`- ${file.path}${owner}${archived}`);
  }
  if (!snapshot.files?.length) lines.push('- （没有登记到文件）');

  if (snapshot.outputs?.length) {
    lines.push('', '成果归属：');
    for (const item of snapshot.outputs) {
      lines.push(`- ${item.harnessId || '未分配'} · ${item.taskCount} 个任务 · ${item.fileCount} 个文件`);
    }
  }
  if (snapshot.knowledge?.length) {
    lines.push('', `知识（${snapshot.stats.knowledge.total}）：`);
    for (const entry of snapshot.knowledge.slice(0, 20)) {
      lines.push(`- [${entry.type}/${entry.stage}/${entry.verification}] ${entry.content.slice(0, 200)}`);
    }
  }
  if (snapshot.board?.entries?.length) {
    lines.push('', `黑板：${snapshot.board.entries.length} 条 · ${snapshot.board.chars} 字`);
  }
  return lines.join('\n').slice(0, 30000);
}
