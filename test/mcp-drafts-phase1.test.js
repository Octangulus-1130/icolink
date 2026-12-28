import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runTool, createQuota } from '../src/mcp-tools.js';
import { defaultMcpClient } from '../src/mcp-permissions.js';
import { Store } from '../src/store.js';
import { DraftStore, ThreadStore } from '../src/drafts/store.js';
import { getDraft } from '../src/drafts/service.js';

const textOf = (result) => result.content.map((item) => item.text).join('\n');

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-mcp-draft-p1-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function makeCore(t) {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const drafts = new DraftStore(path.join(dir, 'drafts.json'));
  drafts.load();
  const threads = new ThreadStore(path.join(dir, 'threads.json'));
  threads.load();
  const started = [];
  const audits = [];
  const core = {
    dir,
    store,
    drafts,
    threads,
    audit: { append: (record) => audits.push(record) },
    config: {
      settings: { workspaceRoots: [dir], budget: { policy: 'stop', limits: {} } },
      mergeHarnesses: () => ['alpha', 'beta'].map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnesses: () => ['alpha', 'beta'].map((id) => ({ id, name: id, detected: true })),
      listHarnessesAsync: async () => ['alpha', 'beta'].map((id) => ({ id, name: id, detected: true })),
      findHarness: (id) => (['alpha', 'beta'].includes(id) ? { id, name: id, detected: true } : null),
      capabilityProfiles: () => ({}),
    },
    projects: { get: () => null, rootsFor: () => [dir], list: () => [] },
    orchestrator: {
      start: async (input, options = {}) => {
        started.push({ input, options });
        return store.createRun(
          {
            prompt: input.prompt,
            kind: input.kind === 'trial' ? 'trial' : 'run',
            mode: input.mode || 'lead',
            cwd: input.cwd,
            projectId: input.projectId || '',
            harnessIds: input.harnessIds || ['alpha'],
            threadId: input.thread?.id,
            turn: input.thread?.turn,
            continuedFrom: input.thread?.previousRunId,
            graph: input.graph,
            design: input.design,
            draftId: input.draftId,
            draftRevision: input.draftRevision,
            confirmedBy: input.confirmedBy,
            confirmedAt: input.confirmedAt,
            confirmedHash: input.confirmedHash,
            graphVersion: input.graphVersion,
            origin: input.origin,
          },
          { id: options.runId || options.id },
        );
      },
      cancel: (id) => {
        store.finishRun(id, 'CANCELLED', '取消', null);
        return store.get(id);
      },
    },
  };
  return { core, dir, store, drafts, threads, started, audits };
}

function profileFor(overrides = {}) {
  const base = defaultMcpClient();
  return {
    ...base,
    id: 'work',
    implicit: false,
    requireConfirm: false,
    ...overrides,
    allow: { harnesses: '*', projects: '*', modes: '*', ...(overrides.allow || {}) },
    actions: {
      read: true,
      dispatch: true,
      cancel: true,
      budget: true,
      ...(overrides.actions || {}),
    },
  };
}

