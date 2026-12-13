/* S-111：完全访问的「单次授权」。
 *
 * 这一条要防的不是「用户点不到开关」，而是授权被悄悄保留：
 *   - 设置里打开一次，之后每次运行都自动带上（旧版就是全局 fullAccess）；
 *   - 请求体自己声明 fullAccess 就当已授权，绕过设置；
 *   - 只声明不确认，界面上没点那一下却已经放开；
 *   - 授权记录落盘时把环境变量的「值」一起写进去。
 *
 * 所以断言都盯在「这一次运行实际拿到什么」和「落盘之后还能不能分辨」，
 * 而不是配置里写了什么。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';

import { Orchestrator, envPolicyFor, resolvePermissionPolicy } from '../src/orchestrator.js';
import { Store, publicRun } from '../src/store.js';
import { authorizeCwd } from '../src/security.js';
import { handleUpload, UPLOAD_LIMITS, resetUploadSlotsForTest } from '../src/uploads.js';

const okStep = (harness) => ({
  state: 'COMPLETED',
  reason: 'ok',
  output: `${harness.name} 的产出`,
  exitCode: 0,
  durationMs: 5,
  error: '',
  truncated: false,
  stdinMode: false,
});

function tempDir(t, prefix = 'icolink-perm-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* Windows 上偶发占用，留给系统临时目录清理 */
    }
  });
  return dir;
}

function tempStore(t) {
  const file = path.join(os.tmpdir(), `icolink-test-${randomUUID()}.json`);
  t.after(() => {
    try {
      fs.unlinkSync(file);
    } catch {
      /* 可能压根没落盘 */
    }
    // P-301 之后每条运行单独落一个文件，清理时也要带走这个目录。
    try {
      fs.rmSync(`${file}.runs`, { recursive: true, force: true });
    } catch {
      /* 目录可能没建起来 */
    }
  });
  return { store: new Store(file), file };
}

function harness(id, patch = {}) {
  return {
    id,
    name: `Agent ${id}`,
    monogram: id.slice(0, 2).toUpperCase(),
    detected: true,
    timeoutMs: 60_000,
    args: ['-p', '--permission-mode', 'acceptEdits', '{prompt}'],
    permission: { flag: '--permission-mode', safe: 'acceptEdits', full: 'bypassPermissions' },
    ...patch,
  };
}

function fakeConfig(harnesses, settings) {
  return {
    settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, ...settings },
    findHarness: (id) => harnesses.find((item) => item.id === id) || null,
    runtimeSecrets: () => ({}),
  };
}

async function waitRun(store, id) {
  for (let i = 0; i < 400; i += 1) {
    const run = store.get(id);
    if (run && ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(run.state)) return run;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('运行没有在预期时间内结束');
}

/* ── 授权判定 ───────────────────────────────────────── */

test('S-111 默认关闭：设置没允许时申请完全访问直接拒绝，不留任何运行记录', async (t) => {
  const root = tempDir(t);
  const outer = tempDir(t);
  const { store } = tempStore(t);
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig([harness('a')], { workspaceRoots: [root] }),
    board: null,
    execute: async ({ harness: subject }) => okStep(subject),
  });

  await assert.rejects(
    () =>
      orchestrator.start({
        prompt: '做点事',
        harnessIds: ['a'],
        cwd: outer,
        fullAccess: true,
        acknowledgeFullAccess: true,
      }),
    (error) => error.status === 403 && error.code === 'full_access_disabled',
  );
  assert.equal(store.list().length, 0, '被拒的申请不能留下一条「排队中」的记录');
  assert.deepEqual(fs.readdirSync(outer), [], '被拒的申请不该碰工作区外的目录');
});

test('S-111 只认布尔 true：字符串、数字、设置里的 "true" 都不构成授权', () => {
  // 请求侧：非布尔值不当作「申请」，按普通工作区处理——不能因为写了个
  // "true" 字符串就悄悄放开，也不能把「没申请」误报成「被拒绝」。
  for (const value of ['true', 1, 'on', undefined]) {
    const policy = resolvePermissionPolicy(
      { fullAccess: value, acknowledgeFullAccess: true },
      { allowFullAccess: true, workspaceRoots: [] },
    );
    assert.equal(policy.mode, 'workspace', `fullAccess=${JSON.stringify(value)} 不该被当成申请`);
    assert.equal(policy.acknowledgedAt, null);
  }
  // 设置里的值同样只认布尔：配置文件被手改成 "true" 不能打开这道闸。
  assert.throws(
    () =>
      resolvePermissionPolicy({ fullAccess: true, acknowledgeFullAccess: true }, { allowFullAccess: 'true' }),
    (error) => error.code === 'full_access_disabled',
  );
  // 确认字段也一样：`acknowledgeFullAccess: 1` 不是「我确认了」。
  assert.throws(
    () =>
      resolvePermissionPolicy(
        { fullAccess: true, acknowledgeFullAccess: 1 },
        { allowFullAccess: true, workspaceRoots: [] },
      ),
    (error) => error.code === 'full_access_unacknowledged',
  );
});

