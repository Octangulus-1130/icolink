import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { collectGitSnapshot, resolveAllowedDir } from '../src/git-snapshot.js';

function tempDir(t, prefix = 'icolink-git-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

const HAS_GIT = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')} 失败：${result.stderr}`);
  return result.stdout.trim();
}

function initRepo(dir) {
  git(dir, ['init']);
  git(dir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  git(dir, ['config', 'user.email', 'test@example.invalid']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n', 'utf8');
  git(dir, ['add', 'a.txt']);
  git(dir, ['commit', '-m', 'init']);
}

test('D1 Git 快照：临时仓库采集分支/HEAD/干净状态且不暴露绝对路径或文件名', async (t) => {
  if (!HAS_GIT) return t.skip('本机没有 git');
  const parent = tempDir(t);
  const repo = path.join(parent, 'repo');
  fs.mkdirSync(repo);
  initRepo(repo);
  const head = git(repo, ['rev-parse', 'HEAD']);
  const snapshot = await collectGitSnapshot({ cwd: repo, roots: [parent] });
  assert.equal(snapshot.available, true);
  assert.equal(snapshot.readOnly, true);
  assert.equal(snapshot.isRepo, true);
  assert.equal(snapshot.branch, 'main');
  assert.equal(snapshot.head, head);
  assert.ok(snapshot.shortHead.length >= 7);
  assert.equal(snapshot.dirty, false);
  assert.equal(snapshot.repoRoot, '.');
  const json = JSON.stringify(snapshot);
  assert.equal(json.includes(repo), false, '快照不能带绝对路径');
  assert.equal(snapshot.changes.total, 0);
});

test('D1 Git 快照：脏状态只给有界计数、不暴露敏感文件名正文', async (t) => {
  if (!HAS_GIT) return t.skip('本机没有 git');
  const parent = tempDir(t);
  const repo = path.join(parent, 'repo');
  fs.mkdirSync(repo);
  initRepo(repo);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'changed\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'secret-client-name.txt'), 'untracked\n', 'utf8');
  const snapshot = await collectGitSnapshot({ cwd: repo, roots: [parent] });
  assert.equal(snapshot.available, true);
  assert.equal(snapshot.dirty, true);
  assert.equal(snapshot.changes.untracked, 1);
  assert.equal(snapshot.changes.modified + snapshot.changes.unstaged >= 1, true);
  assert.equal(JSON.stringify(snapshot).includes('secret-client-name'), false);
  assert.equal(JSON.stringify(snapshot).includes('a.txt'), false);

  const sub = path.join(repo, 'nested');
  fs.mkdirSync(sub);
  const nested = await collectGitSnapshot({ cwd: sub, roots: [parent] });
  assert.equal(nested.available, true);
  assert.equal(nested.repoRoot, '..');
});

test('D1 Git 快照：非 git 目录、缺失目录与越界路径明确降级', async (t) => {
  const parent = tempDir(t);
  const plain = path.join(parent, 'plain');
  fs.mkdirSync(plain);
  const notGit = await collectGitSnapshot({ cwd: plain, roots: [parent] });
  assert.equal(notGit.available, false);
  assert.equal(notGit.isRepo, false);
  assert.equal(notGit.reason, 'not_git');

  const missing = await collectGitSnapshot({ cwd: path.join(parent, 'missing'), roots: [parent] });
  assert.equal(missing.available, false);
  assert.equal(missing.reason, 'missing');

  const other = tempDir(t, 'icolink-git-outside-');
  const outside = await collectGitSnapshot({ cwd: other, roots: [parent] });
  assert.equal(outside.available, false);
  assert.equal(outside.reason, 'not_allowed');

  const noCwd = await collectGitSnapshot({ cwd: '', roots: [parent] });
  assert.equal(noCwd.available, false);
  assert.equal(noCwd.reason, 'no_cwd');
});

test('D1 Git 快照：符号链接/junction 越界被拒绝', async (t) => {
  const parent = tempDir(t);
  const outside = tempDir(t, 'icolink-git-target-');
  const link = path.join(parent, 'escape');
  try {
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    return t.skip(`当前环境无法创建目录链接：${error.code || error.message}`);
  }
  const resolved = resolveAllowedDir(link, [parent]);
  assert.equal(resolved.ok, false);
  assert.equal(resolved.reason, 'not_allowed');
  const snapshot = await collectGitSnapshot({ cwd: link, roots: [parent] });
  assert.equal(snapshot.available, false);
  assert.equal(snapshot.reason, 'not_allowed');
});

test('D1 Git 快照：固定只读参数、无 shell、最小环境且不泄露父进程密钥', async (t) => {
  const parent = tempDir(t);
  const calls = [];
  process.env.ICOLINK_TEST_GIT_SECRET = 'should-not-leak';
  t.after(() => {
    delete process.env.ICOLINK_TEST_GIT_SECRET;
  });
  const fakeSpawn = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    const sub = args[args.indexOf('-C') + 2];
    setImmediate(() => {
      if (sub === 'rev-parse' && args.includes('--show-toplevel')) child.stdout.end(`${parent}\n`);
      else if (sub === 'rev-parse') child.stdout.end(`${'a'.repeat(40)}\n`);
      else if (sub === 'symbolic-ref') child.stdout.end('main\n');
      else child.stdout.end('');
      child.emit('close', 0, null);
    });
    return child;
  };
  const snapshot = await collectGitSnapshot({ cwd: parent, roots: [parent], spawnImpl: fakeSpawn });
  assert.equal(snapshot.available, true);
  assert.ok(calls.length >= 4);
  for (const call of calls) {
    assert.equal(call.command, 'git');
    assert.equal(call.options.shell, false);
    assert.equal(call.args[0], '--no-optional-locks');
    const forbidden = ['checkout', 'commit', 'push', 'fetch', 'merge', 'reset', 'pull', 'clone'];
    for (const op of forbidden) assert.equal(call.args.includes(op), false, `不应调用 ${op}`);
    const sub = call.args[call.args.indexOf('-C') + 2];
    assert.ok(['rev-parse', 'symbolic-ref', 'status'].includes(sub));
    assert.equal(call.options.env.ICOLINK_TEST_GIT_SECRET, undefined);
    assert.equal(call.options.env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(call.options.env.GIT_OPTIONAL_LOCKS, '0');
  }
});

test('D1 Git 快照：目录名里的 shell 元字符不会被执行', async (t) => {
  if (!HAS_GIT) return t.skip('本机没有 git');
  const parent = tempDir(t);
  const marker = `pwned-${process.pid}-${Date.now()}`;
  const repo = path.join(parent, `repo;touch ${marker}`);
  fs.mkdirSync(repo);
  initRepo(repo);
  const snapshot = await collectGitSnapshot({ cwd: repo, roots: [parent] });
  assert.equal(snapshot.available, true);
  assert.equal(snapshot.branch, 'main');
  assert.equal(fs.existsSync(path.join(process.cwd(), marker)), false);
  assert.equal(fs.existsSync(path.join(parent, marker)), false);
});

test('D1 Git 快照：超时/错误/输出过大均降级为 reason，不抛异常', async (t) => {
  const parent = tempDir(t);
  const makeChild = (onData) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
    };
    onData?.(child);
    return child;
  };

  const timeout = await collectGitSnapshot({
    cwd: parent,
    roots: [parent],
    timeoutMs: 20,
    spawnImpl: () => makeChild(),
  });
  assert.equal(timeout.available, false);
  assert.equal(timeout.reason, 'timeout');

  const missingGit = await collectGitSnapshot({
    cwd: parent,
    roots: [parent],
    spawnImpl: () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {};
      setImmediate(() => child.emit('error', Object.assign(new Error('missing'), { code: 'ENOENT' })));
      return child;
    },
  });
  assert.equal(missingGit.available, false);
  assert.equal(missingGit.reason, 'git_unavailable');

  const tooLarge = await collectGitSnapshot({
    cwd: parent,
    roots: [parent],
    maxStatusBytes: 64,
    spawnImpl: (_command, args) => {
      const child = makeChild();
      const sub = args[args.indexOf('-C') + 2];
      setImmediate(() => {
        if (sub === 'status') {
          child.stdout.write('?? ' + 'x'.repeat(200) + '\0');
        } else if (args.includes('--show-toplevel')) {
          child.stdout.end(`${parent}\n`);
          child.emit('close', 0, null);
        } else if (sub === 'rev-parse') {
          child.stdout.end(`${'b'.repeat(40)}\n`);
          child.emit('close', 0, null);
        } else {
          child.stdout.end('main\n');
          child.emit('close', 0, null);
        }
      });
      return child;
    },
  });
  assert.equal(tooLarge.available, false);
  assert.equal(tooLarge.reason, 'output_too_large');
});
