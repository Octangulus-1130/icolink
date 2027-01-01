/* eslint-disable complexity, max-lines, max-lines-per-function -- 草稿/线程服务集中实现确认门、revision 与模板/自动化绑定，单入口顺序便于核对安全边界。 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { HttpError, isIsolatedSimpleCwd } from '../security.js';
import { classifyPromptComplexity, isSafeSimplePrompt } from '../planner/classify.js';
import { newId, nowIso, redact } from '../util.js';
import { cleanTitle, planContinuation, rosterFor } from '../followup/plan.js';
import { DraftStore, ThreadStore } from './store.js';
import { isTerminal } from '../status.js';
import { publicRun } from '../store.js';
import { templateFingerprint } from '../workflows/fingerprint.js';
import { buildGraphView, boundGraphView } from '../graph-view.js';
import { clampBudgetToCeiling } from '../budget.js';
import { planDraft, estimateFromNodes } from '../planner/index.js';
import { applyGraphOps, diffDrafts } from '../graph-patch/index.js';
import { compileNaturalPatch } from '../graph-patch/nl.js';
import { tryLlmPatch } from '../graph-patch/llm.js';
import { expandComposites, expandModuleCalls } from './expand.js';
import { DRAFT_ID_RE, normalizeDraft, newTurnId } from './schema.js';
import { publicDraft, publicThread, publicTurn, deriveDraftStatus, normalizeTurn } from './sanitize.js';
import { validateDraftGraph, validateDraftShape } from './validate.js';
import { compileDraft, draftGraphView } from './compile.js';
import { semanticHash, stableStringify } from './hash.js';
import { ensureThreadBus, slimDraftForEvent, slimRunForEvent } from './events.js';
import { resolveDraftTarget, normalizeMaterialsInput } from './target.js';

const RUN_RE = /^run_[A-Za-z0-9_-]{4,40}$/;
const IDEM_RE = /^[A-Za-z0-9_.:-]{8,128}$/;
const SIMPLE_READONLY_PREFIX =
  '你正在执行一个只读的简单问答任务：不要调用任何工具，不要读写文件，不要访问网络、桌面或执行命令，只根据常识直接回答下面的问题。\n\n';

function throwIfAborted(signal) {
  if (signal?.aborted) throw new HttpError(499, '已取消规划', 'planner_cancelled');
}

async function cleanupDraftAndThread(core, draftId, threadId = '') {
  if (draftId) {
    try {
      await core.drafts.withLock(() => {
        if (core.drafts.get(draftId)) {
          core.drafts.delete(draftId);
          core.drafts.save();
        }
      });
    } catch {
      /* 取消清理尽力而为 */
    }
  }
  if (threadId) {
    try {
      await core.threads.withLock(() => {
        if (core.threads.get(threadId)) {
          core.threads.delete(threadId);
          core.threads.save();
        }
      });
    } catch {
      /* ignore */
    }
  }
}

async function restoreAbandonedDraft(core, snapshot) {
  if (!snapshot || !snapshot.id) return;
  try {
    await core.drafts.withLock(() => {
      const current = core.drafts.get(snapshot.id);
      if (!current || !current.abandonedAt) return;
      current.abandonedAt = snapshot.abandonedAt ?? null;
      current.confirmedRevision = snapshot.confirmedRevision ?? null;
      current.confirmedHash = snapshot.confirmedHash ?? null;
      current.confirmedAt = snapshot.confirmedAt ?? null;
      current.confirmedBy = snapshot.confirmedBy ?? null;
      current.updatedAt = snapshot.updatedAt || current.updatedAt;
      core.drafts.put(current);
      core.drafts.save();
    });
  } catch {
    /* 取消清理尽力而为 */
  }
}

async function cleanupTurnDraft(
  core,
  threadId,
  draftId,
  turnId,
  prevActiveDraftId,
  prevLatestTurn,
  oldDraftSnapshot = null,
  oldTurnStatuses = null,
) {
  if (draftId) {
    try {
      await core.drafts.withLock(() => {
        if (core.drafts.get(draftId)) {
          core.drafts.delete(draftId);
          core.drafts.save();
        }
      });
    } catch {
      /* ignore */
    }
  }
  if (oldDraftSnapshot) await restoreAbandonedDraft(core, oldDraftSnapshot);
  if (threadId && (turnId || prevActiveDraftId !== undefined)) {
    try {
      await core.threads.withLock(() => {
        const fresh = core.threads.get(threadId);
        if (!fresh) return;
        if (turnId) fresh.turns = (fresh.turns || []).filter((t) => t.id !== turnId);
        if (Array.isArray(oldTurnStatuses) && oldTurnStatuses.length > 0) {
          const restoreStatus = new Map(oldTurnStatuses.map((t) => [t.id, t.status]));
          fresh.turns = fresh.turns.map((t) =>
            restoreStatus.has(t.id) ? { ...t, status: restoreStatus.get(t.id) } : t,
          );
        }
        fresh.activeDraftId = prevActiveDraftId || null;
        const prevNum = Number(prevLatestTurn);
        fresh.latestTurn =
          prevLatestTurn === undefined || prevLatestTurn === null || !Number.isFinite(prevNum)
            ? Math.max(1, fresh.turns.length || 1)
            : prevNum;
        fresh.turnCount = fresh.turns.length;
        fresh.updatedAt = nowIso();
        core.threads.put(fresh);
        core.threads.save();
      });
    } catch {
      /* ignore */
    }
  }
}

function cleanupSimpleDir(dir) {
  if (typeof dir !== 'string' || !dir) return;
  try {
    const resolved = path.resolve(dir);
    const tempRoot = path.resolve(os.tmpdir());
    const inside = resolved.toLowerCase().startsWith(`${tempRoot.toLowerCase()}${path.sep}`);
    if (!inside || !/^icolink-simple-[A-Za-z0-9_-]{4,}$/.test(path.basename(resolved))) return;
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* 临时目录清理尽力而为，不影响运行结果 */
  }
}

function scheduleSimpleDirCleanup(core, runId, dir) {
  if (!runId || !dir) return;
  const terminal = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);
  let done = false;
  let unsub = null;
  let timer = null;
  const finish = () => {
    if (done) return;
    done = true;
    if (unsub) {
      try {
        unsub();
      } catch {
        /* ignore */
      }
    }
    if (timer) clearInterval(timer);
    cleanupSimpleDir(dir);
  };
  const check = () => {
    try {
      const hasStore = typeof core?.store?.get === 'function';
      const run = hasStore ? core.store.get(runId) : null;
      if (hasStore && !run) finish();
      else if (run && terminal.has(String(run.state || ''))) finish();
    } catch {
      /* ignore */
    }
  };
  try {
    if (typeof core?.store?.onEvent === 'function') {
      unsub = core.store.onEvent((rid, event) => {
        if (rid !== runId) return;
        const state = event?.run?.state || event?.state || '';
        if (event?.t === 'end' || terminal.has(String(state))) finish();
      });
    }
  } catch {
    /* ignore */
  }
  timer = setInterval(check, 5000);
  timer.unref?.();
  check();
}

function makeSimpleIsolatedDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-simple-'));
  const real = fs.realpathSync.native(dir);
  if (!isIsolatedSimpleCwd(real)) {
    cleanupSimpleDir(dir);
    throw new Error('simple isolated cwd rejected');
  }
  return real;
}

/**
 * 真实装配由 createCore 注入 drafts/threads；测试/嵌入式 fake core 缺少时按数据目录惰性补齐。
 * 仍然走真实文件存储（锁/原子写/0600），不是内存旁路。
 */
export function ensureDraftStores(core) {
  if (!core || typeof core !== 'object') return core;
  if (core.drafts && core.threads) return core;
  let dir = '';
  try {
    if (typeof core.store?.file === 'string' && core.store.file) dir = path.dirname(core.store.file);
    else if (typeof core.workflows?.file === 'string' && core.workflows.file)
      dir = path.dirname(core.workflows.file);
    else if (typeof core.store?.storage?.indexFile === 'string' && core.store.storage.indexFile) {
      dir = path.dirname(core.store.storage.indexFile);
    }
  } catch {
    dir = '';
  }
  if (!dir) {
    try {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-lazy-'));
    } catch {
      dir = os.tmpdir();
    }
  }
  try {
    if (!core.drafts) {
      const store = new DraftStore(path.join(dir, 'drafts.json'));
      try {
        store.load();
      } catch {
        /* 损坏/不可用：后续操作会返回错误码 */
      }
      core.drafts = store;
    }
    if (!core.threads) {
      const store = new ThreadStore(path.join(dir, 'threads.json'));
      try {
        store.load();
      } catch {
        /* ignore */
      }
      core.threads = store;
    }
  } catch {
    /* 惰性装配失败时保留 undefined，由调用方 500 */
  }
  return core;
}

export function lookupRun(core, runId) {
  if (!RUN_RE.test(String(runId || ''))) return null;
  try {
    return (
      core?.store?.get?.(runId) ||
      core?.store?.ensureRun?.(runId) ||
      core?.store?.readSanitized?.(runId) ||
      null
    );
  } catch {
    return null;
  }
}

function isActiveRun(run) {
  return Boolean(run) && !isTerminal(run.state);
}

export function draftStatusFor(core, draft) {
  return deriveDraftStatus(draft, {
    runExists: (id) => Boolean(lookupRun(core, id)),
    runState: lookupRun(core, draft?.consumedByRunId)?.state || '',
  });
}

function audit(core, type, event, { draft, outcome = 'ok', detail = {}, actor = { kind: 'user' } } = {}) {
  try {
    if (typeof core?.audit?.append !== 'function') return;
    const d = draft || {};
    core.audit.append({
      type,
      event,
      actor,
      scope: {
        projectId: d.target?.projectId || '',
        ...(detail.runId ? { runId: detail.runId } : {}),
        source: type,
      },
      outcome,
      detail: {
        draftId: d.id || detail.draftId || '',
        threadId: d.threadId || detail.threadId || '',
        revision: d.revision ?? detail.revision ?? 0,
        hash: d.confirmedHash || detail.hash || '',
        ...detail,
      },
    });
  } catch {
    /* 审计失败不阻断主流程 */
  }
}

function publish(core, threadId, type, payload, extra = {}) {
  try {
    return ensureThreadBus(core).publish({ threadId, type, payload, ...extra });
  } catch {
    return null;
  }
}

function draftDetail(core, draft, { preview = false } = {}) {
  const pub = publicDraft(draft, { runExists: (id) => Boolean(lookupRun(core, id)) });
  const shape = validateDraftShape(draft);
  const avail = core?.config?.mergeHarnesses?.()
    ? core.config
        .mergeHarnesses()
        .map((x) => x.merged || x)
        .filter((m) => m.detected !== false && m.enabled !== false)
        .map((m) => m.id)
    : [];
  const graphCheck = validateDraftGraph(draft.graph.tasks, { harnessIds: avail });
  const validation = {
    ok: shape.ok && graphCheck.ok,
    problems: [...(shape.problems || []), ...(graphCheck.problems || [])].slice(0, 12),
  };
  const result = {
    draft: pub,
    graphView: draftGraphView(pub),
    validation,
  };
  if (preview) {
    const expanded = expandComposites(draft.graph.tasks, { harnessIds: avail, problems: [] });
    result.expanded = {
      tasks: expanded.tasks,
      aliases: expanded.aliases || {},
      count: expanded.tasks.filter((t) => t.kind === 'agent').length,
      problems: expanded.problems,
    };
  }
  return result;
}

function requireDraftRaw(core, id) {
  if (!DRAFT_ID_RE.test(String(id || ''))) throw new HttpError(404, '找不到这份草稿', 'draft_missing');
  const draft = core?.drafts?.get?.(id);
  if (!draft) throw new HttpError(404, '找不到这份草稿', 'draft_missing');
  return draft;
}

function appendHistoryMeta(draft, { at, source, summary, hash }) {
  const list = Array.isArray(draft.history) ? [...draft.history] : [];
  list.push({ revision: draft.revision, at, source, summary: String(summary || '').slice(0, 200), hash });
  return list.slice(-20);
}

function boundDraftHistory(core, draft, { source = 'planner', summary = '' } = {}) {
  try {
    const hash = semanticHash(draft);
    core.drafts.writeHistory(draft, { at: draft.updatedAt, source, summary, hash });
  } catch {
    /* 历史快照失败不阻断主流程 */
  }
}

function legacyModuleId(mode) {
  if (!mode) return '';
  const m = mode === 'discuss' ? 'roundtable' : mode;
  if (m === 'broadcast') return 'mod_broadcast';
  if (m === 'relay') return 'mod_relay';
  if (m === 'roundtable') return 'mod_panel_discuss';
  if (m === 'lead') return 'mod_plan_execute_summary';
  return '';
}

function legacyModuleParams(mode, harnessIds, rounds) {
  if (!mode) return {};
  const m = mode === 'discuss' ? 'roundtable' : mode;
  const ids = Array.isArray(harnessIds) ? harnessIds.filter((x) => typeof x === 'string') : [];
  if (m === 'relay') return { order: ids.map((harnessId) => ({ harnessId })) };
  if (m === 'roundtable') {
    return {
      ...(ids.length >= 2
        ? {
            participants: ids.map((harnessId, i) => ({
              harnessId,
              role: i === 0 ? 'proposer' : i === 1 ? 'red-team' : 'participant',
            })),
          }
        : {}),
      ...(rounds ? { maxRounds: Math.max(1, Math.min(5, Number(rounds) || 2)) } : {}),
    };
  }
  if (m === 'lead') return { executors: ids.slice(0, 6).map((harnessId) => ({ harnessId })) };
  if (m === 'broadcast') return {};
  return {};
}

/** G2.3：创建草稿/新一轮时唯一允许申请完全访问的入口；只能在全局允许且请求显式声明时生效。 */
function fullAccessRequested(core, body = {}, context = {}) {
  const wanted = body?.fullAccess === true || body?.permissions?.fullAccess === true;
  if (!wanted) return false;
  if (core?.config?.settings?.allowFullAccess !== true) {
    audit(core, 'draft', 'draft.full_access_rejected', {
      outcome: 'failed',
      detail: {
        code: 'full_access_disabled',
        stage: context.stage || 'plan',
        ...(context.threadId ? { threadId: context.threadId } : {}),
      },
    });
    throw new HttpError(
      403,
      '完全访问已在设置里关闭：先在设置里允许，再为单次任务开启',
      'full_access_disabled',
    );
  }
  return true;
}

async function buildDraftPlan(core, body, target, options = {}) {
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  if (!prompt) throw new HttpError(400, '请先写下你的需求', 'prompt_required');
  if (prompt.length > 8000) throw new HttpError(400, '需求原文最多 8000 字', 'prompt_too_long');
  // 批次 7：计划阶段也校验工作区隔离显式值（入口与确认运行口径一致）。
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
  const materials = normalizeMaterialsInput(body.materials);
  if (body.templateId) {
    const templateId = String(body.templateId);
    const template = core?.workflows?.get?.(templateId);
    if (!template) throw new HttpError(404, '找不到这个工作流模板', 'workflow_missing');
    if (body.templateVersion !== undefined && Number(body.templateVersion) !== Number(template.version)) {
      throw new HttpError(404, '模板版本不存在', 'workflow_version_missing');
    }
    const nodes = (template.graph?.tasks || []).map((t) => ({ ...t }));
    const now = nowIso();
    const overrideHarnessIds = Array.isArray(body.harnessIds)
      ? [
          ...new Set(
            body.harnessIds.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()),
          ),
        ].slice(0, 8)
      : [];
    if (overrideHarnessIds.length) {
      const merged = core?.config?.mergeHarnesses?.() || [];
      const known = new Map(
        merged.map((item) => {
          const m = item?.merged || item;
          return [m.id, m];
        }),
      );
      for (const id of overrideHarnessIds) {
        if (!known.has(id)) throw new HttpError(400, `无法识别的 Harness：${id}`, 'harness_unknown');
        if (known.get(id).detected === false)
          throw new HttpError(400, `这个 Harness 没有安装：${id}`, 'harness_missing');
      }
    }
    const draftDefaults = template.defaults ? { ...template.defaults } : {};
    if (overrideHarnessIds.length) draftDefaults.harnesses = overrideHarnessIds;
    if (body.workspaceIsolation !== undefined && body.workspaceIsolation !== null) {
      draftDefaults.workspaceIsolation = body.workspaceIsolation;
    }
    const draftRaw = normalizeDraft(
      {
        schema: 1,
        graphVersion: 1,
        source: 'template',
        title: (template.name || '模板计划').slice(0, 60),
        prompt,
        graph: { tasks: nodes },
        defaults: draftDefaults,
        params: template.params,
        promptTemplate: template.promptTemplate || '',
        rationale: {
          summary: `使用模板「${template.name || template.id}」生成的计划`,
          reasons: [{ code: 'file_scope', text: `模板：${template.name || template.id}` }],
          warnings: [],
          moduleId: '',
          modules: [],
          assignment: [],
          estimates: estimateFromNodes(nodes, { harnessIds: body.harnessIds || [] }),
        },
        planner: {
          mode: 'template',
          ruleId: null,
          moduleIds: [],
          harnessId: null,
          usage: null,
          durationMs: 0,
          fallback: null,
          plannedAt: now,
        },
        templateId: template.id,
        templateVersion: template.version,
        target: {
          projectId: target.projectId,
          cwd: target.cwd,
          workspace: target.workspace,
          imports: Array.isArray(body.imports) ? body.imports : [],
          dependsOnRuns: Array.isArray(body.dependsOnRuns) ? body.dependsOnRuns : [],
        },
        materials,
      },
      { now },
    );
    const check = validateDraftGraph(draftRaw.graph.tasks, {
      harnessIds: (core?.config?.mergeHarnesses?.() || []).map((x) => (x.merged || x).id),
    });
    if (!check.ok) {
      throw new HttpError(400, check.problems[0]?.message || '模板图不合法', check.code || 'draft_invalid', {
        problems: check.problems,
      });
    }
    return {
      ok: true,
      draft: draftRaw,
      plan: {
        mode: 'template',
        ruleId: null,
        moduleIds: [],
        complexity: { score: 0, level: 'simple', signals: ['template'] },
        rationale: draftRaw.rationale,
        estimates: draftRaw.rationale.estimates,
        warnings: [],
        problems: [],
        fallback: null,
        llm: null,
      },
    };
  }
  const settings = core?.config?.settings?.planner || {};
  let inspected = null;
  if (typeof core?.config?.listHarnessesAsync === 'function') {
    try {
      inspected = await core.config.listHarnessesAsync();
    } catch {
      inspected = null;
    }
  }
  const rosterSource =
    Array.isArray(inspected) && inspected.length
      ? inspected.map((m) => ({
          id: m.id,
          name: m.name || m.id,
          detected: m.detected !== false && m.enabled !== false,
        }))
      : (core?.config?.mergeHarnesses?.() || []).map((item) => {
          const m = item.merged || item;
          return { id: m.id, name: m.name || m.id, detected: m.detected !== false && m.enabled !== false };
        });
  const allowedSet = Array.isArray(options.allowedHarnessIds)
    ? new Set(options.allowedHarnessIds.filter((x) => typeof x === 'string'))
    : null;
  const roster = rosterSource.filter((item) => item.id && (!allowedSet || allowedSet.has(item.id)));
  const requestedHarnessIds = Array.isArray(body.harnessIds)
    ? body.harnessIds.filter((x) => typeof x === 'string' && (!allowedSet || allowedSet.has(x))).slice(0, 8)
    : [];
  const request = {
    prompt,
    threadId: null,
    history: [],
    harnessIds: requestedHarnessIds,
    roster,
    capabilityProfiles: core?.config?.capabilityProfiles?.() || {},
    scores: null,
    materials: materials.map((m) => ({ name: m.name, kind: m.kind, mediaCategory: m.mediaCategory })),
    target,
    constraints: {
      planMode: body.planMode,
      moduleId: body.moduleId,
      templateId: body.templateId,
      maxTasks: 32,
    },
    planMode: body.planMode,
    moduleId: body.moduleId || legacyModuleId(body.mode),
    paramsOverride:
      body.paramsOverride && typeof body.paramsOverride === 'object'
        ? body.paramsOverride
        : legacyModuleParams(body.mode, body.harnessIds, body.rounds),
    budget: body.budget && typeof body.budget === 'object' ? body.budget : null,
    settings: { planner: settings },
    now: nowIso(),
    llmCall: core?.__plannerLlmCall || null,
    signal: options.signal || null,
    deadlineAt:
      Date.now() +
      Math.max(
        3000,
        Math.min(120_000, Number(settings.llm?.totalTimeoutMs) || Number(settings.llm?.timeoutMs) || 75_000),
      ),
  };
  throwIfAborted(options.signal);
  if (body.autoSimple === true) {
    const classifierRequest = { ...request, classifierCall: core?.__plannerClassifierCall || null };
    request.classification = await classifyPromptComplexity(core, classifierRequest, {
      prompt,
      fullAccess: options.fullAccess === true,
      materials: request.materials,
      attachments: Array.isArray(body.attachments) && body.attachments.length > 0,
      multiTurn: options.multiTurn === true,
    });
    throwIfAborted(options.signal);
    if (request.classification?.source === 'cancelled' || request.classification?.code === 'cancelled') {
      throw new HttpError(499, '已取消规划', 'planner_cancelled');
    }
    request.complexityOverride = request.classification;
  }
  const planned = await planDraft(core, request);
  throwIfAborted(options.signal);
  planned.classification = request.classification || null;
  const targetFound = planned.draft.target || {};
  targetFound.projectId = target.projectId;
  targetFound.cwd = target.cwd;
  targetFound.workspace = target.workspace;
  targetFound.imports = Array.isArray(body.imports) ? body.imports : [];
  targetFound.dependsOnRuns = Array.isArray(body.dependsOnRuns) ? body.dependsOnRuns : [];
  planned.draft.target = targetFound;
  planned.draft.materials = materials;
  if (body.workspaceIsolation !== undefined && body.workspaceIsolation !== null) {
    planned.draft.defaults = {
      ...(planned.draft.defaults || {}),
      workspaceIsolation: body.workspaceIsolation,
    };
  }
  return planned;
}

