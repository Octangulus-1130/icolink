/**
 * P-301：会话存储重构。
 *
 * 这一组测试盯的不是「能不能存下来」（旧版就能），而是四件旧版做不到的事：
 *
 *   1. 迁移：用户已有的 sessions.json 必须能无损打开，并且留一份可回退的备份；
 *   2. 写入范围：改一条运行只写那一条，不再把 40 条一起重写；
 *   3. 保留策略：条数与字节两个维度都能裁，但正在跑的不许删；
 *   4. 关系：步骤 → 任务、产物 → 步骤 的外键能查，也能自检。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Store } from '../src/store.js';
import { buildArtifactIndex, relationProblems } from '../src/storage/records.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-p301-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function makeRun(store, extra = {}) {
  return store.createRun({
    prompt: '做点事',
    mode: 'broadcast',
    harnessIds: ['a'],
    cwd: os.tmpdir(),
    ...extra,
  });
}

function runFiles(dir) {
  const runsDir = path.join(dir, 'runs');
  return fs.existsSync(runsDir) ? fs.readdirSync(runsDir) : [];
}

test('P-301 v1 的 sessions.json 能迁移，并留下可回退的备份', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'sessions.json');
  const legacy = {
    version: 1,
    runs: [
      {
        id: 'run_legacy0001',
        prompt: '旧记录里的任务',
        mode: 'relay',
        cwd: dir,
        harnessIds: ['a'],
        state: 'COMPLETED',
        outcome: 'ok',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:10.000Z',
        steps: [{ id: 'stp_legacy0001', harnessId: 'a', name: '甲', state: 'COMPLETED', output: '旧产出' }],
      },
    ],
  };
  fs.writeFileSync(file, JSON.stringify(legacy), 'utf8');

  const store = new Store(file);
  const run = store.get('run_legacy0001');
  assert.ok(run, '迁移后必须能读到旧运行');
  assert.equal(run.steps.length, 1);
  assert.equal(run.steps[0].output, '旧产出');
  assert.equal(store.archivedLegacy, `${file}.v1.bak`, '旧文件要整份改名备份，不能删');
  assert.ok(fs.existsSync(`${file}.v1.bak`));

  const index = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(index.schema, 2, '索引要标成新格式');
  assert.equal(index.runs.length, 1);
  assert.equal(index.runs[0].id, 'run_legacy0001');
  assert.equal(index.runs[0].stepCount, 1);
  assert.equal('steps' in index.runs[0], false, '索引里不重复存步骤');

  const record = JSON.parse(fs.readFileSync(store.recordPath('run_legacy0001'), 'utf8'));
  assert.equal(record.schema, 2);
  assert.equal(record.steps[0].output, '旧产出');

  // 再开一次不应重复迁移（备份不会被再次覆盖成新文件）
  const again = new Store(file);
  assert.equal(again.archivedLegacy, '');
  assert.ok(again.get('run_legacy0001'));
});

test('P-301 改一条运行只写那一条，别的记录不动', (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const first = makeRun(store);
  const second = makeRun(store);
  store.persist();

  const firstPath = store.recordPath(first.id);
  const before = fs.statSync(firstPath).mtimeMs;

  store.updateRun(second.id, { note: '只改第二条' });
  store.persist();

  assert.equal(fs.statSync(firstPath).mtimeMs, before, '没变的那条不该被重写');
  const record = JSON.parse(fs.readFileSync(store.recordPath(second.id), 'utf8'));
  assert.equal(record.note, '只改第二条');
});

test('P-301 索引丢了能从 runs 目录自愈，坏掉的单条不连累其他', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'sessions.json');
  const store = new Store(file);
  const alive = makeRun(store);
  const broken = makeRun(store);
  store.persist();

  // 手工弄坏一份、删掉索引：模拟拷贝到一半 / 磁盘错误
  fs.writeFileSync(store.recordPath(broken.id), '{ 这不是 JSON', 'utf8');
  fs.rmSync(file);

  const reloaded = new Store(file);
  assert.ok(reloaded.get(alive.id), '好的那条要能读回来');
  assert.equal(reloaded.get(broken.id), null, '坏掉的跳过，不冒充成功');
  // 自愈后索引要重新写出来，否则下次启动还是得扫
  const index = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(index.schema, 2);
  assert.deepEqual(
    index.runs.map((item) => item.id),
    [alive.id],
  );
});

test('P-301 索引里有条目但文件不在时，不把空记录塞给界面', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'sessions.json');
  const store = new Store(file);
  const kept = makeRun(store);
  const dropped = makeRun(store);
  store.persist();

  fs.rmSync(store.recordPath(dropped.id));

  const reloaded = new Store(file);
  assert.ok(reloaded.get(kept.id));
  assert.equal(reloaded.get(dropped.id), null);
  const index = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(
    index.runs.map((item) => item.id),
    [kept.id],
    '索引要按实际存在的文件重建',
  );
});

test('P-301 条数上限只裁终态记录，正在跑的一条都不许删', (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'), { maxRuns: 2 });
  const oldest = makeRun(store);
  store.finishRun(oldest.id, 'COMPLETED', '完成', 'ok');
  const middle = makeRun(store);
  store.finishRun(middle.id, 'COMPLETED', '完成', 'ok');
  const active = makeRun(store); // 保持 PENDING，等同「正在跑」

  store.persist();

  assert.equal(store.get(oldest.id), null, '最旧的终态记录该被裁掉');
  assert.ok(store.get(middle.id));
  assert.ok(store.get(active.id), '非终态记录不能被保留策略删掉');
  assert.ok(fs.existsSync(store.recordPath(active.id)));
});

test('P-301 字节上限也能裁，且不会因为单条超标而卡住', (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'), { maxRuns: 40, maxBytes: 6_000 });
  const first = makeRun(store);
  const step = store.addStep(first.id, { harnessId: 'a', name: '甲' });
  store.updateStep(first.id, step.id, { output: 'x'.repeat(6000) });
  store.finishRun(first.id, 'COMPLETED', '完成', 'ok');
  store.persist();

  const second = makeRun(store);
  store.finishRun(second.id, 'COMPLETED', '完成', 'ok');
  store.persist();

  // 第一条约 6 KB，加上第二条就超过 6 KB，最旧的先走。
  assert.equal(store.get(first.id), null);
  assert.ok(store.get(second.id));
  assert.ok(store.storage.totalBytes() >= 0);
});

test('P-301 产物索引把文件连回任务与步骤', (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const run = makeRun(store, { mode: 'lead' });
  store.updateRun(run.id, {
    graph: {
      tasks: [
        {
          id: 't1',
          title: '实现登录',
          status: 'COMPLETED',
          assignedHarness: 'a',
          artifacts: ['src/login.js', 'out/login.md'],
          artifactsShared: [{ path: 'out/login.md', owner: 't0' }],
        },
      ],
    },
  });
  const step = store.addStep(run.id, { harnessId: 'a', name: '甲', taskId: 't1' });
  store.updateStep(run.id, step.id, { state: 'RUNNING' });
  store.updateStep(run.id, step.id, { state: 'COMPLETED' });

  const artifacts = store.artifactsOf(run.id);
  assert.equal(artifacts.length, 2);
  const login = artifacts.find((item) => item.path === 'src/login.js');
  assert.equal(login.taskId, 't1');
  assert.equal(login.stepId, step.id, '产物要能指回执行它的那一步');
  assert.equal(login.harnessId, 'a');
  assert.equal(login.shared, false);

  const shared = artifacts.find((item) => item.path === 'out/login.md');
  assert.equal(shared.shared, true);
  assert.equal(shared.claimedBy, 't0');

  assert.deepEqual(store.relationIssues(run.id), [], '这条记录的外键是完整的');

  // 落盘里也要有这份索引：读的人不必自己从 graph 反推。
  store.persist();
  const record = JSON.parse(fs.readFileSync(store.recordPath(run.id), 'utf8'));
  assert.equal(record.artifacts.length, 2);
  assert.equal(record.artifacts[0].stepId, step.id);
});

test('P-301 外键自检查得出悬挂的任务引用', () => {
  const run = {
    id: 'run_x',
    graph: { tasks: [{ id: 't1', artifacts: ['a.md'] }] },
    steps: [{ id: 'stp_1', taskId: 't2' }],
  };
  const problems = relationProblems(run);
  assert.equal(problems.length, 1);
  assert.equal(problems[0].kind, 'step_task_missing');
  assert.equal(problems[0].taskId, 't2');

  const index = buildArtifactIndex(run);
  assert.equal(index[0].stepId, '', '没有对应步骤时留空，不编一个');
});

test('P-301 落盘不留临时文件', (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  makeRun(store);
  store.persist();
  const names = runFiles(dir);
  assert.ok(names.length > 0);
  assert.deepEqual(
    names.filter((name) => name.endsWith('.tmp')),
    [],
  );
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')),
    [],
  );
});

/* ── 审查发现的回归点（B1 / M1 / M8）────────────────────── */

