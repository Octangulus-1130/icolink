/**
 * C3：事件窗口按需落盘。
 *
 * 覆盖配置清洗与默认关闭、单 run/全局开关与回填、有界截断与写入失败不影响运行、
 * owner 校验、链接/非普通文件拒绝、HTTP/MCP 跨磁盘+内存分页与旧字段兼容、
 * 重启读取、诊断包摘要脱敏、删除/裁剪清理与导出不扩大，以及设置/运行 UI 静态接线。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ConfigStore } from '../src/config.js';
import { Store } from '../src/store.js';
import { startServer } from '../src/server.js';
import { buildDiagnosticsBundle } from '../src/diagnostics.js';
import { runTool } from '../src/mcp-tools.js';
import { defaultMcpClient } from '../src/mcp-permissions.js';
import { buildRunBundle } from '../src/export.js';

const DEFAULT_EVENTS = { persist: 'off', maxEventsPerRun: 5000, maxBytesPerRun: 2 * 1024 * 1024 };
const SECRET = 'sk-abcdefghijklmnopqrstuvwx';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => fs.readFileSync(path.join(ROOT, relative), 'utf8');

function tempDir(t, prefix = 'icolink-events-spill-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 });
    } catch {
      /* ignore */
    }
  });
  return dir;
}

function makeStore(t, settings = { ...DEFAULT_EVENTS }, options = {}) {
  const dir = tempDir(t);
  const file = path.join(dir, 'sessions.json');
  const ref = { events: { ...settings } };
  const store = new Store(file, { eventsSettings: () => ref.events, ...options });
  return { dir, file, store, ref };
}

const eventFile = (store, runId) => path.join(store.storage.runsDir, 'events', `${runId}.jsonl`);

function readSpill(file) {
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, 'utf8');
  const lines = raw.split('\n').filter(Boolean);
  const events = [];
  const metas = [];
  for (const line of lines) {
    const item = JSON.parse(line);
    if (item && item._meta === 1) metas.push(item);
    else events.push(item);
  }
  return { raw, lines, events, metas, size: fs.statSync(file).size };
}

function emitEvents(store, runId, count, reason = 'r') {
  for (let i = 0; i < count; i += 1) {
    store.setRecovery(runId, {
      state: 'available',
      reason: `${reason}${i}-${'x'.repeat(180)}`,
      at: new Date(Date.UTC(2026, 11, 26, 0, 0, 0) + i * 1000).toISOString(),
      attempt: 1,
    });
  }
}

function createRun(store, dir) {
  return store.createRun({
    prompt: `包含敏感提示 ${SECRET} 与 argv --password=hunter2`,
    cwd: dir,
    mode: 'broadcast',
    harnessIds: ['alpha'],
    synthesize: false,
    permission: { mode: 'workspace', roots: [dir], source: 'default' },
    envPolicy: { alpha: { passthrough: ['HOME'], blocked: [], highPrivilege: [] } },
  });
}

