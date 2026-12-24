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
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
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
  const shares = new ProjectShareStore(path.join(base, 'shares.json'), {
    projects,
    globalRoots: () => globalRoots,
  });
  return {
    base,
    alpha,
    beta,
    projects,
    shares,
    aId: a.project.id,
    bId: b.project.id,
  };
}

test('A-409 目录共享：发现疑似凭据默认拒绝，显式允许才放行', (t) => {
  const { shares, aId, bId, alpha } = projectPair(t);
  fs.writeFileSync(path.join(alpha, 'shared', '.env'), 'TOKEN=do-not-share');
  assert.throws(
    () => shares.create({ fromProjectId: aId, toProjectId: bId, paths: ['shared'] }),
    (error) => error.code === 'share_sensitive_files',
    '目录里有 .env 时不能悄悄授权',
  );
  const preview = shares.preview({ fromProjectId: aId, toProjectId: bId, paths: ['shared'] });
  assert.equal(preview.requiresSensitiveConfirmation, true, '预检要告诉界面需要确认');
  assert.ok(preview.warnings.some((item) => item.files.includes('.env')));

  const allowed = shares.create({
    fromProjectId: aId,
    toProjectId: bId,
    paths: ['shared'],
    allowSensitive: true,
  });
  assert.equal(allowed.paths.length, 1, '确认后可以创建');
});

test('A-409 显式授权：源路径解析成真实路径并存下来', (t) => {
  const { shares, aId, bId, alpha } = projectPair(t);
  const share = shares.create({ fromProjectId: aId, toProjectId: bId, paths: ['shared/report.md'] });
  assert.match(share.id, /^shr_[a-z0-9]{8,20}$/);
  assert.equal(share.paths.length, 1);
  assert.equal(share.paths[0], path.join(alpha, 'shared', 'report.md'));
  assert.equal(shares.list({ fromProjectId: aId }).length, 1);
  assert.equal(shares.list({ toProjectId: bId }).length, 1);
});

test('A-409 没有默认共享：路径/项目/自身引用都必须显式且合法', (t) => {
  const { shares, aId, bId, beta } = projectPair(t);
  assert.throws(
    () => shares.create({ fromProjectId: aId, toProjectId: bId, paths: [] }),
    /至少要指定一个共享路径/,
  );
  assert.throws(
    () => shares.create({ fromProjectId: aId, toProjectId: aId, paths: ['shared/report.md'] }),
    /不能相同/,
  );
  assert.throws(
    () => shares.create({ fromProjectId: aId, toProjectId: 'prj_doesnotexist', paths: ['shared/report.md'] }),
    /目标项目/,
  );
  // 越界：指向源项目之外的文件（存在，但不在源项目根内）。
  const outside = path.join(beta, 'work.txt');
  assert.throws(
    () => shares.create({ fromProjectId: aId, toProjectId: bId, paths: [outside] }),
    /不在源项目的工作区范围内/,
  );
  assert.throws(
    () => shares.create({ fromProjectId: aId, toProjectId: bId, paths: ['nope.txt'] }),
    /不存在或不可读/,
  );
});

test('A-409 不共享凭据：记录只有白名单字段，塞进来的密钥被丢弃', (t) => {
  const { shares, aId, bId, base, alpha } = projectPair(t);
  const share = shares.create({
    fromProjectId: aId,
    toProjectId: bId,
    paths: ['shared/report.md'],
    note: '给 B 项目看',
    token: 'sk-live-should-not-persist',
    secrets: { API_KEY: 'nope' },
    env: { PATH: '/evil' },
  });
  assert.deepEqual(Object.keys(share).sort(), [
    'createdAt',
    'fromProjectId',
    'id',
    'note',
    'paths',
    'schema',
    'toProjectId',
  ]);
  assert.equal('token' in share, false);
  const raw = fs.readFileSync(path.join(base, 'shares.json'), 'utf8');
  assert.equal(raw.includes('sk-live-should-not-persist'), false);
  assert.equal(raw.includes('API_KEY'), false);
  // 路径本身仍然正常。
  assert.equal(share.paths[0], path.join(alpha, 'shared', 'report.md'));
});

