import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

import { BACKUP_FORMAT, createBackup, readManifest, restoreBackup, verifyBackup } from '../src/backup.js';
import { broadAclEntries, readAclSddl } from '../src/acl.js';
import { transactionFileFor } from '../src/transaction.js';

function tempDir(t, prefix = 'icolink-backup-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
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

/** 造一份合法备份，再把其中某个路径换掉；返回备份目录。 */
async function tamperWith(t, replace) {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);
  await createBackup({ dataDir, outDir });
  await replace(outDir);
  return outDir;
}

/** 环境不允许建文件链接时返回 false（Windows 未开开发者模式的普通用户）。 */
function symlinkRefused(error) {
  return ['EPERM', 'EACCES', 'UNKNOWN'].includes(error?.code);
}

test('R02 备份源文件是指向目录外的符号链接时，校验与恢复都拒绝', async (t) => {
  const outside = tempDir(t, 'icolink-secret-');
  const secret = path.join(outside, 'secret.txt');
  // 内容与被替换掉的那份完全一致：只靠哈希发现不了，必须先拒链接。
  await fsp.writeFile(secret, '{"version":1}\n');
  let linked = false;

  const outDir = await tamperWith(t, async (dir) => {
    const target = path.join(dir, 'config.json');
    await fsp.rm(target, { force: true });
    try {
      await fsp.symlink(secret, target, 'file');
      linked = true;
    } catch (error) {
      if (!symlinkRefused(error)) throw error;
    }
  });

  if (!linked) {
    t.diagnostic('当前环境不允许创建文件符号链接，跳过文件级用例');
    return;
  }
  await assert.rejects(() => verifyBackup(outDir), /符号链接/);
  const dataDir = tempDir(t);
  await assert.rejects(() => restoreBackup({ backupDir: outDir, dataDir }), /符号链接/);
  // 拒绝必须发生在读内容之前：目录外的文件没有被复制进任何暂存目录。
  assert.equal(fs.existsSync(path.join(dataDir, 'config.json')), false);
});

test('R02 备份里父目录被换成指向外部的链接时拒绝（目录链接同样解析）', async (t) => {
  const outside = tempDir(t, 'icolink-secret-');
  await fsp.writeFile(path.join(outside, 'index.json'), '{"items":[]}\n');

  const outDir = await tamperWith(t, async (dir) => {
    await fsp.rm(path.join(dir, 'artifacts'), { recursive: true, force: true });
    await fsp.symlink(outside, path.join(dir, 'artifacts'), 'junction');
  });

  await assert.rejects(() => verifyBackup(outDir), /符号链接/);
  const dataDir = tempDir(t);
  await assert.rejects(() => restoreBackup({ backupDir: outDir, dataDir }), /符号链接/);
  assert.equal(fs.existsSync(path.join(dataDir, 'artifacts', 'index.json')), false);
});

test('R02 清单本身是符号链接时拒绝', async (t) => {
  let linked = false;
  const outDir = await tamperWith(t, async (dir) => {
    const manifest = path.join(dir, 'manifest.json');
    const real = path.join(dir, 'manifest.real.json');
    await fsp.rename(manifest, real);
    try {
      await fsp.symlink(real, manifest, 'file');
      linked = true;
    } catch (error) {
      if (!symlinkRefused(error)) throw error;
    }
  });
  if (!linked) {
    t.diagnostic('当前环境不允许创建文件符号链接，跳过清单链接用例');
    return;
  }
  await assert.rejects(() => readManifest(outDir), /不是普通文件/);
});

test('R02 清单里的路径被换成目录时拒绝（非普通文件）', async (t) => {
  // 与文件链接命中同一段判断，但在任何平台上都能造出来：Windows 没有
  // 开发者模式时建不了文件链接，这条保证「叶子必须是普通文件」始终被测到。
  const outDir = await tamperWith(t, async (dir) => {
    await fsp.rm(path.join(dir, 'config.json'), { force: true });
    await fsp.mkdir(path.join(dir, 'config.json'));
  });
  await assert.rejects(() => verifyBackup(outDir), /非普通文件/);
  const dataDir = tempDir(t);
  await assert.rejects(() => restoreBackup({ backupDir: outDir, dataDir }), /非普通文件/);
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

test('T02 目标目录上有损坏的事务日志：拒绝恢复，当前数据不动', async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);
  await createBackup({ dataDir, outDir });

  // 模拟上一次恢复到一半、日志还坏了：此时任何新恢复都必须停下来。
  await fsp.writeFile(transactionFileFor(dataDir), '{ broken');
  await assert.rejects(() => restoreBackup({ backupDir: outDir, dataDir }), /未解决的事务/);

  assert.match(await fsp.readFile(path.join(dataDir, 'config.json'), 'utf8'), /"version":1/);
  assert.equal(
    await fsp.readFile(transactionFileFor(dataDir), 'utf8'),
    '{ broken',
    '损坏的日志不能被覆盖或删除',
  );
});

