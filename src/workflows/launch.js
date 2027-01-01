import { HttpError, authorizeCwd } from '../security.js';
import { projectOwnerForCwd } from '../projects.js';
import { probeSandbox } from '../sandbox/probe.js';
import { resolveSandboxPolicy } from '../sandbox/policy.js';
import { renderTemplate, validateTemplate } from './schema.js';
import { newId } from '../util.js';
import { newTurnId } from '../drafts/schema.js';
import { semanticHash } from '../drafts/hash.js';
import { templateFingerprint } from './fingerprint.js';
import { sanitizeWorkflowSnapshot } from './run-meta.js';
import { simulateWorkflow } from './simulate.js';
import { clampBudgetToCeiling } from '../budget.js';
import { assignHarness } from '../task-graph/assign.js';
import { scorecardForCore } from '../harness-score/service.js';
import { normalizeTaskType } from '../harness-score/policy.js';
import { redactBoundedText } from '../redact-value.js';

/**
 * 启动一次模板运行（A-403 / A-405）。
 *
 * 从 HTTP 路由里抽出来的原因：触发器（A-405）也必须走**同一套**校验。
 * 「触发任务必须经过权限校验」如果各写一遍，迟早有一边少一条——比如触发器
 * 忘了校验项目归档，或者忘了模板里的 Harness 已经卸载，最后变成一条能绕过
 * 项目范围的后门。这里只有一个入口，两边都调它。
 */

/** 这台机器上真实存在的 Harness（只合并配置，不探测版本）。 */
export function knownHarnessIds(core) {
  return core.config.mergeHarnesses().map(({ merged }) => merged.id);
}

/**
 * 校验模板能不能跑，并算出 `orchestrator.start` 的入参。
 *
 * 不启动任何进程：调用方拿到入参之后自己决定什么时候 start（HTTP 立即，
 * 触发器还要先过频率限制）。
 */
