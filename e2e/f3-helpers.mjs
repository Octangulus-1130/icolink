/**
 * Phase F3 E2E 共用夹具：临时目录 + Store/TriggerStore/TriggerManager + 受控 orchestrator 模拟，
 * 不消耗真实额度、不读写 ~/.icolink。
 */
/* eslint-disable max-lines-per-function -- F3 E2E 夹具集中装配多种假存储/受控 orchestrator。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { HttpError } from '../src/security.js';
import { Store } from '../src/store.js';
import { WorkflowStore } from '../src/workflows/store.js';
import { normalizeTemplate } from '../src/workflows/schema.js';
import { TriggerStore } from '../src/triggers/store.js';
import { TriggerManager } from '../src/triggers/manager.js';
import { validateTrigger } from '../src/triggers/schema.js';
import { normalizeAskUserAnswer } from '../src/ask-user.js';

export const HARNESSES = ['workbuddy', 'dsh'];

export async function launchBrowser() {
  let chromium = null;
  try {
    ({ chromium } = await import('playwright-core'));
  } catch {
    return { browser: null, reason: '没有安装 playwright-core' };
  }
  for (const channel of ['chrome', 'msedge']) {
    try {
      return { browser: await chromium.launch({ channel, headless: true }), reason: '' };
    } catch {
      /* try next channel */
    }
  }
  return { browser: null, reason: '本机没有 Chrome / Edge，跳过浏览器冒烟' };
}

export function skipWithoutBrowser(t, reason) {
  if (process.env.ICOLINK_E2E_REQUIRED === '1') assert.fail(`浏览器冒烟是必需的：${reason}`);
  t.skip(reason);
}

export function seedWorkflow(dir, { name = 'F3 巡检流', sandboxMode } = {}) {
  const workflows = new WorkflowStore(path.join(dir, 'workflows.json'));
  const tasks = [
    {
      id: 't1',
      kind: 'agent',
      title: '巡检',
      description: '检查项目状态',
      assignedHarness: 'workbuddy',
    },
  ];
  const result = workflows.create(
    normalizeTemplate({
      name,
      description: 'F3 验收夹具模板。',
      defaults: { harnesses: HARNESSES, mode: 'lead', rounds: 1, synthesize: true },
      graph: { tasks },
    }),
    { harnessIds: HARNESSES },
  );
  if (!result.ok) throw new Error(result.error);
  const workflow = result.workflow;
  if (sandboxMode) {
    workflows.update(workflow.id, { defaults: { ...workflow.defaults, sandbox: { mode: sandboxMode } } });
  }
  return workflows;
}