test('T02 恢复成功后不留事务日志与暂存目录', async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);
  await createBackup({ dataDir, outDir });
  await fsp.writeFile(path.join(dataDir, 'newer.json'), '{"new":true}\n');

  await restoreBackup({ backupDir: outDir, dataDir });

  assert.equal(fs.existsSync(transactionFileFor(dataDir)), false, '事务日志必须清掉');
  const base = path.basename(dataDir);
  const leftovers = fs
    .readdirSync(path.dirname(dataDir))
    .filter((name) => name.startsWith(`${base}.`) && name !== `${base}.active`);
  assert.deepEqual(leftovers, [], '不留下 .restore-* / .old-* / .failed-* 之类旁路目录');
});

/* ── T06：备份目录与备份文件的权限保护 ───────────────── */

/*
 * 备份里含凭据，所以「复制完了」不等于「可以报成功」。这里分两套判据：
 * - POSIX：权限位是权威，目录 0700、文件 0600、属主是自己；
 * - Windows：chmod 什么也不做，靠 DACL——目录要断开继承（SDDL 带 D:P）且没有
 *   Everyone / Authenticated Users / Users，子文件继承这套显式 ACE。
 *
 * 失败注入用 deps 替换单个平台调用（真实文件系统上造不出 chmod 失败）；
 * 其余断言仍然落在真实目录上。
 */

const onlyPosix = process.platform === 'win32' ? '该用例在 Windows 上没有权限位语义' : false;
const onlyWindows = process.platform === 'win32' ? false : '该用例只在 Windows 上有 DACL';

/**
 * 故意把目录放开给 Everyone（Windows 前置条件）。
 * 返回 false 表示这台机器读不到 ACL：调用方应 skip，而不是把「读不到」当成合规。
 */
function grantEveryone(dir) {
  execFileSync('icacls', [dir, '/grant', '*S-1-1-0:(OI)(CI)R'], { stdio: 'pipe' });
  let sddl = '';
  for (let attempt = 0; attempt < 5; attempt += 1) {
    sddl = readAclSddl(dir);
    if (broadAclEntries(sddl).includes('Everyone')) return true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  if (!sddl) return false;
  throw new Error(`前置条件未建立：Everyone 已授权，但 SDDL 里解析不到宽主体。SDDL=${sddl}`);
}

function modeOf(target) {
  return fs.statSync(target).mode & 0o777;
}

/** 目录树里所有文件（不含根）。 */
function filesUnder(root) {
  const out = [];
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const next = rel ? path.join(rel, entry.name) : entry.name;
      if (entry.isDirectory()) walk(next);
      else out.push(next);
    }
  };
  walk('');
  return out;
}

test('T06 新建备份目录：目录 0700、文件 0600，子目录同样收紧', { skip: onlyPosix }, async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);

  await createBackup({ dataDir, outDir });

  assert.equal(modeOf(outDir), 0o700, '备份根目录必须只有本人可进');
  assert.equal(modeOf(path.join(outDir, 'artifacts')), 0o700, '子目录也要收紧，不能靠根目录挡');
  for (const rel of filesUnder(outDir)) {
    assert.equal(modeOf(path.join(outDir, rel)), 0o600, `${rel} 必须只有本人可读写`);
  }
});

test('T06 已存在的空目录权限过宽：备份时真正收紧，而不是 mkdir 一下算完', { skip: onlyPosix }, async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);
  await fsp.mkdir(outDir, { recursive: true });
  await fsp.chmod(outDir, 0o777);
  assert.equal(modeOf(outDir), 0o777, '前置条件：旧目录已经放开');

  await createBackup({ dataDir, outDir });

  assert.equal(modeOf(outDir), 0o700, '已存在目录的旧权限必须被真正改掉');
  for (const rel of filesUnder(outDir)) {
    assert.equal(modeOf(path.join(outDir, rel)), 0o600, `${rel} 必须只有本人可读写`);
  }
});