export function prepareWorkflowRun(core, template, body = {}) {
  if (!template) throw new HttpError(404, '找不到这个工作流模板', 'workflow_missing');
  const payload = body && typeof body === 'object' ? body : {};

  // 手工改过 workflows.json 的模板不走保存时的校验；启动前再校验一次，
  // 避免一个已经失效的条件/引用被静默当成普通任务跑起来。
  // 请求里带了 harnesses 时，模板里的旧默认值已经不影响这次运行。
  const overrideHarnesses = Array.isArray(payload.harnesses) && payload.harnesses.length > 0;
  const verdict = validateTemplate(template, {
    harnessIds: knownHarnessIds(core),
    checkDefaults: !overrideHarnesses,
  });
  if (!verdict.ok) {
    throw new HttpError(400, `模板不能运行：${verdict.problems.join('；')}`, 'workflow_invalid');
  }

  const params = payload.params && typeof payload.params === 'object' ? payload.params : {};
  // 子工作流在渲染阶段展开：模板库是唯一事实来源，展开不了就是参数错误，
  // 不能带着一个「什么都不做」的占位任务跑起来。
  const rendered = renderTemplate(template, params, {
    resolve: (id) => core.workflows?.get?.(id) || null,
  });
  if (!rendered.ok) {
    if (rendered.stage === 'expand') {
      throw new HttpError(
        400,
        `子工作流无法展开：${rendered.problems.join('；')}`,
        'workflow_subflow_invalid',
      );
    }
    throw new HttpError(400, `参数不合法：${rendered.problems.join('；')}`, 'workflow_param_invalid');
  }
  const harnessIds = overrideHarnesses ? payload.harnesses : rendered.harnessIds;
  if (!harnessIds.length) {
    throw new HttpError(400, '这个模板没有默认 Harness，启动时请指定', 'workflow_harness_required');
  }

  // 项目与工作目录的校验与 /api/run 同一套：模板不能成为绕过项目范围的入口。
  if (
    payload.projectId !== undefined &&
    payload.projectId !== null &&
    typeof payload.projectId !== 'string'
  ) {
    throw new HttpError(400, '项目 ID 必须是字符串', 'project_id_invalid');
  }
  const projectId = typeof payload.projectId === 'string' ? payload.projectId.trim() : '';
  let project = null;
  if (projectId) {
    if (!/^prj_[a-z0-9]{8,20}$/.test(projectId)) {
      throw new HttpError(400, '项目 ID 格式不正确', 'project_id_invalid');
    }
    project = core.projects?.get(projectId);
    if (!project) throw new HttpError(404, '找不到这个项目', 'project_missing');
    if (project.archivedAt) throw new HttpError(409, '这个项目已归档，先取消归档再运行', 'project_archived');
  }
  const roots = project
    ? core.projects.rootsFor(project, core.config.settings.workspaceRoots)
    : core.config.settings.workspaceRoots;
  if (!roots.length) {
    throw new HttpError(409, '没有可用的工作目录：请先在设置里添加一个具体目录', 'roots_empty');
  }
  const runCwd = authorizeCwd(payload.cwd || project?.cwd || roots[0], roots).real;
  // P1-01：模板运行没有显式项目时同样按 cwd 推断归属，不能在项目导出里消失。
  if (!project) {
    const owner = projectOwnerForCwd(core.projects, runCwd, core.config.settings.workspaceRoots);
    if (owner?.archivedAt) {
      throw new HttpError(409, '这个项目已归档，先取消归档再运行', 'project_archived');
    }
    if (owner) project = owner;
  }

  // 预算：不管来自请求还是模板，都要按全局设置夹一次。
  // 只夹请求里的那份是不够的——一份导入的模板可以带 `degrade` + 24 小时，
  // 触发器不填预算时就直接沿用了它，无人值守跑上一整天。
  const askedBudget = payload.budget && typeof payload.budget === 'object' ? payload.budget : rendered.budget;
  const budget = askedBudget
    ? clampBudgetToCeiling(core.config.settings?.budget || {}, askedBudget)
    : undefined;
  // 批次 7：模板默认或本次请求可覆盖工作区隔离；显式非法值 400（不静默降级）。
  const isolationAsked =
    payload.workspaceIsolation !== undefined
      ? payload.workspaceIsolation
      : template.defaults?.workspaceIsolation;
  let workspaceIsolation;
  if (isolationAsked !== undefined && isolationAsked !== null) {
    if (isolationAsked !== 'shared' && isolationAsked !== 'task') {
      throw new HttpError(400, 'workspaceIsolation 只支持 shared 或 task', 'workspace_isolation_invalid');
    }
    workspaceIsolation = isolationAsked;
  }

  const workflowFingerprint = templateFingerprint(template);
  const workflowSnapshot = sanitizeWorkflowSnapshot({
    ...template,
    fingerprint: workflowFingerprint,
  });

  return {
    prompt: rendered.prompt,
    harnessIds,
    mode: rendered.mode,
    cwd: runCwd,
    projectId: project?.id || '',
    rounds: rendered.rounds,
    synthesize: rendered.synthesize,
    timeoutMs: rendered.timeoutMs,
    budget,
    ...(workspaceIsolation ? { workspaceIsolation } : {}),
    graph: rendered.graph,
    // 设计图（A-404）随运行一起存：跑完「存为模板」要回到同一张画布。
    design: rendered.design,
    // 工作流溯源（C-03）：持久化模板 id/名称/版本/内容指纹与快照。
    workflowId: template.id || '',
    workflowName: template.name || '',
    workflowVersion: template.version || null,
    workflowFingerprint,
    workflowSnapshot,
    // 跨项目共享（A-409）：模板运行同样只能靠**显式授权编号**读别的项目数据。
    // 触发器与 HTTP 走同一个入口，不存在「触发器那条路忘了校验」的缺口。
    imports: Array.isArray(payload.imports) ? payload.imports : undefined,
    dependsOnRuns: Array.isArray(payload.dependsOnRuns) ? payload.dependsOnRuns : undefined,
    // 给调用方判断用的上下文（触发器要记「这一次用的是哪个项目/目录」）。
    meta: {
      projectId: project?.id || '',
      cwd: runCwd,
      harnessIds,
      templateId: template.id,
      workflowId: template.id || '',
      workflowName: template.name || '',
      workflowVersion: template.version || null,
      workflowFingerprint,
      imports: Array.isArray(payload.imports) ? payload.imports.length : 0,
    },
  };
}

