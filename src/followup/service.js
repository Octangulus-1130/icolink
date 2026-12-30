/**
 * H2：运行中追问 & 断点续规划服务。
 *
 * 流程：运行未终态时立刻安全打断（orchestrator.interruptForFollowup 会 abort/kill 子进程、
 * 取消审批/ask_user 等待并等本次运行真正 settle）→ 提取已完成成果（只认 COMPLETED）→
 * 生成只含剩余/新增步骤的续规划草稿（LLM 主规划一次 + 确定性最小回退）→ 绑定同一 Thread 新 Turn。
 * 运行已终态时自动退回普通同话题下一轮。绝不直接创建 run；确认仍走现有 /api/drafts/:id/run。
 */
/* eslint-disable complexity, max-lines-per-function -- 续规划服务集中处理打断、幂等、并发、LLM/确定性回退与终态下一轮，顺序对照 spec。 */
import { HttpError } from '../security.js';
import { nowIso, redact } from '../util.js';
import { cleanTitle, planContinuation, rosterFor } from './plan.js';
import { isTerminal } from '../status.js';
import { publicRun } from '../store.js';
import { normalizeDraft, newTurnId, DRAFT_ID_RE } from '../drafts/schema.js';
import { normalizeTurn, publicDraft, publicThread, publicTurn } from '../drafts/sanitize.js';
import { draftGraphView } from '../drafts/compile.js';
import { semanticHash } from '../drafts/hash.js';
import { validateDraftGraph } from '../drafts/validate.js';
import { normalizeMaterialsInput } from '../drafts/target.js';
import {
  ensureDraftStores,
  lookupRun,
  ensureLegacyThread,
  createTurnWithPlan,
  audit,
  publish,
} from '../drafts/service.js';
import {
  buildDeterministicContinuationNodes,
  collectCompletedResults,
  continuationBudget,
  followupCompletedDigest,
} from './continuation.js';

const RUN_RE = /^run_[A-Za-z0-9_-]{4,40}$/;
const IDEM_RE = /^[A-Za-z0-9_.:-]{8,128}$/;
const MAX_INSTRUCTION = 8000;

function resolveAllowedHarnesses(roster, run, body) {
  const known = new Map(roster.map((item) => [item.id, item]));
  const available = new Set(roster.filter((item) => item.detected !== false).map((item) => item.id));
  const asked = Array.isArray(body?.harnessIds)
    ? [
        ...new Set(
          body.harnessIds.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()),
        ),
      ].slice(0, 8)
    : [];
  for (const id of asked) {
    const shown = cleanTitle(redact(id), 60);
    if (!known.has(id)) throw new HttpError(400, `无法识别的 Harness：${shown}`, 'harness_unknown');
    if (!available.has(id)) throw new HttpError(400, `这个 Harness 没有安装：${shown}`, 'harness_missing');
  }
  const oldIds = (Array.isArray(run?.harnessIds) ? run.harnessIds : [])
    .filter((id) => typeof id === 'string' && available.has(id))
    .slice(0, 8);
  const allowed = asked.length ? asked : oldIds;
  return { asked, allowed };
}

function findFollowupDraft(core, { requestId, sourceRunId, mode }) {
  if (!requestId) return null;
  let list = [];
  try {
    list = core.drafts?.list?.() || [];
  } catch {
    list = [];
  }
  for (const draft of list) {
    const meta = draft?.followup;
    if (!meta || meta.requestId !== requestId) continue;
    if (sourceRunId && meta.sourceRunId !== sourceRunId) continue;
    if (mode && meta.mode !== mode) continue;
    // 已放弃/已确认运行过的旧草稿不能被幂等重放当作待确认计划卡返回。
    if (draft.abandonedAt || draft.consumedByRunId) continue;
    if (!draft.threadId) continue;
    return draft;
  }
  return null;
}

