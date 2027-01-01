/* eslint-disable complexity, max-lines-per-function -- 草稿编译按校验 → 展开 → 任务图检查顺序写成单入口，便于逐步核对错误码。 */
import { HttpError } from '../security.js';
import { clampBudgetToCeiling } from '../budget.js';
import { clampInt } from '../util.js';
import { compileWorkflowTasks, expandDesign, renderText, validateParams } from '../workflows/schema.js';
import { GRAPH_LIMITS, normalizeGraph, validateGraph } from '../task-graph/schema.js';
import { sanitizeWorkflowSnapshot } from '../workflows/run-meta.js';
import { templateFingerprint } from '../workflows/fingerprint.js';
import { normalizeDraft } from './schema.js';
import { validateDraftShape, validateDraftGraph } from './validate.js';
import { expandComposites, expandModuleCalls } from './expand.js';

export function availableHarnessIds(core) {
  try {
    const merged = core?.config?.mergeHarnesses?.() || [];
    const out = [];
    for (const item of merged) {
      const m = item?.merged || item;
      if (!m || typeof m.id !== 'string') continue;
      if (m.detected === false) continue;
      if (m.enabled === false) continue;
      out.push(m.id);
    }
    if (out.length) return out;
    if (!merged.length) {
      const direct = core?.config?.listHarnesses?.() || [];
      if (Array.isArray(direct)) {
        return direct
          .filter((m) => m && typeof m.id === 'string' && m.detected !== false && m.enabled !== false)
          .map((m) => m.id);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function allKnownHarnessIds(core) {
  try {
    const merged = core?.config?.mergeHarnesses?.() || [];
    const out = merged.map((item) => item?.merged?.id || item?.id).filter((id) => typeof id === 'string');
    if (out.length) return out;
    if (!merged.length) {
      const direct = core?.config?.listHarnesses?.() || [];
      if (Array.isArray(direct)) return direct.map((m) => m?.id).filter((id) => typeof id === 'string');
    }
    return out;
  } catch {
    return [];
  }
}

function renderNode(node, values) {
  const rendered = {
    ...node,
    title: renderText(node.title, values),
    description: renderText(node.description, values),
    files: (node.files || []).map((file) => renderText(file, values)),
    condition: node.condition ? { ...node.condition, value: renderText(node.condition.value, values) } : null,
    when: node.when ? { ...node.when, value: renderText(node.when.value, values) } : null,
    params: node.params ? JSON.parse(renderText(JSON.stringify(node.params), values)) : node.params,
  };
  return rendered;
}

function stripTrigger(nodes) {
  return nodes.filter((item) => item.kind !== 'trigger');
}

function summaryPresent(draft) {
  return (draft.graph?.tasks || []).some((node) => {
    if (!['panel', 'parallel', 'loop', 'aggregate'].includes(node.kind)) return false;
    if (node.kind === 'parallel') return node.params?.aggregate !== false;
    if (node.kind === 'panel') return true;
    if (node.kind === 'loop') return true;
    return true;
  });
}

function resolveDesign(core) {
  return (id) => {
    const template = core?.workflows?.get?.(id) || null;
    return template || null;
  };
}

/**
 * 校验并编译 Draft 为 orchestrator.start 输入。纯计算，不启动任何进程。
 */
function defaultHarnessesOf(draft) {
  return Array.isArray(draft.defaults?.harnesses)
    ? draft.defaults.harnesses.filter((id) => typeof id === 'string' && id)
    : [];
}

/** 草稿显式给出 defaults.harnesses 时，自动补人/裁判/复核也只能在其中选择（已安装集合内）。 */
function expansionHarnessIds(available, draft) {
  const list = Array.isArray(available) ? available : [];
  const defaults = defaultHarnessesOf(draft);
  if (!defaults.length || !list.length) return list;
  const known = new Set(list);
  return defaults.filter((id) => known.has(id));
}

export function compileDraft(core, inputDraft, options = {}) {
  const draft = normalizeDraft(inputDraft, { id: inputDraft?.id || '' });
  const shape = validateDraftShape(inputDraft || draft);
  if (!shape.ok) {
    throw new HttpError(400, shape.problems[0]?.message || '草稿格式不合法', shape.code || 'draft_invalid', {
      problems: shape.problems,
    });
  }
  const hasHarnessConfig =
    typeof core?.config?.mergeHarnesses === 'function' || typeof core?.config?.listHarnesses === 'function';
  const allowedSet = Array.isArray(options.allowedHarnessIds)
    ? new Set(options.allowedHarnessIds.filter((x) => typeof x === 'string'))
    : null;
  let available = hasHarnessConfig ? availableHarnessIds(core) : null;
  if (allowedSet && available) available = available.filter((id) => allowedSet.has(id));
  const known = hasHarnessConfig ? allKnownHarnessIds(core) : [];
  const expandable = expansionHarnessIds(available || [], draft);
  if (available && defaultHarnessesOf(draft).length && !expandable.length) {
    throw new HttpError(400, '默认 Harness 不存在或未安装', 'draft_harness_unknown');
  }
  const graphCheck = validateDraftGraph(draft.graph.tasks, {
    harnessIds: expandable,
    rawTasks: inputDraft?.graph?.tasks,
  });
  if (!graphCheck.ok) {
    throw new HttpError(
      400,
      graphCheck.problems[0]?.message || '草稿图不合法',
      graphCheck.code || 'draft_invalid',
      {
        problems: graphCheck.problems,
      },
    );
  }

  const expanded = expandComposites(draft.graph.tasks, { harnessIds: expandable, problems: [] });
  if (expanded.problems.length) {
    const first = expanded.problems[0];
    throw new HttpError(400, first.message, first.code || 'draft_invalid', {
      problems: expanded.problems.slice(0, 12),
    });
  }

  const paramCheck = validateParams(draft.params, options.params || {});
  if (!paramCheck.ok) {
    throw new HttpError(400, `参数不合法：${paramCheck.problems.join('；')}`, 'draft_param_invalid', {
      problems: paramCheck.problems.map((message) => ({ code: 'draft_param_invalid', message })),
    });
  }
  const values = paramCheck.values;
  const renderedExpanded = stripTrigger(expanded.tasks).map((node) => renderNode(node, values));
  const moduleExpanded = expandModuleCalls(renderedExpanded, {
    prompt: renderText(draft.prompt, values) || draft.title,
    title: draft.title,
    harnessIds: expandable,
    roster: Array.isArray(draft.defaults?.harnesses) ? draft.defaults.harnesses : [],
    capabilityProfiles: core?.config?.capabilityProfiles?.() || {},
    scores: null,
  });
  if (moduleExpanded.problems.length) {
    const first = moduleExpanded.problems[0];
    throw new HttpError(400, first.message, first.code || 'draft_invalid', {
      problems: moduleExpanded.problems.slice(0, 12),
    });
  }
  const subflowExpanded = expandDesign(moduleExpanded.tasks, {
    resolve: resolveDesign(core),
    values,
    templateId: draft.templateId || '',
  });
  if (subflowExpanded.problems.length) {
    throw new HttpError(400, `子工作流展开失败：${subflowExpanded.problems.join('；')}`, 'draft_invalid', {
      problems: subflowExpanded.problems.slice(0, 12).map((message) => ({ code: 'draft_invalid', message })),
    });
  }
  // 模组/子流程可能引入复合块（parallel/loop/panel/approval 等）：再展开一次，保证只含普通节点。
  const finalExpand = expandComposites(subflowExpanded.tasks, { harnessIds: expandable, problems: [] });
  if (finalExpand.problems.length) {
    const first = finalExpand.problems[0];
    throw new HttpError(400, first.message, first.code || 'draft_invalid', {
      problems: finalExpand.problems.slice(0, 12),
    });
  }
  const finalDesignTasks = stripTrigger(finalExpand.tasks);
  // 批次 5：模板上的 requiredCapabilities/domain 进节点能力需求与任务类型上下文。
  const metaTemplate = draft.templateId ? core?.workflows?.get?.(draft.templateId) : null;
  const compiled = compileWorkflowTasks(finalDesignTasks, {
    defaultIndependence: '',
    requiredCapabilities: metaTemplate?.requiredCapabilities || [],
    domain: metaTemplate?.domain || '',
  });
  if (!compiled.tasks.length) {
    throw new HttpError(400, '编译后没有可执行任务', 'draft_graph_invalid');
  }
  if (compiled.tasks.length > 32) {
    throw new HttpError(400, '展开后任务数超过 32 上限', 'draft_expand_overflow');
  }
  if (allowedSet) {
    // 复核/面板裁判自动选人、子工作流展开后的执行者都必须落在调用方允许的 Harness 范围内。
    const used = [];
    const collect = (value, key = '') => {
      if (typeof value === 'string') {
        if (/harness|synthesizer|reviewer/i.test(key) && value.trim()) used.push(value.trim());
        return;
      }
      if (Array.isArray(value)) {
        for (const item of value) collect(item, key);
        return;
      }
      if (value && typeof value === 'object') {
        for (const [k, v] of Object.entries(value)) collect(v, k);
      }
    };
    for (const task of finalDesignTasks) {
      collect(
        {
          assignedHarness: task.assignedHarness,
          reviewer: task.reviewer,
          params: task.params,
          defaults: task.defaults,
          retryPolicy: task.retryPolicy,
        },
        '',
      );
    }
    for (const id of used) {
      if (!allowedSet.has(id)) {
        throw new HttpError(403, `客户端不允许调用 Harness：${id}`, 'harness_forbidden');
      }
    }
  }
  const normalized = normalizeGraph({ tasks: compiled.tasks }, { maxTasks: GRAPH_LIMITS.hardMaxTasks });
  const verdict = validateGraph(normalized);
  if (!verdict.ok) {
    throw new HttpError(
      400,
      `任务图校验失败：${verdict.problems.slice(0, 3).join('；')}`,
      'draft_graph_invalid',
      {
        problems: verdict.problems.slice(0, 12).map((message) => ({ code: 'draft_graph_invalid', message })),
      },
    );
  }

  // Harness 引用校验（没有配置 API 的嵌入式/测试 core 跳过；生产 core 一定有配置）
  const knownSet = new Set(known);
  const availableSet = available ? new Set(available) : null;
  const installed = (id) => {
    if (!availableSet) return true;
    if (typeof core?.config?.findHarness === 'function') {
      try {
        const info = core.config.findHarness(id);
        return Boolean(info && info.detected !== false && info.enabled !== false);
      } catch {
        return availableSet.has(id);
      }
    }
    return availableSet.has(id);
  };
  if (availableSet) {
    for (const node of finalDesignTasks) {
      for (const [field, label] of [
        ['assignedHarness', '执行者'],
        ['reviewer', '复核者'],
      ]) {
        const id = node[field];
        if (!id) continue;
        if (!knownSet.has(id)) {
          throw new HttpError(
            400,
            `节点「${node.title || node.id}」的${label}不存在：${id}`,
            'draft_harness_unknown',
            {
              problems: [{ code: 'draft_harness_unknown', nodeId: node.id, message: `未知 Harness：${id}` }],
            },
          );
        }
        if (!installed(id)) {
          throw new HttpError(
            400,
            `节点「${node.title || node.id}」的${label}未安装：${id}`,
            'harness_missing',
            {
              problems: [{ code: 'harness_missing', nodeId: node.id, message: `Harness 未安装：${id}` }],
            },
          );
        }
      }
      const fallback = node.retryPolicy?.fallbackHarness;
      if (fallback && !installed(fallback)) {
        throw new HttpError(400, `备用执行者不存在或未安装：${fallback}`, 'draft_harness_unknown');
      }
    }
  }

  const explicitHarnessIds = [];
  for (const task of normalized.tasks) {
    for (const id of [task.assignedHarness, task.reviewer, task.retryPolicy?.fallbackHarness]) {
      if (typeof id === 'string' && id && !explicitHarnessIds.includes(id)) explicitHarnessIds.push(id);
    }
  }
  let harnessIds = explicitHarnessIds;
  if (!harnessIds.length) {
    const defaults = draft.defaults.harnesses || [];
    harnessIds = availableSet ? defaults.filter((id) => installed(id)) : defaults;
    if (!harnessIds.length && defaults.length && availableSet) {
      throw new HttpError(400, '默认 Harness 不存在或未安装', 'draft_harness_unknown');
    }
  }
  if (!harnessIds.length) {
    if (!availableSet || !available || !available.length) {
      throw new HttpError(400, '这台机器没有可用的 Harness', 'draft_harness_required');
    }
    harnessIds = [available[0]];
  }
  if (harnessIds.length > 8) {
    throw new HttpError(400, '一次最多使用 8 个 Harness', 'draft_too_many_harnesses');
  }
  if (availableSet) {
    for (const id of harnessIds) {
      if (!installed(id)) throw new HttpError(400, `Harness 未安装：${id}`, 'harness_missing');
    }
  }

  // 别名映射回块 id
  const nodeMap = { ...(compiled.nodeMap || {}) };
  const resolveFinal = (id) => {
    let cur = [id];
    for (const map of [moduleExpanded.aliases, subflowExpanded.aliases, finalExpand.aliases]) {
      if (!map) continue;
      cur = cur.flatMap((x) => {
        const next = map instanceof Map ? map.get(x) : map[x];
        return Array.isArray(next) && next.length ? next : [x];
      });
    }
    return [...new Set(cur.flatMap((x) => compiled.nodeMap[x] || [x]))];
  };
  for (const [blockId, ids] of Object.entries(expanded.aliases || {})) {
    nodeMap[blockId] = [...new Set((Array.isArray(ids) ? ids : []).flatMap((id) => resolveFinal(id)))];
  }
  for (const [modId, ids] of Object.entries(moduleExpanded.aliases || {})) {
    if (!nodeMap[modId]) {
      nodeMap[modId] = [...new Set((Array.isArray(ids) ? ids : []).flatMap((id) => resolveFinal(id)))];
    }
  }
  for (const [subId, ids] of subflowExpanded.aliases || []) {
    nodeMap[subId] = [...new Set(ids.flatMap((id) => resolveFinal(id)))];
  }

  const designTasks = finalDesignTasks;
  const design = { tasks: designTasks, nodeMap };

  // synthesis：含汇总/讨论块时不再额外自动汇总
  const hasSummaryBlock = summaryPresent(draft);
  const synthesize = !hasSummaryBlock && normalized.tasks.length >= 2 && draft.defaults.synthesize === true;

  const mergedBudgetRaw =
    options.budget && typeof options.budget === 'object'
      ? {
          policy: options.budget.policy || draft.defaults.budget?.policy || 'stop',
          limits: { ...(draft.defaults.budget?.limits || {}), ...(options.budget.limits || {}) },
        }
      : draft.defaults.budget;
  const budget = mergedBudgetRaw
    ? clampBudgetToCeiling(core?.config?.settings?.budget || {}, mergedBudgetRaw)
    : undefined;

  const timeoutSec = draft.defaults.timeoutSec;
  const timeoutMs =
    Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
      ? clampInt(options.timeoutMs, 10_000, 3_600_000, 0)
      : timeoutSec > 0
        ? clampInt(timeoutSec * 1000, 10_000, 3_600_000, 0)
        : undefined;

  const target = draft.target || {};
  const origin = options.origin || { kind: 'user' };
  const template = draft.templateId ? core?.workflows?.get?.(draft.templateId) : null;
  const thread = options.thread || null;

  const startInput = {
    params: values,
    prompt:
      renderText(draft.prompt, values) ||
      renderText(draft.promptTemplate, values) ||
      draft.title ||
      '未命名任务',
    harnessIds,
    mode: 'lead',
    cwd: target.cwd || options.cwd || undefined,
    workspace: target.workspace !== undefined ? target.workspace : options.workspace,
    projectId: target.projectId || options.projectId || '',
    rounds: 1,
    synthesize: options.synthesize === undefined ? synthesize : options.synthesize === true,
    timeoutMs,
    ...(budget ? { budget } : {}),
    fullAccess: options.fullAccess === true,
    acknowledgeFullAccess: options.acknowledgeFullAccess === true,
    models: { ...(target.models || {}), ...(options.models || {}) },
    ...(options.planFallback !== undefined ? { planFallback: options.planFallback } : {}),
    ...(options.synthesizerId ? { synthesizerId: options.synthesizerId } : {}),
    ...(options.qualityModelReview === true ? { qualityModelReview: true } : {}),
    ...((options.workspaceIsolation !== undefined
      ? options.workspaceIsolation
      : draft.defaults?.workspaceIsolation) !== undefined
      ? {
          workspaceIsolation:
            options.workspaceIsolation !== undefined
              ? options.workspaceIsolation
              : draft.defaults.workspaceIsolation,
        }
      : {}),
    graph: { tasks: normalized.tasks, nodeMap },
    design,
    draftId: draft.id,
    draftRevision: draft.revision,
    confirmedBy: options.confirmedBy || 'local-user',
    confirmedAt: options.confirmedAt || null,
    confirmedHash: options.confirmedHash || null,
    graphVersion: draft.graphVersion || 1,
    origin,
    ...(options.automation ? { automation: options.automation } : {}),
    ...(template
      ? (() => {
          const fingerprint = template.fingerprint || templateFingerprint(template);
          const snapshot = options.workflowSnapshot || sanitizeWorkflowSnapshot({ ...template, fingerprint });
          return {
            workflowId: template.id || '',
            workflowName: template.name || '',
            workflowVersion: template.version || null,
            workflowFingerprint: fingerprint,
            workflowSnapshot: snapshot,
          };
        })()
      : {}),
    ...(thread
      ? {
          thread: {
            id: thread.id,
            turn: thread.turn,
            previousRunId: thread.previousRunId || '',
            history: thread.history || '',
          },
        }
      : {}),
    ...(Array.isArray(options.materials) ? { materials: options.materials } : {}),
    ...(Array.isArray(options.imports)
      ? { imports: options.imports }
      : target.imports?.length
        ? { imports: target.imports }
        : {}),
    ...(Array.isArray(options.dependsOnRuns)
      ? { dependsOnRuns: options.dependsOnRuns }
      : target.dependsOnRuns?.length
        ? { dependsOnRuns: target.dependsOnRuns }
        : {}),
    ...(options.parentRunId ? { parentRunId: options.parentRunId } : {}),
    ...(draft.followup && draft.followup.mode === 'continue'
      ? {
          continuation: {
            sourceRunId: draft.followup.sourceRunId || '',
            originalPrompt: draft.followup.originalPrompt || '',
            latestRequirement: renderText(draft.prompt, values) || draft.prompt || '',
            instructionSummary: draft.followup.instructionSummary || '',
            completed: Array.isArray(draft.followup.completed)
              ? draft.followup.completed.map((item) => ({ ...item }))
              : [],
          },
        }
      : {}),
  };

  return {
    draft,
    startInput,
    graph: normalized,
    design,
    nodeMap,
    expanded: {
      tasks: renderedExpanded,
      aliases: expanded.aliases || {},
      count: compiled.tasks.length,
    },
    validation: { ok: true, problems: [] },
    estimatedAgentCalls: normalized.tasks.length,
  };
}

function safeTriggerView(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const schedule = source.schedule && typeof source.schedule === 'object' ? source.schedule : {};
  const files = source.files && typeof source.files === 'object' ? source.files : {};
  const limits = source.limits && typeof source.limits === 'object' ? source.limits : {};
  const params = {};
  if (source.params && typeof source.params === 'object' && !Array.isArray(source.params)) {
    let count = 0;
    for (const [key, value] of Object.entries(source.params)) {
      if (count >= 12) break;
      if (!/^[A-Za-z_][A-Za-z0-9_-]{0,31}$/.test(key)) continue;
      if (['__proto__', 'constructor', 'prototype', 'secret', 'fullAccess'].includes(key)) continue;
      if (typeof value === 'string') params[key] = value.slice(0, 200);
      else if (typeof value === 'boolean') params[key] = value;
      else if (typeof value === 'number' && Number.isFinite(value)) params[key] = value;
      else continue;
      count += 1;
    }
  }
  const paths = (Array.isArray(files.paths) ? files.paths : [])
    .filter((item) => typeof item === 'string' && item)
    .slice(0, 8)
    .map((item) => item.slice(0, 300));
  const clampTriggerInt = (raw, min, max, fallback) => {
    if (raw === null || raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(value)));
  };
  const view = {
    type: typeof source.type === 'string' ? source.type.slice(0, 20) : 'manual',
    enabled: source.enabled === true,
    schedule: { everySec: clampTriggerInt(schedule.everySec, 60, 604800, 900) },
    files: {
      paths,
      debounceSec: clampTriggerInt(files.debounceSec, 0, 300, 30),
      recursive: files.recursive !== false,
    },
    limits: {
      minIntervalSec: clampTriggerInt(limits.minIntervalSec, 0, 3600, 60),
      maxRunsPerHour: clampTriggerInt(limits.maxRunsPerHour, 1, 240, 6),
    },
    params,
    permissions: {
      fullAccess: false,
      sandboxMode: ['inherit', 'off', 'prefer', 'required'].includes(source.permissions?.sandboxMode)
        ? source.permissions.sandboxMode
        : 'inherit',
    },
    graphPin: source.graphPin === 'latest' ? 'latest' : 'pinned',
  };
  if (source.budget && typeof source.budget === 'object' && !Array.isArray(source.budget)) {
    const limitsOut = {};
    for (const key of [
      'maxTokens',
      'maxCostUsd',
      'maxDurationMs',
      'maxRounds',
      'maxAgents',
      'maxConcurrent',
      'maxOutputChars',
    ]) {
      const value = Number(source.budget.limits?.[key]);
      if (Number.isFinite(value) && value > 0) limitsOut[key] = value;
    }
    view.budget = {
      policy: ['stop', 'ask', 'degrade'].includes(source.budget.policy) ? source.budget.policy : 'stop',
      limits: limitsOut,
    };
  }
  if (source.inboxPolicy && typeof source.inboxPolicy === 'object' && !Array.isArray(source.inboxPolicy)) {
    view.inboxPolicy = {
      onApprovalTimeout: source.inboxPolicy.onApprovalTimeout === 'complete' ? 'complete' : 'cancel',
      notifyOnFailure: source.inboxPolicy.notifyOnFailure !== false,
      ...(Number.isFinite(Number(source.inboxPolicy.approvalTimeoutMs))
        ? { approvalTimeoutMs: Math.trunc(Number(source.inboxPolicy.approvalTimeoutMs)) }
        : {}),
    };
  }
  if (source.runComplete && typeof source.runComplete === 'object' && !Array.isArray(source.runComplete)) {
    const targetRaw =
      source.runComplete.target && typeof source.runComplete.target === 'object'
        ? source.runComplete.target
        : {};
    const target = {};
    if (typeof targetRaw.runId === 'string' && /^run_[A-Za-z0-9_-]{4,40}$/.test(targetRaw.runId)) {
      target.runId = targetRaw.runId;
    }
    if (
      typeof targetRaw.threadId === 'string' &&
      /^(?:thr_[a-z0-9]{8,16}|run_[A-Za-z0-9_-]{4,40})$/.test(targetRaw.threadId)
    ) {
      target.threadId = targetRaw.threadId;
    }
    if (
      typeof targetRaw.automationId === 'string' &&
      /^(?:trg_|aut_)[a-z0-9]{8,16}$/.test(targetRaw.automationId)
    ) {
      target.automationId = targetRaw.automationId;
    }
    const onStates = (Array.isArray(source.runComplete.onStates) ? source.runComplete.onStates : [])
      .filter((state) => ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(state))
      .slice(0, 4);
    view.runComplete = {
      target,
      onStates: onStates.length ? [...new Set(onStates)] : ['COMPLETED', 'FAILED', 'TIMED_OUT'],
    };
  }
  return view;
}

/** 生成草稿态 GraphView（供前端右栏只读预览，不改现有运行投影）。 */
export function draftGraphView(draft) {
  const tasks = Array.isArray(draft?.graph?.tasks) ? draft.graph.tasks : [];
  const nodes = [];
  const edges = [];
  const ids = new Set(tasks.map((t) => t.id));
  const byId = new Map(tasks.filter((t) => t && t.id).map((t) => [t.id, t]));
  const followup = draft?.followup && draft.followup.mode === 'continue' ? draft.followup : null;
  const completedCount =
    Number(followup?.completedCount) ||
    (Array.isArray(draft?.followup?.completed) ? draft.followup.completed.length : 0);
  const hasCompleted = Boolean(followup && completedCount > 0);
  const layerOffset = hasCompleted ? 1 : 0;
  const depthMemo = new Map();
  const depthOf = (task, seen = new Set()) => {
    if (!task?.id) return 0;
    if (depthMemo.has(task.id)) return depthMemo.get(task.id);
    if (seen.has(task.id)) return 0;
    seen.add(task.id);
    let max = 0;
    for (const dep of Array.isArray(task.dependencies) ? task.dependencies : []) {
      const parent = byId.get(dep);
      if (!parent || parent.id === task.id) continue;
      max = Math.max(max, depthOf(parent, seen) + 1);
    }
    depthMemo.set(task.id, max);
    return max;
  };
  const layers = new Map();
  for (const task of tasks.slice(0, 32)) {
    if (!task?.id) continue;
    const layer = depthOf(task);
    if (!layers.has(layer)) layers.set(layer, []);
    layers.get(layer).push(task.id);
  }
  const maxCols = Math.max(1, ...[...layers.values()].map((list) => list.length));
  const NODE_W = 172;
  const NODE_H = 78;
  const GAP_X = 16;
  const GAP_Y = 34;
  const PAD_X = 8;
  const PAD_Y = 12;
  // 右栏通常只有约 400px 宽：自上而下分层，同层并行左右并排，宽度控制在可读 fit 范围。
  const contentW = maxCols * NODE_W + (maxCols - 1) * GAP_X;
  if (hasCompleted) {
    nodes.push({
      id: '__followup_completed',
      title: '已完成成果',
      kind: 'input',
      role: 'input',
      harnessId: '',
      status: 'COMPLETED',
      stepIds: [],
      position: { x: Math.round(PAD_X + (contentW - NODE_W) / 2), y: PAD_Y },
      layer: 0,
      order: 0,
      legacy: false,
      rawStatus: 'COMPLETED',
      followupCompleted: true,
      completedCount,
    });
  }
  for (let i = 0; i < tasks.length && nodes.length < 32; i += 1) {
    const node = tasks[i];
    if (!node?.id) continue;
    const depth = depthOf(node);
    const siblings = layers.get(depth) || [node.id];
    const order = Math.max(0, siblings.indexOf(node.id));
    const rowW = siblings.length * NODE_W + (siblings.length - 1) * GAP_X;
    const startX = PAD_X + (contentW - rowW) / 2;
    const draftRole =
      node.kind === 'panel'
        ? 'discussion'
        : node.kind === 'aggregate'
          ? 'synthesizer'
          : node.kind === 'approval'
            ? 'approval'
            : node.kind === 'transform'
              ? 'transform'
              : node.kind === 'agent'
                ? 'member'
                : node.kind;
    nodes.push({
      id: node.id,
      title: node.title || node.id,
      kind: node.kind || 'agent',
      role: draftRole,
      harnessId: node.assignedHarness || '',
      status: 'PENDING',
      stepIds: [],
      ...(node.approval || node.approvalState
        ? {
            approval: {
              required: true,
              pending: node.approvalState === 'pending',
              kind: node.approval?.when || 'before',
              expiresAt: null,
              decision: node.approvalState || 'pending',
            },
          }
        : {}),
      position:
        node.position && typeof node.position === 'object'
          ? node.position
          : {
              x: Math.round(startX + order * (NODE_W + GAP_X)),
              y: PAD_Y + (depth + layerOffset) * (NODE_H + GAP_Y),
            },
      layer: depth + layerOffset,
      order,
      legacy: false,
      rawStatus: 'PENDING',
      review: node.reviewer ? { reviewer: node.reviewer } : null,
      ...(node.reviewer ? { reviewer: node.reviewer } : {}),
      ...(node.kind === 'trigger' && node.trigger && typeof node.trigger === 'object'
        ? { trigger: safeTriggerView(node.trigger) }
        : {}),
      ...(node.kind === 'ask_user'
        ? {
            askUser: {
              question: String(node.question || '').slice(0, 500),
              options: (Array.isArray(node.options) ? node.options : []).slice(0, 6).map((o) => ({
                id: String(o?.id || '').slice(0, 24),
                label: String(o?.label || '').slice(0, 120),
                ...(o?.description ? { description: String(o.description).slice(0, 200) } : {}),
              })),
              allowMultiple: node.allowMultiple === true,
              allowFreeText: node.allowFreeText !== false,
              recommendedId: String(node.recommendedId || '').slice(0, 24),
              state: '',
              answer: null,
            },
          }
        : {}),
    });
    for (const dep of node.dependencies || []) {
      if (!ids.has(dep) || dep === node.id) continue;
      edges.push({
        id: `${dep}->${node.id}`,
        from: dep,
        to: node.id,
        kind: 'dependency',
        type: 'dependency',
      });
    }
    if (hasCompleted) {
      const depsInGraph = (node.dependencies || []).filter((dep) => ids.has(dep) && dep !== node.id);
      if (!depsInGraph.length) {
        edges.push({
          id: `__followup_completed->${node.id}`,
          from: '__followup_completed',
          to: node.id,
          kind: 'dependency',
          type: 'dependency',
        });
      }
    }
  }
  const layerCount = layers.size;
  return {
    v: 1,
    runId: '',
    threadId: draft?.threadId || '',
    draftId: draft?.id || '',
    title: draft?.title || '',
    mode: 'draft',
    modeLabel: '草稿 · 待确认',
    state: draft?.status || 'draft',
    outcome: null,
    cancelled: false,
    derivedFrom: 'design',
    legacy: false,
    legacyMode: '',
    revision: `draft:${draft?.id || ''}:${draft?.revision || 1}`,
    counts: { total: nodes.length, done: 0, failed: 0, active: 0, blocked: 0, skipped: 0, needsHuman: 0 },
    nodes,
    edges,
    stepMap: {},
    layers: Math.max(1, layerCount + layerOffset),
    budget: draft?.defaults?.budget || null,
    decision: null,
    labels: { legacyNotice: '' },
    createdAt: draft?.createdAt || null,
    updatedAt: draft?.updatedAt || null,
    startedAt: null,
    endedAt: null,
  };
}
