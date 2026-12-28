import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { DraftStore, ThreadStore } from '../src/drafts/store.js';
import { createThreadEventBus, slimDraftForEvent, sanitizeEventPayload } from '../src/drafts/events.js';

const HARNESSES = ['alpha', 'beta', 'gamma'];

function makeCore(t, { bus = null } = {}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-events-p2-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const store = new Store(path.join(dir, 'sessions.json'));
  const drafts = new DraftStore(path.join(dir, 'drafts.json'));
  drafts.load();
  const threads = new ThreadStore(path.join(dir, 'threads.json'));
  threads.load();
  const starts = [];
  const core = {
    dir,
    store,
    drafts,
    threads,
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
          },
          { id: options.runId || options.id },
        );
      },
      cancel: () => null,
    },
  };
  if (bus) core.threadEvents = bus;
  return { core, dir, store, drafts, threads, starts };
}

async function boot(t, options = {}) {
  const made = makeCore(t, options);
  const token = 'events-p2-token';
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
  return { ...made, base, auth, token, req };
}

async function openStream(base, token, threadId, query = '') {
  const controller = new AbortController();
  const res = await fetch(`${base}/api/threads/${threadId}/stream${query}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: controller.signal,
  });
  const events = [];
  let buffer = '';
  const reader = res.body?.getReader?.();
  const decoder = new TextDecoder();
  const pump = (async () => {
    if (!reader) return;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          if (line.trim()) events.push(JSON.parse(line));
        }
      }
    } catch {
      /* abort 正常结束 */
    }
  })();
  const waitFor = async (pred, timeoutMs = 4000) => {
    const started = Date.now();
    for (;;) {
      const found = events.find(pred);
      if (found) return found;
      if (Date.now() - started > timeoutMs) {
        throw new Error(`等待事件超时，已有: ${events.map((e) => e.type).join(',')}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  };
  const close = async () => {
    controller.abort();
    try {
      await pump;
    } catch {
      /* ignore */
    }
  };
  return { status: res.status, res, events, waitFor, close };
}

