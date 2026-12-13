import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { BACKUP_FORMAT, createBackup, readManifest, restoreBackup, verifyBackup } from '../src/backup.js';

function tempDir(t, prefix = 'icolink-backup-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function seed(dataDir) {
  await fsp.mkdir(path.join(dataDir, 'artifacts'), { recursive: true });
  await fsp.mkdir(path.join(dataDir, 'tmp'), { recursive: true });
  await fsp.writeFile(path.join(dataDir, 'config.json'), '{"version":1}\n');
  await fsp.writeFile(path.join(dataDir, 'sessions.json'), '{"runs":[{"id":"run_1"}]}\n');
  await fsp.writeFile(path.join(dataDir, 'artifacts', 'index.json'), '{"items":[]}\n');
  await fsp.writeFile(path.join(dataDir, 'mcp-idempotency.json.lock.abc'), 'lock');
  await fsp.writeFile(path.join(dataDir, 'tmp', 'junk.bin'), 'junk');
}

test('备份：包含数据文件，跳过锁与 tmp', async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);

  const { manifest } = await createBackup({ dataDir, outDir, version: '2.0.0-beta.5' });
  const paths = manifest.files.map((item) => item.path).sort();
  assert.deepEqual(paths, ['artifacts/index.json', 'config.json', 'sessions.json']);
  assert.equal(manifest.format, BACKUP_FORMAT);
  assert.equal(manifest.version, '2.0.0-beta.5');
  assert.equal(manifest.totals.files, 3);

  const checked = await verifyBackup(outDir);
  assert.equal(checked.ok, true);
  assert.deepEqual(checked.missing, []);
  assert.deepEqual(checked.tampered, []);
});

test('备份：拒绝写入非空目录', async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);
  await fsp.mkdir(outDir, { recursive: true });
  await fsp.writeFile(path.join(outDir, 'existing.txt'), 'x');
  await assert.rejects(() => createBackup({ dataDir, outDir }), /不是空的/);
});

test('校验：文件被篡改时拒绝，并列出差异', async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);
  await createBackup({ dataDir, outDir });

  await fsp.writeFile(path.join(outDir, 'config.json'), '{"tampered":true}\n');
  const checked = await verifyBackup(outDir);
  assert.equal(checked.ok, false);
  assert.deepEqual(checked.tampered, ['config.json']);
});

test('校验：清单里的越界路径被拒绝', async (t) => {
  const outDir = tempDir(t);
  await fsp.writeFile(
    path.join(outDir, 'manifest.json'),
    JSON.stringify({
      format: BACKUP_FORMAT,
      app: 'icolink',
      files: [{ path: '../evil.txt', size: 1, sha256: 'a'.repeat(64) }],
    }),
  );
  await assert.rejects(() => readManifest(outDir), /越界路径/);
});

test('恢复：覆盖当前文件，并先给当前数据留一份安全备份', async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  const backupRoot = tempDir(t, 'icolink-backups-');
  await seed(dataDir);
  await createBackup({ dataDir, outDir });

  await fsp.writeFile(path.join(dataDir, 'config.json'), '{"changed":true}\n');
  const result = await restoreBackup({ backupDir: outDir, dataDir, backupRoot });
  assert.equal(result.restored, 3);
  assert.ok(result.safetyBackup, '应生成恢复前备份');
  assert.match(await fsp.readFile(path.join(dataDir, 'config.json'), 'utf8'), /"version":1/);

  const safety = await verifyBackup(result.safetyBackup);
  assert.equal(safety.ok, true);
  assert.match(await fsp.readFile(path.join(result.safetyBackup, 'config.json'), 'utf8'), /"changed":true/);
});

test('恢复：全新目录直接展开，没有安全备份', async (t) => {
  const source = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(source);
  await createBackup({ dataDir: source, outDir });

  const fresh = path.join(tempDir(t), 'fresh-data');
  const result = await restoreBackup({ backupDir: outDir, dataDir: fresh });
  assert.equal(result.restored, 3);
  assert.equal(result.safetyBackup, null);
  assert.match(await fsp.readFile(path.join(fresh, 'sessions.json'), 'utf8'), /run_1/);
});
