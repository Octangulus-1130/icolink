/**
 * 批次 7 / C2：工作区隔离（opt-in）与合并者 MVP 的安全/边界测试。
 *
 * 这不是 OS 沙箱测试（见 sandbox*.test.js）。这里盯的是文件可见范围与
 * 确定性合并：路径逃逸、每层链接、预算 skipped、重叠/基线变化冲突、
 * 并发不覆盖、合并失败不半写、公开投影不泄露绝对路径。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  TASK_WORKSPACE_LIMITS,
  TaskWorkspaceManager,
  applyAcceptTaskConflict,
  applyTaskEntriesTransactional,
  isFileWritingMakerTask,
  mergeWorkspaceTasks,
  normalizeWorkspaceIsolation,
  prepareTaskWorkspace,
  scanTaskWorkspace,
} from '../src/storage/task-workspace.js';
import {
  assertSafePath,
  isProtectedRelativePath,
  normalizeRelativePath,
  pathKey,
} from '../src/storage/workspace-guard.js';
import { ConfigStore } from '../src/config.js';
import { Orchestrator } from '../src/orchestrator.js';
import { Store, publicRun } from '../src/store.js';
import { sanitizeStoredRun, sanitizeTaskGraph } from '../src/store/sanitizers.js';
import { DraftStore, ThreadStore } from '../src/drafts/store.js';
import { normalizeTemplate, compileWorkflowTasks } from '../src/workflows/schema.js';
import { startServer } from '../src/server.js';

function tempDir(t, prefix = 'icolink-wsiso-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function write(root, rel, content) {
  const full = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

function read(root, rel) {
  return fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8');
}

function tempStore(t) {
  const file = path.join(os.tmpdir(), `icolink-wsiso-store-${randomUUID()}.json`);
  t.after(() => {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(`${file}.runs`, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    } catch {
      /* ignore */
    }
  });
  return new Store(file);
}

test('批次7 开关归一：只认 shared/task，默认 shared，非法回落', () => {
  assert.equal(normalizeWorkspaceIsolation(undefined), 'shared');
  assert.equal(normalizeWorkspaceIsolation('task'), 'task');
  assert.equal(normalizeWorkspaceIsolation('shared'), 'shared');
  assert.equal(normalizeWorkspaceIsolation('TASK'), 'shared', '大小写不严格匹配时不放开隔离');
  assert.equal(normalizeWorkspaceIsolation('something', 'task'), 'task');
});

test('批次7 写文件任务判定：确定性规则与排除表', () => {
  assert.equal(isFileWritingMakerTask({ kind: 'agent', requires: ['tools'] }), true);
  assert.equal(isFileWritingMakerTask({ requires: ['write'] }), true);
  assert.equal(isFileWritingMakerTask({ writesFiles: true }), true);
  assert.equal(isFileWritingMakerTask({ writesFiles: false, requires: ['tools'] }), false);
  assert.equal(isFileWritingMakerTask({ requires: ['stdinPrompt'] }), false);
  assert.equal(isFileWritingMakerTask({ requires: ['tools'], role: 'checker' }), false);
  assert.equal(isFileWritingMakerTask({ requires: ['tools'], role: 'verifier' }), false);
  assert.equal(isFileWritingMakerTask({ requires: ['tools'], taskType: 'review' }), false);
  assert.equal(isFileWritingMakerTask({ kind: 'verify', requires: ['tools'] }), false);
  assert.equal(isFileWritingMakerTask({ kind: 'join', requires: ['tools'] }), false);
  assert.equal(isFileWritingMakerTask({ requires: ['tools'], approval: { when: 'before' } }), false);
  assert.equal(isFileWritingMakerTask({ requires: ['tools'], askUser: { question: 'x' } }), false);
  assert.equal(isFileWritingMakerTask({ requires: ['tools'], transform: { outputs: [] } }), false);
  assert.equal(isFileWritingMakerTask({ kind: 'agent', taskType: 'summary', requires: ['tools'] }), false);
  assert.equal(isFileWritingMakerTask({ kind: 'maker', requires: ['tools'] }), true);
  assert.equal(isFileWritingMakerTask(null), false);
});

test('批次7 相对路径守卫：拒绝 ../、绝对路径、盘符、保留名、尾随点/空格与超长', () => {
  assert.equal(normalizeRelativePath('docs/a.md'), 'docs/a.md');
  assert.equal(normalizeRelativePath('docs\\sub\\b.txt'), 'docs/sub/b.txt');
  for (const bad of [
    '../escape.txt',
    'a/../../b.txt',
    '/etc/passwd',
    'C:\\Windows\\win.ini',
    'c:/temp/x',
    './a.txt',
    'a//b.txt',
    'CON',
    'dir/NUL.txt',
    'com1.log',
    'CONIN$/x',
    'dir/CONOUT$.log',
    'CLOCK$',
    'ICOLIN~1/tasks/x',
    'GIT~1/config',
    'sub/file~2.txt',
    'a./b.txt',
    'a /b.txt',
    'a<b.txt',
    'a\u0000b.txt',
    'a'.repeat(121) + '.txt',
    `${'dir/'.repeat(40)}x.txt`,
  ]) {
    assert.equal(normalizeRelativePath(bad), null, `应拒绝：${bad}`);
  }
});

test('批次7 隔离目录准备：只白名单复制，不整树复制，越界/链接/保留名进入 skipped', async (t) => {
  const root = tempDir(t);
  const outside = tempDir(t, 'icolink-wsiso-out-');
  write(root, 'input/spec.md', '需求');
  write(root, 'keep.txt', '不该整树复制');
  write(root, 'existing/report.md', '旧报告');
  write(outside, 'secret.txt', '外部机密');
  fs.mkdirSync(path.join(root, 'folder'));
  let linked = false;
  try {
    fs.symlinkSync(outside, path.join(root, 'linkdir'), process.platform === 'win32' ? 'junction' : 'dir');
    linked = true;
  } catch {
    linked = false;
  }

  const ws = await prepareTaskWorkspace({
    root,
    runId: 'run_isolate01',
    taskId: 'task-a',
    seeds: [
      'input/spec.md',
      'existing/report.md',
      path.join(outside, 'secret.txt'),
      'linkdir/secret.txt',
      'missing.md',
      'folder',
      '.icolink/tasks/run_x/task-y/a.txt',
      '../outside.txt',
    ],
  });

  assert.ok(ws.dir.startsWith(path.join(root, '.icolink', 'tasks', 'run_isolate01', 'task-a')));
  assert.equal(read(ws.dir, 'input/spec.md'), '需求');
  assert.equal(read(ws.dir, 'existing/report.md'), '旧报告');
  assert.equal(fs.existsSync(path.join(ws.dir, 'keep.txt')), false, '不允许整树复制');
  assert.equal(fs.existsSync(path.join(ws.dir, 'secret.txt')), false);
  const reasons = Object.fromEntries(ws.skipped.map((item) => [item.path, item.reason]));
  assert.equal(reasons['<unsafe>'], 'unsafe_path');
  assert.equal(reasons['missing.md'], 'missing');
  assert.equal(reasons['folder'], 'not_file');
  assert.equal(reasons['.icolink/tasks/run_x/task-y/a.txt'], 'protected');
  if (linked) {
    assert.ok(['symlink', 'outside'].includes(reasons['linkdir/secret.txt']), '链接祖先下的文件必须被跳过');
  }
  assert.equal(JSON.stringify(ws.skipped).includes(root), false, 'skipped 不能暴露绝对路径');
  assert.equal(JSON.stringify(ws.skipped).includes(outside), false);
  assert.match(ws.baseFingerprint, /^[a-f0-9]{64}$/);
  // 源文件保持不动
  assert.equal(read(root, 'input/spec.md'), '需求');
});

test('批次7 隔离目录预算：文件数/字节超限记 skipped:budget 且不静默', async (t) => {
  const root = tempDir(t);
  write(root, 'a.txt', 'aaaa');
  write(root, 'b.txt', 'bbbb');
  write(root, 'c.txt', 'cccc');

  const byCount = await prepareTaskWorkspace({
    root,
    runId: 'run_isolate02',
    taskId: 'task-count',
    seeds: ['a.txt', 'b.txt', 'c.txt'],
    limits: { maxFiles: 1 },
  });
  assert.deepEqual(byCount.copied, ['a.txt']);
  assert.ok(byCount.skipped.some((item) => item.path === 'b.txt' && item.reason === 'budget'));
  assert.ok(byCount.skipped.some((item) => item.path === 'c.txt' && item.reason === 'budget'));

  const byBytes = await prepareTaskWorkspace({
    root,
    runId: 'run_isolate02',
    taskId: 'task-bytes',
    seeds: ['a.txt', 'b.txt'],
    limits: { maxBytes: 3 },
  });
  assert.deepEqual(byBytes.copied, []);
  assert.ok(byBytes.skipped.every((item) => item.reason === 'budget'));
});

