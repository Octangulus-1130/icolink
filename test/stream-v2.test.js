/**
 * SSE v2 兼容/增量协议（批次 1a）：
 * 旧 t=run/chunk/state/end/ping 保留；新增 graph.snapshot / graph.node 增量与 seq；
 * 瘦身 run 快照与 chunk 切分受字节预算约束。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Store } from '../src/store.js';
import { startServer } from '../src/server.js';
import { GRAPH_VIEW_LIMITS } from '../src/graph-view.js';

const TOKEN = 'stream-v2-token-0123456789';
const TEMP_DIRS = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-stream-'));
  TEMP_DIRS.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of TEMP_DIRS.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    } catch {
      /* 清理失败不影响测试结论 */
    }
  }
});

async function bootStream(t, store) {
  const core = {
    store,
    orchestrator: {
      cancel: () => null,
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
      knowledgeOf: () => null,
    },
    config: { settings: { workspaceRoots: [] }, listHarnessesAsync: async () => [] },
  };
  const server = await startServer({ core, token: TOKEN, port: 0 });
  t.after(async () => {
    await server.close();
  });
  return `http://127.0.0.1:${server.port}`;
}

function openLines(base, runId) {
  const controller = new AbortController();
  const lines = [];
  const waiters = [];
  let closed = false;
  const push = (line) => {
    try {
      const parsed = JSON.parse(line);
      lines.push({ raw: line, event: parsed });
    } catch {
      lines.push({ raw: line, event: null });
    }
    for (const waiter of [...waiters]) {
      if (waiter.predicate(lines)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(lines);
      }
    }
  };
  const started = (async () => {
    const response = await fetch(`${base}/api/runs/${runId}/stream`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
      signal: controller.signal,
    });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let cut = buffer.indexOf('\n');
      while (cut !== -1) {
        const line = buffer.slice(0, cut).trim();
        buffer = buffer.slice(cut + 1);
        if (line) push(line);
        cut = buffer.indexOf('\n');
      }
    }
    closed = true;
  })().catch((error) => {
    if (controller.signal.aborted || error?.name === 'AbortError') return;
    throw error;
  });
  const waitFor = (predicate, timeoutMs = 4000) =>
    new Promise((resolve, reject) => {
      if (predicate(lines)) return resolve(lines);
      const timer = setTimeout(() => {
        reject(
          new Error(
            `stream 等待超时；已收到 ${lines.length} 行：${lines.map((l) => l.event?.t || l.event?.type).join(',')}`,
          ),
        );
      }, timeoutMs);
      waiters.push({
        predicate,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
      });
    });
  const close = async () => {
    controller.abort();
    try {
      await started;
    } catch {
      /* 已主动断开 */
    }
  };
  return { lines, waitFor, close, done: started, isClosed: () => closed };
}

function makeRunningRun(store, dir, extra = {}) {
  const run = store.createRun({
    prompt: '流测试',
    mode: 'lead',
    cwd: dir,
    harnessIds: ['workbuddy'],
    graph: {
      tasks: [
        { id: 't1', title: '分析', status: 'RUNNING', dependencies: [], assignedHarness: 'workbuddy' },
        { id: 't2', title: '收口', status: 'PENDING', dependencies: ['t1'], assignedHarness: 'workbuddy' },
      ],
    },
    ...extra,
  });
  store.updateRun(run.id, { state: 'RUNNING' });
  const step = store.addStep(run.id, {
    harnessId: 'workbuddy',
    name: 'WorkBuddy',
    taskId: 't1',
    label: '分析',
  });
  store.updateStep(run.id, step.id, { state: 'RUNNING' });
  return { run, step };
}

test('SSE：终态连接保留旧 run/end 并附带 graph.snapshot 与 seq', async (t) => {
  const dir = tempDir();
  const store = new Store(path.join(dir, 'sessions.json'));
  const run = store.createRun({
    prompt: '终态测试',
    mode: 'lead',
    cwd: dir,
    harnessIds: ['workbuddy'],
    graph: { tasks: [{ id: 't1', title: '分析', status: 'COMPLETED', dependencies: [] }] },
  });
  store.finishRun(run.id, 'COMPLETED', '', 'ok');
  const base = await bootStream(t, store);
  const stream = openLines(base, run.id);
  await stream.waitFor((lines) => lines.some((l) => l.event?.t === 'end'));
  await stream.done;
  const events = stream.lines.map((line) => line.event);
  const runEvent = events.find((event) => event.t === 'run');
  const endEvent = events.find((event) => event.t === 'end');
  const graphEvent = events.find((event) => event.type === 'graph.snapshot');
  assert.ok(runEvent.run && runEvent.run.id === run.id);
  assert.equal(runEvent.type, 'run.snapshot');
  assert.ok(endEvent.run && endEvent.run.state === 'COMPLETED');
  assert.ok(graphEvent && graphEvent.payload.graphView);
  assert.equal(graphEvent.payload.graphView.nodes.length, 1);
  assert.equal(graphEvent.payload.graphView.state, 'COMPLETED');
  const seqs = events.map((event) => event.seq);
  assert.ok(seqs.every((seq) => Number.isInteger(seq) && seq > 0));
  for (let i = 1; i < seqs.length; i += 1) assert.ok(seqs[i] > seqs[i - 1], 'seq 必须单调递增');
  assert.equal(
    stream.lines.every((line) => line.event !== null),
    true,
  );
});

