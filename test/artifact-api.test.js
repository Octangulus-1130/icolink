/**
 * P-304 / P-306 的 HTTP 边界。
 *
 * manager 的单元测试证明「逻辑对」，这一组证明「入口也守得住」：
 *
 * - 没有令牌不能读产物（预览返回的是文件正文，比列表更敏感）；
 * - 上传成功后响应里要带 artifactId，否则界面拿不到预览入口；
 * - 运行产出接口要按需登记，并把「被移走」的路径如实带回去；
 * - 越权路径返回 403 而不是把内容吐出来。
 *
 * 用假 core 启动真实 server：不装 Electron、不探测 Harness，只验路由与产物层
 * 的接线。凡是需要真实子进程的东西都不在这里。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { ArtifactManager } from '../src/artifacts/manager.js';
import { ArtifactRegistry } from '../src/artifacts/registry.js';
import { artifactIdOf } from '../src/artifacts/metadata.js';

/**
 * 临时目录在文件级别统一清理。
 *
 * 每个 test 的 t.after 是按注册顺序跑的：先注册的「删目录」会跑在「关服务」
 * 前面。服务还开着、产物索引还在写，Windows 上就会 ENOTEMPTY；更糟的是
 * 删目录抛错后同一测试后面的 after 不再执行，server 一直开着，整个文件挂到
 * CI 超时。放在文件级别清理，等所有服务的 close 都完成后再删。
 */
const TEMP_DIRS = [];

function tempDir(t, prefix = 'icolink-api-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of TEMP_DIRS.splice(0)) {
    try {
      fs.rmSync(dir, {
        recursive: true,
        force: true,
        maxRetries: 20,
        retryDelay: 50,
      });
    } catch {
      /* 清理失败不该再让一次已经跑完的测试变红 */
    }
  }
});

async function boot(t, { roots, manager, store = { get: () => null } }) {
  const token = 'test-token';
  const core = {
    artifacts: manager,
    store,
    config: {
      settings: { workspaceRoots: roots },
      listHarnessesAsync: async () => [],
    },
  };
  const started = await startServer({ core, token, port: 0 });
  // 必须 await：Node 20 上只是「返回」一个 close Promise 时，文件结束时
  // keep-alive 连接还没收完，整组测试会挂到超时。
  t.after(async () => {
    await started.close();
  });
  const base = `http://127.0.0.1:${started.port}`;
  const auth = { Authorization: `Bearer ${token}` };
  return { base, auth, core };
}

test('U04 下载原件：越过 2 MB 预览窗口也能拿到完整字节', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'big.txt');
  const body = 'a'.repeat(2 * 1024 * 1024 + 1024);
  fs.writeFileSync(file, body);
  const manager = new ArtifactManager({
    file: path.join(dir, 'index.json'),
    resolveRoots: () => [dir],
  });
  const [entry] = await manager.registerUploads([{ name: 'big.txt', path: file }]);
  const { base, auth } = await boot(t, { roots: [dir], manager });

  // 预览只读窗口：超过 2 MB 就标 partial，这是下载存在的理由。
  const preview = await (
    await fetch(`${base}/api/artifacts/${entry.artifactId}/preview`, { headers: auth })
  ).json();
  assert.equal(preview.partial, true);

  const anon = await fetch(`${base}/api/artifacts/${entry.artifactId}/download`);
  assert.equal(anon.status, 401, '下载是文件内容，同样需要令牌');

  const response = await fetch(`${base}/api/artifacts/${entry.artifactId}/download`, { headers: auth });
  assert.equal(response.status, 200);
  assert.match(String(response.headers.get('content-disposition')), /attachment/);
  assert.equal(Number(response.headers.get('content-length')), Buffer.byteLength(body));
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(bytes.length, Buffer.byteLength(body), '下载要是完整原件，不是预览窗口');
  assert.equal(bytes.toString('utf8'), body);
});

test('P-306 预览需要令牌；带令牌时按 offset/limit 返回一页', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'log.txt');
  fs.writeFileSync(file, 'A'.repeat(500));
  const manager = new ArtifactManager({
    file: path.join(dir, 'index.json'),
    resolveRoots: () => [dir],
  });
  const [entry] = await manager.registerUploads([{ name: 'log.txt', path: file }]);
  const { base, auth } = await boot(t, { roots: [dir], manager });

  const anon = await fetch(`${base}/api/artifacts/${entry.artifactId}/preview`);
  assert.equal(anon.status, 401, '预览是文件正文，不能匿名读');

  const res = await fetch(`${base}/api/artifacts/${entry.artifactId}/preview?offset=0&limit=200`, {
    headers: auth,
  });
  assert.equal(res.status, 200);
  const page = await res.json();
  assert.equal(page.kind, 'text');
  assert.equal(page.text.length, 200);
  assert.equal(page.nextOffset, 200);
  assert.equal(page.artifact.artifactId, entry.artifactId);

  // 不传 limit 时必须用产物层的默认页长（2 万字符），不能被 Number(null) === 0
  // 夹成 200——那会让 API 调用方以为文件只有 200 字。
  const all = await fetch(`${base}/api/artifacts/${entry.artifactId}/preview`, { headers: auth });
  const full = await all.json();
  assert.equal(full.text.length, 500);
  assert.equal(full.nextOffset, null);

  const missing = await fetch(`${base}/api/artifacts/art_${'0'.repeat(16)}/preview`, { headers: auth });
  assert.equal(missing.status, 404, '找不到就是 404，不是 500');

  const invalid = await fetch(`${base}/api/artifacts/${entry.artifactId}/preview?offset=abc`, {
    headers: auth,
  });
  assert.equal(invalid.status, 200, '写坏的 offset 回落到 0，不该让预览整体失败');
});

