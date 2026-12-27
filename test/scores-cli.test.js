import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'icolink.js');
const SECRET = '秘密指令CLI不该输出 sk-cli-secret-1234567890abcdef';

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-scores-cli-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function runCli(dir, args) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT,
    env: { ...process.env, ICOLINK_HOME: dir, CONDUCTOR_HOME: dir },
    encoding: 'utf8',
    timeout: 60_000,
  });
}

function seed(dir) {
  const now = new Date().toISOString();
  const run = {
    id: 'run_cliscore01',
    kind: 'run',
    mode: 'lead',
    state: 'COMPLETED',
    outcome: 'ok',
    projectId: 'prj_aaaa111111111111',
    prompt: SECRET,
    createdAt: now,
    updatedAt: now,
    endedAt: now,
    graph: {
      tasks: [
        {
          id: 't1',
          title: '秘密标题',
          description: '秘密描述',
          status: 'COMPLETED',
          assignedHarness: 'alpha',
          requires: ['coding'],
          attempts: 1,
          reviews: [{ status: 'PASS', independenceOk: true }],
          artifacts: [],
          history: [],
        },
      ],
    },
    steps: [
      {
        id: 'stp_1',
        harnessId: 'alpha',
        taskId: 't1',
        role: 'maker',
        deliverable: true,
        state: 'COMPLETED',
        output: '秘密输出正文',
        durationMs: 100,
        usage: { tokens: 5, costUsd: 0.01, tokensSource: 'measured', costSource: 'measured' },
      },
    ],
    quality: { verdict: 'ok' },
  };
  fs.writeFileSync(path.join(dir, 'sessions.json'), JSON.stringify({ version: 1, runs: [run] }), 'utf8');
}

test('CLI scores：--json 纯 JSON、筛选与隐私脱敏；错误走 stderr', (t) => {
  const dir = tempDir(t);
  seed(dir);
  const json = runCli(dir, ['scores', '--json']);
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.scores.policyVersion, '1.0-batch1');
  assert.equal(parsed.scores.harnesses[0].harnessId, 'alpha');
  for (const secret of [SECRET, '秘密输出正文', '秘密标题', '秘密描述', 'sk-cli-secret']) {
    assert.equal(json.stdout.includes(secret), false, `CLI 输出不应含 ${secret}`);
  }

  const human = runCli(dir, ['scores', '--days', '30']);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /alpha/);
  assert.match(human.stdout, /reliability/);

  const harnessIdFlag = runCli(dir, ['scores', '--harnessId', 'alpha', '--json']);
  assert.equal(harnessIdFlag.status, 0, harnessIdFlag.stderr);
  assert.equal(JSON.parse(harnessIdFlag.stdout).scores.scope.harnessId, 'alpha');

  const filtered = runCli(dir, ['scores', '--harness', 'alpha', '--role', 'maker', '--days', '7', '--json']);
  assert.equal(filtered.status, 0, filtered.stderr);
  assert.equal(JSON.parse(filtered.stdout).scores.scope.harnessId, 'alpha');
  assert.equal(JSON.parse(filtered.stdout).scores.scope.selection.role, 'maker');

  const bad = runCli(dir, ['scores', '--project', 'bad', '--json']);
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout.trim(), '');
  assert.match(bad.stderr, /项目 id 不合法/);

  const badDays = runCli(dir, ['scores', '--days', 'abc']);
  assert.equal(badDays.status, 1);
  assert.match(badDays.stderr, /days/);
});

test('CLI scores explain：输出维度公式/先验实证权重/样本摘要，缺失 harness 报错', (t) => {
  const dir = tempDir(t);
  seed(dir);
  const explained = runCli(dir, ['scores', 'explain', 'alpha', '--days', '30', '--json']);
  assert.equal(explained.status, 0, explained.stderr);
  const parsed = JSON.parse(explained.stdout);
  assert.equal(parsed.explain.harnessId, 'alpha');
  assert.equal(parsed.explain.dimensions.length, 6);
  assert.ok(parsed.explain.samples.length >= 1);
  assert.equal(parsed.explain.rejectedReasons.length, 0);
  assert.equal(explained.stdout.includes(SECRET), false);
  assert.equal(explained.stdout.includes('秘密输出正文'), false);

  const human = runCli(dir, ['scores', 'explain', 'alpha']);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /reliability/);
  assert.match(human.stdout, /先验/);

  const missing = runCli(dir, ['scores', 'explain']);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout.trim(), '');
  assert.match(missing.stderr, /harness id/);
});
