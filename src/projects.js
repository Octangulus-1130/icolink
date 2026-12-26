/**
 * 多项目管理（P-309）。
 *
 * 在 v1.3 之前，「工作区」是一个全局设置：所有运行共用一个根列表、一份历史。
 * 一旦同时做两件事（公司的仓库 + 自己的小工具），两边的运行记录会混在同一个
 * 侧栏里，文件权限也只能取并集——为了给 A 项目放开一个目录，B 项目跟着获得
 * 了同一个权限。
 *
 * 项目把「一次协作发生在哪里」变成一个显式对象：
 *
 *   Project 1 ── n Run（`run.projectId`）
 *   Project 1 ── 1 cwd + n allowedRoots（必须是全局 workspaceRoots 的子集）
 *   Project 1 ── 默认 Harness / 默认协作模式
 *
 * 三条边界是刻意的：
 *
 * 1. **项目不能扩大全局授权**：allowedRoots 必须是全局根的（真实路径）子集。
 *    项目只能「收窄」，不能「新增」——否则创建一个项目就等于绕过了设置里的
 *    工作区白名单。
 * 2. **凭据不跟着项目走**：密钥仍在全局配置里，项目导出不会包含它们。项目之间
 *    不共享文件，也不会因为同属一个用户就自动互相可见。
 * 3. **归档不是删除**：归档只拒绝新运行，历史仍可读、可导出。用户点「归档」
 *    期待的是「不再出现在待办里」，不是「我的记录没了」。
 *
 * 落盘用 `writeJsonDurable`（临时文件 + fsync + rename + 0600）。项目数量很少
 * （几十个），所以整份读写；并发写入的最后一份生效，这一点与产物索引不同——
 * 项目是用户手工编辑的配置，不存在「每秒都在变」的场景。
 */

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';

import { normalizeLimits, normalizePolicy } from './budget.js';
import { isInsideRoot, isTooBroadRoot } from './security.js';
import { writeJsonDurable } from './storage/session-files.js';

/** 项目文件格式版本。 */
export const PROJECT_SCHEMA = 1;

/** 项目 id 的形状。路由与记录都先按它校验。 */
export const PROJECT_ID_RE = /^prj_[a-z0-9]{8,20}$/;

/** 默认项目：不指定项目时用它承载「当前工作区」的语义，避免出现无项目可用。 */
export const DEFAULT_PROJECT_ID = 'prj_default0000';

/** 一份项目文件最多多大。超过就不解析，按损坏处理。 */
const MAX_PROJECTS_BYTES = 2 * 1024 * 1024;

const DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const MODE_IDS = new Set(['broadcast', 'relay', 'roundtable', 'lead']);
const HARNESS_ID_RE = /^[A-Za-z0-9_.-]{1,40}$/;

function nowIso() {
  return new Date().toISOString();
}

