/* 分支工作区的边界（C02 / P-303）。
 *
 * 这个模块只做一件事：把父运行的成果文件复制进一个新目录。它容易出的错都很安静——
 * 复制了工作区外的文件、漏掉几个文件却不说、把整棵 node_modules 搬一遍。
 * 所以每条规则都要有直接用例。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  BRANCH_WORKSPACE_LIMITS,
  inspectBranchWorkspaces,
  prepareBranchWorkspace,
  pruneBranchWorkspaces,
} from '../src/storage/branch-workspace.js';

function tempDir(t, prefix = 'icolink-branchws-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

test('C02/P-303 分支工作区：新建在 .icolink/branches 下，只复制清单里的文件', async (t) => {
  const root = tempDir(t);
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs', 'req.md'), '需求');
  fs.writeFileSync(path.join(root, 'unrelated.txt'), '不该被复制');

  const workspace = await prepareBranchWorkspace(root, { artifacts: ['docs/req.md'] });

  assert.ok(
    workspace.dir.startsWith(path.join(root, '.icolink', 'branches')),
    '工作区要落在授权根内的 .icolink 下',
  );
  assert.equal(fs.readFileSync(path.join(workspace.dir, 'docs', 'req.md'), 'utf8'), '需求');
  assert.equal(fs.existsSync(path.join(workspace.dir, 'unrelated.txt')), false, '没在清单里的文件不复制');
  // 父目录里的原文件必须还在，而且没被改动。
  assert.equal(fs.readFileSync(path.join(root, 'docs', 'req.md'), 'utf8'), '需求');
  assert.deepEqual(workspace.copied, ['docs/req.md']);
  assert.deepEqual(workspace.skipped, []);
});

test('C02/P-303 分支工作区：越界、缺失、非文件都跳过并说明原因', async (t) => {
  const root = tempDir(t);
  const outside = tempDir(t, 'icolink-branchws-outside-');
  fs.writeFileSync(path.join(outside, 'secret.txt'), '工作区外');
  fs.mkdirSync(path.join(root, 'folder'));
  fs.writeFileSync(path.join(root, 'ok.txt'), '正常');

  const workspace = await prepareBranchWorkspace(root, {
    artifacts: ['ok.txt', path.join(outside, 'secret.txt'), 'missing.txt', 'folder'],
  });

  assert.deepEqual(workspace.copied, ['ok.txt']);
  const reasons = Object.fromEntries(
    workspace.skipped.map((item) => [path.basename(item.path), item.reason]),
  );
  assert.equal(reasons['secret.txt'], 'outside', '工作区外的文件不能借分支搬进来');
  assert.equal(reasons['missing.txt'], 'missing');
  assert.equal(reasons.folder, 'not_file');
  assert.equal(fs.existsSync(path.join(workspace.dir, 'secret.txt')), false);
});

test('C02/P-303 分支工作区：超预算就跳过，不静默少复制', async (t) => {
  const root = tempDir(t);
  fs.writeFileSync(path.join(root, 'a.txt'), 'aaaa');
  fs.writeFileSync(path.join(root, 'b.txt'), 'bbbb');

  const workspace = await prepareBranchWorkspace(root, {
    artifacts: ['a.txt', 'b.txt'],
    limits: { maxFiles: BRANCH_WORKSPACE_LIMITS.maxFiles, maxBytes: 1 },
  });

  assert.deepEqual(workspace.copied, [], '预算不够时一个都不复制');
  assert.deepEqual(
    workspace.skipped.map((item) => item.reason),
    ['budget', 'budget'],
  );
});

test('C02/P-303 分支工作区：符号链接不跟随', async (t) => {
  const root = tempDir(t);
  const outside = tempDir(t, 'icolink-branchws-link-');
  fs.writeFileSync(path.join(outside, 'target.txt'), '工作区外的内容');
  try {
    fs.symlinkSync(path.join(outside, 'target.txt'), path.join(root, 'link.txt'));
  } catch {
    t.skip('当前环境不允许建文件符号链接（Windows 需要提权）');
    return;
  }

  const workspace = await prepareBranchWorkspace(root, { artifacts: ['link.txt'] });
  assert.deepEqual(workspace.copied, []);
  assert.equal(workspace.skipped[0].reason, 'symlink');
  assert.equal(fs.existsSync(path.join(workspace.dir, 'link.txt')), false);
});

test('C02/P-303 分支工作区：中间目录是链接时，不把外部文件复制进来', async (t) => {
  const root = tempDir(t);
  const outside = tempDir(t, 'icolink-branchws-deep-');
  fs.writeFileSync(path.join(outside, 'secret.txt'), '工作区外');
  const linkDir = path.join(root, 'linkdir');
  try {
    fs.symlinkSync(outside, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    t.skip('当前环境不允许创建目录链接');
    return;
  }

  const workspace = await prepareBranchWorkspace(root, { artifacts: ['linkdir/secret.txt'] });
  assert.deepEqual(workspace.copied, [], '链接祖先下的文件不能被当成分支材料');
  assert.equal(workspace.skipped[0].reason, 'outside');
  assert.equal(fs.existsSync(path.join(workspace.dir, 'linkdir', 'secret.txt')), false);

  // 先拆链接，避免临时目录清理时跟进去。
  try {
    fs.rmdirSync(linkDir);
  } catch {
    try {
      fs.unlinkSync(linkDir);
    } catch {
      /* ignore */
    }
  }
});