test('SSE：运行中状态变化推送 graph.node 增量（带 seq/节点状态），结束发送 end', async (t) => {
  const dir = tempDir();
  const store = new Store(path.join(dir, 'sessions.json'));
  const { run, step } = makeRunningRun(store, dir);
  const base = await bootStream(t, store);
  const stream = openLines(base, run.id);
  await stream.waitFor((lines) => lines.some((l) => l.event?.type === 'graph.snapshot'));
  const snapshot = stream.lines.find((line) => line.event?.type === 'graph.snapshot').event;
  assert.equal(snapshot.payload.graphView.state, 'RUNNING');
  assert.equal(snapshot.payload.graphView.nodes.find((n) => n.id === 't1').status, 'RUNNING');

  store.updateRun(run.id, {
    graph: {
      tasks: [
        { id: 't1', title: '分析', status: 'COMPLETED', dependencies: [], assignedHarness: 'workbuddy' },
        { id: 't2', title: '收口', status: 'RUNNING', dependencies: ['t1'], assignedHarness: 'workbuddy' },
      ],
    },
  });
  store.updateStep(run.id, step.id, { state: 'COMPLETED', durationMs: 120 });
  await stream.waitFor((lines) => lines.some((l) => l.event?.type === 'graph.node'));
  const nodeEvents = stream.lines.filter((line) => line.event?.type === 'graph.node');
  assert.ok(nodeEvents.length >= 1);
  const t1Complete = nodeEvents
    .map((line) => line.event)
    .find((event) => event.payload.nodeId === 't1' && event.payload.node.status === 'COMPLETED');
  assert.ok(t1Complete, '应收到 t1 变为 COMPLETED 的 graph.node');
  assert.equal(t1Complete.v, 2);
  assert.equal(t1Complete.runId, run.id);
  assert.ok(Number.isInteger(t1Complete.seq));
  assert.ok(typeof t1Complete.payload.revision === 'string');
  // 旧 run 事件仍保留，且为瘦身快照
  const runEvents = stream.lines.filter((line) => line.event?.t === 'run');
  assert.ok(runEvents.length >= 2);

  store.finishRun(run.id, 'COMPLETED', '', 'ok');
  await stream.waitFor((lines) => lines.some((l) => l.event?.t === 'end'));
  await stream.done;
  const endEvent = stream.lines.find((line) => line.event?.t === 'end').event;
  assert.equal(endEvent.run.state, 'COMPLETED');
  assert.equal(endEvent.type, 'run.end');
  const seqs = stream.lines.map((line) => line.event.seq);
  for (let i = 1; i < seqs.length; i += 1) assert.ok(seqs[i] > seqs[i - 1], 'seq 严格递增');
});

test('SSE：取消/失败终态在 graph 事件中正确归一', async (t) => {
  const dir = tempDir();
  const store = new Store(path.join(dir, 'sessions.json'));
  const { run } = makeRunningRun(store, dir);
  const base = await bootStream(t, store);
  const stream = openLines(base, run.id);
  await stream.waitFor((lines) => lines.some((l) => l.event?.type === 'graph.snapshot'));
  store.finishRun(run.id, 'CANCELLED', '用户停止', null);
  await stream.waitFor((lines) => lines.some((l) => l.event?.t === 'end'));
  await stream.done;
  const graphEvents = stream.lines
    .map((line) => line.event)
    .filter((event) => event?.type === 'graph.snapshot' || event?.type === 'graph.node');
  const cancelledSeen =
    graphEvents.some((event) => event.payload.graphView?.state === 'CANCELLED') ||
    graphEvents.some((event) => event.payload.node?.status === 'CANCELLED');
  assert.equal(cancelledSeen, true);
  assert.equal(stream.lines.find((line) => line.event?.t === 'end').event.run.state, 'CANCELLED');
});

test('SSE：长输出 chunk 按上限切分且可无损拼接', async (t) => {
  const dir = tempDir();
  const store = new Store(path.join(dir, 'sessions.json'));
  const { run, step } = makeRunningRun(store, dir);
  const base = await bootStream(t, store);
  const stream = openLines(base, run.id);
  await stream.waitFor((lines) => lines.some((l) => l.event?.type === 'graph.snapshot'));
  const body = '输出片段ABC'.repeat(4000);
  store.appendOutput(run.id, step.id, body, 'out');
  await stream.waitFor(
    (lines) =>
      lines.filter((l) => l.event?.t === 'chunk').reduce((n, l) => n + l.event.d.length, 0) >= body.length,
  );
  const chunks = stream.lines.filter((line) => line.event?.t === 'chunk');
  assert.ok(chunks.length > 1, '长输出应切分为多条 chunk');
  for (const line of chunks) {
    assert.ok(Buffer.byteLength(line.raw, 'utf8') <= GRAPH_VIEW_LIMITS.chunkBytes + 512);
    assert.equal(line.event.stepId, step.id);
    assert.equal(line.event.s, 'out');
  }
  assert.equal(chunks.map((line) => line.event.d).join(''), body);
  await stream.close();
});

