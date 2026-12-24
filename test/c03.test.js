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

import { Store } from '../src/store.js';
import { ConfigStore } from '../src/config.js';
import { buildStats } from '../src/stats.js';
import { checkWorkspaceScope, resolveScopedRun } from '../src/mcp.js';

function tempDir(t, prefix = 'icolink-c03-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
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
    prompt: '刚刚开始的任务',
    mode: 'broadcast',
    harnessIds: ['a'],
    cwd: os.tmpdir(),
  });
  const history = store.historyRuns();
  assert.ok(
    history.runs.some((run) => run.id === fresh.id),
    '内存里的新运行要出现在历史里',
  );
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
  assert.equal(stats.source.code, 'stats_source_coverage');
  assert.deepEqual(stats.source.params, { retentionRuns: 60, scanned: 5, selected: 5 });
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
  assert.equal(history.reasonCode, 'history_read_failed');
  assert.equal(history.runs.length, 3, '降级时退回内存里的那几条');
  const stats = buildStats(history.runs, {
    days: 0,
    coverage: { retentionRuns: 10, scanned: history.runs.length, degraded: true },
  });
  assert.equal(stats.source.code, 'stats_source_degraded');
  assert.equal(stats.source.params.reason, '读取失败');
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

test('C03/P-301 调小保留条数不能删掉运行中的记录，磁盘与索引一起收', (t) => {
  const dir = tempDir(t);
  const { make } = storeAt(t, dir);
  const store = make({ maxRuns: 10 });
  seedRuns(store, 10);

  const live = store.createRun({
    prompt: '正在跑的任务',
    mode: 'broadcast',
    harnessIds: ['a'],
    cwd: os.tmpdir(),
  });
  store.updateRun(live.id, { state: 'RUNNING' });
  // 故意让它成为最老的一条：按 createdAt 裁的话它第一个被删。
  store.get(live.id).createdAt = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  store.persist();

  const result = store.setRetention({ maxRuns: 4 });
  assert.ok(store.get(live.id), '运行中的记录不能被裁掉');
  assert.ok(fs.existsSync(path.join(dir, 'runs', `${live.id}.json`)), '磁盘上的文件也不能少');
  assert.equal(store.list(20).length, 4);
  assert.equal(fs.readdirSync(path.join(dir, 'runs')).length, 4, '磁盘要跟内存一起收');
  assert.ok(result.removed.length >= 1);

  const reloaded = make({ maxRuns: 4 });
  assert.ok(reloaded.get(live.id), '重启后运行中的记录仍在');
  assert.equal(reloaded.list(20).length, 4, '被清理的旧记录不能从索引里复活');
});

test('C03/P-308 MCP 其他入口同样守项目边界，省略 runId 也只落到无项目运行', () => {
  const projectRun = {
    id: 'run_proj0001',
    projectId: 'prj_abcdefgh',
    state: 'COMPLETED',
    steps: [],
  };
  const plainRun = {
    id: 'run_plain0001',
    projectId: '',
    state: 'COMPLETED',
    steps: [],
  };
  const map = new Map([
    [projectRun.id, projectRun],
    [plainRun.id, plainRun],
  ]);
  const core = {
    store: {
      get: (id) => map.get(id) || null,
      list: () => [
        { id: projectRun.id, projectId: projectRun.projectId, createdAt: '2026-12-08T02:00:00Z' },
        { id: plainRun.id, projectId: '', createdAt: '2026-12-08T01:00:00Z' },
      ],
    },
  };

  // get_run / board_read / decide_budget 共用这一个入口：只给 runId 时必须拒绝。
  assert.match(resolveScopedRun(core, { runId: projectRun.id }).error, /projectId/);
  assert.equal(
    resolveScopedRun(core, {
      runId: projectRun.id,
      projectId: 'prj_abcdefgh',
    }).run,
    projectRun,
  );
  assert.match(
    resolveScopedRun(core, { runId: projectRun.id, projectId: 'prj_zzzzzzzz' }).error,
    /不属于该项目/,
  );
  assert.equal(resolveScopedRun(core, { runId: plainRun.id }).run, plainRun);

  // 非字符串不能被当成「没给」：那会让 123 这类值静默退化成无项目访问。
  assert.match(resolveScopedRun(core, { runId: plainRun.id, projectId: 123 }).error, /字符串/);
  assert.match(resolveScopedRun(core, { runId: 0, latest: true }).error, /运行 id/);
  assert.equal(checkWorkspaceScope({ run: plainRun, projectId: 123 }).code, 'project_id_invalid');

  // 省略 runId 时的兜底：不声明项目只能选「无项目」的运行。
  assert.equal(resolveScopedRun(core, { latest: true }).run, plainRun);
  assert.equal(resolveScopedRun(core, { projectId: 'prj_abcdefgh', latest: true }).run, projectRun);
  assert.match(resolveScopedRun(core, { runId: 'run_missing' }).error, /找不到/);
});

