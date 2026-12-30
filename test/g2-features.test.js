/* G2：知识/自动化模型人话与显示名、本次完全访问贯通（草稿→确认→运行）与安全边界。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { DraftStore, ThreadStore } from '../src/drafts/store.js';
import { normalizeDraft, newDraftId, newThreadId, newTurnId } from '../src/drafts/schema.js';
import { publicDraft } from '../src/drafts/sanitize.js';
import {
  createThreadWithPlan,
  createTurnWithPlan,
  patchDraft,
  replanDraft,
  runDraft,
  undoDraft,
  forkDraft,
} from '../src/drafts/service.js';
import { Orchestrator } from '../src/orchestrator.js';
import { availableModels } from '../public/app/plan-card-model.js';
import { reviewerFallbackOption } from '../public/app/draft-edit-model.js';
import { automationRowModel, reauthorizationNotice } from '../public/app/automation-model.js';

const HARNESSES = ['alpha', 'beta'];

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-g2-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function makeCore(t, { allowFullAccess = false } = {}) {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const drafts = new DraftStore(path.join(dir, 'drafts.json'));
  drafts.load();
  const threads = new ThreadStore(path.join(dir, 'threads.json'));
  threads.load();
  const starts = [];
  const audits = [];
  const settings = {
    workspaceRoots: [dir],
    budget: { policy: 'stop', limits: {} },
    sandbox: { mode: 'off' },
    planner: { llm: { enabled: 'off' } },
    allowFullAccess,
  };
  const core = {
    dir,
    store,
    drafts,
    threads,
    audit: { append: (record) => audits.push(record) },
    config: {
      get settings() {
        return settings;
      },
      updateSettings(patch) {
        Object.assign(settings, patch);
        return settings;
      },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      capabilityProfiles: () => ({}),
      listHarnessesAsync: async () => [],
    },
    projects: { get: () => null, rootsFor: () => [dir], list: () => [] },
    orchestrator: {
      start: async (input, options = {}) => {
        starts.push({ input, options });
        const run = store.createRun(
          {
            prompt: input.prompt,
            mode: input.mode,
            cwd: input.cwd,
            projectId: input.projectId || '',
            workspace: input.workspace,
            harnessIds: input.harnessIds || [],
            threadId: input.thread?.id,
            turn: input.thread?.turn,
            graph: input.graph,
            draftId: input.draftId,
            draftRevision: input.draftRevision,
            confirmedBy: input.confirmedBy,
            confirmedAt: input.confirmedAt,
            confirmedHash: input.confirmedHash,
            permission: input.fullAccess === true ? { mode: 'full' } : { mode: 'workspace' },
          },
          { id: options.runId || options.id },
        );
        return run;
      },
      cancel: (id) => {
        store.finishRun(id, 'CANCELLED', '已取消', null);
        return store.get(id);
      },
    },
  };
  return { core, dir, store, drafts, threads, starts, audits, settings };
}

async function boot(t, options = {}) {
  const made = makeCore(t, options);
  const token = 'g2-token-0123456789abcdef';
  const server = await startServer({ core: made.core, token, port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const req = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, body: json };
  };
  return { ...made, base, req };
}

test('G2.4 复核者回退显示名：roster/内建显示名优先，未知回退「当前复核者」而非内部 id', () => {
  assert.deepEqual(reviewerFallbackOption('dsh', []), ['dsh', 'DeepSeek Harness']);
  assert.deepEqual(reviewerFallbackOption('dsh', [{ id: 'dsh', name: 'dsh' }]), ['dsh', 'DeepSeek Harness']);
  assert.deepEqual(reviewerFallbackOption('custom_x', [{ id: 'custom_x', name: '我的自定义模型' }]), [
    'custom_x',
    '我的自定义模型',
  ]);
  const unknown = reviewerFallbackOption('legacy_unknown_id', [{ id: 'alpha', name: 'Alpha' }]);
  assert.equal(unknown[0], 'legacy_unknown_id', '提交值仍是原 id');
  assert.equal(unknown[1], '当前复核者');
});

test('G2.1/G2.2 模型人话：执行者显示名、自动化重授权说明不暴露版本号或内部字段', () => {
  const models = availableModels({ defaults: { harnesses: ['workbuddy', 'dsh'] }, graph: { tasks: [] } }, [
    { id: 'workbuddy', name: 'workbuddy', detected: true },
    { id: 'dsh', name: 'dsh', detected: true },
  ]);
  assert.deepEqual(
    models.map((item) => [item.id, item.name]),
    [
      ['workbuddy', 'WorkBuddy'],
      ['dsh', 'DeepSeek Harness'],
    ],
  );
  const row = automationRowModel({
    id: 'trg_abcdef123456',
    name: '巡检',
    type: 'schedule',
    enabled: true,
    schedule: { everySec: 1800 },
    workflowVersion: 1,
    status: { templateVersionPinned: 1, templateVersionCurrent: 2 },
  });
  assert.equal(row.triggerSummary, '每 30 分钟');
  assert.equal(row.statusLabel, '需重新授权');
  const notice = reauthorizationNotice(row);
  assert.match(notice, /模板已产生新版本/);
  assert.match(notice, /重新授权/);
  assert.equal(/v\d/.test(notice), false, '重授权提示不出现 vN');
  assert.equal(notice.includes('fingerprint'), false);
});

test('G2.3 完全访问接口：全局关闭拒绝/不暴露意图，开启后只写草稿意图、不自动全权', async (t) => {
  const { core, req, drafts, settings, audits } = await boot(t, { allowFullAccess: false });
  const denied = await req('POST', '/api/threads', {
    prompt: '帮我写一份说明',
    harnessIds: ['alpha'],
    cwd: core.dir,
    workspace: core.dir,
    fullAccess: true,
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, 'full_access_disabled');
  assert.equal(drafts.list().length, 0, '被拒绝时不创建草稿');
  assert.equal(
    audits.some(
      (a) =>
        a.event === 'draft.full_access_rejected' &&
        a.outcome === 'failed' &&
        a.detail?.code === 'full_access_disabled' &&
        a.detail?.stage === 'plan',
    ),
    true,
    '全局关闭时非法申请完全访问被拒并写审计',
  );

  settings.allowFullAccess = true;
  const created = await req('POST', '/api/threads', {
    prompt: '帮我写一份说明',
    harnessIds: ['alpha'],
    cwd: core.dir,
    workspace: core.dir,
    fullAccess: true,
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.draft.permissions.fullAccess, true, '公开草稿带只读权限意图');
  assert.equal(created.body.draft.status, 'draft', '创建草稿不会自动运行');
  assert.equal(core.store.list().length, 0, '确认前不创建 run');
  assert.equal(
    audits.some((a) => a.event === 'draft.created' && a.detail?.fullAccess === true),
    true,
    '审计记录草稿申请了完全访问',
  );
  // 计划卡取消完全访问：只能清为 false，不能在编辑时开启 true
  const draftId = created.body.draft.id;
  const cleared = await patchDraft(core, draftId, {
    baseRevision: created.body.draft.revision,
    permissions: { fullAccess: false },
  });
  assert.equal(cleared.draft.permissions.fullAccess, false);
  await assert.rejects(
    () =>
      patchDraft(core, draftId, {
        baseRevision: cleared.draft.revision,
        permissions: { fullAccess: true },
      }),
    (err) => err.status === 400 && err.code === 'full_access_not_requested',
  );
  assert.equal(
    audits.some(
      (a) =>
        a.event === 'draft.patch_rejected' &&
        a.outcome === 'failed' &&
        a.detail?.code === 'full_access_not_requested',
    ),
    true,
    '编辑草稿试图开启完全访问被拒并写审计',
  );
});

test('G2.3 确认运行安全门：全局允许 + 草稿携带 + 显式确认缺一不可，且只跑本次', async (t) => {
  const { core, req, settings, starts, audits, store } = await boot(t, { allowFullAccess: true });
  const turn = await req('POST', '/api/threads', {
    prompt: '检查这台机器',
    harnessIds: ['alpha'],
    cwd: core.dir,
    workspace: core.dir,
    fullAccess: true,
  });
  assert.equal(turn.status, 201);
  const draftId = turn.body.draft.id;
  const rev = turn.body.draft.revision;

  // 缺显式确认 → 拒绝，不创建 run
  const noAck = await req('POST', `/api/drafts/${draftId}/run`, {
    confirmedRevision: rev,
    confirm: true,
  });
  assert.equal(noAck.status, 400);
  assert.equal(noAck.body.code, 'full_access_unacknowledged');
  assert.equal(starts.length, 0);
  // confirm 缺 full_access/未确认 → 拒绝
  const onlyFlag = await req('POST', `/api/drafts/${draftId}/run`, {
    confirmedRevision: rev,
    confirm: true,
    fullAccess: true,
  });
  assert.equal(onlyFlag.status, 400);
  assert.equal(onlyFlag.body.code, 'full_access_unacknowledged');

  // 全局被关掉后再确认 → 拒绝
  settings.allowFullAccess = false;
  const disabled = await req('POST', `/api/drafts/${draftId}/run`, {
    confirmedRevision: rev,
    confirm: true,
    fullAccess: true,
    acknowledgeFullAccess: true,
  });
  assert.equal(disabled.status, 403);
  assert.equal(disabled.body.code, 'full_access_disabled');
  assert.equal(starts.length, 0);

  // 全部满足 → 运行记录 fullAccess（旧沙箱语义沿用 resolvePermissionPolicy）
  settings.allowFullAccess = true;
  const ok = await req('POST', `/api/drafts/${draftId}/run`, {
    confirmedRevision: rev,
    confirm: true,
    fullAccess: true,
    acknowledgeFullAccess: true,
  });
  assert.equal(ok.status, 201);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].input.fullAccess, true);
  assert.equal(starts[0].input.acknowledgeFullAccess, true);
  assert.equal(store.get(ok.body.run.id).permission.mode, 'full');
  assert.equal(
    audits.some((a) => a.event === 'run.started' && a.detail?.fullAccess === true),
    true,
  );

  // 未申请完全访问的普通草稿不能通过直传 fullAccess 提权
  const plain = await req('POST', '/api/threads', {
    prompt: '普通任务',
    harnessIds: ['alpha'],
    cwd: core.dir,
    workspace: core.dir,
  });
  assert.equal(plain.body.draft.permissions.fullAccess, false);
  const escalate = await req('POST', `/api/drafts/${plain.body.draft.id}/run`, {
    confirmedRevision: plain.body.draft.revision,
    confirm: true,
    fullAccess: true,
    acknowledgeFullAccess: true,
  });
  assert.equal(escalate.status, 400);
  assert.equal(escalate.body.code, 'full_access_not_requested');
  assert.equal(starts.length, 1, '非法提权不创建新运行');
  const rejectedCodes = audits
    .filter((a) => a.event === 'draft.run_rejected' && a.outcome === 'failed')
    .map((a) => a.detail?.code);
  for (const code of ['full_access_unacknowledged', 'full_access_disabled', 'full_access_not_requested']) {
    assert.equal(rejectedCodes.includes(code), true, `拒绝路径写审计：${code}`);
  }
  assert.equal(
    audits.some((a) => a.event === 'draft.run_rejected' && JSON.stringify(a).includes('检查这台机器')),
    false,
    '拒绝审计不落需求或指令正文',
  );
});

test('G2.3 单次不继承：新一轮/续规划/另存派生默认 false；同一草稿编辑/普通重规划保留意图', async (t) => {
  const { core, settings, starts, store } = await boot(t, { allowFullAccess: true });
  settings.allowFullAccess = true;
  const first = await createThreadWithPlan(core, {
    prompt: '第一轮完全访问任务',
    harnessIds: ['alpha'],
    cwd: core.dir,
    workspace: core.dir,
    fullAccess: true,
  });
  assert.equal(first.draft.permissions.fullAccess, true);
  const draftId = first.draft.id;
  // 同一草稿改标题/普通编辑保持意图（normalizeDraft 保留 permissions）
  const edited = await patchDraft(core, draftId, {
    baseRevision: first.draft.revision,
    title: '改名后的任务',
  });
  assert.equal(edited.draft.permissions.fullAccess, true, '同一草稿编辑不丢完全访问意图');
  // 普通重规划保持原草稿意图（用户仍需在计划卡确认取消或确认运行）
  const replanned = await replanDraft(core, draftId, {
    baseRevision: edited.draft.revision,
    mode: 'preview',
  });
  assert.equal(replanned.proposedDraft.permissions.fullAccess, true, '同一草稿重规划保留意图');
  // 运行一次含完全访问的草稿
  const runOk = await runDraft(
    core,
    first.draft.id,
    {
      confirmedRevision: edited.draft.revision,
      confirm: true,
      fullAccess: true,
      acknowledgeFullAccess: true,
    },
    { idempotencyKey: 'g2-full-0001' },
  );
  assert.equal(runOk.run.permission?.mode, 'full');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].input.fullAccess, true);
  store.finishRun(runOk.run.id, 'COMPLETED', '', 'ok');
  // 同话题下一轮（新草稿）默认 false：不继承上一轮单次授权
  const next = await createTurnWithPlan(core, first.thread.id, {
    prompt: '第二轮普通任务',
    harnessIds: ['alpha'],
  });
  assert.equal(next.draft.permissions.fullAccess, false, '新一轮草稿默认不继承完全访问');
  // 续规划草稿（followup.mode=continue）重规划默认 false
  const contDraft = await core.drafts.create(
    normalizeDraft({
      id: newDraftId(),
      threadId: newThreadId(),
      turnId: newTurnId(),
      turn: 1,
      title: '续规划',
      prompt: '继续',
      graph: {
        tasks: [
          {
            id: 'n1',
            kind: 'agent',
            title: '继续步骤',
            description: '继续步骤',
            assignedHarness: 'alpha',
            dependencies: [],
          },
        ],
      },
      defaults: { harnesses: ['alpha'], mode: 'lead', rounds: 1, synthesize: false },
      permissions: { fullAccess: true },
      followup: {
        mode: 'continue',
        sourceRunId: 'run_source01',
        completedCount: 0,
        completed: [],
      },
      target: { projectId: '', cwd: core.dir, workspace: core.dir, imports: [], dependsOnRuns: [] },
    }),
    { runExists: () => true },
  );
  assert.equal(publicDraft(contDraft, { runExists: () => true }).permissions.fullAccess, true);
  const contReplan = await replanDraft(core, contDraft.id, {
    baseRevision: contDraft.revision,
    mode: 'preview',
  });
  assert.equal(contReplan.proposedDraft.permissions.fullAccess, false, '续规划草稿重新规划默认关闭完全访问');
  // 旧 run 已存在且为新轮创建了草稿，确认该草稿走普通权限
  const normalDraft = core.drafts.get(next.draft.id);
  const normalRun = await runDraft(
    core,
    normalDraft.id,
    { confirmedRevision: normalDraft.revision, confirm: true },
    { idempotencyKey: 'g2-full-0002' },
  );
  assert.notEqual(normalRun.run.id, runOk.run.id);
  assert.equal(starts[1].input.fullAccess, false, '下一轮不继承完全访问');
  assert.equal(starts[1].input.acknowledgeFullAccess, false);
});

test('G2.3 拒绝路径审计补全：新一轮规划全局关闭 403 也写审计，permissions.fullAccess 直传同样被拒', async (t) => {
  const { core, settings, audits } = await boot(t, { allowFullAccess: false });
  const first = await createThreadWithPlan(core, {
    prompt: '第一轮',
    harnessIds: ['alpha'],
    cwd: core.dir,
    workspace: core.dir,
  });
  await assert.rejects(
    () =>
      createTurnWithPlan(core, first.thread.id, {
        prompt: '第二轮申请完全访问',
        harnessIds: ['alpha'],
        permissions: { fullAccess: true },
      }),
    (err) => err.status === 403 && err.code === 'full_access_disabled',
  );
  assert.equal(
    audits.some(
      (a) =>
        a.event === 'draft.full_access_rejected' &&
        a.outcome === 'failed' &&
        a.detail?.code === 'full_access_disabled' &&
        a.detail?.stage === 'turn_plan' &&
        a.detail?.threadId === first.thread.id,
    ),
    true,
    '新一轮规划拒绝也写审计并带线程/阶段',
  );
  settings.allowFullAccess = true;
  const deniedRun = await runDraft(
    core,
    first.draft.id,
    {
      confirmedRevision: first.draft.revision,
      confirm: true,
      permissions: { fullAccess: true },
      acknowledgeFullAccess: true,
    },
    { idempotencyKey: 'g2-full-0003' },
  ).catch((err) => err);
  assert.equal(deniedRun.status, 400);
  assert.equal(deniedRun.code, 'full_access_not_requested');
});

test('G2.3 fork/undo 不复活完全访问意图', async (t) => {
  const { core, settings } = await boot(t, { allowFullAccess: true });
  settings.allowFullAccess = true;
  const created = await createThreadWithPlan(core, {
    prompt: '完全访问草稿',
    harnessIds: ['alpha'],
    cwd: core.dir,
    workspace: core.dir,
    fullAccess: true,
  });
  assert.equal(created.draft.permissions.fullAccess, true);
  const cleared = await patchDraft(core, created.draft.id, {
    baseRevision: created.draft.revision,
    permissions: { fullAccess: false },
  });
  assert.equal(cleared.draft.permissions.fullAccess, false);
  // 撤销回到「取消完全访问之前」的快照，也不能把单次完全访问意图复活。
  const undone = await undoDraft(core, created.draft.id, {
    baseRevision: cleared.draft.revision,
    toRevision: created.draft.revision,
  });
  assert.equal(undone.draft.permissions.fullAccess, false, 'undo 强制 fullAccess=false');
  // 派生到新草稿/新轮次默认 false，不继承原草稿意图。
  const source = await createThreadWithPlan(core, {
    prompt: '派生来源',
    harnessIds: ['alpha'],
    cwd: core.dir,
    workspace: core.dir,
    fullAccess: true,
  });
  const forked = await forkDraft(core, source.draft.id, {});
  assert.equal(forked.draft.permissions.fullAccess, false, 'fork 创建的新草稿默认 false');
});

test('G2.3 人工接管重试不自动继承完全访问，显式确认才透传', async (t) => {
  const dir = tempDir(t);
  const run = {
    id: 'run_retry_g2',
    prompt: '原任务',
    cwd: dir,
    workspace: dir,
    projectId: '',
    kind: 'run',
    harnessIds: ['alpha'],
    permission: { mode: 'full' },
    graph: {
      tasks: [
        {
          id: 't1',
          kind: 'agent',
          title: '失败任务',
          description: '做一件事',
          assignedHarness: 'alpha',
          status: 'FAILED',
        },
      ],
    },
  };
  const orchestrator = new Orchestrator({
    store: { get: (id) => (id === run.id ? run : null) },
    config: {
      settings: { maxConcurrent: 2, allowFullAccess: true, workspaceRoots: [dir] },
      findHarness: (id) => (id === 'alpha' ? { id: 'alpha', name: 'alpha', detected: true } : null),
      runtimeSecrets: () => ({}),
    },
    board: null,
  });
  const captured = [];
  orchestrator.start = async (input) => {
    captured.push(input);
    return { id: `run_retried_${captured.length}` };
  };
  await orchestrator.retryTask(run.id, 't1', {});
  assert.notEqual(captured[0].fullAccess, true, '未显式确认时不继承原 run 的完全访问');
  assert.notEqual(captured[0].acknowledgeFullAccess, true);
  await orchestrator.retryTask(run.id, 't1', {
    fullAccess: true,
    acknowledgeFullAccess: true,
  });
  assert.equal(captured[1].fullAccess, true, '显式确认时才透传 fullAccess');
  assert.equal(captured[1].acknowledgeFullAccess, true);
});