export function makeCore(dir, { settings = {} } = {}) {
  const store = new Store(path.join(dir, 'sessions.json'));
  const workflows = seedWorkflow(dir);
  const triggers = new TriggerStore(path.join(dir, 'triggers.json'));
  const knowledgeByRun = new Map();
  const calls = {
    approve: [],
    reject: [],
    grant: [],
    deny: [],
    decision: [],
    knowledge: [],
    fire: [],
    askUser: [],
    starts: [],
    interrupts: [],
  };
  let currentSettings = {
    workspaceRoots: [dir],
    sandbox: { mode: 'off' },
    budget: {},
    historyRetentionRuns: 40,
    locale: 'zh',
    ...settings,
  };
  const core = {
    workflows,
    triggers,
    store,
    config: {
      get settings() {
        return currentSettings;
      },
      updateSettings(patch) {
        currentSettings = { ...currentSettings, ...patch };
        return currentSettings;
      },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () =>
        HARNESSES.map((id) => ({ id, name: id, detected: true, authStatus: 'ready', version: '1.0.0' })),
      findHarness: (id) => ({ id, name: id, detected: true, authStatus: 'ready' }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
    },
    projects: {
      get: () => null,
      rootsFor: (_p, roots) => roots || currentSettings.workspaceRoots,
      list: () => [],
    },
    orchestrator: {
      running: false,
      calls,
      resolveApproval(runId, nodeId, decision, note = '') {
        const run = store.get(runId);
        if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
        const existing = (Array.isArray(run.approvals) ? run.approvals : []).find((a) => a.nodeId === nodeId);
        if (!existing) throw new HttpError(409, '找不到等待中的人工确认', 'approval_not_pending');
        const wanted = decision === 'reject' ? 'reject' : 'approve';
        if (existing.status === 'approved' || existing.status === 'rejected') {
          const same =
            (wanted === 'approve' && existing.status === 'approved') ||
            (wanted === 'reject' && existing.status === 'rejected');
          if (same) return { reused: true, approval: existing, run };
          throw new HttpError(409, '人工确认已被其它操作决定', 'approval_already_decided');
        }
        if (existing.status === 'expired' || Date.parse(existing.expiresAt || '') < Date.now()) {
          throw new HttpError(409, '人工确认已过期', 'approval_expired');
        }
        calls[wanted].push({ runId, nodeId, note });
        const approval = {
          ...existing,
          status: wanted === 'approve' ? 'approved' : 'rejected',
          decision: wanted === 'approve' ? 'approved' : 'rejected',
          decidedBy: 'local-user',
          decidedAt: new Date().toISOString(),
          note,
        };
        store.updateRun(runId, {
          approvals: run.approvals.map((a) => (a.nodeId === nodeId ? approval : a)),
        });
        return { reused: false, approval, run: store.get(runId) };
      },
      listApprovals(runId) {
        return store.get(runId)?.approvals || [];
      },
      listAskUsers(runId) {
        return store.get(runId)?.askUsers || [];
      },
      resolveAskUser(runId, nodeId, payload = {}) {
        const run = store.get(runId);
        if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
        const existing = (Array.isArray(run.askUsers) ? run.askUsers : []).find((a) => a.nodeId === nodeId);
        if (!existing) throw new HttpError(409, '找不到等待中的提问', 'ask_user_not_pending');
        const checked = normalizeAskUserAnswer(existing, payload);
        if (!checked.ok) {
          throw new HttpError(400, checked.problems?.[0]?.message || '回答不合法', 'ask_user_answer_invalid');
        }
        const same =
          existing.status === 'answered' &&
          existing.answer &&
          [...(existing.answer.selected || [])].sort().join(',') ===
            [...(checked.answer.selected || [])].sort().join(',') &&
          String(existing.answer.freeText || '') === String(checked.answer.freeText || '');
        if (same) return { reused: true, askUser: existing, run };
        if (existing.status !== 'pending') {
          const code =
            existing.status === 'expired'
              ? 'ask_user_expired'
              : existing.status === 'cancelled'
                ? 'ask_user_cancelled'
                : existing.status === 'answered'
                  ? 'ask_user_already_answered'
                  : 'ask_user_not_pending';
          throw new HttpError(409, '这个问题当前不可回答', code);
        }
        calls.askUser.push({ runId, nodeId, ...checked.answer });
        const at = new Date().toISOString();
        const answered = {
          ...existing,
          status: 'answered',
          decision: 'answered',
          answer: { ...checked.answer, at, by: 'local-user' },
          answeredAt: at,
          answeredBy: 'local-user',
        };
        store.updateRun(runId, {
          askUsers: run.askUsers.map((a) => (a.nodeId === nodeId ? answered : a)),
        });
        return { reused: false, askUser: answered, run: store.get(runId) };
      },
      grantBudget(runId, limits = {}) {
        calls.grant.push({ runId, limits });
        const run = store.get(runId);
        if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
        store.updateRun(runId, { budget: { ...(run.budget || {}), paused: false } });
        return { applied: true };
      },
      denyBudget(runId, note = '') {
        calls.deny.push({ runId, note });
        store.updateRun(runId, { state: 'CANCELLED', endedAt: new Date().toISOString() });
        return store.get(runId);
      },
      async resolveDecisionGate(runId, { decision, note = '' } = {}) {
        calls.decision.push({ runId, decision, note });
        const run = store.get(runId);
        if (!run?.decisionGate?.pending) throw new HttpError(409, '决定闸门已经结束', 'decision_gate_closed');
        store.updateRun(runId, {
          decisionGate: {
            ...run.decisionGate,
            pending: false,
            decision,
            note,
            decidedAt: new Date().toISOString(),
          },
        });
        return store.get(runId);
      },
      reviewKnowledge(runId, { id, action, content = '', note = '' } = {}) {
        calls.knowledge.push({ runId, id, action, content, note });
        const space = knowledgeByRun.get(runId);
        const entry = space?.entries?.find((item) => item.id === id);
        if (!entry) throw new HttpError(404, '找不到这条知识冲突', 'knowledge_entry_missing');
        const resolved = {
          by: 'user',
          at: new Date().toISOString(),
          note: content || note,
        };
        for (const item of space.entries) {
          const linked =
            item.id === id || (Array.isArray(item.conflictsWith) && item.conflictsWith.includes(id));
          if (!linked) continue;
          if (item.id !== id && item.conflictState !== 'open') continue;
          item.conflictState = 'resolved';
          item.status = action === 'close' ? 'closed' : action === 'supersede' ? 'superseded' : 'resolved';
          item.resolution = resolved;
        }
        return entry;
      },
      knowledgeOf(runId) {
        return knowledgeByRun.get(runId) || null;
      },
      async interruptForFollowup(runId, meta = {}) {
        const run = store.get(runId);
        if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
        if (['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(run.state)) {
          return { run, alreadyTerminal: true };
        }
        const at = new Date().toISOString();
        calls.interrupts.push({ runId, meta: { ...meta } });
        for (const step of run.steps || []) {
          if (!['PENDING', 'QUEUED', 'RUNNING', 'RETRYING'].includes(step.state)) continue;
          store.updateStep(runId, step.id, {
            state: 'CANCELLED',
            reason: 'followup',
            error: '已按新要求中断',
            endedAt: at,
          });
        }
        const approvals = (Array.isArray(run.approvals) ? run.approvals : []).map((item) =>
          item.status === 'pending'
            ? {
                ...item,
                status: 'cancelled',
                decision: 'cancelled',
                decidedAt: at,
                decidedBy: 'system',
              }
            : item,
        );
        const askUsers = (Array.isArray(run.askUsers) ? run.askUsers : []).map((item) =>
          item.status === 'pending'
            ? {
                ...item,
                status: 'cancelled',
                decision: 'cancelled',
                answeredAt: at,
                answeredBy: 'system',
                answer: null,
              }
            : item,
        );
        if (Array.isArray(run.graph?.tasks)) {
          run.graph.tasks = run.graph.tasks.map((task) => ({
            ...task,
            status:
              task.status === 'COMPLETED'
                ? task.status
                : ['RUNNING', 'PENDING', 'READY'].includes(task.status)
                  ? 'CANCELLED'
                  : task.status,
            approvalState: task.approvalState === 'pending' ? 'cancelled' : task.approvalState,
            askUserState: task.askUserState === 'pending' ? 'cancelled' : task.askUserState,
          }));
        }
        store.updateRun(runId, {
          cancelled: true,
          approvals,
          askUsers,
          graph: run.graph,
          followup: {
            state: 'interrupted',
            mode: 'continue',
            ...meta,
          },
          note: '已中断，正在按你的新要求续规划',
          noteParts: [{ code: 'followup_interrupting', params: {} }],
        });
        store.finishRun(runId, 'CANCELLED', '已中断，正在按你的新要求续规划', null, [
          { code: 'followup_interrupting', params: {} },
        ]);
        return { run: store.get(runId), alreadyTerminal: false };
      },
      // eslint-disable-next-line complexity -- F3 E2E fake orchestrator 兼容续规划草稿的受控启动分支。
      async start(input = {}, options = {}) {
        if (!input?.graph || !Array.isArray(input.graph.tasks) || !input.graph.tasks.length) {
          throw new Error('F3 E2E fake orchestrator.start should not run real workflows');
        }
        const now = new Date().toISOString();
        const run = store.createRun(
          {
            prompt: input.prompt || '续规划运行',
            mode: input.mode || 'lead',
            simpleReadonly: input.simpleReadonly === true,
            cwd: input.cwd || dir,
            workspace: input.workspace !== undefined ? input.workspace : input.cwd || dir,
            projectId: input.projectId || '',
            harnessIds: input.harnessIds || HARNESSES,
            threadId: input.thread?.id,
            turn: input.thread?.turn,
            continuedFrom: input.thread?.previousRunId,
            parentRunId: input.parentRunId,
            draftId: input.draftId,
            draftRevision: input.draftRevision,
            confirmedBy: input.confirmedBy,
            confirmedAt: input.confirmedAt,
            confirmedHash: input.confirmedHash,
            graph: input.graph,
            design: input.design,
            origin: input.origin,
            synthesize: input.synthesize === true,
            budget: input.budget,
            permission: input.fullAccess === true ? { mode: 'full' } : { mode: 'workspace' },
          },
          options.runId ? { id: options.runId } : {},
        );
        calls.starts.push({
          runId: run.id,
          taskIds: input.graph.tasks.map((t) => t.id),
          prompt: input.prompt || '',
          continuation: input.continuation || null,
          parentRunId: input.parentRunId || null,
          fullAccess: input.fullAccess === true,
          acknowledgeFullAccess: input.acknowledgeFullAccess === true,
        });
        store.updateRun(run.id, { state: 'RUNNING', startedAt: now });
        const completedSummary = String(input.continuation?.completed?.[0]?.summary || '').slice(0, 40);
        const delayedOutputs = [];
        const markGraphDone = () => {
          store.updateRun(run.id, {
            graph: {
              ...input.graph,
              tasks: input.graph.tasks.map((task) => ({
                ...task,
                status: 'COMPLETED',
                output: `已按新要求完成：${task.title || task.id}`,
              })),
              ok: true,
            },
          });
        };
        for (const task of input.graph.tasks) {
          const harnessId = task.assignedHarness || HARNESSES[0];
          const step = store.addStep(run.id, {
            harnessId,
            name: harnessId === 'dsh' ? 'DeepSeek Harness' : 'WorkBuddy',
            monogram: harnessId === 'dsh' ? 'DS' : 'WB',
            label: task.title || task.id,
            taskId: task.id,
          });
          store.updateStep(run.id, step.id, { state: 'RUNNING', startedAt: now });
          const output = `已按新要求完成：${task.title || task.id}${
            completedSummary ? `（沿用已完成成果：${completedSummary}）` : ''
          }`;
          // 简单只读直跑多在毫秒级完成：把输出推迟到 SSE 连接后再发，保证结果正文真的到达前端。
          if (input.simpleReadonly === true) {
            delayedOutputs.push({ stepId: step.id, output });
            continue;
          }
          store.appendOutput(run.id, step.id, output, 'out');
          store.updateStep(run.id, step.id, {
            state: 'COMPLETED',
            output,
            endedAt: new Date().toISOString(),
            durationMs: 24,
          });
        }
        markGraphDone();
        if (input.simpleReadonly === true) {
          setTimeout(() => {
            try {
              for (const item of delayedOutputs) {
                store.appendOutput(run.id, item.stepId, item.output, 'out');
                store.updateStep(run.id, item.stepId, {
                  state: 'COMPLETED',
                  output: item.output,
                  endedAt: new Date().toISOString(),
                  durationMs: 24,
                });
              }
              markGraphDone();
              setTimeout(() => {
                try {
                  store.finishRun(run.id, 'COMPLETED', '', 'ok');
                } catch {
                  /* ignore */
                }
              }, 60);
            } catch {
              /* ignore */
            }
          }, 140);
          return store.get(run.id);
        }
        setTimeout(() => {
          try {
            store.finishRun(run.id, 'COMPLETED', '', 'ok');
          } catch {
            /* ignore */
          }
        }, 60);
        return store.get(run.id);
      },
      cancel(runId) {
        const run = store.get(runId);
        if (!run) return null;
        store.updateRun(runId, { state: 'CANCELLED', endedAt: new Date().toISOString() });
        return store.get(runId);
      },
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
    },
    audit: { status: () => ({ writable: true }), append: () => {}, prune: () => null, retentionDays: 30 },
  };
  core.triggerManager = new TriggerManager({ core, store: triggers });
  core.triggerManager.fire = async (id, options = {}) => {
    const trigger = core.triggers.get(id);
    if (!trigger) return { skipped: true, status: 404, reason: '找不到这个自动化', code: 'trigger_missing' };
    if (trigger.enabled === false && options.manual !== true) {
      return { skipped: true, reason: '触发器已停用', reasonCode: 'trigger_disabled' };
    }
    const workflow = core.workflows.get(trigger.workflowId);
    if (!workflow) {
      return {
        skipped: true,
        status: 409,
        reason: `绑定的模板 ${trigger.workflowId} 已不存在`,
        code: 'trigger_template_missing',
      };
    }
    calls.fire.push({ id, manual: options.manual === true, reason: options.reason || '' });
    const run = store.createRun({
      prompt: `自动化 ${trigger.name || trigger.id}`,
      title: trigger.name || `自动化 ${trigger.id}`,
      mode: 'lead',
      cwd: trigger.cwd || dir,
      workspace: trigger.cwd || dir,
      harnessIds: HARNESSES,
      workflowId: trigger.workflowId,
      workflowName: workflow.name,
      origin: {
        kind: 'automation',
        automationId: id,
        triggerId: id,
        triggerType: trigger.type,
        eventSummary: options.reason || '手动触发',
      },
      graph: {
        tasks: [{ id: 't1', title: '巡检', status: 'COMPLETED', assignedHarness: 'workbuddy' }],
        ok: true,
      },
    });
    store.finishRun(run.id, 'COMPLETED', '', 'ok');
    core.triggers.recordRun(id, { runId: run.id, threadId: run.id, reason: options.reason || '手动触发' });
    core.triggers.recordOutcome(id, { runId: run.id, state: 'COMPLETED' });
    return { run: store.get(run.id), reason: options.reason || '手动触发' };
  };
  return { core, store, workflows, triggers, knowledgeByRun, calls, dir };
}

export async function boot(t, options = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-f3-e2e-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const built = makeCore(dir, options);
  const token = options.token || 'e2e-f3-0123456789abcdef';
  const server = await startServer({ core: built.core, token, port: 0 });
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.port}`, token, ...built };
}

export async function openPage(t, ready, viewport = { width: 1360, height: 900 }) {
  const { browser, reason } = await launchBrowser();
  if (!browser) {
    skipWithoutBrowser(t, reason);
    return null;
  }
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.goto(`${ready.base}/#t=${ready.token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#window:not([hidden])', { timeout: 10_000 });
  await page.waitForSelector('#send-btn', { state: 'attached', timeout: 10_000 });
  await page.waitForSelector('#history-list', { state: 'attached', timeout: 10_000 });
  return { page, errors, browser };
}

export function createTrigger(ready, raw) {
  const workflow = ready.workflows.get(raw.workflowId) || ready.workflows.list()[0];
  const result = ready.triggers.create(
    {
      permissions: { fullAccess: false, sandboxMode: 'inherit' },
      ...raw,
      workflowId: workflow.id,
    },
    {
      workflow,
      harnessIds: HARNESSES,
      validate: (trigger, ctx) => validateTrigger(trigger, ctx),
    },
  );
  if (!result.ok) throw new Error(result.error);
  return result.trigger;
}

export async function apiJson(ready, method, pathname, body) {
  const res = await fetch(`${ready.base}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${ready.token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  let parsed = null;
  try {
    parsed = await res.json();
  } catch {
    parsed = null;
  }
  return { status: res.status, body: parsed };
}

export function seedRun(store, dir, overrides = {}) {
  const run = store.createRun({
    prompt: overrides.prompt || 'F3 测试运行',
    title: overrides.title || 'F3 测试运行',
    mode: 'lead',
    cwd: dir,
    workspace: dir,
    harnessIds: HARNESSES,
    threadId: overrides.threadId,
    graph: overrides.graph || {
      tasks: [{ id: 't1', kind: 'agent', title: '巡检', status: 'COMPLETED', assignedHarness: 'workbuddy' }],
      nodeMap: {},
      ok: true,
    },
    ...overrides,
  });
  return run;
}

export function nowPlus(ms) {
  return new Date(Date.now() + ms).toISOString();
}
