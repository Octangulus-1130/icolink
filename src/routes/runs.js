/* eslint-disable max-lines -- 运行路由动作分派与事件分页/落盘处理集中在一处，便于按路径核对鉴权、owner 与参数顺序。 */
/**
 * 运行路由（Batch 2 第十组）。
 *
 * 创建、事件分页与 SSE、取消、黑板、预算、知识、续跑预演、产物、存为模板，
 * 以及续跑/重试/重跑。创建前的项目范围校验与限频都在这里，顺序不能变：
 * 先按项目收窄目录，再算 cwd，最后交给编排层做第二道全局校验。
 *
 * SSE 连接的生命周期由本模块持有：首帧写注释、心跳、断开清理都不能因为
 * 路由搬家而改变。每个端点一个模块级函数，`createRunRoutes` 只保留限频桶
 * 与匹配表——处理函数通过 `ctx` 拿 core、路径参数与共享校验，不互相 import。
 */

import { HttpError, SECURITY_HEADERS, authorizeCwd } from '../security.js';
import { projectOwnerForCwd } from '../projects.js';
import { readJsonBody } from '../http/body.js';
import { sendJson } from '../http/response.js';
import { MAX_EVENTS, publicEvent, publicRun } from '../store.js';
import { readSanitizedRun, sanitizeSteerLog, sanitizeUserDecision } from '../store/sanitizers.js';
import { redactBoundedText } from '../redact-value.js';
import { isTerminal } from '../status.js';
import { applyFindingDecision, projectRunFindings } from '../task-graph/findings.js';
import { deriveRunCheckerMetrics } from '../harness-score/checker-quality.js';
import { TIMELINE_LIMITS, buildTimeline } from '../timeline.js';
import {
  collectThreadSettings,
  planThreadContext,
  sanitizeThreadLocks,
  sanitizeThreadPins,
  threadAnswer,
  threadTurnNumbers,
  turnOf,
} from '../thread.js';
import {
  THREAD_REF_LIMITS,
  checkWorkspaceFileRef,
  inspectThreadRefs,
  publicRefsResolution,
  resolveThreadRefs,
} from '../thread-refs.js';
import { knownHarnessIds } from '../workflows/launch.js';
import { compareRunDeliverables } from '../workflows/deliverables.js';
import { stripKnowledgeBlocks } from '../knowledge-filter.js';
import { parseKnowledgeEntryFilters } from './knowledge.js';
import { canRecordDecision } from '../decision-gate.js';
import { queryRunEvents } from '../event-spill.js';
import { scopedBudgetView } from './budget.js';
import {
  boundGraphView,
  buildGraphView,
  diffGraphViews,
  slimRunForStream,
  splitChunkText,
} from '../graph-view.js';
import {
  createThreadWithPlan,
  createLegacyTurnDraft,
  runDraft,
  runPromptViaDraft,
} from '../drafts/service.js';
import { followupRun, getFollowupState } from '../followup/service.js';
import { normalizeRelativePath, pathKey } from '../storage/workspace-guard.js';
import { applyAcceptTaskConflict } from '../storage/task-workspace.js';

const DEPRECATED_HEADERS = { 'X-Icolink-Deprecated': 'legacy-run-api' };
const DEPRECATED_BODY = { use: 'POST /api/threads' };

const RATE_WINDOW_MS = 60_000;
const RATE_MAX_RUNS = 20;
const RATE_MAX_READS = 120;

const BRANCH_PATH = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/branch$/;
const RESUME_PATH = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/resume$/;
const RETRY_PATH = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/tasks\/([A-Za-z0-9_-]{1,40})\/retry$/;
const RERUN_PATH = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/tasks\/([A-Za-z0-9_-]{1,40})\/rerun$/;
const NODE_APPROVAL_PATH =
  /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/nodes\/([A-Za-z0-9_-]{1,40})\/(approve|reject)$/;
const APPROVALS_PATH =
  /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/approvals(?:\/([A-Za-z0-9_-]{1,40})\/(approve|reject))?$/;
const ASK_USER_ANSWER_PATH =
  /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/ask-user\/([A-Za-z0-9_-]{1,40})\/answer$/;
const ASK_USERS_PATH = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/ask-users$/;
const FOLLOWUP_PATH = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/followup$/;
const STEER_PATH = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/steer$/;
const NODE_REASSIGN_PATH = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/nodes\/([A-Za-z0-9_-]{1,40})\/reassign$/;
const RUN_PATH =
  /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})(\/stream|\/graph|\/cancel|\/board|\/budget|\/knowledge|\/findings|\/timeline|\/resume-plan|\/step-resume-plan|\/step-resume|\/artifacts|\/workflow|\/events\/persist|\/events|\/thread|\/turns|\/context|\/fork|\/archive|\/decision|\/confirmation|\/rework|\/conflicts)?$/;

const stringOf = (value) => (typeof value === 'string' ? value : '');

/**
 * 项目范围守卫（P-309）：运行、分支、续跑、重试都必须过这一关。
 *
 * 只校验 cwd 在全局根里是不够的——项目 P 的运行不能跑在项目 Q 的目录里，
 * 否则「项目」只是一个标签。
 */
function assertProjectScope(core, projectId, cwd) {
  if (!projectId) return;
  const project = core.projects.get(projectId);
  if (!project) throw new HttpError(404, '找不到这个项目', 'project_missing');
  if (project.archivedAt) {
    throw new HttpError(409, '这个项目已归档，先取消归档再运行', 'project_archived');
  }
  const roots = core.projects.rootsFor(project, core.config.settings.workspaceRoots);
  if (!roots.length) {
    throw new HttpError(409, '项目的文件范围已失效，请编辑项目后重试', 'project_roots_empty');
  }
  if (cwd) authorizeCwd(cwd, roots);
}

// ── 创建：项目收窄 → cwd → 材料规范化 ─────────────────────────

/**
 * 项目（P-309）：先把「这次运行属于哪个项目、能用哪些目录」定下来。
 * 项目只能收窄全局范围，所以这里校验过一次，orchestrator 再按全局根
 * 校验第二次——两次都过，才说明 cwd 既在全局白名单里、也在项目范围内。
 */
function resolveRunTarget(core, body) {
  // 非字符串不能被当成「没给」：123 会静默退化成一次全局根运行。
  const rawProjectId = body.projectId;
  if (rawProjectId !== undefined && rawProjectId !== null && typeof rawProjectId !== 'string') {
    throw new HttpError(400, '项目 id 必须是字符串', 'project_id_invalid');
  }
  const projectId = typeof rawProjectId === 'string' ? rawProjectId.trim() : '';
  let project = null;
  if (projectId) {
    if (!/^prj_[a-z0-9]{8,20}$/.test(projectId)) {
      throw new HttpError(400, '项目 id 不合法', 'project_id_invalid');
    }
    project = core.projects.get(projectId);
    if (!project) throw new HttpError(404, '找不到这个项目', 'project_missing');
    if (project.archivedAt) {
      throw new HttpError(409, '这个项目已归档，先取消归档再运行', 'project_archived');
    }
  }
  const globalRoots = core.config.settings.workspaceRoots;
  const roots = project ? core.projects.rootsFor(project, globalRoots) : globalRoots;
  if (!roots.length) {
    throw new HttpError(
      409,
      project
        ? '项目的文件范围已失效（全局工作区里已没有这些目录），请编辑项目后重试'
        : '没有可用的工作目录：请先在设置里添加一个具体目录',
      project ? 'project_roots_empty' : 'roots_empty',
    );
  }
  const runCwd = authorizeCwd(body.cwd || project?.cwd || roots[0], roots).real;
  // P1-01：GUI 不显式传项目时按实际 cwd 推断并写回 projectId，项目导出/列表/
  // 知识范围与项目默认预算才和运行归属一致。显式传了 projectId 时仍严格按项目根校验。
  if (!project) {
    const owner = projectOwnerForCwd(core.projects, runCwd, globalRoots);
    if (owner?.archivedAt) {
      throw new HttpError(409, '这个项目已归档，先取消归档再运行', 'project_archived');
    }
    if (owner) project = owner;
  }
  // 工作空间归属：界面显式传 workspace（'' 表示用户没指定工作空间 → 无归属会话）。
  // 其它入口不传时默认归到实际 cwd；显式给了目录但解析后是真实路径，用 runCwd 保证一致。
  let workspace = runCwd;
  if (body.workspace !== undefined) {
    const asked = typeof body.workspace === 'string' ? body.workspace.trim() : '';
    workspace = asked ? runCwd : '';
  }
  return { project, runCwd, workspace };
}

// imports / dependsOnRuns 传了但不是数组时不能当成「没给」：用户以为
// 共享已生效，实际运行一条都没引用。这里与编排层各校验一次。
function assertRunRefs(body) {
  if (body.imports !== undefined && body.imports !== null && !Array.isArray(body.imports)) {
    throw new HttpError(400, 'imports 必须是共享授权编号的数组', 'share_imports_invalid');
  }
  if (body.dependsOnRuns !== undefined && body.dependsOnRuns !== null && !Array.isArray(body.dependsOnRuns)) {
    throw new HttpError(400, 'dependsOnRuns 必须是运行 id 的数组', 'dependency_invalid');
  }
}

/**
 * 输入材料（A-408）：这里只收敛形状，路径是否在工作目录内由编排层
 * 用 realpath 校验——越界的材料会被拒绝，不会靠前端自觉。
 *
 * 超过上限**直接拒绝**，不静默切片：切掉的第 13 份既不在清单里、
 * 也没有任何提示，正好违反「不允许静默忽略输入材料」。
 */
function normalizeMaterials(materials) {
  if (!Array.isArray(materials)) return undefined;
  if (materials.length > 12) {
    throw new HttpError(
      400,
      `一次最多带 12 份材料，本次 ${materials.length} 份；请分批或把长文档放进工作区`,
      'materials_too_many',
    );
  }
  return materials.map((item) => ({
    path: stringOf(item?.path),
    name: stringOf(item?.name),
    textPath: stringOf(item?.textPath),
    textStatus: stringOf(item?.textStatus),
    kind: stringOf(item?.kind),
    // 保留上传链路已算好的 sha256（uploads.js 写入 entry.sha256），后续引用
    // 校验据此判断材料是否被替换；旧客户端不带时由 assembleMaterials 补算。
    sha256: stringOf(item?.sha256),
    mediaCategory: stringOf(item?.mediaCategory),
    mediaType: stringOf(item?.mediaType),
  }));
}

function auditLegacyRunApi(core, event, detail = {}) {
  try {
    core.audit?.append?.({
      type: 'draft',
      event,
      actor: { kind: 'cli' },
      outcome: 'ok',
      detail: { ...detail },
    });
  } catch {
    /* 审计失败不阻断兼容入口 */
  }
}

function assertNoLegacyCollabInput(body) {
  if (body?.relaySegments !== undefined || body?.roundtableRoles !== undefined) {
    throw new HttpError(
      400,
      '旧 /api/run 入口把接力/圆桌编译成工作流模块，不应用 relaySegments/roundtableRoles；请改用分支或直接编排入口',
      'collab_input_legacy_unsupported',
    );
  }
}