test('P-301 认不出的索引不会被当成 v1 记录回写（数据不能被洗成空壳）', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'sessions.json');
  const store = new Store(file);
  const run = makeRun(store);
  const step = store.addStep(run.id, { harnessId: 'a', name: '甲' });
  store.updateStep(run.id, step.id, { output: '重要产出' });
  store.persist();

  // 模拟「降级运行留下了 schema: 3 的索引」：按记录回写会把 steps 洗掉。
  const index = JSON.parse(fs.readFileSync(file, 'utf8'));
  index.schema = 3;
  fs.writeFileSync(file, JSON.stringify(index), 'utf8');

  const reloaded = new Store(file);
  const kept = reloaded.get(run.id);
  assert.ok(kept, '记录文件还在，就该读出来');
  assert.equal(kept.steps.length, 1);
  assert.equal(kept.steps[0].output, '重要产出', '输出不能被索引回写覆盖掉');
  assert.equal(reloaded.archivedLegacy, '', '认不出的索引不该被改名归档');
});

test('P-301 索引认不出且没有任何记录文件时，一个字节都不动', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'sessions.json');
  const unknown = { schema: 9, runs: [{ id: 'run_future0001', state: 'COMPLETED' }] };
  fs.writeFileSync(file, JSON.stringify(unknown), 'utf8');

  const store = new Store(file);
  assert.equal(store.list().length, 0, '读不出记录就如实为空');
  assert.equal(store.storeUnsupported, true);
  assert.equal(store.archivedLegacy, '', '不能把还不认识的索引改名走');
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after.schema, 9, '原文件必须原样保留');
});