/** 半写恢复时清理同一旧运行遗留、未被任何 meta 引用的续规划草稿，避免孤儿草稿占用存储。 */
async function abandonStrayContinuationDrafts(core, runId) {
  try {
    if (!core.drafts || typeof core.drafts.withLock !== 'function') return;
    await core.drafts.withLock(() => {
      let changed = false;
      for (const draft of core.drafts.list()) {
        if (!draft || draft.followup?.mode !== 'continue') continue;
        if (draft.followup.sourceRunId !== runId) continue;
        if (draft.consumedByRunId || draft.abandonedAt) continue;
        draft.abandonedAt = nowIso();
        draft.updatedAt = nowIso();
        core.drafts.put(draft);
        changed = true;
      }
      if (changed) core.drafts.save();
    });
  } catch {
    /* 清理失败不影响恢复主流程 */
  }
}

function responseForDraft(core, draft, { mode, reused = false, sourceRun = null } = {}) {
  const thread = draft.threadId ? core.threads?.get?.(draft.threadId) || null : null;
  const turn = thread?.turns?.find((item) => item.id === draft.turnId) || null;
  const pubDraft = publicDraft(draft, { runExists: (id) => Boolean(lookupRun(core, id)) });
  return {
    mode: draft.followup?.mode || mode,
    reused: reused === true,
    sourceRun: sourceRun ? publicRun(sourceRun) : null,
    run: sourceRun ? publicRun(sourceRun) : null,
    draft: pubDraft,
    graphView: draftGraphView(pubDraft),
    plan: {
      planner: pubDraft?.planner || null,
      rationale: pubDraft?.rationale || null,
      estimates: pubDraft?.rationale?.estimates || null,
      warnings: Array.isArray(pubDraft?.rationale?.warnings) ? pubDraft.rationale.warnings : [],
      problems: [],
      complexity: null,
    },
    thread: thread ? publicThread(thread) : null,
    turn: turn ? publicTurn(turn) : null,
    followup: pubDraft?.followup || null,
  };
}

async function ensureThreadForRun(core, run, now) {
  const threadId = run.threadId || run.id;
  let thread = core.threads.get(threadId);
  if (thread) return thread;
  let runs = [];
  try {
    runs = core.store?.runsOfThread?.(threadId) || [];
  } catch {
    runs = [];
  }
  if (!runs.length) runs = [run];
  thread = await ensureLegacyThread(core, threadId, runs);
  if (thread) return thread;
  // 极端兜底：直接建一个线程记录
  await core.threads.withLock(() => {
    if (core.threads.get(threadId)) return;
    core.threads.put({
      id: threadId,
      title: cleanTitle(run.prompt || '会话', 80),
      projectId: run.projectId || '',
      cwd: run.cwd || '',
      workspace: typeof run.workspace === 'string' ? run.workspace : run.cwd || '',
      origin: { kind: 'user' },
      activeDraftId: null,
      latestTurn: Math.max(1, Number(run.turn) || 1),
      turnCount: 1,
      turns: [],
      createdAt: run.createdAt || now,
      updatedAt: now,
    });
    core.threads.save();
  });
  return core.threads.get(threadId) || null;
}