function legacyPlanBody(body, target) {
  return {
    prompt: body.prompt,
    harnessIds: Array.isArray(body.harnessIds)
      ? body.harnessIds.filter((id) => typeof id === 'string').slice(0, 8)
      : [],
    cwd: target.runCwd,
    workspace: target.workspace,
    projectId: target.project?.id || '',
    mode: typeof body.mode === 'string' ? body.mode : '',
    // 契约：旧 /api/run 未给 mode 时固定映射单任务，不按提示词自动选模组。
    planMode: typeof body.mode === 'string' && body.mode.trim() ? undefined : 'single',
    rounds: body.rounds,
    budget: body.budget && typeof body.budget === 'object' ? body.budget : null,
    materials: normalizeMaterials(body.materials),
    imports: Array.isArray(body.imports) ? body.imports : undefined,
    dependsOnRuns: Array.isArray(body.dependsOnRuns) ? body.dependsOnRuns : undefined,
    fullAccess: body.fullAccess === true,
    acknowledgeFullAccess: body.acknowledgeFullAccess === true,
    timeoutMs: body.timeoutMs,
    models: body.models && typeof body.models === 'object' ? body.models : undefined,
    planFallback: body.planFallback,
    synthesize: typeof body.synthesize === 'boolean' ? body.synthesize : undefined,
    synthesizerId: typeof body.synthesizerId === 'string' ? body.synthesizerId : undefined,
    qualityModelReview: body.qualityModelReview === true,
    ...(body.workspaceIsolation !== undefined ? { workspaceIsolation: body.workspaceIsolation } : {}),
  };
}

async function postRun(req, res, { core, checkRate }) {
  checkRate(req);
  const body = await readJsonBody(req);
  assertNoLegacyCollabInput(body);
  const target = resolveRunTarget(core, body);
  assertRunRefs(body);
  if (
    body.workspaceIsolation !== undefined &&
    body.workspaceIsolation !== null &&
    body.workspaceIsolation !== 'shared' &&
    body.workspaceIsolation !== 'task'
  ) {
    throw new HttpError(
      400,
      'workspaceIsolation 只支持 shared（共享工作目录）或 task（每个写文件任务独立目录）',
      'workspace_isolation_invalid',
    );
  }
  const planBody = legacyPlanBody(body, target);
  // Phase 1 确认门：旧 /api/run 无 confirm:true 只创建草稿，绝不启动 run。
  if (body.confirm !== true) {
    const created = await createThreadWithPlan(core, planBody);
    auditLegacyRunApi(core, 'legacy.run_api', {
      planned: true,
      draftId: created.draft.id,
      threadId: created.thread?.id || '',
      mode: body.mode || '',
    });
    sendJson(
      res,
      202,
      {
        planned: true,
        confirmRequired: true,
        thread: created.thread,
        turn: created.turn,
        draft: created.draft,
        graphView: created.graphView,
        run: null,
        deprecated: DEPRECATED_BODY,
      },
      DEPRECATED_HEADERS,
    );
    return true;
  }
  const result = await runPromptViaDraft(core, planBody);
  const harnessCount = Array.isArray(body.harnessIds) ? body.harnessIds.length : 0;
  console.log(
    `[icolink] 新运行 ${result.run.id} · ${result.run.mode} · ${harnessCount} 个 Harness · 指令 ${String(result.run.prompt || '').length} 字`,
  );
  auditLegacyRunApi(core, 'legacy.run_api', {
    planned: false,
    runId: result.run.id,
    draftId: result.draft?.id || '',
    mode: body.mode || '',
  });
  sendJson(
    res,
    201,
    {
      run: result.run,
      thread: result.thread,
      turn: result.turn,
      draft: result.draft,
      confirmation: result.confirmation,
      graphView: result.graphView,
      deprecated: DEPRECATED_BODY,
    },
    DEPRECATED_HEADERS,
  );
  return true;
}

// ── 同一话题的多轮对话 ─────────────────────────────────────

/**
 * 同一话题截至指定一轮的视图：每轮带回 `publicRun` 与界面要展示的回答摘要。
 *
 * `upToTurn` 缺省取该记录自己的轮次——打开历史里的话题时看到的是「到这一轮
 * 为止」的对话，不会把之后的追问也塞进来；追加下一轮后用上一轮号取此前各轮。
 */
function threadView(core, runId, { upToTurn } = {}) {
  const run = readSanitizedRun(core.store, runId);
  if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
  const threadId = run.threadId || run.id;
  const found = typeof core.store.runsOfThread === 'function' ? core.store.runsOfThread(threadId) : [];
  const list = Array.isArray(found) ? [...found] : [];
  if (!list.some((item) => item.id === run.id)) list.push(run);
  const turnOf = (item) =>
    Number.isInteger(Number(item.turn)) && Number(item.turn) > 0 ? Number(item.turn) : 1;
  const cap = upToTurn != null ? Number(upToTurn) : turnOf(run);
  // 话题实际最新轮次：打开的是旧轮次时，界面仍要按它提示「继续第 N 轮」。
  const latestTurn = list.reduce((max, item) => Math.max(max, turnOf(item)), turnOf(run));
  const turns = list
    .filter((item) => turnOf(item) <= cap)
    .sort((a, b) => {
      const diff = turnOf(a) - turnOf(b);
      return diff !== 0 ? diff : String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
    });
  return {
    threadId,
    latestTurn,
    turns: turns.map((item) => ({ run: publicRun(item), answer: threadAnswer(item) })),
  };
}

// 同一话题的对话记录（打开历史话题时回放此前的轮次）。
function getThread(req, res, { core, runId }) {
  const view = threadView(core, runId);
  sendJson(res, 200, view);
  return true;
}

// 追加一轮对话：不新开话题，接着上一轮往下讲（多轮协作）。
// Phase 1：旧入口同样受确认门约束；无 confirm:true 只创建草稿并返回 202。
// eslint-disable-next-line complexity -- 旧入口兼容映射与目标继承集中在同一处
async function postTurn(req, res, { core, runId, checkRate }) {
  checkRate(req);
  const body = await readJsonBody(req);
  assertNoLegacyCollabInput(body);
  const origin = core.store.get(runId) || readSanitizedRun(core.store, runId);
  if (!origin) throw new HttpError(404, '找不到这次运行', 'run_missing');
  if (origin) assertProjectScope(core, origin.projectId, origin.cwd);
  // R5：切换工作目录后的追问按当前目录运行；旧轮次记录各自保留原 cwd。
  const wantedCwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : '';
  const hasWorkspace = typeof body.workspace === 'string';
  const hasProjectId = typeof body.projectId === 'string' && body.projectId.trim() !== '';
  const target = resolveRunTarget(core, {
    projectId: hasProjectId ? body.projectId.trim() : origin.projectId || undefined,
    cwd: wantedCwd || origin.cwd || undefined,
    workspace: hasWorkspace
      ? body.workspace
      : wantedCwd
        ? wantedCwd
        : typeof origin.workspace === 'string'
          ? origin.workspace
          : undefined,
  });
  const planBody = {
    prompt: body.prompt,
    harnessIds: Array.isArray(body.harnessIds)
      ? body.harnessIds.filter((id) => typeof id === 'string').slice(0, 8)
      : Array.isArray(origin.harnessIds)
        ? origin.harnessIds.filter((id) => typeof id === 'string').slice(0, 8)
        : [],
    cwd: target.runCwd,
    workspace: target.workspace,
    projectId: target.project?.id || '',
    mode: typeof body.mode === 'string' ? body.mode : origin.mode || '',
    rounds: body.rounds !== undefined ? body.rounds : origin.rounds,
    budget: body.budget && typeof body.budget === 'object' ? body.budget : null,
    materials: normalizeMaterials(body.materials),
    imports: Array.isArray(body.imports) ? body.imports : undefined,
    dependsOnRuns: Array.isArray(body.dependsOnRuns) ? body.dependsOnRuns : undefined,
    fullAccess: body.fullAccess === true,
  };
  const threadId = origin.threadId || origin.id;
  if (body.confirm !== true) {
    const created = await createLegacyTurnDraft(core, threadId, planBody);
    auditLegacyRunApi(core, 'legacy.run_turns_api', {
      planned: true,
      originRunId: runId,
      draftId: created.draft.id,
      threadId: created.thread?.id || threadId,
    });
    sendJson(
      res,
      202,
      {
        planned: true,
        confirmRequired: true,
        thread: created.thread,
        turn: created.turn,
        draft: created.draft,
        graphView: created.graphView,
        run: null,
        deprecated: DEPRECATED_BODY,
      },
      DEPRECATED_HEADERS,
    );
    return true;
  }
  const created = await createLegacyTurnDraft(core, threadId, planBody);
  const draft = core.drafts.get(created.draft.id);
  const result = await runDraft(core, draft.id, {
    confirmedRevision: draft.revision,
    confirm: true,
    fullAccess: body.fullAccess === true,
    acknowledgeFullAccess: body.acknowledgeFullAccess === true,
    ...(body.budget ? { budget: body.budget } : {}),
    ...(Array.isArray(body.imports) ? { imports: body.imports } : {}),
    ...(Array.isArray(body.dependsOnRuns) ? { dependsOnRuns: body.dependsOnRuns } : {}),
  });
  let prior = { turns: [] };
  try {
    prior = threadView(core, result.run.id, {
      upToTurn: Math.max(0, (Number(result.run.turn) || 1) - 1),
    });
  } catch {
    prior = { turns: [] };
  }
  console.log(
    `[icolink] 新运行 ${result.run.id} · ${result.run.mode} · 第 ${Number(result.run.turn) || 1} 轮对话 · 指令 ${String(result.run.prompt || '').length} 字`,
  );
  auditLegacyRunApi(core, 'legacy.run_turns_api', {
    planned: false,
    originRunId: runId,
    runId: result.run.id,
    draftId: draft.id,
  });
  sendJson(
    res,
    201,
    {
      run: result.run,
      turns: prior.turns,
      thread: result.thread,
      turn: result.turn,
      draft: result.draft,
      confirmation: result.confirmation,
      deprecated: DEPRECATED_BODY,
    },
    DEPRECATED_HEADERS,
  );
  return true;
}

function previewRefBudget(prompt) {
  const available = 18_000 - String(prompt || '').length - 320 - 64;
  return available >= 300 ? Math.min(THREAD_REF_LIMITS.maxRefSectionChars, available) : 0;
}

function refErrorMessage(code) {
  if (code === 'too_many') return `话题引用最多 ${THREAD_REF_LIMITS.maxRefs} 条`;
  if (code === 'sensitive_path') return '这类敏感文件禁止作为话题引用';
  if (code === 'invalid_path' || code === 'invalid_range') {
    return '文件引用必须是工作区内的相对路径（不能含 ..、绝对路径、盘符、UNC 或控制符）';
  }
  if (code === 'invalid_query') return '知识引用必须填写检索查询';
  if (code === 'invalid_kind') return '话题引用类型只支持 workspace-file 或 knowledge';
  return '话题引用格式不合法';
}