/** G3.3 / G4.2：简单任务在主界面显式请求自动运行时，创建完最小草稿后立刻走确认门启动。 */
async function maybeAutoRunSimple(
  core,
  result,
  planned,
  { body, fullAccess, multiTurn = false, signal = null },
) {
  throwIfAborted(signal);
  const settings = core?.config?.settings || {};
  const classification = planned?.classification || null;
  const materials = Array.isArray(planned?.draft?.materials) ? planned.draft.materials : [];
  const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : '';
  const eligible =
    body?.autoSimple === true &&
    settings.simpleAutoRun !== false &&
    classification?.level === 'simple' &&
    classification?.source !== 'guard' &&
    classification?.code !== 'cancelled' &&
    planned?.plan?.complexity?.level === 'simple' &&
    fullAccess !== true &&
    body?.fullAccess !== true &&
    body?.permissions?.fullAccess !== true &&
    multiTurn !== true &&
    isSafeSimplePrompt(prompt) &&
    materials.length === 0 &&
    !(Array.isArray(body?.materials) && body.materials.length > 0) &&
    !(Array.isArray(body?.attachments) && body.attachments.length > 0);
  if (!eligible) return { result, autoRun: null };
  throwIfAborted(signal);
  const draftId = result?.draft?.id;
  const draft = draftId ? core.drafts.get(draftId) : null;
  if (!draft) return { result, autoRun: null };
  const autoMeta = {
    reason: 'simple',
    source: classification.source || 'llm',
    model: classification.model || classification.harnessId || '',
    readonly: true,
  };
  let isolatedDir = '';
  try {
    isolatedDir = makeSimpleIsolatedDir();
  } catch {
    audit(core, 'draft', 'draft.auto_run', {
      draft,
      outcome: 'failed',
      detail: {
        started: false,
        code: 'simple_isolation_failed',
        reason: autoMeta.reason,
        source: autoMeta.source,
        turn: draft.turn || 1,
      },
    });
    return {
      result: {
        ...result,
        autoRun: {
          attempted: true,
          started: false,
          reason: autoMeta.reason,
          source: autoMeta.source,
          model: autoMeta.model,
          code: 'simple_isolation_failed',
          message: '没有创建安全的只读运行环境，请点「确认并运行」手动确认。',
        },
      },
      autoRun: { started: false, code: 'simple_isolation_failed' },
    };
  }
  autoMeta.isolatedCwd = isolatedDir;
  try {
    throwIfAborted(signal);
    const runResult = await runDraft(
      core,
      draftId,
      { confirmedRevision: draft.revision, confirm: true },
      { idempotencyKey: `auto_${draftId}`, autoRun: autoMeta },
    );
    const runId = runResult?.run?.id || '';
    if (!runId) cleanupSimpleDir(isolatedDir);
    audit(core, 'draft', 'draft.auto_run', {
      draft: core.drafts.get(draftId),
      detail: {
        started: true,
        runId,
        reason: autoMeta.reason,
        source: autoMeta.source,
        model: autoMeta.model,
        readonly: true,
        turn: draft.turn || 1,
      },
    });
    return {
      result: {
        ...result,
        ...runResult,
        thread: runResult.thread || result.thread || null,
        autoRun: {
          attempted: true,
          started: true,
          reason: autoMeta.reason,
          source: autoMeta.source,
          model: autoMeta.model,
          readonly: true,
          runId,
        },
      },
      autoRun: { started: true, runId },
    };
  } catch (error) {
    cleanupSimpleDir(isolatedDir);
    if (error instanceof HttpError && error.code === 'planner_cancelled') throw error;
    const code = error instanceof HttpError ? error.code || 'auto_run_failed' : 'auto_run_failed';
    const message =
      error instanceof HttpError && error.message
        ? error.message
        : '自动运行没有启动，请点「确认并运行」重试。';
    audit(core, 'draft', 'draft.auto_run', {
      draft: core.drafts.get(draftId),
      outcome: 'failed',
      detail: {
        started: false,
        code,
        reason: autoMeta.reason,
        source: autoMeta.source,
        readonly: true,
        turn: draft.turn || 1,
      },
    });
    return {
      result: {
        ...result,
        autoRun: {
          attempted: true,
          started: false,
          reason: autoMeta.reason,
          source: autoMeta.source,
          model: autoMeta.model,
          code,
          message,
        },
      },
      autoRun: { started: false, code },
    };
  }
}

async function persistNewDraft(core, rawDraft, { source, summary }) {
  const created = core.drafts.create(rawDraft, {
    runExists: (id) => Boolean(lookupRun(core, id)),
    now: rawDraft.createdAt || nowIso(),
  });
  const at = nowIso();
  const hash = semanticHash(created);
  const updated = await core.drafts.withLock(() => {
    const current = core.drafts.get(created.id);
    current.history = appendHistoryMeta(current, { at, source: source || 'planner', summary, hash });
    current.updatedAt = at;
    core.drafts.put(current);
    core.drafts.save();
    return core.drafts.get(current.id);
  });
  boundDraftHistory(core, updated, { source: source || 'planner', summary });
  return updated;
}