/* eslint-disable complexity -- 白名单占位符替换按字段分支集中一处 */
/** 触发事件变量：白名单 key + 值剥控制字符/折叠换行/限长，只作为数据插入文本。 */
function eventVarValue(raw, max = 200) {
  return String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\{\{|\}\}/g, '')
    .trim()
    .slice(0, max);
}

function applyAutomationEventVars(input, automation, template) {
  if (!automation) return input;
  const firedAt = new Date().toISOString();
  const p =
    automation.eventParams && typeof automation.eventParams === 'object' ? automation.eventParams : {};
  const relPath = typeof p.relative === 'string' ? p.relative : '';
  const baseName = relPath ? relPath.split(/[\\/]/).pop() : '';
  const vars = {
    'trigger.name': eventVarValue(automation.name || '', 60),
    'trigger.type': eventVarValue(automation.type || 'manual', 20),
    'trigger.id': eventVarValue(automation.id || '', 40),
    'event.at': firedAt,
    'event.id': eventVarValue(automation.eventId || p.eventId || '', 80),
    'event.state': eventVarValue(p.state || automation.eventSummary || '', 20),
    'event.runId': eventVarValue(p.runId || automation.eventId || '', 40),
    'event.path': eventVarValue(relPath || p.path || '', 200),
    'event.name': eventVarValue(baseName || p.name || template?.name || '', 120),
    'event.reason': eventVarValue(automation.eventSummary || p.reason || '', 120),
  };
  const replace = (text) =>
    typeof text === 'string'
      ? text.replace(/\{\{\s*([a-zA-Z.]+)\s*\}\}/g, (whole, key) =>
          Object.hasOwn(vars, key) ? vars[key] : whole,
        )
      : text;
  input.prompt = replace(input.prompt);
  if (input.graph?.tasks) {
    input.graph = {
      ...input.graph,
      tasks: input.graph.tasks.map((task) =>
        task && typeof task === 'object'
          ? { ...task, title: replace(task.title), description: replace(task.description) }
          : task,
      ),
    };
  }
  if (input.design?.tasks) {
    input.design = {
      ...input.design,
      tasks: input.design.tasks.map((task) =>
        task && typeof task === 'object'
          ? { ...task, title: replace(task.title), description: replace(task.description) }
          : task,
      ),
    };
  }
  return input;
}