function previewRefs(core, latest, refs) {
  const resolved = resolveThreadRefs({
    refs,
    run: latest,
    knowledgeStore: core.knowledge || null,
    prompt: typeof latest?.prompt === 'string' ? latest.prompt : '',
    maxSectionChars: previewRefBudget(latest?.prompt),
  });
  return publicRefsResolution(resolved);
}

// P2-2 话题上下文管理：发送前查看哪些轮次被注入/截断/省略，并设置锁定轮次与固定约束。
function threadContextOf(core, runId) {
  const run = readSanitizedRun(core.store, runId);
  if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
  const threadId = run.threadId || run.id;
  const found = typeof core.store.runsOfThread === 'function' ? core.store.runsOfThread(threadId) : [];
  const list = Array.isArray(found) ? [...found] : [];
  if (!list.some((item) => item.id === run.id)) list.push(run);
  const settings = collectThreadSettings(list);
  const context = planThreadContext(list, { locks: settings.locks, pins: settings.pins });
  const latestTurn = list.reduce((max, item) => Math.max(max, turnOf(item)), 1);
  const sorted = [...list].sort((a, b) => {
    const diff = turnOf(a) - turnOf(b);
    return diff !== 0 ? diff : String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
  });
  const latest = sorted[sorted.length - 1] || run;
  const refs = settings.refs;
  return {
    threadId,
    latestTurn,
    locks: settings.locks,
    pins: settings.pins,
    refs,
    refsResolution: previewRefs(core, latest, refs),
    context,
    runs: list,
  };
}

function contextResponse(view) {
  return {
    threadId: view.threadId,
    latestTurn: view.latestTurn,
    locks: view.locks,
    pins: view.pins,
    refs: view.refs,
    refsResolution: view.refsResolution,
    context: view.context,
  };
}

function getContext(req, res, { core, runId }) {
  const origin = readSanitizedRun(core.store, runId) || core.store.get?.(runId);
  if (!origin) throw new HttpError(404, '找不到这次运行', 'run_missing');
  // 预览会同步读取引用文件与检索知识，必须和写入口保持同一项目范围校验。
  assertProjectScope(core, origin.projectId, origin.cwd);
  const view = threadContextOf(core, runId);
  sendJson(res, 200, contextResponse(view));
  return true;
}

// eslint-disable-next-line complexity -- 话题上下文读写校验与显式字段合并集中一处
async function postContext(req, res, { core, runId, checkRate }) {
  checkRate(req);
  const origin = readSanitizedRun(core.store, runId) || core.store.get?.(runId);
  if (!origin) throw new HttpError(404, '找不到这次运行', 'run_missing');
  assertProjectScope(core, origin.projectId, origin.cwd);
  const body = await readJsonBody(req);
  if (body?.locks !== undefined && !Array.isArray(body.locks)) {
    throw new HttpError(400, 'locks 必须是轮次数组', 'thread_context_invalid');
  }
  if (body?.pins !== undefined && !Array.isArray(body.pins)) {
    throw new HttpError(400, 'pins 必须是文本数组', 'thread_context_invalid');
  }
  if (body?.refs !== undefined && !Array.isArray(body.refs)) {
    throw new HttpError(400, 'refs 必须是引用数组', 'thread_context_invalid');
  }
  const view = threadContextOf(core, runId);
  const existingTurns = new Set(threadTurnNumbers(view.runs));
  const askedLocks = sanitizeThreadLocks(body?.locks);
  const missing = askedLocks.filter((turn) => !existingTurns.has(turn));
  if (missing.length) {
    throw new HttpError(
      400,
      `这个话题里没有第 ${missing.join('、')} 轮，无法锁定`,
      'thread_lock_turn_missing',
    );
  }
  // 只改请求里明确给出的字段：只提交锁定轮次时不能把固定约束/引用清空，反之亦然。
  const locks = body?.locks === undefined ? view.locks : sanitizeThreadLocks(body.locks);
  const pins = body?.pins === undefined ? view.pins : sanitizeThreadPins(body.pins);
  let refs = view.refs;
  if (body?.refs !== undefined) {
    const inspected = inspectThreadRefs(body.refs);
    if (inspected.errors.length) {
      throw new HttpError(400, refErrorMessage(inspected.errors[0].code), 'thread_ref_invalid');
    }
    // 只校验本次新加的引用：已保存的引用即使后来文件被删/失效，也不能挡住
    // 用户保存锁定轮次、固定约束或移除其他引用（预览会如实标 skipped）。
    const keyOf = (ref) =>
      ref.kind === 'workspace-file'
        ? `file:${ref.path}`
        : `knowledge:${ref.query}|${ref.type || ''}|${ref.stage || ''}|${ref.verification || ''}`;
    const existingKeys = new Set((view.refs || []).map(keyOf));
    for (const ref of inspected.refs) {
      if (ref.kind !== 'workspace-file' || existingKeys.has(keyOf(ref))) continue;
      const check = checkWorkspaceFileRef(ref.path, { cwd: origin.cwd });
      if (!check.ok) throw new HttpError(400, check.reason, 'thread_ref_invalid');
    }
    refs = inspected.refs;
  }
  const sorted = [...view.runs].sort((a, b) => {
    const diff = turnOf(a) - turnOf(b);
    return diff !== 0 ? diff : String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
  });
  const latest = sorted[sorted.length - 1];
  if (typeof core.store.setThreadContext === 'function') {
    const saved = core.store.setThreadContext(latest.id, { locks, pins, refs });
    if (!saved?.ok) {
      throw new HttpError(500, '话题上下文写入失败，请检查数据目录是否可写', 'thread_context_save_failed');
    }
  } else {
    for (const item of sorted) {
      if (item.id === latest.id) {
        core.store.updateRun(item.id, { threadLocks: locks, threadPins: pins, threadRefs: refs });
      } else if (
        (Array.isArray(item.threadLocks) && item.threadLocks.length) ||
        (Array.isArray(item.threadPins) && item.threadPins.length) ||
        (Array.isArray(item.threadRefs) && item.threadRefs.length)
      ) {
        core.store.updateRun(item.id, { threadLocks: [], threadPins: [], threadRefs: [] });
      }
    }
  }
  const next = threadContextOf(core, latest.id);
  sendJson(res, 200, contextResponse(next));
  return true;
}

// eslint-disable-next-line complexity -- 分叉参数校验与默认值归一集中在此
async function postFork(req, res, { core, runId, checkRate }) {
  checkRate(req);
  const body = await readJsonBody(req);
  const turn = Number(body?.turn);
  if (!Number.isInteger(turn) || turn < 1 || turn > 9999) {
    throw new HttpError(400, '要分叉的轮次不合法', 'fork_turn_invalid');
  }
  if (body?.prompt !== undefined && typeof body.prompt !== 'string') {
    throw new HttpError(400, '改写后的指令必须是文本', 'fork_prompt_invalid');
  }
  const origin = core.store.get(runId) || readSanitizedRun(core.store, runId);
  if (!origin) throw new HttpError(404, '找不到这次运行', 'run_missing');
  assertProjectScope(core, origin.projectId, origin.cwd);
  if (typeof core.orchestrator?.forkThread !== 'function') {
    throw new HttpError(500, '当前服务不支持从指定轮次分叉', 'fork_unavailable');
  }
  const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
  const run = await core.orchestrator.forkThread(runId, {
    turn,
    ...(prompt ? { prompt } : {}),
    harnessIds: Array.isArray(body?.harnessIds)
      ? body.harnessIds.filter((id) => typeof id === 'string').slice(0, 8)
      : undefined,
    mode: typeof body?.mode === 'string' ? body.mode : undefined,
    rounds: body?.rounds,
    synthesize: body?.synthesize,
    synthesizerId: body?.synthesizerId !== undefined ? stringOf(body.synthesizerId) : undefined,
    fullAccess: body?.fullAccess === true,
    acknowledgeFullAccess: body?.acknowledgeFullAccess === true,
    ...(body?.relaySegments !== undefined ? { relaySegments: body.relaySegments } : {}),
    ...(body?.roundtableRoles !== undefined ? { roundtableRoles: body.roundtableRoles } : {}),
    ...(body?.inheritRefs === false ? { inheritRefs: false } : {}),
  });
  sendJson(res, 201, { run: publicRun(run), fork: run.forkedFrom || null });
  return true;
}

// ── 派生运行：另起一支 / 续跑 / 重试 / 重跑节点 ───────────────

// 分支（P-303）：改指令 / 执行者 / 模式 / 轮数，另起一支；原运行只读。
async function postBranch(req, res, { core, params }) {
  const body = await readJsonBody(req);
  // 分支可以换 cwd，但不能换到项目范围之外；归档项目也不能借分支继续跑。
  const parent = core.store.get(params[0]);
  if (parent) assertProjectScope(core, parent.projectId, body.cwd || parent.cwd);
  const run = await core.orchestrator.branchRun(params[0], {
    prompt: stringOf(body?.prompt),
    harnessIds: Array.isArray(body?.harnessIds)
      ? body.harnessIds.filter((id) => typeof id === 'string').slice(0, 8)
      : [],
    mode: stringOf(body?.mode),
    rounds: body?.rounds,
    cwd: stringOf(body?.cwd),
    note: stringOf(body?.note),
    ...(body?.relaySegments !== undefined ? { relaySegments: body.relaySegments } : {}),
    ...(body?.roundtableRoles !== undefined ? { roundtableRoles: body.roundtableRoles } : {}),
  });
  sendJson(res, 201, { run: publicRun(run) });
  return true;
}

// 续跑（P-302）：只重跑没完成的任务，已完成成果以材料引用注入。
// 单独一条路由：它的语义是「从历史继续」，不是「再发一次指令」。
async function postResume(req, res, { core, params }) {
  const body = await readJsonBody(req);
  // 续跑沿用父运行的 cwd：项目范围后来被收窄时，旧目录可能已经不在范围内。
  const parent = core.store.get(params[0]);
  if (parent) assertProjectScope(core, parent.projectId, parent.cwd);
  const run = await core.orchestrator.resumeRun(params[0], {
    harnessIds: Array.isArray(body?.harnessIds)
      ? body.harnessIds.filter((id) => typeof id === 'string').slice(0, 8)
      : [],
    note: stringOf(body?.note),
  });
  sendJson(res, 201, { run: publicRun(run) });
  return true;
}

// 人工接管（O-206）：对失败任务另起一次单任务运行。
async function postRetry(req, res, { core, params }) {
  const body = await readJsonBody(req);
  const original = core.store.get(params[0]);
  if (original) assertProjectScope(core, original.projectId, original.cwd);
  const run = await core.orchestrator.retryTask(params[0], params[1], {
    note: stringOf(body?.note),
    harnessId: stringOf(body?.harnessId),
    fullAccess: body?.fullAccess === true,
    acknowledgeFullAccess: body?.acknowledgeFullAccess === true,
  });
  sendJson(res, 201, { run: publicRun(run) });
  return true;
}

