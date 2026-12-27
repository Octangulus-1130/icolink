/**
 * 知识检索路由（P1-1）。
 *
 * 只读持久化知识条目：必须显式指定范围（项目 / 工作区 / 运行 / 话题），
 * 默认隔离，不接受无范围全库查询；沿用 server 的统一令牌与 Host 校验。
 */

import { HttpError } from '../security.js';
import { sendJson } from '../http/response.js';
import {
  CONFLICT_STATES,
  ENTRY_TYPES,
  HANDOFF_KINDS,
  HANDOFF_STATUSES,
  STAGE,
  VERIFICATION,
} from '../knowledge.js';
import { projectOwnerForCwd } from '../projects.js';
import { KNOWLEDGE_KEEP_RUNS, KNOWLEDGE_MAX_ENTRIES_PER_RUN } from '../knowledge-store.js';
import { BOARD_KEEP_RUNS } from '../board.js';

const RUN_ID_RE = /^run_[A-Za-z0-9_-]{4,40}$/;
const PROJECT_ID_RE = /^prj_[a-z0-9]{8,20}$/;
const TYPE_SET = new Set([...Object.values(ENTRY_TYPES), ...HANDOFF_KINDS]);
const KIND_SET = new Set(HANDOFF_KINDS);
const STATUS_SET = new Set(HANDOFF_STATUSES);
const CONFLICT_STATE_SET = new Set(CONFLICT_STATES);
const STAGE_SET = new Set(Object.values(STAGE));
const VERIFY_SET = new Set(Object.values(VERIFICATION));

export function parseKnowledgeEntryFilters(url) {
  const kind = param(url, 'kind', 24);
  if (kind && !KIND_SET.has(kind)) {
    throw new HttpError(400, 'kind 不是合法交接类型', 'knowledge_kind_invalid');
  }
  const status = param(url, 'status', 24);
  if (status && !STATUS_SET.has(status)) {
    throw new HttpError(400, 'status 不是合法条目状态', 'knowledge_status_invalid');
  }
  const conflict = param(url, 'conflict', 24);
  if (conflict && !CONFLICT_STATE_SET.has(conflict)) {
    throw new HttpError(400, 'conflict 只能是 none、open 或 resolved', 'knowledge_conflict_invalid');
  }
  return { kind, status, conflict };
}

function param(url, name, max) {
  const value = url.searchParams.get(name);
  if (value == null) return '';
  if (value.length > max) {
    throw new HttpError(400, `${name} 参数过长`, 'knowledge_param_invalid');
  }
  return value.trim();
}

function parseTime(raw, name) {
  if (!raw) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    throw new HttpError(400, `${name} 不是合法时间`, 'time_filter_invalid');
  }
  return ms;
}

function parseLimit(raw) {
  if (raw == null || raw === '') return 20;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 50) {
    throw new HttpError(400, 'limit 必须是 1 到 50 的整数', 'limit_invalid');
  }
  return value;
}