test('A-409 解析 imports：只给被授权的项目，路径变化立即失败', (t) => {
  const { shares, projects, aId, bId } = projectPair(t);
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
  const { shares, projects, aId, bId, beta } = projectPair(t);
  const share = shares.create({ fromProjectId: aId, toProjectId: bId, paths: ['shared/report.md'] });
  const store = new Store(path.join(os.tmpdir(), `icolink-share-run-${randomUUID()}.json`));
  t.after(() => {
    try {
      fs.unlinkSync(store.file || '');
    } catch {
      /* 忽略 */
    }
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
        state: 'COMPLETED',
        reason: 'ok',
        output: '好了',
        exitCode: 0,
        durationMs: 3,
        error: '',
        truncated: false,
        stdinMode: true,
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
  const { shares, projects, aId, bId, beta, base } = projectPair(t);
  const share = shares.create({ fromProjectId: aId, toProjectId: bId, paths: ['shared/report.md'] });
  const store = new Store(path.join(base, 'sessions.json'));
  const run = store.createRun({
    prompt: '跨项目',
    mode: 'broadcast',
    cwd: beta,
    harnessIds: ['a'],
    projectId: bId,
    crossProject: [
      {
        shareId: share.id,
        fromProjectId: aId,
        toProjectId: bId,
        paths: share.paths,
        mode: 'read',
      },
    ],
  });
  store.updateRun(run.id, { state: 'RUNNING' });
  const canceled = [];
  const core = {
    store,
    projects,
    projectShares: shares,
    orchestrator: {
      cancel: (id) => {
        canceled.push(id);
        return store.get(id);
      },
    },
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
  const { shares, projects, aId, bId, beta } = projectPair(t);
  const store = new Store(path.join(os.tmpdir(), `icolink-dep-${randomUUID()}.json`));
  t.after(() => {
    try {
      fs.unlinkSync(store.file || '');
    } catch {
      /* 忽略 */
    }
  });
  const dep = store.createRun({
    prompt: '上游',
    mode: 'broadcast',
    cwd: projects.get(aId).cwd,
    harnessIds: ['a'],
    projectId: aId,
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
        state: 'COMPLETED',
        reason: 'ok',
        output: '好了',
        exitCode: 0,
        durationMs: 3,
        error: '',
        truncated: false,
        stdinMode: true,
      };
    },
  });

  const started = await orchestrator.start({
    prompt: '下游',
    harnessIds: ['a'],
    mode: 'broadcast',
    projectId: bId,
    cwd: beta,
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
  assert.deepEqual(
    run.dependsOn.map((item) => item.runId),
    [dep.id],
  );
  assert.equal(run.dependsOn[0].projectId, aId);
});

test('A-409 跨项目任务依赖：依赖失败时下游失败，不留一条假装跑过的记录', async (t) => {
  const { shares, projects, aId, bId, beta } = projectPair(t);
  const store = new Store(path.join(os.tmpdir(), `icolink-dep2-${randomUUID()}.json`));
  t.after(() => {
    try {
      fs.unlinkSync(store.file || '');
    } catch {
      /* 忽略 */
    }
  });
  const dep = store.createRun({
    prompt: '上游',
    mode: 'broadcast',
    cwd: projects.get(aId).cwd,
    harnessIds: ['a'],
    projectId: aId,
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
    prompt: '下游',
    harnessIds: ['a'],
    mode: 'broadcast',
    projectId: bId,
    cwd: beta,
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
  const { shares, projects, bId, beta } = projectPair(t);
  const store = new Store(path.join(os.tmpdir(), `icolink-dep3-${randomUUID()}.json`));
  const orchestrator = new Orchestrator({
    store,
    projects,
    projectShares: shares,
    config: {
      settings: { maxConcurrent: 1, defaultTimeoutMs: 60_000, workspaceRoots: [projects.get(bId).cwd, beta] },
      findHarness: (id) =>
        id === 'a' ? { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60_000 } : null,
      runtimeSecrets: () => ({}),
    },
    board: null,
    execute: async () => ({ state: 'COMPLETED', output: 'x' }),
  });
  await assert.rejects(
    () =>
      orchestrator.start({
        prompt: 'x',
        harnessIds: ['a'],
        mode: 'broadcast',
        projectId: bId,
        cwd: beta,
        dependsOnRuns: ['run_doesnotexist'],
      }),
    (error) => error.status === 400 && error.code === 'dependency_missing',
  );
});
test('A-409 空路径不能当成「共享整个项目」：要根目录请明确写 `.`', (t) => {
  const { shares, aId, bId } = projectPair(t);
  assert.throws(
    () => shares.create({ fromProjectId: aId, toProjectId: bId, paths: [''] }),
    (error) => error.status === 400 && error.code === 'share_path_empty',
  );
  assert.throws(
    () => shares.create({ fromProjectId: aId, toProjectId: bId, paths: ['   '] }),
    (error) => error.status === 400 && error.code === 'share_path_empty',
  );
});

test('A-409 imports / dependsOnRuns 传了非数组不能被当成「没给」', async (t) => {
  const { projects, aId, bId, beta } = projectPair(t);
  const store = new Store(path.join(os.tmpdir(), `icolink-guard-${randomUUID()}.json`));
  t.after(() => {
    try {
      fs.unlinkSync(store.file || '');
    } catch {
      /* 忽略 */
    }
  });
  const harness = { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60_000 };
  const orchestrator = new Orchestrator({
    store,
    projects,
    config: {
      settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: [projects.get(aId).cwd, beta] },
      findHarness: (id) => (id === 'a' ? harness : null),
      runtimeSecrets: () => ({}),
    },
    board: null,
    execute: async () => ({
      state: 'COMPLETED',
      reason: 'ok',
      output: '好了',
      exitCode: 0,
      durationMs: 3,
      error: '',
      truncated: false,
      stdinMode: true,
    }),
  });
  await assert.rejects(
    () =>
      orchestrator.start({
        prompt: 'x',
        harnessIds: ['a'],
        mode: 'broadcast',
        projectId: bId,
        cwd: beta,
        imports: 'shr_abcdefgh',
      }),
    (error) => error.status === 400 && error.code === 'share_imports_invalid',
  );
  await assert.rejects(
    () =>
      orchestrator.start({
        prompt: 'x',
        harnessIds: ['a'],
        mode: 'broadcast',
        projectId: bId,
        cwd: beta,
        dependsOnRuns: 'run_abcd1234',
      }),
    (error) => error.status === 400 && error.code === 'dependency_invalid',
  );
});

test('A-409 依赖等待：另一个进程写完的终态必须能看到（不能只读本进程缓存）', async (t) => {
  const { projects, aId, bId, beta } = projectPair(t);
  const sessions = path.join(tempDir(t), 'sessions.json');
  const storeA = new Store(sessions);
  const storeB = new Store(sessions);
  t.after(() => {
    try {
      fs.rmSync(path.dirname(sessions), { recursive: true, force: true });
    } catch {
      /* 忽略 */
    }
  });
  const dep = storeB.createRun({
    prompt: '上游（另一个进程）',
    mode: 'broadcast',
    cwd: projects.get(aId).cwd,
    harnessIds: ['a'],
    projectId: aId,
  });
  storeB.updateRun(dep.id, { state: 'RUNNING' });
  // 另一个进程是按节流写盘的；测试里显式落盘，模拟「它已经写完」。
  storeB.persist();

  let executed = false;
  const harness = { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60_000 };
  const orchestrator = new Orchestrator({
    store: storeA,
    projects,
    config: {
      settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: [projects.get(aId).cwd, beta] },
      findHarness: (id) => (id === 'a' ? harness : null),
      runtimeSecrets: () => ({}),
    },
    board: null,
    execute: async () => {
      executed = true;
      return {
        state: 'COMPLETED',
        reason: 'ok',
        output: '好了',
        exitCode: 0,
        durationMs: 3,
        error: '',
        truncated: false,
        stdinMode: true,
      };
    },
  });
  const started = await orchestrator.start({
    prompt: '下游',
    harnessIds: ['a'],
    mode: 'broadcast',
    projectId: bId,
    cwd: beta,
    dependsOnRuns: [dep.id],
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(executed, false, '依赖未完成时不该开始执行');

  // 模拟「另一个进程」收尾：只写盘，不通知 storeA。
  storeB.finishRun(dep.id, 'COMPLETED', '上游完成');
  let run = null;
  for (let index = 0; index < 400; index += 1) {
    run = storeA.get(started.id);
    if (run && ['COMPLETED', 'FAILED', 'TIMED_OUT'].includes(run.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(executed, true, '依赖在另一个进程结束后，下游应该开跑');
  assert.equal(run.state, 'COMPLETED');
});

test('A-409 依赖等待中被取消：状态是 CANCELLED，不能被收尾改写成 FAILED', async (t) => {
  const { projects, aId, bId, beta } = projectPair(t);
  const store = new Store(path.join(os.tmpdir(), `icolink-canceldep-${randomUUID()}.json`));
  t.after(() => {
    try {
      fs.unlinkSync(store.file || '');
    } catch {
      /* 忽略 */
    }
  });
  const dep = store.createRun({
    prompt: '永不结束的上游',
    mode: 'broadcast',
    cwd: projects.get(aId).cwd,
    harnessIds: ['a'],
    projectId: aId,
  });
  store.updateRun(dep.id, { state: 'RUNNING' });
  const harness = { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60_000 };
  const orchestrator = new Orchestrator({
    store,
    projects,
    config: {
      settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: [projects.get(aId).cwd, beta] },
      findHarness: (id) => (id === 'a' ? harness : null),
      runtimeSecrets: () => ({}),
    },
    board: null,
    execute: async () => {
      throw new Error('依赖没完成就不该执行');
    },
  });
  const started = await orchestrator.start({
    prompt: '下游',
    harnessIds: ['a'],
    mode: 'broadcast',
    projectId: bId,
    cwd: beta,
    dependsOnRuns: [dep.id],
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  orchestrator.cancel(started.id);
  await new Promise((resolve) => setTimeout(resolve, 400));
  const run = store.get(started.id);
  assert.equal(run.state, 'CANCELLED', `实际 ${run.state}`);
});

test('A-409 授权的建立与撤销都进审计，且不记路径原文', async (t) => {
  const { shares, projects, aId, bId, base } = projectPair(t);
  const recorded = [];
  const store = new Store(path.join(base, 'sessions.json'));
  const core = {
    store,
    projects,
    projectShares: shares,
    audit: { append: (record) => recorded.push(record) },
    config: {
      settings: { workspaceRoots: [projects.get(aId).cwd, projects.get(bId).cwd] },
      listHarnessesAsync: async () => [],
      mergeHarnesses: () => [],
    },
  };
  const token = 'share-audit-token';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.port}`;
  const created = await fetch(`${baseUrl}/api/projects/${aId}/shares`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ toProjectId: bId, paths: ['shared/report.md'] }),
  }).then((res) => res.json());
  await fetch(`${baseUrl}/api/shares/${created.share.id}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });

  const events = recorded.filter((item) => item.reason === 'share.create' || item.reason === 'share.revoke');
  assert.equal(events.length, 2, `实际：${recorded.map((item) => item.reason).join(',')}`);
  assert.equal(events[0].type, 'perm');
  assert.equal(events[0].detail.from, aId);
  assert.equal(events[0].detail.to, bId);
  assert.equal(events[0].detail.paths, 1);
  assert.equal(events[1].reason, 'share.revoke');
  assert.equal(JSON.stringify(events).includes('shared/report.md'), false, '审计里不该出现路径原文');
  assert.equal(JSON.stringify(events).includes(base), false, '审计里不该出现工作区绝对路径');
});

test('A-409 人工接管沿用原运行的共享授权（重新校验，不是新授权）', async (t) => {
  const { shares, projects, aId, bId, beta } = projectPair(t);
  const share = shares.create({ fromProjectId: aId, toProjectId: bId, paths: ['shared/report.md'] });
  const store = new Store(path.join(os.tmpdir(), `icolink-retry-${randomUUID()}.json`));
  t.after(() => {
    try {
      fs.unlinkSync(store.file || '');
    } catch {
      /* 忽略 */
    }
  });
  const source = store.createRun({
    prompt: '原运行',
    mode: 'broadcast',
    cwd: beta,
    harnessIds: ['a'],
    projectId: bId,
    crossProject: [
      {
        shareId: share.id,
        fromProjectId: aId,
        toProjectId: bId,
        paths: share.paths,
        fingerprint: 'x',
        mode: 'read',
        at: '',
      },
    ],
  });
  store.updateRun(source.id, {
    state: 'COMPLETED',
    graph: {
      tasks: [{ id: 't1', title: '任务', description: '做点什么', status: 'FAILED', assignedHarness: 'a' }],
    },
  });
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
    execute: async () => ({
      state: 'COMPLETED',
      reason: 'ok',
      output: '好了',
      exitCode: 0,
      durationMs: 3,
      error: '',
      truncated: false,
      stdinMode: true,
    }),
  });
  const retried = await orchestrator.retryTask(source.id, 't1');
  assert.ok(retried.crossProject, '接管出来的运行也要记跨项目流向');
  assert.equal(retried.crossProject[0].shareId, share.id);

  // 撤销之后同样的接管必须明确失败，而不是悄悄丢掉共享数据继续跑。
  shares.revoke(share.id);
  store.updateRun(source.id, {
    graph: {
      tasks: [{ id: 't2', title: '任务二', description: '再做一次', status: 'FAILED', assignedHarness: 'a' }],
    },
  });
  await assert.rejects(
    () => orchestrator.retryTask(source.id, 't2'),
    (error) => error.code === 'share_missing',
  );
});

test('A-409 嵌套项目：共享路径不能包含目标项目的工作区（只读与可写 cwd 矛盾）', (t) => {
  const base = tempDir(t);
  const outer = path.join(base, 'outer');
  const inner = path.join(outer, 'inner');
  fs.mkdirSync(inner, { recursive: true });
  fs.writeFileSync(path.join(outer, 'data.md'), 'x');
  const globalRoots = [outer];
  const projects = new ProjectStore(path.join(base, 'projects.json'), { globalRoots: () => globalRoots });
  const a = projects.create({ name: '外层', cwd: outer, allowedRoots: [outer] }, { globalRoots });
  const b = projects.create({ name: '内层', cwd: inner, allowedRoots: [inner] }, { globalRoots });
  assert.equal(a.ok, true, a.error);
  assert.equal(b.ok, true, b.error);
  const shares = new ProjectShareStore(path.join(base, 'shares.json'), {
    projects,
    globalRoots: () => globalRoots,
  });
  assert.throws(
    () => shares.create({ fromProjectId: a.project.id, toProjectId: b.project.id, paths: ['.'] }),
    (error) => error.status === 400 && error.code === 'share_overlaps_target',
  );
});

test('A-409 符号链接不能把共享范围带出源项目（创建时与引用时各校验一次）', (t) => {
  const { shares, aId, bId, alpha, beta } = projectPair(t);
  const link = path.join(alpha, 'escape');
  try {
    fs.symlinkSync(beta, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    t.skip('当前环境不允许创建链接');
    return;
  }
  assert.throws(
    () => shares.create({ fromProjectId: aId, toProjectId: bId, paths: ['escape/work.txt'] }),
    /不在源项目的工作区范围内/,
  );

  // 先建一条合法授权，再把共享目录换成指向外部的链接：引用时必须重新发现。
  const share = shares.create({ fromProjectId: aId, toProjectId: bId, paths: ['shared'] });
  fs.renameSync(path.join(alpha, 'shared'), path.join(alpha, 'shared-real'));
  fs.symlinkSync(beta, path.join(alpha, 'shared'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => shares.resolveImports([share.id], { projectId: bId }), /跑出源项目范围/);
});

test('A-409 TOCTOU：start 之后把共享目录换成链接，spawn 前必须失败关闭', async (t) => {
  const { shares, projects, aId, bId, alpha, beta } = projectPair(t);
  const share = shares.create({ fromProjectId: aId, toProjectId: bId, paths: ['shared'] });
  const store = new Store(path.join(os.tmpdir(), `icolink-toctou-${randomUUID()}.json`));
  t.after(() => {
    try {
      fs.unlinkSync(store.file || '');
    } catch {
      /* 忽略 */
    }
  });
  const dep = store.createRun({
    prompt: '上游',
    mode: 'broadcast',
    cwd: projects.get(aId).cwd,
    harnessIds: ['a'],
    projectId: aId,
  });
  store.updateRun(dep.id, { state: 'RUNNING' });
  let executed = false;
  const harness = { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60_000 };
  const orchestrator = new Orchestrator({
    store,
    projects,
    projectShares: shares,
    config: {
      settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: [alpha, beta] },
      findHarness: (id) => (id === 'a' ? harness : null),
      runtimeSecrets: () => ({}),
    },
    board: null,
    execute: async () => {
      executed = true;
      return {
        state: 'COMPLETED',
        reason: 'ok',
        output: '好了',
        exitCode: 0,
        durationMs: 3,
        error: '',
        truncated: false,
        stdinMode: true,
      };
    },
  });
  const started = await orchestrator.start({
    prompt: '下游',
    harnessIds: ['a'],
    mode: 'broadcast',
    projectId: bId,
    cwd: beta,
    imports: [share.id],
    dependsOnRuns: [dep.id],
  });
  // 解析已经完成（磁盘上存的是 alpha/shared），此时把共享目录换成指向 beta 的链接。
  fs.renameSync(path.join(alpha, 'shared'), path.join(alpha, 'shared-real'));
  fs.symlinkSync(beta, path.join(alpha, 'shared'), process.platform === 'win32' ? 'junction' : 'dir');
  store.finishRun(dep.id, 'COMPLETED', '上游完成');

  let run = null;
  for (let index = 0; index < 400; index += 1) {
    run = store.get(started.id);
    if (run && ['COMPLETED', 'FAILED', 'CANCELLED'].includes(run.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(executed, false, '共享路径变了就不该 spawn');
  assert.equal(run.state, 'FAILED');
  assert.match(run.note, /共享路径.*替换/);
});

test('A-409 授权文件按时间戳重读：撤销不会被陈旧实例写回复活', async (t) => {
  const { projects, aId, bId, base } = projectPair(t);
  const file = path.join(base, 'shares-multi.json');
  const globalRoots = () => [projects.get(aId).cwd, projects.get(bId).cwd];
  const instanceA = new ProjectShareStore(file, { projects, globalRoots });
  const instanceB = new ProjectShareStore(file, { projects, globalRoots });
  instanceA.load();
  instanceB.load();

  const share = instanceA.create({ fromProjectId: aId, toProjectId: bId, paths: ['shared/report.md'] });
  // B 内存里还没有这条；#ensure 必须按文件戳重读，否则会被当成「不存在」。
  assert.ok(instanceB.get(share.id), '另一个实例新建的授权要能读到');
  assert.equal(instanceB.resolveImports([share.id], { projectId: bId }).length, 1);

  // B 撤销；A 随后再建一条新授权。A 若整份写回旧 Map，被撤销的会复活。
  assert.equal(instanceB.revoke(share.id).ok, true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  instanceA.create({ fromProjectId: aId, toProjectId: bId, paths: ['shared'] });

  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(
    disk.shares.some((item) => item.id === share.id),
    false,
    '已撤销的授权不能复活',
  );
  assert.equal(instanceA.get(share.id), null, '内存里也要跟着失效');
});

test('A-409 凭据文件不能直接共享；目录里有凭据默认拒绝，显式允许才放行', (t) => {
  const { shares, aId, bId, alpha } = projectPair(t);
  fs.writeFileSync(path.join(alpha, '.env'), 'API_KEY=secret');
  fs.writeFileSync(path.join(alpha, 'deploy.key'), 'private');
  for (const file of ['.env', 'deploy.key']) {
    assert.throws(
      () => shares.create({ fromProjectId: aId, toProjectId: bId, paths: [file] }),
      (error) => error.status === 400 && error.code === 'share_sensitive_file',
    );
  }
  // 整个目录里躺着 .env：默认拒绝，不能靠「用户是故意的」放行。
  assert.throws(
    () => shares.create({ fromProjectId: aId, toProjectId: bId, paths: ['.'] }),
    (error) => error.status === 400 && error.code === 'share_sensitive_files',
  );
  // 确认过才放行，并把确认结果落成授权。
  const whole = shares.create({
    fromProjectId: aId,
    toProjectId: bId,
    paths: ['.'],
    allowSensitive: true,
  });
  assert.ok(whole.id);
});

test('A-409 硬链接不能绕过路径校验：同一份数据有多个路径，无法确认归属', (t) => {
  const { shares, aId, bId, alpha, beta } = projectPair(t);
  const link = path.join(alpha, 'linked.txt');
  try {
    fs.linkSync(path.join(beta, 'work.txt'), link);
  } catch {
    t.skip('当前文件系统不支持硬链接');
    return;
  }
  assert.throws(
    () => shares.create({ fromProjectId: aId, toProjectId: bId, paths: ['linked.txt'] }),
    (error) => error.status === 400 && error.code === 'share_hardlink',
  );
});

test('A-409 并发写授权：锁被占用时明确 409，陈旧锁自动清理', (t) => {
  const { shares, aId, bId, base } = projectPair(t);
  const lock = path.join(base, 'shares.json.lock');
  fs.writeFileSync(lock, 'held');
  assert.throws(
    () => shares.create({ fromProjectId: aId, toProjectId: bId, paths: ['shared/report.md'] }),
    (error) => error.status === 409 && error.code === 'share_busy',
  );
  // 崩溃进程留下的锁：超过 5 秒按残留清掉，下一次操作正常。
  const old = new Date(Date.now() - 10_000);
  fs.utimesSync(lock, old, old);
  const share = shares.create({ fromProjectId: aId, toProjectId: bId, paths: ['shared/report.md'] });
  assert.ok(share.id);
  assert.equal(fs.existsSync(lock), false, '锁用完必须删掉');
});

/* ── U03 共享预检：创建前先把风险摊开 ─────────────────── */

test('U03 共享预检：返回规范路径与类型，并列出目录里的疑似凭据文件', (t) => {
  const { shares, aId, bId, alpha } = projectPair(t);
  fs.writeFileSync(path.join(alpha, 'shared', '.env'), 'TOKEN=1');
  fs.mkdirSync(path.join(alpha, 'shared', 'keys'));
  fs.writeFileSync(path.join(alpha, 'shared', 'keys', 'id_rsa'), 'x');

  const preview = shares.preview({
    fromProjectId: aId,
    toProjectId: bId,
    paths: ['shared', 'shared/report.md'],
  });
  assert.equal(preview.ok, true);
  const dir = preview.paths.find((item) => item.type === 'dir');
  const file = preview.paths.find((item) => item.type === 'file');
  assert.equal(dir.path, fs.realpathSync.native(path.join(alpha, 'shared')));
  assert.equal(file.path, fs.realpathSync.native(path.join(alpha, 'shared', 'report.md')));

  const warning = preview.warnings.find((item) => item.path === dir.path);
  assert.ok(warning, '目录里的 .env / id_rsa 要提示出来');
  assert.deepEqual(warning.files.sort(), ['.env', path.join('keys', 'id_rsa')].sort());
  assert.equal(warning.truncated, false);
});

test('U03 共享预检：与创建共用校验，缺失/凭据文件/同项目同样报错', (t) => {
  const { shares, aId, bId, alpha } = projectPair(t);
  fs.writeFileSync(path.join(alpha, '.env'), 'TOKEN=1');

  assert.throws(
    () => shares.preview({ fromProjectId: aId, toProjectId: bId, paths: ['nope.md'] }),
    (error) => error.code === 'share_path_missing',
  );
  assert.throws(
    () => shares.preview({ fromProjectId: aId, toProjectId: bId, paths: ['.env'] }),
    (error) => error.code === 'share_sensitive_file',
    '凭据文件在预检里就该被拒，不能等创建时才报',
  );
  assert.throws(
    () => shares.preview({ fromProjectId: aId, toProjectId: aId, paths: ['shared'] }),
    (error) => error.code === 'share_same_project',
  );
});