// 重跑指定节点（A-404 第 13 条）：节点与它的下游一起重跑，上游成果复用。
async function postRerun(req, res, { core, params }) {
  const body = await readJsonBody(req);
  const original = core.store.get(params[0]);
  if (original) assertProjectScope(core, original.projectId, original.cwd);
  const run = await core.orchestrator.rerunTask(params[0], params[1], {
    note: stringOf(body?.note),
    harnessIds: Array.isArray(body?.harnessIds)
      ? body.harnessIds.filter((id) => typeof id === 'string').slice(0, 8)
      : [],
  });
  sendJson(res, 201, { run: publicRun(run) });
  return true;
}

// ── 单次运行的资源（runId + action） ─────────────────────────

// 时间线向前翻页（U02）：快照只带最近 24 条，更早的按 seq 游标取。
// C3：默认 source=auto 合并磁盘事件与内存当前 200 条；无磁盘文件时响应与旧版一致。
function getEvents(req, res, { core, runId, url }) {
  const run = readSanitizedRun(core.store, runId);
  if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
  const rawLimit = Number(url.searchParams.get('limit') ?? 50);
  const limit = Number.isFinite(rawLimit) ? Math.min(MAX_EVENTS, Math.max(1, Math.floor(rawLimit))) : 50;
  const beforeRaw = url.searchParams.get('before');
  const before = beforeRaw == null ? null : Number(beforeRaw);
  if (beforeRaw != null && !Number.isFinite(before)) {
    throw new HttpError(400, 'before 必须是事件序号', 'bad_cursor');
  }
  const sourceRaw = url.searchParams.get('source');
  const source = sourceRaw == null || sourceRaw === '' ? 'auto' : sourceRaw;
  if (!['auto', 'memory', 'disk'].includes(source)) {
    throw new HttpError(400, 'source 只能是 auto、memory 或 disk', 'bad_source');
  }
  const all = (Array.isArray(run.events) ? run.events : []).map(publicEvent).filter(Boolean);
  const result = queryRunEvents({
    storage: core.store?.storage || null,
    runId,
    memoryEvents: all,
    before,
    limit,
    source,
  });
  const hasMore = result.hasMore;
  const page = result.events;
  sendJson(res, 200, {
    events: page,
    nextBefore: hasMore && page.length ? page[0].seq : null,
    kept: all.length,
    capped: all.length >= MAX_EVENTS,
    ...(result.meta || {}),
  });
  return true;
}

// C3：单 run 事件落盘开关。仅持有该 run 的 owner 进程可切换活跃 run；
// 终态离线 run 允许回填已有内存窗口并标记不再继续。关闭保留已有事件文件。
async function postEventsPersist(req, res, { core, runId }) {
  const body = await readJsonBody(req);
  if (typeof body?.enabled !== 'boolean') {
    throw new HttpError(400, 'enabled 必须是布尔值', 'events_persist_invalid');
  }
  const mem = core.store.get?.(runId) || null;
  const run = mem || readSanitizedRun(core.store, runId);
  if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
  if (!isTerminal(run.state) && (!mem || Number(mem.ownerPid) !== process.pid)) {
    throw new HttpError(
      409,
      '这次运行由另一个仍在运行的 icolink 进程持有，请在启动它的窗口操作',
      'run_owned_elsewhere',
    );
  }
  if (typeof core.store.setEventsPersist !== 'function') {
    throw new HttpError(500, '当前服务不支持事件落盘切换', 'events_persist_unavailable');
  }
  const result = core.store.setEventsPersist(runId, body.enabled);
  if (!result) throw new HttpError(404, '找不到这次运行', 'run_missing');
  const view = queryRunEvents({
    storage: core.store.storage || null,
    runId,
    memoryEvents: result.run.events,
    limit: 1,
    before: null,
    source: 'auto',
  });
  const spill = view.meta?.spill || {
    available: false,
    truncated: false,
    firstSeq: 0,
    lastSeq: 0,
    reason: core.store.lastEventSpillError ? 'write_failed' : 'missing',
  };
  sendJson(res, 200, {
    run: publicRun(result.run),
    enabled: result.enabled,
    continued: result.continued,
    persisted: view.meta?.persisted === true,
    spill,
  });
  return true;
}

// 统一 GraphView（批次 1a）：只读投影，无正文、无绝对路径、有界。
function getGraph(req, res, { core, runId, url, checkReadRate }) {
  checkReadRate(req);
  const run = readSanitizedRun(core.store, runId);
  if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
  const asked = url?.searchParams?.get('projectId');
  if (asked !== null && asked !== undefined && asked !== '') {
    const projectId = String(asked).trim();
    if (!/^prj_[a-z0-9]{8,20}$/.test(projectId)) {
      throw new HttpError(400, '项目 id 不合法', 'project_id_invalid');
    }
    if (!run.projectId || run.projectId !== projectId) {
      throw new HttpError(403, '这次运行不属于该项目', 'project_scope_denied');
    }
  }
  let knowledge = null;
  try {
    knowledge =
      typeof core.orchestrator?.knowledgeOf === 'function' ? core.orchestrator.knowledgeOf(runId) : null;
  } catch {
    knowledge = null;
  }
  const graphView = boundGraphView(buildGraphView(run, { knowledge }));
  const etag = `"${graphView.revision}"`;
  if (String(req.headers?.['if-none-match'] || '') === etag) {
    res.writeHead(304, { ...SECURITY_HEADERS, ETag: etag, 'Cache-Control': 'no-store' });
    res.end();
    return true;
  }
  const body = JSON.stringify({ graphView });
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ETag: etag,
    'Cache-Control': 'no-store',
  });
  res.end(body);
  return true;
}

function getStream(req, res, { core, runId }) {
  const run = core.store.get(runId);
  if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders?.();

  let closed = false;
  let ping = null;
  let unsubscribe = () => {};
  let seq = 0;
  const threadId = typeof run.threadId === 'string' && run.threadId ? run.threadId : runId;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (ping) clearInterval(ping);
    unsubscribe();
  };
  const finish = () => {
    cleanup();
    try {
      res.end();
    } catch {
      /* 客户端已经断开 */
    }
  };
  // 统一 seq 包络（v2 增量和旧事件共用一条单调递增序号）。
  const envelope = (fields) => ({
    ...fields,
    v: 2,
    seq: (seq += 1),
    ts: new Date().toISOString(),
    threadId,
    runId,
  });
  const send = (event) => {
    if (closed) return;
    try {
      res.write(`${JSON.stringify(event)}\n`);
    } catch {
      cleanup();
      return;
    }
    // 运行收尾后主动结束这条响应：以前只发 end 不收连接，客户端会在收到
    // end 之后继续空等（清理逻辑也永远等不到 EOF），服务端还会每 15 秒
    // 往一条已结束的流里发 ping，连接与订阅一起泄漏。
    if (event.t === 'end') finish();
  };
  const readRaw = () => {
    try {
      return core.store.get?.(runId) || run;
    } catch {
      return run;
    }
  };
  const knowledgeOf = () => {
    try {
      return typeof core.orchestrator?.knowledgeOf === 'function'
        ? core.orchestrator.knowledgeOf(runId)
        : null;
    } catch {
      return null;
    }
  };
  const viewOf = (raw) => boundGraphView(buildGraphView(raw || run, { knowledge: knowledgeOf() }));
  const sendRun = (raw, kind) => {
    send(
      envelope({
        t: kind,
        type: kind === 'end' ? 'run.end' : 'run.snapshot',
        run: slimRunForStream(raw || run) || {},
      }),
    );
  };
  let currentView = viewOf(run);
  const sendGraphSnapshot = (view) => {
    send(envelope({ type: 'graph.snapshot', payload: { graphView: view } }));
  };
  const emitGraphDelta = (raw) => {
    const next = viewOf(raw);
    const delta = diffGraphViews(currentView, next);
    currentView = next;
    if (delta.structural) {
      sendGraphSnapshot(next);
      return;
    }
    if (!delta.nodes.length) return;
    // 单条事件最多带 12 个节点增量，超出或结构变化时改发整份 snapshot。
    if (delta.nodes.length > 12) {
      sendGraphSnapshot(next);
      return;
    }
    for (const node of delta.nodes) {
      send(
        envelope({
          type: 'graph.node',
          payload: { nodeId: node.id, node, revision: next.revision },
        }),
      );
    }
  };

  sendRun(run, 'run');
  sendGraphSnapshot(currentView);
  if (isTerminal(run.state)) {
    send(envelope({ t: 'end', type: 'run.end', run: slimRunForStream(run) || {} }));
    return true;
  }

  unsubscribe = core.store.subscribe(runId, (event) => {
    if (!event || typeof event !== 'object' || closed) return;
    if (event.t === 'run') {
      const raw = readRaw();
      sendRun(raw, 'run');
      emitGraphDelta(raw);
      return;
    }
    if (event.t === 'chunk') {
      const pieces = splitChunkText(String(event.d || ''), 8192);
      for (const piece of pieces) {
        send(envelope({ ...event, d: piece, type: 'step.delta' }));
      }
      return;
    }
    if (event.t === 'state') {
      send(envelope({ ...event, type: 'step.state' }));
      return;
    }
    if (event.t === 'end') {
      const raw = readRaw();
      emitGraphDelta(raw);
      sendRun(raw, 'end');
      return;
    }
    send(envelope({ ...event }));
  });
  ping = setInterval(() => send(envelope({ t: 'ping' })), 15_000);
  req.on('close', cleanup);
  res.on('close', cleanup);
  return true;
}

function postCancel(req, res, { core, runId }) {
  try {
    const run = core.orchestrator.cancel(runId);
    sendJson(res, 200, { run: publicRun(run) });
    return true;
  } catch (error) {
    // P1-2：另一个仍在运行的 icolink 进程持有这条运行时，通过本地取消通道
    // 写入标记（fail-closed：通道缺失/校验失败返回 409 + 明确原因）。
    if (error instanceof HttpError && error.code === 'run_owned_elsewhere') {
      const result = core.orchestrator.requestForeignCancel(runId);
      if (result?.requested === true) {
        sendJson(res, 202, {
          run: publicRun(result.run),
          cancelRequested: true,
          ownerPid: Number(result.ownerPid) || 0,
        });
        return true;
      }
      sendJson(res, 200, { run: publicRun(result.run), cancelledLocally: result?.cancelledLocally === true });
      return true;
    }
    throw error;
  }
}