test('批次7 隔离目录 .icolink 是链接时拒绝，不建到根外', async (t) => {
  const root = tempDir(t);
  const outside = tempDir(t, 'icolink-wsiso-link-');
  try {
    fs.symlinkSync(outside, path.join(root, '.icolink'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    t.skip('当前环境不允许创建目录链接');
    return;
  }
  await assert.rejects(
    () => prepareTaskWorkspace({ root, runId: 'run_link0001', taskId: 'task-a', seeds: [] }),
    /链接|目录/,
  );
  assert.equal(fs.existsSync(path.join(outside, 'tasks')), false);
});

test('批次7 扫描 changeSet：add/modify/delete、哈希与大小、链接/超限可见', async (t) => {
  const root = tempDir(t);
  write(root, 'base.txt', 'base');
  write(root, 'del.txt', 'delete me');
  write(root, 'same.txt', 'same');

  const ws = await prepareTaskWorkspace({
    root,
    runId: 'run_scan0001',
    taskId: 'task-a',
    seeds: ['base.txt', 'del.txt', 'same.txt'],
  });
  write(ws.dir, 'base.txt', 'modified');
  fs.rmSync(path.join(ws.dir, 'del.txt'));
  write(ws.dir, 'nested/new.txt', 'new');
  write(ws.dir, 'same.txt', 'same');

  const scanned = await scanTaskWorkspace({ dir: ws.dir, baseHashes: ws.baseHashes });
  const byPath = Object.fromEntries(scanned.changeSet.map((item) => [item.path, item]));
  assert.deepEqual(Object.keys(byPath).sort(), ['base.txt', 'del.txt', 'nested/new.txt']);
  assert.equal(byPath['base.txt'].op, 'modify');
  assert.equal(byPath['base.txt'].size, 8);
  assert.match(byPath['base.txt'].sha256, /^[a-f0-9]{64}$/);
  assert.equal(byPath['del.txt'].op, 'delete');
  assert.equal(byPath['del.txt'].sha256, '');
  assert.equal(byPath['nested/new.txt'].op, 'add');
  assert.deepEqual(scanned.artifacts.sort(), ['base.txt', 'nested/new.txt']);

  // 符号链接不进入 changeSet，记 skipped
  let linked = false;
  try {
    fs.symlinkSync(path.join(root, 'base.txt'), path.join(ws.dir, 'link.txt'));
    linked = true;
  } catch {
    linked = false;
  }
  if (linked) {
    const again = await scanTaskWorkspace({ dir: ws.dir, baseHashes: ws.baseHashes });
    assert.equal(
      again.changeSet.some((item) => item.path === 'link.txt'),
      false,
    );
    assert.ok(again.skipped.some((item) => item.path === 'link.txt' && item.reason === 'symlink'));
  }

  // 文件数超限：skipped 可见，truncated=true，不删任何源文件
  for (let i = 0; i < 6; i += 1) write(ws.dir, `many/f${i}.txt`, String(i));
  const capped = await scanTaskWorkspace({
    dir: ws.dir,
    baseHashes: ws.baseHashes,
    limits: { maxFiles: 2 },
  });
  assert.ok(capped.changeSet.length <= 2);
  assert.equal(capped.truncated, true);
  assert.ok(capped.skipped.some((item) => item.reason === 'budget'));
  assert.ok(fs.existsSync(path.join(ws.dir, 'many', 'f0.txt')));

  const cappedBytes = await scanTaskWorkspace({
    dir: ws.dir,
    baseHashes: ws.baseHashes,
    limits: { maxBytes: 1 },
  });
  assert.equal(cappedBytes.changeSet.length, 0);
  assert.ok(cappedBytes.skipped.some((item) => item.reason === 'budget'));
});

async function setupTask(root, runId, taskId, seeds = []) {
  const ws = await prepareTaskWorkspace({ root, runId, taskId, seeds });
  return ws;
}

test('批次7 合并：非重叠变更自动应用，modify/delete 校验基线哈希', async (t) => {
  const root = tempDir(t);
  write(root, 'shared/base.txt', 'old');
  write(root, 'obsolete.txt', 'remove me');
  const a = await setupTask(root, 'run_merge0001', 'task-a', ['shared/base.txt', 'obsolete.txt']);
  write(a.dir, 'shared/base.txt', 'new-a');
  fs.rmSync(path.join(a.dir, 'obsolete.txt'));
  write(a.dir, 'added/a.txt', 'fresh');
  const scanA = await scanTaskWorkspace({ dir: a.dir, baseHashes: a.baseHashes });
  a.changeSet = scanA.changeSet;

  const tasks = [{ id: 'task-a', status: 'COMPLETED' }];
  const infos = new Map([['task-a', { taskId: 'task-a', ...a }]]);
  const report = await mergeWorkspaceTasks({ root, runId: 'run_merge0001', tasks, infos });

  assert.equal(report.needsHuman, false);
  assert.equal(report.conflicts.length, 0);
  assert.equal(report.applied.length, 3);
  assert.equal(read(root, 'shared/base.txt'), 'new-a');
  assert.equal(fs.existsSync(path.join(root, 'obsolete.txt')), false);
  assert.equal(read(root, 'added/a.txt'), 'fresh');
  assert.equal(tasks[0].workspace.mergedAt !== null, true);
  assert.equal(tasks[0].workspace.mergeInto, 'baseline');
  assert.equal(JSON.stringify(report).includes(root), false, '合并报告不能包含绝对路径');
  // 隔离目录不自动删除
  assert.equal(fs.existsSync(a.dir), true);
});

test('批次7 合并：多个任务写同一路径即重叠冲突，双方不覆盖并标 needsHuman', async (t) => {
  const root = tempDir(t);
  write(root, 'doc.md', 'base');
  const a = await setupTask(root, 'run_overlap01', 'task-a', ['doc.md']);
  const b = await setupTask(root, 'run_overlap01', 'task-b', ['doc.md']);
  write(a.dir, 'doc.md', 'from-a');
  write(b.dir, 'doc.md', 'from-b');
  a.changeSet = (await scanTaskWorkspace({ dir: a.dir, baseHashes: a.baseHashes })).changeSet;
  b.changeSet = (await scanTaskWorkspace({ dir: b.dir, baseHashes: b.baseHashes })).changeSet;

  const tasks = [
    { id: 'task-a', status: 'COMPLETED' },
    { id: 'task-b', status: 'COMPLETED' },
  ];
  const infos = new Map([
    ['task-a', { taskId: 'task-a', ...a }],
    ['task-b', { taskId: 'task-b', ...b }],
  ]);
  const report = await mergeWorkspaceTasks({ root, runId: 'run_overlap01', tasks, infos });

  assert.equal(report.needsHuman, true);
  assert.equal(report.applied.length, 0);
  assert.equal(read(root, 'doc.md'), 'base', '重叠路径不允许任何一方自动覆盖');
  assert.equal(report.conflicts.length, 2);
  for (const conflict of report.conflicts) {
    assert.equal(conflict.path, 'doc.md');
    assert.equal(conflict.reason, 'overlap');
    assert.ok(conflict.taskId === 'task-a' || conflict.taskId === 'task-b');
    assert.ok(conflict.otherTaskId);
    assert.notEqual(conflict.taskId, conflict.otherTaskId);
    assert.match(conflict.taskSha256, /^[a-f0-9]{64}$/);
  }
  assert.equal(tasks[0].needsHuman, true);
  assert.equal(tasks[1].needsHuman, true);
  assert.equal(tasks[0].workspace.conflicts[0].path, 'doc.md');
});

test('批次7 合并：基线文件在运行期间被改过/新增同名文件 -> 冲突不覆盖', async (t) => {
  const root = tempDir(t);
  write(root, 'config.txt', 'base');
  const a = await setupTask(root, 'run_basechg01', 'task-a', ['config.txt']);
  write(a.dir, 'config.txt', 'task-change');
  write(a.dir, 'new.txt', 'task-new');
  a.changeSet = (await scanTaskWorkspace({ dir: a.dir, baseHashes: a.baseHashes })).changeSet;

  // 模拟用户/其他进程在合并前修改基线，并抢先创建新文件
  write(root, 'config.txt', 'user-change');
  write(root, 'new.txt', 'other-run');
  const tasks = [{ id: 'task-a', status: 'COMPLETED' }];
  const infos = new Map([['task-a', { taskId: 'task-a', ...a }]]);
  const report = await mergeWorkspaceTasks({ root, runId: 'run_basechg01', tasks, infos });

  assert.equal(report.applied.length, 0);
  assert.equal(report.needsHuman, true);
  assert.equal(report.conflicts.length, 2);
  assert.ok(report.conflicts.every((item) => item.reason === 'base_changed'));
  assert.equal(read(root, 'config.txt'), 'user-change');
  assert.equal(read(root, 'new.txt'), 'other-run');
});

test('批次7 合并：越界/保留路径一律冲突或跳过，不写出根外', async (t) => {
  const root = tempDir(t);
  const a = await setupTask(root, 'run_unsafe001', 'task-a', []);
  const tasks = [{ id: 'task-a', status: 'COMPLETED' }];
  const infos = new Map([
    [
      'task-a',
      {
        taskId: 'task-a',
        ...a,
        changeSet: [
          { path: '../escape.txt', op: 'add', sha256: 'a'.repeat(64), size: 1 },
          { path: '.icolink/tasks/x.txt', op: 'add', sha256: 'b'.repeat(64), size: 1 },
        ],
      },
    ],
  ]);
  const report = await mergeWorkspaceTasks({ root, runId: 'run_unsafe001', tasks, infos });
  assert.equal(report.applied.length, 0);
  assert.equal(report.needsHuman, true);
  assert.ok(report.conflicts.every((item) => item.reason === 'unsafe_path'));
  assert.equal(fs.existsSync(path.join(path.dirname(root), 'escape.txt')), false);
  assert.equal(fs.existsSync(path.join(root, '.icolink', 'tasks', 'x.txt')), false);
});

test('批次7 合并：目标路径中途被换成链接/目录 -> 冲突不跟随', async (t) => {
  const root = tempDir(t);
  const outside = tempDir(t, 'icolink-wsiso-target-');
  write(outside, 'victim.txt', 'outside');
  write(root, 'file.txt', 'base');
  const a = await setupTask(root, 'run_linktgt01', 'task-a', ['file.txt']);
  write(a.dir, 'file.txt', 'task');
  a.changeSet = (await scanTaskWorkspace({ dir: a.dir, baseHashes: a.baseHashes })).changeSet;

  // 把根内目标文件替换成指向根外的链接（或目录）
  fs.rmSync(path.join(root, 'file.txt'));
  let linked = false;
  try {
    fs.symlinkSync(path.join(outside, 'victim.txt'), path.join(root, 'file.txt'));
    linked = true;
  } catch {
    fs.mkdirSync(path.join(root, 'file.txt'));
  }
  const tasks = [{ id: 'task-a', status: 'COMPLETED' }];
  const infos = new Map([['task-a', { taskId: 'task-a', ...a }]]);
  const report = await mergeWorkspaceTasks({ root, runId: 'run_linktgt01', tasks, infos });
  assert.equal(report.applied.length, 0);
  assert.equal(report.needsHuman, true);
  assert.ok(report.conflicts[0].reason === 'unsafe_target' || report.conflicts[0].reason === 'base_changed');
  assert.equal(read(outside, 'victim.txt'), 'outside', '绝不能沿链接覆盖根外文件');
  if (linked) {
    try {
      fs.unlinkSync(path.join(root, 'file.txt'));
    } catch {
      /* Windows junction 清理 */
    }
  }
});

test('批次7 合并并发：不同任务/运行不同路径互不覆盖，同路径只有一个成功另一个冲突', async (t) => {
  const root = tempDir(t);
  write(root, 'same.txt', 'base');
  const a = await setupTask(root, 'run_conc0001', 'task-a', ['same.txt']);
  const b = await setupTask(root, 'run_conc0002', 'task-b', ['same.txt']);
  write(a.dir, 'same.txt', 'from-a');
  write(a.dir, 'only-a.txt', 'a');
  write(b.dir, 'same.txt', 'from-b');
  write(b.dir, 'only-b.txt', 'b');
  a.changeSet = (await scanTaskWorkspace({ dir: a.dir, baseHashes: a.baseHashes })).changeSet;
  b.changeSet = (await scanTaskWorkspace({ dir: b.dir, baseHashes: b.baseHashes })).changeSet;

  const tasksA = [{ id: 'task-a', status: 'COMPLETED' }];
  const tasksB = [{ id: 'task-b', status: 'COMPLETED' }];
  const infosA = new Map([['task-a', { taskId: 'task-a', ...a }]]);
  const infosB = new Map([['task-b', { taskId: 'task-b', ...b }]]);
  const [ra, rb] = await Promise.all([
    mergeWorkspaceTasks({ root, runId: 'run_conc0001', tasks: tasksA, infos: infosA }),
    mergeWorkspaceTasks({ root, runId: 'run_conc0002', tasks: tasksB, infos: infosB }),
  ]);
  const appliedA = ra.applied.filter((item) => item.path === 'same.txt');
  const appliedB = rb.applied.filter((item) => item.path === 'same.txt');
  assert.equal(appliedA.length + appliedB.length, 1, '同路径并发只能有一个自动应用');
  assert.equal(
    ra.applied.some((item) => item.path === 'only-a.txt'),
    true,
  );
  assert.equal(
    rb.applied.some((item) => item.path === 'only-b.txt'),
    true,
  );
  assert.equal(read(root, 'only-a.txt'), 'a');
  assert.equal(read(root, 'only-b.txt'), 'b');
  assert.equal(ra.needsHuman || rb.needsHuman, true);
  assert.match(read(root, 'same.txt'), /^from-[ab]$/);
});

test('批次7 合并原子性：中途失败回滚已写文件，不半写并转冲突', async (t) => {
  const root = tempDir(t);
  write(root, 'one.txt', 'base-one');
  write(root, 'two.txt', 'base-two');
  const a = await setupTask(root, 'run_atomic001', 'task-a', ['one.txt', 'two.txt']);
  write(a.dir, 'one.txt', 'new-one');
  write(a.dir, 'two.txt', 'new-two');
  a.changeSet = (await scanTaskWorkspace({ dir: a.dir, baseHashes: a.baseHashes })).changeSet;

  let commitCount = 0;
  const failingRename = async (from, to) => {
    const fromName = String(from);
    // 第二次「把临时文件换成目标文件」时失败，触发回滚
    if (/stage-/.test(fromName)) {
      commitCount += 1;
      if (commitCount >= 2) throw Object.assign(new Error('injected rename failure'), { code: 'EIO' });
    }
    return await fs.promises.rename(from, to);
  };
  const tasks = [{ id: 'task-a', status: 'COMPLETED' }];
  const infos = new Map([['task-a', { taskId: 'task-a', ...a }]]);
  const report = await mergeWorkspaceTasks({
    root,
    runId: 'run_atomic001',
    tasks,
    infos,
    ops: { rename: failingRename },
  });

  assert.equal(report.applied.length, 0);
  assert.equal(report.needsHuman, true);
  assert.ok(report.conflicts.length >= 1);
  assert.equal(read(root, 'one.txt'), 'base-one', '已提交的第一个文件必须回滚');
  assert.equal(read(root, 'two.txt'), 'base-two');
  assert.equal(tasks[0].needsHuman, true);
  // 临时目录不残留
  const tmpDir = path.join(root, '.icolink', 'tmp');
  if (fs.existsSync(tmpDir)) {
    assert.deepEqual(fs.readdirSync(tmpDir), []);
  }
});

test('批次7 合并回滚失败：如实报告 merge_rollback_failed、保留备份且不掩盖未恢复状态', async (t) => {
  const root = tempDir(t);
  write(root, 'one.txt', 'base-one');
  write(root, 'two.txt', 'base-two');
  const a = await setupTask(root, 'run_rollback01', 'task-a', ['one.txt', 'two.txt']);
  write(a.dir, 'one.txt', 'new-one');
  write(a.dir, 'two.txt', 'new-two');
  a.changeSet = (await scanTaskWorkspace({ dir: a.dir, baseHashes: a.baseHashes })).changeSet;

  const failingRename = async (from, to) => {
    const fromText = String(from);
    const toText = String(to);
    // 第二次提交阶段重命名失败，且回滚恢复 one.txt 的 backup->target 也失败
    if (/stage-1$/.test(fromText)) {
      throw Object.assign(new Error('injected commit failure'), { code: 'EIO' });
    }
    if (/backup-0$/.test(fromText) && /one\.txt$/.test(toText)) {
      throw Object.assign(new Error('injected rollback failure'), { code: 'EROFS' });
    }
    return await fs.promises.rename(from, to);
  };
  const tasks = [{ id: 'task-a', status: 'COMPLETED' }];
  const infos = new Map([['task-a', { taskId: 'task-a', ...a }]]);
  const report = await mergeWorkspaceTasks({
    root,
    runId: 'run_rollback01',
    tasks,
    infos,
    ops: { rename: failingRename },
  });

  assert.equal(report.applied.length, 0);
  assert.equal(report.needsHuman, true);
  assert.ok(report.conflicts.length >= 1);
  assert.equal(
    report.conflicts.every((item) => item.reason === 'merge_rollback_failed'),
    true,
  );
  assert.equal(
    report.conflicts.some((item) => Array.isArray(item.rollbackErrors) && item.rollbackErrors.length > 0),
    true,
  );
  assert.equal(
    report.conflicts[0].rollbackErrors.some((item) => item.path === 'one.txt'),
    true,
  );
  assert.equal(tasks[0].needsHuman, true);
  // 回滚恢复失败不能声称已恢复：one.txt 当前缺失（被移除但 backup 未能换回），two.txt 已恢复
  assert.equal(fs.existsSync(path.join(root, 'one.txt')), false);
  assert.equal(read(root, 'two.txt'), 'base-two');
  // 失败回滚保留内部临时目录中的备份，供人工恢复；不自动删除
  const tmpRoot = path.join(root, '.icolink', 'tmp');
  const kept = fs.existsSync(tmpRoot) ? fs.readdirSync(tmpRoot) : [];
  assert.equal(
    kept.some((name) => name.startsWith('merge-')),
    true,
    '回滚失败时应保留备份临时目录',
  );
});

test('批次7 事务助手：删除/新增/修改混合成功与失败回滚', async (t) => {
  const root = tempDir(t);
  write(root, 'del.txt', 'bye');
  write(root, 'mod.txt', 'old');
  const sourceDir = tempDir(t, 'icolink-wsiso-src-');
  write(sourceDir, 'mod.txt', 'new');
  write(sourceDir, 'add.txt', 'added');
  const { sha256File } = await import('../src/storage/workspace-guard.js');
  const modSha = await sha256File(path.join(sourceDir, 'mod.txt'));
  const addSha = await sha256File(path.join(sourceDir, 'add.txt'));
  const baseHashes = new Map([
    ['del.txt', { path: 'del.txt', sha256: await sha256File(path.join(root, 'del.txt')) }],
    ['mod.txt', { path: 'mod.txt', sha256: await sha256File(path.join(root, 'mod.txt')) }],
  ]);
  const entries = [
    { path: 'del.txt', op: 'delete', sha256: '', size: 0 },
    { path: 'mod.txt', op: 'modify', sha256: modSha, size: 3 },
    { path: 'add.txt', op: 'add', sha256: addSha, size: 5 },
  ];
  const outcome = await applyTaskEntriesTransactional({
    rootReal: fs.realpathSync.native(root),
    sourceDirReal: fs.realpathSync.native(sourceDir),
    runId: 'run_tx000001',
    taskId: 'task-a',
    entries,
    baseHashes,
    caps: TASK_WORKSPACE_LIMITS,
  });
  assert.equal(outcome.conflicts.length, 0);
  assert.equal(outcome.applied.length, 3);
  assert.equal(fs.existsSync(path.join(root, 'del.txt')), false);
  assert.equal(read(root, 'mod.txt'), 'new');
  assert.equal(read(root, 'add.txt'), 'added');
});

test('批次7 人工决定采用任务侧：严格校验根内/链接/哈希/目标变化，合法时原子写回', async (t) => {
  const root = tempDir(t);
  write(root, 'doc.md', 'base');
  const a = await setupTask(root, 'run_human0001', 'task-a', ['doc.md']);
  write(a.dir, 'doc.md', 'task-side');
  const { sha256File } = await import('../src/storage/workspace-guard.js');
  const taskSha = await sha256File(path.join(a.dir, 'doc.md'));
  const baseSha = await sha256File(path.join(root, 'doc.md'));
  const conflict = {
    path: 'doc.md',
    taskId: 'task-a',
    reason: 'base_changed',
    baseSha256: baseSha,
    taskSha256: taskSha,
    currentSha256: baseSha,
    resolved: false,
  };

  // 非法路径、保留路径直接拒绝
  await assert.rejects(
    () =>
      applyAcceptTaskConflict({
        root,
        runId: 'run_human0001',
        taskId: 'task-a',
        path: '../outside.txt',
        conflict,
      }),
    (error) => error.code === 'unsafe_path',
  );
  await assert.rejects(
    () =>
      applyAcceptTaskConflict({
        root,
        runId: 'run_human0001',
        taskId: 'task-a',
        path: '.icolink/tasks/run_human0001/task-a/doc.md',
        conflict,
      }),
    (error) => error.code === 'unsafe_path',
  );

  // 目标在冲突后被改过 -> 拒绝
  write(root, 'doc.md', 'changed-again');
  await assert.rejects(
    () =>
      applyAcceptTaskConflict({
        root,
        runId: 'run_human0001',
        taskId: 'task-a',
        path: 'doc.md',
        conflict,
      }),
    (error) => error.code === 'target_changed',
  );
  write(root, 'doc.md', 'base');

  // 任务侧文件哈希不一致 -> 拒绝
  await assert.rejects(
    () =>
      applyAcceptTaskConflict({
        root,
        runId: 'run_human0001',
        taskId: 'task-a',
        path: 'doc.md',
        conflict: { ...conflict, taskSha256: '0'.repeat(64) },
      }),
    (error) => error.code === 'conflict_source_changed',
  );

  // 目标任务目录不存在 -> 拒绝
  await assert.rejects(
    () =>
      applyAcceptTaskConflict({
        root,
        runId: 'run_human0001',
        taskId: 'task-missing',
        path: 'doc.md',
        conflict,
      }),
    (error) => error.code === 'conflict_source_missing',
  );

  const result = await applyAcceptTaskConflict({
    root,
    runId: 'run_human0001',
    taskId: 'task-a',
    path: 'doc.md',
    conflict,
  });
  assert.equal(result.applied, true);
  assert.equal(read(root, 'doc.md'), 'task-side');
});

test('批次7 路径键大小写等价：Windows 大小写不同的同一路径视为重叠', () => {
  assert.equal(pathKey('Docs/README.md'), pathKey('docs/readme.md'));
});

test('批次7 受保护路径覆盖任意层级与 Windows 设备名/8.3 短名（读/写两方向）', async (t) => {
  // 跨平台：嵌套受保护路径不是只看第一段
  assert.equal(isProtectedRelativePath('sub/.git/config'), true);
  assert.equal(isProtectedRelativePath('a/b/.icolink/tasks/x'), true);
  assert.equal(isProtectedRelativePath('.GIT/hooks/pre-commit'), true);
  assert.equal(isProtectedRelativePath('docs/.github/workflows/ci.yml'), false);
  // 短名模式与保留设备名在文本归一化阶段就拒绝（不依赖系统是否生成短名）
  for (const bad of ['ICOLIN~1/tasks/x', 'GIT~1/config', 'CONIN$/x', 'CONOUT$.log', 'CLOCK$']) {
    assert.equal(normalizeRelativePath(bad), null, `应拒绝 ${bad}`);
  }

  const root = tempDir(t);
  write(root, '.git/config', '[core]\n');
  write(root, 'sub/.git/config', 'nested');
  // 准备隔离目录（会创建 .icolink）
  const ws = await prepareTaskWorkspace({ root, runId: 'run_protect01', taskId: 'task-a', seeds: [] });

  // 读方向：prepare 种子不能读嵌套 .git 与短名别名
  const fromSeeds = await prepareTaskWorkspace({
    root,
    runId: 'run_protect01',
    taskId: 'task-b',
    seeds: ['sub/.git/config', 'a/b/.icolink/x', 'GIT~1/config', 'ICOLIN~1/tasks/x'],
  });
  assert.deepEqual(fromSeeds.copied, []);
  assert.equal(fs.existsSync(path.join(fromSeeds.dir, 'sub', '.git', 'config')), false);
  assert.ok(fromSeeds.skipped.some((item) => item.path === 'sub/.git/config' && item.reason === 'protected'));
  assert.ok(fromSeeds.skipped.some((item) => item.path === 'a/b/.icolink/x' && item.reason === 'protected'));
  assert.ok(fromSeeds.skipped.some((item) => item.path === '<unsafe>' && item.reason === 'unsafe_path'));
  // 种子来源根也不能指向 .git 等受保护目录（按真实路径校验）
  const fromGitRoot = await prepareTaskWorkspace({
    root,
    runId: 'run_protect01',
    taskId: 'task-c',
    seeds: [{ path: 'config', root: path.join(root, '.git') }],
  });
  assert.deepEqual(fromGitRoot.copied, []);
  assert.ok(fromGitRoot.skipped.some((item) => item.path === 'config' && item.reason === 'outside'));

  // 写方向：合并与人工写回都拒绝嵌套 .git 与短名路径
  write(ws.dir, 'sub/.git/config', 'from-task');
  const scanned = await scanTaskWorkspace({ dir: ws.dir, baseHashes: ws.baseHashes });
  assert.equal(
    scanned.changeSet.some((item) => item.path.includes('.git')),
    false,
  );
  assert.ok(
    scanned.skipped.some(
      (item) => (item.path === 'sub/.git' || item.path === 'sub/.git/config') && item.reason === 'protected',
    ),
    `嵌套 .git 应被跳过：${JSON.stringify(scanned.skipped)}`,
  );
  const tasks = [{ id: 'task-a', status: 'COMPLETED' }];
  const infos = new Map([
    [
      'task-a',
      {
        taskId: 'task-a',
        ...ws,
        changeSet: [
          { path: 'sub/.git/config', op: 'add', sha256: 'a'.repeat(64), size: 1 },
          { path: 'GIT~1/config', op: 'modify', sha256: 'b'.repeat(64), size: 1 },
          { path: 'ICOLIN~1/tasks/x', op: 'add', sha256: 'c'.repeat(64), size: 1 },
        ],
      },
    ],
  ]);
  const report = await mergeWorkspaceTasks({ root, runId: 'run_protect01', tasks, infos });
  assert.equal(report.applied.length, 0);
  assert.equal(report.needsHuman, true);
  assert.equal(report.conflicts.length, 3);
  assert.ok(report.conflicts.every((item) => item.reason === 'unsafe_path'));
  assert.equal(read(root, '.git/config'), '[core]\n');
  assert.equal(read(root, 'sub/.git/config'), 'nested');
  await assert.rejects(
    () =>
      applyAcceptTaskConflict({
        root,
        runId: 'run_protect01',
        taskId: 'task-a',
        path: 'sub/.git/config',
        conflict: {
          path: 'sub/.git/config',
          taskId: 'task-a',
          taskSha256: 'a'.repeat(64),
          currentSha256: '',
        },
      }),
    (error) => error.code === 'unsafe_path',
  );

  // Windows 本机可复现路径：若卷上存在 .icolink 的 8.3 短名（如 ICOLIN~1），
  // 真实路径守卫也必须拒绝，而不是靠文本模式碰巧挡住。
  if (process.platform === 'win32') {
    const shortName = path.join(root, 'ICOLIN~1');
    let aliasExists = false;
    try {
      const info = fs.lstatSync(shortName);
      aliasExists = info.isDirectory() && !info.isSymbolicLink();
    } catch {
      aliasExists = false;
    }
    if (aliasExists) {
      await assert.rejects(
        () => assertSafePath(root, 'ICOLIN~1'),
        (error) => error.code === 'unsafe_path',
      );
    }
  }
});

test('批次7 扫描守卫：隔离目录被替换成链接/接合点时拒绝并清空产物（根外与基线两种）', async (t) => {
  const root = tempDir(t);
  const outside = tempDir(t, 'icolink-wsiso-leak-');
  write(root, 'doc.md', 'base');
  write(outside, 'leaked-name.txt', 'outside-secret');
  const manager = new TaskWorkspaceManager({ root, runId: 'run_scanlink01' });
  const info = await manager.prepare('task-a', ['doc.md']);
  write(info.dir, 'task-output.txt', 'ok');

  const replaceWithJunction = (target) => {
    fs.rmSync(info.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
    fs.symlinkSync(target, info.dir, process.platform === 'win32' ? 'junction' : 'dir');
  };
  let canLink = true;
  try {
    replaceWithJunction(outside);
  } catch {
    canLink = false;
  }
  if (!canLink) {
    t.skip('当前环境不允许创建目录链接/接合点');
    return;
  }
  try {
    await assert.rejects(
      () =>
        scanTaskWorkspace({
          dir: info.dir,
          baseHashes: info.baseHashes,
          root,
          runId: 'run_scanlink01',
          taskId: 'task-a',
        }),
      (error) => error.code === 'unsafe_path',
    );
    await assert.rejects(
      () => manager.scan('task-a'),
      (error) => error.code === 'unsafe_path',
    );
    const failed = manager.get('task-a');
    assert.deepEqual(failed.changeSet, [], '链接目录不能产出 changeSet');
    assert.equal(JSON.stringify(manager.workspaceOf('task-a')).includes('leaked-name'), false);
    assert.equal(
      manager.workspaceOf('task-a').skipped.some((item) => item.path === '<unsafe>'),
      true,
    );
  } finally {
    try {
      fs.unlinkSync(info.dir);
    } catch {
      try {
        fs.rmdirSync(info.dir);
      } catch {
        /* ignore */
      }
    }
  }

  // 接合点指向基线根也不行（否则下游可能从基线根误取上游文件）
  const manager2 = new TaskWorkspaceManager({ root, runId: 'run_scanlink02' });
  const info2 = await manager2.prepare('task-b', ['doc.md']);
  try {
    fs.rmSync(info2.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
    fs.symlinkSync(root, info2.dir, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    t.skip('当前环境不允许创建目录链接/接合点');
    return;
  }
  try {
    await assert.rejects(
      () => manager2.scan('task-b'),
      (error) => error.code === 'unsafe_path',
    );
    assert.deepEqual(manager2.get('task-b').changeSet, []);
    assert.equal(manager2.get('task-b').skipped.length > 0, true);
  } finally {
    try {
      fs.unlinkSync(info2.dir);
    } catch {
      try {
        fs.rmdirSync(info2.dir);
      } catch {
        /* ignore */
      }
    }
  }
});

/* ── 配置、运行接线、公开投影与人工出口 ─────────────────── */

test('批次7 设置：默认 shared，可切换 task，配置清洗非法值回落 shared', (t) => {
  const dir = tempDir(t, 'icolink-wsiso-cfg-');
  const file = path.join(dir, 'config.json');
  const store = new ConfigStore(file, path.join(dir, 'capabilities.json'));
  assert.equal(store.settings.workspaceIsolation, 'shared');
  store.updateSettings({ workspaceIsolation: 'task' });
  assert.equal(store.settings.workspaceIsolation, 'task');
  // 非法值在配置清洗层回落默认 shared（HTTP PATCH 层会明确 400）
  store.updateSettings({ workspaceIsolation: 'bogus' });
  assert.equal(store.settings.workspaceIsolation, 'shared');
});

test('批次7 设置 PATCH：非法 workspaceIsolation 400 且不落盘；切换 task 写审计', async (t) => {
  const dir = tempDir(t, 'icolink-wsiso-cfgroute-');
  const config = new ConfigStore(path.join(dir, 'config.json'), path.join(dir, 'capabilities.json'));
  const audits = [];
  const core = {
    config,
    store: { list: () => [], get: () => null },
    projects: { get: () => null, rootsFor: (_p, roots) => roots || config.settings.workspaceRoots },
    audit: { append: (entry) => audits.push(entry), retentionDays: 30, prune: () => null },
  };
  const token = 'test-token';
  const server = await startServer({ core, token, port: 0 });
  t.after(async () => {
    try {
      server.closeAllConnections?.();
    } catch {
      /* ignore */
    }
    await server.close();
  });
  const url = `http://127.0.0.1:${server.port}/api/settings`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  assert.equal(config.settings.workspaceIsolation, 'shared', '默认必须关闭');
  const bad = await fetch(url, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ workspaceIsolation: 'auto' }),
  });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).code, 'workspace_isolation_invalid');
  assert.equal(config.settings.workspaceIsolation, 'shared');
  const ok = await fetch(url, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ workspaceIsolation: 'task' }),
  });
  assert.equal(ok.status, 200);
  assert.equal(config.settings.workspaceIsolation, 'task');
  assert.equal(
    audits.some((item) => item.reason === 'workspaceIsolation' && item.detail?.after === 'task'),
    true,
  );
});

