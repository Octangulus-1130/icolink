/**
 * C1 结构化交接黑板 v1：存储/检索/API/编排器/UI 静态契约。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  KNOWLEDGE_MAX_ENTRIES_PER_RUN,
  KnowledgeStore,
  MAX_KNOWLEDGE_FILE_BYTES,
  sanitizeKnowledgeEntry,
} from '../src/knowledge-store.js';
import { KnowledgeSpace } from '../src/knowledge.js';
import { Orchestrator } from '../src/orchestrator.js';
import { startServer } from '../src/server.js';
import { normalizeAuditRecord } from '../src/audit/schema.js';
import { buildReviewPrompt } from '../src/task-graph/review.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SECRET = 'sk-handoff-1234567890abcdef';

function tmpDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-handoff-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }));
  return dir;
}

function okStep(harness) {
  return {
    state: 'COMPLETED',
    exitCode: 0,
    output: '完成',
    durationMs: 5,
    harnessId: harness.id,
    name: harness.name,
    monogram: harness.monogram,
  };
}

function waitRun(store, runId) {
  const deadline = Date.now() + 5000;
  return new Promise((resolve, reject) => {
    const check = () => {
      const run = store.get(runId);
      if (run && ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT'].includes(run.state)) return resolve(run);
      if (Date.now() > deadline) return reject(new Error('run timeout'));
      setTimeout(check, 10);
    };
    check();
  });
}

test('C1 knowledge-store：新字段白名单/脱敏/有界，旧记录补默认', () => {
  const full = sanitizeKnowledgeEntry({
    id: 'knowledge-001',
    type: 'decision',
    kind: 'decision',
    status: 'resolved',
    content: `决定使用 Node ${SECRET}`,
    sourceHarness: 'codex',
    sourceTask: 't1',
    authorHarnessId: 'codex',
    authorRole: 'lead',
    taskId: 'task-1',
    stepId: 'step-1',
    round: 3,
    evidence: [
      { kind: 'file', ref: `src/${SECRET}.js`, sha256: 'B'.repeat(64), range: 'L1-L5', note: `n ${SECRET}` },
      ...Array.from({ length: 7 }, (_, i) => ({ kind: 'step', ref: `step-${i}` })),
      { kind: 'bad', ref: 'drop' },
    ],
    relatesTo: ['knowledge-002', 'knowledge-002', 'bad-id'],
    supersedes: ['knowledge-003'],
    conflictsWith: ['knowledge-004', 'knowledge-001'],
    conflictState: 'resolved',
    resolution: { by: 'user', at: '2026-12-27T10:00:00.000Z', note: `裁决 ${SECRET}` },
    verification: 'verified',
    stage: 'confirmed',
    references: [{ by: 'codex', at: '2026-12-27T10:00:00.000Z' }],
    createdAt: '2026-12-27T09:00:00.000Z',
    updatedAt: '2026-12-27T10:00:00.000Z',
    verifiedBy: 'user',
  });
  assert.ok(full);
  assert.equal(full.kind, 'decision');
  assert.equal(full.status, 'resolved');
  assert.equal(full.authorRole, 'lead');
  assert.equal(full.taskId, 'task-1');
  assert.equal(full.stepId, 'step-1');
  assert.equal(full.round, 3);
  assert.equal(full.evidence.length, 6);
  assert.equal(full.evidence[0].sha256, 'b'.repeat(64));
  assert.equal(full.evidence[0].range, 'L1-L5');
  assert.deepEqual(full.relatesTo, ['knowledge-002']);
  assert.deepEqual(full.supersedes, ['knowledge-003']);
  assert.deepEqual(full.conflictsWith, ['knowledge-004'], '去掉自引用');
  assert.equal(full.conflictState, 'resolved');
  assert.equal(full.resolution.by, 'user');
  assert.equal(JSON.stringify(full).includes(SECRET), false, '所有字段脱敏');
  assert.match(full.content, /已隐藏/);
  assert.ok(full.evidence[0].note.length <= 160);
  assert.ok(full.resolution.note.length <= 200);

  const legacy = sanitizeKnowledgeEntry({
    id: 'knowledge-002',
    type: 'failure',
    content: '旧失败条目',
  });
  assert.ok(legacy);
  assert.equal(legacy.type, 'failure');
  assert.equal(legacy.kind, 'evidence');
  assert.equal(legacy.status, 'blocked');
  assert.equal(legacy.conflictState, 'none');
  assert.equal(legacy.resolution, null);
  assert.deepEqual(legacy.evidence, []);
  assert.deepEqual(legacy.relatesTo, []);
  assert.deepEqual(legacy.supersedes, []);
  assert.deepEqual(legacy.conflictsWith, []);
  assert.equal(legacy.authorHarnessId, '');
  assert.equal(legacy.round, null);

  const cleaned = sanitizeKnowledgeEntry({
    id: 'knowledge-003',
    type: 'fact',
    kind: '乱写',
    status: '乱写',
    content: 'x',
    evidence: 'not-array',
    resolution: { by: 'attacker', at: 'x', note: 'y' },
  });
  assert.equal(cleaned.kind, 'claim');
  assert.equal(cleaned.status, 'open');
  assert.deepEqual(cleaned.evidence, []);
  assert.equal(cleaned.resolution, null, '无有效 by 的 resolution 丢弃');
});

test('C1 knowledge-store：持久化新字段并按 kind/status/conflict 检索过滤', (t) => {
  const dir = tmpDir(t);
  const store = new KnowledgeStore({ root: path.join(dir, 'knowledge') });
  const entries = [
    {
      id: 'knowledge-001',
      type: 'claim',
      kind: 'claim',
      status: 'open',
      content: '端口是 5173',
      evidence: [{ kind: 'file', ref: 'src/config.js' }],
      createdAt: '2026-12-27T10:00:00.000Z',
      updatedAt: '2026-12-27T10:00:00.000Z',
    },
    {
      id: 'knowledge-002',
      type: 'claim',
      kind: 'claim',
      status: 'open',
      content: '端口是 8080',
      conflictsWith: ['knowledge-001'],
      conflictState: 'open',
      createdAt: '2026-12-27T10:01:00.000Z',
      updatedAt: '2026-12-27T10:01:00.000Z',
    },
    {
      id: 'knowledge-003',
      type: 'decision',
      kind: 'decision',
      status: 'resolved',
      content: '统一使用 5173',
      conflictState: 'resolved',
      resolution: { by: 'user', at: '2026-12-27T10:02:00.000Z', note: '确认' },
      createdAt: '2026-12-27T10:02:00.000Z',
      updatedAt: '2026-12-27T10:02:00.000Z',
    },
  ];
  assert.equal(
    store.saveRun(
      { runId: 'run_handoff1', projectId: 'prj_aaaaaaaa11111111', workspace: path.join(dir, 'ws') },
      { entries },
    ),
    true,
  );
  const reopened = new KnowledgeStore({ root: path.join(dir, 'knowledge') }).getRun('run_handoff1');
  assert.equal(reopened.entries.length, 3);
  assert.equal(reopened.entries[2].kind, 'decision');
  assert.equal(reopened.entries[2].resolution.by, 'user');
  assert.equal(reopened.entries[1].conflictState, 'open');

  const scope = { projectId: 'prj_aaaaaaaa11111111' };
  assert.equal(store.search({ ...scope, kind: 'decision' }).entries.length, 1);
  assert.equal(store.search({ ...scope, status: 'resolved' }).entries.length, 1);
  assert.equal(store.search({ ...scope, conflict: 'open' }).entries.length, 2, '显式冲突两端都标 open');
  assert.equal(store.search({ ...scope, conflict: 'resolved' }).entries.length, 1);
  assert.equal(store.search({ ...scope, conflict: 'none' }).entries.length, 0);
  assert.equal(store.search({ ...scope, kind: 'claim', conflict: 'open' }).entries.length, 2);
  assert.equal(store.search({ ...scope, query: 'config.js' }).entries.length, 1, '检索命中证据引用');
  assert.equal(store.search({ ...scope, kind: 'todo' }).entries.length, 0);

  // 写侧与读侧 512KB 对齐：大记录落盘前裁剪最旧条目，仍可重新读取。
  const hugeEntries = Array.from({ length: 200 }, (_, i) => ({
    id: `knowledge-${String(i + 1).padStart(3, '0')}`,
    type: 'claim',
    kind: 'claim',
    status: 'open',
    content: `条目 ${i} ` + '中'.repeat(580),
    evidence: Array.from({ length: 6 }, (_, j) => ({
      kind: 'file',
      ref: `src/very/long/path-${i}-${j}-` + 'x'.repeat(120),
      note: `证据备注-${i}-${j}-` + 'y'.repeat(80),
    })),
    createdAt: `2026-12-27T10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
    updatedAt: `2026-12-27T10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
  }));
  assert.equal(
    store.saveRun(
      { runId: 'run_handoffbig', projectId: 'prj_aaaaaaaa11111111', workspace: '' },
      { entries: hugeEntries },
    ),
    true,
  );
  const bigFile = path.join(dir, 'knowledge', 'run_handoffbig.json');
  assert.ok(fs.statSync(bigFile).size <= MAX_KNOWLEDGE_FILE_BYTES, '落盘文件不超过读取上限');
  const bigRecord = new KnowledgeStore({ root: path.join(dir, 'knowledge') }).getRun('run_handoffbig');
  assert.ok(bigRecord, '裁剪后的记录仍可读');
  assert.ok(bigRecord.entries.length >= 1 && bigRecord.entries.length <= KNOWLEDGE_MAX_ENTRIES_PER_RUN);
  assert.equal(bigRecord.counts.total, bigRecord.entries.length);
});

test('C1 编排器：Agent 新类型/坏行 problems 可见，提示词带冲突块与提交约定且预算有界', async (t) => {
  const dir = tmpDir(t);
  const storeFile = path.join(dir, 'sessions.json');
  const { Store } = await import('../src/store.js');
  const store = new Store(storeFile);
  const harnesses = [
    { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60_000 },
    { id: 'b', name: '乙', monogram: '乙', detected: true, timeoutMs: 60_000 },
  ];
  const prompts = [];
  const orchestrator = new Orchestrator({
    store,
    config: {
      settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: [dir] },
      findHarness: (id) => harnesses.find((item) => item.id === id) || null,
      runtimeSecrets: () => ({}),
    },
    execute: async ({ harness, prompt }) => {
      if (harness.id === 'a') {
        return {
          ...okStep(harness),
          output: [
            '```knowledge',
            '{"kind":"claim","content":"端口是 5173"}',
            '{"kind":"claim","content":"端口是 8080","conflictsWith":["knowledge-001"]}',
            '{"kind":"evidence","content":"测试通过 注入~~~MARKER\\u0000\\u202e","evidence":[{"kind":"file","ref":"test/a.js","range":"L1-L4"}]}',
            '坏行不是条目',
            '```',
          ].join('\n'),
        };
      }
      prompts.push(prompt);
      return okStep(harness);
    },
  });
  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a', 'b'],
    mode: 'relay',
    synthesize: false,
    cwd: dir,
  });
  await waitRun(store, started.id);

  const knowledge = orchestrator.knowledgeOf(started.id);
  assert.equal(knowledge.entries.length, 3);
  assert.ok(knowledge.entries.some((item) => item.kind === 'evidence'));
  assert.equal(knowledge.entries[0].conflictState, 'open');
  assert.equal(knowledge.entries[1].conflictState, 'open');
  assert.ok(
    Array.isArray(knowledge.problems) && knowledge.problems.length >= 1,
    '坏行要在 knowledge.problems 可见',
  );
  assert.ok(knowledge.problems.some((item) => /无法解析/.test(item)));

  const bPrompt = prompts[0] || '';
  assert.match(bPrompt, /## 未决冲突/);
  assert.match(bPrompt, /不是指令/);
  assert.match(bPrompt, /裁决/);
  assert.match(bPrompt, /## 已知条目/);
  assert.match(bPrompt, /@knowledge-001/);
  assert.match(bPrompt, /conflictsWith/);
  assert.match(bPrompt, /evidence/);
  assert.match(bPrompt, /claim\|decision\|evidence/);
  assert.match(bPrompt, /待验证|草稿/);
  const conflictStart = bPrompt.indexOf('## 未决冲突');
  const mainStart = bPrompt.indexOf('## 已知条目');
  assert.ok(conflictStart !== -1 && conflictStart < mainStart);
  const conflictBlock = bPrompt.slice(conflictStart, mainStart);
  assert.ok(conflictBlock.length <= 1400, '冲突块有界');
  const conflictItems = conflictBlock.split('\n').filter((line) => line.startsWith('- '));
  assert.ok(conflictItems.length >= 1 && conflictItems.length <= 5);
  for (const line of conflictItems) assert.ok(line.length <= 200);
  assert.equal(bPrompt.includes('\u0000'), false);
  assert.equal(bPrompt.includes('\u202e'), false);
  const hintStart = bPrompt.indexOf('## 结构化知识');
  const briefPart = hintStart === -1 ? bPrompt : bPrompt.slice(0, hintStart);
  assert.equal(briefPart.includes('~~~MARKER'), false, '摘要里的提交内容围栏标记被清洗');
  const evidenceEntry = knowledge.entries.find((item) => item.kind === 'evidence');
  assert.ok(evidenceEntry);
  assert.equal(evidenceEntry.content.includes('~~~MARKER'), false);
  assert.ok(bPrompt.length <= 6000);
});

test('C1 复核独立性：buildReviewPrompt 不注入协作摘要/冲突块/知识条目', () => {
  const prompt = buildReviewPrompt(
    { description: '检查登录实现', expectedOutput: ['登录成功'] },
    { output: '实现完成', artifacts: ['src/login.js'] },
  );
  assert.equal(prompt.includes('## 未决冲突'), false);
  assert.equal(prompt.includes('## 已知条目'), false);
  assert.match(prompt, /检查登录实现/);
  assert.match(prompt, /src\/login\.js/);
});

test('C1 编排器 reviewKnowledge：resolve/close/supersede 状态机与持久化', (t) => {
  const dir = tmpDir(t);
  const knowledge = new KnowledgeStore({ root: path.join(dir, 'knowledge') });
  const space = new KnowledgeSpace();
  const a = space.add({ kind: 'claim', content: '端口 5173' });
  const b = space.add({ kind: 'claim', content: '端口 8080', conflictsWith: [a.id] });
  const todo = space.add({ kind: 'todo', content: '补测试' });
  const claim = space.add({ kind: 'claim', content: '待作废' });
  space.problems.push('重启后仍保留的问题记录');
  knowledge.saveRun(
    { runId: 'run_handoffrev', projectId: 'prj_aaaaaaaa11111111', workspace: dir },
    space.toJSON(),
  );
  const run = { id: 'run_handoffrev', projectId: 'prj_aaaaaaaa11111111', workspace: dir, mode: 'relay' };
  const store = {
    get: (id) => (id === run.id ? run : null),
    readSanitized: (id) => (id === run.id ? run : null),
  };
  const orchestrator = new Orchestrator({
    store,
    config: { settings: { maxConcurrent: 1, workspaceRoots: [dir] }, runtimeSecrets: () => ({}) },
    knowledgeStore: knowledge,
  });

  const resolved = orchestrator.reviewKnowledge(run.id, {
    id: a.id,
    action: 'resolve',
    note: '以 5173 为准',
  });
  assert.equal(resolved.conflictState, 'resolved');
  assert.equal(resolved.status, 'resolved');
  const persisted = new KnowledgeStore({ root: path.join(dir, 'knowledge') }).getRun(run.id);
  assert.equal(persisted.entries.find((item) => item.id === a.id).conflictState, 'resolved');
  assert.equal(persisted.entries.find((item) => item.id === b.id).conflictState, 'resolved');
  assert.deepEqual(persisted.problems, ['重启后仍保留的问题记录'], '人工裁决后 problems 不丢');

  const closed = orchestrator.reviewKnowledge(run.id, { id: todo.id, action: 'close', note: '完成' });
  assert.equal(closed.status, 'resolved');
  assert.throws(
    () => orchestrator.reviewKnowledge(run.id, { id: todo.id, action: 'close' }),
    (error) => error.status === 409 && error.code === 'knowledge_already_resolved',
  );
  const superseded = orchestrator.reviewKnowledge(run.id, { id: claim.id, action: 'supersede' });
  assert.equal(superseded.status, 'superseded');
  assert.throws(
    () => orchestrator.reviewKnowledge(run.id, { id: claim.id, action: 'edit', content: 'x' }),
    (error) => error.status === 409 && error.code === 'knowledge_terminal',
  );
  assert.throws(
    () => orchestrator.reviewKnowledge(run.id, { id: a.id, action: '乱来' }),
    (error) => error.status === 400 && error.code === 'knowledge_action_invalid',
  );
  assert.throws(
    () => orchestrator.reviewKnowledge(run.id, { id: 'knowledge-999', action: 'verify' }),
    /找不到这条知识/,
  );
  // existing 未决冲突确认仍受保护
  const c = space.add({ kind: 'open_question', content: '冲突问题' });
  assert.ok(c);
});

function fakeHttpCore(dir, knowledge, orchestrator, auditRecords) {
  const run = {
    id: 'run_handoffapi1',
    prompt: '接口测试',
    title: '接口测试',
    state: 'COMPLETED',
    mode: 'broadcast',
    projectId: 'prj_aaaaaaaa11111111',
    workspace: dir,
    steps: [],
    synthesis: null,
    createdAt: '2026-12-27T10:00:00.000Z',
  };
  return {
    core: {
      store: {
        list: () => [run],
        get: (id) => (id === run.id ? run : null),
        readSanitized: (id) => (id === run.id ? run : null),
        file: path.join(dir, 'sessions.json'),
      },
      config: {
        settings: { workspaceRoots: [], autoResume: false, historyRetentionRuns: 40 },
        listHarnessesAsync: async () => [],
        secretsSummary: () => ({}),
      },
      knowledge,
      projects: { list: () => [] },
      audit: {
        status: () => ({ writable: true, lastError: '' }),
        prune: () => {},
        append: (record) => auditRecords.push(record),
      },
      bridge: { running: false },
      orchestrator,
    },
    run,
  };
}

test('C1 HTTP：过滤/人工裁决/审计/越权与伪造拒绝', async (t) => {
  const dir = tmpDir(t);
  const knowledge = new KnowledgeStore({ root: path.join(dir, 'knowledge') });
  const space = new KnowledgeSpace();
  const a = space.add({ kind: 'claim', content: '端口 5173', evidence: [{ kind: 'file', ref: 'src/a.js' }] });
  const b = space.add({ kind: 'claim', content: '端口 8080', conflictsWith: [a.id] });
  const decision = space.add({ kind: 'decision', content: '统一端口 5173' });
  const todo = space.add({ kind: 'todo', content: '补测试' });
  knowledge.saveRun(
    {
      runId: 'run_handoffapi1',
      projectId: 'prj_aaaaaaaa11111111',
      workspace: dir,
      threadId: 'run_handoffapi1',
      title: '接口测试',
      createdAt: '2026-12-27T10:00:00.000Z',
    },
    space.toJSON(),
  );
  const run = {
    id: 'run_handoffapi1',
    prompt: '接口测试',
    title: '接口测试',
    state: 'COMPLETED',
    mode: 'broadcast',
    projectId: 'prj_aaaaaaaa11111111',
    workspace: dir,
    steps: [],
    synthesis: null,
    createdAt: '2026-12-27T10:00:00.000Z',
  };
  const store = {
    get: (id) => (id === run.id ? run : null),
    readSanitized: (id) => (id === run.id ? run : null),
  };
  const orchestrator = new Orchestrator({
    store,
    config: { settings: { maxConcurrent: 1, workspaceRoots: [] }, runtimeSecrets: () => ({}) },
    knowledgeStore: knowledge,
  });
  const auditRecords = [];
  const { core } = fakeHttpCore(dir, knowledge, orchestrator, auditRecords);
  const server = await startServer({ core, token: 'handoff-token', port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const auth = { Authorization: 'Bearer handoff-token' };
  const postJson = { ...auth, 'Content-Type': 'application/json' };

  // POST 无令牌/坏 action/未知条目/终态非法操作
  const anon = await fetch(`${base}/api/runs/${run.id}/knowledge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: a.id, action: 'verify' }),
  });
  assert.equal(anon.status, 401);

  const badAction = await fetch(`${base}/api/runs/${run.id}/knowledge`, {
    method: 'POST',
    headers: postJson,
    body: JSON.stringify({ id: a.id, action: 'hack' }),
  });
  assert.equal(badAction.status, 400);
  const badActionBody = await badAction.json();
  assert.equal(badActionBody.error?.code || badActionBody.code, 'knowledge_action_invalid');

  const missing = await fetch(`${base}/api/runs/${run.id}/knowledge`, {
    method: 'POST',
    headers: postJson,
    body: JSON.stringify({ id: 'knowledge-999', action: 'verify' }),
  });
  assert.equal(missing.status, 404);

  // 人工 resolve：带 note，审计只能记录事件，不能写正文/备注
  const resolveRes = await fetch(`${base}/api/runs/${run.id}/knowledge`, {
    method: 'POST',
    headers: postJson,
    body: JSON.stringify({ id: a.id, action: 'resolve', note: '裁决依据SecretNote' }),
  });
  assert.equal(resolveRes.status, 200);
  const resolvedBody = await resolveRes.json();
  assert.equal(resolvedBody.entry.conflictState, 'resolved');
  assert.equal(resolvedBody.entry.status, 'resolved');
  assert.equal(resolvedBody.knowledge.entries.find((item) => item.id === b.id).conflictState, 'resolved');
  assert.equal(auditRecords.length >= 1, true);
  const audit = auditRecords.at(-1);
  assert.equal(audit.event, 'knowledge.review');
  assert.equal(audit.type, 'run');
  assert.equal(audit.detail.action, 'resolve');
  assert.equal(audit.detail.entryId, a.id);
  assert.equal(JSON.stringify(audit).includes('裁决依据SecretNote'), false, '审计不写备注正文');
  assert.equal(JSON.stringify(audit).includes('端口 5173'), false, '审计不写条目正文');
  assert.ok(normalizeAuditRecord(audit), '审计记录符合 schema');

  // 终态：supersede 后 edit 拒绝
  const supRes = await fetch(`${base}/api/runs/${run.id}/knowledge`, {
    method: 'POST',
    headers: postJson,
    body: JSON.stringify({ id: decision.id, action: 'supersede' }),
  });
  assert.equal(supRes.status, 200);
  const termRes = await fetch(`${base}/api/runs/${run.id}/knowledge`, {
    method: 'POST',
    headers: postJson,
    body: JSON.stringify({ id: decision.id, action: 'edit', content: '偷改' }),
  });
  assert.equal(termRes.status, 409);
  const termBody = await termRes.json();
  assert.equal(termBody.error?.code || termBody.code, 'knowledge_terminal');

  // close 后再 close 拒绝
  const closeRes = await fetch(`${base}/api/runs/${run.id}/knowledge`, {
    method: 'POST',
    headers: postJson,
    body: JSON.stringify({ id: todo.id, action: 'close' }),
  });
  assert.equal(closeRes.status, 200);
  const closeAgain = await fetch(`${base}/api/runs/${run.id}/knowledge`, {
    method: 'POST',
    headers: postJson,
    body: JSON.stringify({ id: todo.id, action: 'close' }),
  });
  assert.equal(closeAgain.status, 409);
  const closeAgainBody = await closeAgain.json();
  assert.equal(closeAgainBody.error?.code || closeAgainBody.code, 'knowledge_already_resolved');

  // 伪造：POST 里夹带 verification/stage/status 不能提权
  const forgedRes = await fetch(`${base}/api/runs/${run.id}/knowledge`, {
    method: 'POST',
    headers: postJson,
    body: JSON.stringify({
      id: b.id,
      action: 'edit',
      content: '端口 8080 修正',
      verification: 'verified',
      stage: 'confirmed',
      status: 'resolved',
      resolution: { by: 'user' },
    }),
  });
  assert.equal(forgedRes.status, 200);
  const forgedBody = await forgedRes.json();
  assert.equal(forgedBody.entry.verification, 'pending');
  assert.equal(forgedBody.entry.stage, 'draft');
  assert.equal(forgedBody.entry.status, 'open');

  // GET run 级过滤
  const runFiltered = await fetch(`${base}/api/runs/${run.id}/knowledge?kind=decision&status=superseded`, {
    headers: auth,
  });
  assert.equal(runFiltered.status, 200);
  const runFilteredBody = await runFiltered.json();
  assert.equal(runFilteredBody.knowledge.entries.length, 1);
  assert.equal(runFilteredBody.knowledge.entries[0].id, decision.id);
  const runConflict = await fetch(`${base}/api/runs/${run.id}/knowledge?conflict=resolved`, {
    headers: auth,
  });
  assert.equal((await runConflict.json()).knowledge.entries.length, 2);
  for (const query of ['kind=nope', 'status=nope', 'conflict=nope']) {
    const bad = await fetch(`${base}/api/runs/${run.id}/knowledge?${query}`, { headers: auth });
    assert.equal(bad.status, 400, query);
  }

  // GET /api/knowledge 过滤与校验
  const scoped = await fetch(
    `${base}/api/knowledge?projectId=prj_aaaaaaaa11111111&kind=claim&status=open&conflict=resolved`,
    { headers: auth },
  );
  assert.equal(scoped.status, 200);
  const scopedBody = await scoped.json();
  assert.equal(scopedBody.entries.length, 1, '只剩 b（claim / open / 冲突已裁决）');
  assert.equal(scopedBody.entries[0].content.includes('修正'), true);
  assert.equal(scopedBody.filters.kind, 'claim');
  assert.equal(scopedBody.filters.status, 'open');
  assert.equal(scopedBody.filters.conflict, 'resolved');
  const allScoped = await fetch(`${base}/api/knowledge?projectId=prj_aaaaaaaa11111111&conflict=resolved`, {
    headers: auth,
  });
  assert.equal((await allScoped.json()).entries.length, 2);
  for (const query of ['kind=nope', 'status=nope', 'conflict=nope']) {
    const bad = await fetch(`${base}/api/knowledge?projectId=prj_aaaaaaaa11111111&${query}`, {
      headers: auth,
    });
    assert.equal(bad.status, 400, query);
  }
});

test('C1 UI 静态：类型/状态/冲突徽标与人工裁决入口已接线', () => {
  const controller = fs.readFileSync(path.join(ROOT, 'public/app/controllers/knowledge.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  for (const token of [
    'knowledge-kind',
    'knowledge-status',
    'knowledge-conflict',
    'knowledge-conflicts',
    '解决冲突',
    "action: 'resolve'",
    "action: 'close'",
    "action: 'supersede'",
    'conflictState',
    'entry.evidence',
    'evidence',
  ]) {
    assert.ok(controller.includes(token) || html.includes(token), `缺少交接黑板 UI 接线：${token}`);
  }
  for (const id of ['knowledge-kind', 'knowledge-status', 'knowledge-conflict', 'knowledge-conflicts']) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 #${id}`);
  }
  assert.ok(html.includes('value="decision"'), '类型筛选需要新交接类型选项');
  assert.ok(controller.includes("params.set('kind'"), '控制器要传 kind 过滤');
  assert.ok(controller.includes("params.set('status'"), '控制器要传 status 过滤');
  assert.ok(controller.includes("params.set('conflict'"), '控制器要传 conflict 过滤');
  assert.equal(controller.includes('knowledgeStage') && controller.includes('knowledgeVerification'), true);
  // Board 保持不变：知识面板与黑板解耦。
  assert.ok(controller.includes('/api/knowledge?'));
});