// 预算用尽且策略是 ask 时，运行会挂起等这一个请求（O-210 第 8 条）。
// 只接受两种动作：给钱继续，或者承认停下。别的写法一律当参数错，
// 不能猜用户想干什么。
async function postBudget(req, res, { core, runId }) {
  const body = await readJsonBody(req);
  const decision = typeof body?.action === 'string' ? body.action.trim().toLowerCase() : '';
  if (decision === 'grant') {
    const result = core.orchestrator.grantBudget(runId, body?.limits || {});
    sendJson(res, 200, { run: publicRun(result.run), applied: result.applied });
    return true;
  }
  if (decision === 'deny' || decision === 'stop') {
    const result = core.orchestrator.denyBudget(runId, stringOf(body?.reason));
    sendJson(res, 200, { run: publicRun(result.run) });
    return true;
  }
  throw new HttpError(400, 'action 只能是 grant 或 deny', 'budget_action_invalid');
}

// 人工核验（O-209 第 11 条）：把 Agent 提交的「待验证 / 草稿」变成
// 可信结论，或者反过来标记争议。Agent 自己说了不算。
// eslint-disable-next-line complexity -- 裁决动作 + 审计字段组装集中一处。
async function postKnowledge(req, res, { core, runId }) {
  const body = await readJsonBody(req);
  const id = stringOf(body?.id);
  const action = stringOf(body?.action);
  const before = core.orchestrator.knowledgeOf?.(runId)?.entries?.find((item) => item.id === id) || null;
  const entry = core.orchestrator.reviewKnowledge(runId, {
    id,
    action,
    content: stringOf(body?.content),
    note: stringOf(body?.note),
  });
  // 人工裁决留痕：只记事件与状态迁移，不写条目正文或裁决备注原文。
  try {
    const run =
      core.store?.get?.(runId) ||
      (typeof core.store?.readSanitized === 'function' ? core.store.readSanitized(runId) : null);
    const scope = { runId };
    if (run?.projectId) scope.projectId = run.projectId;
    core.audit?.append?.({
      type: 'run',
      event: 'knowledge.review',
      scope,
      outcome: 'ok',
      actor: { kind: 'user' },
      detail: {
        entryId: entry.id,
        action,
        fromStatus: before?.status || '',
        toStatus: entry.status || '',
        fromVerification: before?.verification || '',
        toVerification: entry.verification || '',
        conflictState: entry.conflictState || 'none',
        hasNote: Boolean(stringOf(body?.note).trim()),
      },
    });
  } catch {
    /* 审计写入失败不推翻已经完成的人工裁决 */
  }
  sendJson(res, 200, { entry, knowledge: core.orchestrator.knowledgeOf(runId) });
  return true;
}

// C3 finding 生命周期：只读投影（来自 graph.reviews + findingDecisions，有界脱敏）。
function getFindings(req, res, { core, runId, checkReadRate }) {
  checkReadRate(req);
  const run = core.store?.get?.(runId) || readSanitizedRun(core.store, runId);
  if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
  assertProjectScope(core, run.projectId, run.cwd);
  const projection = projectRunFindings(run);
  sendJson(res, 200, {
    ...projection,
    checker: deriveRunCheckerMetrics(run),
  });
  return true;
}

// C3 人工 waive/accept-risk：不改写原 review 记录，只存运行级 findingDecisions 并写审计。
async function postFindings(req, res, { core, runId, checkRate }) {
  checkRate(req);
  const body = await readJsonBody(req);
  const existing = core.store?.get?.(runId) || readSanitizedRun(core.store, runId);
  if (!existing) throw new HttpError(404, '找不到这次运行', 'run_missing');
  assertProjectScope(core, existing.projectId, existing.cwd);
  const before = projectRunFindings(existing).findings.find(
    (item) => item.taskId === stringOf(body?.taskId).trim() && item.id === stringOf(body?.findingId).trim(),
  );
  const result = applyFindingDecision(existing, {
    taskId: stringOf(body?.taskId),
    findingId: stringOf(body?.findingId),
    action: body?.action,
    note: stringOf(body?.note),
  });
  if (!result.ok) throw new HttpError(result.status, result.message, result.code);
  const updated = core.store.updateRun(runId, { findingDecisions: result.decisions });
  if (!updated) throw new HttpError(404, '找不到这次运行', 'run_missing');
  // 批次 6A：人工决策也进入 run.events/时间线（只代码/ID，审计仍由下方 finding.decision 记一次）。
  if (typeof core.store.recordRunEvent === 'function') {
    core.store.recordRunEvent(runId, {
      kind: 'finding',
      code: 'review.finding',
      taskId: result.decision.taskId,
      findingId: result.decision.findingId,
      role: 'user',
      fromStatus: before?.status || '',
      status: result.decision.action,
      action: 'decision',
      origin: 'manual',
    });
  }
  // 审计只记事件与状态迁移，不写备注正文或 finding 描述。
  try {
    const scope = { runId };
    if (updated.projectId) scope.projectId = updated.projectId;
    core.audit?.append?.({
      type: 'run',
      event: 'finding.decision',
      scope,
      outcome: 'ok',
      actor: { kind: 'user' },
      detail: {
        taskId: result.decision.taskId,
        findingId: result.decision.findingId,
        action: result.decision.action,
        fromStatus: before?.status || '',
        toStatus: result.decision.action,
        hasNote: Boolean(stringOf(body?.note).trim()),
      },
    });
  } catch {
    /* 审计写入失败不推翻已经完成的人工裁决 */
  }
  const projection = projectRunFindings(updated);
  sendJson(res, 200, {
    run: publicRun(updated),
    findingDecision: result.decision,
    ...projection,
  });
  return true;
}

/**
 * 记录用户对运行结果的确认：accepted（接受）/ modified（修改后采用）/
 * rejected（拒绝）。统计按工作流与版本汇总这三种结果；没有记录就是未知，
 * 而不是默认「接受」。
 */
async function postDecision(req, res, { core, runId }) {
  const body = await readJsonBody(req);
  const asked = body?.decision ?? body?.result ?? body?.action;
  if (typeof asked !== 'string') {
    throw new HttpError(400, 'decision 只能是 accepted、modified 或 rejected', 'decision_invalid');
  }
  const decision = sanitizeUserDecision({
    decision: asked,
    at: new Date().toISOString(),
    note: typeof body?.note === 'string' ? body.note : '',
  });
  if (!decision) {
    throw new HttpError(400, 'decision 只能是 accepted、modified 或 rejected', 'decision_invalid');
  }
  const existing =
    core.store.get(runId) ||
    (typeof core.store.ensureRun === 'function' ? core.store.ensureRun(runId) : null) ||
    readSanitizedRun(core.store, runId);
  if (!existing) throw new HttpError(404, '找不到这次运行', 'run_missing');
  // P1-6：服务端与 UI 使用同一规则——只有已完成的正式运行（或正停在可选
  // 工作流决定闸门上的运行）可以记录确认；试运行与进行中的运行拒绝并给清晰文案。
  const allowed = canRecordDecision(existing);
  if (!allowed.ok) throw new HttpError(allowed.status, allowed.error, allowed.code);
  if (allowed.gated) {
    if (typeof core.orchestrator?.resolveDecisionGate !== 'function') {
      throw new HttpError(409, '这次运行正在等待决定，但当前服务无法提交决定', 'decision_gate_unavailable');
    }
    const finalRun = await core.orchestrator.resolveDecisionGate(runId, {
      decision: decision.decision,
      note: decision.note,
    });
    if (!finalRun) throw new HttpError(409, '决定闸门已经结束，请刷新运行状态', 'decision_gate_closed');
    sendJson(res, 200, { run: publicRun(finalRun) });
    return true;
  }
  const updated = core.store.updateRun(runId, { userDecision: decision });
  if (!updated) throw new HttpError(404, '找不到这次运行', 'run_missing');
  sendJson(res, 200, { run: publicRun(updated) });
  return true;
}

/**
 * P1-6：为标记「需修改」的正式运行发起返工。
 * 返工运行走同一话题的下一轮（继承工作目录/项目/工作流归属），并在父运行
 * 记下 reworkRunId，便于从两边追踪；同一条运行只允许发起一次返工。
 */
async function postRework(req, res, { core, runId, checkRate }) {
  checkRate(req);
  const body = await readJsonBody(req);
  const existing = core.store.get(runId) || readSanitizedRun(core.store, runId);
  if (!existing) throw new HttpError(404, '找不到这次运行', 'run_missing');
  if (existing.kind === 'trial') {
    throw new HttpError(409, '试运行不支持用户确认，也不计入正式统计。', 'decision_trial_not_allowed');
  }
  if (!isTerminal(existing.state)) {
    throw new HttpError(409, '运行还没结束，先完成当前运行再发起返工', 'rework_run_not_finished');
  }
  if (existing.reworkRunId) {
    throw new HttpError(409, '这次运行已经发起过返工', 'rework_exists');
  }
  if (existing.userDecision?.decision !== 'modified') {
    throw new HttpError(409, '只有标记为「需修改」的正式运行才能发起返工', 'rework_not_modified');
  }
  if (typeof core.orchestrator?.continueThread !== 'function') {
    throw new HttpError(500, '当前服务不支持从运行发起返工', 'rework_unavailable');
  }
  const note = String(existing.userDecision.note || '').trim();
  const asked = stringOf(body?.prompt).trim();
  const prompt = (
    asked || (note ? `请按以下修改意见返工：${note}` : '请根据上次结果重新修改并产出结论。')
  ).slice(0, 4000);
  const child = await core.orchestrator.continueThread(runId, { prompt });
  const parent = core.store.updateRun(runId, { reworkRunId: child.id }) || existing;
  sendJson(res, 201, { run: publicRun(child), parent: publicRun(parent) });
  return true;
}

/**
 * 把一次运行的任务图保存成模板（A-403 第 1 条）。
 * 读原始记录而不是 publicRun：publicRun 会把任务描述截到 200 字，
 * 保存下来的模板会丢掉真正的指令内容。
 */
function workflowDraft(raw, run, runId, body, graph) {
  const snapshot =
    raw.workflowSnapshot && typeof raw.workflowSnapshot === 'object' ? raw.workflowSnapshot : null;
  return {
    name: typeof body?.name === 'string' && body.name.trim() ? body.name : `运行 ${runId} 的流程`,
    // 空字符串是「用户清空了描述」，不能回落到指令首段。
    description:
      typeof body?.description === 'string' ? body.description : String(run.prompt || '').slice(0, 200),
    // 从工作流模板跑出来的运行存回模板时保留元数据；普通运行没有快照则用默认。
    ...(snapshot
      ? {
          domain: snapshot.domain,
          requiredCapabilities: snapshot.requiredCapabilities,
          expectedDeliverables: snapshot.expectedDeliverables,
          acceptanceCriteria: snapshot.acceptanceCriteria,
          riskLevel: snapshot.riskLevel,
          recommendedHarnesses: snapshot.recommendedHarnesses,
          reviewPolicy: snapshot.reviewPolicy,
        }
      : {}),
    params: body?.params,
    defaults: {
      harnesses: run.harnessIds,
      // 续跑的运行标的是 resume，模板里没有这个模式，按 lead 记录。
      mode: run.mode === 'resume' ? 'lead' : run.mode,
      rounds: run.rounds,
      synthesize: run.synthesize,
      timeoutSec: run.timeoutMs ? Math.round(run.timeoutMs / 1000) : 0,
      budget: run.budget ? { policy: run.budget.policy, limits: run.budget.limits } : null,
    },
    promptTemplate: typeof body?.promptTemplate === 'string' ? body.promptTemplate : String(run.prompt || ''),
    graph: { tasks: graph.tasks },
  };
}