test('批次7 模板：节点 writesFiles 与模板默认 workspaceIsolation 编译并清洗保留', () => {
  const template = normalizeTemplate({
    name: '隔离模板',
    defaults: { harnesses: ['a'], workspaceIsolation: 'task' },
    graph: {
      tasks: [
        {
          id: 't1',
          kind: 'agent',
          title: '写文件',
          description: '写报告',
          assignedHarness: 'a',
          writesFiles: true,
          requires: ['tools'],
        },
        {
          id: 't2',
          kind: 'agent',
          title: '只读复核',
          description: '复核',
          assignedHarness: 'a',
          writesFiles: false,
          requires: ['tools'],
          dependencies: ['t1'],
        },
      ],
    },
  });
  assert.equal(template.defaults.workspaceIsolation, 'task');
  const compiled = compileWorkflowTasks(template.graph.tasks);
  const byId = new Map(compiled.tasks.map((task) => [task.id, task]));
  assert.equal(byId.get('t1').writesFiles, true);
  assert.equal(byId.get('t2').writesFiles, false);
  assert.equal(isFileWritingMakerTask(byId.get('t1')), true);
  assert.equal(isFileWritingMakerTask(byId.get('t2')), false);
  const stored = sanitizeTaskGraph({ tasks: compiled.tasks }).tasks;
  assert.equal(stored[0].writesFiles, true);
  assert.equal(stored[1].writesFiles, false);
  const legacy = normalizeTemplate({ name: '旧模板', graph: { tasks: [] } });
  assert.equal(legacy.defaults.workspaceIsolation, undefined);
});

