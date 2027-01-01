/**
 * 运行中节点改派（reassign）修复：
 * 1. 改派待执行节点后，持久化、正在运行的内存任务图与后续实际执行都必须使用新执行者；
 * 2. 只允许改派本运行参与者名单里的已安装执行者，已开始/已结束节点拒绝；
 * 3. 审计 node.reassigned 只记 ID 与 hasNote，不记录备注正文；
 * 4. HTTP API POST /api/runs/:runId/nodes/:nodeId/reassign 与 CLI/MCP 共用同一校验与审计。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { Orchestrator } from '../src/orchestrator.js';
import { Store } from '../src/store.js';
import { startServer } from '../src/server.js';

function tempDir(t, prefix = 'icolink-reassign-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function tempStore(t) {
  const file = path.join(os.tmpdir(), `icolink-reassign-${randomUUID()}.json`);
  t.after(() => {
    try {
      fs.unlinkSync(file);
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(`${file}.runs`, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });
  return new Store(file);
}

function makeHarness(id, name = id) {
  return { id, name, monogram: name.slice(0, 2), detected: true, timeoutMs: 60_000 };
}

function fakeConfig(harnesses, roots) {
  const config = {
    settings: {
      maxConcurrent: 4,
      defaultTimeoutMs: 60_000,
      workspaceRoots: roots,
      sandbox: { mode: 'off' },
      budget: {},
      empiricalScoring: { enabled: false },
      qualityModelReview: false,
    },
    findHarness: (id) => harnesses.find((item) => item.id === id) || null,
    runtimeSecrets: () => ({}),
    listHarnessesAsync: async () => harnesses.map((item) => ({ ...item })),
    mergeHarnesses: () => harnesses.map((item) => ({ merged: { ...item } })),
    updateSettings: (patch) => {
      Object.assign(config.settings, patch || {});
      return config.settings;
    },
    capabilityProfiles: () => ({}),
    secretsSummary: () => ({ detected: [], missing: [] }),
    bridgeEndpoint: () => '',
  };
  return config;
}

const ok = (harness, text = `${harness.name} 的产出`) => ({
  state: 'COMPLETED',
  reason: 'ok',
  output: text,
  exitCode: 0,
  durationMs: 2,
  error: '',
  truncated: false,
  stdinMode: false,
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitRun(store, id) {
  for (let index = 0; index < 2000; index += 1) {
    const run = store.get(id);
    if (run && ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(run.state)) return run;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('运行没有在预期时间内结束');
}

test('运行中改派：待执行节点实际按新执行者运行，持久化与审计一致', async (t) => {
  const dir = tempDir(t);
  const store = tempStore(t);
  const audits = [];
  const harnesses = [makeHarness('a'), makeHarness('b'), makeHarness('c')];
  const started = deferred();
  const release = deferred();
  const calls = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, [dir]),
    board: null,
    audit: { append: (record) => audits.push(record) },
    execute: async ({ harness }) => {
      calls.push(harness.id);
      if (harness.id === 'a') {
        started.resolve();
        await release.promise;
      }
      return ok(harness);
    },
  });

  const run = await orchestrator.start({
    prompt: '两件有依赖的事',
    cwd: dir,
    harnessIds: ['a', 'b', 'c'],
    mode: 'lead',
    synthesize: false,
    graph: {
      tasks: [
        { id: 't1', title: '第一件', description: '先做', assignedHarness: 'a' },
        { id: 't2', title: '第二件', description: '再做', assignedHarness: 'b', dependencies: ['t1'] },
      ],
    },
  });
  await started.promise;

  // t1 已经在跑，不能改派
  assert.throws(
    () => orchestrator.reassignNode(run.id, 't1', 'c'),
    (error) => error.status === 409 && error.code === 'node_not_pending',
  );
  // t2 还没开始：运行中改派为 c
  const note = '改派给 c，备注正文不写进审计';
  const changed = orchestrator.reassignNode(run.id, 't2', 'c', note);
  assert.equal(changed.nodeId, 't2');
  assert.equal(changed.harnessId, 'c');
  assert.equal(changed.run.graph.tasks.find((task) => task.id === 't2').assignedHarness, 'c');

  release.resolve();
  const done = await waitRun(store, run.id);
  assert.equal(done.state, 'COMPLETED');
  assert.deepEqual(calls, ['a', 'c'], 't2 必须由改派后的 c 实际执行，而不是原执行者 b');

  const t2Step = done.steps.find((step) => step.taskId === 't2');
  assert.ok(t2Step, '应有 t2 的步骤记录');
  assert.equal(t2Step.harnessId, 'c');
  assert.equal(done.graph.tasks.find((task) => task.id === 't2').assignedHarness, 'c');

  const audit = audits.find((record) => record.event === 'node.reassigned');
  assert.ok(audit, '必须写 node.reassigned 审计');
  assert.equal(audit.detail.nodeId, 't2');
  assert.equal(audit.detail.harnessId, 'c');
  assert.equal(audit.detail.hasNote, true);
  assert.equal(JSON.stringify(audit).includes(note), false, '审计不得包含备注正文');
});

test('改派校验：未知执行者与非本运行参与者均拒绝，且不改动任务图', async (t) => {
  const dir = tempDir(t);
  const store = tempStore(t);
  const harnesses = [makeHarness('a'), makeHarness('b'), makeHarness('d')];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, [dir]),
    board: null,
    execute: async ({ harness }) => ok(harness),
  });
  const run = store.createRun({
    prompt: '校验',
    mode: 'lead',
    cwd: dir,
    harnessIds: ['a', 'b'],
    state: 'RUNNING',
    graph: {
      tasks: [
        { id: 't1', title: '第一件', description: 'x', status: 'RUNNING', assignedHarness: 'a' },
        { id: 't2', title: '第二件', description: 'y', status: 'PENDING', assignedHarness: 'b' },
      ],
    },
  });
  store.updateRun(run.id, { state: 'RUNNING' });

  assert.throws(
    () => orchestrator.reassignNode(run.id, 't2', 'zzz'),
    (error) => error.status === 400 && error.code === 'harness_unknown',
  );
  assert.throws(
    () => orchestrator.reassignNode(run.id, 't2', 'd'),
    (error) => error.status === 400 && error.code === 'harness_not_participant',
  );
  assert.throws(
    () => orchestrator.reassignNode(run.id, 't2', ''),
    (error) => error.status === 400 && error.code === 'harness_required',
  );
  assert.equal(
    store.get(run.id).graph.tasks.find((task) => task.id === 't2').assignedHarness,
    'b',
    '拒绝后的任务图保持原执行者',
  );
});

async function bootApi(t) {
  const dir = tempDir(t);
  const store = tempStore(t);
  const audits = [];
  const harnesses = [makeHarness('a'), makeHarness('b'), makeHarness('c')];
  const config = fakeConfig(harnesses, [dir]);
  const orchestrator = new Orchestrator({
    store,
    config,
    board: null,
    audit: { append: (record) => audits.push(record) },
    execute: async ({ harness }) => ok(harness),
  });
  const projects = { get: () => null, rootsFor: (_p, roots) => roots || [dir], list: () => [] };
  const core = {
    store,
    config,
    orchestrator,
    projects,
    audit: { append: (record) => audits.push(record) },
  };
  const token = 'reassign-token-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const seedRun = (over = {}) => {
    const run = store.createRun({
      prompt: '改派 HTTP 测试',
      mode: 'lead',
      cwd: dir,
      workspace: dir,
      harnessIds: ['a', 'b', 'c'],
      state: 'RUNNING',
      graph: {
        tasks: [
          { id: 't1', title: '第一件', description: 'x', status: 'RUNNING', assignedHarness: 'a' },
          { id: 't2', title: '第二件', description: 'y', status: 'PENDING', assignedHarness: 'b' },
        ],
      },
      ...over,
    });
    store.updateRun(run.id, { state: 'RUNNING', startedAt: new Date().toISOString() });
    return store.get(run.id);
  };
  const postReassign = async (runId, nodeId, body) => {
    const response = await fetch(`${base}/api/runs/${runId}/nodes/${nodeId}/reassign`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const base = `http://127.0.0.1:${server.port}`;
  return { base, dir, store, audits, seedRun, postReassign };
}

test('改派 HTTP API：运行中改派待执行节点成功并写审计，校验错误码一致', async (t) => {
  const env = await bootApi(t);
  const run = env.seedRun();
  const result = await env.postReassign(run.id, 't2', {
    harnessId: 'c',
    note: '运行中改派',
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.ok, true);
  assert.equal(result.body.nodeId, 't2');
  assert.equal(result.body.harnessId, 'c');
  assert.equal(result.body.run.graph.tasks.find((task) => task.id === 't2').assignedHarness, 'c');
  assert.equal(env.store.get(run.id).graph.tasks.find((task) => task.id === 't2').assignedHarness, 'c');
  const audit = env.audits.find((record) => record.event === 'node.reassigned');
  assert.ok(audit);
  assert.equal(audit.detail.nodeId, 't2');
  assert.equal(audit.detail.harnessId, 'c');

  const unknown = await env.postReassign(run.id, 't2', { harnessId: 'zzz' });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.body.code, 'harness_unknown');

  const missing = await env.postReassign(run.id, 'nope', { harnessId: 'c' });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'node_missing');

  const running = await env.postReassign(run.id, 't1', { harnessId: 'c' });
  assert.equal(running.status, 409);
  assert.equal(running.body.code, 'node_not_pending');

  const finishedRun = env.seedRun({ state: 'COMPLETED' });
  env.store.updateRun(finishedRun.id, { state: 'COMPLETED', endedAt: new Date().toISOString() });
  const finished = await env.postReassign(finishedRun.id, 't2', { harnessId: 'c' });
  assert.equal(finished.status, 409);
  assert.equal(finished.body.code, 'run_finished');
});
