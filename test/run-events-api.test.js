import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';

/**
 * U02：时间线按需向前翻页。
 *
 * 运行快照只带最近 24 条事件，时间线要能「加载更早」而不重复、不漏。
 * 接口按事件序号（seq）做游标：`before` 之前、取最近 `limit` 条，返回升序。
 */

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-events-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeEvents(count) {
  return Array.from({ length: count }, (_, index) => ({
    seq: index + 1,
    at: new Date(Date.UTC(2026, 11, 10, 0, 0, index)).toISOString(),
    kind: 'step',
    id: `s${index + 1}`,
    name: `步骤 ${index + 1}`,
    harnessId: 'workbuddy',
    state: 'RUNNING',
    reason: '',
  }));
}

async function boot(t, run) {
  const token = 'events-token-0123456789abcdef';
  const core = {
    store: { get: (id) => (id === run.id ? run : null) },
    config: {
      settings: { workspaceRoots: [] },
      listHarnessesAsync: async () => [],
    },
  };
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.port}`, token };
}

function fetchEvents(ctx, query = '') {
  return fetch(`${ctx.base}/api/runs/run_events01/events${query}`, {
    headers: { Authorization: `Bearer ${ctx.token}` },
  });
}

test('U02 事件分页：默认取最近一页，游标向前翻不重不漏', async (t) => {
  const run = { id: 'run_events01', events: makeEvents(60) };
  const ctx = await boot(t, run);

  const first = await (await fetchEvents(ctx, '?limit=50')).json();
  assert.equal(first.events.length, 50);
  assert.deepEqual(first.events.map((item) => item.seq), Array.from({ length: 50 }, (_, i) => i + 11));
  assert.equal(first.nextBefore, 11, '还有更早的事件时给出下一页游标');
  assert.equal(first.kept, 60);
  assert.equal(first.capped, false);

  const second = await (await fetchEvents(ctx, '?limit=50&before=11')).json();
  assert.deepEqual(second.events.map((item) => item.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(second.nextBefore, null, '翻到头之后不再给游标');

  const seen = [...first.events, ...second.events].map((item) => item.seq);
  assert.equal(new Set(seen).size, seen.length, '两页之间不能重复');
  assert.deepEqual(seen.sort((a, b) => a - b), makeEvents(60).map((item) => item.seq));
});

test('U02 事件分页：limit 夹在 1..200，before 非法时 400', async (t) => {
  const run = { id: 'run_events01', events: makeEvents(30) };
  const ctx = await boot(t, run);

  const tiny = await (await fetchEvents(ctx, '?limit=1')).json();
  assert.equal(tiny.events.length, 1);
  assert.equal(tiny.events[0].seq, 30);

  const huge = await (await fetchEvents(ctx, '?limit=999')).json();
  assert.equal(huge.events.length, 30);

  const bad = await fetchEvents(ctx, '?before=nope');
  assert.equal(bad.status, 400);
  const body = await bad.json();
  assert.equal(body.code, 'bad_cursor');
});

test('U02 事件分页：运行不存在 404，缺少令牌 401', async (t) => {
  const ctx = await boot(t, { id: 'run_events01', events: makeEvents(3) });

  const missing = await fetch(`${ctx.base}/api/runs/run_missing9/events`, {
    headers: { Authorization: `Bearer ${ctx.token}` },
  });
  assert.equal(missing.status, 404);

  const noToken = await fetch(`${ctx.base}/api/runs/run_events01/events`);
  assert.equal(noToken.status, 401);
});

test('U02 事件分页：没有事件时返回空页且没有游标', async (t) => {
  const ctx = await boot(t, { id: 'run_events01', events: [] });
  const data = await (await fetchEvents(ctx)).json();
  assert.deepEqual(data.events, []);
  assert.equal(data.nextBefore, null);
  assert.equal(data.kept, 0);
});
