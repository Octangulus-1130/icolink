import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'icolink.js');

function setup(t) {
  const dataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-cli-p1-')));
  const ws = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-cli-p1-ws-')));
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    fs.rmSync(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const script = path.join(dataDir, 'fake-harness.mjs');
  fs.writeFileSync(
    script,
    'if (process.argv.includes("--version")) { console.log("1.0.0"); process.exit(0); }\n' +
      'let input = ""; process.stdin.on("data", (d) => { input += d; });\n' +
      'process.stdin.on("end", () => { console.log("fake-ok"); });\n',
  );
  fs.writeFileSync(
    path.join(dataDir, 'config.json'),
    JSON.stringify({
      version: 1,
      settings: { workspaceRoots: [ws], maxConcurrent: 2, defaultTimeoutMs: 10_000 },
      secrets: {},
      custom: [
        {
          id: 'custom_fake',
          name: 'Fake',
          command: process.execPath,
          args: [script],
          versionArgs: [script, '--version'],
          promptTransport: 'stdin',
          timeoutMs: 10_000,
        },
      ],
      overrides: {},
    }),
  );
  const env = { ...process.env, ICOLINK_HOME: dataDir, CONDUCTOR_HOME: dataDir };
  const cli = (args) =>
    spawnSync(process.execPath, [BIN, ...args], { cwd: ROOT, env, encoding: 'utf8', timeout: 60_000 });
  return { dataDir, ws, cli };
}

test('CLI 确认门：icolink run 无 --confirm 退出码 2 只出草稿；--confirm 运行并写入 draft/确认字段', (t) => {
  const { dataDir, ws, cli } = setup(t);
  const planned = cli(['run', '写一个简短说明', '--with', 'custom_fake', '--cwd', ws]);
  assert.equal(planned.status, 2, `${planned.stdout}\n${planned.stderr}`);
  assert.match(planned.stdout, /草稿 drf_[a-z0-9]{12}/);
  assert.match(planned.stdout, /尚未运行/);
  assert.match(planned.stdout, /--confirm/);
  const runsDir = path.join(dataDir, 'runs');
  assert.equal(
    fs.existsSync(runsDir) ? fs.readdirSync(runsDir).filter((n) => n.endsWith('.json')).length : 0,
    0,
    '未确认不启动 run',
  );
  const draftsFile = JSON.parse(fs.readFileSync(path.join(dataDir, 'drafts.json'), 'utf8'));
  assert.equal(draftsFile.drafts.length, 1);
  const draft = draftsFile.drafts[0];
  assert.match(draft.id, /^drf_[a-z0-9]{12}$/);
  assert.match(draft.threadId, /^thr_[a-z0-9]{12}$/);
  assert.equal(draft.status, undefined, 'status 是派生字段不落盘');

  // drafts run 无 --confirm 也拒绝且退出码 2
  const noConfirm = cli(['drafts', 'run', draft.id, '--revision', '1']);
  assert.equal(noConfirm.status, 2);
  assert.equal(
    fs.existsSync(runsDir) ? fs.readdirSync(runsDir).filter((n) => n.endsWith('.json')).length : 0,
    0,
  );

  const ran = cli(['drafts', 'run', draft.id, '--revision', '1', '--confirm']);
  assert.equal(ran.status, 0, `${ran.stdout}\n${ran.stderr}`);
  const files = fs.readdirSync(runsDir).filter((n) => n.endsWith('.json'));
  assert.equal(files.length, 1);
  const record = JSON.parse(fs.readFileSync(path.join(runsDir, files[0]), 'utf8'));
  assert.equal(record.state, 'COMPLETED');
  assert.equal(record.draftId, draft.id);
  assert.equal(record.draftRevision, 1);
  assert.equal(record.confirmedBy, 'local-user');
  assert.match(record.confirmedHash, /^[a-f0-9]{64}$/);
  assert.equal(record.graphVersion, 1);
  assert.equal(record.origin.kind, 'user');
  assert.equal(record.threadId, draft.threadId);

  const got = cli(['drafts', 'get', draft.id, '--json']);
  assert.equal(got.status, 0);
  const detail = JSON.parse(got.stdout);
  assert.equal(detail.draft.status, 'consumed');
  assert.equal(detail.draft.confirmedHash, record.confirmedHash);
});

test('CLI threads new 只建草稿；icolink run --confirm 直接确认并运行', (t) => {
  const { dataDir, ws, cli } = setup(t);
  const created = cli(['threads', 'new', '实现登录页', '--with', 'custom_fake', '--cwd', ws, '--json']);
  assert.equal(created.status, 0, `${created.stdout}\n${created.stderr}`);
  const payload = JSON.parse(created.stdout);
  assert.match(payload.thread.id, /^thr_[a-z0-9]{12}$/);
  assert.equal(payload.draft.status, 'draft');
  const runsDir = path.join(dataDir, 'runs');
  assert.equal(
    fs.existsSync(runsDir) ? fs.readdirSync(runsDir).filter((n) => n.endsWith('.json')).length : 0,
    0,
  );

  const shown = cli(['threads', 'show', payload.thread.id]);
  assert.equal(shown.status, 0);
  assert.match(shown.stdout, /轮次 1 \[draft\]/);

  const ran = cli(['run', '实现登录页', '--with', 'custom_fake', '--cwd', ws, '--confirm']);
  assert.equal(ran.status, 0, `${ran.stdout}\n${ran.stderr}`);
  const files = fs.readdirSync(runsDir).filter((n) => n.endsWith('.json'));
  assert.equal(files.length, 1);
  const record = JSON.parse(fs.readFileSync(path.join(runsDir, files[0]), 'utf8'));
  assert.equal(record.state, 'COMPLETED');
  assert.equal(record.draftRevision, 1);
  assert.equal(record.origin.kind, 'user');
});
