import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { DraftStore, ThreadStore } from '../src/drafts/store.js';
import { WorkflowStore } from '../src/workflows/store.js';
import { compileDraft } from '../src/drafts/compile.js';

const HARNESSES = ['alpha', 'beta', 'gamma'];

function makeCore(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-tpl-p2-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const store = new Store(path.join(dir, 'sessions.json'));
  const drafts = new DraftStore(path.join(dir, 'drafts.json'));
  drafts.load();
  const threads = new ThreadStore(path.join(dir, 'threads.json'));
  threads.load();
  const workflows = new WorkflowStore(path.join(dir, 'workflows.json'));
  workflows.load();
  const starts = [];
  const core = {
    dir,
    store,
    drafts,
    threads,
    workflows,
    audit: { append: () => {} },
    config: {
      settings: {
        workspaceRoots: [dir],
        budget: { policy: 'stop', limits: {} },
        planner: { llm: { enabled: 'off' } },
      },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      capabilityProfiles: () => ({}),
      listHarnessesAsync: async () => [],
    },
    projects: { get: () => null, rootsFor: () => [dir], list: () => [] },
    orchestrator: {
      start: async (input, options = {}) => {
        starts.push(input);
        return store.createRun(
          {
            prompt: input.prompt,
            mode: input.mode,
            cwd: input.cwd,
            projectId: input.projectId || '',
            harnessIds: input.harnessIds || [],
            threadId: input.thread?.id,
            turn: input.thread?.turn,
            graph: input.graph,
            design: input.design,
            draftId: input.draftId,
            draftRevision: input.draftRevision,
            confirmedBy: input.confirmedBy,
            confirmedAt: input.confirmedAt,
            confirmedHash: input.confirmedHash,
            graphVersion: input.graphVersion,
            origin: input.origin,
            parentRunId: input.parentRunId,
            budget: input.budget,
            workflowId: input.workflowId,
            workflowName: input.workflowName,
            workflowVersion: input.workflowVersion,
          },
          { id: options.runId || options.id },
        );
      },
      cancel: () => null,
    },
  };
  return { core, dir, store, drafts, threads, workflows, starts };
}

async function boot(t) {
  const made = makeCore(t);
  const token = 'tpl-p2-token';
  const server = await startServer({ core: made.core, token, port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const req = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: auth,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, headers: res.headers, body: json };
  };
  return { ...made, base, auth, req };
}