test('S-111 设置允许但本次没确认：拒绝，且错误原因与「没开」分开', async (t) => {
  const root = tempDir(t);
  const { store } = tempStore(t);
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig([harness('a')], { workspaceRoots: [root], allowFullAccess: true }),
    board: null,
    execute: async ({ harness: subject }) => okStep(subject),
  });

  for (const input of [{ fullAccess: true }, { fullAccess: true, acknowledgeFullAccess: false }]) {
    await assert.rejects(
      () => orchestrator.start({ prompt: '做点事', harnessIds: ['a'], cwd: root, ...input }),
      (error) => error.status === 400 && error.code === 'full_access_unacknowledged',
      '设置允许不等于本次已确认',
    );
  }
  assert.equal(store.list().length, 0);
});

/* ── 单次运行的实际权限 ─────────────────────────────── */

test('S-111 允许且确认：本次可用工作区外目录，CLI 参数切到 bypassPermissions', async (t) => {
  const root = tempDir(t);
  const outer = tempDir(t);
  const { store } = tempStore(t);
  const seen = [];
  const subject = harness('a');
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig([subject], { workspaceRoots: [root], allowFullAccess: true }),
    board: null,
    execute: async ({ harness: item, cwd }) => {
      seen.push({ args: [...item.args], cwd });
      return okStep(item);
    },
  });

  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a'],
    cwd: outer,
    fullAccess: true,
    acknowledgeFullAccess: true,
  });
  const done = await waitRun(store, started.id);

  assert.equal(done.state, 'COMPLETED');
  assert.equal(done.outcome, 'ok');
  assert.equal(done.permission.mode, 'full');
  assert.equal(done.permission.source, 'task');
  assert.ok(done.permission.acknowledgedAt, '授权记录必须带上确认时刻');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].cwd, fs.realpathSync.native(outer), '这次运行确实落在工作区外');
  assert.deepEqual(
    seen[0].args,
    ['-p', '--permission-mode', 'bypassPermissions', '{prompt}'],
    '光放开 cwd 不够：CLI 自己的权限模式也要切过去',
  );
  // 临时算出来的参数不能回写配置，否则下一次会静默继承。
  assert.deepEqual(subject.args, ['-p', '--permission-mode', 'acceptEdits', '{prompt}']);
});

test('S-111 授权不延续：下一次运行回到工作区模式，工作区外目录再次被拒', async (t) => {
  const root = tempDir(t);
  const outer = tempDir(t);
  const { store } = tempStore(t);
  const ctx = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig([harness('a')], { workspaceRoots: [root], allowFullAccess: true }),
    board: null,
    execute: async ({ harness: item, cwd }) => {
      ctx.push({ args: [...item.args], cwd });
      return okStep(item);
    },
  });

  const first = await orchestrator.start({
    prompt: '第一次',
    harnessIds: ['a'],
    cwd: outer,
    fullAccess: true,
    acknowledgeFullAccess: true,
  });
  await waitRun(store, first.id);

  const second = await orchestrator.start({
    prompt: '第二次',
    harnessIds: ['a'],
    cwd: root,
  });
  const done = await waitRun(store, second.id);
  assert.equal(done.permission.mode, 'workspace', '设置里只是「允许申请」，不是「默认开启」');
  assert.equal(done.permission.acknowledgedAt, null);
  assert.equal(ctx.at(-1).cwd, fs.realpathSync.native(root));
  assert.ok(ctx.at(-1).args.includes('acceptEdits'), '默认运行不该带 bypassPermissions');

  await assert.rejects(
    () => orchestrator.start({ prompt: '第三次', harnessIds: ['a'], cwd: outer }),
    (error) => error.status === 403 && error.code === 'cwd_forbidden',
    '上一条的授权不能替这一条开路',
  );
});