test('C03/P-301 活跃运行多于保留上限时，列表与重启都不能丢', (t) => {
  const dir = tempDir(t);
  const { make } = storeAt(t, dir);
  const store = make({ maxRuns: 2 });
  const active = [];
  for (let index = 0; index < 3; index += 1) {
    const run = store.createRun({
      prompt: `并发 ${index + 1}`,
      mode: 'broadcast',
      harnessIds: ['a'],
      cwd: os.tmpdir(),
    });
    store.updateRun(run.id, { state: 'RUNNING' });
    active.push(run.id);
  }
  store.persist();

  // 保留上限 2、并发 3：正在跑的三条必须都可见，不能被 list 的上限夹掉。
  assert.equal(store.list(40).length, 3, '活跃记录不能被保留上限隐藏');
  const reloaded = make({ maxRuns: 2 });
  assert.equal(reloaded.list(40).length, 3, '重启后也要全部加载');
  for (const id of active) assert.ok(reloaded.get(id), `${id} 不能被加载阶段丢掉`);
  assert.equal(fs.readdirSync(path.join(dir, 'runs')).length, 3, '磁盘文件也不能被当孤儿裁掉');
});

test('C03/P-301 删除失败时保留内存与索引，不为凑数多删下一条', (t) => {
  const dir = tempDir(t);
  const { make, file } = storeAt(t, dir);
  const store = make({ maxRuns: 10 });
  seedRuns(store, 6);
  const before = [...store.runs.keys()];

  // 模拟 Windows 文件被占用：removeRun 返回 false；prune 也删不掉第一条。
  store.storage.removeRun = () => false;
  store.storage.prune = ({ entries }) => ({
    removed: [],
    failed: entries.slice(0, 1).map((entry) => entry.id),
  });

  const result = store.setRetention({ maxRuns: 4 });
  assert.deepEqual(result.removed, [], '删不掉就不能报告「已删除」');
  assert.equal(store.runs.size, 6, '删除失败时不能把内存记录删掉');
  assert.match(store.lastPersistError || '', /删不掉/);

  const index = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(index.runs.length, 6, '失败的那条与其余记录都要留在索引里，等下次重试');
  assert.ok(before.every((id) => index.runs.some((item) => item.id === id)));
});

test('C03/P-310 坏记录与非法索引 id 不让启动或统计崩掉', (t) => {
  const dir = tempDir(t);
  const { make, file } = storeAt(t, dir);
  const store = make({ maxRuns: 40 });
  const [keep] = seedRuns(store, 1);
  const broken = store.createRun({
    prompt: '坏记录',
    mode: 'broadcast',
    harnessIds: ['a'],
    cwd: os.tmpdir(),
  });
  store.updateRun(broken.id, { state: 'COMPLETED', outcome: 'ok' });
  store.persist();

  // 1) 记录里的 id 非法（文件还在，条目认不出来）——不能被当成可用记录。
  const brokenFile = store.recordPath(broken.id);
  const brokenData = JSON.parse(fs.readFileSync(brokenFile, 'utf8'));
  brokenData.id = `run_${'x'.repeat(70)}`;
  fs.writeFileSync(brokenFile, JSON.stringify(brokenData));

  // 2) 索引里塞一条非法 id——runPath 会抛错，不能拖垮启动。
  const index = JSON.parse(fs.readFileSync(file, 'utf8'));
  index.runs.push({ id: '../../evil', createdAt: new Date().toISOString() });
  fs.writeFileSync(file, JSON.stringify(index));

  const reloaded = make({ maxRuns: 40 });
  assert.ok(reloaded.get(keep), '合法记录仍要加载');
  assert.equal(reloaded.get(broken.id), null, '坏记录被跳过，而不是把整个 Store 打崩');
  const history = reloaded.historyRuns();
  assert.equal(history.degraded, true);
  assert.match(history.reason, /丢失|损坏/);
});