// 有设计图就用设计图：运行图是编译产物，验证/条件/文件节点在那里
// 已经变成了普通任务的字段，存回去会丢掉整张画布的结构。
function graphOf(raw) {
  const design = raw?.design;
  return design && Array.isArray(design.tasks) && design.tasks.length ? design : raw?.graph;
}

async function postWorkflow(req, res, { core, runId }) {
  const body = await readJsonBody(req);
  const run = core.store.get(runId);
  if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
  const raw = readSanitizedRun(core.store, runId) || run;
  const graph = graphOf(raw);
  if (!graph || !Array.isArray(graph.tasks) || !graph.tasks.length) {
    throw new HttpError(400, '这次运行没有任务图，无法保存为模板', 'run_without_graph');
  }
  const result = core.workflows.create(workflowDraft(raw, run, runId, body, graph), {
    harnessIds: knownHarnessIds(core),
  });
  if (!result.ok) throw new HttpError(400, result.error, result.code);
  sendJson(res, 201, { workflow: result.workflow });
  return true;
}

// 续跑预演：只算不跑。用户先看到「复用几个、重跑几个」再决定。
async function getResumePlan(req, res, { core, runId }) {
  sendJson(res, 200, { plan: await core.orchestrator.resumePlanOf(runId) });
  return true;
}

// P1-7：无任务图运行的失败步骤续跑预演与执行（原地合并回原运行）。
async function getStepResumePlan(req, res, { core, runId }) {
  sendJson(res, 200, { plan: await core.orchestrator.stepResumePlanOf(runId) });
  return true;
}

async function postStepResume(req, res, { core, runId, checkRate }) {
  checkRate(req);
  const body = await readJsonBody(req);
  const original = core.store.get(runId);
  if (original) assertProjectScope(core, original.projectId, original.cwd);
  const run = await core.orchestrator.rerunIncompleteSteps(runId, {
    note: stringOf(body?.note).slice(0, 2000),
    acknowledgeFullAccess: body?.acknowledgeFullAccess === true,
  });
  sendJson(res, 200, { run: publicRun(run) });
  return true;
}

// 按需登记：运行记录只保存路径，产物的大小/类型/哈希在打开面板时
// 才算并写进索引。大小与 mtime 没变过的文件不会重复哈希。
// skipped 要一起返回：面板必须能分清「没有产出」与「产出被移走了」。
async function getArtifacts(req, res, { core, runId }) {
  const run = core.store.get(runId);
  if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
  const indexed = await core.artifacts.indexRun(run);
  sendJson(res, 200, {
    artifacts: core.artifacts.list({ runId }),
    skipped: indexed.skipped,
  });
  return true;
}

// 结构化知识（O-209 / P1-1 / C1）。内存里没有时 orchestrator.knowledgeOf 会从
// 持久化存储读回；只有确实没有这一次的知识记录才返回 404。可选 kind/status/
// conflict 过滤只过滤返回条目并同步总数，不改变存储与权限边界。
function knowledgeCounts(entries) {
  let confirmed = 0;
  let disputed = 0;
  let openConflicts = 0;
  for (const entry of entries) {
    if (entry.stage === 'confirmed') confirmed += 1;
    if (entry.verification === 'disputed') disputed += 1;
    if (entry.conflictState === 'open') openConflicts += 1;
  }
  return { total: entries.length, confirmed, disputed, openConflicts };
}

function getKnowledge(req, res, { core, runId, url }) {
  const knowledge = core.orchestrator.knowledgeOf(runId);
  if (!knowledge) throw new HttpError(404, '这次运行没有知识记录', 'knowledge_missing');
  const filters = url ? parseKnowledgeEntryFilters(url) : { kind: '', status: '', conflict: '' };
  if (!filters.kind && !filters.status && !filters.conflict) {
    sendJson(res, 200, { knowledge });
    return true;
  }
  const entries = (Array.isArray(knowledge.entries) ? knowledge.entries : []).filter(
    (entry) =>
      (!filters.kind || entry.kind === filters.kind) &&
      (!filters.status || entry.status === filters.status) &&
      (!filters.conflict || entry.conflictState === filters.conflict),
  );
  sendJson(res, 200, {
    knowledge: {
      ...knowledge,
      entries,
      counts: { ...(knowledge.counts || {}), ...knowledgeCounts(entries) },
      filters,
    },
  });
  return true;
}

function getBoard(req, res, { core, runId }) {
  const snapshot = core.board ? core.board.snapshot(runId) : null;
  if (!snapshot) throw new HttpError(404, '这次运行没有黑板记录', 'board_missing');
  sendJson(res, 200, { board: snapshot });
  return true;
}

function getRun(req, res, { core, runId }) {
  const run = readSanitizedRun(core.store, runId);
  if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
  const outputs = {};
  const thinkingOutputs = {};
  const displayLengths = new Map();
  for (const step of Array.isArray(run.steps) ? run.steps : []) {
    // P1-7：被重跑替代的旧尝试只留在记录/raw 里，不再随对外快照回传输出。
    if (step.supersededBy) continue;
    // 旧记录里还可能留着 ```knowledge 提交块：展示快照统一去掉（新记录在
    // runner 展示过滤阶段就去掉了）；长度也按展示文本算，避免前端误判截断。
    const stripped = stripKnowledgeBlocks(String(step.output || ''));
    outputs[step.id] = redactBoundedText(stripped, 6000);
    displayLengths.set(step.id, stripped.length);
    thinkingOutputs[step.id] = redactBoundedText(String(step.thinking || ''), 6000);
  }
  const pub = publicRun(run);
  if (Array.isArray(pub?.steps)) {
    for (const step of pub.steps) {
      if (displayLengths.has(step.id)) step.outputLength = displayLengths.get(step.id);
    }
  }
  const threadTurns =
    typeof core.store.runsOfThread === 'function' ? core.store.runsOfThread(run.threadId || run.id) : [];
  const latestTurn = (threadTurns.length ? threadTurns : [run]).reduce((max, item) => {
    const turn = Number.isInteger(Number(item.turn)) && Number(item.turn) > 0 ? Number(item.turn) : 1;
    return Math.max(max, turn);
  }, 1);
  const budgetUsage = scopedBudgetView(core, {
    projectId: run.projectId || '',
    budgetProjectId: run.budget?.projectId || '',
    workspace: run.workspace || '',
    cwd: run.cwd || '',
  });
  sendJson(res, 200, {
    run: pub,
    // 话题实际最新轮次：打开的是旧轮次时界面仍按它提示「继续第 N 轮」。
    latestTurn,
    outputs,
    // 思考过程与正文分开回传，限制与 outputs 相同（前 6000 字）。
    thinkingOutputs,
    synthesisOutput: run.synthesis
      ? redactBoundedText(stripKnowledgeBlocks(String(run.synthesis.output || '')), 6000)
      : '',
    synthesisThinking: run.synthesis ? redactBoundedText(String(run.synthesis.thinking || ''), 6000) : '',
    // 排队实况是全局的，不属于某一次 run，所以单独挂一层而不是塞进 run。
    // 前端的「等待中 N」只数得到自己这次任务，看不到全局队伍有多长。
    queue: core.orchestrator.queueStats(),
    // 项目/工作区周月累计与周期剩余（P1-3 阶段 A1）；无账本时不出现。
    ...(budgetUsage ? { budgetUsage } : {}),
    // 真实 Harness 试运行（C-02）：附带预期交付物与实际产物的对比。
    ...(pub.kind === 'trial' ? { deliverables: compareRunDeliverables(run) } : {}),
  });
  return true;
}

// 会话归档（话题级）：已归档的会话从工作空间分组里移到「已归档」折叠区，
// 仍可打开查看与取消归档；与删除是两种独立操作。
function postArchiveRun(req, res, { core, runId }) {
  return readJsonBody(req).then((body) => {
    const archived = body?.archived !== false;
    const runs = core.store.setThreadArchived?.(runId, archived);
    if (!runs) throw new HttpError(404, '找不到这次会话', 'run_missing');
    sendJson(res, 200, { runs, archived });
    return true;
  });
}

// 删除会话（话题级）：把同一 threadId 的全部轮次从内存与磁盘一起删掉。
// 有轮次还在运行时整体拒绝——正在跑的会话不该凭空消失。
function deleteRun(req, res, { core, runId }) {
  const result = core.store.deleteThread?.(runId);
  if (!result) throw new HttpError(404, '找不到这次会话', 'run_missing');
  if (result.busy?.length) {
    throw new HttpError(409, '这个会话还在运行，先停止再删除', 'thread_running');
  }
  const removed = Array.isArray(result.removed) ? result.removed : [];
  // 清理随会话产生的附属数据：黑板输出、冻结工作空间、产物索引与进程内知识空间。
  // 各自独立兜底：一个清不掉不能跳过其余，也不推翻已经完成的删除。
  const cleanup = [
    ['board', (id) => core.board?.removeRun?.(id)],
    ['workspace', (id) => core.workspaces?.remove?.(id)],
    ['artifacts', (id) => core.artifacts?.forgetRun?.(id)],
    ['memory', (id) => core.orchestrator?.forgetRun?.(id)],
    ['knowledge', (id) => core.knowledge?.removeRun?.(id)],
    ['events', (id) => core.store?.storage?.removeEvents?.(id)],
  ];
  const cleanupFailed = [];
  for (const id of removed) {
    for (const [part, run] of cleanup) {
      try {
        if (run(id) === false) cleanupFailed.push({ id, part });
      } catch {
        cleanupFailed.push({ id, part });
      }
    }
  }
  const failed = Array.isArray(result.failed) ? result.failed : [];
  sendJson(res, 200, {
    ok: failed.length === 0 && cleanupFailed.length === 0,
    removed,
    failed,
    cleanupFailed,
  });
  return true;
}

function postApprovalDecision(decision) {
  return async function handleApprovalDecision(req, res, { core, runId, nodeId, checkRate }) {
    checkRate(req);
    const body = await readJsonBody(req);
    if (body?.note !== undefined && typeof body.note !== 'string') {
      throw new HttpError(400, '备注必须是字符串', 'approval_note_invalid');
    }
    const note = typeof body?.note === 'string' ? body.note.trim() : '';
    if (note.length > 200) throw new HttpError(400, '备注不能超过 200 字', 'approval_note_invalid');
    const run = core.store?.get?.(runId);
    if (run) assertProjectScope(core, run.projectId, run.cwd);
    if (typeof core.orchestrator?.resolveApproval !== 'function') {
      throw new HttpError(409, '当前服务不支持人工确认', 'approval_runtime_unavailable');
    }
    const result = core.orchestrator.resolveApproval(runId, nodeId, decision, note);
    sendJson(res, 200, {
      ok: true,
      reused: result.reused === true,
      approval: result.approval,
      run: publicRun(result.run),
    });
    return true;
  };
}

