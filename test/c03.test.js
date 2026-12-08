/* C03：保留策略（P-301）、长期统计（P-310）、MCP 项目边界（P-308）。
 *
 * 三件事的共同点：以前都有一个「看起来正常、其实是静默降级」的默认值——
 * 保留条数写死 40、统计只读内存、工作空间只给 runId 就能跨项目读。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { Store } from '../src/store.js';
import { ConfigStore } from '../src/config.js';
import { buildStats } from '../src/stats.js';
import { checkWorkspaceScope } from '../src/mcp.js';

function tempDir(t, prefix = 'icolink-c03-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function storeAt(t, dir) {
  const file = path.join(dir, 'sessions.json');
  return { file, make: (options) => new Store(file, options) };
}

function seedRuns(store, count) {
  const ids = [];
  for (let index = 0; index < count; index += 1) {
    const run = store.createRun({
      prompt: `第 ${index + 1} 个任务`,
      mode: 'broadcast',
      harnessIds: ['a'],
      cwd: os.tmpdir(),
    });
    store.updateRun(run.id, { state: 'COMPLETED', outcome: 'ok' });
    ids.push(run.id);
  }
  store.persist();
  return ids;
}

/* ── P-301 保留策略 ─────────────────────────────────────── */

test('C03/P-301 保留条数按配置生效：60 条记录在 maxRuns=60 时不会被切成 40', (t) => {
  const dir = tempDir(t);
  const { make } = storeAt(t, dir);
  seedRuns(make({ maxRuns: 60 }), 60);

  const reloaded = make({ maxRuns: 60 });
  assert.equal(reloaded.list(200).length, 60, '加载时不该再用写死的 40 截断');

  // 不改配置的旧行为保持不变：默认仍是 40。
  const legacy = make({});
  assert.equal(legacy.list(200).length, 40);
});

test('C03/P-301 调小保留条数立刻生效，不等重启', (t) => {
  const dir = tempDir(t);
  const { make } = storeAt(t, dir);
  const store = make({ maxRuns: 60 });
  seedRuns(store, 20);
  assert.equal(store.list(200).length, 20);

  const applied = store.setRetention({ maxRuns: 4 });
  assert.equal(applied.maxRuns, 4);
  assert.equal(store.list(200).length, 4, '内存里也要立刻按新上限收一次');
});

test('C03/P-301 保留条数越界时收敛到合法区间，不静默接受离谱值', (t) => {
  const dir = tempDir(t);
  const { make } = storeAt(t, dir);
  const store = make({ maxRuns: 40 });
  assert.equal(store.setRetention({ maxRuns: 1 }).maxRuns, 4);
  assert.equal(store.setRetention({ maxRuns: 99999 }).maxRuns, 500);
});

test('C03/P-301 设置层收的是同一个区间：默认 40，越界收敛', (t) => {
  const dir = tempDir(t);
  const config = new ConfigStore(path.join(dir, 'config.json'), path.join(dir, 'caps.json'));
  assert.equal(config.settings.historyRetentionRuns, 40);
  assert.equal(config.updateSettings({ historyRetentionRuns: 120 }).historyRetentionRuns, 120);
  assert.equal(config.updateSettings({ historyRetentionRuns: 1 }).historyRetentionRuns, 4);
  assert.equal(config.updateSettings({ historyRetentionRuns: 9999 }).historyRetentionRuns, 500);
});

/* ── P-310 长期统计 ─────────────────────────────────────── */

test('C03/P-310 统计能读到磁盘上的历史：内存被清空也不影响', (t) => {
  const dir = tempDir(t);
  const { make } = storeAt(t, dir);
  seedRuns(make({ maxRuns: 60 }), 12);

  const reader = make({ maxRuns: 60 });
  // 模拟「本进程内存里还没加载」：历史必须从磁盘读得到，而不是返回空。
  reader.runs.clear();
  const history = reader.historyRuns();
  assert.equal(history.runs.length, 12);
  assert.equal(history.degraded, false);
});

test('C03/P-310 磁盘与内存合并：刚落定的运行不会从统计里消失', (t) => {
  const dir = tempDir(t);
  const { make } = storeAt(t, dir);
  const store = make({ maxRuns: 60 });
  seedRuns(store, 3);

  // 新开一条只存在内存里（还没 persist）的运行。
  const fresh = store.createRun({
    prompt: '刚刚开始的任务', mode: 'broadcast', harnessIds: ['a'], cwd: os.tmpdir(),
  });
  const history = store.historyRuns();
  assert.ok(history.runs.some((run) => run.id === fresh.id), '内存里的新运行要出现在历史里');
  assert.equal(history.runs.length, 4);
});

test('C03/P-310 统计说明里写明覆盖范围，而不是假装数据完整', (t) => {
  const dir = tempDir(t);
  const { make } = storeAt(t, dir);
  const store = make({ maxRuns: 60 });
  seedRuns(store, 5);

  const history = store.historyRuns();
  const stats = buildStats(history.runs, {
    days: 0,
    coverage: { retentionRuns: 60, scanned: history.runs.length, degraded: history.degraded },
  });
  assert.equal(stats.source.scanned, 5);
  assert.equal(stats.source.retentionRuns, 60);
  assert.equal(stats.source.degraded, false);
  assert.match(stats.source.note, /保留上限 60/);
  assert.match(stats.source.note, /本次读到 5 条/);
  assert.doesNotMatch(stats.source.note, /最多 40 条/, '不能再写死 40');
});

test('C03/P-310 历史读不出来时降级成内存快照，并在说明里承认', (t) => {
  const dir = tempDir(t);
  const { make } = storeAt(t, dir);
  const store = make({ maxRuns: 10 });
  seedRuns(store, 3);

  // 直接让读盘失败：比伪造磁盘损坏更贴近真实故障（权限、IO 错误都会走到这里），
  // 也不会因为 storage 内部的容错分支把异常吞掉而测出一个假绿。
  store.storage.load = () => {
    throw new Error('磁盘读不出来');
  };

  const history = store.historyRuns();
  assert.equal(history.degraded, true);
  assert.equal(history.runs.length, 3, '降级时退回内存里的那几条');
  const stats = buildStats(history.runs, {
    days: 0,
    coverage: { retentionRuns: 10, scanned: history.runs.length, degraded: true },
  });
  assert.match(stats.source.note, /读取失败/);
});

/* ── P-308 MCP 项目边界 ─────────────────────────────────── */

test('C03/P-308 只给 runId 不给 projectId：属于项目的运行必须拒绝', () => {
  const scope = checkWorkspaceScope({ run: { projectId: 'prj_abcdefgh' }, projectId: '' });
  assert.equal(scope.ok, false);
  assert.equal(scope.code, 'project_scope_required');
});

test('C03/P-308 项目不匹配、格式错误分别给出不同原因', () => {
  assert.equal(
    checkWorkspaceScope({ run: { projectId: 'prj_abcdefgh' }, projectId: 'prj_zzzzzzzz' }).code,
    'project_mismatch',
  );
  assert.equal(
    checkWorkspaceScope({ run: { projectId: '' }, projectId: '../etc' }).code,
    'project_id_invalid',
  );
});

test('C03/P-308 不属于任何项目的运行照旧可读，匹配的项目也可读', () => {
  assert.equal(checkWorkspaceScope({ run: { projectId: '' }, projectId: '' }).ok, true);
  assert.equal(
    checkWorkspaceScope({ run: { projectId: 'prj_abcdefgh' }, projectId: 'prj_abcdefgh' }).ok,
    true,
  );
});