test('C03/P-310 索引无法识别时，统计必须标降级而不是报「0 条完整数据」', (t) => {
  const dir = tempDir(t);
  const { make, file } = storeAt(t, dir);
  fs.writeFileSync(file, JSON.stringify({ schema: 99, runs: [] }));

  const store = make({ maxRuns: 40 });
  const history = store.historyRuns();
  assert.equal(history.degraded, true);
  assert.match(history.reason, /索引/);
  assert.deepEqual(history.runs, []);
});

test('C03/P-301 统计与列表都按活跃优先：较新的终态不能把运行中的挤出去', (t) => {
  const dir = tempDir(t);
  const { make } = storeAt(t, dir);
  const store = make({ maxRuns: 2 });

  for (let index = 0; index < 3; index += 1) {
    const done = store.createRun({
      prompt: `完成 ${index + 1}`,
      mode: 'broadcast',
      harnessIds: ['a'],
      cwd: os.tmpdir(),
    });
    store.finishRun(done.id, 'COMPLETED', '完成', 'ok');
    // 让终态记录比活跃记录更新。
    done.createdAt = new Date(Date.now() + (index + 1) * 1000).toISOString();
  }
  const active = [];
  for (let index = 0; index < 2; index += 1) {
    const run = store.createRun({
      prompt: `运行 ${index + 1}`,
      mode: 'broadcast',
      harnessIds: ['a'],
      cwd: os.tmpdir(),
    });
    store.updateRun(run.id, { state: 'RUNNING' });
    run.createdAt = new Date(Date.now() - (index + 1) * 1000).toISOString();
    active.push(run.id);
  }

  const history = store.historyRuns();
  assert.equal(history.runs.length, 2);
  assert.deepEqual(
    new Set(history.runs.map((run) => run.id)),
    new Set(active),
    'cap 只按 createdAt 切会把活跃运行挤出统计',
  );
  assert.equal(store.list(2).length, 2);
  assert.ok(store.list(2).every((run) => active.includes(run.id)));
});

test('C03/P-301 一条删不掉不会让保留策略整体停摆，也不为补缺口多删', (t) => {
  const dir = tempDir(t);
  const { make } = storeAt(t, dir);
  const store = make({ maxRuns: 10 });
  seedRuns(store, 5);
  // 先按 10 条存下 5 条，再模拟用户把上限调到 2（内存里仍保留 5 条候选）。
  store.storage.maxRuns = 2;
  const entries = [...store.runs.values()].map((run) => ({ id: run.id, createdAt: run.createdAt }));
  const oldestEntry = [...entries].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))[0];
  // 保证它排在最前：同一毫秒创建的记录排序不稳定，失败项可能轮不到。
  oldestEntry.createdAt = new Date(0).toISOString();
  const oldest = oldestEntry.id;
  const runsDir = path.join(dir, 'runs');

  // 注入删除失败：只让最老的那条删不掉。生产用 rmSync，这里不需要真的占用文件。
  const failOldest = (file) => {
    if (path.basename(file) === `${oldest}.json`) throw new Error('文件被占用');
    fs.rmSync(file, { force: true });
  };
  const first = store.storage.prune({ entries, remove: failOldest });
  assert.deepEqual(first.failed, [oldest]);
  assert.equal(first.removed.length, 2, '删不掉的计入豁免额度，不为补缺口多删');
  assert.equal(fs.readdirSync(runsDir).length, 3, '1 条失败 + 2 条保留额度');

  const second = store.storage.prune({ entries, remove: failOldest });
  assert.deepEqual(second.removed, [], '第二次不能继续删');
  assert.equal(fs.readdirSync(runsDir).length, 3);
});