test('批次7 运行输入校验：workspaceIsolation 非法值 400，旧运行默认 shared 行为不变', async (t) => {
  const root = tempDir(t);
  const store = tempStore(t);
  const harness = { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60_000 };
  const config = {
    settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: [root] },
    findHarness: (id) => (id === harness.id ? harness : null),
    runtimeSecrets: () => ({}),
  };
  const cwds = [];
  const orchestrator = new Orchestrator({
    store,
    config,
    board: null,
    execute: async (options) => {
      cwds.push(options.cwd);
      return { state: 'COMPLETED', reason: 'ok', output: '完成', exitCode: 0, durationMs: 1, error: '' };
    },
  });
  await assert.rejects(
    () =>
      orchestrator.start({
        prompt: '做点事',
        harnessIds: ['a'],
        mode: 'lead',
        cwd: root,
        workspaceIsolation: 'bogus',
        graph: { tasks: [{ id: 't1', description: '写点东西', assignedHarness: 'a' }] },
      }),
    (error) => error.status === 400 && error.code === 'workspace_isolation_invalid',
  );
  // 旧请求（不传）行为与旧版一致：cwd 仍是共享 run.cwd，且不生成任务隔离目录
  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a'],
    mode: 'lead',
    cwd: root,
    synthesize: false,
    graph: {
      tasks: [
        {
          id: 't1',
          description: '写点东西',
          assignedHarness: 'a',
          requires: ['tools'],
          writesFiles: true,
        },
      ],
    },
  });
  const done = await waitRunForTest(store, started.id);
  assert.equal(done.workspaceIsolation, 'shared');
  assert.equal(done.mergeReport, null);
  assert.equal(cwds[0], root, 'shared 模式下任务仍在 run.cwd 执行');
  assert.equal(fs.existsSync(path.join(root, '.icolink', 'tasks')), false);
  assert.equal(publicRun(done).workspaceIsolation, 'shared');
});