/** 校验 + 启动。HTTP 路由与触发器共用。`trial` 标记为真实 Harness 试运行。 */
// eslint-disable-next-line max-lines-per-function -- 自动化谱系/确认来源与旧运行入口兼容集中在一个启动入口。
export async function launchWorkflow(core, template, body = {}, { trial = false, automation = null } = {}) {
  const { meta, ...input } = prepareWorkflowRun(core, template, body);
  if (automation) applyAutomationEventVars(input, automation, template);
  const originAutomation = automation
    ? {
        kind: 'automation',
        automationId: automation.id,
        automationName: automation.name || '',
        triggerId: automation.id,
        triggerType: automation.type || 'manual',
        ...(Number(automation.chainDepth) > 0
          ? { chainDepth: Math.min(3, Number(automation.chainDepth)) }
          : {}),
        ...(automation.eventId ? { eventId: String(automation.eventId).slice(0, 80) } : {}),
        ...(automation.eventSummary ? { eventSummary: String(automation.eventSummary).slice(0, 120) } : {}),
      }
    : null;
  // 自动化声明的沙箱模式只能继承全局或更严；传给编排层强制生效。
  let automationSandbox = null;
  if (automation?.effectiveSandboxMode) {
    const globalRaw = core?.config?.settings?.sandbox;
    const globalAllow = typeof globalRaw === 'object' ? globalRaw?.allowNetwork !== false : true;
    automationSandbox = { mode: automation.effectiveSandboxMode, allowNetwork: globalAllow };
  }
  const started = {
    ...input,
    ...(automationSandbox ? { sandbox: automationSandbox } : {}),
    ...(trial ? { kind: 'trial' } : {}),
    ...(automation
      ? {
          origin: originAutomation,
          automation: {
            id: automation.id,
            workflowId: template.id || '',
            workflowVersion: template.version || null,
            workflowFingerprint: meta?.workflowFingerprint || '',
            firedAt: new Date().toISOString(),
            reasonCode: automation.reasonCode || '',
          },
          // 自动化已在授权时固定模板版本与指纹：每次触发记录可追溯的确认来源。
          confirmedBy: `automation:${automation.id}`,
          confirmedAt: new Date().toISOString(),
          graphVersion: 1,
        }
      : { origin: { kind: 'user' } }),
  };
  // 自动化也生成内部 Thread/Turn/Draft 谱系（有草稿/线程存储时），run 带 draftId/threadId。
  let lineage = null;
  if (automation && core?.drafts && core?.threads) {
    let createdThread = null;
    try {
      const now = new Date().toISOString();
      const prompt = input.prompt || template.name || '自动化运行';
      const thread = core.threads.create(
        {
          title: (template.name || automation.name || '自动化运行').slice(0, 80),
          projectId: input.projectId || '',
          cwd: input.cwd || '',
          workspace: input.workspace || '',
          origin: originAutomation,
          turns: [
            {
              id: newTurnId(),
              turn: 1,
              promptChars: prompt.length,
              status: 'running',
              draftId: '',
              runId: '',
              createdAt: now,
              updatedAt: now,
            },
          ],
          activeDraftId: null,
          latestTurn: 1,
        },
        { now },
      );
      createdThread = thread;
      const rawNodes = template.graph?.tasks || input.design?.tasks || [];
      const draft = await core.drafts.create(
        {
          threadId: thread.id,
          turnId: thread.turns[0].id,
          turn: 1,
          title: (template.name || automation.name || '自动化运行').slice(0, 80),
          prompt,
          source: 'run-snapshot',
          graph: { tasks: rawNodes.map((task) => ({ ...task })) },
          defaults: template.defaults || {},
          promptTemplate: template.promptTemplate || '',
          templateId: template.id || '',
          templateVersion: template.version || 1,
          target: {
            projectId: input.projectId || '',
            cwd: input.cwd || '',
            workspace: input.workspace || '',
          },
          confirmedRevision: 1,
        },
        { now, runExists: () => true },
      );
      const confirmedHash = semanticHash(draft);
      await core.drafts.withLock(() => {
        const cur = core.drafts.get(draft.id);
        if (!cur) return;
        cur.confirmedRevision = 1;
        cur.confirmedHash = confirmedHash;
        cur.confirmedAt = now;
        cur.confirmedBy = `automation:${automation.id}`;
        cur.confirmations = [
          {
            revision: 1,
            hash: confirmedHash,
            confirmedBy: `automation:${automation.id}`,
            confirmedAt: now,
            runId: null,
            consumedAt: null,
          },
        ];
        cur.updatedAt = now;
        core.drafts.put(cur);
        core.drafts.save();
      });
      const threadAfterDraft = core.threads.get(thread.id);
      if (threadAfterDraft) {
        await core.threads.withLock(() => {
          const cur = core.threads.get(thread.id);
          if (!cur) return;
          cur.activeDraftId = draft.id;
          if (cur.turns[0]) cur.turns[0].draftId = draft.id;
          core.threads.put(cur);
          core.threads.save();
        });
      }
      lineage = { threadId: thread.id, draftId: draft.id, confirmedHash, now, runId: newId('run_') };
      started.draftId = draft.id;
      started.draftRevision = 1;
      started.confirmedHash = confirmedHash;
      started.threadId = thread.id;
      started.turn = 1;
      started.thread = { id: thread.id, turn: 1, previousRunId: null };
    } catch (error) {
      // 谱系创建失败必须 fail-closed：不能静默启动一条没有 Thread/Draft/确认来源的自动化运行。
      try {
        if (createdThread) {
          await core.threads.withLock(() => {
            core.threads.delete(createdThread.id);
            core.threads.save();
          });
        }
      } catch {
        /* ignore cleanup */
      }
      if (error instanceof HttpError) throw error;
      throw new HttpError(409, '自动化谱系创建失败，已拒绝启动', 'automation_lineage_failed');
    }
  }
  let run;
  try {
    run = await core.orchestrator.start(started, lineage ? { runId: lineage.runId } : undefined);
  } catch (error) {
    if (lineage) {
      try {
        await core.drafts.withLock(() => {
          core.drafts.delete(lineage.draftId);
          core.drafts.save();
        });
        await core.threads.withLock(() => {
          core.threads.delete(lineage.threadId);
          core.threads.save();
        });
      } catch {
        /* ignore cleanup */
      }
    }
    throw error;
  }
  // 有些嵌入/测试编排器会忽略预分配 runId：按真实 run.id 回填内部草稿与轮次关联。
  if (lineage && run?.id) {
    try {
      await core.drafts.withLock(() => {
        const cur = core.drafts.get(lineage.draftId);
        if (!cur) return;
        cur.consumedByRunId = run.id;
        cur.consumedByRunIds = [run.id];
        cur.confirmations = (cur.confirmations || []).map((item) =>
          item.revision === 1 ? { ...item, runId: run.id, consumedAt: lineage.now } : item,
        );
        cur.updatedAt = new Date().toISOString();
        core.drafts.put(cur);
        core.drafts.save();
      });
      await core.threads.withLock(() => {
        const cur = core.threads.get(lineage.threadId);
        if (!cur) return;
        if (cur.turns[0]) {
          cur.turns[0].runId = run.id;
          cur.turns[0].draftId = lineage.draftId;
          cur.turns[0].status = run.state === 'COMPLETED' ? 'completed' : 'running';
        }
        cur.updatedAt = new Date().toISOString();
        core.threads.put(cur);
        core.threads.save();
      });
    } catch {
      /* ignore */
    }
  }
  return { run, meta: { ...meta, trial: trial === true } };
}