async function bootHttp(t, store, extra = {}) {
  const token = 'events-token-0123456789abcdef';
  const core = {
    store,
    config: {
      settings: {
        workspaceRoots: [],
        events: { ...DEFAULT_EVENTS },
        decisionGate: { enabled: false },
        ...(extra.settings || {}),
      },
      listHarnessesAsync: async () => [],
    },
    ...(extra.core || {}),
  };
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.port}`, token, core };
}

function auth(ctx, options = {}) {
  return {
    method: options.method || 'GET',
    headers: { Authorization: `Bearer ${ctx.token}`, ...(options.headers || {}) },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  };
}

test('C3 配置清洗：默认关闭，条数/字节夹紧，非法回落默认', (t) => {
  const dir = tempDir(t);
  const config = new ConfigStore(path.join(dir, 'config.json'), path.join(dir, 'capabilities.json'));
  assert.deepEqual(config.settings.events, DEFAULT_EVENTS);

  config.updateSettings({ events: { persist: 'on', maxEventsPerRun: 50, maxBytesPerRun: 1000 } });
  assert.equal(config.settings.events.persist, 'on');
  assert.equal(config.settings.events.maxEventsPerRun, 200);
  assert.equal(config.settings.events.maxBytesPerRun, 256 * 1024);

  config.updateSettings({
    events: { persist: 'yes', maxEventsPerRun: 999999, maxBytesPerRun: 999 * 1024 * 1024 },
  });
  assert.equal(config.settings.events.persist, 'off');
  assert.equal(config.settings.events.maxEventsPerRun, 20000);
  assert.equal(config.settings.events.maxBytesPerRun, 8 * 1024 * 1024);

  config.updateSettings({ events: { persist: 'on', maxEventsPerRun: 'abc', maxBytesPerRun: 'oops' } });
  assert.equal(config.settings.events.maxEventsPerRun, 5000);
  assert.equal(config.settings.events.maxBytesPerRun, 2 * 1024 * 1024);

  config.updateSettings({ events: { persist: true, maxEventsPerRun: null, maxBytesPerRun: [] } });
  assert.deepEqual(config.settings.events, {
    persist: 'off',
    maxEventsPerRun: 5000,
    maxBytesPerRun: 2 * 1024 * 1024,
  });
});

test('C3 默认关闭：不创建 events 目录或文件，HTTP 响应与旧版字段一致', async (t) => {
  const { dir, store } = makeStore(t);
  const run = createRun(store, dir);
  store.addStep(run.id, { harnessId: 'alpha', name: 'A' });
  emitEvents(store, run.id, 4);
  store.finishRun(run.id, 'COMPLETED', '完成', 'ok');
  store.persist();

  const file = eventFile(store, run.id);
  assert.equal(fs.existsSync(file), false, '默认关闭不能创建事件文件');
  assert.equal(
    fs.existsSync(path.join(store.storage.runsDir, 'events')),
    false,
    '默认关闭不能创建 events 目录',
  );
  assert.equal(store.get(run.id).persistEvents ?? null, null);

  const ctx = await bootHttp(t, store);
  const data = await (await fetch(`${ctx.base}/api/runs/${run.id}/events`, auth(ctx))).json();
  assert.deepEqual(Object.keys(data).sort(), ['capped', 'events', 'kept', 'nextBefore']);
  assert.equal(data.kept, 7);
  assert.equal(data.events.at(-1).seq, 7);
});

test('C3 单 run 开关：POST /events/persist 回填当前窗口、追加不重复、关闭保留文件、非 owner 409', async (t) => {
  const { dir, store } = makeStore(t);
  const run = createRun(store, dir);
  store.addStep(run.id, { harnessId: 'alpha', name: 'A' });
  emitEvents(store, run.id, 2);
  const initialSeq = store.get(run.id).seq;
  assert.equal(initialSeq, 4);

  const ctx = await bootHttp(t, store);
  const url = `${ctx.base}/api/runs/${run.id}/events/persist`;

  const badBody = await fetch(url, auth(ctx, { method: 'POST', body: { enabled: 'yes' } }));
  assert.equal(badBody.status, 400);
  assert.equal((await badBody.json()).code, 'events_persist_invalid');

  const enabled = await fetch(url, auth(ctx, { method: 'POST', body: { enabled: true } }));
  assert.equal(enabled.status, 200);
  const enabledBody = await enabled.json();
  assert.equal(enabledBody.run.persistEvents, true);
  assert.equal(enabledBody.enabled, true);
  assert.equal(enabledBody.continued, true);

  const file = eventFile(store, run.id);
  let spill = readSpill(file);
  assert.ok(spill, '开启后应立即回填落盘');
  assert.deepEqual(
    spill.events.map((e) => e.seq),
    [1, 2, 3, 4],
  );
  assert.equal(spill.metas[0]?._meta, 1);
  assert.equal(spill.metas[0]?.runId, run.id);
  const allowedKeys = new Set([
    'seq',
    'at',
    'kind',
    'id',
    'name',
    'harnessId',
    'from',
    'state',
    'reason',
    'rejected',
    'attempted',
    'detail',
    'attempt',
    'childRunId',
  ]);
  for (const event of spill.events) {
    assert.deepEqual(
      Object.keys(event).filter((k) => !allowedKeys.has(k)),
      [],
    );
  }
  assert.equal(spill.raw.includes(SECRET), false, '事件文件不写 prompt 或密钥');
  assert.equal(spill.raw.includes('hunter2'), false);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o077, 0, '事件目录权限应为 0700');
    assert.equal(fs.statSync(file).mode & 0o077, 0, '事件文件权限应为 0600');
  }

  // 重复开启幂等：不重复写同一 seq。
  const again = await fetch(url, auth(ctx, { method: 'POST', body: { enabled: true } }));
  assert.equal(again.status, 200);
  assert.deepEqual(
    readSpill(file).events.map((e) => e.seq),
    [1, 2, 3, 4],
  );

  // 后续事件追加。
  emitEvents(store, run.id, 2);
  store.persist();
  spill = readSpill(file);
  const after = spill.events.map((e) => e.seq);
  assert.equal(new Set(after).size, after.length, 'seq 不能重复');
  assert.deepEqual(after, [1, 2, 3, 4, 5, 6]);

  // 关闭后停止写入，已有文件保留。
  const disabled = await fetch(url, auth(ctx, { method: 'POST', body: { enabled: false } }));
  assert.equal(disabled.status, 200);
  assert.equal((await disabled.json()).run.persistEvents, false);
  const beforeOff = readSpill(file).events.length;
  emitEvents(store, run.id, 2);
  store.persist();
  const spillAfterOff = readSpill(file);
  assert.equal(spillAfterOff.events.length, beforeOff, '关闭后不应继续追加');
  assert.ok(store.get(run.id).seq > spillAfterOff.events.at(-1).seq);

  // 非 owner 活跃 run：409 run_owned_elsewhere，不创建文件。
  const foreign = createRun(store, dir);
  foreign.ownerPid = process.pid + 99999;
  const foreignUrl = `${ctx.base}/api/runs/${foreign.id}/events/persist`;
  const denied = await fetch(foreignUrl, auth(ctx, { method: 'POST', body: { enabled: true } }));
  assert.equal(denied.status, 409);
  assert.equal((await denied.json()).code, 'run_owned_elsewhere');
  assert.equal(fs.existsSync(eventFile(store, foreign.id)), false);
});

test('C3 终态离线 run：允许回填已有内存并标记不继续；重新开启/关闭保留文件', async (t) => {
  const { dir, file, store } = makeStore(t);
  const run = createRun(store, dir);
  emitEvents(store, run.id, 3);
  store.finishRun(run.id, 'FAILED', '失败', null);
  store.persist();
  const seqs = store.get(run.id).events.map((e) => e.seq);
  const file2 = eventFile(store, run.id);
  assert.equal(fs.existsSync(file2), false);

  // 模拟离线进程：另一个 Store 实例读盘（终态 ownerPid 不是当前进程）。
  const rawRun = JSON.parse(fs.readFileSync(path.join(store.storage.runsDir, `${run.id}.json`), 'utf8'));
  rawRun.ownerPid = 999999;
  fs.writeFileSync(path.join(store.storage.runsDir, `${run.id}.json`), JSON.stringify(rawRun, null, 2));
  const offline = new Store(file, { eventsSettings: () => ({ ...DEFAULT_EVENTS }) });
  const ctx = await bootHttp(t, offline);
  const res = await fetch(
    `${ctx.base}/api/runs/${run.id}/events/persist`,
    auth(ctx, { method: 'POST', body: { enabled: true } }),
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.continued, false);
  assert.equal(body.run.persistEvents, true);
  const spill = readSpill(file2);
  assert.ok(spill);
  assert.deepEqual(
    spill.events.map((e) => e.seq),
    seqs,
  );

  const off = await fetch(
    `${ctx.base}/api/runs/${run.id}/events/persist`,
    auth(ctx, { method: 'POST', body: { enabled: false } }),
  );
  assert.equal(off.status, 200);
  assert.ok(fs.existsSync(file2), '关闭保留已有事件文件');
});

test('C3 全局开启：新建与运行中 run 生效，关闭全局设置后停止追加', (t) => {
  const { dir, store, ref } = makeStore(t);
  const run = createRun(store, dir);
  emitEvents(store, run.id, 3);
  store.persist();
  const file = eventFile(store, run.id);
  assert.equal(fs.existsSync(file), false, '关闭时旧行为不建文件');

  // 运行中打开全局设置：下一个事件触发回填当前内存窗口并继续写。
  ref.events = { ...DEFAULT_EVENTS, persist: 'on' };
  emitEvents(store, run.id, 1);
  store.persist();
  let spill = readSpill(file);
  assert.ok(spill);
  assert.deepEqual(
    spill.events.map((e) => e.seq),
    [1, 2, 3, 4, 5],
  );

  const newRun = createRun(store, dir);
  emitEvents(store, newRun.id, 2);
  store.finishRun(newRun.id, 'COMPLETED', '好', 'ok');
  const newSpill = readSpill(eventFile(store, newRun.id));
  assert.ok(newSpill, '新建 run 在全局开启时落盘');
  assert.equal(newSpill.events.length, newRun.seq);

  // 关闭全局：未显式开启的运行不再追加。
  ref.events = { ...DEFAULT_EVENTS, persist: 'off' };
  const beforeCount = readSpill(file).events.length;
  emitEvents(store, run.id, 1);
  store.persist();
  assert.equal(readSpill(file).events.length, beforeCount);
});

test('C3 有界写入：条数上限 200 触发截断标记且 spill.truncated 如实返回', async (t) => {
  const { dir, store, ref } = makeStore(t, { ...DEFAULT_EVENTS, persist: 'on', maxEventsPerRun: 200 });
  const run = createRun(store, dir);
  emitEvents(store, run.id, 230);
  store.persist();
  const total = store.get(run.id).seq;
  assert.equal(total, 231);

  const file = eventFile(store, run.id);
  const spill = readSpill(file);
  assert.equal(spill.events.length, 200, '事件条数不得超过上限');
  assert.deepEqual(
    spill.events.map((e) => e.seq),
    Array.from({ length: 200 }, (_, i) => i + 1),
  );
  assert.ok(
    spill.metas.some((m) => m.kind === 'truncated'),
    '应写入截断标记',
  );
  assert.ok(spill.size <= 2 * 1024 * 1024);

  const ctx = await bootHttp(t, store, { settings: { events: { ...ref.events } } });
  const data = await (await fetch(`${ctx.base}/api/runs/${run.id}/events?limit=10`, auth(ctx))).json();
  assert.equal(data.persisted, true);
  assert.equal(data.spill.available, true);
  assert.equal(data.spill.truncated, true);
  assert.equal(data.spill.firstSeq, 1);
  assert.equal(data.spill.lastSeq, 200);
  assert.equal(data.earliestSeq, 1);
  assert.equal(data.kept, 200);
  assert.equal(data.capped, true);
});

test('C3 有界写入：字节上限截断，文件不超过上限', (t) => {
  const maxBytesPerRun = 256 * 1024;
  const { dir, store } = makeStore(t, { ...DEFAULT_EVENTS, persist: 'on', maxBytesPerRun });
  const run = createRun(store, dir);
  emitEvents(store, run.id, 900);
  store.finishRun(run.id, 'COMPLETED', '完成', 'ok');
  const file = eventFile(store, run.id);
  const spill = readSpill(file);
  assert.ok(spill.events.length > 200 && spill.events.length < 900);
  assert.ok(spill.size <= maxBytesPerRun, `文件 ${spill.size} 不应超过 ${maxBytesPerRun}`);
  assert.ok(spill.metas.some((m) => m.kind === 'truncated'));
  assert.ok(spill.events.at(-1).seq < store.get(run.id).seq);
});

test('C3 写入失败/危险路径 fail-closed：events 目录是文件或链接时不写盘且不阻断运行', async (t) => {
  const { dir, store } = makeStore(t, { ...DEFAULT_EVENTS, persist: 'on' });
  fs.mkdirSync(store.storage.runsDir, { recursive: true });
  fs.writeFileSync(path.join(store.storage.runsDir, 'events'), 'not a directory');
  const run = createRun(store, dir);
  emitEvents(store, run.id, 2);
  const done = store.finishRun(run.id, 'COMPLETED', '完成', 'ok');
  store.persist();
  assert.equal(done.state, 'COMPLETED');
  assert.ok(store.lastEventSpillError, '写入失败应记录原因');
  assert.equal(store.get(run.id).events.length > 0, true);

  // 读取降级为内存并标记不可用。
  const ctx = await bootHttp(t, store);
  const data = await (await fetch(`${ctx.base}/api/runs/${run.id}/events`, auth(ctx))).json();
  assert.equal(data.persisted, false);
  assert.equal(data.spill.available, false);
  assert.equal(data.events.at(-1).seq, 4);
});

test('C3 拒绝符号链接/Junction 目录与非普通事件文件', async (t) => {
  const { dir, store } = makeStore(t, { ...DEFAULT_EVENTS, persist: 'off' });
  const run = createRun(store, dir);
  emitEvents(store, run.id, 1);
  store.persist();
  const eventsDir = path.join(store.storage.runsDir, 'events');
  const target = path.join(dir, 'link-target');
  fs.mkdirSync(target, { recursive: true });
  fs.symlinkSync(target, eventsDir, process.platform === 'win32' ? 'junction' : 'dir');

  const res = store.setEventsPersist(run.id, true);
  assert.ok(res);
  store.persist();
  assert.equal(fs.existsSync(path.join(target, `${run.id}.jsonl`)), false, '不能跟随链接写目标目录');
  assert.ok(store.lastEventSpillError);

  // 读取同样拒绝链接目录，降级内存。
  const ctx = await bootHttp(t, store);
  const data = await (await fetch(`${ctx.base}/api/runs/${run.id}/events`, auth(ctx))).json();
  assert.equal(data.persisted, false);
  assert.equal(data.spill.available, false);
  assert.equal(data.events.length > 0, true);

  // 换回普通目录后，把事件文件换成目录（非普通文件）→ 写失败并拒绝清理。
  fs.rmSync(eventsDir, { force: true });
  const run2 = createRun(store, dir);
  emitEvents(store, run2.id, 1);
  store.setEventsPersist(run2.id, true);
  store.persist();
  const file2 = eventFile(store, run2.id);
  assert.ok(fs.existsSync(file2));
  fs.rmSync(file2, { force: true });
  fs.mkdirSync(file2);
  emitEvents(store, run2.id, 1);
  const finished = store.finishRun(run2.id, 'COMPLETED', '完成', 'ok');
  store.persist();
  assert.equal(finished.state, 'COMPLETED');
  assert.equal(store.storage.removeEvents(run2.id), false, '非普通文件应拒绝删除');
  assert.ok(fs.existsSync(file2) && fs.statSync(file2).isDirectory());
});

test('C3 HTTP 跨磁盘+内存分页不重不漏，重启后仍可读，损坏/缺失如实标记', async (t) => {
  const { dir, file, store } = makeStore(t, { ...DEFAULT_EVENTS, persist: 'on' });
  const run = createRun(store, dir);
  emitEvents(store, run.id, 300);
  store.finishRun(run.id, 'COMPLETED', '完成', 'ok');
  store.persist();
  const total = store.get(run.id).seq;
  assert.equal(total, 302);
  assert.equal(store.get(run.id).events.length, 200);

  const ctx = await bootHttp(t, store);
  const first = await (await fetch(`${ctx.base}/api/runs/${run.id}/events?limit=50`, auth(ctx))).json();
  assert.equal(first.events.length, 50);
  assert.deepEqual(
    first.events.map((e) => e.seq),
    Array.from({ length: 50 }, (_, i) => total - 49 + i),
  );
  assert.equal(first.nextBefore, total - 49);
  assert.equal(first.kept, 200);
  assert.equal(first.capped, true);
  assert.equal(first.persisted, true);
  assert.equal(first.spill.available, true);
  assert.equal(first.spill.truncated, false);
  assert.equal(first.spill.firstSeq, 1);
  assert.equal(first.spill.lastSeq, total);
  assert.equal(first.earliestSeq, 1);

  const seen = [];
  let cursor = first.nextBefore;
  seen.push(...first.events.map((e) => e.seq));
  while (cursor != null) {
    const page = await (
      await fetch(`${ctx.base}/api/runs/${run.id}/events?limit=50&before=${cursor}`, auth(ctx))
    ).json();
    const seqs = page.events.map((e) => e.seq);
    assert.ok(
      seqs.every((seq, index) => index === 0 || seq > seqs[index - 1]),
      '每页升序',
    );
    assert.ok(
      seqs.every((seq) => seq < cursor),
      'before 游标之前的页',
    );
    seen.unshift(...seqs);
    cursor = page.nextBefore;
  }
  assert.equal(new Set(seen).size, seen.length, '跨磁盘+内存分页不能重复');
  assert.deepEqual(
    seen,
    Array.from({ length: total }, (_, i) => i + 1),
    '不能漏事件',
  );

  const memoryOnly = await (
    await fetch(`${ctx.base}/api/runs/${run.id}/events?source=memory&limit=5`, auth(ctx))
  ).json();
  assert.deepEqual(Object.keys(memoryOnly).sort(), ['capped', 'events', 'kept', 'nextBefore']);
  assert.equal(memoryOnly.events.length, 5);
  assert.equal(memoryOnly.events.at(-1).seq, total);

  const badSource = await fetch(`${ctx.base}/api/runs/${run.id}/events?source=elsewhere`, auth(ctx));
  assert.equal(badSource.status, 400);
  assert.equal((await badSource.json()).code, 'bad_source');

  const huge = await (await fetch(`${ctx.base}/api/runs/${run.id}/events?limit=999`, auth(ctx))).json();
  assert.equal(huge.events.length, 200);

  // 重启后读磁盘（默认设置已退回 off，仍能读已落盘文件）。
  const restarted = new Store(file, { eventsSettings: () => ({ ...DEFAULT_EVENTS }) });
  const ctx2 = await bootHttp(t, restarted);
  const page1 = await (
    await fetch(`${ctx2.base}/api/runs/${run.id}/events?limit=200&before=${total - 199}`, auth(ctx2))
  ).json();
  assert.equal(page1.persisted, true);
  assert.equal(page1.events.length, total - 200);
  assert.equal(page1.events[0].seq, 1);
  assert.equal(page1.nextBefore, null);

  // 磁盘损坏降级内存并如实标记。
  fs.writeFileSync(eventFile(store, run.id), 'not json at all\n{broken\n');
  const ctx3 = await bootHttp(t, store);
  const degraded = await (await fetch(`${ctx3.base}/api/runs/${run.id}/events?limit=10`, auth(ctx3))).json();
  assert.equal(degraded.persisted, false);
  assert.equal(degraded.spill.available, false);
  assert.equal(degraded.spill.reason, 'corrupt');
  assert.equal(degraded.events.length, 10);
  assert.equal(degraded.events.at(-1).seq, total);
});

test('C3 MCP icolink_get_events 合并磁盘+内存：旧游标不假 trimmed，真正被裁仍 trimmed', async (t) => {
  const { dir, store } = makeStore(t, { ...DEFAULT_EVENTS, persist: 'on' });
  const run = createRun(store, dir);
  emitEvents(store, run.id, 300);
  store.finishRun(run.id, 'COMPLETED', '完成', 'ok');
  store.persist();
  const total = store.get(run.id).seq;
  const core = { store, config: { settings: { workspaceRoots: [] } } };
  const profile = defaultMcpClient();
  const call = async (args) => {
    const result = await runTool(core, 'icolink_get_events', { runId: run.id, ...args }, { profile });
    assert.equal(result.isError, undefined, JSON.stringify(result));
    return JSON.parse(result.content[0].text);
  };

  const first = await call({ afterSeq: 0, limit: 50 });
  assert.deepEqual(
    first.events.map((e) => e.seq),
    Array.from({ length: 50 }, (_, i) => i + 1),
  );
  assert.equal(first.nextSeq, 50);
  assert.equal(first.hasMore, true);
  assert.equal(first.trimmed, false, '磁盘保留了 1 之后的事件，初读不应假 trimmed');
  assert.equal(first.cursorAhead, false);
  assert.equal(first.persisted, true);
  assert.equal(first.spill.available, true);

  const mid = await call({ afterSeq: 150, limit: 50 });
  assert.deepEqual(
    mid.events.map((e) => e.seq),
    Array.from({ length: 50 }, (_, i) => 151 + i),
  );
  assert.equal(mid.trimmed, false, '磁盘覆盖旧游标时不应假 trimmed');
  assert.equal(mid.nextSeq, 200);
  assert.equal(mid.hasMore, true);

  const tail = await call({ afterSeq: total, limit: 50 });
  assert.deepEqual(tail.events, []);
  assert.equal(tail.trimmed, false);
  assert.equal(tail.hasMore, false);
  assert.equal(tail.nextSeq, total);
  assert.equal(tail.cursorAhead, false);

  const ahead = await call({ afterSeq: total + 100, limit: 50 });
  assert.deepEqual(ahead.events, []);
  assert.equal(ahead.cursorAhead, true);
  assert.equal(ahead.trimmed, false);

  // 内存-only 记录从 mid 开始时仍如实 trimmed。
  const memoryRun = createRun(store, dir);
  memoryRun.events = [11, 12, 13].map((seq) => ({
    seq,
    at: '2026-12-26T00:00:00.000Z',
    kind: 'step',
    id: `s${seq}`,
    state: 'COMPLETED',
  }));
  memoryRun.seq = 13;
  const trimmed = JSON.parse(
    (await runTool(core, 'icolink_get_events', { runId: memoryRun.id }, { profile })).content[0].text,
  );
  assert.equal(trimmed.trimmed, true);
  assert.equal(trimmed.cursorAhead, false);
  assert.deepEqual(
    trimmed.events.map((e) => e.seq),
    [11, 12, 13],
  );
});

test('C3 MCP 截断后的空洞：覆盖范围内才报 trimmed', async (t) => {
  const { dir, store } = makeStore(t, { ...DEFAULT_EVENTS, persist: 'on', maxEventsPerRun: 200 });
  const run = createRun(store, dir);
  emitEvents(store, run.id, 500);
  store.finishRun(run.id, 'COMPLETED', '完成', 'ok');
  store.persist();
  const total = store.get(run.id).seq; // 502；磁盘只有 1..200，内存为 303..502
  const core = { store, config: { settings: { workspaceRoots: [] } } };
  const call = async (args) =>
    JSON.parse(
      (
        await runTool(
          core,
          'icolink_get_events',
          { runId: run.id, limit: 50, ...args },
          { profile: defaultMcpClient() },
        )
      ).content[0].text,
    );

  const covered = await call({ afterSeq: 150 });
  assert.deepEqual(covered.events.map((e) => e.seq).slice(0, 2), [151, 152]);
  assert.equal(covered.trimmed, false, '被磁盘覆盖的区间不报 trimmed');
  assert.equal(covered.cursorAhead, false);

  const gap = await call({ afterSeq: 200 });
  assert.ok(gap.events[0].seq > 201, '201..302 已被截断丢弃');
  assert.equal(gap.trimmed, true, '游标落在被截断空洞前应报 trimmed');
  assert.equal(gap.events.at(-1).seq <= total, true);
});

test('C3 诊断包：recentFailure 含最多 40 条脱敏/路径掩码事件摘要', (t) => {
  const { dir, store } = makeStore(t);
  const run = createRun(store, dir);
  const events = [];
  for (let i = 1; i <= 45; i += 1) {
    events.push({
      seq: i,
      at: '2026-12-26T00:00:00.000Z',
      kind: 'step',
      id: `step${i}`,
      name: `C:\\Users\\Alice\\secret\\name${i}.txt`,
      harnessId: 'alpha',
      from: 'RUNNING',
      state: 'FAILED',
      reason: `读取 C:\\Users\\Alice\\private\\file${i}.txt 失败，密钥 ${SECRET}`,
      rejected: false,
      attempted: '/home/alice/private/attempt',
      detail: `detail C:\\Users\\Alice\\private\\detail${i} token ${SECRET}`,
      attempt: 1,
      childRunId: 'run_child0001',
      evil: 'should-drop',
    });
  }
  run.events = events;
  run.seq = 45;
  store.finishRun(run.id, 'FAILED', '失败', null);
  store.persist();
  const bundle = buildDiagnosticsBundle({
    core: { store, config: { settings: { workspaceRoots: [dir] } } },
    appRuntime: { version: '2.4.0' },
    dataDir: dir,
    now: new Date('2026-12-26T01:00:00.000Z'),
  });
  assert.ok(bundle.recentFailure);
  const list = bundle.recentFailure.events;
  assert.ok(Array.isArray(list));
  assert.equal(list.length, 40, '最多 40 条最近事件摘要');
  assert.equal(list.at(-1).seq, 46, '包含收尾 FAILED 事件');
  assert.ok(list.every((item, index) => index === 0 || item.seq > list[index - 1].seq));
  const allowed = new Set([
    'seq',
    'at',
    'kind',
    'id',
    'name',
    'harnessId',
    'from',
    'state',
    'reason',
    'rejected',
    'attempted',
    'detail',
    'attempt',
    'childRunId',
  ]);
  for (const item of list)
    assert.deepEqual(
      Object.keys(item).filter((k) => !allowed.has(k)),
      [],
    );
  const text = JSON.stringify(bundle.recentFailure);
  assert.equal(text.includes(SECRET), false);
  assert.equal(text.includes('C:\\\\Users\\\\Alice'), false);
  assert.equal(text.includes('/home/alice'), false);
  assert.equal(text.includes('should-drop'), false);
  assert.match(text, /<path>/);
});

test('C3 清理：removeRun 与 prune 同步删除事件文件，导出不扩大', async (t) => {
  const { dir, store } = makeStore(t, { ...DEFAULT_EVENTS, persist: 'on' });
  const r1 = createRun(store, dir);
  emitEvents(store, r1.id, 3);
  store.finishRun(r1.id, 'COMPLETED', '完成', 'ok');
  store.persist();
  const f1 = eventFile(store, r1.id);
  assert.ok(fs.existsSync(f1));
  assert.equal(store.storage.removeRun(r1.id), true);
  assert.equal(fs.existsSync(f1), false, 'removeRun 应同步删除事件文件');

  const ids = [];
  for (let i = 0; i < 3; i += 1) {
    const r = createRun(store, dir);
    emitEvents(store, r.id, 2);
    store.finishRun(r.id, 'COMPLETED', '完成', 'ok');
    store.persist();
    ids.push(r.id);
  }
  for (const id of ids) assert.ok(fs.existsSync(eventFile(store, id)));
  store.storage.maxRuns = 1;
  const entries = ids.map((id, i) => ({ id, createdAt: `2026-01-0${i + 1}T00:00:00.000Z` }));
  const pruned = store.storage.prune({ entries, protectedIds: [] });
  assert.ok(pruned.removed.includes(ids[0]));
  assert.equal(fs.existsSync(eventFile(store, ids[0])), false, 'prune 应同步删除事件文件');
  assert.equal(fs.existsSync(eventFile(store, ids[2])), true, '保留的 run 事件文件还在');

  // 导出默认只包含内存窗口并脱敏，不把磁盘历史扩大进导出包。
  const exportRun = {
    ...store.get(ids[2]),
    events: [
      {
        seq: 5,
        at: '2026-12-26T00:00:00.000Z',
        kind: 'run',
        id: ids[2],
        state: 'COMPLETED',
        reason: `导出密钥 ${SECRET}`,
      },
    ],
  };
  const bundle = await buildRunBundle({
    run: exportRun,
    manager: { list: () => [], readArtifactBytes: async () => ({}) },
    include: ['records'],
    exportedAt: '2026-12-26T00:00:00.000Z',
  });
  const entry = bundle.entries.find((item) => item.name === 'records/events.json');
  assert.ok(entry);
  const text = Buffer.isBuffer(entry.data) ? entry.data.toString('utf8') : String(entry.data);
  const exported = JSON.parse(text);
  assert.deepEqual(
    exported.map((e) => e.seq),
    [5],
    '导出不扩大磁盘事件',
  );
  assert.equal(text.includes(SECRET), false, '导出事件仍需脱敏');
});

test('C3 清理：从未创建 events 目录时 removeRun/prune 不报清理失败', (t) => {
  const { dir, store } = makeStore(t);
  const run = createRun(store, dir);
  emitEvents(store, run.id, 1);
  store.finishRun(run.id, 'COMPLETED', '完成', 'ok');
  store.persist();
  assert.equal(fs.existsSync(path.join(store.storage.runsDir, 'events')), false);
  assert.equal(store.storage.removeRun(run.id), true);
  assert.equal(store.storage.lastCleanupError, '', '无事件文件不应记清理失败');

  const r2 = createRun(store, dir);
  emitEvents(store, r2.id, 1);
  store.finishRun(r2.id, 'COMPLETED', '完成', 'ok');
  store.persist();
  const r3 = createRun(store, dir);
  emitEvents(store, r3.id, 1);
  store.finishRun(r3.id, 'COMPLETED', '完成', 'ok');
  store.persist();
  store.storage.maxRuns = 1;
  const pruned = store.storage.prune({
    entries: [
      { id: r2.id, createdAt: '2026-01-01T00:00:00.000Z' },
      { id: r3.id, createdAt: '2026-01-02T00:00:00.000Z' },
    ],
    protectedIds: [],
  });
  assert.deepEqual(pruned.cleanupFailed, []);
  assert.deepEqual(pruned.removed, [r2.id]);
});

test('C3 拒绝事件文件被换成符号链接（不支持符号链接的环境跳过）', async (t) => {
  const { dir, store } = makeStore(t, { ...DEFAULT_EVENTS, persist: 'off' });
  const run = createRun(store, dir);
  emitEvents(store, run.id, 1);
  store.persist();
  const file = eventFile(store, run.id);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const target = path.join(dir, 'outside-events.jsonl');
  fs.writeFileSync(
    target,
    `${JSON.stringify({ seq: 999, at: '2026-12-26T00:00:00.000Z', kind: 'run', state: 'PENDING' })}\n`,
  );
  try {
    fs.symlinkSync(target, file, 'file');
  } catch {
    t.skip('当前环境不允许创建文件符号链接（Windows 需要提权）');
    return;
  }
  store.setEventsPersist(run.id, true);
  store.persist();
  assert.ok(store.lastEventSpillError, '不能跟随文件符号链接写入');
  assert.equal(fs.readFileSync(target, 'utf8').includes('999'), true, '目标文件不应被追加或改写');
  const ctx = await bootHttp(t, store);
  const data = await (await fetch(`${ctx.base}/api/runs/${run.id}/events`, auth(ctx))).json();
  assert.equal(data.persisted, false);
  assert.equal(data.spill.available, false);
  assert.equal(
    data.events.every((item) => item.seq < 999),
    true,
  );
  assert.equal(store.storage.removeEvents(run.id), false, '拒绝清理符号链接');
  assert.ok(fs.existsSync(file));
});

test('C3 设置/运行 UI 静态接线与中英文文案存在', () => {
  const html = read('public/index.html');
  for (const needle of [
    'id="set-events-persist"',
    'id="set-events-max-count"',
    'id="set-events-max-bytes"',
    'id="events-persist-btn"',
    'id="ro-events-persist"',
  ]) {
    assert.ok(html.includes(needle), `index.html 缺少 ${needle}`);
  }
  const ui = read('public/app/ui.js');
  for (const key of [
    'setEventsPersist',
    'setEventsMaxCount',
    'setEventsMaxBytes',
    'eventsPersistBtn',
    'roEventsPersist',
  ]) {
    assert.match(ui, new RegExp(key));
  }
  const settings = read('public/app/controllers/settings.js');
  assert.match(settings, /events\s*:/);
  const runUi = read('public/app/controllers/run-actions.js') + read('public/app/controllers/run-view.js');
  assert.match(runUi, /events\/persist/);
  assert.match(runUi, /persistEvents/);
  const i18n = read('public/i18n.js');
  for (const key of [
    '事件窗口按需落盘',
    '单 run 事件条数上限',
    '单 run 事件字节上限（MB）',
    '开启事件落盘',
    '关闭事件落盘',
    '事件落盘：已开启（本运行）',
    '事件落盘：跟随全局设置（开启）',
    '已开启本运行事件落盘',
  ]) {
    assert.ok(i18n.includes(key), `i18n.js 缺少中文键：${key}`);
  }
});