test('草稿→模板→草稿→运行→草稿快照往返：复合块如实展开为普通节点，字段不丢', async (t) => {
  const { req, workflows, drafts, starts, core } = await boot(t);
  const created = await req('POST', '/api/drafts', {
    source: 'blank',
    title: '讨论复核草稿',
    prompt: '评审方案并给出建议',
    promptTemplate: '请处理：{{topic}}',
    params: [{ name: 'topic', label: '主题', type: 'string', default: '默认主题', maxLength: 100 }],
    defaults: {
      harnesses: HARNESSES,
      rounds: 3,
      synthesize: false,
      timeoutSec: 120,
      budget: { policy: 'stop', limits: { maxAgents: 3, maxCostUsd: 2 } },
    },
    graph: {
      tasks: [
        {
          id: 'plan1',
          kind: 'agent',
          title: '计划',
          description: '拆解需求',
          assignedHarness: 'alpha',
        },
        {
          id: 'panel1',
          kind: 'panel',
          title: '方案讨论',
          dependencies: ['plan1'],
          params: {
            topic: '评估方案 A/B',
            participants: [
              { harnessId: 'beta', role: 'proposer' },
              { harnessId: 'gamma', role: 'red-team' },
            ],
            maxRounds: 1,
            minRounds: 1,
            consensus: { strategy: 'all' },
          },
        },
      ],
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.draft.id;

  // 保存为模板：复合块展开为普通节点；触发器等设计层节点不进入模板
  const saved = await req('POST', `/api/drafts/${id}/save-template`, {
    baseRevision: 1,
    name: '方案评审模板',
    description: '模板说明',
    domain: 'review',
    tags: ['示例'],
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const wfId = saved.body.workflow.id;
  assert.match(wfId, /^wf_/);
  assert.equal(saved.body.draft.templateId, wfId);
  assert.equal(saved.body.draft.templateVersion, 1);
  const wf = workflows.get(wfId);
  assert.ok(wf);
  assert.equal(
    wf.graph.tasks.some((n) =>
      ['panel', 'parallel', 'review', 'loop', 'aggregate', 'trigger'].includes(n.kind),
    ),
    false,
  );
  assert.ok(wf.graph.tasks.some((n) => n.kind === 'agent' && /方案讨论/.test(n.title || '')));
  assert.equal(wf.defaults.timeoutSec, 120);
  assert.equal(wf.defaults.budget.limits.maxAgents, 3);
  assert.equal(wf.promptTemplate, '请处理：{{topic}}');
  assert.equal(wf.params.length, 1);
  assert.equal(wf.params[0].name, 'topic');

  // 覆盖保存产生新版本
  const saved2 = await req('POST', `/api/drafts/${id}/save-template`, {
    baseRevision: 1,
    name: '方案评审模板',
    overwriteWorkflowId: wfId,
    note: '第二版',
  });
  assert.equal(saved2.status, 200, JSON.stringify(saved2.body));
  assert.equal(saved2.body.workflow.version, 2);
  assert.equal(saved2.body.draft.templateVersion, 2);

  // 模板 → 新草稿：保留 params/defaults/promptTemplate/普通图；不自动运行
  const fromTpl = await req('POST', '/api/drafts', {
    source: 'template',
    templateId: wfId,
    prompt: '用模板评审',
  });
  assert.equal(fromTpl.status, 201, JSON.stringify(fromTpl.body));
  assert.equal(starts.length, 0);
  const tplDraft = fromTpl.body.draft;
  assert.equal(
    tplDraft.graph.tasks.some((n) =>
      ['panel', 'parallel', 'review', 'loop', 'aggregate', 'trigger'].includes(n.kind),
    ),
    false,
  );
  assert.equal(tplDraft.defaults.timeoutSec, 120);
  assert.equal(tplDraft.defaults.budget.limits.maxAgents, 3);
  assert.equal(tplDraft.promptTemplate, '请处理：{{topic}}');
  assert.equal(tplDraft.params[0].name, 'topic');
  assert.equal(tplDraft.templateId, wfId);
  assert.equal(tplDraft.templateVersion, 2);
  assert.equal(tplDraft.rationale.estimates.agentCalls >= 3, true);
  // 草稿可直接编译（不启动运行）
  const compiled = compileDraft(core, drafts.get(tplDraft.id), { params: { topic: '安全' } });
  assert.ok(compiled.startInput.graph.tasks.length >= 3);
  assert.equal(compiled.startInput.mode, 'lead');
  assert.equal(starts.length, 0);

  // 确认并运行 → 运行快照 → 再生成草稿
  const confirmed = await req('POST', `/api/drafts/${tplDraft.id}/confirm`, {
    confirm: true,
    confirmedRevision: tplDraft.revision,
    params: { topic: '安全' },
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  const run = await req('POST', `/api/drafts/${tplDraft.id}/run`, {
    confirmedRevision: tplDraft.revision,
    confirm: true,
    params: { topic: '安全' },
  });
  assert.equal(run.status, 201, JSON.stringify(run.body));
  assert.equal(starts.length, 1);
  assert.equal(run.body.run.draftId, tplDraft.id);
  assert.equal(run.body.run.workflowId, wfId);

  const fromRun = await req('POST', '/api/drafts', {
    source: 'run-snapshot',
    fromRunId: run.body.run.id,
    title: '从运行另存',
  });
  assert.equal(fromRun.status, 201, JSON.stringify(fromRun.body));
  assert.equal(fromRun.body.draft.source, 'run-snapshot');
  assert.equal(fromRun.body.draft.derivedFromDraftId, tplDraft.id);
  assert.ok(fromRun.body.draft.graph.tasks.length >= 1);
  assert.equal(
    fromRun.body.draft.graph.tasks.every((n) => n.kind === 'agent' || n.kind === 'join'),
    true,
  );
  // 运行快照新草稿也可编译，且不启动新运行
  const compiledRunDraft = compileDraft(core, drafts.get(fromRun.body.draft.id), {});
  assert.ok(compiledRunDraft.startInput.graph.tasks.length >= 1);
  assert.equal(starts.length, 1);
});

test('save-template 校验与并发：旧 baseRevision 409、放弃草稿 409、非法草稿拒绝', async (t) => {
  const { req, workflows } = await boot(t);
  const created = await req('POST', '/api/drafts', {
    source: 'blank',
    prompt: '做一件事',
    graph: {
      tasks: [{ id: 'n1', kind: 'agent', title: '任务', description: '描述', assignedHarness: 'alpha' }],
    },
    defaults: { harnesses: HARNESSES },
  });
  const id = created.body.draft.id;
  const stale = await req('POST', `/api/drafts/${id}/save-template`, { baseRevision: 9, name: '模板' });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'draft_stale');

  const invalidName = await req('POST', `/api/drafts/${id}/save-template`, { baseRevision: 1, name: '' });
  assert.equal(invalidName.status, 400);
  assert.equal(workflows.list().length, 0);

  await req('POST', `/api/drafts/${id}/abandon`, { baseRevision: 1 });
  const abandoned = await req('POST', `/api/drafts/${id}/save-template`, { baseRevision: 1, name: '模板' });
  assert.equal(abandoned.status, 409);
  assert.equal(abandoned.body.code, 'draft_abandoned');
});
