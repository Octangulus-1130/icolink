import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { resolveMaterialFile } from '../src/materials.js';

/**
 * C03-3：界面要能看全文、要看图片。
 *
 * 运行快照为了控制体积，每步只带前 6000 字；材料只带状态与路径。
 * 这两个按需读取接口把「完整正文」和「原始图片」补上，且只服务这次运行
 * 登记过的对象——不能变成任意文件读取。
 *
 * 材料记录里存的是**相对运行 cwd** 的路径，所以 preview/raw 必须按 cwd 解析，
 * 读之前再复核一次归属：登记到读取之间文件可能被换成指向别处的符号链接。
 */

// node:test 的 after 钩子按注册顺序执行，且前一个抛错会跳过后面所有钩子。
// 所以这里把每个用例的资源收进一个合并钩子：先关服务器并断开 keep-alive
// 连接，再删临时目录，任何一步失败都不影响其余清理；删目录失败也不会把
// 服务留在监听状态导致整个测试进程挂到超时。
const cleanupState = new WeakMap();

function stateFor(t) {
  let state = cleanupState.get(t);
  if (!state) {
    state = { servers: [], dirs: [] };
    cleanupState.set(t, state);
    t.after(async () => {
      const errors = [];
      for (const close of state.servers) {
        try {
          await close();
        } catch (error) {
          errors.push(error);
        }
      }
      for (const dir of state.dirs) {
        try {
          await removeDir(dir);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw errors[0];
    });
  }
  return state;
}

async function removeDir(dir) {
  // 必须异步重试：同步 rmSync 的 retry 不归还事件循环，服务端读取流的
  // close 回调永远没机会执行，Windows 上文件句柄也就一直不释放。
  let lastError = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      return;
    } catch (error) {
      lastError = error;
      if (error?.code === 'ENOENT') return;
      if (!['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(error?.code)) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw lastError;
}

function tempDir(t, prefix = 'icolink-run-api-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  stateFor(t).dirs.push(dir);
  return dir;
}

async function boot(t, run) {
  const token = 'run-api-token';
  const core = {
    store: { get: (id) => (id === run.id ? run : null) },
    config: {
      settings: { workspaceRoots: [] },
      listHarnessesAsync: async () => [],
    },
  };
  const server = await startServer({ core, token, port: 0 });
  stateFor(t).servers.push(() => server.close());
  return { base: `http://127.0.0.1:${server.port}`, token, server };
}

const RUN = {
  id: 'run_output01',
  cwd: '',
  steps: [{ id: 's1', state: 'COMPLETED', output: 'x'.repeat(8000) }],
  synthesis: null,
  materials: [],
};

test('C03-3 单步输出接口返回完整正文，不再截到 6000 字', async (t) => {
  const { base, token } = await boot(t, RUN);
  const response = await fetch(`${base}/api/runs/${RUN.id}/steps/s1/output`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.output.length, 8000);
  assert.equal(data.length, 8000);
});

test('C03-3 材料 raw 接口按运行 cwd 解析相对路径，并带正确的媒体类型', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'x.png');
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  fs.writeFileSync(file, bytes);
  const run = {
    ...RUN,
    cwd: dir,
    // 真实材料存的是相对路径（assembleMaterials 的 toRelative）。用绝对路径
    // 测试会掩盖「按服务进程 cwd 解析」这个 bug。
    materials: [{ id: 'M1', name: 'x.png', path: 'x.png', mediaType: 'image/png', mediaCategory: 'image' }],
  };
  const { base, token } = await boot(t, run);

  const response = await fetch(`${base}/api/runs/${run.id}/materials/M1/raw`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/png');
  assert.match(response.headers.get('content-disposition') || '', /^attachment;/);
  assert.match(response.headers.get('content-security-policy') || '', /\bsandbox\b/);
  const body = Buffer.from(await response.arrayBuffer());
  assert.deepEqual(body, bytes);

  // 没登记的编号不能借这个接口读磁盘。
  const missing = await fetch(`${base}/api/runs/${run.id}/materials/M9/raw`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(missing.status, 404);
  await missing.text();
});

test('C03-3 材料 raw 对客户端影响的 text/html 强制附件下载并叠加 sandbox CSP', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'evil.html');
  fs.writeFileSync(file, '<script>fetch("/api/runs")</script>');
  const run = {
    ...RUN,
    cwd: dir,
    materials: [
      { id: 'M1', name: 'evil.html', path: 'evil.html', mediaType: 'text/html', mediaCategory: 'text' },
    ],
  };
  const { base, token } = await boot(t, run);
  const response = await fetch(`${base}/api/runs/${run.id}/materials/M1/raw`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-disposition'), 'attachment; filename="evil.html"');
  const csp = response.headers.get('content-security-policy') || '';
  assert.match(csp, /\bsandbox\b/);
  assert.match(csp, /default-src 'none'/);
  // 消费响应体：不读流会留下未关闭的文件句柄，Windows 清理临时目录时报 ENOTEMPTY。
  assert.match(await response.text(), /<script>/);
});

test('C03-3 材料 raw 在客户端中途断开时及时释放文件句柄', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'big.png');
  fs.writeFileSync(file, Buffer.alloc(4 * 1024 * 1024, 0x41));
  const run = {
    ...RUN,
    cwd: dir,
    materials: [
      { id: 'M1', name: 'big.png', path: 'big.png', mediaType: 'image/png', mediaCategory: 'image' },
    ],
  };
  const { base, token } = await boot(t, run);

  await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve();
    };
    const request = http.get(
      `${base}/api/runs/${run.id}/materials/M1/raw`,
      { headers: { Authorization: `Bearer ${token}` } },
      (response) => {
        response.once('data', () => request.destroy());
        response.once('close', () => finish());
        response.once('error', () => finish());
      },
    );
    request.once('error', (error) => {
      if (error?.code === 'ECONNRESET') finish();
      else finish(error);
    });
  });

  // 服务端必须随响应关闭销毁读取流；句柄没释放时 Windows 删除会失败。
  await removeDir(dir);
});