async function createContinuationDraft(core, { run, instruction, requestId, body }) {
  ensureDraftStores(core);
  const now = nowIso();
  const roster = await rosterFor(core);
  const { allowed } = resolveAllowedHarnesses(roster, run, body);
  const thread = await ensureThreadForRun(core, run, now);
  if (!thread) throw new HttpError(500, '无法准备会话线程', 'thread_missing');
  const completed = collectCompletedResults(run);
  const digest = followupCompletedDigest(completed);
  let plan = null;
  try {
    plan = await planContinuation(core, { run, instruction, completed, allowed, roster });
  } catch (error) {
    // 规划器异常也必须给出可确认草稿：确定性最小回退。
    plan = null;
  }
  if (!plan || !Array.isArray(plan.nodes) || !plan.nodes.length) {
    const nodes = buildDeterministicContinuationNodes(run, {
      instruction,
      harnessIds: allowed,
      rosterIds: roster.filter((item) => item.detected !== false).map((item) => item.id),
      completed,
    });
    plan = {
      nodes,
      mode: 'fallback',
      planner: {
        mode: 'fallback',
        ruleId: 'followup',
        moduleIds: [],
        harnessId: null,
        usage: null,
        durationMs: 0,
        fallback: { from: 'llm', reason: 'error', at: now },
        plannedAt: now,
      },
      rationale: {
        summary: digest.length
          ? `已保留 ${digest.length} 步成果，按你的新要求接着做。`
          : '按你的新要求接着规划接下来的步骤。',
        reasons: [{ code: 'followup_resume', text: '保留已完成成果，只排接下来的步骤' }],
        warnings: [{ code: 'followup_fallback', text: '已使用简化续规划，可确认或手动修改' }],
        moduleId: '',
        modules: [],
        assignment: [],
      },
      llm: null,
    };
  }
  const nodeCount = plan.nodes.filter((node) => ['agent', 'verify'].includes(node.kind || 'agent')).length;
  const estimates = {
    agentCalls: nodeCount,
    minAgentCalls: nodeCount,
    maxAgentCalls: nodeCount,
    planningCalls: plan.llm ? 1 : 0,
    note: '续规划只估算接下来步骤，不含已完成步骤',
  };
  const rationale = {
    ...(plan.rationale || {}),
    estimates,
    assignment: [],
  };
  const budget = continuationBudget(run);
  const materials = normalizeMaterialsInput(Array.isArray(body?.materials) ? body.materials : []);
  const rawDraft = {
    schema: 1,
    graphVersion: 1,
    source: 'run-snapshot',
    title: cleanTitle(plan.title || instruction, 60) || '续规划',
    prompt: instruction.slice(0, MAX_INSTRUCTION),
    graph: { tasks: plan.nodes },
    defaults: {
      harnesses: allowed.length ? allowed : [],
      mode: 'lead',
      rounds: 1,
      synthesize: true,
      timeoutSec: Number(run.timeoutMs) > 0 ? Math.round(Number(run.timeoutMs) / 1000) : 0,
      budget,
    },
    params: [],
    promptTemplate: '',
    rationale,
    planner: { ...plan.planner, plannedAt: plan.planner?.plannedAt || now },
    followup: {
      mode: 'continue',
      sourceRunId: run.id,
      sourceDraftId: run.draftId && DRAFT_ID_RE.test(String(run.draftId)) ? String(run.draftId) : '',
      requestId: requestId || '',
      completedCount: digest.length,
      completed: digest,
      originalPrompt: cleanTitle(redact(run.prompt || ''), 1200),
      instructionSummary: cleanTitle(redact(instruction), 200),
      fallback: plan.planner?.fallback?.reason || '',
      at: now,
    },
    derivedFromDraftId: run.draftId && DRAFT_ID_RE.test(String(run.draftId)) ? String(run.draftId) : null,
    target: {
      projectId: run.projectId || '',
      cwd: run.cwd || '',
      workspace: typeof run.workspace === 'string' ? run.workspace : run.cwd || '',
      imports: [],
      dependsOnRuns: [],
    },
    materials,
  };
  const normalized = normalizeDraft(rawDraft, { now });
  const shapeProblems = validateDraftGraph(normalized.graph.tasks, {
    harnessIds: allowed.length ? allowed : undefined,
    rawTasks: rawDraft.graph.tasks,
  });
  if (!shapeProblems.ok) {
    throw new HttpError(
      500,
      `续规划草稿校验失败：${shapeProblems.problems?.[0]?.message || '未知原因'}`,
      'followup_draft_invalid',
    );
  }
  let created;
  try {
    created = core.drafts.create(rawDraft, {
      runExists: (id) => Boolean(lookupRun(core, id)),
      now,
    });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(500, '保存续规划草稿失败', 'followup_draft_failed');
  }
  // 绑定同 Thread 的新 Turn（不创建 run）。
  const turnId = newTurnId();
  let boundThread = null;
  let turn = null;
  try {
    boundThread = await core.threads.withLock(() => {
      const fresh = core.threads.get(thread.id);
      if (!fresh) throw new HttpError(404, '找不到这个会话', 'thread_missing');
      if (fresh.archivedAt) throw new HttpError(409, '这个会话已归档', 'thread_archived');
      if (fresh.latestTurn >= 9999) throw new HttpError(409, '这个会话的轮次已达上限', 'turn_limit');
      const oldActiveId = fresh.activeDraftId;
      if (oldActiveId && oldActiveId !== created.id) {
        const old = core.drafts.get(oldActiveId);
        if (old && !old.consumedByRunId && !old.abandonedAt) {
          old.abandonedAt = now;
          old.confirmedRevision = null;
          old.confirmedHash = null;
          old.confirmedAt = null;
          old.confirmedBy = null;
          old.updatedAt = now;
          core.drafts.put(old);
        }
      }
      const nextTurn = Math.min((Number(fresh.latestTurn) || 0) + 1, 9999);
      turn = normalizeTurn(
        {
          id: turnId,
          turn: nextTurn,
          promptChars: instruction.length,
          status: 'draft',
          draftId: created.id,
          runId: null,
          createdAt: now,
          updatedAt: now,
        },
        now,
      );
      const turns = [...(Array.isArray(fresh.turns) ? fresh.turns : []), turn].slice(-100);
      fresh.turns = turns;
      fresh.latestTurn = nextTurn;
      fresh.turnCount = turns.length;
      fresh.activeDraftId = created.id;
      fresh.updatedAt = now;
      core.threads.put(fresh);
      core.drafts.save();
      core.threads.save();
      return core.threads.get(fresh.id);
    });
  } catch (error) {
    // 线程绑定失败：回滚草稿，避免留下无法确认的孤儿草稿。
    try {
      await core.drafts.withLock(() => {
        core.drafts.delete(created.id);
        core.drafts.save();
      });
    } catch {
      /* ignore */
    }
    throw error;
  }
  const bound = await core.drafts.withLock(() => {
    const cur = core.drafts.get(created.id);
    if (!cur) throw new HttpError(500, '续规划草稿丢失', 'draft_store_error');
    cur.threadId = boundThread.id;
    cur.turnId = turn.id;
    cur.turn = turn.turn;
    cur.updatedAt = now;
    const hash = semanticHash(cur);
    cur.history = [
      ...(Array.isArray(cur.history) ? cur.history : []),
      { revision: cur.revision, at: now, source: 'followup', summary: '按追问续规划', hash },
    ].slice(-20);
    core.drafts.put(cur);
    core.drafts.save();
    return core.drafts.get(cur.id);
  });
  // 旧运行标记：已中断并按新要求接续（保留成果数，不存追问正文）。
  const latestSource = lookupRun(core, run.id) || run;
  const prevMeta =
    latestSource.followup && typeof latestSource.followup === 'object' ? latestSource.followup : {};
  const followupMeta = {
    ...prevMeta,
    state: 'pending',
    mode: 'continue',
    draftId: bound.id,
    newRunId: null,
    threadId: boundThread.id,
    requestId: requestId || '',
    completedCount: digest.length,
    instructionSummary: cleanTitle(redact(instruction), 120),
    at: now,
  };
  core.store.updateRun(latestSource.id, {
    followup: followupMeta,
    note: '已中断 · 已按你的新要求接续',
    noteParts: [{ code: 'followup_planned', params: { count: digest.length } }],
  });
  const sourceNow = lookupRun(core, latestSource.id) || latestSource;
  audit(core, 'draft', 'draft.followup', {
    draft: bound,
    detail: {
      mode: 'continue',
      sourceRunId: sourceNow.id,
      completedCount: digest.length,
      nodeCount: bound.graph?.tasks?.length || 0,
      plannerMode: plan.mode,
      fallback: plan.planner?.fallback?.reason || '',
      instructionChars: instruction.length,
    },
  });
  audit(core, 'run', 'run.followup', {
    draft: bound,
    detail: {
      mode: 'continue',
      sourceRunId: sourceNow.id,
      draftId: bound.id,
      threadId: boundThread.id,
      completedCount: digest.length,
      nodeCount: bound.graph?.tasks?.length || 0,
      plannerMode: plan.mode,
      fallback: plan.planner?.fallback?.reason || '',
      instructionChars: instruction.length,
      requestId: requestId || '',
    },
  });
  try {
    publish(
      core,
      boundThread.id,
      'turn.created',
      { turn: publicTurn(turn) },
      { draftId: bound.id, runId: sourceNow.id },
    );
    publish(
      core,
      boundThread.id,
      'thread.updated',
      { thread: publicThread(boundThread) },
      { draftId: bound.id },
    );
    publish(
      core,
      boundThread.id,
      'draft.created',
      {
        draft: publicDraft(bound, { runExists: (id) => Boolean(lookupRun(core, id)) }),
        revision: bound.revision,
      },
      { draftId: bound.id },
    );
    publish(
      core,
      boundThread.id,
      'plan.updated',
      { draftId: bound.id, revision: bound.revision, source: bound.source, planner: bound.planner },
      { draftId: bound.id },
    );
    publish(
      core,
      boundThread.id,
      'graph.snapshot',
      { graphView: draftGraphView(publicDraft(bound)) },
      { draftId: bound.id },
    );
    publish(
      core,
      boundThread.id,
      'run.snapshot',
      { run: publicRun(sourceNow) },
      { draftId: bound.id, runId: sourceNow.id },
    );
  } catch {
    /* 事件广播失败不影响返回 */
  }
  return responseForDraft(core, bound, { mode: 'continue', reused: false, sourceRun: sourceNow });
}