/**
 * 模拟测试（C-02）：与预演/启动共用同一套模板归一化与编译，但不启动任何
 * 真实模型/Harness、不创建运行记录、不写盘。
 */
export function simulateWorkflowRun(core, template, body = {}) {
  return simulateWorkflow(core, template, body);
}

/**
 * 预演：跑一遍 `prepareWorkflowRun`，把「真正要启动的东西」摊开给界面看。
 *
 * 不启动进程、不写文件。它和 `launchWorkflow` 调的是同一个函数，所以预演里
 * 看到的任务数（含子工作流展开）、执行者、模式、工作目录、预算与沙箱结论
 * 都和真正启动时一致——前端不再自己推算一套「大概会怎样」。
 *
 * 失败时不抛：把 HttpError 的 status/code/原因原样交回，界面照实展示。
 */
/** 预演用的候选与画像/评分卡（只读、无模型调用；读不到就按未知处理）。 */
function previewAssignmentContext(core, template, prepared) {
  let profiles = {};
  try {
    profiles = core?.config?.capabilityProfiles?.() || {};
  } catch {
    profiles = {};
  }
  const hasProfiles = Boolean(profiles) && typeof profiles === 'object' && Object.keys(profiles).length > 0;
  const ids = Array.isArray(prepared.harnessIds) ? prepared.harnessIds : [];
  const candidates = ids.map((id) => {
    let name = id;
    try {
      const info = core?.config?.findHarness?.(id);
      if (info?.name) name = info.name;
    } catch {
      /* 名称只是展示用 */
    }
    return { id, name };
  });
  if (!hasProfiles) return { hasProfiles: false, profiles: {}, scores: {}, candidates };
  const settings = core?.config?.settings || {};
  const scoring = settings.empiricalScoring || {};
  let scores = {};
  const hasHistory =
    Boolean(core?.scoreLedger) ||
    typeof core?.store?.historyRuns === 'function' ||
    core?.store?.runs instanceof Map;
  if (hasHistory && scoring.enabled !== false && scoring.assignInfluence !== 'off') {
    try {
      const card = scorecardForCore(core, {
        projectId: prepared.projectId || '',
        days: 30,
        bucket: '',
        role: '',
        mode: '',
        taskType:
          typeof template?.domain === 'string' && template.domain ? normalizeTaskType(template.domain) : '',
        harnessId: '',
        includeTrials: false,
        source: 'auto',
      });
      for (const item of card.harnesses || []) {
        if (item?.harnessId) scores[item.harnessId] = item;
      }
    } catch {
      /* 评分是辅助信号：读取失败不影响能力画像建议 */
    }
  }
  return { hasProfiles: true, profiles, scores, candidates };
}

