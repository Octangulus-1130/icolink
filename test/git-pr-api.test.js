import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';

function tempDir(t, prefix = 'icolink-gitapi-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

const HAS_GIT = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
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

async function boot(t, core) {
  const token = 'git-token';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const auth = { Authorization: `Bearer ${token}` };
  return { base, auth };
}

function fakeCore(run, roots) {
  return {
    config: {
      settings: { workspaceRoots: roots },
      mergeHarnesses: () => [],
      listHarnessesAsync: async () => [],
    },
    projects: { get: () => null, rootsFor: () => roots },
    store: { get: (id) => (id === run.id ? run : null) },
    artifacts: { list: () => [{ path: path.join(run.cwd || '', 'out', 'result.md'), size: 4 }] },
  };
}

test('D1 API：GET git 与 pr-draft 对 git 仓库运行返回只读快照和脱敏草稿', async (t) => {
  if (!HAS_GIT) return t.skip('本机没有 git');
  const parent = tempDir(t);
  const repo = path.join(parent, 'repo');
  fs.mkdirSync(repo);
  initRepo(repo);
  fs.writeFileSync(path.join(repo, 'untracked-drop.txt'), 'x', 'utf8');
  const run = {
    id: 'run_gitapi0001',
    title: '检查 Git 集成',
    prompt: 'token=sk-api-secret-1234567890abcdef 做检查',
    mode: 'lead',
    state: 'COMPLETED',
    outcome: 'ok',
    cwd: repo,
    workspace: repo,
    harnessIds: ['codex'],
    createdAt: '2026-12-26T01:00:00.000Z',
    synthesis: { output: `结论：见 ${repo}\\out\\result.md` },
    steps: [{ id: 'stp1', name: '检查', state: 'COMPLETED', output: '完成' }],
    userDecision: { decision: 'accepted', note: '可以合并' },
  };
  const { base, auth } = await boot(t, fakeCore(run, [parent]));

  const gitRes = await fetch(`${base}/api/runs/${run.id}/git`, { headers: auth });
  assert.equal(gitRes.status, 200);
  const gitBody = await gitRes.json();
  assert.equal(gitBody.available, true);
  assert.equal(gitBody.branch, 'main');
  assert.equal(gitBody.dirty, true);
  assert.equal(JSON.stringify(gitBody).includes(repo), false);
  assert.equal(JSON.stringify(gitBody).includes('untracked-drop.txt'), false);

  const draftRes = await fetch(`${base}/api/runs/${run.id}/pr-draft`, { headers: auth });
  assert.equal(draftRes.status, 200);
  const draftBody = await draftRes.json();
  assert.equal(draftBody.draftOnly, true);
  assert.equal(draftBody.autoSubmit, false);
  assert.match(draftBody.markdown, /检查 Git 集成/);
  assert.equal(draftBody.markdown.includes('sk-api-secret'), false);
  assert.equal(draftBody.markdown.includes(repo), false);
  assert.equal(JSON.stringify(draftBody).includes('sk-api-secret'), false);

  const mdRes = await fetch(`${base}/api/runs/${run.id}/pr-draft.md`, { headers: auth });
  assert.equal(mdRes.status, 200);
  assert.match(mdRes.headers.get('content-type') || '', /text\/markdown/);
  assert.match(mdRes.headers.get('content-disposition') || '', /pr-draft-run_gitapi0001\.md/);
  const md = await mdRes.text();
  assert.match(md, /草稿/);
  assert.equal(md.includes('sk-api-secret'), false);

  const unauth = await fetch(`${base}/api/runs/${run.id}/git`);
  assert.equal(unauth.status, 401);
});

test('D1 API：非 git 目录与旧运行/越界目录明确降级而非报错', async (t) => {
  const parent = tempDir(t);
  const plain = path.join(parent, 'plain');
  fs.mkdirSync(plain);
  const outside = tempDir(t, 'icolink-gitapi-out-');
  const runPlain = {
    id: 'run_gitapi0002',
    prompt: '非git',
    mode: 'lead',
    state: 'COMPLETED',
    cwd: plain,
    workspace: plain,
    createdAt: '2026-12-26T01:00:00.000Z',
  };
  const runOld = {
    id: 'run_gitapi0003',
    prompt: '旧运行',
    mode: 'lead',
    state: 'COMPLETED',
    cwd: outside,
    workspace: outside,
    createdAt: '2026-12-26T01:00:00.000Z',
  };
  const runNoCwd = {
    id: 'run_gitapi0004',
    prompt: '没有目录',
    mode: 'lead',
    state: 'COMPLETED',
    createdAt: '2026-12-26T01:00:00.000Z',
  };
  const runs = new Map([
    [runPlain.id, runPlain],
    [runOld.id, runOld],
    [runNoCwd.id, runNoCwd],
  ]);
  const core = {
    config: {
      settings: { workspaceRoots: [parent] },
      mergeHarnesses: () => [],
      listHarnessesAsync: async () => [],
    },
    projects: { get: () => null, rootsFor: () => [parent] },
    store: { get: (id) => runs.get(id) || null },
    artifacts: { list: () => [] },
  };
  const { base, auth } = await boot(t, core);

  const plainRes = await fetch(`${base}/api/runs/${runPlain.id}/git`, { headers: auth });
  assert.equal(plainRes.status, 200);
  const plainBody = await plainRes.json();
  assert.equal(plainBody.available, false);
  assert.equal(plainBody.reason, 'not_git');

  const outsideRes = await fetch(`${base}/api/runs/${runOld.id}/git`, { headers: auth });
  assert.equal(outsideRes.status, 200);
  assert.equal((await outsideRes.json()).reason, 'not_allowed');

  const noCwdRes = await fetch(`${base}/api/runs/${runNoCwd.id}/git`, { headers: auth });
  assert.equal(noCwdRes.status, 200);
  assert.equal((await noCwdRes.json()).reason, 'no_cwd');

  const draftRes = await fetch(`${base}/api/runs/${runPlain.id}/pr-draft`, { headers: auth });
  assert.equal(draftRes.status, 200);
  const draftBody = await draftRes.json();
  assert.equal(draftBody.draftOnly, true);
  assert.match(draftBody.markdown, /not_git|未检测到 Git/);

  const missingRes = await fetch(`${base}/api/runs/run_missing99/git`, { headers: auth });
  assert.equal(missingRes.status, 404);
});
