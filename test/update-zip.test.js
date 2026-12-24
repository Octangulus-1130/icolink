/**
 * 更新 ZIP 的打包 → 解包集成测试（N01）。
 *
 * 重点不是「ZIP 能不能读」，而是发布脚本真正产出的那个扁平包经过更新器
 * 解包后，`bin/` 是否还在。之前解包器把第一个路径段当公共前缀，扁平包的
 * `bin/` 被削成 `commands/...` 后整体丢弃；完整性检查只看 package.json 与
 * src/server.js，所以这种残缺包能一路通过并覆盖安装。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { packUpdate } from '../scripts/package-update.mjs';
import { createZip } from '../scripts/zip-dir.mjs';
import { assertSameVersion, installStagedApp, stageUpdateZip, zipRootPrefix } from '../src/update.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-update-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function cleanupStage(t, stage) {
  t.after(() => fs.rmSync(stage, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
}

test('zipRootPrefix：扁平发布包不剥前缀，源码 zipball 才剥', () => {
  assert.equal(
    zipRootPrefix(['package.json', 'bin/icolink.js', 'src/server.js']),
    '',
    '根目录有文件就是扁平包，不能把 bin 当成公共前缀',
  );
  assert.equal(
    zipRootPrefix(['icolink-main/package.json', 'icolink-main/src/server.js']),
    'icolink-main/',
    '所有条目同在一个顶层目录时才剥',
  );
  assert.equal(zipRootPrefix(['a/package.json', 'b/src/server.js']), '', '两个顶层目录说明没有公共前缀');
});

test('N01 真实更新包解包后 bin/ 完整保留', (t) => {
  const dir = tempDir(t);
  const out = path.join(dir, 'icolink-update.zip');
  const packed = packUpdate({ root: ROOT, outFile: out });
  const { stage, version } = stageUpdateZip(fs.readFileSync(out), packed.version);
  cleanupStage(t, stage);

  assert.equal(version, packed.version);
  assert.ok(fs.existsSync(path.join(stage, 'bin', 'icolink.js')), '解包后必须还有 CLI 入口');

  const commands = fs
    .readdirSync(path.join(ROOT, 'bin', 'commands'), { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => `bin/commands/${entry.name}`);
  assert.ok(commands.length > 0, '仓库里应有 bin/commands/*');
  for (const rel of ['bin/report-run.js', 'bin/wait-run.js', ...commands]) {
    assert.ok(fs.existsSync(path.join(stage, ...rel.split('/'))), `解包后缺少 ${rel}`);
  }
  assert.ok(fs.existsSync(path.join(stage, 'src', 'server.js')));
  assert.ok(fs.existsSync(path.join(stage, 'public', 'app.js')));
});

test('N01 带公共前缀的源码 zipball 仍然正常解包', (t) => {
  const dir = tempDir(t);
  const tree = path.join(dir, 'tree');
  const prefix = 'icolink-main';
  write(path.join(tree, prefix, 'package.json'), JSON.stringify({ version: '9.9.9' }));
  write(path.join(tree, prefix, 'src', 'server.js'), '// server\n');
  write(path.join(tree, prefix, 'bin', 'icolink.js'), '// cli\n');

  const zipPath = path.join(dir, 'prefixed.zip');
  createZip({ dir: tree, outFile: zipPath });
  const { stage, version } = stageUpdateZip(fs.readFileSync(zipPath), '9.9.9');
  cleanupStage(t, stage);

  assert.equal(version, '9.9.9');
  assert.ok(fs.existsSync(path.join(stage, 'bin', 'icolink.js')));
  assert.ok(fs.existsSync(path.join(stage, 'src', 'server.js')));
});

test('N25 更新包版本必须与 Release 完全一致', (t) => {
  const dir = tempDir(t);
  const tree = path.join(dir, 'tree');
  write(path.join(tree, 'package.json'), JSON.stringify({ version: '9.9.9' }));
  write(path.join(tree, 'src', 'server.js'), '// server\n');
  write(path.join(tree, 'bin', 'icolink.js'), '// cli\n');

  const zipPath = path.join(dir, 'version.zip');
  createZip({ dir: tree, outFile: zipPath });
  assert.throws(
    () => stageUpdateZip(fs.readFileSync(zipPath), '9.9.8'),
    /不一致/,
    '高版本包也不能冒充低版本 Release',
  );
});

test('N25 包内版本不是合法 SemVer 时拒绝（解析失败不等于相等）', (t) => {
  const dir = tempDir(t);
  const tree = path.join(dir, 'tree');
  // `9.9` 不是 SemVer。旧实现里 compareVersions('9.9','9.9.9') 返回 0，
  // 「完全一致」的检查因此放行了一个版本号根本不成立的包。
  write(path.join(tree, 'package.json'), JSON.stringify({ version: '9.9' }));
  write(path.join(tree, 'src', 'server.js'), '// server\n');
  write(path.join(tree, 'bin', 'icolink.js'), '// cli\n');

  const zipPath = path.join(dir, 'bad-version.zip');
  createZip({ dir: tree, outFile: zipPath });
  assert.throws(
    () => stageUpdateZip(fs.readFileSync(zipPath), '9.9.9'),
    /不是合法的 SemVer/,
    '包内版本非法时必须整包拒绝，而不是按「相等」放过',
  );
  assert.throws(
    () => assertSameVersion('banana', 'banana'),
    /不是合法的 SemVer/,
    '两边都非法同样是非法：不能因为两边一样就认为身份匹配',
  );
});

test('N26 更新安装整体替换：旧版本删掉的文件不会残留', (t) => {
  const dir = tempDir(t);
  const appDir = path.join(dir, 'resources', 'app');
  write(path.join(appDir, 'package.json'), JSON.stringify({ version: '9.9.8' }));
  write(path.join(appDir, 'src', 'server.js'), '// old server\n');
  write(path.join(appDir, 'src', 'old-module.js'), '// removed in 9.9.9\n');
  write(path.join(appDir, 'bin', 'icolink.js'), '// old cli\n');
  write(
    path.join(appDir, 'build-info.json'),
    JSON.stringify({ version: '9.9.8', electron: '33.0.0', fingerprint: 'old' }),
  );

  const stage = path.join(dir, 'stage');
  write(path.join(stage, 'package.json'), JSON.stringify({ version: '9.9.9' }));
  write(path.join(stage, 'src', 'server.js'), '// new server\n');
  write(path.join(stage, 'bin', 'icolink.js'), '// new cli\n');
  write(path.join(stage, 'public', 'app.js'), '// public\n');
  write(path.join(stage, 'desktop', 'main.js'), '// desktop\n');

  installStagedApp(stage, appDir);

  assert.equal(fs.existsSync(path.join(appDir, 'src', 'old-module.js')), false, '旧模块必须消失');
  assert.match(fs.readFileSync(path.join(appDir, 'src', 'server.js'), 'utf8'), /new server/);
  assert.ok(fs.existsSync(path.join(appDir, 'public', 'app.js')));
  assert.ok(fs.existsSync(path.join(appDir, '.fingerprint')));
  const info = JSON.parse(fs.readFileSync(path.join(appDir, 'build-info.json'), 'utf8'));
  assert.equal(info.version, '9.9.9');
  assert.equal(info.electron, '33.0.0', '运行时信息要保留');
  const leftovers = fs
    .readdirSync(path.dirname(appDir))
    .filter((name) => name.startsWith('app.new-') || name.startsWith('app.old-'));
  assert.deepEqual(leftovers, [], '成功安装后不留暂存/旧目录');
});

test('N01 缺少 bin/ 的更新包被拒绝，不覆盖一半', (t) => {
  const dir = tempDir(t);
  const tree = path.join(dir, 'tree');
  write(path.join(tree, 'package.json'), JSON.stringify({ version: '9.9.9' }));
  write(path.join(tree, 'src', 'server.js'), '// server\n');

  const zipPath = path.join(dir, 'broken.zip');
  createZip({ dir: tree, outFile: zipPath });

  assert.throws(
    () => stageUpdateZip(fs.readFileSync(zipPath), '9.9.9'),
    /内容不完整/,
    '残缺包必须整包拒绝，避免桌面端与 CLI 版本不一致',
  );
});