/** 单个节点的预演分配结论：explicit / suggested / needs_harness（不伪造建议）。 */
function previewAssignmentFor(task, ctx) {
  if (task.assignedHarness) {
    return {
      status: 'explicit',
      harnessId: task.assignedHarness,
      suggestedHarness: '',
      reasons: [],
      warning: '',
    };
  }
  if (!ctx.hasProfiles) {
    return {
      status: 'needs_harness',
      harnessId: '',
      suggestedHarness: '',
      reasons: [],
      warning: 'no_profile',
    };
  }
  const picked = assignHarness(task, ctx.candidates, {
    profiles: ctx.profiles,
    scores: ctx.scores,
  });
  const reasons = (Array.isArray(picked.reasons) ? picked.reasons : [])
    .slice(0, 4)
    .map((reason) => redactBoundedText(String(reason || ''), 160));
  if (picked.harnessId) {
    return {
      status: 'suggested',
      harnessId: '',
      suggestedHarness: picked.harnessId,
      reasons,
      warning: '',
    };
  }
  return {
    status: 'needs_harness',
    harnessId: '',
    suggestedHarness: '',
    reasons: reasons.slice(0, 2),
    warning: 'no_candidate',
  };
}

export function previewWorkflowRun(core, template, body = {}) {
  try {
    const prepared = prepareWorkflowRun(core, template, body);
    const requested = core.config?.settings?.sandbox || {};
    const probe = probeSandbox();
    const sandbox = resolveSandboxPolicy({ requested, probe });
    const suggestionContext = previewAssignmentContext(core, template, prepared);
    return {
      ok: true,
      plan: {
        templateId: prepared.meta?.templateId || '',
        workflowId: prepared.workflowId || '',
        workflowName: prepared.workflowName || '',
        workflowVersion: prepared.workflowVersion || null,
        workflowFingerprint: prepared.workflowFingerprint || '',
        // 有任务图时 mode 固定为 lead（prepareWorkflowRun 已经算过）。
        mode: prepared.mode || '',
        harnessIds: [...(prepared.harnessIds || [])],
        cwd: prepared.cwd || '',
        projectId: prepared.projectId || '',
        rounds: prepared.rounds || 0,
        synthesize: prepared.synthesize !== false,
        // 设计图里有几个子工作流节点：界面据此说明「任务数是展开后的」。
        subflows: (prepared.design?.tasks || []).filter((node) => node.kind === 'subflow').length,
        budget: prepared.budget || null,
        sandbox: {
          requested: requested.mode || 'off',
          ok: sandbox.ok !== false,
          mode: sandbox.mode || 'off',
          mechanism: sandbox.mechanism || '',
          readScope: probe.readScope || '',
          allowNetwork: sandbox.allowNetwork !== false,
          reason: sandbox.reason || '',
        },
        tasks: (prepared.graph?.tasks || []).map((task) => ({
          id: task.id,
          title: task.title || '',
          // 描述只用来解释「这一步做什么」，截 200 字与运行详情一致。
          description: typeof task.description === 'string' ? task.description.slice(0, 200) : '',
          harness: task.assignedHarness || '',
          assignment: previewAssignmentFor(task, suggestionContext),
          reviewer: typeof task.reviewer === 'string' ? task.reviewer.slice(0, 40) : '',
          fallbackHarness:
            typeof task.retryPolicy?.fallbackHarness === 'string'
              ? task.retryPolicy.fallbackHarness.slice(0, 40)
              : '',
          retryPolicy: task.retryPolicy
            ? {
                maxAttempts: Number(task.retryPolicy.maxAttempts) || 0,
                fallbackHarness:
                  typeof task.retryPolicy.fallbackHarness === 'string'
                    ? task.retryPolicy.fallbackHarness.slice(0, 40)
                    : '',
              }
            : null,
          dependencies: Array.isArray(task.dependencies) ? [...task.dependencies] : [],
          join: task.join ? { ...task.join } : null,
          when: task.when ? { ...task.when } : null,
        })),
      },
    };
  } catch (error) {
    if (error instanceof HttpError) {
      return {
        ok: false,
        status: error.status,
        code: error.code || '',
        problems: [error.message],
      };
    }
    return {
      ok: false,
      status: 500,
      code: 'preview_failed',
      problems: [String(error?.message || error)],
    };
  }
}
