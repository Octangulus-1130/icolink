/* 材料正文预览接口（A-408）。
 *
 * 「用户可以查看系统提取和传递的内容」这条验收落在两个入口上：运行记录里的
 * 材料清单（引用），以及这里按份读正文。这一组只测 HTTP 边界：
 * 要令牌、找不到就是 404、没有正文要说原因、路径被篡改时拒绝读取。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';

function tempDir(t, prefix = 'icolink-mat-api-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

async function boot(t, { run }) {
  const token = 'test-token';
  const core = {
    store: { get: (id) => (id === run.id ? run : null), storage: { readRun: () => null } },
    config: { settings: { workspaceRoots: [run.cwd] }, listHarnessesAsync: async () => [] },
  };
  const started = await startServer({ core, token, port: 0 });
  t.after(() => started.close());
  return { base: `http://127.0.0.1:${started.port}`, auth: { Authorization: `Bearer ${token}` } };
}

test('A-408 材料正文：带令牌按份返回，未授权不放行', async (t) => {
  const cwd = tempDir(t);
  const textFile = path.join(cwd, 'r.pdf.extracted.txt');
  fs.writeFileSync(textFile, '抽取出来的正文内容');
  const run = {
    id: 'run_mat0001',
    cwd,
    materials: [
      {
        id: 'M1',
        name: 'r.pdf',
        status: 'extracted',
        textPath: 'r.pdf.extracted.txt',
        textChars: 9,
      },
    ],
  };
  const { base, auth } = await boot(t, { run });

  const anon = await fetch(`${base}/api/runs/${run.id}/materials/M1/text`);
  assert.equal(anon.status, 401, '正文比清单更敏感，必须带令牌');

  const res = await fetch(`${base}/api/runs/${run.id}/materials/M1/text`, { headers: auth });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.match(data.text, /抽取出来的正文内容/);
  assert.equal(data.truncated, false);
  assert.equal(data.path, 'r.pdf.extracted.txt');
});

test('A-408 图片材料：没有正文也要说清原因，而不是报请求失败', async (t) => {
  const cwd = tempDir(t);
  const run = {
    id: 'run_mat0002',
    cwd,
    materials: [
      {
        id: 'M1',
        name: 'shot.png',
        status: 'image',
        reason: '图片不做 OCR，会按原始文件交给支持图片输入的 Harness',
      },
    ],
  };
  const { base, auth } = await boot(t, { run });
  const res = await fetch(`${base}/api/runs/${run.id}/materials/M1/text`, { headers: auth });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.text, '');
  assert.match(data.reason, /不做 OCR/);
});

test('A-408 不存在的材料：404 且码可辨', async (t) => {
  const cwd = tempDir(t);
  const run = { id: 'run_mat0003', cwd, materials: [] };
  const { base, auth } = await boot(t, { run });
  const res = await fetch(`${base}/api/runs/${run.id}/materials/M9/text`, { headers: auth });
  assert.equal(res.status, 404);
  const data = await res.json();
  assert.equal(data.code, 'material_missing');
});

test('A-408 正文路径被改成工作目录之外：拒绝读取，不吐内容', async (t) => {
  const cwd = tempDir(t);
  const outsideDir = tempDir(t, 'icolink-mat-api-out-');
  const secret = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(secret, '不该被读到');
  const run = {
    id: 'run_mat0004',
    cwd,
    // 模拟被篡改的记录：textPath 指向工作目录之外。
    materials: [{ id: 'M1', name: 'x.txt', status: 'extracted', textPath: secret }],
  };
  const { base, auth } = await boot(t, { run });
  const res = await fetch(`${base}/api/runs/${run.id}/materials/M1/text`, { headers: auth });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.text, '');
  assert.match(data.reason, /不在工作目录内/);
  assert.equal(JSON.stringify(data).includes('不该被读到'), false);
});

test('A-408 超长正文只返回前缀并标 truncated', async (t) => {
  const cwd = tempDir(t);
  const big = path.join(cwd, 'big.txt');
  fs.writeFileSync(big, 'x'.repeat(30_000));
  const run = {
    id: 'run_mat0005',
    cwd,
    materials: [{ id: 'M1', name: 'big.txt', status: 'text', path: 'big.txt' }],
  };
  const { base, auth } = await boot(t, { run });
  const res = await fetch(`${base}/api/runs/${run.id}/materials/M1/text`, { headers: auth });
  const data = await res.json();
  assert.equal(data.text.length, 20_000);
  assert.equal(data.truncated, true);
});