test('P-301 同状态二次收尾：outcome 与 note 也要落盘', (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const run = makeRun(store);
  store.finishRun(run.id, 'COMPLETED', '第一次', 'ok');
  store.persist();
  store.finishRun(run.id, 'COMPLETED', '第二次', 'partial');
  store.persist();

  const record = JSON.parse(fs.readFileSync(store.recordPath(run.id), 'utf8'));
  assert.equal(record.outcome, 'partial', '内存已降级，磁盘不能还写着 ok');
  assert.equal(record.note, '第二次');
});

test('P-301 只在共享列表里的文件也要进产物索引', () => {
  const run = {
    id: 'run_y',
    graph: {
      tasks: [
        {
          id: 't1',
          assignedHarness: 'a',
          artifacts: ['a.md', 'b.md'],
          // 第 3 个文件只出现在共享列表：按并集遍历才不会漏掉
          artifactsShared: [{ path: 'c.md', owner: 't0' }],
        },
      ],
    },
    steps: [],
  };
  const files = buildArtifactIndex(run).map((item) => item.path);
  assert.deepEqual(files.sort(), ['a.md', 'b.md', 'c.md']);
  const shared = buildArtifactIndex(run).find((item) => item.path === 'c.md');
  assert.equal(shared.shared, true);
  assert.equal(shared.claimedBy, 't0');
});

test('P-301 裁剪不碰「本进程启动后别的进程新建」的记录', (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'), { maxRuns: 1 });
  const mine = makeRun(store);
  store.finishRun(mine.id, 'COMPLETED', '完成', 'ok');
  store.persist();

  // 模拟隔壁进程在我启动之后写了一份记录：不在我的内存里，也没有索引条目。
  const other = {
    schema: 2,
    id: 'run_otherProc01',
    prompt: '别人的任务',
    state: 'RUNNING',
    createdAt: new Date().toISOString(),
    steps: [],
  };
  fs.writeFileSync(store.recordPath(other.id), JSON.stringify(other), 'utf8');

  store.persist();

  assert.ok(fs.existsSync(store.recordPath(other.id)), '隔壁进程正在跑的记录不能被我的裁剪删掉');
});

test('P-301 旧程序回写的空壳 v1 不能覆盖已有记录（本次事故回归）', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'sessions.json');
  const store = new Store(file);
  const run = makeRun(store);
  const step = store.addStep(run.id, { harnessId: 'a', name: '甲' });
  store.updateStep(run.id, step.id, { output: '重要产出' });
  store.persist();

  // 复刻事故现场：1.0.0-beta.2 读不懂新索引，按 v1 整份写回，prompt 与步骤全空。
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      runs: [{ id: run.id, prompt: '', mode: 'broadcast', harnessIds: ['a'], steps: [] }],
    }),
    'utf8',
  );

  const reloaded = new Store(file);
  const kept = reloaded.get(run.id);
  assert.ok(kept, '记录文件还在，就必须读出来');
  assert.equal(kept.steps.length, 1, '空壳不能把步骤洗掉');
  assert.equal(kept.steps[0].output, '重要产出');
  assert.equal(kept.prompt, '做点事', '空 prompt 不能覆盖真 prompt');

  const index = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(index.schema, 2);
  assert.equal(index.runs[0].stepCount, 1, '索引要按真实记录重建');
});

test('P-301 同一个文件被两个任务记录时，产物索引只保留一行并标共享', () => {
  const run = {
    id: 'run_dup',
    graph: {
      tasks: [
        { id: 't1', assignedHarness: 'a', artifacts: ['out/a.md'] },
        { id: 't2', assignedHarness: 'b', artifacts: ['out/a.md'] },
      ],
    },
    steps: [],
  };
  const list = buildArtifactIndex(run);
  assert.equal(list.length, 1, '一份文件只该有一行');
  assert.equal(list[0].taskId, 't1', '保留第一个产出者');
  assert.equal(list[0].shared, true);
  assert.equal(list[0].claimedBy, 't1');
});