test('P-304 上传成功后响应里带 artifactId，界面才有预览入口', async (t) => {
  const dir = tempDir(t);
  const manager = new ArtifactManager({
    file: path.join(dir, 'index.json'),
    resolveRoots: () => [dir],
  });
  const { base, auth } = await boot(t, { roots: [dir], manager });

  const form = new FormData();
  form.append('file', new Blob(['# 说明\n\n上传之后要能被点开。']), 'note.md');
  form.append('cwd', dir);
  const res = await fetch(`${base}/api/upload`, { method: 'POST', headers: auth, body: form });
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.files.length, 1);
  const [file] = body.files;
  assert.match(file.artifactId, /^art_[a-f0-9]{16}$/);
  assert.equal(file.mediaType, 'text/markdown', '类型来自内容识别');
  assert.equal(file.textStatus, 'text');
  assert.equal(file.registered, true);

  const preview = await fetch(`${base}/api/artifacts/${file.artifactId}/preview`, { headers: auth });
  assert.equal(preview.status, 200);
  const page = await preview.json();
  assert.match(page.text, /上传之后要能被点开/);
});

test('P-304 运行产出接口按需登记，并把「文件已被移走」如实返回', async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'out.md'), '# 结果');
  const run = {
    id: 'run_test0001',
    cwd: dir,
    permission: {},
    graph: {
      tasks: [{ id: 'task-001', assignedHarness: 'h1', artifacts: ['out.md', 'gone.txt'] }],
    },
    steps: [],
  };
  const manager = new ArtifactManager({
    file: path.join(dir, 'index.json'),
    resolveRoots: () => [dir],
  });
  const { base, auth } = await boot(t, {
    roots: [dir],
    manager,
    store: { get: (id) => (id === run.id ? run : null) },
  });

  const res = await fetch(`${base}/api/runs/${run.id}/artifacts`, { headers: auth });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.artifacts.length, 1);
  assert.equal(body.artifacts[0].name, 'out.md');
  assert.equal(body.artifacts[0].scope, 'output');
  assert.deepEqual(
    body.skipped.map((item) => item.reason),
    ['missing'],
  );

  const list = await fetch(`${base}/api/artifacts?runId=${run.id}`, { headers: auth });
  const listed = await list.json();
  assert.equal(listed.artifacts.length, 1);
  assert.equal(listed.stats.outputs, 1);
});

test('P-304 索引指向授权范围外的文件时，预览返回 403 而不是内容', async (t) => {
  const root = tempDir(t);
  const outside = tempDir(t, 'icolink-api-outside-');
  const file = path.join(outside, 'secret.txt');
  fs.writeFileSync(file, '不该被读到');
  const registry = new ArtifactRegistry(path.join(root, 'index.json'));
  registry.upsertMany([
    {
      artifactId: artifactIdOf(file),
      scope: 'input',
      name: 'secret.txt',
      mediaType: 'text/plain',
      size: 15,
      path: file,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
  ]);
  const manager = new ArtifactManager({ registry, resolveRoots: () => [root] });
  const { base, auth } = await boot(t, { roots: [root], manager });

  const res = await fetch(`${base}/api/artifacts/${artifactIdOf(file)}/preview`, { headers: auth });
  assert.equal(res.status, 403);
  const body = await res.json();
  assert.equal(body.code, 'artifact_forbidden');
  assert.equal(JSON.stringify(body).includes('不该被读到'), false, '拒绝时不能夹带正文');
});

/**
 * 父目录别名：别名指向 parent，真实文件在 parent/sub 下。
 * 这正是 macOS /var → /private/var 与 Windows 8.3 短名的形状。
 */
function aliasParent(t, parent) {
  const base = tempDir(t, 'icolink-api-alias-');
  const link = path.join(base, 'link');
  try {
    fs.symlinkSync(parent, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    return '';
  }
  return link;
}

test('P-306 用别名路径登记的附件，preview 仍能按真实路径读回', async (t) => {
  const base = tempDir(t);
  const parent = path.join(base, 'parent');
  const real = path.join(parent, 'sub');
  fs.mkdirSync(real, { recursive: true });
  const file = path.join(real, 'note.txt');
  fs.writeFileSync(file, '别名下的正文');
  const alias = aliasParent(t, parent);
  if (!alias) {
    t.skip('当前环境不允许创建目录链接');
    return;
  }

  const manager = new ArtifactManager({
    file: path.join(base, 'index.json'),
    resolveRoots: () => [real],
  });
  const [entry] = await manager.registerUploads([
    {
      name: 'note.txt',
      path: path.join(alias, 'sub', 'note.txt'),
    },
  ]);
  assert.match(entry.artifactId, /^art_[a-f0-9]{16}$/, '别名路径必须拿得到 artifactId');

  const { base: url, auth } = await boot(t, { roots: [real], manager });
  const res = await fetch(`${url}/api/artifacts/${entry.artifactId}/preview`, { headers: auth });
  assert.equal(res.status, 200);
  const page = await res.json();
  assert.equal(page.kind, 'text');
  assert.equal(page.text, '别名下的正文');
  assert.equal(page.artifact.artifactId, entry.artifactId);
});
