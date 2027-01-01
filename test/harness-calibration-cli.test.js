import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'icolink.js');
const SECRET = '秘密指令-不要出现在校准 CLI sk-proj-1234567890abcdef';

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-cal-cli-')));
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

function seedRuns(dir) {
  const now = new Date().toISOString();
  const runs = [
    {
      id: 'run_calcli001',
      kind: 'run',
      mode: 'lead',
      state: 'COMPLETED',
      outcome: 'ok',
      cwd: dir,
      workspace: dir,
      prompt: SECRET,
      title: '校准 CLI 运行',
      createdAt: now,
      updatedAt: now,
      endedAt: now,
      graph: {
        tasks: [
          {
            id: 't1',
            title: '秘密标题',
            status: 'COMPLETED',
            assignedHarness: 'alpha',
            requires: ['coding'],
            reviews: [{ status: 'PASS', independenceOk: true }],
            artifacts: ['out.md'],
            expectedOutput: ['out.md'],
            assignmentAudit: [
              {
                taskId: 't1',
                bucket: 'coding|lead|maker',
                role: 'maker',
                policyVersion: '1.0-batch1',
                at: now,
                override: '',
                chosen: 'alpha',
                exploration: true,
                reasonCode: 'exploration_sample',
                candidateCount: 2,
                rejectedCount: 0,
                fallbackFrom: '',
                candidates: [],
              },
            ],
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
          durationMs: 120,
          usage: { tokens: null, costUsd: null, tokensSource: 'unknown', costSource: 'unknown' },
        },
      ],
      quality: { verdict: 'ok' },
    },
    {
      id: 'run_calcli002',
      kind: 'trial',
      mode: 'lead',
      state: 'COMPLETED',
      outcome: 'ok',
      cwd: dir,
      workspace: dir,
      prompt: SECRET,
      title: '校准 CLI 试运行',
      createdAt: now,
      updatedAt: now,
      endedAt: now,
      graph: {
        tasks: [
          {
            id: 'tt1',
            title: '试运行任务',
            status: 'COMPLETED',
            assignedHarness: 'alpha',
            requires: ['coding'],
            reviews: [{ status: 'PASS', independenceOk: true }],
            artifacts: ['out.md'],
            expectedOutput: ['out.md'],
          },
        ],
      },
      steps: [
        {
          id: 'stp_t',
          harnessId: 'alpha',
          taskId: 'tt1',
          role: 'maker',
          deliverable: true,
          state: 'COMPLETED',
          output: '试运行输出',
          durationMs: 120,
          usage: { tokens: 2, costUsd: 0.01, tokensSource: 'measured', costSource: 'measured' },
        },
      ],
    },
  ];
  fs.writeFileSync(path.join(dir, 'sessions.json'), JSON.stringify({ version: 1, runs }), 'utf8');
}

test('CLI 校准：--json 纯 JSON，人类摘要含样本/先验/探索/留出/费用/建议，校准别名与参数校验', (t) => {
  const dir = tempDir(t);
  seedRuns(dir);

  const jsonOut = runCli(dir, ['scores', 'calibration', '--days', '30', '--json']);
  assert.equal(jsonOut.status, 0, jsonOut.stderr);
  const parsed = JSON.parse(jsonOut.stdout);
  assert.ok(parsed.calibration);
  assert.equal(parsed.calibration.readOnly, true);
  assert.equal(parsed.calibration.holdout.trialCount, 1);
  assert.equal(parsed.calibration.exploration.explorationCount, 1);
  assert.equal(jsonOut.stdout.includes(SECRET), false);
  assert.equal(jsonOut.stdout.includes('秘密输出正文'), false);

  const alias = runCli(dir, ['scores', 'calibrate', '--days=30', '--json']);
  assert.equal(alias.status, 0, alias.stderr);
  assert.equal(JSON.parse(alias.stdout).calibration.schema, 1);

  const human = runCli(dir, ['scores', 'calibration', '--days', '30']);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /样本/);
  assert.match(human.stdout, /先验/);
  assert.match(human.stdout, /探索/);
  assert.match(human.stdout, /留出/);
  assert.match(human.stdout, /费用/);
  assert.match(human.stdout, /建议|注意/);
  assert.equal(human.stdout.includes(SECRET), false);
  assert.equal(human.stdout.includes('秘密输出正文'), false);

  const bad = runCli(dir, ['scores', 'calibration', '--days', 'abc']);
  assert.notEqual(bad.status, 0);
  assert.equal(bad.stdout.trim(), '');
  assert.match(bad.stderr, /days/);

  const filtered = runCli(dir, ['scores', 'calibration', '--project', 'bad']);
  assert.notEqual(filtered.status, 0);

  const help = runCli(dir, ['help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /scores calibration/);
});
