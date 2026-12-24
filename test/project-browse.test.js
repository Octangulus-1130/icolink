/* 共享表单的只读目录浏览（U04 尾项）。
 *
 * 纯 Web 没有原生文件选择器，只能自己列目录。这一层的风险全在边界上：
 * 它能看到的，必须是项目自己根目录里的东西；链接、内部目录、越界路径都不该
 * 出现在列表里。所以这里测的是「列不出来什么」，而不是「能列出来」。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ProjectStore } from '../src/projects.js';
import { startServer } from '../src/server.js';

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-browse-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

async function boot(t) {
  const base = tempDir(t);
  const alpha = path.join(base, 'alpha');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(alpha, 'docs', 'deep'), { recursive: true });
  fs.mkdirSync(path.join(alpha, '.icolink', 'uploads'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(alpha, 'root.txt'), 'root');
  fs.writeFileSync(path.join(alpha, 'docs', 'a.md'), '# a');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'nope');
  let linked = false;
  try {
    fs.symlinkSync(outside, path.join(alpha, 'escape'), 'junction');
    linked = true;
  } catch {
    // 本机不允许建链接就跳过链接相关断言。
  }

  const globalRoots = [alpha];
  const projects = new ProjectStore(path.join(base, 'projects.json'), { globalRoots: () => globalRoots });
  const created = projects.create({ name: 'A 项目', cwd: alpha, allowedRoots: [alpha] }, { globalRoots });
  assert.equal(created.ok, true, created.error);
  const core = {
    projects,
    config: {
      settings: { workspaceRoots: globalRoots },
      mergeHarnesses: () => [],
      listHarnessesAsync: async () => [],
    },
  };
  const token = 'browse-token-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  return {
    base: `http://127.0.0.1:${server.port}`,
    token,
    projectId: created.project.id,
    alpha,
    linked,
  };
}

function browse(ctx, relative = '', method = 'GET') {
  const query = relative === null ? '' : `?path=${encodeURIComponent(relative)}`;
  return fetch(`${ctx.base}/api/projects/${ctx.projectId}/browse${query}`, {
    method,
    headers: { Authorization: `Bearer ${ctx.token}` },
  });
}

test('U04 浏览：列出项目根，目录在前，不暴露绝对路径与内部目录', async (t) => {
  const ctx = await boot(t);
  const response = await browse(ctx);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.deepEqual(
    data.entries.map((item) => item.name),
    ['docs', 'root.txt'],
  );
  assert.deepEqual(
    data.entries.map((item) => item.type),
    ['dir', 'file'],
  );
  assert.equal(data.entries[0].path, 'docs', '返回相对路径，前端直接写进共享路径');
  assert.equal(data.path, '');
  assert.equal(data.parent, null);
  assert.equal(
    data.entries.some((item) => item.name === '.icolink'),
    false,
    '内部目录不该被共享',
  );
});

test('U04 浏览：进入子目录后 parent 指回上一级', async (t) => {
  const ctx = await boot(t);
  const docs = await (await browse(ctx, 'docs')).json();
  assert.equal(docs.path, 'docs');
  assert.deepEqual(docs.parent, '');
  assert.deepEqual(
    docs.entries.map((item) => item.name),
    ['deep', 'a.md'],
  );

  const deep = await (await browse(ctx, 'docs/deep')).json();
  assert.equal(deep.parent, 'docs');
  assert.deepEqual(deep.entries, []);
});

test('U04 浏览：越界、绝对路径、不存在分别给出明确原因', async (t) => {
  const ctx = await boot(t);
  const escape = await browse(ctx, '../outside');
  assert.equal(escape.status, 403);
  assert.equal((await escape.json()).code, 'browse_forbidden');

  const absolute = await browse(ctx, path.join(ctx.alpha, 'docs'));
  assert.equal(absolute.status, 400, '绝对路径一律拒绝：那会让人以为能跳到别处');

  const missing = await browse(ctx, 'nope');
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, 'browse_missing');

  const file = await browse(ctx, 'root.txt');
  assert.equal(file.status, 400);
  assert.equal((await file.json()).code, 'browse_not_dir');

  const wrongMethod = await browse(ctx, '', 'POST');
  assert.equal(wrongMethod.status, 405);
});

test('U04 浏览：链接不展开，也不允许借它走到根外', async (t) => {
  const ctx = await boot(t);
  if (!ctx.linked) {
    t.skip('当前环境不允许创建目录链接');
    return;
  }
  const root = await (await browse(ctx)).json();
  assert.equal(
    root.entries.some((item) => item.name === 'escape'),
    false,
    '链接不该出现在列表里',
  );

  const throughLink = await browse(ctx, 'escape');
  assert.notEqual(throughLink.status, 200, '顺着链接浏览必须被拒绝');
  assert.equal((await throughLink.json()).entries, undefined);
});