test('MCP threads_create 只建草稿/线程，不启动运行；draft_get 返回 GraphView 与预览', async (t) => {
  const { core, threads, drafts, started } = makeCore(t);
  const profile = profileFor();
  const created = await runTool(
    core,
    'icolink_threads_create',
    { prompt: '实现登录页', harnesses: ['alpha'], cwd: core.dir },
    { profile },
  );
  assert.equal(created.isError, undefined, textOf(created));
  const payload = JSON.parse(textOf(created));
  assert.match(payload.thread.id, /^thr_[a-z0-9]{12}$/);
  assert.match(payload.draft.id, /^drf_[a-z0-9]{12}$/);
  assert.equal(payload.draft.status, 'draft');
  assert.equal(started.length, 0, '创建草稿不得启动运行');
  assert.equal(threads.list().length, 1);
  assert.equal(drafts.get(payload.draft.id).revision, 1);

  const got = await runTool(
    core,
    'icolink_draft_get',
    { draftId: payload.draft.id, preview: true },
    { profile },
  );
  assert.equal(got.isError, undefined, textOf(got));
  const detail = JSON.parse(textOf(got));
  assert.equal(detail.draft.id, payload.draft.id);
  assert.equal(detail.expanded.count >= 1, true);
  assert.equal(detail.draft.graphVersion, 1);

  // 只读客户端可以 draft_get，但不能创建草稿/改图/确认运行。
  const readOnly = profileFor({ actions: { read: true, dispatch: false, cancel: false, budget: false } });
  const stillRead = await runTool(
    core,
    'icolink_draft_get',
    { draftId: payload.draft.id },
    { profile: readOnly },
  );
  assert.equal(stillRead.isError, undefined, textOf(stillRead));
  const deniedCreate = await runTool(core, 'icolink_threads_create', { prompt: 'x' }, { profile: readOnly });
  assert.equal(deniedCreate.isError, true);
  assert.match(textOf(deniedCreate), /dispatch/);
  const deniedRun = await runTool(
    core,
    'icolink_draft_confirm_run',
    { draftId: payload.draft.id, confirm: true },
    { profile: readOnly },
  );
  assert.equal(deniedRun.isError, true);
  assert.equal(started.length, 0);
});

test('MCP draft_apply_patch：默认 preview 不改草稿，apply 递增 revision；指令改图提示不支持仍不运行', async (t) => {
  const { core, drafts, started } = makeCore(t);
  const profile = profileFor();
  const created = JSON.parse(
    textOf(
      await runTool(
        core,
        'icolink_threads_create',
        { prompt: '实现登录页', harnesses: ['alpha'], cwd: core.dir },
        { profile },
      ),
    ),
  );
  const draftId = created.draft.id;
  const nodeId = created.draft.graph.tasks[0].id;

  const preview = await runTool(
    core,
    'icolink_draft_apply_patch',
    {
      draftId,
      baseRevision: 1,
      mode: 'preview',
      ops: [{ op: 'updateLayout', positions: { [nodeId]: { x: 100, y: 50 } } }],
    },
    { profile },
  );
  assert.equal(preview.isError, undefined, textOf(preview));
  const previewBody = JSON.parse(textOf(preview));
  assert.equal(previewBody.ok, true);
  assert.equal(drafts.get(draftId).revision, 1, 'preview 不改草稿');

  const applied = await runTool(
    core,
    'icolink_draft_apply_patch',
    {
      draftId,
      baseRevision: 1,
      mode: 'apply',
      ops: [{ op: 'updateLayout', positions: { [nodeId]: { x: 100, y: 50 } } }],
    },
    { profile },
  );
  assert.equal(applied.isError, undefined, textOf(applied));
  const appliedBody = JSON.parse(textOf(applied));
  assert.equal(appliedBody.ok, true);
  assert.equal(appliedBody.draft.revision, 2);
  assert.deepEqual(appliedBody.draft.graph.tasks.find((t) => t.id === nodeId).position, { x: 100, y: 50 });

  const instruction = await runTool(
    core,
    'icolink_draft_apply_patch',
    { draftId, baseRevision: 2, instruction: '把节点改成并行' },
    { profile },
  );
  assert.equal(started.length, 0, '改图/预览都不能启动运行');
  // Phase 1 不接 LLM 自然语言改图：要么报不支持，要么成功但绝不启动运行。
  assert.ok(instruction.isError === true || JSON.parse(textOf(instruction)).ok === true, textOf(instruction));
});

