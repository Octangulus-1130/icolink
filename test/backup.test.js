import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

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

test('N28 清单里的反斜杠路径被拒绝（Windows 分隔符穿越）', async (t) => {
  const outDir = tempDir(t);
  for (const evil of ['..\\evil.txt', 'sub\\..\\..\\evil.txt', 'C:\\evil.txt', 'a/./b']) {
    await fsp.writeFile(
      path.join(outDir, 'manifest.json'),
      JSON.stringify({
        format: BACKUP_FORMAT,
        app: 'icolink',
        files: [{ path: evil, size: 1, sha256: 'a'.repeat(64) }],
      }),
    );
    await assert.rejects(() => readManifest(outDir), /备份清单/, `${evil} 必须被拒绝`);
  }
});

test('N27 恢复是整体替换：备份里没有的新文件不会残留', async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);
  await createBackup({ dataDir, outDir });

  await fsp.writeFile(path.join(dataDir, 'newer.json'), '{"new":true}\n');
  await restoreBackup({ backupDir: outDir, dataDir });

  await assert.rejects(() => fsp.stat(path.join(dataDir, 'newer.json')), /ENOENT/);
  assert.match(await fsp.readFile(path.join(dataDir, 'config.json'), 'utf8'), /"version":1/);
});

test('N22 恢复不沿目标目录里的符号链接写出数据目录', async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  const outside = tempDir(t, 'icolink-outside-');
  await seed(dataDir);
  await createBackup({ dataDir, outDir });

  // 把 artifacts 换成指向外部的链接。逐文件覆盖会顺着它写到 outside。
  await fsp.rm(path.join(dataDir, 'artifacts'), { recursive: true, force: true });
  await fsp.symlink(outside, path.join(dataDir, 'artifacts'), 'junction');

  await restoreBackup({ backupDir: outDir, dataDir });

  assert.equal(fs.lstatSync(path.join(dataDir, 'artifacts')).isSymbolicLink(), false);
  assert.match(await fsp.readFile(path.join(dataDir, 'artifacts', 'index.json'), 'utf8'), /items/);
  await assert.rejects(() => fsp.stat(path.join(outside, 'index.json')), /ENOENT/);
});

test('N21/N39 有活进程时拒绝备份与恢复', async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);

  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  t.after(() => child.kill());
  const registry = `${dataDir}.active`;
  await fsp.mkdir(registry, { recursive: true });
  await fsp.writeFile(
    path.join(registry, `${child.pid}.json`),
    JSON.stringify({ pid: child.pid, role: '测试服务', startedAt: new Date().toISOString() }),
  );

  await assert.rejects(() => createBackup({ dataDir, outDir }), /仍在运行/);
  const backup = path.join(tempDir(t), 'backup');
  // 先在没有活进程时做一份合法备份，再验证恢复守卫。
  fs.rmSync(registry, { recursive: true, force: true });
  await createBackup({ dataDir, outDir: backup });
  fs.mkdirSync(registry, { recursive: true });
  fs.writeFileSync(
    path.join(registry, `${child.pid}.json`),
    JSON.stringify({ pid: child.pid, role: '测试服务', startedAt: new Date().toISOString() }),
  );
  await assert.rejects(() => restoreBackup({ backupDir: backup, dataDir }), /仍在运行/);
});