const postNodeApprove = postApprovalDecision('approve');
const postNodeReject = postApprovalDecision('reject');

function getApprovals(req, res, { core, runId, checkReadRate }) {
  checkReadRate(req);
  const run = core.store?.get?.(runId);
  if (run) assertProjectScope(core, run.projectId, run.cwd);
  if (typeof core.orchestrator?.listApprovals !== 'function') {
    throw new HttpError(409, '当前服务不支持人工确认', 'approval_runtime_unavailable');
  }
  const approvals = core.orchestrator.listApprovals(runId);
  sendJson(res, 200, { approvals });
  return true;
}

async function postAskUserAnswer(req, res, { core, runId, nodeId, checkRate }) {
  checkRate(req);
  const body = await readJsonBody(req);
  const run = core.store?.get?.(runId);
  if (run) assertProjectScope(core, run.projectId, run.cwd);
  if (typeof core.orchestrator?.resolveAskUser !== 'function') {
    throw new HttpError(409, '当前服务不支持向你提问', 'ask_user_runtime_unavailable');
  }
  const result = core.orchestrator.resolveAskUser(runId, nodeId, body);
  sendJson(res, 200, {
    ok: true,
    reused: result.reused === true,
    askUser: result.askUser,
    run: publicRun(result.run),
  });
  return true;
}

// H2：运行中追问/断点续规划。运行未终态时先安全收尾当前步骤再生成续规划草稿；
// 运行已终态时自动退回普通同话题下一轮。确认仍走 /api/drafts/:id/run，不在这里创建 run。
async function postFollowup(req, res, { core, runId, checkRate }) {
  checkRate(req);
  const body = await readJsonBody(req);
  const run = core.store?.get?.(runId) || readSanitizedRun(core.store, runId);
  if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
  assertProjectScope(core, run.projectId, run.cwd);
  const headerKey =
    typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'].trim() : '';
  const result = await followupRun(core, runId, body, { idempotencyKey: headerKey });
  sendJson(res, result.reused ? 200 : 201, result);
  return true;
}

function getFollowup(req, res, { core, runId, checkReadRate }) {
  checkReadRate(req);
  const run = core.store?.get?.(runId) || readSanitizedRun(core.store, runId);
  if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
  assertProjectScope(core, run.projectId, run.cwd);
  sendJson(res, 200, getFollowupState(core, runId));
  return true;
}

// 批次 6B：受控插话（next-step 模式）。排队只改 run.steerLog，不打断在飞步骤；
// 权限/所有权校验在 orchestrator.queueSteer 内与 cancel/节点操作保持同一口径。
async function postSteer(req, res, { core, runId, checkRate }) {
  checkRate(req);
  const run = core.store?.get?.(runId) || readSanitizedRun(core.store, runId);
  if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
  assertProjectScope(core, run.projectId, run.cwd);
  const body = await readJsonBody(req);
  const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const askedProject = typeof payload.projectId === 'string' ? payload.projectId.trim() : '';
  if (askedProject && askedProject !== (run.projectId || '')) {
    throw new HttpError(409, '插话必须留在原来的项目里', 'steer_project_mismatch');
  }
  if (typeof core.orchestrator?.queueSteer !== 'function') {
    throw new HttpError(409, '当前服务不支持受控插话', 'steer_unavailable');
  }
  const result = core.orchestrator.queueSteer(runId, {
    text: payload.text,
    target: payload.target,
    mode: payload.mode,
  });
  sendJson(res, 201, {
    ok: true,
    run: publicRun(result.run),
    steer: result.steer,
    steerLog: result.steerLog,
  });
  return true;
}

// Phase 4 / 运行中改派：只改未启动节点（PENDING/QUEUED）；最终校验在 orchestrator.reassignNode，
// 与 CLI/MCP 共用同一口径（所有权、参与者名单、审计 node.reassigned）。
async function postNodeReassign(req, res, { core, runId, nodeId, checkRate }) {
  checkRate(req);
  const run = core.store?.get?.(runId) || readSanitizedRun(core.store, runId);
  if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
  assertProjectScope(core, run.projectId, run.cwd);
  const body = await readJsonBody(req);
  const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const askedProject = typeof payload.projectId === 'string' ? payload.projectId.trim() : '';
  if (askedProject && askedProject !== (run.projectId || '')) {
    throw new HttpError(409, '改派必须留在原来的项目里', 'reassign_project_mismatch');
  }
  const harnessId = typeof payload.harnessId === 'string' ? payload.harnessId.trim().slice(0, 40) : '';
  if (!harnessId) throw new HttpError(400, '必须指定执行者', 'harness_required');
  if (typeof core.orchestrator?.reassignNode !== 'function') {
    throw new HttpError(409, '当前服务不支持节点改派', 'node_reassign_unavailable');
  }
  const result = core.orchestrator.reassignNode(
    runId,
    nodeId,
    harnessId,
    typeof payload.note === 'string' ? payload.note : '',
  );
  sendJson(res, 200, {
    ok: true,
    run: publicRun(result.run),
    nodeId: result.nodeId,
    harnessId: result.harnessId,
  });
  return true;
}

function getSteer(req, res, { core, runId, checkReadRate }) {
  checkReadRate(req);
  const run = core.store?.get?.(runId) || readSanitizedRun(core.store, runId);
  if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
  assertProjectScope(core, run.projectId, run.cwd);
  const entries = sanitizeSteerLog(run.steerLog);
  sendJson(res, 200, {
    runId: run.id,
    state: run.state,
    steerLog: entries,
    queued: entries.filter((item) => item.status === 'queued'),
    limits: { maxEntries: 20, maxTextChars: 2000 },
  });
  return true;
}

// 批次 6A：只读协作时间线（无正文/无绝对路径/分页有界，权限与速率限制复用只读路径）。
// eslint-disable-next-line complexity -- 参数校验/项目范围/分页分支集中一处便于核对顺序。
function getTimeline(req, res, { core, runId, url, checkReadRate }) {
  checkReadRate(req);
  const run = readSanitizedRun(core.store, runId);
  if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
  assertProjectScope(core, run.projectId, run.cwd);
  const askedProject = url?.searchParams?.get('projectId');
  if (askedProject !== null && askedProject !== undefined && askedProject !== '') {
    const projectId = String(askedProject).trim();
    if (!/^prj_[a-z0-9]{8,20}$/.test(projectId)) {
      throw new HttpError(400, '项目 id 不合法', 'project_id_invalid');
    }
    if (!run.projectId || run.projectId !== projectId) {
      throw new HttpError(403, '这次运行不属于该项目', 'project_scope_denied');
    }
  }
  const limitText = url?.searchParams?.get('limit');
  let limit = TIMELINE_LIMITS.defaultLimit;
  if (limitText !== null && limitText !== undefined && limitText !== '') {
    if (!/^\d+$/.test(limitText)) {
      throw new HttpError(400, 'limit 必须是 1 到 100 的整数', 'timeline_limit_invalid');
    }
    const parsed = Number(limitText);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > TIMELINE_LIMITS.maxLimit) {
      throw new HttpError(400, 'limit 必须是 1 到 100 的整数', 'timeline_limit_invalid');
    }
    limit = parsed;
  }
  const offsetText = url?.searchParams?.get('offset');
  let offset = 0;
  if (offsetText !== null && offsetText !== undefined && offsetText !== '') {
    if (!/^\d+$/.test(offsetText)) {
      throw new HttpError(400, 'offset 必须是非负整数', 'timeline_offset_invalid');
    }
    const parsed = Number(offsetText);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      throw new HttpError(400, 'offset 必须是非负整数', 'timeline_offset_invalid');
    }
    offset = parsed;
  }
  let knowledge = null;
  try {
    knowledge =
      typeof core.orchestrator?.knowledgeOf === 'function' ? core.orchestrator.knowledgeOf(runId) : null;
  } catch {
    knowledge = null;
  }
  const timeline = buildTimeline(run, { knowledge });
  const entries = timeline.entries.slice(offset, offset + limit);
  const hasMore = offset + entries.length < timeline.entries.length;
  sendJson(res, 200, {
    ...timeline,
    entries,
    page: {
      offset,
      limit,
      returned: entries.length,
      total: timeline.entries.length,
      hasMore,
      nextOffset: hasMore ? offset + entries.length : null,
    },
  });
  return true;
}

// 批次 7 / C2：合并冲突查看与人工决定。
// 可见信息只给相对路径、taskId、原因与哈希；不接受路径原文之外的任何写操作，
// 只有 accept-task 会在严格校验根内/无链接/哈希后原子写回。
function getConflicts(req, res, { core, runId, checkReadRate }) {
  checkReadRate(req);
  const run = core.store?.get?.(runId) || readSanitizedRun(core.store, runId);
  if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
  if (run) assertProjectScope(core, run.projectId, run.cwd);
  sendJson(res, 200, {
    workspaceIsolation: run.workspaceIsolation === 'task' ? 'task' : 'shared',
    mergeReport: run.mergeReport || null,
  });
  return true;
}