test('SSE：32 节点长输出场景下 run 快照与 graph 载荷有界且不含正文', async (t) => {
  const dir = tempDir();
  const store = new Store(path.join(dir, 'sessions.json'));
  const big = 'SSE_BODY_SECRET_'.repeat(3000);
  const run = store.createRun({
    prompt: '大图预算测试',
    mode: 'lead',
    cwd: dir,
    harnessIds: ['workbuddy'],
    graph: {
      tasks: Array.from({ length: 32 }, (_, i) => ({
        id: `t${i + 1}`,
        title: `节点 ${i + 1}`,
        status: 'RUNNING',
        dependencies: i ? [`t${i}`] : [],
        assignedHarness: 'workbuddy',
        description: big,
        artifacts: Array.from({ length: 8 }, (_, k) => path.join(dir, `out-${i}-${k}.md`)),
        reviews: Array.from({ length: 4 }, () => ({
          status: 'REQUEST_CHANGES',
          summary: '复核摘要'.repeat(50),
          issues: Array.from({ length: 8 }, () => ({ description: '问题'.repeat(80), severity: 'high' })),
        })),
      })),
    },
  });
  for (let i = 0; i < 32; i += 1) {
    const step = store.addStep(run.id, {
      harnessId: 'workbuddy',
      name: 'WorkBuddy',
      taskId: `t${i + 1}`,
      label: `节点 ${i + 1}`,
    });
    store.updateStep(run.id, step.id, { state: 'RUNNING', context: { injected: big } });
    store.appendOutput(run.id, step.id, big, 'out');
  }
  const base = await bootStream(t, store);
  const stream = openLines(base, run.id);
  await stream.waitFor((lines) => lines.some((l) => l.event?.type === 'graph.snapshot'));
  const firstRun = stream.lines.find((line) => line.event?.t === 'run');
  const graphLine = stream.lines.find((line) => line.event?.type === 'graph.snapshot');
  assert.ok(firstRun);
  assert.ok(graphLine);
  assert.ok(
    Buffer.byteLength(firstRun.raw, 'utf8') <= GRAPH_VIEW_LIMITS.streamSnapshotBytes + 1024,
    `run 快照超过预算：${Buffer.byteLength(firstRun.raw, 'utf8')}`,
  );
  assert.ok(
    Buffer.byteLength(graphLine.raw, 'utf8') <= GRAPH_VIEW_LIMITS.maxBytes + 1024,
    `graph 快照超过预算：${Buffer.byteLength(graphLine.raw, 'utf8')}`,
  );
  assert.equal(firstRun.raw.includes('SSE_BODY_SECRET_'), false);
  assert.equal(graphLine.raw.includes('SSE_BODY_SECRET_'), false);
  const walkStrings = (value, out = []) => {
    if (typeof value === 'string') out.push(value);
    else if (Array.isArray(value)) value.forEach((item) => walkStrings(item, out));
    else if (value && typeof value === 'object')
      Object.values(value).forEach((item) => walkStrings(item, out));
    return out;
  };
  const absolutePattern = /^(?:[A-Za-z]:[\\/]|\\\\|\/(?!\/))/;
  const runStrings = walkStrings(firstRun.event);
  assert.equal(
    runStrings.some((value) => value.includes(dir) || absolutePattern.test(value)),
    false,
    'run 快照不得带绝对路径',
  );
  const graphStrings = walkStrings(graphLine.event);
  assert.equal(
    graphStrings.some((value) => value.includes(dir) || absolutePattern.test(value)),
    false,
    'graph 快照不得带绝对路径',
  );
  await stream.close();
});

test('SSE：旧客户端只认 t 字段不受新事件影响；断开后停止推送', async (t) => {
  const dir = tempDir();
  const store = new Store(path.join(dir, 'sessions.json'));
  const { run } = makeRunningRun(store, dir);
  const base = await bootStream(t, store);
  const stream = openLines(base, run.id);
  await stream.waitFor((lines) => lines.some((l) => l.event?.type === 'graph.snapshot'));
  const types = new Set(stream.lines.map((line) => line.event?.t).filter(Boolean));
  assert.equal(types.has('run'), true);
  assert.equal(types.has('graph'), false);
  await stream.close();
  const before = store.listenerCount?.(run.id) ?? null;
  if (before !== null) assert.equal(before, 0, '断开后应取消订阅');
});