test('C03-3 材料 raw 接口拒绝越界路径与指向界外的符号链接', async (t) => {
  const dir = tempDir(t);
  const outsideDir = tempDir(t, 'icolink-run-api-out-');
  const inside = path.join(dir, 'ok.png');
  const secret = path.join(outsideDir, 'secret.png');
  fs.writeFileSync(inside, 'inside');
  fs.writeFileSync(secret, 'secret');

  const materials = [
    { id: 'M1', name: 'ok.png', path: 'ok.png', mediaType: 'image/png', mediaCategory: 'image' },
    // 用 path.relative 得到一个真的会越界的相对路径。
    {
      id: 'M2',
      name: 'secret.png',
      path: path.relative(dir, secret),
      mediaType: 'image/png',
      mediaCategory: 'image',
    },
  ];
  // 符号链接：登记时是工作目录里的文件，之后被换成指向界外。Windows 上
  // 创建符号链接需要开发者模式，没有就跳过这一条断言（前面的越界检查仍然生效）。
  const link = path.join(dir, 'link.png');
  let linked = false;
  try {
    fs.symlinkSync(secret, link, 'file');
    linked = true;
  } catch {
    linked = false;
  }
  if (linked) {
    materials.push({
      id: 'M3',
      name: 'link.png',
      path: 'link.png',
      mediaType: 'image/png',
      mediaCategory: 'image',
    });
  }
  const run = { ...RUN, cwd: dir, materials };
  const { base, token } = await boot(t, run);

  const escaped = await fetch(`${base}/api/runs/${run.id}/materials/M2/raw`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(escaped.status, 403, '越界路径必须拒绝，而不是按服务进程 cwd 去读');
  assert.doesNotMatch(await escaped.text(), /secret/);

  if (linked) {
    const viaLink = await fetch(`${base}/api/runs/${run.id}/materials/M3/raw`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(viaLink.status, 403, '符号链接指向界外同样要拒绝');
    await viaLink.text();
  }
});

test('C03-3 材料解析：相对路径按 cwd 解析，绝对路径越界一律拒绝', (t) => {
  const dir = tempDir(t);
  const outsideDir = tempDir(t, 'icolink-run-api-out-');
  const file = path.join(dir, 'a.png');
  const outsideFile = path.join(outsideDir, 'b.png');
  fs.writeFileSync(file, 'x');
  fs.writeFileSync(outsideFile, 'y');

  const ok = resolveMaterialFile({ path: 'a.png' }, { cwd: dir });
  assert.equal(ok.ok, true);
  assert.equal(ok.real, fs.realpathSync.native(file));

  // 绝对路径在 cwd 内也允许（旧记录 / 别名路径可能存绝对路径）。
  const absolute = resolveMaterialFile({ path: file }, { cwd: dir });
  assert.equal(absolute.ok, true);

  const outside = resolveMaterialFile({ path: outsideFile }, { cwd: dir });
  assert.equal(outside.ok, false);
  assert.equal(outside.code, 'outside');

  // cwd 不可用：不能退化成「没有边界就放行」。
  const noCwd = resolveMaterialFile({ path: file }, { cwd: path.join(dir, 'nope') });
  assert.equal(noCwd.ok, false);
  assert.equal(noCwd.code, 'no_cwd');
});
