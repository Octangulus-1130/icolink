import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createBackup } from '../src/backup.js';
import { collectDoctor } from '../src/doctor.js';

function tempDir(t, prefix = 'icolink-doctor-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

const bigDisk = async () => ({ bavail: 200, bsize: 10 * 1024 * 1024 });

async function seed(dataDir, { triggers = [] } = {}) {
  await fsp.writeFile(path.join(dataDir, 'config.json'), '{"harnesses":[]}\n');
  await fsp.writeFile(path.join(dataDir, 'sessions.json'), '{"runs":[{"id":"run_1"}]}\n');
  await fsp.writeFile(path.join(dataDir, 'workflows.json'), '{"items":[]}\n');
  await fsp.writeFile(path.join(dataDir, 'projects.json'), '{"items":[]}\n');
  await fsp.writeFile(path.join(dataDir, 'triggers.json'), JSON.stringify({ items: triggers }));
}

function byId(report, id) {
  return report.checks.find((item) => item.id === id);
}

test('体检：数据、Harness、审计与备份都正常时通过', async (t) => {
  const dataDir = tempDir(t);
  const backupRoot = tempDir(t, 'icolink-backups-');
  await seed(dataDir);
  const outDir = path.join(backupRoot, 'b1');
  await createBackup({ dataDir, outDir, now: Date.now() });

  const report = await collectDoctor({
    dataDir,
    version: '2.0.0-beta.5',
    harnesses: [{ id: 'claude', name: 'Claude', detected: true }],
    audit: { writable: true, lastError: '' },
    backupRoot,
    now: Date.now(),
    statfs: bigDisk,
  });

  assert.equal(report.ok, true);
  assert.equal(report.failures, 0);
  assert.equal(byId(report, 'data').level, 'ok');
  assert.equal(byId(report, 'harnesses').level, 'ok');
  assert.equal(byId(report, 'audit').level, 'ok');
  assert.equal(byId(report, 'backup').level, 'ok');
});

test('体检：配置损坏时失败', async (t) => {
  const dataDir = tempDir(t);
  await seed(dataDir);
  await fsp.writeFile(path.join(dataDir, 'config.json'), '{ broken');

  const report = await collectDoctor({
    dataDir,
    harnesses: [{ id: 'claude', detected: true }],
    backupRoot: path.join(dataDir, 'no-backups'),
    statfs: bigDisk,
  });
  assert.equal(report.ok, false);
  assert.equal(byId(report, 'config').level, 'fail');
  assert.ok(report.failures >= 1);
});

test('体检：没有 Harness、没有备份、启用触发器时给提醒而不是失败', async (t) => {
  const dataDir = tempDir(t);
  await seed(dataDir, { triggers: [{ id: 'trg_1', enabled: true }] });

  const report = await collectDoctor({
    dataDir,
    harnesses: [{ id: 'claude', detected: false }],
    audit: { writable: true },
    backupRoot: path.join(dataDir, 'no-backups'),
    statfs: bigDisk,
  });
  assert.equal(report.ok, true, '提醒不应让医生失败');
  assert.equal(byId(report, 'harnesses').level, 'warn');
  assert.equal(byId(report, 'backup').level, 'warn');
  assert.equal(byId(report, 'triggers').level, 'warn');
  assert.ok(report.warnings >= 3);
});

test('体检：数据目录不可写时失败', async (t) => {
  const parent = tempDir(t);
  const notADir = path.join(parent, 'file-in-the-way');
  await fsp.writeFile(notADir, 'x');

  const report = await collectDoctor({
    dataDir: notADir,
    harnesses: [{ id: 'claude', detected: true }],
    backupRoot: path.join(parent, 'no-backups'),
    statfs: bigDisk,
  });
  assert.equal(report.ok, false);
  assert.equal(byId(report, 'data').level, 'fail');
});

test('体检：没有未完成事务时是 ok，换了名的现场没收回时提醒', async (t) => {
  const dataDir = tempDir(t);
  await seed(dataDir);
  const base = {
    harnesses: [{ id: 'claude', detected: true }],
    backupRoot: path.join(tempDir(t, 'icolink-backups-'), 'none'),
    statfs: bigDisk,
  };
  const clean = await collectDoctor({ dataDir, ...base });
  assert.equal(byId(clean, 'transaction').level, 'ok');

  // 模拟「换名做到一半」：日志停在 OLD_MOVED，旧目录还在。
  const old = path.join(path.dirname(dataDir), `${path.basename(dataDir)}.old-test`);
  await fsp.mkdir(old, { recursive: true });
  await fsp.writeFile(
    `${dataDir}.txn.json`,
    JSON.stringify({
      version: 2,
      id: 't',
      kind: 'update',
      target: dataDir,
      stage: `${dataDir}.new-test`,
      old,
      expect: { kind: 'update', fingerprint: 'a'.repeat(64) },
      state: 'OLD_MOVED',
    }),
  );
  const broken = await collectDoctor({ dataDir, ...base });
  assert.equal(byId(broken, 'transaction').level, 'warn');
  assert.match(byId(broken, 'transaction').title, /没有收尾/);

  // 日志损坏：不能当成「没有事务」，必须 fail 并要求人工看。
  await fsp.writeFile(`${dataDir}.txn.json`, '{ not json');
  const corrupt = await collectDoctor({ dataDir, ...base });
  assert.equal(byId(corrupt, 'transaction').level, 'fail');
  assert.match(byId(corrupt, 'transaction').title, /损坏/);
});
