/* 跨项目共享（A-409）。
 *
 * 验收是「项目之间可以协作，但文件、凭据和执行权限不会自动扩散」。所以这组
 * 测试盯的是**边界**而不是「能建一条授权」：
 *   1. 没有默认共享；路径必须在源项目范围内；
 *   2. 授权只给目标项目读，不复制文件、不改 cwd、不带凭据；
 *   3. 撤销立即生效，正在使用它的运行会被取消。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { ProjectStore } from '../src/projects.js';
import { ProjectShareStore } from '../src/projects/shares.js';
import { Orchestrator } from '../src/orchestrator.js';
import { Store } from '../src/store.js';
import { startServer } from '../src/server.js';

function tempDir(t, prefix = 'icolink-share-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 两个项目 A（源）/ B（目标），各自有独立 cwd。 */
function projectPair(t) {
  const base = tempDir(t);
  const alpha = path.join(base, 'alpha');
  const beta = path.join(base, 'beta');
  fs.mkdirSync(path.join(alpha, 'shared'), { recursive: true });
  fs.mkdirSync(beta, { recursive: true });
  fs.writeFileSync(path.join(alpha, 'shared', 'report.md'), '# 上个季度\n数据');
  fs.writeFileSync(path.join(alpha, 'secret.txt'), '源项目内部文件');
  fs.writeFileSync(path.join(beta, 'work.txt'), '目标项目');
  const globalRoots = [alpha, beta];
  const projects = new ProjectStore(path.join(base, 'projects.json'), { globalRoots: () => globalRoots });
  const a = projects.create({ name: 'A 项目', cwd: alpha, allowedRoots: [alpha] }, { globalRoots });
  const b = projects.create({ name: 'B 项目', cwd: beta, allowedRoots: [beta] }, { globalRoots });
  assert.equal(a.ok, true, a.error);
  assert.equal(b.ok, true, b.error);
  const shares = new ProjectShareStore(path.join(base, 'shares.json'), { projects, globalRoots: () => globalRoots });
  return {
    base, alpha, beta, projects, shares, aId: a.project.id, bId: b.project.id,
  };
}

test('A-409 显式授权：源路径解析成真实路径并存下来', (t) => {
  const {
    shares, aId, bId, alpha,
  } = projectPair(t);
  const share = shares.create({ fromProjectId: aId, toProjectId: bId, paths: ['shared/report.md'] });
  assert.match(share.id, /^shr_[a-z0-9]{8,20}$/);
  assert.equal(share.paths.length, 1);
  assert.equal(share.paths[0], path.join(alpha, 'shared', 'report.md'));
  assert.equal(shares.list({ fromProjectId: aId }).length, 1);
  assert.equal(shares.list({ toProjectId: bId }).length, 1);
});

test('A-409 没有默认共享：路径/项目/自身引用都必须显式且合法', (t) => {
  const {
    shares, aId, bId, beta,
  } = projectPair(t);
  assert.throws(() => shares.create({ fromProjectId: aId, toProjectId: bId, paths: [] }), /至少要指定一个共享路径/);
  assert.throws(() => shares.create({ fromProjectId: aId, toProjectId: aId, paths: ['shared/report.md'] }), /不能相同/);
  assert.throws(() => shares.create({ fromProjectId: aId, toProjectId: 'prj_doesnotexist', paths: ['shared/report.md'] }), /目标项目/);
  // 越界：指向源项目之外的文件（存在，但不在源项目根内）。
  const outside = path.join(beta, 'work.txt');
  assert.throws(
    () => shares.create({ fromProjectId: aId, toProjectId: bId, paths: [outside] }),
    /不在源项目的工作区范围内/,
  );
  assert.throws(() => shares.create({ fromProjectId: aId, toProjectId: bId, paths: ['nope.txt'] }), /不存在或不可读/);
});

test('A-409 不共享凭据：记录只有白名单字段，塞进来的密钥被丢弃', (t) => {
  const {
    shares, aId, bId, base, alpha,
  } = projectPair(t);
  const share = shares.create({
    fromProjectId: aId,
    toProjectId: bId,
    paths: ['shared/report.md'],
    note: '给 B 项目看',
    token: 'sk-live-should-not-persist',
    secrets: { API_KEY: 'nope' },
    env: { PATH: '/evil' },
  });
  assert.deepEqual(Object.keys(share).sort(), ['createdAt', 'fromProjectId', 'id', 'note', 'paths', 'schema', 'toProjectId']);
  assert.equal('token' in share, false);
  const raw = fs.readFileSync(path.join(base, 'shares.json'), 'utf8');
  assert.equal(raw.includes('sk-live-should-not-persist'), false);
  assert.equal(raw.includes('API_KEY'), false);
  // 路径本身仍然正常。
  assert.equal(share.paths[0], path.join(alpha, 'shared', 'report.md'));
});