async function createDraft(req) {
  const res = await req('POST', '/api/drafts', {
    source: 'blank',
    title: '事件草稿',
    prompt: '先实现再测试',
    graph: {
      tasks: [
        { id: 'n1', kind: 'agent', title: '实现', description: '实现登录页', assignedHarness: 'alpha' },
        {
          id: 'n2',
          kind: 'agent',
          title: '测试',
          description: '测试登录页',
          assignedHarness: 'beta',
          dependencies: ['n1'],
        },
      ],
    },
    defaults: { harnesses: HARNESSES },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
}

test('线程 SSE：snapshot/事件顺序/增量/脱敏/断线清理与旧事件 continue', async (t) => {
  const { base, token, req, core, dir } = await boot(t);
  const created = await createDraft(req);
  const id = created.draft.id;
  const tid = created.draft.threadId;

  const stream = await openStream(base, token, tid);
  assert.equal(stream.status, 200);
  const snapshot = await stream.waitFor((e) => e.type === 'thread.snapshot');
  assert.equal(snapshot.v, 2);
  assert.equal(snapshot.threadId, tid);
  assert.equal(snapshot.payload.reset, true);
  assert.equal(snapshot.payload.thread.id, tid);
  assert.equal(snapshot.payload.draft.id, id);
  assert.ok(snapshot.payload.graphView);
  assert.ok(Number.isInteger(snapshot.payload.seq));
  const snapshotJson = JSON.stringify(snapshot);
  assert.ok(!snapshotJson.includes(dir), 'snapshot 不泄露绝对路径');
  assert.ok(!snapshotJson.includes('secret'));

  const apply = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 1,
    mode: 'apply',
    instruction: '把 n1 换成 gamma',
    requestId: 'req-sse-0001',
  });
  assert.equal(apply.status, 200, JSON.stringify(apply.body));
  const patchEv = await stream.waitFor((e) => e.type === 'draft.patch_applied');
  assert.equal(patchEv.payload.draftId, id);
  assert.equal(patchEv.payload.revision, 2);
  assert.deepEqual(patchEv.payload.appliedOps, ['updateNode']);
  assert.equal(patchEv.payload.source, 'nl');
  assert.equal(patchEv.payload.risk, 'low');
  const updEv = await stream.waitFor((e) => e.type === 'draft.updated' && e.payload.revision === 2);
  assert.equal(updEv.payload.draft.revision, 2);
  assert.equal(updEv.payload.status, 'draft');
  assert.ok(updEv.payload.changedFields.includes('graph'));
  assert.ok(Buffer.byteLength(JSON.stringify(updEv)) <= 32 * 1024);
  assert.ok(!JSON.stringify(updEv).includes(dir), '事件不泄露绝对路径');
  const graphEv = await stream.waitFor((e) => e.type === 'graph.node' || e.type === 'graph.snapshot');
  assert.ok(['graph.node', 'graph.snapshot'].includes(graphEv.type));

  // 确认与运行也广播 draft.confirmed/run.snapshot，且不含步骤长输出/绝对路径
  const confirm = await req('POST', `/api/drafts/${id}/confirm`, { confirm: true, confirmedRevision: 2 });
  assert.equal(confirm.status, 200);
  const confEv = await stream.waitFor((e) => e.type === 'draft.confirmed');
  assert.equal(confEv.payload.revision, 2);
  assert.match(confEv.payload.hash, /^[a-f0-9]{64}$/);
  assert.equal(confEv.payload.confirmedBy, 'local-user');

  // seq 严格递增、v2 包络一致
  const seqs = stream.events.filter((e) => e.seq > 0).map((e) => e.seq);
  for (let i = 1; i < seqs.length; i += 1) assert.ok(seqs[i] >= seqs[i - 1], 'seq 单调不降');
  for (const ev of stream.events) {
    assert.equal(ev.v, 2);
    assert.equal(typeof ev.ts, 'string');
  }

  // 重连：afterSeq 补齐，不重发 snapshot，不重复事件
  const lastSeq = Math.max(...stream.events.map((e) => e.seq));
  await stream.close();
  // 等待清理 listener
  for (let i = 0; i < 60 && core.threadEvents.listenerCount(tid) > 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(core.threadEvents.listenerCount(tid), 0, '断线后清理订阅');

  const stream2 = await openStream(base, token, tid, `?afterSeq=${lastSeq}`);
  assert.equal(stream2.status, 200);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(
    stream2.events.some((e) => e.type === 'thread.snapshot'),
    false,
    'afterSeq 命中缓冲时不发 snapshot',
  );
  const apply2 = await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 2,
    mode: 'apply',
    instruction: '加一步独立复核',
  });
  assert.equal(apply2.status, 200, JSON.stringify(apply2.body));
  const ev2 = await stream2.waitFor((e) => e.type === 'draft.patch_applied');
  assert.ok(ev2.seq > lastSeq);
  assert.equal(ev2.payload.revision, 3);
  const stream2Seq = stream2.events.map((e) => e.seq);
  assert.equal(new Set(stream2Seq).size, stream2Seq.length, '不重复投递同一 seq');
  await stream2.close();
});

test('SSE 边界：afterSeq 参数校验、thread_missing、超窗/乱序触发 snapshot reset', async (t) => {
  const bus = createThreadEventBus({ maxPerThread: 2, maxAgeMs: 60_000 });
  const { base, token, req, core } = await boot(t, { bus });
  const created = await createDraft(req);
  const id = created.draft.id;
  const tid = created.draft.threadId;

  const bad = await openStream(base, token, tid, '?afterSeq=abc');
  assert.equal(bad.status, 400);
  assert.equal(bad.res.status, 400);
  const missing = await openStream(base, token, 'thr_missing000001');
  assert.equal(missing.status, 404);

  // 触发足够多事件把早期 seq 挤出 2 条缓冲
  await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 1,
    mode: 'apply',
    instruction: '把 n1 换成 gamma',
  });
  await req('POST', `/api/drafts/${id}/apply-patch`, {
    baseRevision: 2,
    mode: 'apply',
    instruction: '把 n2 换成 gamma',
  });
  const current = core.threadEvents.currentSeq(tid);
  assert.ok(current > 3);
  const stale = await openStream(base, token, tid, '?afterSeq=1');
  assert.equal(stale.status, 200);
  const snap = await stale.waitFor((e) => e.type === 'thread.snapshot');
  assert.equal(snap.payload.reset, true);
  assert.equal(snap.payload.seq, current);
  await stale.close();

  const ahead = await openStream(base, token, tid, `?afterSeq=${current + 50}`);
  assert.equal(ahead.status, 200);
  const snapAhead = await ahead.waitFor((e) => e.type === 'thread.snapshot');
  assert.equal(snapAhead.payload.reset, true);
  await ahead.close();
});