test('T06 目录 chmod 失败：拒绝报告成功，且不留下刚建的空目录', { skip: onlyPosix }, async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);

  await assert.rejects(
    () =>
      createBackup({
        dataDir,
        outDir,
        deps: {
          chmod: async (target, mode) => {
            if (path.resolve(target) === path.resolve(outDir)) {
              throw Object.assign(new Error('EPERM: 模拟 chmod 失败'), { code: 'EPERM' });
            }
            return fsp.chmod(target, mode);
          },
        },
      }),
    /无法收紧备份目录权限/,
  );
  assert.equal(fs.existsSync(outDir), false, '刚建出来又没加固成功的空目录要收掉');
});

test('T06 文件 chmod 失败：拒绝成功，并清掉本次写进去的内容', { skip: onlyPosix }, async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);

  await assert.rejects(
    () =>
      createBackup({
        dataDir,
        outDir,
        deps: {
          chmod: async (target, mode) => {
            if (path.basename(String(target)) === 'config.json') {
              throw Object.assign(new Error('EPERM: 模拟 chmod 失败'), { code: 'EPERM' });
            }
            return fsp.chmod(target, mode);
          },
        },
      }),
    /无法收紧备份文件权限/,
  );
  assert.equal(fs.existsSync(outDir), false, '权限没做到位的半份备份不能留在磁盘上');
});

test('T06 在用户已有的空目录里失败：只清本次文件，目录与原有内容都保留', { skip: onlyPosix }, async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);
  await fsp.mkdir(outDir, { recursive: true, mode: 0o700 });

  await assert.rejects(
    () =>
      createBackup({
        dataDir,
        outDir,
        deps: {
          chmod: async (target, mode) => {
            if (path.basename(String(target)) === 'sessions.json') {
              throw Object.assign(new Error('EACCES: 模拟 chmod 失败'), { code: 'EACCES' });
            }
            return fsp.chmod(target, mode);
          },
        },
      }),
    /无法收紧备份文件权限/,
  );
  assert.equal(fs.existsSync(outDir), true, '用户自己建的目录不能被顺手删掉');
  assert.deepEqual(fs.readdirSync(outDir), [], '本次写进去的文件要清掉');
});

test('T06 输出目录是符号链接：拒绝，不写穿到链接指向的目录', async (t) => {
  const dataDir = tempDir(t);
  const host = tempDir(t);
  const real = path.join(host, 'real');
  await fsp.mkdir(real);
  const link = path.join(host, 'out');
  await seed(dataDir);
  try {
    // Windows 上建目录符号链接要管理员/开发者模式，junction 不需要，而且
    // lstat 同样把它报成符号链接——正好用来验「不写穿」。
    await fsp.symlink(real, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (['EPERM', 'EACCES', 'UNKNOWN'].includes(error?.code)) {
      t.skip('这台机器不允许创建目录链接');
      return;
    }
    throw error;
  }

  await assert.rejects(() => createBackup({ dataDir, outDir: link }), /不能是符号链接/);
  assert.deepEqual(fs.readdirSync(real), [], '链接指向的目录不能被写入任何东西');
});

test('T06 权限校验不通过时不会误删用户原有内容', async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);
  await fsp.mkdir(outDir, { recursive: true });
  await fsp.writeFile(path.join(outDir, 'keep-me.txt'), 'user-data');

  await assert.rejects(() => createBackup({ dataDir, outDir }), /不是空的/);
  assert.equal(await fsp.readFile(path.join(outDir, 'keep-me.txt'), 'utf8'), 'user-data');
});

test('T06 Windows：已存在目录对 Everyone 开放时，备份后 DACL 真正收紧', { skip: onlyWindows }, async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);
  await fsp.mkdir(outDir, { recursive: true });
  if (!grantEveryone(outDir)) {
    t.skip('这台机器读不到 ACL（Get-Acl 返回空），无法建立前置条件');
    return;
  }
  assert.deepEqual(broadAclEntries(readAclSddl(outDir)), ['Everyone'], '前置条件：Everyone 已授权');

  await createBackup({ dataDir, outDir });

  assert.deepEqual(broadAclEntries(readAclSddl(outDir)), [], '备份目录不能继续对 Everyone 开放');
  const sample = path.join(outDir, 'manifest.json');
  assert.deepEqual(broadAclEntries(readAclSddl(sample)), [], '备份文件不能继续对 Everyone 开放');
});