test('A-409 解析 imports：只给被授权的项目，路径变化立即失败', (t) => {
  const {
    shares, projects, aId, bId, j,
  } = projectPair(t);
  const share = shares.create({ fromProjectId: aId, toProjectId: bId, paths: ['shared/report.md'] });
  const resolved = shares.resolveImports([share.id], { projectId: bId });
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].mode, 'read');
  assert.match(resolved[0].fingerprint, /^[0-9a-f]{16}$/);

  // A 项目自己没有被授权：不能拿 B 的授权来读。
  assert.throws(() => shares.resolveImports([share.id], { projectId: aId }), /没有授权给本项目/);
  // 没有项目就不能引用别的项目数据。
  assert.throws(() => shares.resolveImports([share.id], { projectId: '' }), /必须先指定本项目/);
  // 授权之后的文件被删：拒绝，不返回半份数据。
  fs.rmSync(path.join(projects.get(aId).cwd, 'shared', 'report.md'));
  assert.throws(() => shares.resolveImports([share.id], { projectId: bId }), /已不存在/);
});

test('A-409 运行接入：只读引用共享路径，不改 cwd、不带凭据', async (t) => {
  const {
    shares, projects, aId, bId, beta,
  } = projectPair(t);
  const share = shares.create({ fromProjectId: aId, toProjectId: bId, paths: ['shared/report.md'] });
  const store = new Store(path.join(os.tmpdir(), `icolink-share-run-${randomUUID()}.json`));
  t.after(() => {
    try { fs.unlinkSync(store.file || ''); } catch { /* 忽略 */ }
  });
  const harness = { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60_000 };
  const seen = [];
  const orchestrator = new Orchestrator({
    store,
    projects,
    projectShares: shares,
    config: {
      settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: [projects.get(aId).cwd, beta] },
      findHarness: (id) => (id === 'a' ? harness : null),
      runtimeSecrets: () => ({ API_KEY: 'project-b-secret' }),
    },
    board: null,
    execute: async (options) => {
      seen.push(options);
      return {
        state: 'COMPLETED', reason: 'ok', output: '好了', exitCode: 0,
        durationMs: 3, error: '', truncated: false, stdinMode: true,
      };
    },
  });

  const started = await orchestrator.start({
    prompt: '用 A 的报告',
    harnessIds: ['a'],
    mode: 'broadcast',
    projectId: bId,
    cwd: beta,
    imports: [share.id],
  });
  for (let index = 0; index < 400; index += 1) {
    const run = store.get(started.id);
    if (run && ['COMPLETED', 'FAILED'].includes(run.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const run = store.get(started.id);
  assert.equal(run.state, 'COMPLETED');
  assert.equal(run.cwd, beta, '共享不改变运行的工作目录');
  assert.ok(Array.isArray(run.crossProject) && run.crossProject.length === 1);
  assert.equal(run.crossProject[0].shareId, share.id);
  assert.equal(run.crossProject[0].mode, 'read');
  // 提示词里能看见共享路径与「只读」说明。
  assert.match(seen[0].prompt, /跨项目共享材料/);
  assert.match(seen[0].prompt, /shared[\\/]report\.md/);
  // 凭据仍按本项目解析：没有因为引用 A 而拿到 A 的东西（这里断言没有额外透传）。
  assert.deepEqual(seen[0].secrets, { API_KEY: 'project-b-secret' });
});

test('A-409 撤销授权：正在使用它的运行会被取消', async (t) => {
  const {
    shares, projects, aId, bId, beta, base,
  } = projectPair(t);
  const share = shares.create({ fromProjectId: aId, toProjectId: bId, paths: ['shared/report.md'] });
  const store = new Store(path.join(base, 'sessions.json'));
  const run = store.createRun({
    prompt: '跨项目', mode: 'broadcast', cwd: beta, harnessIds: ['a'], projectId: bId,
    crossProject: [{
      shareId: share.id, fromProjectId: aId, toProjectId: bId, paths: share.paths, mode: 'read',
    }],
  });
  store.updateRun(run.id, { state: 'RUNNING' });
  const canceled = [];
  const core = {
    store,
    projects,
    projectShares: shares,
    orchestrator: { cancel: (id) => { canceled.push(id); return store.get(id); } },
    config: {
      settings: { workspaceRoots: [projects.get(aId).cwd, beta] },
      listHarnessesAsync: async () => [],
      mergeHarnesses: () => [],
    },
  };
  const token = 'test-token';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const res = await fetch(`http://127.0.0.1:${server.port}/api/shares/${share.id}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.revoked, true);
  assert.deepEqual(body.canceledRuns, [run.id]);
  assert.deepEqual(canceled, [run.id]);
  assert.equal(shares.get(share.id), null, '撤销后授权应当消失');
});

test('A-409 跨项目任务依赖：等另一项目的运行结束再开始', async (t) => {
  const {
    shares, projects, aId, bId, beta,
  } = projectPair(t);
  const store = new Store(path.join(os.tmpdir(), `icolink-dep-${randomUUID()}.json`));
  t.after(() => {
    try { fs.unlinkSync(store.file || ''); } catch { /* 忽略 */ }
  });
  const dep = store.createRun({
    prompt: '上游', mode: 'broadcast', cwd: projects.get(aId).cwd, harnessIds: ['a'], projectId: aId,
  });
  store.updateRun(dep.id, { state: 'RUNNING' });
  let executed = false;
  const harness = { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60_000 };
  const orchestrator = new Orchestrator({
    store,
    projects,
    projectShares: shares,
    config: {
      settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: [projects.get(aId).cwd, beta] },
      findHarness: (id) => (id === 'a' ? harness : null),
      runtimeSecrets: () => ({}),
    },
    board: null,
    execute: async () => {
      executed = true;
      return {
        state: 'COMPLETED', reason: 'ok', output: '好了', exitCode: 0,
        durationMs: 3, error: '', truncated: false, stdinMode: true,
      };
    },
  });

  const started = await orchestrator.start({
    prompt: '下游', harnessIds: ['a'], mode: 'broadcast', projectId: bId, cwd: beta,
    dependsOnRuns: [dep.id],
  });
  // 依赖还没结束：下游不能开跑。
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(executed, false, '依赖未完成时不该开始执行');
  store.finishRun(dep.id, 'COMPLETED', '上游完成');
  for (let index = 0; index < 200; index += 1) {
    const run = store.get(started.id);
    if (run && ['COMPLETED', 'FAILED'].includes(run.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const run = store.get(started.id);
  assert.equal(run.state, 'COMPLETED');
  assert.equal(executed, true);
  assert.deepEqual(run.dependsOn.map((item) => item.runId), [dep.id]);
  assert.equal(run.dependsOn[0].projectId, aId);
});

test('A-409 跨项目任务依赖：依赖失败时下游失败，不留一条假装跑过的记录', async (t) => {
  const {
    shares, projects, aId, bId, beta,
  } = projectPair(t);
  const store = new Store(path.join(os.tmpdir(), `icolink-dep2-${randomUUID()}.json`));
  t.after(() => {
    try { fs.unlinkSync(store.file || ''); } catch { /* 忽略 */ }
  });
  const dep = store.createRun({
    prompt: '上游', mode: 'broadcast', cwd: projects.get(aId).cwd, harnessIds: ['a'], projectId: aId,
  });
  store.updateRun(dep.id, { state: 'RUNNING' });
  const harness = { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60_000 };
  const orchestrator = new Orchestrator({
    store,
    projects,
    projectShares: shares,
    config: {
      settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: [projects.get(aId).cwd, beta] },
      findHarness: (id) => (id === 'a' ? harness : null),
      runtimeSecrets: () => ({}),
    },
    board: null,
    execute: async () => {
      throw new Error('下游不该被执行');
    },
  });
  const started = await orchestrator.start({
    prompt: '下游', harnessIds: ['a'], mode: 'broadcast', projectId: bId, cwd: beta,
    dependsOnRuns: [dep.id],
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  store.finishRun(dep.id, 'FAILED', '上游炸了');
  for (let index = 0; index < 200; index += 1) {
    const run = store.get(started.id);
    if (run && ['COMPLETED', 'FAILED'].includes(run.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const run = store.get(started.id);
  assert.equal(run.state, 'FAILED');
  assert.match(String(run.note || ''), /依赖|没有成功/);
});

test('A-409 跨项目任务依赖：引用不存在的运行直接拒绝', async (t) => {
  const {
    shares, projects, bId, beta,
  } = projectPair(t);
  const store = new Store(path.join(os.tmpdir(), `icolink-dep3-${randomUUID()}.json`));
  const orchestrator = new Orchestrator({
    store,
    projects,
    projectShares: shares,
    config: {
      settings: { maxConcurrent: 1, defaultTimeoutMs: 60_000, workspaceRoots: [projects.get(bId).cwd, beta] },
      findHarness: (id) => (id === 'a' ? { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60_000 } : null),
      runtimeSecrets: () => ({}),
    },
    board: null,
    execute: async () => ({ state: 'COMPLETED', output: 'x' }),
  });
  await assert.rejects(
    () => orchestrator.start({
      prompt: 'x', harnessIds: ['a'], mode: 'broadcast', projectId: bId, cwd: beta,
      dependsOnRuns: ['run_doesnotexist'],
    }),
    (error) => error.status === 400 && error.code === 'dependency_missing',
  );
});