test('事件 payload 预算与脱敏：>32KB 草稿截断、正文与绝对路径不泄露、prototype 键拒绝', async (t) => {
  const { req, core } = await boot(t);
  const tasks = [];
  for (let i = 0; i < 12; i += 1) {
    tasks.push({
      id: `long${i}`,
      kind: 'agent',
      title: `长任务 ${i}`,
      description: `${'长描述'.repeat(800)}-${i}`,
      assignedHarness: HARNESSES[i % 3],
      dependencies: i ? [`long${i - 1}`] : [],
    });
  }
  const created = await req('POST', '/api/drafts', {
    source: 'blank',
    title: '长内容草稿',
    prompt: '长内容'.repeat(500),
    graph: { tasks },
    defaults: { harnesses: HARNESSES },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const tid = created.body.draft.threadId;
  const events = core.threadEvents.recent(tid, { limit: 500 }).events;
  const draftEvents = events.filter((e) => e.type === 'draft.updated' || e.type === 'draft.created');
  assert.ok(draftEvents.length >= 1);
  for (const ev of draftEvents) {
    const bytes = Buffer.byteLength(JSON.stringify(ev), 'utf8');
    assert.ok(bytes <= 32 * 1024 + 2048, `事件 ${ev.type} 体积 ${bytes} 超预算`);
    const draft = ev.payload.draft;
    assert.ok(draft);
    if (draft.truncated) {
      for (const node of draft.graph?.tasks || []) {
        assert.ok(String(node.description || '').length <= 200);
      }
    } else {
      assert.ok(bytes <= 32 * 1024);
    }
    assert.equal(draft.target?.cwd || '', '', '事件中不包含绝对 cwd');
    assert.ok(!JSON.stringify(ev).includes(core.dir), '事件不含临时目录绝对路径');
  }
  // 图快照也受 32KB 限制（graphView 本身瘦身）
  const graphEvents = events.filter((e) => e.type === 'graph.snapshot');
  for (const ev of graphEvents) {
    assert.ok(Buffer.byteLength(JSON.stringify(ev), 'utf8') <= 40 * 1024);
    assert.ok(!JSON.stringify(ev).includes(core.dir));
  }

  // 纯函数：脱敏与截断
  const cleaned = sanitizeEventPayload({
    secret: 'top-secret',
    apiKey: 'sk-test-secret',
    cwd: 'D:\\Users\\me\\private',
    nested: { path: '/home/me/private/file.txt', keep: 'visible', __proto__: { polluted: true } },
    files: ['C:\\Users\\me\\workspace\\secret.txt'],
    error: 'failed at /Users/me/private/config.json and D:\\work\\repo\\file.txt',
    text: 'x'.repeat(5000),
  });
  assert.equal(cleaned.secret, undefined);
  assert.equal(cleaned.apiKey, undefined);
  assert.equal(cleaned.cwd, '');
  assert.ok(!String(cleaned.nested.path).includes('private'));
  assert.equal(cleaned.nested.keep, 'visible');
  assert.ok(!cleaned.files[0].includes('secret.txt'));
  assert.equal(cleaned.files[0], '[path]');
  assert.ok(!cleaned.error.includes('private'));
  assert.ok(!cleaned.error.includes('work'));
  assert.ok(cleaned.error.includes('[path]'));
  assert.equal(cleaned.text.length, 4001);
  assert.equal(Object.prototype.polluted, undefined);
  const slim = slimDraftForEvent({
    id: 'drf_abcdef123456',
    prompt: 'p'.repeat(5000),
    graph: {
      tasks: Array.from({ length: 20 }, (_, i) => ({
        id: `n${i}`,
        kind: 'agent',
        title: `T${i}`,
        description: 'd'.repeat(4000),
      })),
    },
  });
  assert.equal(slim.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(slim), 'utf8') <= 32 * 1024);
});