export async function createThreadWithPlan(core, body = {}, options = {}) {
  ensureDraftStores(core);
  throwIfAborted(options.signal);
  const fullAccess = fullAccessRequested(core, body, { stage: 'plan' });
  const target = resolveDraftTarget(core, body, {});
  const planned = await buildDraftPlan(core, body, target, { ...options, fullAccess });
  throwIfAborted(options.signal);
  planned.draft.permissions = { fullAccess };
  const now = nowIso();
  const draft = await persistNewDraft(core, planned.draft, {
    source: 'planner',
    summary: planned.draft.rationale?.summary || planned.draft.title,
  });
  if (options.signal?.aborted) {
    await cleanupDraftAndThread(core, draft.id);
    throwIfAborted(options.signal);
  }
  const turnId = newTurnId();
  let thread;
  try {
    thread = core.threads.create(
      {
        title: draft.title || String(body.prompt || '').slice(0, 80),
        projectId: target.projectId,
        cwd: target.cwd,
        workspace: target.workspace,
        origin: { kind: 'user' },
        activeDraftId: draft.id,
        latestTurn: 1,
        turnCount: 1,
        turns: [
          {
            id: turnId,
            turn: 1,
            promptChars: String(body.prompt || '').trim().length,
            status: 'draft',
            draftId: draft.id,
            runId: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
      { now },
    );
  } catch (error) {
    try {
      await core.drafts.withLock(() => {
        core.drafts.delete(draft.id);
        core.drafts.save();
      });
    } catch {
      /* ignore */
    }
    throw error;
  }
  let bound;
  try {
    bound = await core.drafts.withLock(() => {
      throwIfAborted(options.signal);
      const current = core.drafts.get(draft.id);
      if (!current) return null;
      current.threadId = thread.id;
      current.turnId = turnId;
      current.turn = 1;
      core.drafts.put(current);
      core.drafts.save();
      return core.drafts.get(current.id);
    });
  } catch (error) {
    await cleanupDraftAndThread(core, draft.id, thread.id);
    throw error;
  }
  if (!bound) {
    await cleanupDraftAndThread(core, draft.id, thread.id);
    throw new HttpError(500, '草稿绑定线程失败', 'draft_store_error');
  }
  if (options.signal?.aborted) {
    await cleanupDraftAndThread(core, draft.id, thread.id);
    throwIfAborted(options.signal);
  }
  audit(core, 'draft', 'draft.created', {
    draft: bound,
    detail: { mode: planned.plan.mode, fullAccess: bound.permissions?.fullAccess === true },
  });
  audit(core, 'draft', 'draft.confirmed', {
    draft: bound,
    outcome: 'skipped',
    detail: { phase: 'plan_only' },
  });
  publish(core, thread.id, 'thread.created', { thread: publicThread(thread) }, { draftId: bound.id });
  publish(core, thread.id, 'turn.created', { turn: publicTurn(thread.turns[0]) }, { draftId: bound.id });
  publish(core, thread.id, 'thread.title', { title: thread.title }, { draftId: bound.id });
  publish(
    core,
    thread.id,
    'draft.updated',
    {
      draft: slimDraftForEvent(publicDraft(bound, { runExists: (id) => Boolean(lookupRun(core, id)) })),
      revision: bound.revision,
      status: 'draft',
      changedFields: ['graph'],
    },
    { draftId: bound.id },
  );
  publish(
    core,
    thread.id,
    'plan.updated',
    {
      draftId: bound.id,
      revision: bound.revision,
      source: bound.source,
      planner: bound.planner,
      plan: planned.plan,
    },
    { draftId: bound.id },
  );
  const result = {
    thread: publicThread(thread),
    turn: publicTurn(thread.turns[0]),
    draft: publicDraft(bound, { runExists: (id) => Boolean(lookupRun(core, id)) }),
    graphView: draftGraphView(bound),
    plan: {
      planner: bound.planner,
      rationale: bound.rationale,
      estimates: bound.rationale?.estimates || planned.plan.estimates,
      problems: [],
      complexity: planned.plan.complexity,
      classifier: planned.classification || null,
    },
  };
  let auto;
  try {
    auto = await maybeAutoRunSimple(core, result, planned, {
      body,
      fullAccess,
      multiTurn: options.multiTurn === true,
      signal: options.signal || null,
    });
  } catch (error) {
    if (error instanceof HttpError && error.code === 'planner_cancelled') {
      await cleanupDraftAndThread(core, bound.id, thread.id);
    }
    throw error;
  }
  return auto.result;
}

export async function createTurnWithPlan(core, threadId, body = {}, options = {}) {
  ensureDraftStores(core);
  throwIfAborted(options.signal);
  let thread = core.threads.get(threadId);
  if (!thread) throw new HttpError(404, '找不到这个会话', 'thread_missing');
  if (thread.archivedAt) throw new HttpError(409, '这个会话已归档', 'thread_archived');
  if (thread.latestTurn >= 9999) throw new HttpError(409, '这个会话的轮次已达上限', 'turn_limit');
  const multiTurn = Boolean(thread.turnCount > 0 || (Array.isArray(thread.turns) && thread.turns.length > 0));
  const fullAccess = fullAccessRequested(core, body, { stage: 'turn_plan', threadId });
  const target = resolveDraftTarget(core, body, {
    projectId: thread.projectId,
    cwd: thread.cwd,
    workspace: thread.workspace,
  });
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  if (!prompt) throw new HttpError(400, '请先写下你的需求', 'prompt_required');
  if (prompt.length > 8000) throw new HttpError(400, '需求原文最多 8000 字', 'prompt_too_long');
  const planned = await buildDraftPlan(core, body, target, {
    ...options,
    fullAccess,
    multiTurn,
  });
  throwIfAborted(options.signal);
  planned.draft.permissions = { fullAccess };
  const nextTurn = Math.min(thread.latestTurn + 1, 9999);
  const turnId = newTurnId();
  const draft = await persistNewDraft(core, planned.draft, {
    source: 'planner',
    summary: planned.draft.rationale?.summary || planned.draft.title,
  });
  if (options.signal?.aborted) {
    await cleanupDraftAndThread(core, draft.id);
    throwIfAborted(options.signal);
  }
  const now = nowIso();
  // 旧未消费草稿自动放弃（同线程）；先快照，取消/失败清理时还原旧草稿
  const oldActiveId = thread.activeDraftId;
  const prevLatestTurn = thread.latestTurn;
  let oldSnapshot = null;
  if (oldActiveId && oldActiveId !== draft.id) {
    const old = core.drafts.get(oldActiveId);
    if (old && !old.consumedByRunId && !old.abandonedAt) {
      oldSnapshot = {
        id: old.id,
        abandonedAt: old.abandonedAt ?? null,
        confirmedRevision: old.confirmedRevision ?? null,
        confirmedHash: old.confirmedHash ?? null,
        confirmedAt: old.confirmedAt ?? null,
        confirmedBy: old.confirmedBy ?? null,
        updatedAt: old.updatedAt || null,
      };
    }
  }
  let oldAbandoned = false;
  let oldAbandonedSnapshot = null;
  const oldTurnStatuses =
    oldActiveId && oldActiveId !== draft.id
      ? (thread.turns || [])
          .filter((t) => t.draftId === oldActiveId && t.status === 'draft')
          .map((t) => ({ id: t.id, status: t.status }))
      : [];
  let updatedThread;
  let usedTurn;
  let bound;
  try {
    throwIfAborted(options.signal);
    if (oldSnapshot) {
      try {
        await core.drafts.withLock(() => {
          throwIfAborted(options.signal);
          const old = core.drafts.get(oldActiveId);
          if (old && !old.consumedByRunId && !old.abandonedAt) {
            old.abandonedAt = now;
            old.confirmedRevision = null;
            old.confirmedHash = null;
            old.confirmedAt = null;
            old.confirmedBy = null;
            old.updatedAt = now;
            core.drafts.put(old);
            core.drafts.save();
            oldAbandoned = true;
          }
        });
      } catch (error) {
        if (error instanceof HttpError && error.code === 'planner_cancelled') throw error;
        /* 旧草稿放弃失败不阻断新草稿 */
      }
      if (oldAbandoned) oldAbandonedSnapshot = oldSnapshot;
    }
    throwIfAborted(options.signal);
    updatedThread = await core.threads.withLock(() => {
      throwIfAborted(options.signal);
      const fresh = core.threads.get(threadId);
      if (!fresh) throw new HttpError(404, '找不到这个会话', 'thread_missing');
      if (fresh.archivedAt) throw new HttpError(409, '这个会话已归档', 'thread_archived');
      const useTurn = Math.max(fresh.latestTurn + 1, nextTurn);
      const newTurn = normalizeTurn(
        {
          id: turnId,
          turn: useTurn,
          promptChars: prompt.length,
          status: 'draft',
          draftId: draft.id,
          runId: null,
          createdAt: now,
          updatedAt: now,
        },
        now,
      );
      const turns = [...fresh.turns];
      if (oldActiveId && oldActiveId !== draft.id) {
        for (const t of turns) if (t.draftId === oldActiveId && t.status === 'draft') t.status = 'abandoned';
      }
      turns.push(newTurn);
      // 裁剪最旧已终态
      while (turns.length > 100) {
        const idx = turns.findIndex((t) =>
          ['completed', 'failed', 'cancelled', 'abandoned'].includes(t.status),
        );
        if (idx === -1) break;
        turns.splice(idx, 1);
      }
      fresh.turns = turns;
      fresh.latestTurn = useTurn;
      fresh.turnCount = turns.length;
      fresh.activeDraftId = draft.id;
      fresh.updatedAt = now;
      if (!fresh.title) fresh.title = draft.title;
      core.threads.put(fresh);
      core.threads.save();
      return core.threads.get(fresh.id);
    });
    usedTurn = updatedThread.turns[updatedThread.turns.length - 1];
    throwIfAborted(options.signal);
    bound = await core.drafts.withLock(() => {
      throwIfAborted(options.signal);
      const current = core.drafts.get(draft.id);
      if (!current) return null;
      current.threadId = threadId;
      current.turnId = usedTurn.id;
      current.turn = usedTurn.turn;
      core.drafts.put(current);
      core.drafts.save();
      return core.drafts.get(current.id);
    });
    if (!bound) throw new HttpError(500, '草稿绑定线程失败', 'draft_store_error');
    throwIfAborted(options.signal);
  } catch (error) {
    if (usedTurn) {
      await cleanupTurnDraft(
        core,
        threadId,
        draft.id,
        usedTurn.id,
        oldActiveId,
        prevLatestTurn,
        oldAbandonedSnapshot,
        oldTurnStatuses,
      );
    } else {
      await cleanupDraftAndThread(core, draft.id);
      if (oldAbandonedSnapshot) await restoreAbandonedDraft(core, oldAbandonedSnapshot);
    }
    throw error;
  }
  audit(core, 'draft', 'draft.created', {
    draft: bound,
    detail: {
      mode: planned.plan.mode,
      turn: usedTurn.turn,
      fullAccess: bound.permissions?.fullAccess === true,
    },
  });
  publish(core, threadId, 'turn.created', { turn: publicTurn(usedTurn) }, { draftId: bound.id });
  publish(core, threadId, 'thread.updated', { thread: publicThread(updatedThread) }, { draftId: bound.id });
  publish(
    core,
    threadId,
    'draft.updated',
    {
      draft: slimDraftForEvent(publicDraft(bound, { runExists: (id) => Boolean(lookupRun(core, id)) })),
      revision: bound.revision,
      status: 'draft',
      changedFields: ['graph'],
    },
    { draftId: bound.id },
  );
  publish(
    core,
    threadId,
    'plan.updated',
    { draftId: bound.id, revision: bound.revision, source: bound.source, planner: bound.planner },
    { draftId: bound.id },
  );
  const result = {
    thread: publicThread(updatedThread),
    turn: publicTurn(usedTurn),
    draft: publicDraft(bound, { runExists: (id) => Boolean(lookupRun(core, id)) }),
    graphView: draftGraphView(bound),
    plan: {
      planner: bound.planner,
      rationale: bound.rationale,
      estimates: bound.rationale?.estimates || planned.plan.estimates,
      problems: [],
      complexity: planned.plan.complexity,
      classifier: planned.classification || null,
    },
  };
  let auto;
  try {
    auto = await maybeAutoRunSimple(core, result, planned, {
      body,
      fullAccess,
      multiTurn,
      signal: options.signal || null,
    });
  } catch (error) {
    if (error instanceof HttpError && error.code === 'planner_cancelled') {
      await cleanupTurnDraft(
        core,
        threadId,
        bound.id,
        usedTurn.id,
        oldActiveId,
        prevLatestTurn,
        oldAbandonedSnapshot,
        oldTurnStatuses,
      );
    }
    throw error;
  }
  return auto.result;
}

export function getDraft(core, id, { preview = false } = {}) {
  ensureDraftStores(core);
  const draft = requireDraftRaw(core, id);
  const detail = draftDetail(core, draft, { preview });
  if (preview) return detail;
  return detail;
}

export function getDraftHistory(core, id) {
  ensureDraftStores(core);
  const draft = requireDraftRaw(core, id);
  return {
    draftId: draft.id,
    currentRevision: draft.revision,
    items: (draft.history || []).slice(-20).map((item) => ({
      revision: item.revision,
      at: item.at,
      source: item.source,
      summary: item.summary,
      current: item.revision === draft.revision,
    })),
  };
}

function assertDraftMutable(core, draft, { allowConsumed = false } = {}) {
  if (draft.abandonedAt) throw new HttpError(409, '草稿已放弃', 'draft_abandoned');
  const claimRun = draft.runClaim ? lookupRun(core, draft.runClaim.runId) : null;
  if (draft.runClaim && (!claimRun || isActiveRun(claimRun) || draft.runClaim.pid === process.pid)) {
    throw new HttpError(409, '草稿正在运行中，只读', 'draft_running_readonly');
  }
  if (draft.consumedByRunId) {
    const run = lookupRun(core, draft.consumedByRunId);
    if (run && isActiveRun(run)) {
      throw new HttpError(409, '草稿正在运行中，只读', 'draft_running_readonly');
    }
    if (run && !allowConsumed) {
      throw new HttpError(409, '这份草稿已运行过，请另存为新草稿', 'draft_already_consumed', {
        runId: draft.consumedByRunId,
        runState: run.state,
      });
    }
  }
}

function staleError(draft) {
  return new HttpError(409, '草稿已在别处更新，请刷新后重试', 'draft_stale', {
    currentRevision: draft.revision,
    currentHash: semanticHash(draft),
  });
}

function checkOptionalBaseRevision(draft, body) {
  if (body && body.baseRevision !== undefined && body.baseRevision !== null && body.baseRevision !== '') {
    checkBaseRevision(draft, body);
  }
}

function checkBaseRevision(draft, body) {
  if (!body || body.baseRevision === undefined || body.baseRevision === null || body.baseRevision === '') {
    throw new HttpError(400, '需要 baseRevision（正整数）', 'draft_revision_invalid');
  }
  const base = Number(body.baseRevision);
  if (!Number.isInteger(base) || base < 1) {
    throw new HttpError(400, 'baseRevision 必须是正整数', 'draft_revision_invalid');
  }
  if (base !== Number(draft.revision)) throw staleError(draft);
}

function currentRoster(core) {
  try {
    if (typeof core?.config?.cachedHarnesses === 'function') {
      const cached = core.config.cachedHarnesses();
      // 有缓存读取能力即视为权威来源：空数组/探测失败按「全部不可用」处理，绝不回退成全部预设可用。
      if (!Array.isArray(cached)) return [];
      return cached
        .filter((item) => item && item.id)
        .map((item) => ({
          id: item.id,
          name: item.name || item.id,
          detected: item.detected === true && item.enabled !== false,
          enabled: item.enabled !== false,
        }));
    }
    const merged = core?.config?.mergeHarnesses?.() || [];
    const list = merged
      .map((item) => {
        const m = item?.merged || item;
        return m && m.id
          ? { id: m.id, name: m.name || m.id, detected: m.detected !== false, enabled: m.enabled !== false }
          : null;
      })
      .filter(Boolean);
    if (list.length) return list;
    const direct = core?.config?.listHarnesses?.() || [];
    if (Array.isArray(direct) && direct.length) {
      return direct
        .filter((m) => m && m.id)
        .map((m) => ({
          id: m.id,
          name: m.name || m.id,
          detected: m.detected !== false,
          enabled: m.enabled !== false,
        }));
    }
    return [];
  } catch {
    return [];
  }
}

function budgetCeilingOf(core) {
  return core?.config?.settings?.budget || null;
}

function changedFieldsOf(before, after) {
  const fields = [];
  for (const key of ['title', 'prompt', 'promptTemplate']) {
    if (String(before?.[key] ?? '') !== String(after?.[key] ?? '')) fields.push(key);
  }
  if (JSON.stringify(before?.graph?.tasks ?? []) !== JSON.stringify(after?.graph?.tasks ?? [])) {
    // 纯 position 变化标记为 layout
    const strip = (tasks) => JSON.stringify((tasks || []).map((node) => ({ ...node, position: undefined })));
    fields.push(strip(before?.graph?.tasks) === strip(after?.graph?.tasks) ? 'layout' : 'graph');
  }
  if (JSON.stringify(before?.defaults ?? null) !== JSON.stringify(after?.defaults ?? null))
    fields.push('defaults');
  if (JSON.stringify(before?.params ?? []) !== JSON.stringify(after?.params ?? [])) fields.push('params');
  if (JSON.stringify(before?.target ?? null) !== JSON.stringify(after?.target ?? null)) fields.push('target');
  return fields.length ? fields : ['graph'];
}

function publishDraftGraphEvents(core, draft, diff, { created = false } = {}) {
  if (!draft || !draft.threadId) return;
  try {
    const pub = publicDraft(draft, { runExists: (x) => Boolean(lookupRun(core, x)) });
    const graphView = draftGraphView(pub);
    const changedIds = diff
      ? [...diff.nodes.added.map((n) => n.id), ...diff.nodes.changed.map((n) => n.id)]
      : [];
    const removedIds = diff ? diff.nodes.removed.map((n) => n.id) : [];
    const smallIncrement =
      !created &&
      diff &&
      changedIds.length + removedIds.length > 0 &&
      changedIds.length <= 12 &&
      removedIds.length <= 12;
    if (smallIncrement) {
      publish(
        core,
        draft.threadId,
        'graph.node',
        {
          draftId: draft.id,
          revision: draft.revision,
          nodes: changedIds.slice(0, 12),
          removed: removedIds.slice(0, 12),
          graphViewRevision: graphView.revision,
        },
        { draftId: draft.id },
      );
    } else {
      publish(core, draft.threadId, 'graph.snapshot', { graphView }, { draftId: draft.id });
    }
  } catch {
    /* 图事件失败不阻断主流程 */
  }
}

function patchHttpError(result, extra = {}) {
  const code = result?.code || 'patch_invalid';
  const status = ['patch_too_large', 'patch_mixed_input', 'patch_llm_disabled'].includes(code) ? 400 : 422;
  const info = {
    ...(result.candidates ? { candidates: result.candidates } : {}),
    ...(result.suggestions ? { suggestions: result.suggestions } : {}),
    ...(result.reason ? { reason: result.reason } : {}),
    ...(result.problems ? { problems: result.problems } : {}),
    ...extra,
  };
  return new HttpError(status, result?.message || '改图失败', code, info);
}

function validateRequestId(body) {
  if (body?.requestId === undefined || body?.requestId === null || body?.requestId === '') return '';
  if (typeof body.requestId !== 'string' || !IDEM_RE.test(body.requestId)) {
    throw new HttpError(400, 'requestId 需要 8–128 位字母数字/_.:-', 'patch_invalid');
  }
  return body.requestId;
}

function collectHarnessRefsDeep(value, out, key = '', depth = 0) {
  if (depth > 8 || value === null || value === undefined) return;
  if (typeof value === 'string') {
    if (value.trim() && /harness|reviewer|synthesizer|judge/i.test(key)) out.add(value.trim());
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 64)) collectHarnessRefsDeep(item, out, key, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      collectHarnessRefsDeep(v, out, k, depth + 1);
    }
  }
}

function draftHarnessRefsFor(core, draft, seen = new Set()) {
  const out = new Set();
  collectHarnessRefsDeep(
    { graph: { tasks: draft?.graph?.tasks }, params: draft?.params, defaults: draft?.defaults },
    out,
  );
  for (const node of draft?.graph?.tasks || []) {
    if (node?.kind !== 'subflow' || !node.templateId) continue;
    if (seen.has(node.templateId) || seen.size > 16) continue;
    seen.add(node.templateId);
    let template = null;
    try {
      template = core?.workflows?.get?.(node.templateId) || null;
    } catch {
      template = null;
    }
    if (!template) continue;
    for (const id of draftHarnessRefsFor(core, template, seen)) out.add(id);
  }
  return [...out];
}

function enforceAllowedHarnesses(core, candidate, allowedHarnessIds) {
  if (!Array.isArray(allowedHarnessIds)) return;
  const used = draftHarnessRefsFor(core, candidate);
  const bad = used.find((id) => !allowedHarnessIds.includes(id));
  if (bad) throw new HttpError(403, `客户端不允许调用 Harness：${bad}`, 'harness_forbidden');
}

function enforceValidateDraft(validateDraft, candidate) {
  if (typeof validateDraft !== 'function') return;
  const denied = validateDraft(candidate);
  if (denied) {
    throw new HttpError(403, denied.message || '草稿超出客户端允许范围', denied.code || 'scope_denied');
  }
}

function computeCandidateFromOps(core, draft, ops, ctx) {
  const applied = applyGraphOps(draft, ops, {
    harnessIds: ctx.harnessIds,
    roster: ctx.roster,
    prompt: draft.prompt,
    budgetCeiling: ctx.budgetCeiling,
  });
  if (!applied.ok) throw patchHttpError(applied);
  const defaults = {
    ...draft.defaults,
    ...(applied.draftFields.defaultsPatch || {}),
  };
  if (applied.draftFields.budgetTouched) defaults.budget = applied.draftFields.budget;
  const candidate = normalizeDraft(
    {
      ...draft,
      graph: { tasks: applied.tasks },
      title: applied.draftFields.title ?? draft.title,
      prompt: applied.draftFields.prompt ?? draft.prompt,
      promptTemplate: applied.draftFields.promptTemplate ?? draft.promptTemplate,
      defaults,
      updatedAt: draft.updatedAt,
    },
    { id: draft.id },
  );
  enforceAllowedHarnesses(core, candidate, ctx.allowedHarnessIds);
  enforceValidateDraft(ctx.validateDraft, candidate);
  const shape = validateDraftShape(candidate);
  const graphCheck = validateDraftGraph(candidate.graph.tasks, {
    harnessIds: ctx.harnessIds,
    rawTasks: applied.tasks,
  });
  const diff = diffDrafts(draft, candidate, {
    agentCallsBefore: countAgents(draft.graph.tasks),
    agentCallsAfter: countAgents(candidate.graph.tasks),
    budgetCeiling: ctx.budgetCeiling,
  });
  return { applied, candidate, shape, graphCheck, diff };
}

async function resolvePatchOps(core, draft, body, { harnessIds, roster }) {
  if (body.ops !== undefined) {
    if (!Array.isArray(body.ops) || body.ops.length < 1) {
      throw new HttpError(400, 'ops 必须是 1–32 个操作的数组', 'patch_invalid');
    }
    return { ops: body.ops, source: 'ops', warnings: [], summary: '' };
  }
  const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : '';
  if (!instruction) throw new HttpError(400, '缺少 ops 或 instruction', 'patch_invalid');
  const compiled = compileNaturalPatch({
    instruction,
    draft,
    selectedNodeId: typeof body.selectedNodeId === 'string' ? body.selectedNodeId : '',
    roster,
    harnessIds,
    prompt: draft.prompt,
  });
  if (compiled.ok && compiled.kind === 'replan') {
    return { replan: true, instruction: compiled.instruction };
  }
  if (compiled.ok) {
    return {
      ops: compiled.ops,
      source: 'nl',
      warnings: compiled.warnings || [],
      summary: compiled.summary || '',
      matchedRules: compiled.matchedRules || [],
    };
  }
  // 确定性规则无法理解时，仅在“明确改图意图但规则未覆盖”的情况下尝试可选的一次 LLM patch；
  // 普通消息、注入、歧义、未知 Harness、越权字段永远直接返回结构化错误，不交给模型猜测。
  if (
    compiled.code !== 'patch_unsupported' ||
    compiled.reason === 'not_edit_instruction' ||
    compiled.reason === 'instruction_rejected'
  ) {
    throw patchHttpError(compiled);
  }
  const llm = await tryLlmPatch({
    core,
    draft,
    instruction,
    roster,
    selectedNodeId: typeof body.selectedNodeId === 'string' ? body.selectedNodeId : '',
  });
  if (llm.reason === 'disabled') throw patchHttpError(compiled);
  audit(core, 'draft', 'patch.llm', {
    draft,
    outcome: llm.ok ? 'ok' : 'failed',
    detail: {
      harnessId: llm.harnessId || '',
      reason: llm.reason || '',
      attempts: llm.attempts || 0,
      durationMs: llm.durationMs || 0,
      instructionChars: instruction.length,
      tokens: llm.usage?.tokens ?? null,
      costUsd: llm.usage?.costUsd ?? null,
    },
  });
  try {
    if (
      typeof core?.projectUsage?.recordPlannerUsage === 'function' &&
      llm.usage &&
      (llm.usage.tokens !== null || llm.usage.costUsd !== null)
    ) {
      core.projectUsage.recordPlannerUsage({
        harnessId: llm.harnessId,
        tokens:
          llm.usage.tokens === null || llm.usage.tokens === undefined
            ? null
            : { value: llm.usage.tokens, source: llm.usage.tokensSource || 'unknown' },
        cost:
          llm.usage.costUsd === null || llm.usage.costUsd === undefined
            ? null
            : { value: llm.usage.costUsd, source: llm.usage.costSource || 'unknown' },
        durationMs: llm.durationMs || 0,
      });
    }
  } catch {
    /* 账本失败不阻断改图 */
  }
  if (llm.ok) {
    return {
      ops: llm.ops,
      source: 'nl-llm',
      warnings: [],
      summary: llm.summary,
      llm: { harnessId: llm.harnessId, durationMs: llm.durationMs, usage: llm.usage },
    };
  }
  throw patchHttpError(compiled, { llmFallback: llm.reason || 'error' });
}

async function createDerivedDraft(
  core,
  candidate,
  sourceDraft,
  { sourceType = 'run-snapshot', reqId = '', summary = '' } = {},
) {
  const now = nowIso();
  const created = await core.drafts.create(
    {
      ...candidate,
      id: '',
      revision: 1,
      source: sourceType,
      derivedFromDraftId: sourceDraft.id,
      threadId: '',
      turnId: '',
      turn: 1,
      confirmedRevision: null,
      confirmedHash: null,
      confirmedAt: null,
      confirmedBy: null,
      permissions: { fullAccess: false },
      confirmations: [],
      consumedByRunId: null,
      consumedByRunIds: [],
      runClaim: null,
      abandonedAt: null,
      appliedRequestIds: reqId ? [reqId] : [],
      history: [],
      createdAt: now,
      updatedAt: now,
    },
    { runExists: (x) => Boolean(lookupRun(core, x)), now },
  );
  let thread = null;
  let turn = null;
  const sourceThread = sourceDraft.threadId ? core.threads.get(sourceDraft.threadId) : null;
  if (sourceThread) {
    thread = await core.threads.withLock(() => {
      const fresh = core.threads.get(sourceThread.id);
      if (!fresh) return null;
      const turnNo = Math.min((fresh.latestTurn || 0) + 1, 9999);
      turn = normalizeTurn(
        {
          id: newTurnId(),
          turn: turnNo,
          promptChars: String(sourceDraft.prompt || '').length,
          status: 'draft',
          draftId: created.id,
          runId: null,
          createdAt: now,
          updatedAt: now,
        },
        now,
      );
      fresh.turns = [...fresh.turns, turn].slice(-100);
      fresh.latestTurn = turnNo;
      fresh.turnCount = fresh.turns.length;
      fresh.activeDraftId = created.id;
      fresh.updatedAt = now;
      core.threads.put(fresh);
      core.threads.save();
      return core.threads.get(fresh.id);
    });
  }
  const bound = await core.drafts.withLock(() => {
    const cur = core.drafts.get(created.id);
    if (!cur) return null;
    cur.threadId = thread?.id || '';
    cur.turn = turn ? turn.turn : 1;
    cur.turnId = turn ? turn.id : '';
    cur.history = appendHistoryMeta(cur, {
      at: now,
      source: 'patch',
      summary: summary || `从 ${sourceDraft.id} 派生新草稿`,
      hash: semanticHash(cur),
    });
    core.drafts.put(cur);
    core.drafts.save();
    return core.drafts.get(cur.id);
  });
  if (bound) boundDraftHistory(core, bound, { source: 'patch', summary: summary || '派生新草稿' });
  return { bound, thread, turn };
}

export async function patchDraft(core, id, body = {}, options = {}) {
  ensureDraftStores(core);
  const raw = requireDraftRaw(core, id);
  assertDraftMutable(core, raw);
  const hasGraph = body.graph !== undefined;
  const hasOps = body.ops !== undefined;
  if (hasGraph && hasOps) throw new HttpError(400, 'graph 与 ops 只能二选一', 'patch_mixed_input');
  const harnessIds = currentHarnessIds(core);
  const roster = currentRoster(core);
  const budgetCeiling = budgetCeilingOf(core);
  const validateDraft = options?.validateDraft;
  const allowedHarnessIds = options?.allowedHarnessIds;
  try {
    const result = await core.drafts.withLock(() => {
      const draft = core.drafts.get(id);
      if (!draft) throw new HttpError(404, '找不到这份草稿', 'draft_missing');
      assertDraftMutable(core, draft);
      checkBaseRevision(draft, body);
      if (draft.revision >= 9999) throw new HttpError(400, '草稿版本号已达上限', 'draft_revision_exhausted');
      const before = normalizeDraft(draft, { id: draft.id });
      let candidate = normalizeDraft(draft, { id: draft.id });
      let opsWarnings = [];
      if (hasOps) {
        const applied = applyGraphOps(candidate, body.ops, {
          harnessIds,
          roster,
          prompt: candidate.prompt,
          budgetCeiling,
        });
        if (!applied.ok) throw patchHttpError({ ...applied, problems: applied.problems || [] });
        candidate.graph = { tasks: applied.tasks };
        candidate.title = applied.draftFields.title ?? candidate.title;
        candidate.prompt = applied.draftFields.prompt ?? candidate.prompt;
        candidate.promptTemplate = applied.draftFields.promptTemplate ?? candidate.promptTemplate;
        candidate.defaults = {
          ...candidate.defaults,
          ...(applied.draftFields.defaultsPatch || {}),
          ...(applied.draftFields.budgetTouched ? { budget: applied.draftFields.budget } : {}),
        };
        opsWarnings = applied.warnings || [];
      } else if (hasGraph) {
        if (!body.graph || typeof body.graph !== 'object' || !Array.isArray(body.graph.tasks)) {
          throw new HttpError(400, 'graph.tasks 必须是节点数组', 'draft_invalid');
        }
        candidate.graph = { tasks: body.graph.tasks };
      }
      for (const key of ['title', 'prompt', 'promptTemplate']) {
        if (typeof body[key] === 'string') candidate[key] = body[key];
      }
      if (body.permissions !== undefined) {
        const perm = body.permissions;
        if (!perm || typeof perm !== 'object' || Array.isArray(perm)) {
          throw new HttpError(400, '权限字段不合法', 'draft_invalid');
        }
        if (perm.fullAccess === true) {
          throw new HttpError(
            400,
            '不能在编辑草稿时开启完全访问，请在输入区勾选后重新发送',
            'full_access_not_requested',
          );
        }
        if (perm.fullAccess === false) {
          candidate.permissions = { ...(candidate.permissions || {}), fullAccess: false };
        }
      }
      if (Array.isArray(body.params)) candidate.params = body.params;
      if (body.defaults && typeof body.defaults === 'object') {
        candidate.defaults = { ...candidate.defaults, ...body.defaults };
      }
      if (body.target && typeof body.target === 'object') {
        const resolved = resolveDraftTarget(core, {
          projectId: body.target.projectId !== undefined ? body.target.projectId : candidate.target.projectId,
          cwd: body.target.cwd !== undefined ? body.target.cwd : candidate.target.cwd,
          workspace: body.target.workspace !== undefined ? body.target.workspace : candidate.target.workspace,
        });
        candidate.target = {
          ...candidate.target,
          ...resolved,
          ...(body.target.models && typeof body.target.models === 'object'
            ? { models: body.target.models }
            : {}),
          ...(Array.isArray(body.target.imports) ? { imports: body.target.imports } : {}),
          ...(Array.isArray(body.target.dependsOnRuns) ? { dependsOnRuns: body.target.dependsOnRuns } : {}),
        };
      }
      const rawTasks = hasGraph ? body.graph.tasks : candidate.graph.tasks;
      const normalizedCandidate = normalizeDraft(candidate, { id: draft.id, now: nowIso() });
      enforceAllowedHarnesses(core, normalizedCandidate, allowedHarnessIds);
      enforceValidateDraft(validateDraft, normalizedCandidate);
      const shape = validateDraftShape(normalizedCandidate);
      if (!shape.ok) {
        throw new HttpError(400, shape.problems[0]?.message || '草稿不合法', shape.code || 'draft_invalid', {
          problems: shape.problems,
        });
      }
      const graphCheck = validateDraftGraph(normalizedCandidate.graph.tasks, {
        harnessIds,
        rawTasks,
      });
      if (!graphCheck.ok) {
        const hard = new Set([
          'draft_too_many_nodes',
          'draft_too_many_edges',
          'draft_expand_overflow',
          'logical_node_phase_gated',
          'draft_node_kind_invalid',
          'draft_too_large',
          'draft_schema_unsupported',
          'trigger_type_phase_gated',
        ]);
        if (body.strict === true || hard.has(graphCheck.code)) {
          throw new HttpError(
            400,
            graphCheck.problems[0]?.message || '草稿图不合法',
            graphCheck.code || 'draft_invalid',
            {
              problems: graphCheck.problems,
            },
          );
        }
      }
      const diff = diffDrafts(before, normalizedCandidate, {
        agentCallsBefore: countAgents(before.graph.tasks),
        agentCallsAfter: countAgents(normalizedCandidate.graph.tasks),
        budgetCeiling,
      });
      if (diff.impact.risk === 'high' && body.riskAck !== true) {
        throw new HttpError(422, '高风险改动需要确认后再应用', 'patch_confirm_required', {
          impact: diff.impact,
        });
      }
      const beforeHash = semanticHash(before);
      const afterHash = semanticHash(normalizedCandidate);
      const semanticChanged = beforeHash !== afterHash;
      const layoutChanged =
        !semanticChanged &&
        stableStringify(before.graph.tasks) !== stableStringify(normalizedCandidate.graph.tasks);
      const metaChanged =
        JSON.stringify({ ...before, graph: null, updatedAt: null, history: null, revision: null }) !==
        JSON.stringify({
          ...normalizedCandidate,
          graph: null,
          updatedAt: null,
          history: null,
          revision: null,
        });
      if (!semanticChanged && !layoutChanged && !metaChanged) {
        return {
          draft: before,
          changed: false,
          validation: { ok: graphCheck.ok, problems: graphCheck.problems },
          warnings: opsWarnings,
          diff,
        };
      }
      normalizedCandidate.revision = draft.revision + 1;
      const now = nowIso();
      normalizedCandidate.updatedAt = now;
      if (semanticChanged) {
        normalizedCandidate.confirmedRevision = null;
        normalizedCandidate.confirmedHash = null;
        normalizedCandidate.confirmedAt = null;
        normalizedCandidate.confirmedBy = null;
      }
      const summary = semanticChanged ? '手动编辑草稿' : '调整草稿布局';
      normalizedCandidate.history = appendHistoryMeta(
        { ...normalizedCandidate, history: draft.history },
        { at: now, source: 'manual', summary, hash: afterHash },
      );
      normalizedCandidate.appliedRequestIds = Array.isArray(draft.appliedRequestIds)
        ? draft.appliedRequestIds
        : [];
      core.drafts.put(normalizedCandidate);
      core.drafts.save();
      boundDraftHistory(core, normalizedCandidate, { source: 'manual', summary });
      return {
        draft: core.drafts.get(draft.id),
        changed: true,
        validation: { ok: graphCheck.ok, problems: graphCheck.problems },
        warnings: opsWarnings,
        semanticChanged,
        before,
        diff,
      };
    });
    if (!result.changed) {
      return {
        draft: publicDraft(result.draft, { runExists: (x) => Boolean(lookupRun(core, x)) }),
        graphView: draftGraphView(result.draft),
        validation: result.validation,
        diff: result.diff || null,
        changed: false,
        warnings: result.warnings || [],
      };
    }
    const pub = publicDraft(result.draft, { runExists: (x) => Boolean(lookupRun(core, x)) });
    const diff = result.diff;
    const fields = changedFieldsOf(result.before, result.draft);
    audit(core, 'draft', 'draft.updated', {
      draft: result.draft,
      detail: {
        summary: diff.summary,
        semantic: result.semanticChanged === true,
        source: hasOps ? 'patch' : 'manual',
        risk: diff.impact.risk,
        fields: fields.join(','),
      },
    });
    publish(
      core,
      result.draft.threadId,
      'draft.updated',
      {
        draft: slimDraftForEvent(pub),
        revision: result.draft.revision,
        status: draftStatusFor(core, result.draft),
        changedFields: fields,
      },
      { draftId: result.draft.id },
    );
    publishDraftGraphEvents(core, result.draft, diff);
    return {
      draft: pub,
      graphView: draftGraphView(result.draft),
      validation: result.validation,
      diff,
      changed: true,
      warnings: result.warnings || [],
    };
  } catch (error) {
    if (
      error instanceof HttpError &&
      (String(error.code || '').startsWith('patch_') || error.code === 'full_access_not_requested')
    ) {
      audit(core, 'draft', 'draft.patch_rejected', {
        draft: raw,
        outcome: 'failed',
        detail: {
          code: error.code,
          source: hasOps ? 'ops' : 'manual',
          instructionChars: typeof body.instruction === 'string' ? body.instruction.length : 0,
        },
      });
    }
    throw error;
  }
}

function currentHarnessIds(core) {
  try {
    if (typeof core?.config?.cachedHarnesses === 'function') {
      const cached = core.config.cachedHarnesses();
      // 同上：缓存能力存在时只信它；空/失败 → 空集合（fail-closed），不回退全部预设。
      if (!Array.isArray(cached)) return [];
      return cached.filter((m) => m && m.id && m.detected === true && m.enabled !== false).map((m) => m.id);
    }
    return (core?.config?.mergeHarnesses?.() || [])
      .map((x) => x.merged || x)
      .filter((m) => m.detected !== false && m.enabled !== false)
      .map((m) => m.id);
  } catch {
    return [];
  }
}

function countAgents(tasks) {
  const exp = expandComposites(tasks || [], { harnessIds: [] });
  return exp.tasks.filter((t) => t.kind === 'agent').length;
}

const derivedDraftChains = new Map();

async function withDerivedDraftLock(key, fn) {
  const prev = derivedDraftChains.get(key) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const chain = prev.then(() => gate);
  derivedDraftChains.set(key, chain);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (derivedDraftChains.get(key) === chain) derivedDraftChains.delete(key);
  }
}