test('C02/P-303 分支工作区：.icolink 本身是链接时拒绝，而不是把目录建到外面', async (t) => {
  const root = tempDir(t);
  const outside = tempDir(t, 'icolink-branchws-dot-');
  const dot = path.join(root, '.icolink');
  try {
    fs.symlinkSync(outside, dot, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    t.skip('当前环境不允许创建目录链接');
    return;
  }

  await assert.rejects(() => prepareBranchWorkspace(root, { artifacts: [] }), /符号链接/);
  assert.equal(fs.existsSync(path.join(outside, 'branches')), false, '不能在工作区外建目录');

  try {
    fs.rmdirSync(dot);
  } catch {
    try {
      fs.unlinkSync(dot);
    } catch {
      /* ignore */
    }
  }
});

test('C02/P-303 清理：默认只列不删，活跃目录受保护，非本模块目录不碰', async (t) => {
  const root = tempDir(t);
  const base = path.join(root, '.icolink', 'branches');
  fs.mkdirSync(base, { recursive: true });
  const now = Date.now();
  const make = (name, daysAgo) => {
    const dir = path.join(base, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'out.txt'), '分支产出');
    const stamp = (now - daysAgo * 24 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(dir, stamp, stamp);
    return dir;
  };
  const fresh = make('branch-fresh-00112233', 1);
  const recent = make('branch-recent-11223344', 10);
  const old = make('branch-old-22334455', 40);
  const live = make('branch-live-33445566', 50);
  const foreign = path.join(base, 'keep-me');
  fs.mkdirSync(foreign);

  const plan = await inspectBranchWorkspaces(root, {
    keep: 1,
    maxAgeDays: 30,
    protect: [live],
    now,
  });
  assert.deepEqual(
    plan.removable.map((item) => item.name),
    ['branch-old-22334455'],
  );
  assert.ok(plan.skipped.some((item) => item.name === 'branch-live-33445566' && item.reason === 'active'));
  assert.equal(fs.existsSync(old), true, '列清单不能删除任何东西');

  const done = await pruneBranchWorkspaces(root, {
    keep: 1,
    maxAgeDays: 30,
    protect: [live],
    now,
  });
  assert.deepEqual(done.removed, ['branch-old-22334455']);
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(fresh), true, '最新目录要保留');
  assert.equal(fs.existsSync(recent), true, '不够旧的即使超出 keep 也不删');
  assert.equal(fs.existsSync(live), true, '活跃运行的目录要保护');
  assert.equal(fs.existsSync(foreign), true, '不符合命名规则的目录不碰');
});