test('批次7 编排 task 模式：写文件 maker 独立目录、changeSet 合并、下游读到上游隔离结果', async (t) => {
  const root = tempDir(t);
  write(root, 'input/spec.md', '需求');
  write(root, 'doc.md', 'base');
  const store = tempStore(t);
  const harnesses = {
    a: { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60_000 },
    b: { id: 'b', name: '乙', monogram: '乙', detected: true, timeoutMs: 60_000 },
  };
  const config = {
    settings: {
      maxConcurrent: 2,
      defaultTimeoutMs: 60_000,
      workspaceRoots: [root],
      workspaceIsolation: 'task',
    },
    findHarness: (id) => harnesses[id] || null,
    runtimeSecrets: () => ({}),
  };
  const seen = [];
  const orchestrator = new Orchestrator({
    store,
    config,
    board: null,
    execute: async ({ harness, cwd }) => {
      seen.push({ id: harness.id, cwd });
      if (harness.id === 'a') {
        fs.mkdirSync(path.join(cwd, 'out'), { recursive: true });
        fs.writeFileSync(path.join(cwd, 'out', 'a.txt'), 'from-a');
        fs.writeFileSync(path.join(cwd, 'doc.md'), 'updated-base');
      } else {
        // 下游必须能看到上游隔离目录里的 out/a.txt（即使合并尚未发生）
        const upstream = fs.readFileSync(path.join(cwd, 'out', 'a.txt'), 'utf8');
        fs.mkdirSync(path.join(cwd, 'out'), { recursive: true });
        fs.writeFileSync(path.join(cwd, 'out', 'b.txt'), `b-saw-${upstream}`);
      }
      return {
        state: 'COMPLETED',
        reason: 'ok',
        output: `${harness.name} 完成`,
        exitCode: 0,
        durationMs: 1,
        error: '',
      };
    },
  });
  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a', 'b'],
    mode: 'lead',
    cwd: root,
    synthesize: false,
    graph: {
      tasks: [
        {
          id: 't1',
          title: '写 A',
          description: '写 A 文件',
          assignedHarness: 'a',
          requires: ['tools'],
          inputArtifacts: ['input/spec.md'],
          expectedOutput: ['doc.md'],
        },
        {
          id: 't2',
          title: '读 A 写 B',
          description: '读取上游结果写 B',
          assignedHarness: 'b',
          requires: ['tools'],
          dependencies: ['t1'],
        },
      ],
    },
  });
  const done = await waitRunForTest(store, started.id);
  assert.equal(done.state, 'COMPLETED');
  assert.equal(done.workspaceIsolation, 'task');
  assert.equal(done.mergeReport.needsHuman, false);
  assert.equal(done.mergeReport.conflicts.length, 0);
  assert.deepEqual(done.mergeReport.applied.map((item) => item.path).sort(), [
    'doc.md',
    'out/a.txt',
    'out/b.txt',
  ]);
  assert.equal(read(root, 'out/a.txt'), 'from-a');
  assert.equal(read(root, 'out/b.txt'), 'b-saw-from-a', '下游必须读到上游隔离结果，不能读到空/旧文件');
  assert.equal(read(root, 'doc.md'), 'updated-base');
  // 两个任务的执行 cwd 都是根内 .icolink/tasks/<runId>/<taskId>/，不是共享根
  assert.equal(seen.length, 2);
  for (const item of seen) {
    assert.equal(item.cwd.startsWith(path.join(root, '.icolink', 'tasks', started.id)), true);
  }
  assert.notEqual(seen[0].cwd, seen[1].cwd, '不同任务隔离目录互不覆盖');
  // 隔离目录保留（不自动删除）
  assert.equal(fs.existsSync(seen[0].cwd), true);
  assert.equal(fs.existsSync(seen[1].cwd), true);

  const pub = publicRun(done);
  for (const task of pub.graph.tasks) {
    assert.ok(task.workspace);
    assert.equal(Object.prototype.hasOwnProperty.call(task.workspace, 'dir'), false);
    assert.match(task.workspace.baseFingerprint, /^[a-f0-9]{64}$/);
    assert.deepEqual(
      task.workspace.changeSet.map((item) => item.path).sort(),
      task.id === 't1' ? ['doc.md', 'out/a.txt'] : ['out/b.txt'],
    );
  }
  assert.equal(JSON.stringify(pub.graph.tasks.map((task) => task.workspace)).includes(root), false);
  assert.equal(JSON.stringify(pub.mergeReport).includes(root), false);
  // 持久化后重新读取仍保留隔离记录，且不泄露绝对 dir
  const stored = sanitizeStoredRun(JSON.parse(JSON.stringify(done)));
  assert.equal(stored.workspaceIsolation, 'task');
  assert.equal(stored.graph.tasks[0].workspace.changeSet.length, 2);
  const pubStored = publicRun(stored);
  assert.equal(JSON.stringify(pubStored).includes(seen[0].cwd), false);
});