async function postConflictDecision(req, res, { core, runId, checkRate }) {
  checkRate(req);
  const body = await readJsonBody(req);
  const run = core.store?.get?.(runId) || readSanitizedRun(core.store, runId);
  if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
  assertProjectScope(core, run.projectId, run.cwd);
  if ((run.workspaceIsolation === 'task' ? 'task' : 'shared') !== 'task') {
    throw new HttpError(409, '这次运行没有启用工作区隔离', 'workspace_isolation_disabled');
  }
  const action = stringOf(body?.action).trim();
  if (!['keep-base', 'mark-resolved', 'accept-task'].includes(action)) {
    throw new HttpError(
      400,
      'action 只支持 keep-base / mark-resolved / accept-task',
      'conflict_action_invalid',
    );
  }
  const taskId = stringOf(body?.taskId).trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(taskId)) {
    throw new HttpError(400, '任务 id 不合法', 'conflict_task_invalid');
  }
  let rel = normalizeRelativePath(stringOf(body?.path));
  if (!rel) throw new HttpError(400, '冲突路径不合法', 'conflict_path_invalid');
  const note = typeof body?.note === 'string' ? redactBoundedText(body.note, 200) : '';
  const report = run.mergeReport;
  if (!report || !Array.isArray(report.conflicts) || !report.conflicts.length) {
    throw new HttpError(404, '这次运行没有合并冲突', 'conflict_missing');
  }
  const conflicts = report.conflicts.map((item) => ({ ...item }));
  const index = conflicts.findIndex((item) => item.taskId === taskId && pathKey(item.path) === pathKey(rel));
  if (index < 0) throw new HttpError(404, '找不到这条合并冲突', 'conflict_missing');
  if (conflicts[index].resolved === true) {
    throw new HttpError(409, '这条冲突已经处理过了', 'conflict_already_resolved');
  }
  const conflict = conflicts[index];
  // 以冲突记录里的规范相对路径为准（再经 normalize 复核）；请求体大小写不一致明确拒绝，
  // 避免大小写不敏感平台之外的误匹配，也避免把请求里的非规范写法写回/写审计。
  const canonicalPath = normalizeRelativePath(conflict.path);
  if (!canonicalPath || canonicalPath !== rel) {
    throw new HttpError(400, '冲突路径与记录不一致', 'conflict_path_invalid');
  }
  rel = canonicalPath;
  let applied = false;
  let appliedSha = '';
  if (action === 'accept-task') {
    try {
      const root = authorizeCwd(run.cwd, [run.cwd], { fullAccess: false }).real;
      const result = await applyAcceptTaskConflict({
        root,
        runId,
        taskId,
        path: rel,
        conflict,
      });
      applied = result.applied === true;
      appliedSha = result.sha256 || '';
    } catch (error) {
      const code = String(error?.code || '');
      if (code === 'unsafe_path' || code === 'unsafe_target' || code === 'conflict_unresolvable') {
        throw new HttpError(400, error.message || '冲突路径不合法', code || 'conflict_path_invalid');
      }
      if (
        code === 'conflict_source_missing' ||
        code === 'conflict_source_changed' ||
        code === 'target_changed'
      ) {
        throw new HttpError(409, error.message || '冲突状态已变化，请重新检查', code);
      }
      throw new HttpError(409, '采用任务侧结果失败，请检查工作区状态后重试', 'conflict_apply_failed');
    }
  }
  const at = new Date().toISOString();
  conflicts[index] = { ...conflict, resolved: true };
  const decisions = Array.isArray(report.decisions) ? [...report.decisions] : [];
  decisions.push({
    path: rel,
    taskId,
    action,
    note,
    at,
    ...(applied ? { applied: true, sha256: appliedSha } : {}),
  });
  const nextReport = {
    ...report,
    applied: Array.isArray(report.applied) ? report.applied : [],
    conflicts,
    decisions: decisions.slice(-100),
    needsHuman: conflicts.some((item) => item.resolved !== true),
  };
  // 同步任务图里该任务的冲突解决状态；只有「隔离冲突全部解决且任务已完成」才撤掉 needsHuman。
  const patch = { mergeReport: nextReport };
  if (run.graph && Array.isArray(run.graph.tasks)) {
    patch.graph = {
      ...run.graph,
      tasks: run.graph.tasks.map((task) => {
        if (!task || task.id !== taskId || !task.workspace) return task;
        const taskConflicts = (task.workspace.conflicts || []).map((item) =>
          pathKey(item.path) === pathKey(rel) ? { ...item, resolved: true } : item,
        );
        const allResolved = taskConflicts.every((item) => item.resolved === true);
        return {
          ...task,
          workspace: { ...task.workspace, conflicts: taskConflicts },
          needsHuman: allResolved && task.status === 'COMPLETED' ? false : task.needsHuman === true,
        };
      }),
    };
  }
  const updated = core.store.updateRun(runId, patch) || { ...run, ...patch };
  try {
    core.audit?.append?.({
      type: 'run',
      event: 'workspace.conflict_decision',
      scope: { runId, projectId: run.projectId || '' },
      outcome: 'ok',
      actor: { kind: 'user' },
      reason: action,
      detail: {
        taskId,
        path: rel,
        action,
        applied,
        hasNote: Boolean(note),
        ...(applied ? { sha256: appliedSha } : {}),
      },
    });
  } catch {
    /* 审计写入失败不推翻已记录的决定；测试另有审计用例 */
  }
  sendJson(res, 200, {
    decision: decisions[decisions.length - 1],
    mergeReport: updated.mergeReport || nextReport,
    run: publicRun(updated),
  });
  return true;
}

function getAskUsers(req, res, { core, runId, checkReadRate }) {
  checkReadRate(req);
  const run = core.store?.get?.(runId);
  if (run) assertProjectScope(core, run.projectId, run.cwd);
  if (typeof core.orchestrator?.listAskUsers !== 'function') {
    throw new HttpError(409, '当前服务不支持向你提问', 'ask_user_runtime_unavailable');
  }
  sendJson(res, 200, { askUsers: core.orchestrator.listAskUsers(runId) });
  return true;
}

// 动作 → 方法 → 处理函数。未列出的组合一律落到「不是本模块的路由」，
// 由 server 统一 404——不要在这里兜底，否则新增动作会被悄悄接住。
const RUN_ACTIONS = {
  '': { GET: getRun, DELETE: deleteRun },
  '/graph': { GET: getGraph },
  '/archive': { POST: postArchiveRun },
  '/events': { GET: getEvents },
  '/events/persist': { POST: postEventsPersist },
  '/stream': { GET: getStream },
  '/cancel': { POST: postCancel },
  '/budget': { POST: postBudget },
  '/knowledge': { GET: getKnowledge, POST: postKnowledge },
  '/findings': { GET: getFindings, POST: postFindings },
  '/conflicts': { GET: getConflicts, POST: postConflictDecision },
  '/timeline': { GET: getTimeline },
  '/workflow': { POST: postWorkflow },
  '/decision': { POST: postDecision },
  '/confirmation': { POST: postDecision },
  '/rework': { POST: postRework },
  '/resume-plan': { GET: getResumePlan },
  '/step-resume-plan': { GET: getStepResumePlan },
  '/step-resume': { POST: postStepResume },
  '/artifacts': { GET: getArtifacts },
  '/board': { GET: getBoard },
  '/thread': { GET: getThread },
  '/turns': { POST: postTurn },
  '/context': { GET: getContext, POST: postContext },
  '/fork': { POST: postFork },
};

function runResource(req, res, ctx) {
  const handler = RUN_ACTIONS[ctx.params[1] || '']?.[ctx.method];
  if (!handler) return false;
  return handler(req, res, { ...ctx, runId: ctx.params[0] });
}

const TABLE = [
  { method: 'POST', pattern: /^\/api\/run$/, handle: postRun },
  { method: 'POST', pattern: BRANCH_PATH, handle: postBranch },
  { method: 'POST', pattern: RESUME_PATH, handle: postResume },
  { method: 'POST', pattern: RETRY_PATH, handle: postRetry },
  { method: 'POST', pattern: RERUN_PATH, handle: postRerun },
  {
    method: 'POST',
    pattern: NODE_APPROVAL_PATH,
    handle: (req, res, ctx) => {
      const action = ctx.params[2];
      const handler = action === 'reject' ? postNodeReject : postNodeApprove;
      return handler(req, res, { ...ctx, runId: ctx.params[0], nodeId: ctx.params[1] });
    },
  },
  {
    pattern: APPROVALS_PATH,
    handle: (req, res, ctx) => {
      const runId = ctx.params[0];
      const nodeId = ctx.params[1] || '';
      const action = ctx.params[2] || '';
      if (nodeId && action) {
        // 写操作必须 POST：GET/HEAD 不得触发批准/拒绝（避免 CSRF/误触）。
        if (ctx.method !== 'POST') return false;
        const handler = action === 'reject' ? postNodeReject : postNodeApprove;
        return handler(req, res, { ...ctx, runId, nodeId });
      }
      if (!nodeId && !action && ctx.method === 'GET') {
        return getApprovals(req, res, { ...ctx, runId });
      }
      return false;
    },
  },
  {
    method: 'POST',
    pattern: ASK_USER_ANSWER_PATH,
    handle: (req, res, ctx) =>
      postAskUserAnswer(req, res, {
        ...ctx,
        runId: ctx.params[0],
        nodeId: ctx.params[1],
      }),
  },
  {
    method: 'POST',
    pattern: FOLLOWUP_PATH,
    handle: (req, res, ctx) => postFollowup(req, res, { ...ctx, runId: ctx.params[0] }),
  },
  {
    method: 'GET',
    pattern: FOLLOWUP_PATH,
    handle: (req, res, ctx) => getFollowup(req, res, { ...ctx, runId: ctx.params[0] }),
  },
  {
    method: 'POST',
    pattern: NODE_REASSIGN_PATH,
    handle: (req, res, ctx) =>
      postNodeReassign(req, res, {
        ...ctx,
        runId: ctx.params[0],
        nodeId: ctx.params[1],
      }),
  },
  {
    method: 'POST',
    pattern: STEER_PATH,
    handle: (req, res, ctx) => postSteer(req, res, { ...ctx, runId: ctx.params[0] }),
  },
  {
    method: 'GET',
    pattern: STEER_PATH,
    handle: (req, res, ctx) => getSteer(req, res, { ...ctx, runId: ctx.params[0] }),
  },
  {
    method: 'GET',
    pattern: ASK_USERS_PATH,
    handle: (req, res, ctx) => getAskUsers(req, res, { ...ctx, runId: ctx.params[0] }),
  },
  { pattern: RUN_PATH, handle: runResource },
];

export function createRunRoutes({ core }) {
  // 限频按来源地址分桶；窗口与上限与拆分前一致。
  const rateBuckets = new Map();
  function checkRate(req) {
    const key = req.socket.remoteAddress || 'local';
    const now = Date.now();
    if (rateBuckets.size > 64) {
      for (const [bucketKey, times] of rateBuckets) {
        if (!times.length || now - times[times.length - 1] >= RATE_WINDOW_MS) rateBuckets.delete(bucketKey);
      }
    }
    const bucket = (rateBuckets.get(key) || []).filter((time) => now - time < RATE_WINDOW_MS);
    if (bucket.length >= RATE_MAX_RUNS) {
      throw new HttpError(429, '请求过于频繁，请稍后再试', 'rate_limited');
    }
    bucket.push(now);
    rateBuckets.set(key, bucket);
  }
  // 只读 GraphView 单独限频：不和写操作共享桶，也不改变既有写限频。
  const readBuckets = new Map();
  function checkReadRate(req) {
    const key = req.socket.remoteAddress || 'local';
    const now = Date.now();
    if (readBuckets.size > 64) {
      for (const [bucketKey, times] of readBuckets) {
        if (!times.length || now - times[times.length - 1] >= RATE_WINDOW_MS) readBuckets.delete(bucketKey);
      }
    }
    const bucket = (readBuckets.get(key) || []).filter((time) => now - time < RATE_WINDOW_MS);
    if (bucket.length >= RATE_MAX_READS) {
      throw new HttpError(429, '请求过于频繁，请稍后再试', 'rate_limited');
    }
    bucket.push(now);
    readBuckets.set(key, bucket);
  }

  return async function handleRuns(req, res, ctx) {
    const scope = { ...ctx, core, checkRate, checkReadRate };
    for (const route of TABLE) {
      if (route.method && route.method !== ctx.method) continue;
      const match = route.pattern.exec(ctx.pathname);
      if (!match) continue;
      return route.handle(req, res, { ...scope, params: match.slice(1) });
    }
    return false;
  };
}
