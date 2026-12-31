/**
 * H2：续规划核心（LLM 主规划一次 + 严格白名单校验 + 确定性回退）。
 * 被 followup/service.js（首次续规划）与 drafts/service.js（续规划草稿的「重新规划」）共用，
 * 不依赖 drafts/service.js，避免循环引用。
 */
/* eslint-disable complexity, max-lines-per-function -- 续规划核心集中处理 LLM 主规划/严格校验/确定性多级回退，顺序对照 spec。 */
import { nowIso } from '../util.js';
import { HttpError } from '../security.js';
import { validateDraftGraph } from '../drafts/validate.js';
import { callPlannerLlm } from '../planner/llm.js';
import { sanitizeHumanText } from '../planner/structured.js';
import { buildDeterministicContinuationNodes, followupCompletedDigest } from './continuation.js';

const MAX_TASKS_LLM = 32;

export function cleanTitle(value, max = 60) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** 列出当前可用 Harness（带 detected 标记）；供续规划与草稿重规划共用。 */
export async function rosterFor(core) {
  let inspected = null;
  if (typeof core?.config?.listHarnessesAsync === 'function') {
    try {
      inspected = await core.config.listHarnessesAsync();
    } catch {
      inspected = null;
    }
  }
  let list = [];
  if (Array.isArray(inspected) && inspected.length) {
    list = inspected.map((m) => ({
      id: m.id,
      name: m.name || m.id,
      detected: m.detected !== false && m.enabled !== false,
    }));
  } else {
    const merged = core?.config?.mergeHarnesses?.() || [];
    list = merged.map((item) => {
      const m = item?.merged || item;
      return { id: m.id, name: m.name || m.id, detected: m.detected !== false && m.enabled !== false };
    });
  }
  if (!list.length) {
    const direct = core?.config?.listHarnesses?.() || [];
    if (Array.isArray(direct)) {
      list = direct.map((m) => ({
        id: m.id,
        name: m.name || m.id,
        detected: m.detected !== false && m.enabled !== false,
      }));
    }
  }
  return list.filter((item) => item && typeof item.id === 'string' && item.id);
}