function replayPatchResult(core, existing, body) {
  return {
    ok: true,
    applied: true,
    reused: true,
    revision: existing.revision,
    draft: publicDraft(existing, { runExists: (x) => Boolean(lookupRun(core, x)) }),
    graphView: draftGraphView(existing),
    diff: null,
    appliedOps: Array.isArray(body.ops) ? body.ops : [],
    impact: {
      ...diffSafeImpact(),
      risk: 'low',
      ...(body.target === 'new-draft' ? { appliesToRun: false } : {}),
    },
    validation: { ok: true, problems: [] },
  };
}

export async function applyDraftPatch(core, id, body = {}, options = {}) {
  ensureDraftStores(core);
  const raw = requireDraftRaw(core, id);
  const mode = body.mode === 'apply' ? 'apply' : 'preview';
  if (body.ops !== undefined && body.instruction !== undefined) {
    throw new HttpError(400, 'ops 与 instruction 只能二选一', 'patch_mixed_input');
  }
  if (body.ops === undefined && body.instruction === undefined) {
    throw new HttpError(400, '缺少 ops 或 instruction', 'patch_invalid');
  }
  if (typeof body.instruction === 'string' && body.instruction.length > 2000) {
    throw new HttpError(400, 'instruction 最多 2000 字', 'patch_too_large');
  }
  if (typeof body.selectedNodeId === 'string' && body.selectedNodeId.length > 40) {
    throw new HttpError(400, 'selectedNodeId 不合法', 'patch_invalid');
  }
  const reqId = validateRequestId(body);
  const harnessIds = currentHarnessIds(core);
  const roster = currentRoster(core);
  const budgetCeiling = budgetCeilingOf(core);
  const allowedHarnessIds = options?.allowedHarnessIds;
  const validateDraft = options?.validateDraft;
  const ctx = { harnessIds, roster, budgetCeiling, core, allowedHarnessIds, validateDraft };
  const auditRejected = (error, source, instructionChars) => {
    if (!(error instanceof HttpError)) return;
    if (
      !String(error.code || '').startsWith('patch_') &&
      error.code !== 'review_not_independent' &&
      error.code !== 'harness_forbidden' &&
      error.code !== 'project_forbidden' &&
      error.code !== 'cwd_forbidden'
    )
      return;
    audit(core, 'draft', 'draft.patch_rejected', {
      draft: raw,
      outcome: 'failed',
      detail: { code: error.code, source, instructionChars },
    });
  };

  try {
    // 幂等重放必须先于 NL/LLM 解析：重复 requestId 不再触发模型调用或重新编译。
    if (mode === 'apply' && reqId) {
      const existingReplay =
        body.target === 'new-draft'
          ? core.drafts
              .list()
              .find(
                (item) =>
                  item.derivedFromDraftId === raw.id &&
                  Array.isArray(item.appliedRequestIds) &&
                  item.appliedRequestIds.includes(reqId),
              ) || null
          : (raw.appliedRequestIds || []).includes(reqId)
            ? raw
            : null;
      if (existingReplay) {
        enforceAllowedHarnesses(core, existingReplay, allowedHarnessIds);
        enforceValidateDraft(validateDraft, existingReplay);
        return replayPatchResult(core, existingReplay, body);
      }
    }
    checkBaseRevision(normalizeDraft(raw, { id: raw.id }), body);
    const opsInfo = await resolvePatchOps(core, raw, body, { harnessIds, roster });
    if (opsInfo.replan) {
      return await replanDraft(core, id, {
        baseRevision: body.baseRevision,
        instruction: opsInfo.instruction,
        mode: 'preview',
        ...(body.planMode ? { planMode: body.planMode } : {}),
        ...(body.moduleId ? { moduleId: body.moduleId } : {}),
      });
    }
    const source = opsInfo.source;
    const instructionChars = typeof body.instruction === 'string' ? body.instruction.length : 0;

    if (mode === 'preview') {
      const draft = normalizeDraft(raw, { id: raw.id });
      checkBaseRevision(draft, body);
      const { candidate, graphCheck, shape, diff, applied } = computeCandidateFromOps(
        core,
        draft,
        opsInfo.ops,
        ctx,
      );
      const validation = {
        ok: graphCheck.ok && shape.ok,
        problems: [...(shape.problems || []), ...(graphCheck.problems || [])].slice(0, 12),
      };
      return {
        ok: validation.ok,
        applied: false,
        revision: draft.revision,
        ops: opsInfo.ops,
        diff,
        impact: diff.impact,
        draftPreview: publicDraft(candidate, { runExists: (x) => Boolean(lookupRun(core, x)) }),
        graphView: draftGraphView(candidate),
        validation,
        warnings: [...(opsInfo.warnings || []), ...(applied.warnings || [])],
        source,
        summary: opsInfo.summary || diff.summary,
        ...(opsInfo.llm ? { llm: opsInfo.llm } : {}),
        ...(validation.ok
          ? {}
          : {
              code: graphCheck.ok ? shape.code || 'draft_invalid' : graphCheck.code || 'draft_invalid',
              message: validation.problems[0]?.message || '改图后校验失败',
              problems: validation.problems,
            }),
      };
    }

    if (body.target === 'new-draft') {
      const lockKey = `${core.drafts?.file || core.dir || 'mem'}:new-draft:${raw.id}`;
      return await withDerivedDraftLock(lockKey, async () => {
        const currentRaw = requireDraftRaw(core, id);
        if (reqId) {
          const existing = core.drafts
            .list()
            .find(
              (item) =>
                item.derivedFromDraftId === currentRaw.id &&
                Array.isArray(item.appliedRequestIds) &&
                item.appliedRequestIds.includes(reqId),
            );
          if (existing) {
            enforceAllowedHarnesses(core, existing, allowedHarnessIds);
            enforceValidateDraft(validateDraft, existing);
            return replayPatchResult(core, existing, body);
          }
        }
        const draft = normalizeDraft(currentRaw, { id: currentRaw.id });
        checkBaseRevision(draft, body);
        const { candidate, graphCheck, shape, diff, applied } = computeCandidateFromOps(
          core,
          draft,
          opsInfo.ops,
          ctx,
        );
        if (!graphCheck.ok || !shape.ok) {
          const problems = [...(shape.problems || []), ...(graphCheck.problems || [])].slice(0, 12);
          throw new HttpError(
            400,
            problems[0]?.message || '改图后校验失败',
            graphCheck.code || shape.code || 'draft_graph_invalid',
            { problems },
          );
        }
        if (diff.impact.risk === 'high' && body.riskAck !== true) {
          throw new HttpError(422, '高风险改动需要确认后再应用', 'patch_confirm_required', {
            impact: diff.impact,
          });
        }
        const { bound, thread, turn } = await createDerivedDraft(core, candidate, draft, {
          sourceType: 'run-snapshot',
          reqId,
          summary: opsInfo.summary || diff.summary,
        });
        audit(core, 'draft', 'draft.created', {
          draft: bound,
          detail: { derivedFrom: draft.id, appliesToRun: false, source },
        });
        publish(
          core,
          bound.threadId,
          'draft.created',
          { draft: slimDraftForEvent(publicDraft(bound)) },
          { draftId: bound.id },
        );
        if (turn)
          publish(core, bound.threadId, 'turn.created', { turn: publicTurn(turn) }, { draftId: bound.id });
        if (thread)
          publish(
            core,
            bound.threadId,
            'thread.updated',
            { thread: publicThread(thread) },
            { draftId: bound.id },
          );
        publish(
          core,
          bound.threadId,
          'draft.updated',
          {
            draft: slimDraftForEvent(publicDraft(bound, { runExists: (x) => Boolean(lookupRun(core, x)) })),
            revision: bound.revision,
            status: draftStatusFor(core, bound),
            changedFields: ['graph'],
          },
          { draftId: bound.id },
        );
        publishDraftGraphEvents(core, bound, null, { created: true });
        return {
          ok: true,
          applied: true,
          revision: bound.revision,
          draft: publicDraft(bound, { runExists: (x) => Boolean(lookupRun(core, x)) }),
          graphView: draftGraphView(bound),
          diff,
          appliedOps: opsInfo.ops,
          impact: { ...diff.impact, appliesToRun: false },
          validation: { ok: true, problems: [] },
          warnings: [...(opsInfo.warnings || []), ...(applied?.warnings || [])],
          source,
          summary: opsInfo.summary || diff.summary,
        };
      });
    }

    const result = await core.drafts.withLock(() => {
      const draft = core.drafts.get(id);
      if (!draft) throw new HttpError(404, '找不到这份草稿', 'draft_missing');
      if (reqId && (draft.appliedRequestIds || []).includes(reqId)) {
        return {
          draft,
          reused: true,
          diff: null,
          appliedOps: opsInfo.ops,
          impact: { risk: 'low', agentCallsBefore: 0, agentCallsAfter: 0, summary: '重复请求，复用首次结果' },
          validation: { ok: true, problems: [] },
        };
      }
      assertDraftMutable(core, draft);
      checkBaseRevision(draft, body);
      if (draft.revision >= 9999) throw new HttpError(400, '草稿版本号已达上限', 'draft_revision_exhausted');
      const before = normalizeDraft(draft, { id: draft.id });
      const { candidate, graphCheck, shape, diff, applied } = computeCandidateFromOps(
        core,
        before,
        opsInfo.ops,
        ctx,
      );
      if (!graphCheck.ok || !shape.ok) {
        const problems = [...(shape.problems || []), ...(graphCheck.problems || [])].slice(0, 12);
        throw new HttpError(
          400,
          problems[0]?.message || '改图后校验失败',
          graphCheck.code || shape.code || 'draft_graph_invalid',
          { problems },
        );
      }
      if (diff.impact.risk === 'high' && body.riskAck !== true) {
        throw new HttpError(422, '高风险改动需要确认后再应用', 'patch_confirm_required', {
          impact: diff.impact,
          requiresRiskAck: true,
        });
      }
      const beforeHash = semanticHash(before);
      const afterHash = semanticHash(candidate);
      const semanticChanged = beforeHash !== afterHash;
      const now = nowIso();
      candidate.revision = draft.revision + 1;
      candidate.updatedAt = now;
      candidate.threadId = draft.threadId;
      candidate.turnId = draft.turnId;
      candidate.turn = draft.turn;
      if (semanticChanged) {
        candidate.confirmedRevision = null;
        candidate.confirmedHash = null;
        candidate.confirmedAt = null;
        candidate.confirmedBy = null;
      }
      const summary = opsInfo.summary || diff.summary;
      candidate.history = appendHistoryMeta(
        { ...candidate, history: draft.history },
        { at: now, source: 'patch', summary, hash: afterHash },
      );
      if (reqId) {
        candidate.appliedRequestIds = [...(draft.appliedRequestIds || []), reqId].slice(-10);
      }
      core.drafts.put(candidate);
      core.drafts.save();
      boundDraftHistory(core, candidate, { source: 'patch', summary });
      return {
        draft: core.drafts.get(draft.id),
        reused: false,
        diff,
        validation: {
          ok: graphCheck.ok && shape.ok,
          problems: [...(shape.problems || []), ...(graphCheck.problems || [])].slice(0, 12),
        },
        applied,
        semanticChanged,
        before,
        fields: changedFieldsOf(before, candidate),
      };
    });
    if (result.reused) {
      return {
        ok: true,
        applied: true,
        reused: true,
        revision: result.draft.revision,
        draft: publicDraft(result.draft, { runExists: (x) => Boolean(lookupRun(core, x)) }),
        graphView: draftGraphView(result.draft),
        diff: result.diff,
        appliedOps: result.appliedOps,
        impact: result.impact,
        validation: result.validation,
      };
    }
    const pub = publicDraft(result.draft, { runExists: (x) => Boolean(lookupRun(core, x)) });
    audit(core, 'draft', 'draft.patch_applied', {
      draft: result.draft,
      detail: {
        source,
        risk: result.diff.impact.risk,
        ops: opsInfo.ops
          .map((o) => String(o.op || ''))
          .join(',')
          .slice(0, 120),
        instructionChars,
        summary: opsInfo.summary || result.diff.summary,
      },
    });
    audit(core, 'draft', 'draft.updated', {
      draft: result.draft,
      detail: {
        summary: opsInfo.summary || result.diff.summary,
        source: 'patch',
        risk: result.diff.impact.risk,
      },
    });
    publish(
      core,
      result.draft.threadId,
      'draft.patch_applied',
      {
        draftId: result.draft.id,
        revision: result.draft.revision,
        appliedOps: opsInfo.ops.map((o) => String(o.op || '')).slice(0, 32),
        diffSummary: result.diff.summary,
        source,
        risk: result.diff.impact.risk,
      },
      { draftId: result.draft.id },
    );
    publish(
      core,
      result.draft.threadId,
      'draft.updated',
      {
        draft: slimDraftForEvent(pub),
        revision: result.draft.revision,
        status: draftStatusFor(core, result.draft),
        changedFields: result.fields,
      },
      { draftId: result.draft.id },
    );
    publishDraftGraphEvents(core, result.draft, result.diff);
    return {
      ok: true,
      applied: true,
      revision: result.draft.revision,
      draft: pub,
      graphView: draftGraphView(result.draft),
      diff: result.diff,
      appliedOps: opsInfo.ops,
      impact: result.diff.impact,
      validation: result.validation,
      warnings: [...(opsInfo.warnings || []), ...(result.applied?.warnings || [])],
      source,
      summary: opsInfo.summary || result.diff.summary,
      ...(opsInfo.llm ? { llm: opsInfo.llm } : {}),
    };
  } catch (error) {
    auditRejected(
      error,
      Array.isArray(body.ops) ? 'ops' : 'nl',
      typeof body.instruction === 'string' ? body.instruction.length : 0,
    );
    throw error;
  }
}