test('S-111 授权快照落盘：重启后仍能看出当时是谁批的，且不含环境变量值', async (t) => {
  const root = tempDir(t);
  const outer = tempDir(t);
  const { store, file } = tempStore(t);
  const secretValue = 'secret-value-7c1e9a';
  const previous = process.env.ICOLINK_TEST_SECRET;
  process.env.ICOLINK_TEST_SECRET = secretValue;
  t.after(() => {
    if (previous === undefined) delete process.env.ICOLINK_TEST_SECRET;
    else process.env.ICOLINK_TEST_SECRET = previous;
  });

  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(
      [
        harness('a', {
          envPassthrough: ['ICOLINK_TEST_SECRET', 'SSH_AUTH_SOCK'],
          envBlocked: ['HTTP_PROXY'],
        }),
      ],
      { workspaceRoots: [root], allowFullAccess: true },
    ),
    board: null,
    execute: async ({ harness: item }) => okStep(item),
  });

  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a'],
    cwd: outer,
    fullAccess: true,
    acknowledgeFullAccess: true,
  });
  await waitRun(store, started.id);
  store.persist();

  // P-301 之后 sessions.json 只是索引，运行记录在 runs/<id>.json。
  const stored = fs.readFileSync(store.recordPath(started.id), 'utf8');
  assert.match(stored, /"mode":\s*"full"/);
  assert.ok(stored.includes('ICOLINK_TEST_SECRET'), '变量名要留下，才能审计到底放行了什么');
  assert.ok(!stored.includes(secretValue), '变量值可能就是一串密钥，不能因为要审计就落进会话文件');

  const reloaded = new Store(file).get(started.id);
  assert.equal(reloaded.permission.mode, 'full');
  assert.equal(reloaded.permission.source, 'task');
  assert.deepEqual(reloaded.envPolicy.a.passthrough, ['ICOLINK_TEST_SECRET', 'SSH_AUTH_SOCK']);
  assert.deepEqual(reloaded.envPolicy.a.blocked, ['HTTP_PROXY']);
  assert.deepEqual(reloaded.envPolicy.a.highPrivilege, ['SSH_AUTH_SOCK'], '高权限变量要单独标出来');
  // 公开视图同样只带名字。
  const view = publicRun(reloaded);
  assert.equal(view.permission.mode, 'full');
  assert.ok(!JSON.stringify(view).includes(secretValue));
});

test('S-111 环境清单按 Harness 各自独立，高权限变量大小写不敏感', () => {
  const one = envPolicyFor({ envPassthrough: ['ssh_auth_sock', 'GITHUB_TOKEN'], envBlocked: [] });
  const two = envPolicyFor({ envPassthrough: [], envBlocked: ['HTTPS_PROXY'] });
  assert.deepEqual(one.highPrivilege, ['ssh_auth_sock']);
  assert.deepEqual(two.highPrivilege, []);
  assert.deepEqual(two.passthrough, []);
  // 不修改传入的数组：落盘快照要能独立于配置对象存在。
  const source = ['A_TOKEN'];
  const policy = envPolicyFor({ envPassthrough: source });
  policy.passthrough.push('B_TOKEN');
  assert.deepEqual(source, ['A_TOKEN']);
});

/* ── 上传不在授权范围内 ─────────────────────────────── */

test('S-111 上传不接受完全访问：请求体里的 fullAccess 没有通道影响落点', async (t) => {
  const root = tempDir(t);
  const outer = tempDir(t);
  resetUploadSlotsForTest();

  const boundary = 'b-perm';
  const body = Buffer.from(
    [
      `--${boundary}`,
      'Content-Disposition: form-data; name="cwd"',
      '',
      outer,
      `--${boundary}`,
      'Content-Disposition: form-data; name="fullAccess"',
      '',
      'true',
      `--${boundary}`,
      'Content-Disposition: form-data; name="file"; filename="note.txt"',
      'Content-Type: text/plain',
      '',
      'hello',
      `--${boundary}--`,
      '',
    ].join('\r\n'),
  );

  const req = new PassThrough();
  req.on('error', () => {});
  req.headers = { 'content-type': `multipart/form-data; boundary=${boundary}` };
  req.end(body);

  let received = null;
  await assert.rejects(
    () =>
      handleUpload(req, {
        // 与 server 的 /api/upload 一致：不带 fullAccess 选项。
        resolveCwd: (value) => {
          received = value;
          return authorizeCwd(value, [root]);
        },
        limits: { ...UPLOAD_LIMITS },
      }),
    (error) => error.status === 403 && error.code === 'cwd_forbidden',
  );
  // 解析器只把 cwd 交给落点决策，整张字段表（含 fullAccess）不往下传。
  assert.equal(received, outer);
  assert.deepEqual(fs.readdirSync(outer), [], '被拒的上传不能在目标目录留下文件');
});
