import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'icolink.js');

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-cli-wf-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function runCli(dir, args) {
  return spawnSync(process.execPath, [BIN, 'mcp-clients', ...args], {
    cwd: ROOT,
    env: { ...process.env, ICOLINK_HOME: dir, CONDUCTOR_HOME: dir },
    encoding: 'utf8',
    timeout: 60_000,
  });
}

function readClients(dir) {
  const file = path.join(dir, 'mcp-clients.json');
  assert.equal(fs.existsSync(file), true, '缺少 mcp-clients.json');
  return JSON.parse(fs.readFileSync(file, 'utf8')).clients;
}

test('D-02/D-04 复审：CLI 新工作流权限 flags 可创建、更新保留并拒绝通配白名单', (t) => {
  const dir = tempDir(t);
  const added = runCli(dir, [
    'add',
    'work',
    '--name',
    'Work',
    '--harnesses',
    'claude,codex',
    '--projects',
    'prj_aaaaaaaa,prj_bbbbbbbb',
    '--modes',
    'lead',
    '--actions',
    'read,workflow:read,workflow:run',
    '--workflow-ids',
    'wf_aaaaaaaa,wf_bbbbbbbb',
    '--workflow-projects',
    'prj_aaaaaaaa,prj_bbbbbbbb',
    '--workflow-confirm',
    'true',
    '--max-active',
    '3',
    '--rate',
    '20',
    '--confirm',
    'false',
  ]);
  assert.equal(added.status, 0, `${added.stdout}\n${added.stderr}`);
  const created = readClients(dir).find((item) => item.id === 'work');
  assert.ok(created);
  assert.equal(created.actions.read, true);
  assert.equal(created.actions.dispatch, false);
  assert.equal(created.workflows.read, true);
  assert.equal(created.workflows.run, true);
  assert.deepEqual(created.workflows.allowedIds, ['wf_aaaaaaaa', 'wf_bbbbbbbb']);
  assert.deepEqual(created.workflows.projects, ['prj_aaaaaaaa', 'prj_bbbbbbbb']);
  assert.equal(created.workflows.requireConfirm, true);
  assert.equal(created.limits.maxActiveRuns, 3);
  assert.equal(created.limits.maxDispatchesPerMinute, 20);

  const shown = runCli(dir, ['show', 'work']);
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /workflow:read/);
  assert.match(shown.stdout, /workflow:run/);
  assert.match(shown.stdout, /wf_aaaaaaaa/);
  assert.match(shown.stdout, /prj_aaaaaaaa/);

  // 更新名字不传新 flag：已有工作流权限与项目范围必须原样保留。
  const renamed = runCli(dir, ['add', 'work', '--name', 'Work 2']);
  assert.equal(renamed.status, 0, `${renamed.stdout}\n${renamed.stderr}`);
  const updated = readClients(dir).find((item) => item.id === 'work');
  assert.equal(updated.name, 'Work 2');
  assert.equal(updated.workflows.read, true);
  assert.equal(updated.workflows.run, true);
  assert.deepEqual(updated.workflows.allowedIds, ['wf_aaaaaaaa', 'wf_bbbbbbbb']);
  assert.deepEqual(updated.workflows.projects, ['prj_aaaaaaaa', 'prj_bbbbbbbb']);
  assert.equal(updated.workflows.requireConfirm, true);

  // 显式改成 * 表示沿用 allow.projects 的上限，仍由权限求交集。
  const wildcard = runCli(dir, ['add', 'work', '--workflow-projects', '*']);
  assert.equal(wildcard.status, 0, wildcard.stderr);
  assert.equal(readClients(dir).find((item) => item.id === 'work').workflows.projects, '*');

  const bad = runCli(dir, ['add', 'bad', '--workflow-ids', '*']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /通配/);
  assert.equal(
    readClients(dir).some((item) => item.id === 'bad'),
    false,
  );
});