test('批次7 编排 task 模式：重叠冲突不覆盖、needsHuman 可见、人工出口记录/采用侧/审计', async (t) => {
  const root = tempDir(t);
  write(root, 'shared.md', 'base');
  const store = tempStore(t);
  const harnesses = {
    a: { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60_000 },
    b: { id: 'b', name: '乙', monogram: '乙', detected: true, timeoutMs: 60_000 },
  };
  const config = {
    settings: {
      maxConcurrent: 2,
      defaultTimeoutMs: 60_000,
      workspaceRoots: [root],
      workspaceIsolation: 'task',
    },
    findHarness: (id) => harnesses[id] || null,
    runtimeSecrets: () => ({}),
    listHarnessesAsync: async () => [],
  };
  const orchestrator = new Orchestrator({
    store,
    config,
    board: null,
    execute: async ({ harness, cwd }) => {
      fs.writeFileSync(path.join(cwd, 'shared.md'), `from-${harness.id}`);
      return { state: 'COMPLETED', reason: 'ok', output: '完成', exitCode: 0, durationMs: 1, error: '' };
    },
  });
  const started = await orchestrator.start({
    prompt: '并发写同一个文件',
    harnessIds: ['a', 'b'],
    mode: 'lead',
    cwd: root,
    synthesize: false,
    graph: {
      tasks: [
        {
          id: 't1',
          title: '写 1',
          description: '写 shared.md',
          assignedHarness: 'a',
          requires: ['tools'],
          inputArtifacts: ['shared.md'],
        },
        {
          id: 't2',
          title: '写 2',
          description: '写 shared.md',
          assignedHarness: 'b',
          requires: ['tools'],
          inputArtifacts: ['shared.md'],
        },
      ],
    },
  });
  const done = await waitRunForTest(store, started.id);
  assert.equal(done.mergeReport.needsHuman, true);
  assert.equal(done.mergeReport.applied.length, 0);
  assert.equal(done.mergeReport.conflicts.length, 2);
  assert.ok(done.mergeReport.conflicts.every((item) => item.reason === 'overlap'));
  assert.equal(read(root, 'shared.md'), 'base');
  const pub = publicRun(done);
  assert.equal(
    pub.graph.tasks.every((task) => task.needsHuman === true),
    true,
  );

  // 通过真实 HTTP 路由做人工决定：未授权 401，非法动作/路径 400，合法决定写审计。
  const audits = [];
  const core = {
    store,
    config,
    audit: { append: (entry) => audits.push(entry), retentionDays: 30, prune: () => null },
    projects: { get: () => null, rootsFor: () => [root] },
  };
  const token = 'test-token';
  const server = await startServer({ core, token, port: 0 });
  t.after(async () => {
    try {
      server.closeAllConnections?.();
    } catch {
      /* ignore */
    }
    await server.close();
  });
  const base = `http://127.0.0.1:${server.port}`;
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const conflictA = done.mergeReport.conflicts.find((item) => item.taskId === 't1');
  const conflictB = done.mergeReport.conflicts.find((item) => item.taskId === 't2');
  assert.ok(conflictA && conflictB);

  const anon = await fetch(`${base}/api/runs/${started.id}/conflicts`);
  assert.equal(anon.status, 401);

  const badAction = await fetch(`${base}/api/runs/${started.id}/conflicts`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ taskId: 't1', path: 'shared.md', action: 'auto-merge' }),
  });
  assert.equal(badAction.status, 400);
  const badPath = await fetch(`${base}/api/runs/${started.id}/conflicts`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ taskId: 't1', path: '../evil.txt', action: 'keep-base' }),
  });
  assert.equal(badPath.status, 400);

  const caseMismatch = await fetch(`${base}/api/runs/${started.id}/conflicts`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ taskId: 't1', path: conflictA.path.toUpperCase(), action: 'keep-base' }),
  });
  assert.equal(caseMismatch.status, 400, '请求路径大小写与冲突记录不一致必须明确拒绝');
  assert.equal((await caseMismatch.json()).code, 'conflict_path_invalid');
  assert.equal(audits.filter((item) => item.event === 'workspace.conflict_decision').length, 0);

  const accepted = await fetch(`${base}/api/runs/${started.id}/conflicts`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ taskId: 't1', path: conflictA.path, action: 'accept-task', note: '采用 t1' }),
  });
  assert.equal(accepted.status, 200);
  const acceptedBody = await accepted.json();
  assert.equal(acceptedBody.decision.action, 'accept-task');
  assert.equal(acceptedBody.decision.applied, true);
  assert.equal(read(root, 'shared.md'), 'from-a');
  assert.equal(acceptedBody.mergeReport.needsHuman, true, 't2 的冲突仍未解决');
  assert.equal(audits.filter((item) => item.event === 'workspace.conflict_decision').length, 1);
  assert.equal(audits[0].detail.path, conflictA.path, '审计记录使用冲突记录的规范路径');
  assert.equal(acceptedBody.decision.path, conflictA.path);

  const repeat = await fetch(`${base}/api/runs/${started.id}/conflicts`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ taskId: 't1', path: conflictA.path, action: 'keep-base' }),
  });
  assert.equal(repeat.status, 409);

  const resolvedB = await fetch(`${base}/api/runs/${started.id}/conflicts`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ taskId: 't2', path: conflictB.path, action: 'mark-resolved', note: '人工看过' }),
  });
  assert.equal(resolvedB.status, 200);
  const resolvedBody = await resolvedB.json();
  assert.equal(resolvedBody.mergeReport.needsHuman, false);
  assert.equal(resolvedBody.decision.applied, undefined);

  const listed = await fetch(`${base}/api/runs/${started.id}/conflicts`, { headers: auth });
  assert.equal(listed.status, 200);
  const listBody = await listed.json();
  assert.equal(listBody.workspaceIsolation, 'task');
  assert.equal(listBody.mergeReport.decisions.length, 2);
  assert.equal(JSON.stringify(listBody).includes(root), false, '冲突接口不泄露绝对路径');
});