test('MCP draft_confirm_run 确认门与幂等：无 confirm 拒绝，旧 revision 冲突，确认后写入溯源字段', async (t) => {
  const { core, store, drafts, started } = makeCore(t);
  const profile = profileFor();
  const created = JSON.parse(
    textOf(
      await runTool(
        core,
        'icolink_threads_create',
        { prompt: '实现登录页', harnesses: ['alpha'], cwd: core.dir },
        { profile },
      ),
    ),
  );
  const draftId = created.draft.id;

  const noConfirm = await runTool(core, 'icolink_draft_confirm_run', { draftId }, { profile });
  assert.equal(noConfirm.isError, true);
  assert.match(textOf(noConfirm), /confirm: true/);
  assert.equal(started.length, 0);

  const staleRev = await runTool(
    core,
    'icolink_draft_confirm_run',
    { draftId, confirmedRevision: 2, confirm: true },
    { profile },
  );
  assert.equal(staleRev.isError, true);
  assert.match(textOf(staleRev), /草稿已变化|草稿已更新|draft_stale|revision/i);
  assert.equal(started.length, 0);

  const quota = createQuota({ maxActive: 4, maxPerMinute: 10 });
  const ran = await runTool(
    core,
    'icolink_draft_confirm_run',
    { draftId, confirmedRevision: 1, confirm: true, idempotencyKey: 'mcp-draft-run-0001' },
    { profile, quota },
  );
  assert.equal(ran.isError, undefined, textOf(ran));
  const result = JSON.parse(textOf(ran));
  assert.match(result.run.id, /^run_/);
  assert.equal(result.run.draftId, draftId);
  assert.equal(result.run.draftRevision, 1);
  assert.equal(result.run.confirmedBy, 'local-user');
  assert.match(result.run.confirmedHash, /^[a-f0-9]{64}$/);
  assert.equal(result.run.graphVersion, 1);
  assert.equal(result.run.origin.kind, 'user');
  assert.equal(result.run.threadId, created.thread.id);
  assert.equal(started.length, 1);
  assert.equal(getDraft(core, draftId).draft.status, 'consumed');
  assert.equal(drafts.get(draftId).consumedByRunId, result.run.id);
  assert.equal(store.get(result.run.id).draftId, draftId);

  const replay = await runTool(
    core,
    'icolink_draft_confirm_run',
    { draftId, confirmedRevision: 1, confirm: true, idempotencyKey: 'mcp-draft-run-0001' },
    { profile },
  );
  assert.equal(replay.isError, undefined, textOf(replay));
  const replayBody = JSON.parse(textOf(replay));
  assert.equal(replayBody.reused, true);
  assert.equal(replayBody.run.id, result.run.id);
  assert.equal(started.length, 1, '幂等重放不得再次启动');
});

test('MCP dispatch 确认门：无 confirm 拒绝且不运行；createDraftOnly 只建草稿；confirm:true 才运行', async (t) => {
  const { core, drafts, started } = makeCore(t);
  const profile = profileFor();

  const blocked = await runTool(
    core,
    'icolink_dispatch',
    { prompt: '实现登录页', harnesses: ['alpha'] },
    { profile },
  );
  assert.equal(blocked.isError, true);
  const blockedBody = JSON.parse(textOf(blocked));
  assert.equal(blockedBody.code, 'confirm_required');
  assert.equal(started.length, 0);
  assert.equal(drafts.list().length, 0, '无 confirm 且无 createDraftOnly 时连草稿都不建');

  const draftOnly = await runTool(
    core,
    'icolink_dispatch',
    { prompt: '实现登录页', harnesses: ['alpha'], createDraftOnly: true },
    { profile },
  );
  assert.equal(draftOnly.isError, undefined, textOf(draftOnly));
  const payload = JSON.parse(textOf(draftOnly));
  assert.equal(payload.confirmRequired, true);
  assert.equal(payload.draft.status, 'draft');
  assert.equal(started.length, 0, 'createDraftOnly 绝不启动');
  assert.equal(drafts.list().length, 1);

  const ran = await runTool(
    core,
    'icolink_dispatch',
    { prompt: '写一份说明', harnesses: ['alpha'], confirm: true },
    { profile },
  );
  assert.equal(ran.isError, undefined, textOf(ran));
  assert.equal(started.length, 1);
  assert.equal(started[0].input.origin.kind, 'user');
  assert.ok(started[0].input.draftId, '确认门经草稿编译，运行带 draftId');
  assert.equal(started[0].input.confirmedBy, 'local-user');
});