test('T06 Windows：ACL 设置失败时拒绝报告成功', { skip: onlyWindows }, async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);

  await assert.rejects(
    () =>
      createBackup({
        dataDir,
        outDir,
        deps: { pinAcl: () => ({ ok: false, reason: '模拟 icacls 失败' }) },
      }),
    /无法收紧备份目录的 ACL/,
  );
  assert.equal(fs.existsSync(outDir), false, '加固失败的目录不能留在磁盘上');
});

test('T06 Windows：ACL 回读不通过时拒绝报告成功（不看命令退出码）', { skip: onlyWindows }, async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);

  await assert.rejects(
    () =>
      createBackup({
        dataDir,
        outDir,
        deps: {
          // icacls 假装成功，但回读出来的 DACL 还带着 Everyone —— 必须判失败。
          pinAcl: () => ({ ok: true, reason: 'pinned' }),
          readAclMany: (targets) => targets.map(() => 'O:SYG:SYD:(A;;FA;;;WD)'),
          readAcl: () => 'O:SYG:SYD:(A;;FA;;;WD)',
        },
      }),
    /权限保护未完成|权限校验未通过/,
  );
  assert.equal(fs.existsSync(outDir), false);
});

const CLEAN_DIR_SDDL = 'O:SYG:SYD:P(A;;FA;;;SY)(A;;FA;;;BA)';
const BROAD_FILE_SDDL = 'O:SYG:SYD:(A;;FA;;;WD)';

test('T06 Windows：子文件 ACL 没继承到收紧结果时，整份备份作废', { skip: onlyWindows }, async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);

  await assert.rejects(
    () =>
      createBackup({
        dataDir,
        outDir,
        deps: {
          pinAcl: () => ({ ok: true, reason: 'pinned' }),
          readAcl: () => CLEAN_DIR_SDDL,
          // 目录是干净的，但抽样到的子文件还是 Everyone 可读。
          readAclMany: (targets) =>
            targets.map((_, index) => (index === 0 ? CLEAN_DIR_SDDL : BROAD_FILE_SDDL)),
        },
      }),
    /权限校验未通过/,
  );
  assert.equal(fs.existsSync(outDir), false, '子文件没保护住的备份不能留下');
});

test('T06 Windows：用户自己建的空目录里失败时，只清本次文件、目录保留', { skip: onlyWindows }, async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  await seed(dataDir);
  await fsp.mkdir(outDir, { recursive: true });

  await assert.rejects(
    () =>
      createBackup({
        dataDir,
        outDir,
        deps: {
          pinAcl: () => ({ ok: true, reason: 'pinned' }),
          readAcl: () => CLEAN_DIR_SDDL,
          readAclMany: (targets) =>
            targets.map((_, index) => (index === 0 ? CLEAN_DIR_SDDL : BROAD_FILE_SDDL)),
        },
      }),
    /权限校验未通过/,
  );
  assert.equal(fs.existsSync(outDir), true, '用户建的目录不能被顺手删掉');
  assert.deepEqual(fs.readdirSync(outDir), [], '本次写进去的文件要清掉');
});

test('T09 Windows：文件数不超过 64 时逐个核对 DACL，不是只抽 3 个', { skip: onlyWindows }, async (t) => {
  const dataDir = tempDir(t);
  const outDir = path.join(tempDir(t), 'out');
  // 比原来的抽样窗口（3）多：只有把每个文件都核到，才会发现最后一个的问题。
  for (let index = 0; index < 6; index += 1) {
    await fsp.writeFile(path.join(dataDir, `f${index}.json`), `{"i":${index}}\n`);
  }

  const checked = [];
  await assert.rejects(
    () =>
      createBackup({
        dataDir,
        outDir,
        deps: {
          pinAcl: () => ({ ok: true, reason: 'pinned' }),
          readAcl: () => CLEAN_DIR_SDDL,
          readAclMany: (targets) => {
            checked.push(...targets);
            return targets.map((target, index) => {
              if (index === 0) return CLEAN_DIR_SDDL;
              return target.endsWith('f5.json') ? BROAD_FILE_SDDL : CLEAN_DIR_SDDL;
            });
          },
        },
      }),
    /权限校验未通过/,
  );
  assert.ok(
    checked.some((item) => item.endsWith('f5.json')),
    '第 6 个文件也必须被核对',
  );
  assert.equal(fs.existsSync(outDir), false, '没通过校验的备份不能留在磁盘上');
});