test('批次7 公开投影安全：丢弃内部 dir、绝对路径与越界路径，非法开关按 shared 读', () => {
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz123456';
  const raw = {
    id: 'run_iso_pub01',
    prompt: '隔离测试',
    cwd: 'C:\\Users\\owner\\project',
    mode: 'lead',
    state: 'COMPLETED',
    harnessIds: ['a'],
    workspaceIsolation: 'weird',
    mergeReport: {
      applied: [
        { path: 'ok/a.txt', taskId: 't1', op: 'add', sha256: 'a'.repeat(64) },
        { path: '../escape.txt', taskId: 't1', op: 'add', sha256: 'b'.repeat(64) },
        { path: 'C:\\Users\\owner\\project\\abs.txt', taskId: 't1', op: 'modify', sha256: secret },
      ],
      conflicts: [
        {
          path: 'C:\\Users\\owner\\project\\secret.txt',
          taskId: 't1',
          reason: 'overlap',
          taskSha256: 'c'.repeat(64),
        },
        {
          path: '../../outside.txt',
          taskId: 't2',
          reason: 'base_changed',
          taskSha256: 'd'.repeat(64),
          rollbackErrors: [{ path: secret, reason: secret }],
        },
      ],
      needsHuman: false,
    },
    graph: {
      tasks: [
        {
          id: 't1',
          status: 'COMPLETED',
          workspace: {
            dir: 'C:\\Users\\owner\\project\\.icolink\\tasks\\run_iso_pub01\\t1',
            baseFingerprint: secret,
            copied: ['ok/a.txt', 'C:\\Users\\owner\\project\\secret.txt', '../escape.txt'],
            skipped: [
              { path: 'C:\\Users\\owner\\project\\secret.txt', reason: 'symlink' },
              { path: '../escape.txt', reason: 'missing' },
            ],
            changeSet: [
              { path: 'ok/a.txt', op: 'add', sha256: 'e'.repeat(64), size: 10 },
              { path: '../../escape.txt', op: 'add', sha256: 'f'.repeat(64), size: 1 },
            ],
            mergedAt: '2026-01-01T00:00:00.000Z',
            mergeInto: 'C:\\Users\\owner\\project',
            conflicts: [
              {
                path: '../x.txt',
                taskId: 't1',
                reason: 'overlap',
                taskSha256: secret,
              },
            ],
          },
        },
      ],
    },
  };
  const stored = sanitizeStoredRun(raw);
  assert.equal(stored.workspaceIsolation, 'shared');
  const pub = publicRun(stored);
  const serialized = JSON.stringify(pub);
  assert.equal(serialized.includes(secret), false);
  const task = pub.graph.tasks[0];
  assert.ok(task.workspace);
  const workspaceAndMerge = JSON.stringify({ workspace: task.workspace, mergeReport: pub.mergeReport });
  assert.equal(workspaceAndMerge.includes('C:\\\\Users\\\\owner'), false);
  assert.equal(workspaceAndMerge.includes('"dir"'), false);
  assert.deepEqual(task.workspace.copied, ['ok/a.txt']);
  assert.deepEqual(
    task.workspace.changeSet.map((item) => item.path),
    ['ok/a.txt'],
  );
  assert.equal(task.workspace.mergeInto, 'baseline');
  assert.ok(task.workspace.skipped.every((item) => !item.path.includes('owner')));
  assert.deepEqual(
    pub.mergeReport.applied.map((item) => item.path),
    ['ok/a.txt'],
  );
  assert.equal(pub.mergeReport.needsHuman, true, '仍有未解决冲突时不能被压成 false');
  assert.equal(
    pub.mergeReport.conflicts.every((item) => !item.path.includes('owner')),
    true,
  );
});