/** 续规划规划器：优先 LLM 一次（严格白名单校验），失败/关闭/不合法统一回退确定性最小续规划。 */
export async function planContinuation(
  core,
  { run, instruction, completed, allowed, roster, signal = null, deadlineAt = 0 },
) {
  if (signal?.aborted) throw new HttpError(499, '已取消规划', 'planner_cancelled');
  const deterministic = () =>
    buildDeterministicContinuationNodes(run, {
      instruction,
      harnessIds: allowed,
      rosterIds: roster.filter((item) => item.detected !== false).map((item) => item.id),
      completed,
    });
  const settings = core?.config?.settings?.planner || {};
  const llmEnabled = settings?.llm?.enabled !== 'off';
  const rosterIds = new Set(roster.map((item) => item.id));
  const allowedIds = allowed.length
    ? allowed
    : roster.filter((item) => item.detected !== false).map((item) => item.id);
  const allowedSet = new Set(allowedIds);
  const llmRoster = roster.filter((item) => item.detected !== false && allowedSet.has(item.id));
  const wantedHarness = settings?.llm?.harnessId;
  const llmHarness =
    wantedHarness && rosterIds.has(wantedHarness) && allowedSet.has(wantedHarness)
      ? wantedHarness
      : llmRoster[0]?.id || '';
  const remainingTitles = (Array.isArray(run.graph?.tasks) ? run.graph.tasks : [])
    .filter(
      (task) =>
        task &&
        task.status !== 'COMPLETED' &&
        task.skipped !== true &&
        task.approvalState !== 'pending' &&
        task.askUserState !== 'pending',
    )
    .map((task) => cleanTitle(task.title || task.id, 80))
    .filter(Boolean)
    .slice(0, 16);
  const completedDigest = followupCompletedDigest(completed);
  const fallbackReason = !llmEnabled ? 'off' : !llmHarness ? 'no_harness' : '';
  if (fallbackReason) {
    return {
      nodes: deterministic(),
      mode: 'fallback',
      planner: {
        mode: 'fallback',
        ruleId: 'followup',
        moduleIds: [],
        harnessId: null,
        usage: null,
        durationMs: 0,
        fallback: { from: 'llm', reason: fallbackReason, at: nowIso() },
        plannedAt: nowIso(),
      },
      rationale: {
        summary: completedDigest.length
          ? `已保留 ${completedDigest.length} 步成果，按你的新要求接着做。`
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
  const request = {
    prompt: instruction,
    threadId: '',
    history: [],
    harnessIds: allowedIds,
    roster: llmRoster,
    capabilityProfiles: core?.config?.capabilityProfiles?.() || {},
    scores: null,
    signal: signal || null,
    deadlineAt:
      Number(deadlineAt) ||
      Date.now() +
        Math.max(
          3000,
          Math.min(
            120_000,
            Number(settings?.llm?.totalTimeoutMs) || Number(settings?.llm?.timeoutMs) || 75_000,
          ),
        ),
    materials: [],
    target: {
      projectId: run.projectId || '',
      cwd: run.cwd || '',
      workspace: typeof run.workspace === 'string' ? run.workspace : run.cwd || '',
    },
    constraints: { planMode: 'auto', maxTasks: MAX_TASKS_LLM },
    settings: { planner: settings },
    now: nowIso(),
    llmCall: core?.__plannerLlmCall || null,
    continuation: {
      originalPrompt: String(run.prompt || '').slice(0, 1200),
      latestRequirement: instruction.slice(0, 2000),
      completed: completedDigest,
      remainingTitles,
    },
  };
  const ctx = {
    prompt: instruction,
    title: cleanTitle(instruction, 60),
    roster: llmRoster,
    harnessIds: allowedIds,
    capabilityProfiles: request.capabilityProfiles,
    scores: null,
    requires: [],
    materials: [],
  };
  let llmResult = null;
  try {
    llmResult = await callPlannerLlm({
      core,
      request,
      ctx,
      harnessId: llmHarness,
      signal: signal || null,
      deadlineAt: request.deadlineAt,
    });
  } catch (error) {
    if (signal?.aborted) throw new HttpError(499, '已取消规划', 'planner_cancelled');
    llmResult = { ok: false, reason: 'error', message: String(error?.message || error).slice(0, 200) };
  }
  if (signal?.aborted || llmResult?.reason === 'cancelled') {
    throw new HttpError(499, '已取消规划', 'planner_cancelled');
  }
  if (llmResult?.ok) {
    const completedIds = new Set(completed.map((item) => item.id));
    const nodes = (llmResult.nodes || []).filter((node) => !completedIds.has(node?.id));
    const check = nodes.length
      ? validateDraftGraph(nodes, { harnessIds: allowedIds.length ? allowedIds : undefined })
      : { ok: false, problems: [{ message: '续规划没有给出接下来要做的步骤' }] };
    if (check.ok) {
      const summary =
        sanitizeHumanText(llmResult.rationale?.summary, 500) ||
        sanitizeHumanText(llmResult.summary, 200) ||
        (completedDigest.length
          ? `已保留 ${completedDigest.length} 步成果，按你的新要求接着做。`
          : '按你的新要求接着规划接下来的步骤。');
      const reasons = (Array.isArray(llmResult.rationale?.reasons) ? llmResult.rationale.reasons : [])
        .map((item) => sanitizeHumanText(typeof item === 'string' ? item : item?.text, 200))
        .filter(Boolean)
        .slice(0, 8)
        .map((text) => ({ code: 'followup_plan', text }));
      if (!reasons.length) {
        reasons.push({ code: 'followup_resume', text: '保留已完成成果，只排接下来的步骤' });
      }
      return {
        nodes,
        mode: 'llm',
        title: sanitizeHumanText(llmResult.title, 60) || cleanTitle(instruction, 60),
        planner: {
          mode: 'llm',
          ruleId: 'followup',
          moduleIds: Array.isArray(llmResult.moduleIds) ? llmResult.moduleIds.slice(0, 4) : [],
          harnessId: llmHarness,
          usage: llmResult.usage || null,
          durationMs: llmResult.durationMs || 0,
          fallback: null,
          plannedAt: nowIso(),
        },
        rationale: {
          summary,
          reasons,
          warnings: (llmResult.warnings || [])
            .map((item) => sanitizeHumanText(typeof item === 'string' ? item : item?.text, 200))
            .filter(Boolean)
            .slice(0, 8)
            .map((text) => ({ code: 'followup_warning', text })),
          moduleId: '',
          modules: [],
          assignment: [],
        },
        llm: {
          harnessId: llmHarness,
          usage: llmResult.usage || null,
          durationMs: llmResult.durationMs || 0,
        },
      };
    }
    return {
      nodes: deterministic(),
      mode: 'fallback',
      planner: {
        mode: 'fallback',
        ruleId: 'followup',
        moduleIds: [],
        harnessId: llmHarness,
        usage: llmResult.usage || null,
        durationMs: llmResult.durationMs || 0,
        fallback: {
          from: 'llm',
          reason: 'invalid_output',
          message: String(check.problems?.[0]?.message || '').slice(0, 200),
          at: nowIso(),
        },
        plannedAt: nowIso(),
      },
      rationale: {
        summary: completedDigest.length
          ? `已保留 ${completedDigest.length} 步成果，按你的新要求接着做。`
          : '按你的新要求接着规划接下来的步骤。',
        reasons: [{ code: 'followup_resume', text: '保留已完成成果，只排接下来的步骤' }],
        warnings: [{ code: 'followup_fallback', text: '已使用简化续规划，可确认或手动修改' }],
        moduleId: '',
        modules: [],
        assignment: [],
      },
      llm: { harnessId: llmHarness, usage: llmResult.usage || null, durationMs: llmResult.durationMs || 0 },
    };
  }
  return {
    nodes: deterministic(),
    mode: 'fallback',
    planner: {
      mode: 'fallback',
      ruleId: 'followup',
      moduleIds: [],
      harnessId: llmHarness,
      usage: llmResult?.usage || null,
      durationMs: llmResult?.durationMs || 0,
      fallback: {
        from: 'llm',
        reason: llmResult?.reason || 'error',
        message: String(llmResult?.message || '').slice(0, 200),
        at: nowIso(),
      },
      plannedAt: nowIso(),
    },
    rationale: {
      summary: completedDigest.length
        ? `已保留 ${completedDigest.length} 步成果，按你的新要求接着做。`
        : '按你的新要求接着规划接下来的步骤。',
      reasons: [{ code: 'followup_resume', text: '保留已完成成果，只排接下来的步骤' }],
      warnings: [{ code: 'followup_fallback', text: '已使用简化续规划，可确认或手动修改' }],
      moduleId: '',
      modules: [],
      assignment: [],
    },
    llm: llmHarness
      ? { harnessId: llmHarness, usage: llmResult?.usage || null, durationMs: llmResult?.durationMs || 0 }
      : null,
  };
}
