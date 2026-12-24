/**
 * P-309：多项目管理。
 *
 * 重点不在「能不能建一个项目」，而在三条边界：
 *
 *   1. 项目只能收窄全局工作区，不能靠建项目绕过白名单；
 *   2. 归档不是删除——历史仍可读，只是不再接新运行；
 *   3. 项目归属要跟着运行记录走，重启后仍然能按项目筛出历史。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_PROJECT_ID, ProjectStore, sanitizeProject } from '../src/projects.js';
import { Store, publicRun } from '../src/store.js';
import { toIndexEntry } from '../src/storage/records.js';

function tempDir(t, prefix = 'icolink-project-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function makeStore(t, globalRoots) {
  const dir = tempDir(t);
  const store = new ProjectStore(path.join(dir, 'projects.json'), { globalRoots: () => globalRoots });
  return { dir, store };
}

test('P-309 创建项目：cwd 与文件范围必须落在全局根内', (t) => {
  const base = tempDir(t);
  const work = path.join(base, 'work');
  fs.mkdirSync(work);
  const { store } = makeStore(t, [base]);
  const result = store.create(
    {
      name: '公司仓库',
      cwd: work,
      allowedRoots: [work],
      defaultHarnessIds: ['codex', 'claude'],
      defaultMode: 'lead',
    },
    { globalRoots: [base] },
  );

  assert.equal(result.ok, true);
  assert.match(result.project.id, /^prj_[a-z0-9]{8,20}$/);
  assert.equal(result.project.cwd, work);
  assert.deepEqual(result.project.allowedRoots, [work]);
  assert.deepEqual(result.project.defaultHarnessIds, ['codex', 'claude']);
  assert.equal(result.project.defaultMode, 'lead');
  assert.equal(result.project.archivedAt, null);
});

test('P-309 项目不能扩大全局授权：根或 cwd 越界都要拒绝', (t) => {
  const base = tempDir(t);
  const outside = tempDir(t, 'icolink-project-outside-');
  const work = path.join(base, 'work');
  fs.mkdirSync(work);

  const { store } = makeStore(t, [base]);
  const badCwd = store.create(
    { name: '越界目录', cwd: outside, allowedRoots: [outside] },
    { globalRoots: [base] },
  );
  assert.equal(badCwd.ok, false);
  assert.equal(badCwd.code, 'project_cwd_forbidden');

  const badRoot = store.create(
    { name: '越界根', cwd: work, allowedRoots: [outside] },
    { globalRoots: [base] },
  );
  assert.equal(badRoot.ok, false);
  assert.equal(badRoot.code, 'project_root_forbidden');

  // cwd 在全局内、但不在项目自己的文件范围里：项目边界从第一刻就是假的。
  const other = path.join(base, 'other');
  fs.mkdirSync(other);
  const outsideRoots = store.create(
    { name: '范围不含 cwd', cwd: work, allowedRoots: [other] },
    { globalRoots: [base] },
  );
  assert.equal(outsideRoots.ok, false);
  assert.equal(outsideRoots.code, 'project_cwd_outside_roots');
});

test('P-309 默认项目与归档：归档后不再出现在列表，但历史仍可查', (t) => {
  const base = tempDir(t);
  const { store } = makeStore(t, [base]);
  const created = store.ensureDefault();
  assert.equal(created.id, DEFAULT_PROJECT_ID);
  assert.equal(store.list().length, 1);

  const result = store.create({ name: '副项目', cwd: base, allowedRoots: [base] }, { globalRoots: [base] });
  assert.equal(result.ok, true);
  const archived = store.archive(result.project.id, true);
  assert.ok(archived.archivedAt);
  assert.deepEqual(
    store.list().map((p) => p.id),
    [DEFAULT_PROJECT_ID],
  );
  assert.equal(store.list({ includeArchived: true }).length, 2);
  assert.ok(store.get(result.project.id), '归档不等于删除，按 id 仍要能取到');

  const restored = store.archive(result.project.id, false);
  assert.equal(restored.archivedAt, null);
  assert.equal(store.list().length, 2);
});

test('P-309 项目配置落盘后能读回；坏文件留备份', (t) => {
  const base = tempDir(t);
  const { dir, store } = makeStore(t, [base]);
  store.create({ name: '落盘测试', cwd: base, allowedRoots: [base] }, { globalRoots: [base] });
  const file = path.join(dir, 'projects.json');
  assert.ok(fs.existsSync(file));

  const again = new ProjectStore(file, { globalRoots: () => [base] });
  const loaded = again.load();
  assert.equal(loaded.repaired, false);
  assert.equal(loaded.projects.length, 1);
  assert.equal(loaded.projects[0].name, '落盘测试');

  fs.writeFileSync(file, '{ 坏掉的 JSON', 'utf8');
  const broken = new ProjectStore(file, { globalRoots: () => [base] });
  assert.deepEqual(broken.load().projects, []);
  const backups = fs.readdirSync(dir).filter((name) => name.includes('.corrupt-'));
  assert.equal(backups.length, 1);
});

test('P-309 全局根变化后，项目只收窄、不回退扩大授权', (t) => {
  const base = tempDir(t);
  const sub = path.join(base, 'sub');
  fs.mkdirSync(sub);
  const outside = tempDir(t, 'icolink-project-outside-');
  const { store } = makeStore(t, [base, sub]);
  const created = store.create({ name: '收窄', cwd: sub, allowedRoots: [sub] }, { globalRoots: [base, sub] });
  assert.equal(created.ok, true);
  assert.deepEqual(store.rootsFor(created.project, [base, sub]), [sub]);
  // base 仍然是全局根时，sub 仍在授权范围内——项目继续用它是对的。
  assert.deepEqual(store.rootsFor(created.project, [base]), [sub]);
  // 全局根里已经没有覆盖 sub 的目录：项目不能再退回「全部全局根」，
  // 只能返回空，让上层明确报「项目范围失效」。
  assert.deepEqual(store.rootsFor(created.project, [outside]), []);
});

test('P-309 非默认项目范围为空时失败关闭，默认项目才沿用全局', (t) => {
  const base = tempDir(t);
  const sub = path.join(base, 'sub');
  fs.mkdirSync(sub);
  const { store } = makeStore(t, [base]);
  const project = store.create(
    { name: '收窄', cwd: sub, allowedRoots: [sub] },
    { globalRoots: [base] },
  ).project;

  // 模拟配置被改坏 / 旧版本写成空数组：非默认项目不能因此获得全部全局根。
  assert.deepEqual(store.rootsFor({ ...project, allowedRoots: [] }, [base]), []);
  assert.deepEqual(store.rootsFor({ id: DEFAULT_PROJECT_ID, allowedRoots: [] }, [base]), [base]);

  // 清空文件范围的更新也要落回工作目录，而不是变成「全部」。
  const updated = store.update(project.id, { allowedRoots: [] }, { globalRoots: [base] });
  assert.equal(updated.ok, true);
  assert.deepEqual(updated.project.allowedRoots, [sub]);
});

test('P-309 项目根在运行期被换成链接时失败关闭', (t) => {
  const base = tempDir(t);
  const outside = tempDir(t, 'icolink-project-outside-');
  const sub = path.join(base, 'proj');
  fs.mkdirSync(sub);
  const { store } = makeStore(t, [base, outside]);
  const project = store.create(
    { name: '链接测试', cwd: sub, allowedRoots: [sub] },
    {
      globalRoots: [base, outside],
    },
  ).project;

  // 把项目根换成指向 outside 的链接。全局根同时包含 outside，若不比对
  // realpath 是否还是原目录，链接目标就会被当成授权目录。
  try {
    fs.renameSync(sub, `${sub}-real`);
    fs.symlinkSync(outside, sub, 'junction');
  } catch {
    t.skip('当前环境不允许创建目录链接');
    return;
  }
  assert.deepEqual(store.rootsFor(project, [base, outside]), []);
});

test('P-309 形状不对的项目记录被丢弃', () => {
  assert.equal(sanitizeProject({ id: 'bad', name: 'x' }), null);
  assert.equal(sanitizeProject({ id: DEFAULT_PROJECT_ID, name: '' }), null);
  const ok = sanitizeProject({
    id: DEFAULT_PROJECT_ID,
    name: '  正常项目  ',
    cwd: 'relative',
    allowedRoots: ['relative', 1],
    defaultMode: 'unknown',
    createdAt: '2026-12-01T00:00:00.000Z',
  });
  assert.equal(ok.name, '正常项目');
  assert.equal(ok.cwd, '', '相对路径不能当项目目录');
  assert.deepEqual(ok.allowedRoots, []);
  assert.equal(ok.defaultMode, 'broadcast');
});

test('P-309 运行记录保留项目归属：内存快照、索引与重启后都一致', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'sessions.json');
  const store = new Store(file);
  const run = store.createRun({
    prompt: '项目内的任务',
    mode: 'broadcast',
    projectId: 'prj_ab12cd34',
    harnessIds: ['a'],
    cwd: dir,
  });
  assert.equal(publicRun(run).projectId, 'prj_ab12cd34');
  assert.equal(toIndexEntry(run).projectId, 'prj_ab12cd34');
  store.persist();

  const again = new Store(file);
  const loaded = again.get(run.id);
  assert.ok(loaded, '重启后要能读到运行');
  assert.equal(loaded.projectId, 'prj_ab12cd34');
  assert.equal(toIndexEntry(loaded).projectId, 'prj_ab12cd34');
});