test('批次7 编排：扫描前隔离目录被换成根外接合点 -> 任务失败、清空产物、needsHuman 且不泄露外部文件名', async (t) => {
  const root = tempDir(t);
  const outside = tempDir(t, 'icolink-wsiso-orchlink-');
  write(root, 'doc.md', 'base');
  write(outside, 'leaked-name.txt', 'outside');
  const store = tempStore(t);
  const harness = { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60_000 };
  const config = {
    settings: {
      maxConcurrent: 1,
      defaultTimeoutMs: 60_000,
      workspaceRoots: [root],
      workspaceIsolation: 'task',
    },
    findHarness: (id) => (id === harness.id ? harness : null),
    runtimeSecrets: () => ({}),
  };
  let linked = false;
  const orchestrator = new Orchestrator({
    store,
    config,
    board: null,
    execute: async ({ cwd }) => {
      fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
      try {
        fs.symlinkSync(outside, cwd, process.platform === 'win32' ? 'junction' : 'dir');
        linked = true;
      } catch {
        linked = false;
      }
      return {
        state: 'COMPLETED',
        reason: 'ok',
        output: '完成',
        exitCode: 0,
        durationMs: 1,
        error: '',
      };
    },
  });
  const started = await orchestrator.start({
    prompt: '写文件',
    harnessIds: ['a'],
    mode: 'lead',
    cwd: root,
    synthesize: false,
    graph: {
      tasks: [
        {
          id: 't1',
          title: '写文件',
          description: '写文件',
          assignedHarness: 'a',
          requires: ['tools'],
          retryPolicy: { maxAttempts: 1 },
          inputArtifacts: ['doc.md'],
        },
      ],
    },
  });
  const done = await waitRunForTest(store, started.id);
  if (!linked) {
    t.skip('当前环境不允许创建目录链接/接合点');
    return;
  }
  const task = done.graph.tasks[0];
  assert.equal(task.status, 'FAILED');
  assert.equal(task.needsHuman, true);
  assert.deepEqual(task.artifacts, []);
  assert.ok(task.workspace && Array.isArray(task.workspace.changeSet));
  assert.equal(task.workspace.changeSet.length, 0);
  assert.equal(
    task.workspace.skipped.some((item) => item.path === '<unsafe>'),
    true,
  );
  assert.equal(JSON.stringify(publicRun(done)).includes('leaked-name'), false);
  assert.equal(fs.existsSync(path.join(outside, 'leaked-name.txt')), true, '外部文件不应被移动或删除');
  const orphanJunction = path.join(root, '.icolink', 'tasks', started.id, 't1');
  try {
    fs.unlinkSync(orphanJunction);
  } catch {
    try {
      fs.rmdirSync(orphanJunction);
    } catch {
      /* ignore */
    }
  }
});

test('批次7 复核与质量评审：隔离任务在隔离目录 cwd 运行，共享模式不变', async (t) => {
  const root = tempDir(t);
  write(root, 'doc.md', 'base');
  const harnesses = {
    a: { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60_000 },
    b: { id: 'b', name: '乙', monogram: '乙', detected: true, timeoutMs: 60_000 },
  };
  const runCase = async (workspaceIsolation) => {
    const store = tempStore(t);
    const calls = [];
    const config = {
      settings: {
        maxConcurrent: 2,
        defaultTimeoutMs: 60_000,
        workspaceRoots: [root],
        workspaceIsolation,
      },
      findHarness: (id) => harnesses[id] || null,
      runtimeSecrets: () => ({}),
    };
    const orchestrator = new Orchestrator({
      store,
      config,
      board: null,
      execute: async ({ harness, cwd, prompt }) => {
        calls.push({ id: harness.id, cwd, prompt });
        if (prompt.includes('独立复核者')) {
          return {
            state: 'COMPLETED',
            reason: 'ok',
            output: '{"status":"PASS","issues":[]}',
            exitCode: 0,
            durationMs: 1,
            error: '',
          };
        }
        if (prompt.includes('coversRequest')) {
          return {
            state: 'COMPLETED',
            reason: 'ok',
            output: '{"coversRequest":true,"contradictions":[],"actionable":"ok","notes":"ok"}',
            exitCode: 0,
            durationMs: 1,
            error: '',
          };
        }
        fs.writeFileSync(path.join(cwd, 'out.txt'), 'done');
        return {
          state: 'COMPLETED',
          reason: 'ok',
          output: '写好了',
          exitCode: 0,
          durationMs: 1,
          error: '',
        };
      },
    });
    const started = await orchestrator.start({
      prompt: '写文件并复核',
      harnessIds: ['a', 'b'],
      mode: 'lead',
      cwd: root,
      synthesize: false,
      qualityModelReview: true,
      ...(workspaceIsolation ? { workspaceIsolation } : {}),
      graph: {
        tasks: [
          {
            id: 't1',
            title: '写文件',
            description: '写文件',
            assignedHarness: 'a',
            reviewer: 'b',
            reviewPolicy: { maxRevisions: 0 },
            requires: ['tools'],
            writesFiles: true,
            inputArtifacts: ['doc.md'],
            retryPolicy: { maxAttempts: 1 },
          },
        ],
      },
    });
    const done = await waitRunForTest(store, started.id);
    return { runId: started.id, done, calls };
  };

  const isolated = await runCase('task');
  assert.equal(isolated.done.state, 'COMPLETED');
  assert.equal(isolated.calls.length, 3, '任务执行 + 独立复核 + 质量评审');
  const isolatedDir = path.join(root, '.icolink', 'tasks', isolated.runId, 't1');
  for (const call of isolated.calls) {
    assert.equal(
      call.cwd.startsWith(path.join(root, '.icolink', 'tasks', isolated.runId)),
      true,
      `${call.id} 应在隔离目录运行，实际 ${call.cwd}`,
    );
  }
  assert.equal(
    isolated.calls.find((item) => item.prompt.includes('独立复核者')).cwd,
    isolatedDir,
    '复核者 cwd 必须是该任务的隔离目录',
  );
  assert.equal(
    isolated.calls.find((item) => item.prompt.includes('coversRequest')).cwd,
    isolatedDir,
    '质量评审 cwd 必须是隔离目录',
  );

  const shared = await runCase('shared');
  assert.equal(shared.done.state, 'COMPLETED');
  assert.equal(shared.calls.length, 3);
  for (const call of shared.calls) {
    assert.equal(call.cwd, root, '共享模式复核/质量评审仍在 run.cwd');
  }
});

test('批次7 HTTP /api/run 计划阶段：显式非法 workspaceIsolation 400；合法值写入草稿并沿用确认运行', async (t) => {
  const dir = tempDir(t, 'icolink-wsiso-draftplan-');
  const store = tempStore(t);
  const drafts = new DraftStore(path.join(dir, 'drafts.json'));
  drafts.load();
  const threads = new ThreadStore(path.join(dir, 'threads.json'));
  threads.load();
  const starts = [];
  const core = {
    dir,
    store,
    drafts,
    threads,
    audit: { append: () => {} },
    config: {
      settings: { workspaceRoots: [dir], budget: { policy: 'stop', limits: {} } },
      mergeHarnesses: () => [{ merged: { id: 'a', name: 'a', detected: true } }],
      capabilityProfiles: () => ({}),
      listHarnessesAsync: async () => [],
    },
    projects: { get: () => null, rootsFor: () => [dir], list: () => [] },
    orchestrator: {
      start: async (input) => {
        starts.push(input);
        return store.createRun({
          prompt: input.prompt,
          mode: input.mode || 'lead',
          cwd: input.cwd,
          workspace: input.workspace,
          harnessIds: input.harnessIds || [],
          workspaceIsolation: input.workspaceIsolation,
          graph: input.graph,
          synthesize: false,
          rounds: 1,
        });
      },
      cancel: () => null,
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
    },
  };
  const token = 'test-token';
  const server = await startServer({ core, token, port: 0 });
  t.after(async () => {
    try {
      server.closeAllConnections?.();
    } catch {
      /* ignore */
    }
    await server.close();
  });
  const base = `http://127.0.0.1:${server.port}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const invalid = await fetch(`${base}/api/run`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      prompt: '计划阶段非法值',
      harnessIds: ['a'],
      cwd: dir,
      workspaceIsolation: 'bogus',
    }),
  });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).code, 'workspace_isolation_invalid');
  assert.equal(drafts.list().length, 0, '非法值不应创建草稿');

  const planned = await fetch(`${base}/api/run`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      prompt: '计划阶段保留 task',
      harnessIds: ['a'],
      cwd: dir,
      workspaceIsolation: 'task',
    }),
  });
  assert.equal(planned.status, 202);
  const planBody = await planned.json();
  assert.equal(planBody.draft.defaults.workspaceIsolation, 'task');
  const draft = drafts.get(planBody.draft.id);
  assert.equal(draft.defaults.workspaceIsolation, 'task');

  const confirmed = await fetch(`${base}/api/drafts/${draft.id}/run`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ confirmedRevision: draft.revision, confirm: true }),
  });
  assert.equal(confirmed.status, 201, await confirmed.clone().text());
  assert.equal(starts.length, 1);
  assert.equal(starts[0].workspaceIsolation, 'task', '确认运行沿用计划阶段的隔离值');
});

async function waitRunForTest(store, id) {
  for (let i = 0; i < 500; i += 1) {
    const run = store.get(id);
    if (run && ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(run.state)) return run;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('运行没有在预期时间内结束');
}