function diffSafeImpact() {
  return {
    nodesAdded: 0,
    nodesRemoved: 0,
    nodesChanged: 0,
    edgesAdded: 0,
    edgesRemoved: 0,
    agentCallsBefore: 0,
    agentCallsAfter: 0,
  };
}

export async function replanDraft(core, id, body = {}, options = {}) {
  ensureDraftStores(core);
  throwIfAborted(options.signal);
  const raw = requireDraftRaw(core, id);
  assertDraftMutable(core, raw);
  checkBaseRevision(raw, body);
  const mode = body.mode === 'apply' ? 'apply' : 'preview';
  const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : '';
  if (instruction.length > 2000) throw new HttpError(400, 'instruction 最多 2000 字', 'patch_too_large');
  const basePrompt = raw.prompt || raw.title || '';
  const prompt = instruction
    ? `${basePrompt}\n\n修改要求：${instruction}`.trim().slice(0, 8000)
    : basePrompt || raw.title || '重新规划';
  if (!prompt) throw new HttpError(400, '草稿没有可重新规划的需求文本', 'draft_invalid');
  // H2：续规划草稿的「重新规划」必须保持续规划语义：只排剩余/新增步骤、保留已完成成果与上下文，
  // 绝不能退化成全量重规划把已完成步骤重新执行。
  const followupMeta = raw.followup && raw.followup.mode === 'continue' ? raw.followup : null;
  let planned = null;
  let candidate = null;
  if (followupMeta) {
    const roster = await rosterFor(core);
    const available = new Set(roster.filter((item) => item.detected !== false).map((item) => item.id));
    const allowed = (Array.isArray(raw.defaults?.harnesses) ? raw.defaults.harnesses : [])
      .filter((id) => typeof id === 'string' && available.has(id))
      .slice(0, 8);
    const completed = Array.isArray(followupMeta.completed) ? followupMeta.completed : [];
    const runLike = {
      id: followupMeta.sourceRunId || '',
      prompt: followupMeta.originalPrompt || basePrompt || '',
      projectId: raw.target?.projectId || '',
      cwd: raw.target?.cwd || '',
      workspace: typeof raw.target?.workspace === 'string' ? raw.target.workspace : raw.target?.cwd || '',
      threadId: raw.threadId || '',
      harnessIds: allowed,
      // 重新规划是「按新修改要求重排剩余/新增步骤」：确定性回退直接按新指令给出新步骤，
      // 不搬旧续规划草稿里可能过时的节点；LLM 主规划仍拿原需求/最新要求/已完成成果。
      graph: { tasks: [] },
    };
    const nextInstruction = prompt.slice(0, 8000) || '按新要求继续';
    const plan = await planContinuation(core, {
      run: runLike,
      instruction: nextInstruction,
      completed,
      allowed,
      roster,
      signal: options.signal || null,
    });
    throwIfAborted(options.signal);
    const nodeCount = plan.nodes.filter((node) => ['agent', 'verify'].includes(node.kind || 'agent')).length;
    const estimates = {
      agentCalls: nodeCount,
      minAgentCalls: nodeCount,
      maxAgentCalls: nodeCount,
      planningCalls: plan.llm ? 1 : 0,
      note: '续规划只估算接下来步骤，不含已完成步骤',
    };
    const rationale = { ...(plan.rationale || {}), estimates, assignment: [] };
    const planner = { ...plan.planner, plannedAt: plan.planner?.plannedAt || nowIso() };
    candidate = normalizeDraft(
      {
        schema: 1,
        graphVersion: 1,
        source: raw.source,
        title: cleanTitle(plan.title || raw.title || nextInstruction, 60) || raw.title || '续规划',
        prompt: nextInstruction,
        graph: { tasks: plan.nodes },
        defaults: {
          ...(raw.defaults || {}),
          harnesses: allowed.length ? allowed : raw.defaults?.harnesses || [],
        },
        params: raw.params,
        promptTemplate: raw.promptTemplate,
        rationale,
        planner,
        followup: {
          ...followupMeta,
          mode: 'continue',
          sourceRunId: followupMeta.sourceRunId || '',
          completedCount: Number(followupMeta.completedCount) || completed.length,
          completed,
          originalPrompt: followupMeta.originalPrompt || '',
          instructionSummary: cleanTitle(redact(nextInstruction), 200),
          fallback: plan.planner?.fallback?.reason || '',
          at: nowIso(),
        },
        derivedFromDraftId: raw.derivedFromDraftId || null,
        target: raw.target,
        materials: raw.materials,
        templateId: raw.templateId,
        templateVersion: raw.templateVersion,
        id: raw.id,
        threadId: raw.threadId,
        turnId: raw.turnId,
        turn: raw.turn,
        revision: raw.revision,
        updatedAt: raw.updatedAt,
      },
      { id: raw.id },
    );
    planned = {
      draft: candidate,
      plan: {
        estimates,
        complexity: null,
        warnings: (rationale.warnings || [])
          .map((item) => (typeof item === 'string' ? item : item?.text || ''))
          .filter(Boolean),
        problems: [],
        fallback: plan.planner?.fallback || null,
      },
    };
  } else {
    planned = await buildDraftPlan(
      core,
      {
        prompt,
        harnessIds: raw.defaults?.harnesses || [],
        planMode: body.planMode || 'auto',
        ...(body.moduleId ? { moduleId: body.moduleId } : {}),
        ...(raw.defaults?.budget ? { budget: raw.defaults.budget } : {}),
        ...(raw.materials?.length ? { materials: raw.materials } : {}),
      },
      raw.target || {},
      { signal: options.signal || null },
    );
    throwIfAborted(options.signal);
    candidate = normalizeDraft(
      {
        ...planned.draft,
        id: raw.id,
        threadId: raw.threadId,
        turnId: raw.turnId,
        turn: raw.turn,
        revision: raw.revision,
        source: raw.source,
        // 同一份草稿重新规划仍保持用户原先的完全访问意图（并继续在计划卡可见、确认时才授权）；
        // 续规划分支不带 permissions，默认 false。
        permissions: { fullAccess: raw.permissions?.fullAccess === true },
        target: raw.target,
        materials: raw.materials,
        templateId: raw.templateId,
        templateVersion: raw.templateVersion,
        rationale: planned.draft.rationale || raw.rationale,
        planner: planned.draft.planner || raw.planner,
        updatedAt: raw.updatedAt,
      },
      { id: raw.id },
    );
  }
  const harnessIds = currentHarnessIds(core);
  const shape = validateDraftShape(candidate);
  const graphCheck = validateDraftGraph(candidate.graph.tasks, {
    harnessIds,
    rawTasks: candidate.graph.tasks,
  });
  const diff = diffDrafts(raw, candidate, {
    agentCallsBefore: countAgents(raw.graph.tasks),
    agentCallsAfter: countAgents(candidate.graph.tasks),
    budgetCeiling: budgetCeilingOf(core),
  });
  const validation = {
    ok: shape.ok && graphCheck.ok,
    problems: [...(shape.problems || []), ...(graphCheck.problems || [])].slice(0, 12),
  };
  if (!validation.ok) {
    throw new HttpError(
      400,
      validation.problems[0]?.message || '重新规划结果不合法',
      graphCheck.code || shape.code || 'draft_invalid',
      { problems: validation.problems },
    );
  }
  const planInfo = {
    planner: candidate.planner,
    rationale: candidate.rationale,
    estimates: candidate.rationale?.estimates || planned.plan?.estimates || null,
    complexity: planned.plan?.complexity || null,
    warnings: planned.plan?.warnings || [],
    problems: planned.plan?.problems || [],
    fallback: planned.plan?.fallback || candidate.planner?.fallback || null,
  };
  if (mode === 'preview') {
    throwIfAborted(options.signal);
    return {
      ok: true,
      applied: false,
      revision: raw.revision,
      plan: planInfo,
      proposedDraft: publicDraft(candidate, { runExists: (x) => Boolean(lookupRun(core, x)) }),
      draftPreview: publicDraft(candidate, { runExists: (x) => Boolean(lookupRun(core, x)) }),
      graphView: draftGraphView(candidate),
      diff,
      impact: diff.impact,
      validation,
      source: 'replan',
    };
  }
  if (body.target === 'new-draft') {
    throwIfAborted(options.signal);
    const { bound, thread, turn } = await createDerivedDraft(core, candidate, raw, {
      sourceType: 'auto-plan',
      summary: '重新规划并另存新草稿',
    });
    audit(core, 'draft', 'draft.created', {
      draft: bound,
      detail: { derivedFrom: raw.id, source: 'replan' },
    });
    publish(
      core,
      bound.threadId,
      'draft.created',
      { draft: slimDraftForEvent(publicDraft(bound)) },
      { draftId: bound.id },
    );
    if (turn)
      publish(core, bound.threadId, 'turn.created', { turn: publicTurn(turn) }, { draftId: bound.id });
    if (thread)
      publish(
        core,
        bound.threadId,
        'thread.updated',
        { thread: publicThread(thread) },
        { draftId: bound.id },
      );
    publish(
      core,
      bound.threadId,
      'plan.updated',
      { draftId: bound.id, revision: bound.revision, source: bound.source, planner: bound.planner },
      { draftId: bound.id },
    );
    publish(
      core,
      bound.threadId,
      'draft.updated',
      {
        draft: slimDraftForEvent(publicDraft(bound)),
        revision: bound.revision,
        status: draftStatusFor(core, bound),
        changedFields: ['graph'],
      },
      { draftId: bound.id },
    );
    publishDraftGraphEvents(core, bound, null, { created: true });
    return {
      ok: true,
      applied: true,
      created: true,
      revision: bound.revision,
      plan: planInfo,
      draft: publicDraft(bound, { runExists: (x) => Boolean(lookupRun(core, x)) }),
      graphView: draftGraphView(bound),
      thread: thread ? publicThread(thread) : null,
      turn: turn ? publicTurn(turn) : null,
      diff,
      impact: diff.impact,
      validation: { ok: true, problems: [] },
      source: 'replan',
    };
  }
  throwIfAborted(options.signal);
  const result = await core.drafts.withLock(() => {
    throwIfAborted(options.signal);
    const draft = core.drafts.get(id);
    if (!draft) throw new HttpError(404, '找不到这份草稿', 'draft_missing');
    assertDraftMutable(core, draft);
    checkBaseRevision(draft, body);
    if (draft.revision >= 9999) throw new HttpError(400, '草稿版本号已达上限', 'draft_revision_exhausted');
    const before = normalizeDraft(draft, { id: draft.id });
    const next = normalizeDraft(candidate, { id: draft.id, now: nowIso() });
    const now = nowIso();
    next.revision = draft.revision + 1;
    next.updatedAt = now;
    next.threadId = draft.threadId;
    next.turnId = draft.turnId;
    next.turn = draft.turn;
    next.confirmedRevision = null;
    next.confirmedHash = null;
    next.confirmedAt = null;
    next.confirmedBy = null;
    next.history = appendHistoryMeta(
      { ...next, history: draft.history },
      { at: now, source: 'replan', summary: '重新规划', hash: semanticHash(next) },
    );
    core.drafts.put(next);
    core.drafts.save();
    boundDraftHistory(core, next, { source: 'replan', summary: '重新规划' });
    return {
      draft: core.drafts.get(draft.id),
      before,
      diff: diffDrafts(before, next, {
        agentCallsBefore: countAgents(before.graph.tasks),
        agentCallsAfter: countAgents(next.graph.tasks),
        budgetCeiling: budgetCeilingOf(core),
      }),
    };
  });
  audit(core, 'draft', 'draft.updated', {
    draft: result.draft,
    detail: { source: 'replan', summary: '重新规划' },
  });
  publish(
    core,
    result.draft.threadId,
    'plan.updated',
    {
      draftId: result.draft.id,
      revision: result.draft.revision,
      source: result.draft.source,
      planner: result.draft.planner,
    },
    { draftId: result.draft.id },
  );
  publish(
    core,
    result.draft.threadId,
    'draft.updated',
    {
      draft: slimDraftForEvent(publicDraft(result.draft, { runExists: (x) => Boolean(lookupRun(core, x)) })),
      revision: result.draft.revision,
      status: draftStatusFor(core, result.draft),
      changedFields: ['graph', 'defaults', 'title'],
    },
    { draftId: result.draft.id },
  );
  publishDraftGraphEvents(core, result.draft, result.diff);
  return {
    ok: true,
    applied: true,
    revision: result.draft.revision,
    plan: planInfo,
    draft: publicDraft(result.draft, { runExists: (x) => Boolean(lookupRun(core, x)) }),
    graphView: draftGraphView(result.draft),
    diff: result.diff,
    impact: result.diff.impact,
    validation: { ok: true, problems: [] },
    source: 'replan',
  };
}

export function getDraftVersion(core, id, revision) {
  ensureDraftStores(core);
  const draft = requireDraftRaw(core, id);
  const rev = Number(revision);
  if (!Number.isInteger(rev) || rev < 1 || rev > 9999) {
    throw new HttpError(400, '版本号必须是 1–9999 的整数', 'draft_revision_invalid');
  }
  const snapshot = core.drafts.readHistory(draft.id, rev);
  if (!snapshot || !snapshot.draft) {
    throw new HttpError(404, '找不到这个历史版本', 'draft_revision_missing');
  }
  const normalized = normalizeDraft(
    {
      ...snapshot.draft,
      id: draft.id,
      threadId: draft.threadId,
      turnId: draft.turnId,
      turn: draft.turn,
      revision: snapshot.revision || rev,
    },
    { id: draft.id },
  );
  return {
    draftId: draft.id,
    currentRevision: draft.revision,
    revision: snapshot.revision || rev,
    at: snapshot.at || '',
    source: snapshot.source || '',
    summary: snapshot.summary || '',
    hash: snapshot.hash || '',
    draft: publicDraft(normalized, { runExists: (x) => Boolean(lookupRun(core, x)) }),
  };
}

export function diffDraftVersions(core, id, { from, to } = {}) {
  ensureDraftStores(core);
  const draft = requireDraftRaw(core, id);
  const targetRev = to === undefined || to === null || to === '' ? draft.revision : Number(to);
  const sourceRev =
    from === undefined || from === null || from === '' ? Math.max(1, targetRev - 1) : Number(from);
  if (
    !Number.isInteger(targetRev) ||
    targetRev < 1 ||
    targetRev > 9999 ||
    !Number.isInteger(sourceRev) ||
    sourceRev < 1 ||
    sourceRev > 9999
  ) {
    throw new HttpError(400, '版本号必须是 1–9999 的整数', 'draft_revision_invalid');
  }
  const loadRev = (rev) => {
    if (rev === draft.revision) return normalizeDraft(draft, { id: draft.id });
    const snap = getDraftVersion(core, id, rev);
    return normalizeDraft(
      { ...snap.draft, id: draft.id, threadId: draft.threadId, turnId: draft.turnId, turn: draft.turn },
      { id: draft.id },
    );
  };
  const before = loadRev(sourceRev);
  const after = loadRev(targetRev);
  const diff = diffDrafts(before, after, {
    agentCallsBefore: countAgents(before.graph.tasks),
    agentCallsAfter: countAgents(after.graph.tasks),
    budgetCeiling: budgetCeilingOf(core),
  });
  return { draftId: draft.id, from: sourceRev, to: targetRev, diff, impact: diff.impact };
}