async function nextTurnDraft(core, { run, instruction, requestId, body }) {
  const now = nowIso();
  const roster = await rosterFor(core);
  const { asked, allowed } = resolveAllowedHarnesses(roster, run, body);
  const thread = await ensureThreadForRun(core, run, now);
  if (!thread) throw new HttpError(500, '无法准备会话线程', 'thread_missing');
  // 同线程还有别的运行中的任务时，普通下一轮也不允许并行启动。
  try {
    const runs = core.store?.runsOfThread?.(thread.id) || [];
    const active = runs.find((item) => item && item.id !== run.id && !isTerminal(item.state));
    if (active) {
      throw new HttpError(409, '这个会话还有运行中的任务', 'turn_run_active', { runId: active.id });
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
  }
  const materials = normalizeMaterialsInput(Array.isArray(body?.materials) ? body.materials : []);
  const planBody = {
    prompt: instruction,
    harnessIds: (asked.length ? asked : allowed).slice(0, 8),
    cwd: run.cwd || '',
    workspace: typeof run.workspace === 'string' ? run.workspace : run.cwd || '',
    projectId: run.projectId || '',
    ...(materials.length ? { materials } : {}),
    ...(body?.budget && typeof body.budget === 'object' ? { budget: body.budget } : {}),
  };
  const created = await createTurnWithPlan(core, thread.id, planBody);
  const draftId = created.draft?.id || '';
  if (!draftId) throw new HttpError(500, '下一轮草稿创建失败', 'draft_store_error');
  // 写入 followup 元数据（mode=next_turn，不出现在“已保留成果”展示里；用于幂等重放）。
  let bound = null;
  try {
    bound = await core.drafts.withLock(() => {
      const cur = core.drafts.get(draftId);
      if (!cur) return null;
      cur.followup = {
        mode: 'next_turn',
        sourceRunId: run.id,
        sourceDraftId: run.draftId && DRAFT_ID_RE.test(String(run.draftId)) ? String(run.draftId) : '',
        requestId: requestId || '',
        completedCount: 0,
        completed: [],
        originalPrompt: '',
        instructionSummary: cleanTitle(redact(instruction), 200),
        fallback: '',
        at: now,
      };
      cur.updatedAt = nowIso();
      core.drafts.put(cur);
      core.drafts.save();
      return core.drafts.get(cur.id);
    });
  } catch {
    bound = core.drafts.get(draftId);
  }
  const finalDraft = bound || core.drafts.get(draftId);
  audit(core, 'run', 'run.followup', {
    draft: finalDraft,
    detail: {
      mode: 'next_turn',
      sourceRunId: run.id,
      draftId,
      threadId: thread.id,
      completedCount: 0,
      plannerMode: finalDraft?.planner?.mode || '',
      fallback: finalDraft?.planner?.fallback?.reason || '',
      instructionChars: instruction.length,
      requestId: requestId || '',
    },
  });
  audit(core, 'draft', 'draft.followup', {
    draft: finalDraft,
    detail: { mode: 'next_turn', sourceRunId: run.id, instructionChars: instruction.length },
  });
  return responseForDraft(core, finalDraft, { mode: 'next_turn', reused: false, sourceRun: null });
}

async function doFollowup(core, runId, { instruction, requestId, body }) {
  let run = lookupRun(core, runId);
  if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
  if (requestId) {
    const existingDraft = findFollowupDraft(core, { requestId, sourceRunId: runId });
    if (existingDraft) {
      const reused = responseForDraft(core, existingDraft, {
        mode: existingDraft.followup?.mode || 'continue',
        reused: true,
        sourceRun: existingDraft.followup?.mode === 'continue' ? run : null,
      });
      return reused;
    }
  }
  let existingMeta = run.followup && typeof run.followup === 'object' ? run.followup : null;
  if (existingMeta && existingMeta.mode === 'continue' && existingMeta.state !== 'abandoned') {
    if (existingMeta.state === 'continued') {
      throw new HttpError(
        409,
        '这条运行已经按你的追问生成过续规划，请在该计划上确认、编辑或放弃',
        'followup_already_used',
        {
          runId,
          draftId: existingMeta.draftId || null,
          newRunId: existingMeta.newRunId || null,
        },
      );
    }
    const boundDraft = existingMeta.draftId ? core.drafts.get(existingMeta.draftId) : null;
    const liveDraft = boundDraft && !boundDraft.abandonedAt && !boundDraft.consumedByRunId;
    if (liveDraft) {
      if (requestId && existingMeta.requestId === requestId) {
        return responseForDraft(core, boundDraft, { mode: 'continue', reused: true, sourceRun: run });
      }
      throw new HttpError(
        409,
        '这条运行已经按你的追问生成过续规划，请在该计划上确认、编辑或放弃',
        'followup_already_used',
        {
          runId,
          draftId: existingMeta.draftId || null,
        },
      );
    }
    // 半写状态恢复：中断后草稿未能生成/已丢失（崩溃、创建失败等），没有可确认的计划卡。
    // 把旧 meta 收成 abandoned，允许对同一运行重新发起续规划，避免永久 409 锁死。
    await abandonStrayContinuationDrafts(core, runId);
    core.store.updateRun(runId, {
      followup: { ...existingMeta, state: 'abandoned', draftId: null, newRunId: null, at: nowIso() },
      note: '已中断 · 已放弃续规划',
      noteParts: [{ code: 'followup_abandoned', params: {} }],
    });
    run = lookupRun(core, runId) || run;
    existingMeta = run.followup && typeof run.followup === 'object' ? run.followup : null;
  }
  // 已终态（且不是“放弃过续规划”的中断运行）→ 普通同话题下一轮。
  if (isTerminal(run.state) && existingMeta?.state !== 'abandoned') {
    return nextTurnDraft(core, { run, instruction, requestId, body });
  }
  // 运行中（或曾被追问中断但放弃/恢复续规划）：先安全打断并等待 settle。
  let settledRun = run;
  if (!isTerminal(run.state)) {
    if (typeof core.orchestrator?.interruptForFollowup !== 'function') {
      throw new HttpError(409, '当前服务不支持运行中追问', 'followup_unavailable');
    }
    const summary = cleanTitle(redact(instruction), 120);
    const interrupted = await core.orchestrator.interruptForFollowup(
      runId,
      {
        requestId: requestId || '',
        instructionSummary: summary,
        threadId: run.threadId || run.id,
        at: nowIso(),
      },
      { timeoutMs: 20_000 },
    );
    settledRun = lookupRun(core, runId) || interrupted.run || run;
  } else {
    settledRun = lookupRun(core, runId) || run;
  }
  try {
    return await createContinuationDraft(core, {
      run: settledRun,
      instruction,
      requestId,
      body,
      mode: 'continue',
    });
  } catch (error) {
    // 已打断但续规划草稿没建成（线程归档/轮次上限/校验或保存失败等）：把旧 meta 收成 abandoned，
    // 保留已中断终态与已完成成果，用户可再次追问或改走普通下一轮，不会卡在 interrupted。
    const latest = lookupRun(core, runId) || settledRun;
    const meta = latest.followup && typeof latest.followup === 'object' ? latest.followup : null;
    if (
      meta &&
      meta.mode === 'continue' &&
      (meta.state === 'interrupted' ||
        (meta.state === 'pending' && (!meta.draftId || !core.drafts.get(meta.draftId))))
    ) {
      try {
        await abandonStrayContinuationDrafts(core, runId);
        core.store.updateRun(runId, {
          followup: { ...meta, state: 'abandoned', draftId: null, newRunId: null, at: nowIso() },
          note: '已中断 · 已放弃续规划',
          noteParts: [{ code: 'followup_abandoned', params: {} }],
        });
      } catch {
        /* 恢复标记失败不覆盖原始错误 */
      }
    }
    throw error;
  }
}

function validateInstructionAndRunId(runId, body, headerKey) {
  if (!RUN_RE.test(String(runId || ''))) throw new HttpError(404, '找不到这次运行', 'run_missing');
  const raw = typeof body?.instruction === 'string' ? body.instruction : '';
  const instruction = raw.trim();
  if (!instruction) {
    throw new HttpError(400, '请先写下你想追问或调整的要求', 'followup_instruction_required');
  }
  if (instruction.length > MAX_INSTRUCTION) {
    throw new HttpError(400, '追问内容最多 8000 字', 'followup_instruction_too_long');
  }
  const idem =
    typeof headerKey === 'string' && headerKey.trim()
      ? headerKey.trim()
      : typeof body?.requestId === 'string' && body.requestId.trim()
        ? body.requestId.trim()
        : '';
  if (idem && !IDEM_RE.test(idem)) {
    throw new HttpError(400, '幂等键格式不正确', 'idempotency_key_invalid');
  }
  return { instruction, requestId: idem };
}

/** 运行中追问/续规划入口（运行终态自动退回普通下一轮）。 */
export async function followupRun(core, runId, body = {}, { idempotencyKey = '' } = {}) {
  ensureDraftStores(core);
  const { instruction, requestId } = validateInstructionAndRunId(runId, body, idempotencyKey);
  const run = lookupRun(core, runId);
  if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
  if (
    typeof body?.projectId === 'string' &&
    body.projectId.trim() &&
    body.projectId.trim() !== (run.projectId || '')
  ) {
    throw new HttpError(409, '追问必须留在原来的项目里', 'followup_project_mismatch');
  }
  if (!core.followupClaims || typeof core.followupClaims !== 'object') core.followupClaims = new Map();
  const claims = core.followupClaims instanceof Map ? core.followupClaims : new Map();
  core.followupClaims = claims;
  const inflight = claims.get(runId);
  if (inflight) {
    if (requestId && inflight.requestId === requestId) return inflight.promise;
    throw new HttpError(409, '这条运行正在处理一次追问，请稍等它完成', 'followup_in_progress');
  }
  const promise = doFollowup(core, runId, { instruction, requestId, body }).finally(() => {
    if (claims.get(runId)?.promise === promise) claims.delete(runId);
  });
  claims.set(runId, { requestId, promise });
  return promise;
}

/** 读取某条运行的续规划状态（刷新/重连恢复待确认计划卡与旧运行成果）。 */
export function getFollowupState(core, runId) {
  ensureDraftStores(core);
  if (!RUN_RE.test(String(runId || ''))) throw new HttpError(404, '找不到这次运行', 'run_missing');
  const run = lookupRun(core, runId);
  if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
  const meta = run.followup && typeof run.followup === 'object' ? run.followup : null;
  let draft = null;
  let graphView = null;
  let plan = null;
  let newRun = null;
  if (meta?.draftId) {
    const rawDraft = core.drafts.get(meta.draftId) || null;
    if (rawDraft && !rawDraft.abandonedAt && !rawDraft.consumedByRunId) {
      const pub = publicDraft(rawDraft, { runExists: (id) => Boolean(lookupRun(core, id)) });
      draft = pub;
      graphView = draftGraphView(pub);
      plan = {
        planner: pub?.planner || null,
        rationale: pub?.rationale || null,
        estimates: pub?.rationale?.estimates || null,
        warnings: Array.isArray(pub?.rationale?.warnings) ? pub.rationale.warnings : [],
      };
    } else if (rawDraft?.consumedByRunId) {
      newRun = lookupRun(core, rawDraft.consumedByRunId) || null;
    }
  }
  return {
    run: publicRun(run),
    followup: meta,
    draft,
    graphView,
    plan,
    newRun: newRun ? publicRun(newRun) : null,
  };
}

export { responseForDraft };