function text(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function asDate(value, fallback = '') {
  return typeof value === 'string' && DATE_RE.test(value) ? value : fallback;
}

function newProjectId() {
  return `prj_${randomBytes(8).toString('hex')}`;
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function insideAny(cwd, roots) {
  return (Array.isArray(roots) ? roots : []).some((root) => isInsideRoot(root, cwd));
}

function realOf(value) {
  try {
    return realpathSync.native(value);
  } catch {
    return '';
  }
}

/** Windows 大小写不敏感：比较根是否「还是原来那个目录」前先归一。 */
function keyOfPath(value) {
  const resolved = path.resolve(String(value || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 把字符串根列表收成真实路径，丢掉不存在、过宽、重复的项。 */
export function canonicalRoots(values) {
  const out = [];
  for (const value of Array.isArray(values) ? values : []) {
    const one = text(value, 400);
    if (!one) continue;
    const real = realOf(one);
    if (!real || isTooBroadRoot(real)) continue;
    if (!out.includes(real)) out.push(real);
  }
  return out;
}

/**
 * 项目/工作区默认预算（P1-3 阶段 A1）。
 *
 * 与全局设置同一套 LIMIT_SPECS 归一化：没写/写错 = null（这一项不限制），
 * 不是 0。旧项目没有 budget 字段时读成「策略 stop、全部不限制」，行为不变。
 */
export function sanitizeProjectBudget(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { policy: 'stop', limits: normalizeLimits({}) };
  }
  return {
    policy: normalizePolicy(raw.policy, 'stop'),
    limits: normalizeLimits(raw.limits || {}),
  };
}

/**
 * 把落盘的一条项目记录收成可信形状。
 *
 * 与产物索引同一条原则：缺 id、id 形状不对的记录直接丢弃；其余字段做上限与
 * 类型收敛。`allowedRoots` 为空表示「沿用全局根」，不是「没有任何权限」——
 * 后者会让默认项目无法运行。
 */
export function sanitizeProject(raw, { now = nowIso() } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.id !== 'string' || !PROJECT_ID_RE.test(raw.id)) return null;
  const name = text(raw.name, 60);
  if (!name) return null;
  const allowedRoots = Array.isArray(raw.allowedRoots)
    ? [
        ...new Set(
          raw.allowedRoots
            .filter((value) => typeof value === 'string' && value.length <= 400 && path.isAbsolute(value))
            .slice(0, 8),
        ),
      ]
    : [];
  const harnessIds = Array.isArray(raw.defaultHarnessIds)
    ? [
        ...new Set(
          raw.defaultHarnessIds
            .filter((value) => typeof value === 'string' && HARNESS_ID_RE.test(value))
            .slice(0, 8),
        ),
      ]
    : [];
  const cwd = typeof raw.cwd === 'string' && raw.cwd.length <= 400 && path.isAbsolute(raw.cwd) ? raw.cwd : '';
  const createdAt = asDate(raw.createdAt, now);
  return {
    id: raw.id,
    name,
    // 空串表示「用全局默认」，不是「没有工作目录」。
    cwd,
    allowedRoots,
    defaultHarnessIds: harnessIds,
    defaultMode: MODE_IDS.has(raw.defaultMode) ? raw.defaultMode : 'broadcast',
    budget: sanitizeProjectBudget(raw.budget),
    note: text(raw.note, 400),
    createdAt,
    updatedAt: asDate(raw.updatedAt, createdAt),
    archivedAt: asDate(raw.archivedAt, '') || null,
  };
}

/**
 * 按 cwd 找出唯一归属项目（含归档项目；最长根优先，未命中命名项目时回落默认项目）。
 * 旧运行没有 projectId 时也走这一套，保证不会同时被两个重叠根项目认领。
 */
export function projectOwnerForCwd(store, cwd, globalRoots = []) {
  if (!store || typeof cwd !== 'string' || !cwd.trim()) return null;
  // 存在的目录先取真实路径，避免 legacy 记录里的链接/联接被字面包含误归属。
  const target = realOf(cwd) || cwd;
  let list = [];
  try {
    list = typeof store.list === 'function' ? store.list({ includeArchived: true }) : [];
  } catch {
    list = [];
  }
  let best = null;
  let bestLen = -1;
  for (const project of Array.isArray(list) ? list : []) {
    if (!project || project.id === DEFAULT_PROJECT_ID) continue;
    let roots = [];
    try {
      roots =
        typeof store.rootsFor === 'function'
          ? store.rootsFor(project, globalRoots)
          : Array.isArray(project.allowedRoots)
            ? project.allowedRoots
            : [];
    } catch {
      roots = [];
    }
    for (const root of roots) {
      if (!root || !isInsideRoot(root, target)) continue;
      if (String(root).length > bestLen) {
        best = project;
        bestLen = String(root).length;
      }
    }
  }
  if (best) return best;
  let fallback = null;
  try {
    fallback = typeof store.get === 'function' ? store.get(DEFAULT_PROJECT_ID) : null;
  } catch {
    fallback = null;
  }
  return fallback || null;
}

/**
 * 新运行的项目推断：不接受归档项目（归档项目目录不能借默认项目回退继续跑）。
 */
export function inferProjectForCwd(store, cwd, globalRoots = []) {
  const owner = projectOwnerForCwd(store, cwd, globalRoots);
  if (!owner || owner.archivedAt) return null;
  return owner;
}

export function runMatchesProject(store, run, project, globalRoots = []) {
  if (!store || !run || !project) return false;
  if (typeof run.projectId === 'string' && run.projectId) return run.projectId === project.id;
  const cwd = typeof run.cwd === 'string' && run.cwd ? run.cwd : '';
  if (!cwd) return false;
  // 旧记录按唯一归属判定（包含归档项目）：与 inferProjectForCwd 同一套最长根规则，
  // 不会因为根重叠被两个项目重复认领，也不会让默认项目泄漏命名项目的旧数据。
  const owner = projectOwnerForCwd(store, cwd, globalRoots);
  return owner?.id === project.id;
}

export class ProjectStore {
  #file;

  #globalRoots;

  #projects = new Map();

  #loaded = false;

  #blocked = false;

  constructor(file, { globalRoots = () => [] } = {}) {
    if (typeof file !== 'string' || !file) throw new Error('ProjectStore 需要文件路径');
    this.#file = file;
    this.#globalRoots = typeof globalRoots === 'function' ? globalRoots : () => [];
  }

  get file() {
    return this.#file;
  }

  load() {
    this.#projects = new Map();
    let data = null;
    let oversized = false;
    try {
      if (statSync(this.#file).size > MAX_PROJECTS_BYTES) oversized = true;
    } catch {
      /* 文件不存在：正常 */
    }
    if (!oversized) data = readJson(this.#file);
    let repaired = false;
    if (!oversized && data && Array.isArray(data.projects)) {
      const seen = new Set();
      for (const raw of data.projects) {
        const project = sanitizeProject(raw);
        if (!project || seen.has(project.id)) {
          repaired = true;
          continue;
        }
        seen.add(project.id);
        this.#projects.set(project.id, project);
      }
    } else if (existsSync(this.#file)) {
      repaired = true;
      try {
        renameSync(this.#file, `${this.#file}.corrupt-${Date.now()}.bak`);
      } catch {
        this.#blocked = true;
      }
    }
    this.#loaded = true;
    return { projects: this.list({ includeArchived: true }), repaired, blocked: this.#blocked };
  }

  #ensureLoaded() {
    if (!this.#loaded) this.load();
  }

  list({ includeArchived = false } = {}) {
    this.#ensureLoaded();
    return [...this.#projects.values()]
      .filter((project) => includeArchived || !project.archivedAt)
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  }

  get(projectId) {
    this.#ensureLoaded();
    return this.#projects.get(String(projectId || '')) || null;
  }

  /**
   * 保证至少有一个可用项目。
   *
   * 默认项目不绑定具体 cwd（空串 = 用全局默认），这样用户在设置里换了工作区，
   * 默认项目不会指向一个已经不存在的目录。
   */
  ensureDefault() {
    this.#ensureLoaded();
    if (this.#projects.size) return this.get(DEFAULT_PROJECT_ID) || this.list()[0] || null;
    const now = nowIso();
    const project = {
      id: DEFAULT_PROJECT_ID,
      name: '默认项目',
      cwd: '',
      allowedRoots: [],
      defaultHarnessIds: [],
      defaultMode: 'broadcast',
      budget: sanitizeProjectBudget(null),
      note: '',
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
    };
    this.#projects.set(project.id, project);
    this.save();
    return project;
  }

  /**
   * 解析一个项目实际可用的根：全局根的收窄子集。
   *
   * 三条规则，缺一不可：
   *
   * 1. **只收窄，不回退**：只有默认项目允许「空 roots → 全局根」；其它项目
   *    范围为空时必须失败关闭。否则清空一次输入框，项目就获得了全部目录。
   * 2. **每次重新确认根还是原来那个目录**：创建时存的是当时的 realpath。
   *    之后这个目录（或它的祖先）可能被换成 symlink / junction；只做字符串
   *    包含判断会把链接目标当成授权目录，从而绕过全局白名单。
   * 3. **仍要在全局根内**：项目不能凭空新增目录。
   */
  rootsFor(project, globalRoots = this.#globalRoots()) {
    const global = canonicalRoots(globalRoots);
    const configured = Array.isArray(project?.allowedRoots) ? project.allowedRoots : [];
    if (!configured.length) {
      return project?.id === DEFAULT_PROJECT_ID ? global : [];
    }
    const out = [];
    for (const root of configured) {
      const current = realOf(root);
      // realpath 与记录不一致 = 根本身或它的祖先在这期间变成了链接。
      if (!current || keyOfPath(current) !== keyOfPath(root)) continue;
      if (!global.some((base) => isInsideRoot(base, current))) continue;
      if (!out.some((item) => keyOfPath(item) === keyOfPath(current))) out.push(current);
    }
    return out;
  }

  /**
   * 创建项目。
   *
   * @returns {{ok: true, project: object} | {ok: false, error: string, code: string}}
   *   不抛异常：路由层要按 code 映射 400/409，而不是把校验细节当 500。
   */
  create(input = {}, { globalRoots = this.#globalRoots() } = {}) {
    this.#ensureLoaded();
    const name = text(input.name, 60);
    if (!name) return { ok: false, error: '项目名称不能为空', code: 'project_name_required' };
    const global = canonicalRoots(globalRoots);
    if (!global.length) {
      return { ok: false, error: '没有可用的工作区根，请先在设置里添加目录', code: 'project_roots_empty' };
    }

    // 新项目必须有独立工作目录：允许空串会让两个项目共用同一个默认目录，
    // 「独立工作区」就只剩一个说法。
    const cwdCheck = this.#sanitizeCwd(input.cwd, global, { allowEmpty: false });
    if (!cwdCheck.ok) return cwdCheck;

    const rootsCheck = this.#sanitizeRoots(input.allowedRoots, global, cwdCheck.cwd);
    if (!rootsCheck.ok) return rootsCheck;
    let budget = sanitizeProjectBudget(null);
    if (input.budget !== undefined) {
      if (!input.budget || typeof input.budget !== 'object' || Array.isArray(input.budget)) {
        return { ok: false, error: '项目预算必须是对象', code: 'project_budget_invalid' };
      }
      budget = sanitizeProjectBudget(input.budget);
    }

    const harnessIds = Array.isArray(input.defaultHarnessIds)
      ? [
          ...new Set(
            input.defaultHarnessIds
              .filter((value) => typeof value === 'string' && HARNESS_ID_RE.test(value))
              .slice(0, 8),
          ),
        ]
      : [];
    const now = nowIso();
    const project = {
      id: newProjectId(),
      name,
      cwd: cwdCheck.cwd,
      // 没填文件范围时，默认就是「工作目录所在的那一层」。
      allowedRoots: rootsCheck.roots.length ? rootsCheck.roots : [cwdCheck.cwd],
      defaultHarnessIds: harnessIds,
      defaultMode: MODE_IDS.has(input.defaultMode) ? input.defaultMode : 'broadcast',
      budget,
      note: text(input.note, 400),
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
    };
    this.#projects.set(project.id, project);
    this.save();
    return { ok: true, project };
  }

  /** 更新项目。id 不可改；archivedAt 走 archive()。 */
  update(projectId, patch = {}, { globalRoots = this.#globalRoots() } = {}) {
    this.#ensureLoaded();
    const current = this.#projects.get(String(projectId || ''));
    if (!current) return { ok: false, error: '找不到这个项目', code: 'project_missing' };
    const next = { ...current };
    if (patch.name !== undefined) {
      const name = text(patch.name, 60);
      if (!name) return { ok: false, error: '项目名称不能为空', code: 'project_name_required' };
      next.name = name;
    }
    if (patch.cwd !== undefined || patch.allowedRoots !== undefined) {
      const global = canonicalRoots(globalRoots);
      const cwdCheck = this.#sanitizeCwd(patch.cwd !== undefined ? patch.cwd : next.cwd, global, {
        allowEmpty: true,
      });
      if (!cwdCheck.ok) return cwdCheck;
      next.cwd = cwdCheck.cwd;
      const rootsCheck = this.#sanitizeRoots(
        patch.allowedRoots !== undefined ? patch.allowedRoots : next.allowedRoots,
        global,
        next.cwd,
        { allowEmpty: true },
      );
      if (!rootsCheck.ok) return rootsCheck;
      // 清空文件范围不等于「放开全部目录」：非默认项目退回它自己的工作目录，
      // 默认项目（cwd 为空）才保留空数组表示「沿用全局」。
      next.allowedRoots = rootsCheck.roots.length ? rootsCheck.roots : next.cwd ? [next.cwd] : [];
    }
    if (patch.defaultHarnessIds !== undefined) {
      next.defaultHarnessIds = Array.isArray(patch.defaultHarnessIds)
        ? [
            ...new Set(
              patch.defaultHarnessIds
                .filter((value) => typeof value === 'string' && HARNESS_ID_RE.test(value))
                .slice(0, 8),
            ),
          ]
        : [];
    }
    if (patch.defaultMode !== undefined) {
      next.defaultMode = MODE_IDS.has(patch.defaultMode) ? patch.defaultMode : 'broadcast';
    }
    if (patch.budget !== undefined) {
      if (!patch.budget || typeof patch.budget !== 'object' || Array.isArray(patch.budget)) {
        return { ok: false, error: '项目预算必须是对象', code: 'project_budget_invalid' };
      }
      next.budget = sanitizeProjectBudget(patch.budget);
    }
    if (patch.note !== undefined) next.note = text(patch.note, 400);
    next.updatedAt = nowIso();
    this.#projects.set(next.id, next);
    this.save();
    return { ok: true, project: next };
  }

  archive(projectId, archived = true) {
    this.#ensureLoaded();
    const project = this.#projects.get(String(projectId || ''));
    if (!project) return null;
    project.archivedAt = archived ? nowIso() : null;
    project.updatedAt = nowIso();
    this.save();
    return project;
  }

  save() {
    if (this.#blocked) throw new Error('项目文件损坏且无法备份，已停止写入');
    const payload = {
      schema: PROJECT_SCHEMA,
      updatedAt: nowIso(),
      projects: [...this.#projects.values()],
    };
    // 写之前也查一次大小：读的上限是 2 MB，写不设限的话，客户端反复创建
    // 项目就能把文件推过上限，下次启动整份被当成损坏。
    if (Buffer.byteLength(JSON.stringify(payload, null, 2), 'utf8') > MAX_PROJECTS_BYTES) {
      throw new Error('项目文件超过大小上限');
    }
    writeJsonDurable(this.#file, payload);
  }

  #sanitizeCwd(value, globalRoots, { allowEmpty = true } = {}) {
    const raw = text(value, 400);
    if (!raw) {
      return allowEmpty
        ? { ok: true, cwd: '' }
        : { ok: false, error: '项目工作目录不能为空', code: 'project_cwd_required' };
    }
    if (!path.isAbsolute(raw)) {
      return { ok: false, error: '项目工作目录必须是绝对路径', code: 'project_cwd_invalid' };
    }
    const real = realOf(raw);
    if (!real) {
      return { ok: false, error: '项目工作目录不存在', code: 'project_cwd_missing' };
    }
    if (!insideAny(real, globalRoots)) {
      return { ok: false, error: '项目工作目录必须位于全局工作区根内', code: 'project_cwd_forbidden' };
    }
    return { ok: true, cwd: real };
  }

  #sanitizeRoots(value, globalRoots, cwd, { allowEmpty = true } = {}) {
    if (value === undefined || value === null || (Array.isArray(value) && value.length === 0)) {
      return allowEmpty
        ? { ok: true, roots: [] }
        : { ok: false, error: '至少选择一个目录', code: 'project_roots_required' };
    }
    if (!Array.isArray(value)) {
      return { ok: false, error: '文件范围必须是目录列表', code: 'project_roots_invalid' };
    }
    const roots = [];
    for (const item of value.slice(0, 8)) {
      const raw = text(item, 400);
      if (!raw) continue;
      const real = realOf(raw);
      if (!real) {
        return { ok: false, error: `项目目录不存在：${raw}`, code: 'project_root_missing' };
      }
      if (!insideAny(real, globalRoots)) {
        return { ok: false, error: '项目目录必须位于全局工作区根内', code: 'project_root_forbidden' };
      }
      if (!roots.includes(real)) roots.push(real);
    }
    if (!roots.length && !allowEmpty) {
      return { ok: false, error: '至少选择一个有效目录', code: 'project_roots_required' };
    }
    // 工作目录必须在项目自己的文件范围内；否则「项目」这个边界从第一刻就是假的。
    if (cwd && roots.length && !insideAny(cwd, roots)) {
      return { ok: false, error: '项目工作目录必须包含在文件范围内', code: 'project_cwd_outside_roots' };
    }
    return { ok: true, roots };
  }
}