export async function confirmDraft(core, id, body = {}) {
  ensureDraftStores(core);
  if (body.confirm !== true) throw new HttpError(400, '确认接口需要显式 confirm:true', 'confirm_required');
  const result = await core.drafts.withLock(() => {
    const draft = core.drafts.get(id);
    if (!draft) throw new HttpError(404, '找不到这份草稿', 'draft_missing');
    if (draft.abandonedAt) throw new HttpError(409, '草稿已放弃', 'draft_abandoned');
    if (body.confirmedRevision !== undefined && body.confirmedRevision !== null) {
      if (!Number.isInteger(Number(body.confirmedRevision)) || Number(body.confirmedRevision) < 1) {
        throw new HttpError(400, 'confirmedRevision 必须是正整数', 'draft_revision_invalid');
      }
      if (Number(body.confirmedRevision) !== Number(draft.revision)) throw staleError(draft);
    }
    const currentHash = semanticHash(draft);
    const consumed = Boolean(draft.consumedByRunId);
    const existing = (draft.confirmations || []).find(
      (item) => item.revision === draft.revision && item.hash === currentHash,
    );
    if (existing) {
      const run = draft.consumedByRunId ? lookupRun(core, draft.consumedByRunId) : null;
      return {
        draft,
        confirmation: {
          revision: existing.revision,
          hash: existing.hash,
          confirmedAt: existing.confirmedAt,
          confirmedBy: existing.confirmedBy,
          reused: true,
          ...(consumed ? { consumed: true } : { consumed: false }),
          ...(existing.runId || draft.consumedByRunId
            ? { runId: existing.runId || draft.consumedByRunId }
            : {}),
          ...(run?.state ? { runState: run.state } : {}),
        },
        reused: true,
        consumed,
      };
    }
    if (draft.consumedByRunId) {
      const run = lookupRun(core, draft.consumedByRunId);
      throw new HttpError(409, '这份草稿已运行过', 'draft_already_consumed', {
        runId: draft.consumedByRunId,
        ...(run ? { runState: run.state } : {}),
      });
    }
    try {
      compileDraft(core, draft, { params: body.params || {} });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(400, String(error?.message || '草稿校验失败'), 'draft_invalid');
    }
    const now = nowIso();
    const record = {
      revision: draft.revision,
      hash: currentHash,
      confirmedBy: 'local-user',
      confirmedAt: now,
      runId: null,
      consumedAt: null,
      ...(typeof body.requestId === 'string' && IDEM_RE.test(body.requestId)
        ? { requestId: body.requestId }
        : {}),
    };
    draft.confirmations = [...(draft.confirmations || []), record].slice(-10);
    draft.confirmedRevision = draft.revision;
    draft.confirmedHash = currentHash;
    draft.confirmedAt = now;
    draft.confirmedBy = 'local-user';
    draft.updatedAt = now;
    core.drafts.put(draft);
    core.drafts.save();
    return {
      draft: core.drafts.get(draft.id),
      confirmation: {
        revision: record.revision,
        hash: record.hash,
        confirmedAt: now,
        confirmedBy: 'local-user',
        reused: false,
      },
      reused: false,
    };
  });
  if (!result.reused) {
    audit(core, 'draft', 'draft.confirmed', {
      draft: result.draft,
      detail: { revision: result.confirmation.revision, hash: result.confirmation.hash },
    });
    publish(
      core,
      result.draft.threadId,
      'draft.confirmed',
      {
        draftId: result.draft.id,
        revision: result.draft.revision,
        hash: result.confirmation.hash,
        confirmedAt: result.confirmation.confirmedAt,
        confirmedBy: result.confirmation.confirmedBy,
      },
      { draftId: result.draft.id },
    );
  }
  return {
    draft: publicDraft(result.draft, { runExists: (x) => Boolean(lookupRun(core, x)) }),
    confirmation: result.confirmation,
    valid: true,
  };
}

function cleanStaleClaim(core, draft) {
  if (!draft.runClaim) return;
  const run = lookupRun(core, draft.runClaim.runId);
  if (run) {
    if (isActiveRun(run)) return;
    draft.runClaim = null;
    return;
  }
  // run 不存在：若锁由已退出进程持有则清理，同进程持有视为有效占位
  if (draft.runClaim.pid && draft.runClaim.pid !== process.pid) {
    let alive = false;
    try {
      process.kill(draft.runClaim.pid, 0);
      alive = true;
    } catch (error) {
      alive = error?.code === 'EPERM';
    }
    if (!alive) draft.runClaim = null;
  }
}

