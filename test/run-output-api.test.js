import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';

/**
 * C03-3：界面要能看全文、要看图片。
 *
 * 运行快照为了控制体积，每步只带前 6000 字；材料只带状态与路径。
 * 这两个按需读取接口把「完整正文」和「原始图片」补上，且只服务这次运行
 * 登记过的对象——不能变成任意文件读取。
 */

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-run-api-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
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
  t.after(() => server.close());
  return { base: `http://127.0.0.1:${server.port}`, token };
}

const RUN = {
  id: 'run_output01',
  steps: [
    { id: 's1', state: 'COMPLETED', output: 'x'.repeat(8000) },
  ],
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

test('C03-3 材料 raw 接口只服务登记过的文件，并带正确的媒体类型', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'x.png');
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  fs.writeFileSync(file, bytes);
  const run = {
    ...RUN,
    materials: [{ id: 'M1', name: 'x.png', path: file, mediaType: 'image/png', mediaCategory: 'image' }],
  };
  const { base, token } = await boot(t, run);

  const response = await fetch(`${base}/api/runs/${run.id}/materials/M1/raw`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/png');
  const body = Buffer.from(await response.arrayBuffer());
  assert.deepEqual(body, bytes);

  // 没登记的编号不能借这个接口读磁盘。
  const missing = await fetch(`${base}/api/runs/${run.id}/materials/M9/raw`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(missing.status, 404);
});