export function parseKnowledgeFilters(url) {
  const query = (url.searchParams.get('query') ?? url.searchParams.get('q') ?? '').trim();
  if (query.length > 100) {
    throw new HttpError(400, 'query 最长 100 个字符', 'query_invalid');
  }
  const projectId = param(url, 'projectId', 40);
  if (projectId && !PROJECT_ID_RE.test(projectId)) {
    throw new HttpError(400, '项目 id 不合法', 'project_id_invalid');
  }
  const workspace = param(url, 'workspace', 400);
  const runId = param(url, 'runId', 40);
  if (runId && !RUN_ID_RE.test(runId)) {
    throw new HttpError(400, '运行 id 不合法', 'run_id_invalid');
  }
  const threadId = param(url, 'threadId', 60);
  if (threadId && !RUN_ID_RE.test(threadId)) {
    throw new HttpError(400, '话题 id 不合法', 'thread_id_invalid');
  }
  const type = param(url, 'type', 20);
  if (type && !TYPE_SET.has(type)) {
    throw new HttpError(400, 'type 不是合法知识类型', 'knowledge_type_invalid');
  }
  const { kind, status, conflict } = parseKnowledgeEntryFilters(url);
  const stage = param(url, 'stage', 20);
  if (stage && !STAGE_SET.has(stage)) {
    throw new HttpError(400, 'stage 只能是 draft 或 confirmed', 'knowledge_stage_invalid');
  }
  const verification = param(url, 'verification', 20);
  if (verification && !VERIFY_SET.has(verification)) {
    throw new HttpError(400, 'verification 不是合法验证状态', 'knowledge_verification_invalid');
  }
  const from = param(url, 'from', 40);
  const to = param(url, 'to', 40);
  const fromMs = parseTime(from, 'from');
  const toMs = parseTime(to, 'to');
  if (fromMs != null && toMs != null && fromMs > toMs) {
    throw new HttpError(400, 'from 不能晚于 to', 'time_filter_invalid');
  }
  const cursor = param(url, 'cursor', 512);
  const limit = parseLimit(url.searchParams.get('limit'));
  if (!projectId && !workspace && !runId && !threadId) {
    throw new HttpError(
      400,
      '知识检索必须指定范围：projectId、workspace、runId 或 threadId 至少一项',
      'knowledge_scope_required',
    );
  }
  return {
    query,
    projectId,
    workspace,
    runId,
    threadId,
    type,
    kind,
    status,
    conflict,
    stage,
    verification,
    from,
    to,
    cursor,
    limit,
  };
}

/** 服务层知识检索（API 与 CLI 共用）：范围校验、项目归属与输出形状一致。 */
export function searchKnowledgePayload(core, filters) {
  const store = core.knowledge;
  if (!store || typeof store.search !== 'function') {
    throw new HttpError(503, '知识存储未初始化', 'knowledge_store_missing');
  }
  let projectOwnerOf = null;
  if (filters.projectId && typeof core.projects?.list === 'function') {
    const globalRoots = core.config?.settings?.workspaceRoots || [];
    projectOwnerOf = (workspace) => projectOwnerForCwd(core.projects, workspace, globalRoots)?.id || '';
  }
  const result = store.search(projectOwnerOf ? { ...filters, projectOwnerOf } : filters);
  if (result.badCursor) {
    throw new HttpError(400, 'cursor 不合法', 'bad_cursor');
  }
  if (result.scopeRequired) {
    throw new HttpError(400, '知识检索必须指定范围', 'knowledge_scope_required');
  }
  return {
    entries: result.entries,
    nextCursor: result.nextCursor,
    total: result.total,
    scanned: result.scanned,
    truncated: result.truncated === true,
    scope: {
      projectId: filters.projectId,
      workspace: filters.workspace,
      runId: filters.runId,
      threadId: filters.threadId,
    },
    filters: {
      query: filters.query,
      type: filters.type,
      kind: filters.kind,
      status: filters.status,
      conflict: filters.conflict,
      stage: filters.stage,
      verification: filters.verification,
      from: filters.from,
      to: filters.to,
    },
    retention: {
      knowledgeRuns: KNOWLEDGE_KEEP_RUNS,
      maxEntriesPerRun: KNOWLEDGE_MAX_ENTRIES_PER_RUN,
      boardRuns: BOARD_KEEP_RUNS,
      note: '知识条目按运行持久化，默认保留最近 200 次运行；黑板保留最近 20 次（体积更大）。超出的旧记录不再可查。',
    },
  };
}

export function createKnowledgeRoutes({ core }) {
  return async function handleKnowledge(req, res, { url, pathname, method }) {
    if (pathname !== '/api/knowledge') return false;
    if (method !== 'GET') return false;
    const filters = parseKnowledgeFilters(url);
    sendJson(res, 200, searchKnowledgePayload(core, filters));
    return true;
  };
}