function findActiveRunInThread(core, threadId) {
  if (!threadId) return null;
  try {
    const runs = typeof core.store?.runsOfThread === 'function' ? core.store.runsOfThread(threadId) : [];
    for (const run of runs || []) if (isActiveRun(run)) return run;
  } catch {
    /* ignore */
  }
  try {
    const thread = core.threads.get(threadId);
    if (thread) {
      for (const turn of thread.turns) {
        if (turn.status === 'running' && turn.runId) {
          const run = lookupRun(core, turn.runId);
          if (isActiveRun(run)) return run || { id: turn.runId, state: 'RUNNING' };
        }
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

function confirmationRecord(draft, confirmedRevision) {
  return (draft.confirmations || []).find((item) => item.revision === confirmedRevision) || null;
}

export async function runDraft(
  core,
  id,
  body = {},
  { idempotencyKey = '', trial: optionsTrial = false, allowedHarnessIds = null, autoRun = null } = {},
) {
  ensureDraftStores(core);
  if (body.confirm !== true) throw new HttpError(400, '运行草稿需要显式 confirm:true', 'confirm_required');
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
  const rev = Number(body.confirmedRevision);
  if (!Number.isInteger(rev) || rev < 1 || rev > 9999) {
    throw new HttpError(400, 'confirmedRevision 必须是正整数', 'draft_revision_invalid');
  }
  const idemKey =
    typeof idempotencyKey === 'string' && idempotencyKey
      ? idempotencyKey
      : typeof body.idempotencyKey === 'string'
        ? body.idempotencyKey
        : '';
  if (idemKey && !IDEM_RE.test(idemKey)) {
    throw new HttpError(400, '幂等键格式不正确', 'idempotency_key_invalid');
  }
  const simpleReadonly = Boolean(
    autoRun && autoRun.readonly === true && typeof autoRun.isolatedCwd === 'string' && autoRun.isolatedCwd,
  );
  if (simpleReadonly && !isIsolatedSimpleCwd(autoRun.isolatedCwd)) {
    throw new HttpError(400, '简单任务只读运行目录不可用', 'simple_cwd_invalid');
  }

  let pre;
  try {
    pre = await core.drafts.withLock(() => {
      const draft = core.drafts.get(id);
      if (!draft) throw new HttpError(404, '找不到这份草稿', 'draft_missing');
      // 幂等重放
      if (idemKey) {
        const record = (draft.confirmations || []).find((item) => item.requestId === idemKey && item.runId);
        if (record) {
          const existingRun = lookupRun(core, record.runId);
          if (existingRun) {
            return { reused: true, run: existingRun, draft, confirmation: { ...record, reused: true } };
          }
        }
      }
      if (draft.abandonedAt) throw new HttpError(409, '草稿已放弃', 'draft_abandoned');
      cleanStaleClaim(core, draft);
      if (draft.runClaim) {
        throw new HttpError(409, '这份草稿正在启动运行', 'turn_run_active', { runId: draft.runClaim.runId });
      }
      if (draft.consumedByRunId) {
        const prevRun = lookupRun(core, draft.consumedByRunId);
        if (prevRun && isActiveRun(prevRun)) {
          throw new HttpError(409, '这一轮已经在运行', 'turn_run_active', { runId: prevRun.id });
        }
        if (prevRun && body.rerun !== true) {
          throw new HttpError(409, '这份草稿已运行过，重跑请带 rerun:true', 'draft_already_consumed', {
            runId: prevRun.id,
            runState: prevRun.state,
          });
        }
      }
      const currentHash = semanticHash(draft);
      const record = confirmationRecord(draft, rev);
      let confirmationRevision = record ? record.revision : draft.revision;
      // 只有 active 确认（confirmedRevision/confirmedHash 仍指向当前语义）或对当前版本一步运行才放行；
      // 语义修改/undo 清空 active 确认后，即使内容哈希碰巧回到旧值也不能复用旧确认记录。
      const activeConfirmed =
        draft.confirmedRevision !== null &&
        draft.confirmedHash === currentHash &&
        record !== null &&
        draft.confirmedRevision === record.revision &&
        record.revision <= draft.revision;
      if (record) {
        if (record.hash !== currentHash) {
          throw new HttpError(409, '草稿内容已变化，旧确认失效', 'draft_stale', {
            currentRevision: draft.revision,
            currentHash,
          });
        }
        if (record.revision > draft.revision) {
          throw new HttpError(409, '确认的版本不存在', 'draft_stale', {
            currentRevision: draft.revision,
            currentHash,
          });
        }
        if (!activeConfirmed && rev !== draft.revision) {
          throw new HttpError(409, '草稿已修改或撤销，旧确认失效，请重新确认当前版本', 'draft_stale', {
            currentRevision: draft.revision,
            currentHash,
          });
        }
        if (rev === draft.revision && draft.confirmedRevision !== null && !activeConfirmed) {
          throw new HttpError(409, '草稿已修改，旧确认失效，请重新确认当前版本', 'draft_unconfirmed', {
            currentRevision: draft.revision,
            currentHash,
          });
        }
        confirmationRevision = activeConfirmed ? record.revision : draft.revision;
      } else if (rev !== draft.revision) {
        throw new HttpError(409, '草稿已更新或尚未确认这个版本', 'draft_stale', {
          currentRevision: draft.revision,
          currentHash,
        });
      }
      if (draft.confirmedHash && draft.confirmedHash !== currentHash) {
        throw new HttpError(409, '草稿内容已变化，请重新确认', 'draft_stale', {
          currentRevision: draft.revision,
          currentHash,
        });
      }
      const active = findActiveRunInThread(core, draft.threadId);
      if (active)
        throw new HttpError(409, '这个会话还有运行中的任务', 'turn_run_active', { runId: active.id });
      const thread = draft.threadId ? core.threads.get(draft.threadId) : null;
      if (thread?.archivedAt) throw new HttpError(409, '这个会话已归档', 'thread_archived');
      // G2.3：确认运行是唯一真正授权点——草稿必须显式携带完全访问意图、全局必须允许、
      // 且本次确认必须带 fullAccess + acknowledgeFullAccess；缺任一都拒绝，绝不静默降级/提权。
      const draftFullAccess = draft.permissions?.fullAccess === true;
      const wantsFullAccess = body.fullAccess === true;
      if (draftFullAccess) {
        if (core?.config?.settings?.allowFullAccess !== true) {
          throw new HttpError(
            403,
            '完全访问已在设置里关闭：先在设置里允许，再为单次任务开启',
            'full_access_disabled',
          );
        }
        if (!wantsFullAccess || body.acknowledgeFullAccess !== true) {
          throw new HttpError(
            400,
            '完全访问需要确认运行并显式确认：请确认以完全访问运行，或先在计划卡取消完全访问',
            'full_access_unacknowledged',
          );
        }
      } else if (wantsFullAccess || body.permissions?.fullAccess === true) {
        throw new HttpError(
          400,
          '这份草稿没有申请完全访问；请在输入区勾选后重新发送',
          'full_access_not_requested',
        );
      }
      const isRerun = body.rerun === true && Boolean(draft.consumedByRunId);
      const now = nowIso();
      let runId = newId('run_');
      for (let tries = 0; tries < 5 && lookupRun(core, runId); tries += 1) runId = newId('run_');
      const origin = isRerun ? { kind: 'rerun', parentRunId: draft.consumedByRunId } : { kind: 'user' };
      const compiled = compileDraft(core, draft, {
        params: body.params && typeof body.params === 'object' ? body.params : {},
        ...(allowedHarnessIds ? { allowedHarnessIds } : {}),
        ...(body.timeoutMs && Number.isFinite(Number(body.timeoutMs)) ? { timeoutMs: body.timeoutMs } : {}),
        budget: body.budget && typeof body.budget === 'object' ? body.budget : undefined,
        fullAccess: draftFullAccess,
        acknowledgeFullAccess: draftFullAccess && body.acknowledgeFullAccess === true,
        ...(body.models && typeof body.models === 'object' ? { models: body.models } : {}),
        ...(body.planFallback !== undefined ? { planFallback: body.planFallback } : {}),
        ...(typeof body.synthesize === 'boolean' ? { synthesize: body.synthesize } : {}),
        ...(typeof body.synthesizerId === 'string' ? { synthesizerId: body.synthesizerId } : {}),
        ...(body.qualityModelReview === true ? { qualityModelReview: true } : {}),
        ...(body.workspaceIsolation !== undefined ? { workspaceIsolation: body.workspaceIsolation } : {}),
        confirmedBy: 'local-user',
        confirmedAt: now,
        confirmedHash: currentHash,
        origin,
        parentRunId: isRerun
          ? draft.consumedByRunId
          : draft.followup?.mode === 'continue' && draft.followup?.sourceRunId
            ? draft.followup.sourceRunId
            : undefined,
        materials:
          Array.isArray(body.materials) && body.materials.length
            ? body.materials
            : Array.isArray(draft.materials) && draft.materials.length
              ? draft.materials
              : undefined,
        imports: Array.isArray(body.imports) ? body.imports : undefined,
        dependsOnRuns: Array.isArray(body.dependsOnRuns) ? body.dependsOnRuns : undefined,
        thread: null,
        cwd: body.cwd !== undefined ? undefined : undefined,
      });
      let target;
      if (simpleReadonly) {
        // G4.2：简单只读直跑使用隔离空临时 cwd、受限只读提示词，不接触用户项目、材料、附件或完全访问。
        const isolatedDir = fs.realpathSync.native(autoRun.isolatedCwd);
        compiled.startInput.cwd = isolatedDir;
        compiled.startInput.workspace = '';
        compiled.startInput.projectId = '';
        compiled.startInput.fullAccess = false;
        compiled.startInput.acknowledgeFullAccess = false;
        compiled.startInput.materials = undefined;
        compiled.startInput.imports = undefined;
        compiled.startInput.dependsOnRuns = undefined;
        compiled.startInput.simpleReadonly = true;
        compiled.startInput.readonlyPrefix = SIMPLE_READONLY_PREFIX;
        compiled.startInput.origin = { kind: 'user' };
        // run.prompt 保持用户原话（标题/侧栏/历史可读）；只读指令由运行层拼到实际执行提示前。
        target = { cwd: isolatedDir, workspace: '', projectId: '' };
      } else {
        // 目标运行时再校验（项目归档/根目录变化/ cwd）
        target = resolveDraftTarget(core, {
          projectId: draft.target.projectId,
          cwd: draft.target.cwd,
          workspace: draft.target.workspace,
        });
        compiled.startInput.cwd = target.cwd;
        compiled.startInput.projectId = target.projectId;
        compiled.startInput.workspace = target.workspace;
      }
      let turnNo = draft.turn || 1;
      let runThreadId = draft.threadId || '';
      let previousRunId = '';
      if (isRerun && thread) {
        turnNo = Math.min(thread.latestTurn + 1, 9999);
        const prevTurns = thread.turns || [];
        for (const t of prevTurns) if (t.runId) previousRunId = t.runId;
        if (thread.latestTurn >= 9999) throw new HttpError(409, '这个会话的轮次已达上限', 'turn_limit');
      } else if (thread) {
        // 找同轮上一 run（续写或已有历史）
        const prev = (thread.turns || []).filter((t) => t.turn < turnNo && t.runId).pop();
        previousRunId = prev?.runId || '';
      }
      if (runThreadId) {
        compiled.startInput.thread = {
          id: runThreadId,
          turn: turnNo,
          previousRunId,
          history: '',
        };
      }
      if (body.trial === true || optionsTrial === true) compiled.startInput.kind = 'trial';
      // 原子确认记录 + 占位
      const recordIndex = (draft.confirmations || []).findIndex(
        (item) => item.revision === confirmationRevision && item.hash === currentHash && !item.runId,
      );
      let createdConfirmation = false;
      if (recordIndex === -1) {
        const newRecord = {
          revision: confirmationRevision,
          hash: currentHash,
          confirmedBy: 'local-user',
          confirmedAt: now,
          runId: null,
          consumedAt: null,
          ...(idemKey ? { requestId: idemKey } : {}),
        };
        draft.confirmations = [...(draft.confirmations || []), newRecord].slice(-10);
        createdConfirmation = true;
      } else if (idemKey && !draft.confirmations[recordIndex].requestId) {
        draft.confirmations[recordIndex] = { ...draft.confirmations[recordIndex], requestId: idemKey };
      }
      draft.confirmedRevision = confirmationRevision;
      draft.confirmedHash = currentHash;
      draft.confirmedAt = now;
      draft.confirmedBy = 'local-user';
      draft.runClaim = { runId, at: now, pid: process.pid };
      draft.updatedAt = now;
      core.drafts.put(draft);
      core.drafts.save();
      return {
        reused: false,
        draft: core.drafts.get(draft.id),
        runId,
        compiled,
        confirmation: {
          revision: confirmationRevision,
          hash: currentHash,
          confirmedAt: now,
          confirmedBy: 'local-user',
        },
        createdConfirmation,
        isRerun,
        thread: thread ? { id: thread.id, turn: turnNo, isRerun } : null,
      };
    });
  } catch (error) {
    if (error instanceof HttpError) {
      if (
        error.code === 'draft_stale' ||
        error.code === 'draft_unconfirmed' ||
        error.code === 'full_access_disabled' ||
        error.code === 'full_access_unacknowledged' ||
        error.code === 'full_access_not_requested'
      ) {
        audit(core, 'draft', 'draft.run_rejected', {
          draft: core.drafts.get(id),
          outcome: 'failed',
          detail: { code: error.code },
        });
      }
      throw error;
    }
    throw error;
  }

  if (pre.reused) {
    if (simpleReadonly) cleanupSimpleDir(autoRun.isolatedCwd);
    return {
      reused: true,
      run: publicRun(pre.run),
      thread: null,
      turn: null,
      draft: publicDraft(pre.draft, { runExists: (x) => Boolean(lookupRun(core, x)) }),
      confirmation: {
        revision: pre.confirmation.revision,
        hash: pre.confirmation.hash,
        confirmedAt: pre.confirmation.confirmedAt,
        confirmedBy: pre.confirmation.confirmedBy,
      },
      graphView: boundGraphView(buildGraphView(pre.run)),
    };
  }

  let run;
  try {
    run = await core.orchestrator.start(pre.compiled.startInput, { runId: pre.runId });
    if (simpleReadonly) {
      try {
        core.store?.updateRun?.(run.id, { simpleRun: true });
      } catch {
        /* 兼容假/嵌入式 store：至少内存对象带上标记 */
      }
      run.simpleRun = true;
      scheduleSimpleDirCleanup(core, run.id, autoRun.isolatedCwd);
    }
  } catch (error) {
    if (simpleReadonly) cleanupSimpleDir(autoRun.isolatedCwd);
    try {
      await core.drafts.withLock(() => {
        const cur = core.drafts.get(id);
        if (!cur) return;
        if (cur.runClaim?.runId === pre.runId) cur.runClaim = null;
        if (pre.createdConfirmation) {
          cur.confirmations = (cur.confirmations || []).filter(
            (item) =>
              !(
                item.revision === pre.confirmation.revision &&
                item.hash === pre.confirmation.hash &&
                !item.runId
              ),
          );
        }
        if (cur.confirmedRevision === pre.confirmation.revision && !cur.consumedByRunId) {
          cur.confirmedRevision = null;
          cur.confirmedHash = null;
          cur.confirmedAt = null;
          cur.confirmedBy = null;
        }
        cur.updatedAt = nowIso();
        core.drafts.put(cur);
        core.drafts.save();
      });
    } catch {
      /* 回滚尽力而为 */
    }
    throw error;
  }

  const now = nowIso();
  const final = await core.drafts.withLock(() => {
    const cur = core.drafts.get(id);
    if (!cur) return null;
    cur.runClaim = null;
    cur.consumedByRunId = run.id;
    cur.consumedByRunIds = [...(cur.consumedByRunIds || []), run.id].slice(-5);
    for (const item of cur.confirmations || []) {
      if (item.revision === pre.confirmation.revision && item.hash === pre.confirmation.hash && !item.runId) {
        item.runId = run.id;
        item.consumedAt = now;
      }
    }
    cur.updatedAt = now;
    core.drafts.put(cur);
    core.drafts.save();
    return core.drafts.get(cur.id);
  });

  let updatedThread = null;
  let activeTurn = null;
  // H2：续规划草稿确认启动后，把旧运行的追问链标记为已接续（新运行挂在同一 Thread 下）。
  if (final?.followup?.mode === 'continue' && final.followup.sourceRunId) {
    try {
      const source = lookupRun(core, final.followup.sourceRunId);
      if (source) {
        const prev = source.followup && typeof source.followup === 'object' ? source.followup : {};
        const completedCount = Number(final.followup.completedCount) || 0;
        core.store.updateRun(source.id, {
          followup: {
            ...prev,
            state: 'continued',
            mode: 'continue',
            draftId: final.id,
            newRunId: run.id,
            threadId: final.threadId || prev.threadId || '',
            requestId: final.followup.requestId || prev.requestId || '',
            completedCount,
            instructionSummary: final.followup.instructionSummary || prev.instructionSummary || '',
            at: prev.at || now,
          },
          note: `已中断 · 已按你的新要求接续`,
          noteParts: [{ code: 'followup_continued', params: { count: completedCount } }],
        });
        audit(core, 'run', 'run.followup_continued', {
          draft: final,
          detail: { sourceRunId: source.id, newRunId: run.id, completedCount },
        });
      }
    } catch {
      /* 旧运行链标记失败不影响新运行 */
    }
  }
  if (pre.thread) {
    try {
      updatedThread = await core.threads.withLock(() => {
        const thread = core.threads.get(pre.thread.id);
        if (!thread) return null;
        let turn = thread.turns.find((t) => t.draftId === id && t.turn === pre.thread.turn);
        if (!turn && pre.thread.isRerun) {
          turn = normalizeTurn(
            {
              id: newTurnId(),
              turn: pre.thread.turn,
              promptChars: String(pre.draft.prompt || '').length,
              status: 'running',
              draftId: id,
              runId: run.id,
              createdAt: now,
              updatedAt: now,
            },
            now,
          );
          thread.turns = [...thread.turns, turn].slice(-100);
        }
        if (turn) {
          const t = thread.turns.find((x) => x.id === turn.id);
          if (t) {
            t.status = 'running';
            t.runId = run.id;
            t.updatedAt = now;
          }
          activeTurn = publicTurn(t || turn);
        }
        thread.latestTurn = Math.max(thread.latestTurn || 0, pre.thread.turn);
        thread.turnCount = thread.turns.length;
        thread.updatedAt = now;
        core.threads.put(thread);
        core.threads.save();
        return core.threads.get(thread.id);
      });
    } catch {
      /* 线程回写失败不影响已启动运行 */
    }
  }

  audit(core, 'draft', 'draft.confirmed', {
    draft: final,
    detail: { revision: pre.confirmation.revision, hash: pre.confirmation.hash, runId: run.id, phase: 'run' },
  });
  audit(core, 'run', 'run.started', {
    draft: final,
    detail: {
      runId: run.id,
      mode: run.mode,
      draftId: final?.id || id,
      revision: pre.confirmation.revision,
      hash: pre.confirmation.hash,
      origin: run.origin?.kind || 'user',
      fullAccess: run.permission?.mode === 'full',
      ...(autoRun
        ? {
            autoRun: true,
            autoRunReason: autoRun.reason || 'simple',
            autoRunSource: autoRun.source || 'llm',
            ...(autoRun.readonly === true ? { readonly: true } : {}),
          }
        : {}),
      ...(simpleReadonly ? { simpleRun: true } : {}),
    },
  });
  publish(
    core,
    final?.threadId || '',
    'draft.confirmed',
    {
      draftId: id,
      revision: pre.confirmation.revision,
      hash: pre.confirmation.hash,
      confirmedAt: pre.confirmation.confirmedAt,
      confirmedBy: pre.confirmation.confirmedBy,
      runId: run.id,
    },
    { draftId: id, runId: run.id },
  );
  publish(
    core,
    final?.threadId || '',
    'run.snapshot',
    { run: slimRunForEvent(publicRun(run)) },
    { draftId: id, runId: run.id },
  );

  let graphView;
  try {
    graphView = boundGraphView(buildGraphView(run));
  } catch {
    graphView = draftGraphView(final || pre.draft);
  }
  return {
    run: publicRun(run),
    thread: updatedThread ? publicThread(updatedThread) : null,
    turn: activeTurn,
    draft: publicDraft(final, { runExists: (x) => Boolean(lookupRun(core, x)) }),
    confirmation: pre.confirmation,
    graphView,
    reused: false,
  };
}

export async function abandonDraft(core, id, body = {}) {
  ensureDraftStores(core);
  const result = await core.drafts.withLock(() => {
    const draft = core.drafts.get(id);
    if (!draft) throw new HttpError(404, '找不到这份草稿', 'draft_missing');
    if (draft.abandonedAt) {
      return { draft, already: true };
    }
    cleanStaleClaim(core, draft);
    if (draft.consumedByRunId) {
      const run = lookupRun(core, draft.consumedByRunId);
      if (run && isActiveRun(run))
        throw new HttpError(409, '草稿正在运行中，不能放弃', 'draft_running_readonly');
    }
    if (draft.runClaim) throw new HttpError(409, '草稿正在启动运行，不能放弃', 'draft_running_readonly');
    checkOptionalBaseRevision(draft, body);
    const now = nowIso();
    draft.abandonedAt = now;
    draft.confirmedRevision = null;
    draft.confirmedHash = null;
    draft.confirmedAt = null;
    draft.confirmedBy = null;
    draft.runClaim = null;
    draft.updatedAt = now;
    core.drafts.put(draft);
    core.drafts.save();
    return { draft: core.drafts.get(draft.id), already: false };
  });
  let sourceUpdated = null;
  if (!result.already) {
    audit(core, 'draft', 'draft.abandoned', { draft: result.draft });
    if (
      result.draft.followup?.mode === 'continue' &&
      result.draft.followup?.sourceRunId &&
      !result.draft.consumedByRunId
    ) {
      try {
        const source = lookupRun(core, result.draft.followup.sourceRunId);
        if (source) {
          const prev = source.followup && typeof source.followup === 'object' ? source.followup : {};
          sourceUpdated = core.store.updateRun(source.id, {
            followup: { ...prev, state: 'abandoned', mode: 'continue', draftId: result.draft.id },
            note: '已中断 · 已放弃续规划',
            noteParts: [{ code: 'followup_abandoned', params: {} }],
          });
          audit(core, 'run', 'run.followup_abandoned', {
            draft: result.draft,
            detail: { sourceRunId: source.id, draftId: result.draft.id },
          });
        }
      } catch {
        /* 旧运行标记失败不影响放弃草稿 */
      }
    }
    publish(
      core,
      result.draft.threadId,
      'draft.abandoned',
      { draftId: result.draft.id, revision: result.draft.revision, status: 'abandoned' },
      { draftId: result.draft.id },
    );
  }
  return {
    draft: publicDraft(result.draft, { runExists: (x) => Boolean(lookupRun(core, x)) }),
    status: 'abandoned',
    ...(sourceUpdated ? { sourceRun: publicRun(sourceUpdated) } : {}),
  };
}

export async function undoDraft(core, id, body = {}, options = {}) {
  ensureDraftStores(core);
  const result = await core.drafts.withLock(() => {
    const draft = core.drafts.get(id);
    if (!draft) throw new HttpError(404, '找不到这份草稿', 'draft_missing');
    assertDraftMutable(core, draft);
    checkBaseRevision(draft, body);
    if (draft.revision <= 1) throw new HttpError(400, '没有可撤销的版本', 'draft_revision_invalid');
    if (draft.revision >= 9999) throw new HttpError(400, '草稿版本号已达上限', 'draft_revision_exhausted');
    const toRevision =
      body.toRevision !== undefined && body.toRevision !== null
        ? Number(body.toRevision)
        : draft.revision - 1;
    if (!Number.isInteger(toRevision) || toRevision < 1 || toRevision >= draft.revision) {
      throw new HttpError(400, '撤销目标版本不合法', 'draft_revision_invalid');
    }
    const snapshot = core.drafts.readHistory(draft.id, toRevision);
    if (!snapshot || !snapshot.draft) {
      throw new HttpError(404, '找不到这个历史版本', 'draft_revision_missing');
    }
    const now = nowIso();
    const restored = normalizeDraft(
      {
        ...draft,
        ...snapshot.draft,
        id: draft.id,
        threadId: draft.threadId,
        turnId: draft.turnId,
        turn: draft.turn,
        revision: draft.revision + 1,
        updatedAt: now,
        confirmedRevision: null,
        confirmedHash: null,
        confirmedAt: null,
        confirmedBy: null,
        // 撤销可能回到取消完全访问之前的快照；单次完全访问意图不随撤销复活。
        permissions: { fullAccess: false },
      },
      { id: draft.id, now },
    );
    const hash = semanticHash(restored);
    restored.history = appendHistoryMeta(
      { ...restored, history: draft.history },
      { at: now, source: 'undo', summary: `撤销到 v${toRevision}`, hash },
    );
    enforceAllowedHarnesses(core, restored, options?.allowedHarnessIds);
    enforceValidateDraft(options?.validateDraft, restored);
    core.drafts.put(restored);
    core.drafts.save();
    boundDraftHistory(core, restored, { source: 'undo', summary: `撤销到 v${toRevision}` });
    return { draft: core.drafts.get(draft.id), restoredFrom: toRevision };
  });
  audit(core, 'draft', 'draft.updated', {
    draft: result.draft,
    detail: { source: 'undo', restoredFrom: result.restoredFrom },
  });
  publish(
    core,
    result.draft.threadId,
    'draft.updated',
    {
      draft: slimDraftForEvent(publicDraft(result.draft, { runExists: (x) => Boolean(lookupRun(core, x)) })),
      revision: result.draft.revision,
      status: draftStatusFor(core, result.draft),
      changedFields: ['graph'],
    },
    { draftId: result.draft.id },
  );
  return {
    draft: publicDraft(result.draft, { runExists: (x) => Boolean(lookupRun(core, x)) }),
    graphView: draftGraphView(result.draft),
    restoredFrom: result.restoredFrom,
    revision: result.draft.revision,
  };
}

export async function forkDraft(core, id, body = {}) {
  ensureDraftStores(core);
  const raw = requireDraftRaw(core, id);
  if (
    body.baseRevision !== undefined &&
    body.baseRevision !== null &&
    Number(body.baseRevision) !== Number(raw.revision)
  ) {
    throw staleError(raw);
  }
  const now = nowIso();
  let thread = null;
  let threadId = typeof body.threadId === 'string' && body.threadId ? body.threadId : raw.threadId;
  if (threadId) thread = core.threads.get(threadId);
  const source = normalizeDraft(raw, { id: raw.id });
  const created = await core.drafts.create(
    {
      ...source,
      id: '',
      revision: 1,
      source: 'run-snapshot',
      derivedFromDraftId: raw.id,
      confirmedRevision: null,
      confirmedHash: null,
      confirmedAt: null,
      confirmedBy: null,
      confirmations: [],
      consumedByRunId: null,
      consumedByRunIds: [],
      runClaim: null,
      abandonedAt: null,
      // 派生是新草稿/新轮次：完全不继承原草稿的单次完全访问意图。
      permissions: { fullAccess: false },
      history: [],
      appliedRequestIds: [],
      createdAt: now,
      updatedAt: now,
    },
    { runExists: (x) => Boolean(lookupRun(core, x)), now },
  );
  if (thread) {
    thread = await core.threads.withLock(() => {
      const fresh = core.threads.get(thread.id);
      if (!fresh) return null;
      const turnNo = Math.min(fresh.latestTurn + 1, 9999);
      const turn = normalizeTurn(
        {
          id: newTurnId(),
          turn: turnNo,
          promptChars: String(source.prompt || '').length,
          status: 'draft',
          draftId: created.id,
          runId: null,
          createdAt: now,
          updatedAt: now,
        },
        now,
      );
      fresh.turns = [...fresh.turns, turn].slice(-100);
      fresh.latestTurn = turnNo;
      fresh.turnCount = fresh.turns.length;
      fresh.activeDraftId = created.id;
      fresh.updatedAt = now;
      core.threads.put(fresh);
      core.threads.save();
      return core.threads.get(fresh.id);
    });
  }
  const bound = await core.drafts.withLock(() => {
    const cur = core.drafts.get(created.id);
    if (!cur) return null;
    cur.threadId = thread?.id || '';
    cur.turn = thread ? thread.latestTurn : 1;
    cur.turnId = thread?.turns?.[thread.turns.length - 1]?.id || '';
    cur.history = appendHistoryMeta(cur, {
      at: now,
      source: 'fork',
      summary: `从 ${raw.id} 复制为新草稿`,
      hash: semanticHash(cur),
    });
    core.drafts.put(cur);
    core.drafts.save();
    return core.drafts.get(cur.id);
  });
  boundDraftHistory(core, bound, { source: 'fork', summary: `从 ${raw.id} 复制` });
  audit(core, 'draft', 'draft.created', { draft: bound, detail: { derivedFrom: raw.id } });
  publish(
    core,
    bound.threadId,
    'draft.created',
    { draft: slimDraftForEvent(publicDraft(bound, { runExists: (x) => Boolean(lookupRun(core, x)) })) },
    { draftId: bound.id },
  );
  return {
    draft: publicDraft(bound, { runExists: (x) => Boolean(lookupRun(core, x)) }),
    threadId: bound.threadId || '',
    graphView: draftGraphView(bound),
  };
}

export async function saveTemplate(core, id, body = {}) {
  ensureDraftStores(core);
  const draft = requireDraftRaw(core, id);
  if (draft.abandonedAt) throw new HttpError(409, '草稿已放弃', 'draft_abandoned');
  checkBaseRevision(draft, body);
  if (draft.consumedByRunId) {
    const run = lookupRun(core, draft.consumedByRunId);
    if (run && isActiveRun(run)) throw new HttpError(409, '草稿正在运行中', 'draft_running_readonly');
  }
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 60) throw new HttpError(400, '模板名称需要 1–60 个字符', 'draft_invalid');
  const moduleExpanded = expandModuleCalls(draft.graph.tasks, {
    prompt: draft.prompt || draft.title,
    title: draft.title,
    harnessIds: currentHarnessIds(core),
    roster: currentRoster(core),
    capabilityProfiles: core?.config?.capabilityProfiles?.() || {},
  });
  if (moduleExpanded.problems.length) {
    throw new HttpError(
      400,
      moduleExpanded.problems[0].message,
      moduleExpanded.problems[0].code || 'draft_invalid',
      {
        problems: moduleExpanded.problems.slice(0, 12),
      },
    );
  }
  const expanded = expandComposites(moduleExpanded.tasks, {
    harnessIds: currentHarnessIds(core),
    problems: [],
  });
  if (expanded.problems.length) {
    throw new HttpError(400, expanded.problems[0].message, expanded.problems[0].code || 'draft_invalid', {
      problems: expanded.problems.slice(0, 12),
    });
  }
  const ordinary = expanded.tasks.filter((n) => n.kind !== 'trigger');
  const templatePayload = {
    name,
    description: typeof body.description === 'string' ? body.description.slice(0, 2000) : '',
    domain: typeof body.domain === 'string' ? body.domain : '',
    tags: Array.isArray(body.tags) ? body.tags.slice(0, 8) : [],
    promptTemplate: draft.promptTemplate || draft.prompt || `按「${name}」执行`,
    params: draft.params,
    defaults: draft.defaults,
    graph: { tasks: ordinary },
    reviewPolicy: { independence: 'different-harness' },
  };
  const harnessIds = currentHarnessIds(core);
  const overwrite =
    typeof body.overwriteWorkflowId === 'string' && body.overwriteWorkflowId ? body.overwriteWorkflowId : '';
  let saved;
  if (overwrite) {
    saved = core.workflows.update(overwrite, templatePayload, {
      harnessIds,
      note: typeof body.note === 'string' ? body.note.slice(0, 300) : '',
      source: `draft:${draft.id}`,
    });
    if (!saved.ok)
      throw new HttpError(
        saved.code === 'workflow_missing' ? 404 : 400,
        saved.error,
        saved.code || 'workflow_invalid',
      );
  } else {
    saved = core.workflows.create(templatePayload, { harnessIds });
    if (!saved.ok)
      throw new HttpError(
        saved.code === 'workflow_limit' ? 409 : 400,
        saved.error,
        saved.code || 'workflow_invalid',
      );
  }
  const now = nowIso();
  const updated = await core.drafts.withLock(() => {
    const cur = core.drafts.get(id);
    if (!cur) return null;
    checkBaseRevision(cur, body);
    cur.templateId = saved.workflow.id;
    cur.templateVersion = saved.workflow.version;
    cur.updatedAt = now;
    core.drafts.put(cur);
    core.drafts.save();
    return core.drafts.get(cur.id);
  });
  audit(core, 'draft', 'draft.updated', {
    draft: updated,
    detail: { templateId: saved.workflow.id, templateVersion: saved.workflow.version },
  });
  return {
    status: overwrite ? 200 : 201,
    workflow: saved.workflow,
    draft: { templateId: saved.workflow.id, templateVersion: saved.workflow.version },
  };
}

export async function saveAutomation(core, id, body = {}) {
  ensureDraftStores(core);
  const draft = requireDraftRaw(core, id);
  if (draft.abandonedAt) throw new HttpError(409, '草稿已放弃', 'draft_abandoned');
  checkBaseRevision(draft, body);
  const baseRev = draft.revision;
  const currentHash = semanticHash(draft);
  const activeConfirmed = draft.confirmedHash === currentHash && draft.confirmedRevision !== null;
  if (body.confirm !== true && !activeConfirmed) {
    throw new HttpError(400, '保存自动化需要先确认草稿，或在本次请求带 confirm:true', 'confirm_required');
  }
  const triggerBody = body.trigger && typeof body.trigger === 'object' ? body.trigger : {};
  const draftTriggerNode = (draft.graph?.tasks || []).find((n) => n && n.kind === 'trigger') || null;
  const nodeTrigger =
    draftTriggerNode?.trigger && typeof draftTriggerNode.trigger === 'object' ? draftTriggerNode.trigger : {};
  const trigger =
    draftTriggerNode || triggerBody.type ? { ...nodeTrigger, ...triggerBody } : { ...triggerBody };
  if (
    [
      nodeTrigger.permissions?.sandboxMode,
      triggerBody.permissions?.sandboxMode,
      body.permissions?.sandboxMode,
    ].some((m) => m !== undefined && !['inherit', 'off', 'prefer', 'required'].includes(m))
  ) {
    throw new HttpError(400, '沙箱模式只能是 inherit/off/prefer/required', 'automation_sandbox_invalid');
  }
  const type = trigger.type || 'manual';
  if (type === 'github') {
    throw new HttpError(
      400,
      'GitHub 触发器在 Phase 4 保持关闭（需网络台账与批准）',
      'trigger_type_phase_gated',
    );
  }
  if (!['manual', 'schedule', 'file', 'webhook', 'runComplete', 'mcp'].includes(type)) {
    throw new HttpError(400, '未知触发器类型', 'trigger_type_invalid');
  }
  if (
    body.fullAccess === true ||
    body.permissions?.fullAccess === true ||
    trigger.permissions?.fullAccess === true ||
    nodeTrigger.permissions?.fullAccess === true
  ) {
    audit(core, 'automation', 'automation.rejected', {
      draft,
      outcome: 'failed',
      detail: { code: 'automation_full_access_forbidden' },
    });
    throw new HttpError(409, '自动化不允许完全访问权限', 'automation_full_access_forbidden');
  }
  if (trigger.secret !== undefined) {
    throw new HttpError(400, '密钥不允许写入草稿或模板；请通过触发器接口只写配置', 'trigger_secret_invalid');
  }
  if (type === 'file') {
    const paths = Array.isArray(trigger.files?.paths) ? trigger.files.paths : [];
    if (!paths.length) {
      throw new HttpError(400, '文件触发器至少需要一个监听路径', 'trigger_files_invalid');
    }
  }
  const name =
    typeof body.name === 'string' && body.name.trim()
      ? body.name.trim().slice(0, 60)
      : draft.title || '自动化';
  const saved = await saveTemplate(core, id, {
    baseRevision: baseRev,
    name,
    description: `由草稿 ${id} 保存的自动化模板`,
  });
  if (body.confirm === true && !activeConfirmed) {
    // 先确认模板落盘成功再写确认记录，并在锁内按当前草稿重算 hash，避免并发修改留下脏确认。
    await core.drafts.withLock(() => {
      const cur = core.drafts.get(id);
      if (!cur) throw new HttpError(404, '找不到这份草稿', 'draft_missing');
      if (Number(cur.revision) !== Number(baseRev)) throw staleError(cur);
      const curHash = semanticHash(cur);
      if (cur.confirmedRevision === null || cur.confirmedHash !== curHash) {
        const now = nowIso();
        const record = {
          revision: cur.revision,
          hash: curHash,
          confirmedBy: 'local-user',
          confirmedAt: now,
          runId: null,
          consumedAt: null,
        };
        cur.confirmations = [...(cur.confirmations || []), record].slice(-10);
        cur.confirmedRevision = cur.revision;
        cur.confirmedHash = curHash;
        cur.confirmedAt = now;
        cur.confirmedBy = 'local-user';
        cur.updatedAt = now;
        core.drafts.put(cur);
        core.drafts.save();
      }
    });
  }
  const workflow = saved.workflow;
  const bodyBudget = body.budget && typeof body.budget === 'object' ? body.budget : null;
  const draftBudget =
    draft.defaults?.budget && typeof draft.defaults.budget === 'object' ? draft.defaults.budget : null;
  const nodeBudget = nodeTrigger.budget && typeof nodeTrigger.budget === 'object' ? nodeTrigger.budget : null;
  const mergedBudget = (() => {
    const valid = [draftBudget, nodeBudget, bodyBudget].filter(
      (item) => item && typeof item === 'object' && !Array.isArray(item),
    );
    if (!valid.length) return null;
    const limits = {};
    let policy = '';
    for (const source of valid) {
      if (typeof source.policy === 'string' && source.policy) policy = source.policy;
      if (source.limits && typeof source.limits === 'object' && !Array.isArray(source.limits)) {
        for (const [key, value] of Object.entries(source.limits)) {
          if (['__proto__', 'constructor', 'prototype'].includes(key)) continue;
          limits[key] = value;
        }
      }
    }
    return { ...(policy ? { policy } : {}), limits };
  })();
  const budget = mergedBudget
    ? clampBudgetToCeiling(core?.config?.settings?.budget || {}, mergedBudget)
    : null;
  const now = nowIso();
  const sandboxMode =
    body.permissions?.sandboxMode ||
    triggerBody.permissions?.sandboxMode ||
    nodeTrigger.permissions?.sandboxMode ||
    trigger.permissions?.sandboxMode ||
    'inherit';
  const inboxPolicyMerged = {};
  for (const source of [trigger.inboxPolicy, body.inboxPolicy]) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
    for (const key of ['approvalTimeoutMs', 'onApprovalTimeout', 'notifyOnFailure']) {
      if (Object.prototype.hasOwnProperty.call(source, key)) inboxPolicyMerged[key] = source[key];
    }
  }
  const inboxPolicySource = Object.keys(inboxPolicyMerged).length
    ? inboxPolicyMerged
    : { notifyOnFailure: true };
  const rawTrigger = {
    name: name.slice(0, 60),
    workflowId: workflow.id,
    type,
    enabled: body.enabled !== false && trigger.enabled !== false,
    schedule: trigger.schedule && typeof trigger.schedule === 'object' ? trigger.schedule : { everySec: 900 },
    files: trigger.files && typeof trigger.files === 'object' ? trigger.files : { paths: [] },
    limits:
      trigger.limits && typeof trigger.limits === 'object'
        ? trigger.limits
        : { minIntervalSec: 60, maxRunsPerHour: 6 },
    params: body.params && typeof body.params === 'object' ? body.params : trigger.params || {},
    projectId: draft.target?.projectId || '',
    cwd: draft.target?.cwd || '',
    budget,
    automationVersion: 2,
    workflowVersion: workflow.version,
    workflowFingerprint: workflow.fingerprint || templateFingerprint(workflow),
    permissions: { fullAccess: false, sandboxMode },
    inboxPolicy: inboxPolicySource,
    graphPin: trigger.graphPin === 'latest' ? 'latest' : 'pinned',
    ...(type === 'runComplete' || trigger.runComplete
      ? {
          runComplete:
            trigger.runComplete && typeof trigger.runComplete === 'object' ? trigger.runComplete : {},
        }
      : {}),
    authorizedBy: 'local-user',
    authorizedAt: now,
  };
  const created = core.triggers.create(rawTrigger, {
    workflow: core.workflows.get(workflow.id),
    harnessIds: currentHarnessIds(core),
    validate: (t, ctx) => {
      if (!t.name) return { ok: false, problems: ['触发器需要名字'] };
      if (!ctx.workflow) return { ok: false, problems: ['模板不存在'] };
      if (t.type === 'file' && !t.files.paths.length)
        return { ok: false, problems: ['文件触发器至少一个路径'] };
      return { ok: true, problems: [] };
    },
  });
  if (!created.ok)
    throw new HttpError(
      created.code === 'trigger_limit' ? 409 : 400,
      created.error,
      created.code || 'trigger_invalid',
    );
  try {
    core.triggerManager?.refresh?.();
  } catch {
    /* ignore */
  }
  audit(core, 'automation', 'automation.authorized', {
    draft: { ...draft, templateId: workflow.id },
    detail: {
      automationId: created.trigger.id,
      workflowId: workflow.id,
      workflowVersion: workflow.version,
      triggerType: type,
    },
  });
  return {
    status: 201,
    automation: core.triggerManager?.publicTrigger
      ? core.triggerManager.publicTrigger(created.trigger)
      : {
          id: created.trigger.id,
          name: created.trigger.name,
          workflowId: workflow.id,
          type,
          enabled: created.trigger.enabled,
          authorizedBy: 'local-user',
          authorizedAt: now,
        },
    workflow: { id: workflow.id, version: workflow.version },
    draft: { templateId: workflow.id, templateVersion: workflow.version, confirmed: true },
  };
}

export async function createStandaloneDraft(core, body = {}) {
  ensureDraftStores(core);
  const source = ['blank', 'template', 'run-snapshot'].includes(body.source)
    ? body.source
    : body.templateId
      ? 'template'
      : body.fromRunId
        ? 'run-snapshot'
        : 'blank';
  const target = resolveDraftTarget(core, body, {});
  const now = nowIso();
  let raw = null;
  let template = null;
  if (source === 'template' || body.templateId) {
    const templateId = String(body.templateId || '');
    template = core?.workflows?.get?.(templateId);
    if (!template) throw new HttpError(404, '找不到这个工作流模板', 'workflow_missing');
    raw = {
      schema: 1,
      graphVersion: 1,
      source: 'template',
      title: (body.title || template.name || '模板草稿').slice(0, 60),
      prompt: String(
        body.prompt || template.promptTemplate || `按模板「${template.name || template.id}」执行`,
      ).slice(0, 8000),
      graph: { tasks: (template.graph?.tasks || []).map((t) => ({ ...t })) },
      defaults: body.defaults || template.defaults,
      params: body.params || template.params,
      promptTemplate: template.promptTemplate || '',
      rationale: {
        summary: `使用模板「${template.name || template.id}」创建草稿`,
        reasons: [{ code: 'file_scope', text: `模板：${template.name || template.id}` }],
        warnings: [],
        moduleId: '',
        modules: [],
        assignment: [],
        estimates: {
          agentCalls: (template.graph?.tasks || []).filter((t) => t.kind === 'agent').length,
          minAgentCalls: 0,
          maxAgentCalls: 0,
          planningCalls: 0,
          note: '',
        },
      },
      planner: {
        mode: 'template',
        ruleId: null,
        moduleIds: [],
        harnessId: null,
        usage: null,
        durationMs: 0,
        fallback: null,
        plannedAt: now,
      },
      templateId: template.id,
      templateVersion: template.version,
      target,
      materials: normalizeMaterialsInput(body.materials),
    };
  } else if (source === 'run-snapshot' || body.fromRunId) {
    const run = lookupRun(core, body.fromRunId);
    if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
    const tasks =
      Array.isArray(run.design?.tasks) && run.design.tasks.length
        ? run.design.tasks.map((t) => ({ ...t }))
        : (run.graph?.tasks || []).map((t) => ({
            id: t.id,
            kind: 'agent',
            title: t.title || t.id,
            description: t.description || '',
            assignedHarness: t.assignedHarness || null,
            dependencies: [...(t.dependencies || [])],
          }));
    raw = {
      schema: 1,
      graphVersion: 1,
      source: 'run-snapshot',
      title: String(body.title || run.prompt || '运行快照').slice(0, 60),
      prompt: String(body.prompt || run.prompt || '').slice(0, 8000),
      graph: { tasks },
      defaults: body.defaults || {
        harnesses: run.harnessIds || [],
        mode: 'lead',
        rounds: 2,
        synthesize: true,
        timeoutSec: 0,
        budget: run.budget || null,
      },
      params: body.params || [],
      promptTemplate:
        typeof body.promptTemplate === 'string'
          ? body.promptTemplate.slice(0, 8000)
          : run.workflowSnapshot?.promptTemplate || '',
      rationale: {
        summary: `由运行 ${run.id} 的快照创建草稿`,
        reasons: [{ code: 'file_scope', text: `来源运行：${run.id}` }],
        warnings: [],
        moduleId: '',
        modules: [],
        assignment: [],
        estimates: {
          agentCalls: tasks.filter((t) => t.kind === 'agent').length,
          minAgentCalls: 0,
          maxAgentCalls: 0,
          planningCalls: 0,
          note: '',
        },
      },
      planner: {
        mode: 'blank',
        ruleId: null,
        moduleIds: [],
        harnessId: null,
        usage: null,
        durationMs: 0,
        fallback: null,
        plannedAt: now,
      },
      derivedFromDraftId: run.draftId || null,
      target: {
        ...target,
        projectId: target.projectId || run.projectId || '',
        cwd: target.cwd || run.cwd || '',
      },
      materials: normalizeMaterialsInput(body.materials),
    };
  } else {
    const tasks = Array.isArray(body.graph?.tasks) ? body.graph.tasks : [];
    raw = {
      schema: 1,
      graphVersion: 1,
      source: 'blank',
      title: String(body.title || '空白草稿').slice(0, 60),
      prompt: String(body.prompt || '').slice(0, 8000),
      graph: { tasks },
      defaults: body.defaults || undefined,
      params: body.params || [],
      promptTemplate: typeof body.promptTemplate === 'string' ? body.promptTemplate.slice(0, 8000) : '',
      rationale: {
        summary: '空白草稿：添加节点后确认运行',
        reasons: [],
        warnings: [],
        moduleId: '',
        modules: [],
        assignment: [],
        estimates: {
          agentCalls: tasks.filter((t) => t.kind === 'agent').length,
          minAgentCalls: 0,
          maxAgentCalls: 0,
          planningCalls: 0,
          note: '',
        },
      },
      planner: {
        mode: 'blank',
        ruleId: null,
        moduleIds: [],
        harnessId: null,
        usage: null,
        durationMs: 0,
        fallback: null,
        plannedAt: now,
      },
      target,
      materials: normalizeMaterialsInput(body.materials),
    };
  }
  const draft = await persistNewDraft(core, raw, { source: 'blank', summary: raw.rationale.summary });
  let thread = null;
  let turn = null;
  if (typeof body.threadId === 'string' && core.threads.get(body.threadId)) {
    thread = core.threads.get(body.threadId);
  } else {
    const turnId = newTurnId();
    thread = core.threads.create(
      {
        title: draft.title || '空白草稿',
        projectId: target.projectId,
        cwd: target.cwd,
        workspace: target.workspace,
        origin: { kind: 'user' },
        activeDraftId: draft.id,
        latestTurn: 1,
        turnCount: 1,
        turns: [
          {
            id: turnId,
            turn: 1,
            promptChars: String(body.prompt || '').length,
            status: 'draft',
            draftId: draft.id,
            runId: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
      { now },
    );
    turn = thread.turns[0];
  }
  const bound = await core.drafts.withLock(() => {
    const cur = core.drafts.get(draft.id);
    if (!cur) return null;
    cur.threadId = thread.id;
    cur.turn = turn ? turn.turn : Math.min((thread.latestTurn || 0) + 1, 9999);
    cur.turnId = turn ? turn.id : '';
    core.drafts.put(cur);
    core.drafts.save();
    return core.drafts.get(cur.id);
  });
  audit(core, 'draft', 'draft.created', { draft: bound, detail: { source: bound.source } });
  publish(
    core,
    thread.id,
    'draft.created',
    { draft: slimDraftForEvent(publicDraft(bound, { runExists: (x) => Boolean(lookupRun(core, x)) })) },
    { draftId: bound.id },
  );
  publish(
    core,
    thread.id,
    'draft.updated',
    {
      draft: slimDraftForEvent(publicDraft(bound, { runExists: (x) => Boolean(lookupRun(core, x)) })),
      revision: bound.revision,
      status: draftStatusFor(core, bound),
      changedFields: ['graph'],
    },
    { draftId: bound.id },
  );
  publishDraftGraphEvents(core, bound, null, { created: true });
  return {
    draft: publicDraft(bound, { runExists: (x) => Boolean(lookupRun(core, x)) }),
    graphView: draftGraphView(bound),
    threadId: thread.id,
    turn: turn ? publicTurn(turn) : null,
  };
}

export async function ensureLegacyThread(core, threadId, runs = []) {
  ensureDraftStores(core);
  if (!threadId || core.threads.get(threadId)) return core.threads.get(threadId) || null;
  if (!Array.isArray(runs) || !runs.length) return null;
  const sorted = [...runs].sort((a, b) => (Number(a.turn) || 1) - (Number(b.turn) || 1));
  const first = sorted[0];
  const now = nowIso();
  const id = first.threadId || threadId;
  await core.threads.withLock(() => {
    if (core.threads.get(id)) return;
    core.threads.put({
      id,
      title: String(first.prompt || '').slice(0, 80),
      projectId: first.projectId || '',
      cwd: first.cwd || '',
      workspace: typeof first.workspace === 'string' ? first.workspace : first.cwd || '',
      origin: { kind: 'user' },
      activeDraftId: null,
      latestTurn: sorted.reduce((max, r) => Math.max(max, Number(r.turn) || 1), 1),
      turnCount: sorted.length,
      turns: sorted.slice(-100).map((r) => ({
        id: newTurnId(),
        turn: Number(r.turn) || 1,
        promptChars: String(r.prompt || '').length,
        status: ['COMPLETED'].includes(r.state)
          ? 'completed'
          : r.state === 'CANCELLED'
            ? 'cancelled'
            : ['FAILED', 'TIMED_OUT'].includes(r.state)
              ? 'failed'
              : 'running',
        draftId: null,
        runId: r.id,
        createdAt: r.createdAt || now,
        updatedAt: r.updatedAt || now,
      })),
      createdAt: first.createdAt || now,
      updatedAt: now,
    });
    core.threads.save();
  });
  return core.threads.get(id);
}

/** 旧 API / MCP / CLI 共用的“经草稿确认门运行”：先规划草稿，再一步确认并运行。 */
export async function runPromptViaDraft(core, body = {}, { trial = false } = {}) {
  const created = await createThreadWithPlan(core, body);
  const draft = core.drafts.get(created.draft.id);
  const result = await runDraft(
    core,
    draft.id,
    {
      confirmedRevision: draft.revision,
      confirm: true,
      fullAccess: body.fullAccess === true,
      acknowledgeFullAccess: body.acknowledgeFullAccess === true,
      ...(body.budget ? { budget: body.budget } : {}),
      ...(body.params ? { params: body.params } : {}),
      ...(Array.isArray(body.imports) ? { imports: body.imports } : {}),
      ...(Array.isArray(body.dependsOnRuns) ? { dependsOnRuns: body.dependsOnRuns } : {}),
      ...(body.timeoutMs !== undefined ? { timeoutMs: body.timeoutMs } : {}),
      ...(body.models && typeof body.models === 'object' ? { models: body.models } : {}),
      ...(body.planFallback !== undefined ? { planFallback: body.planFallback } : {}),
      ...(typeof body.synthesize === 'boolean' ? { synthesize: body.synthesize } : {}),
      ...(typeof body.synthesizerId === 'string' ? { synthesizerId: body.synthesizerId } : {}),
      ...(body.qualityModelReview === true ? { qualityModelReview: true } : {}),
      ...(body.workspaceIsolation !== undefined ? { workspaceIsolation: body.workspaceIsolation } : {}),
      trial: trial === true,
    },
    { trial: trial === true },
  );
  return { ...result, planned: created };
}

export async function createLegacyTurnDraft(core, threadId, body = {}) {
  ensureDraftStores(core);
  let id = threadId;
  if (!core.threads.get(id)) {
    let runs = [];
    try {
      runs = core.store?.runsOfThread?.(threadId) || [];
      if (!runs.length) {
        const one = lookupRun(core, threadId);
        if (one) runs = [one];
      }
    } catch {
      runs = [];
    }
    const thread = await ensureLegacyThread(core, threadId, runs);
    if (thread) id = thread.id;
  }
  return createTurnWithPlan(core, id, body);
}

export function deleteDraftsForThread(core, threadId) {
  try {
    const drafts = core.drafts.list().filter((d) => d.threadId === threadId && !d.consumedByRunId);
    if (!drafts.length) return;
    core.drafts.withLock(() => {
      for (const d of drafts) core.drafts.delete(d.id);
      core.drafts.save();
    });
  } catch {
    /* ignore */
  }
}

export { draftDetail, publish, audit };
