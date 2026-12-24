/* C01 收尾：审计提出的几条 low 风险。
 *
 * 1. `roots` 形状不对时从 403 退化成 TypeError（旧的 insideAnyRoot 有守卫）；
 * 2. 过宽的根（盘符根 / `/`）在「直接字符串命中」那条路径上没被拦；
 * 3. 未命中回退每次重新 lstat+realpath 所有根——现在按根数组缓存；
 * 4. 死代码 insideAnyRoot 已删除（它导出的正是缺陷 2 的字符串比较）。
 *
 * 别名路径（8.3 短名 / junction）本身已有专门用例，见 artifacts.test.js。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ArtifactManager } from '../src/artifacts/manager.js';
import { ArtifactRegistry } from '../src/artifacts/registry.js';
import { ArtifactError, assertArtifactFile } from '../src/artifacts/validation.js';

function tempDir(t, prefix = 'icolink-c01-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

test('C01 收尾：roots 形状不对时是 403，不是 TypeError', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'x');

  for (const roots of [null, undefined, 'C:\\work', 42, {}, [null, 42]]) {
    await assert.rejects(
      () => assertArtifactFile(file, { roots }),
      (error) =>
        error instanceof ArtifactError && error.code === 'artifact_forbidden' && error.status === 403,
      `roots=${JSON.stringify(roots)} 应当得到 403 artifact_forbidden`,
    );
  }
});

test('C01 收尾：过宽的根即便字符串命中也不构成授权', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'x');
  // 文件当然在本盘根目录之下——纯字符串包含一定成立，这正是要拦的那条捷径。
  const filesystemRoot = path.parse(path.resolve(dir)).root;

  await assert.rejects(
    () => assertArtifactFile(file, { roots: [filesystemRoot] }),
    (error) => error.code === 'artifact_forbidden',
    '盘符根不该因为字符串包含就放行',
  );

  // 同一个文件，换成真实目录就应当通过（没有把正常路径一起拒掉）。
  const ok = await assertArtifactFile(file, { roots: [dir] });
  assert.equal(ok.real, fs.realpathSync.native(file));
});

test('C01 收尾：同一个根数组复用与换数组都得出同一结论', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'x');

  const roots = [dir];
  const first = await assertArtifactFile(file, { roots });
  const second = await assertArtifactFile(file, { roots });
  assert.equal(first.real, second.real, '缓存不该让第二次的结论变样');
  assert.equal(second.root, dir);

  // 换一个内容相同的新数组：缓存按数组对象走，结论不受影响。
  const third = await assertArtifactFile(file, { roots: [dir] });
  assert.equal(third.real, first.real);

  // 根被清空的数组：之前命中过也不能继续放行。
  const empty = [];
  await assertArtifactFile(file, { roots });
  await assert.rejects(
    () => assertArtifactFile(file, { roots: empty }),
    (error) => error.code === 'artifact_forbidden',
  );
});

test('C01 收尾：root 的语义被钉住——命中写法原样返回，real 永远是规范路径', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'x');
  const realFile = fs.realpathSync.native(file);

  // 大小写变体在 Windows 上会「直接字符串命中」（security 的 normalize 会小写化），
  // 在 POSIX 上通常命不中而回退到规范根。两种平台各自断言，但共同的不变量是：
  // root 必须确实包含 real，且 real 必须是规范路径。
  const variant = process.platform === 'win32' ? dir.toUpperCase() : dir;
  const info = await assertArtifactFile(file, { roots: [variant] });

  assert.equal(info.real, realFile, 'real 必须是真实路径');
  assert.equal(info.root, variant, 'root 是命中的那个根字符串，不做额外规范化');
  assert.ok(
    // 用同一个工具函数验证不变量，而不是肉眼比字符串。
    (await import('../src/security.js')).isInsideRoot(info.root, info.real),
    'root 必须确实包含 real',
  );
});

test('C01 收尾：用别名写法做授权根，登记与预览仍走得通', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'in.txt');
  fs.writeFileSync(file, 'hello');

  const registry = new ArtifactRegistry(path.join(dir, 'artifacts.json'));
  const manager = new ArtifactManager({
    registry,
    // 故意给非规范写法（Windows 大小写变体）；manager 的 #roots() 会先规范化，
    // 所以「记录里的 root 长什么样」不影响读取——这条钉的是这个行为。
    resolveRoots: () => [process.platform === 'win32' ? dir.toUpperCase() : dir],
    retentionDays: 30,
  });

  const [entry] = await manager.registerUploads([{ path: file, name: 'in.txt' }]);
  assert.ok(entry.artifactId, '别名根也应该登记成功');

  const preview = await manager.preview(entry.artifactId);
  assert.equal(preview.kind, 'text');
  assert.match(String(preview.text), /hello/, '别名根不应当让预览失效');
});

test('C01 收尾：登记失败的产物拿到明确原因，而不是一个空 id', async (t) => {
  const dir = tempDir(t);
  const outside = tempDir(t, 'icolink-c01-outside-');
  const inside = path.join(dir, 'in.txt');
  const forged = path.join(outside, 'out.txt');
  fs.writeFileSync(inside, '范围内的文件');
  fs.writeFileSync(forged, '范围外的文件');

  const registry = new ArtifactRegistry(path.join(dir, 'artifacts.json'));
  const manager = new ArtifactManager({
    registry,
    resolveRoots: () => [dir],
    retentionDays: 30,
  });

  const result = await manager.registerUploads([
    { path: inside, name: 'in.txt' },
    { path: forged, name: 'out.txt' },
  ]);

  assert.ok(result[0].artifactId, '范围内的文件要登记成功');
  assert.equal(result[0].registered, true);
  assert.equal(result[1].artifactId, '');
  assert.equal(result[1].registered, false);
  assert.equal(result[1].registerReason, 'artifact_forbidden', '失败原因要能说清是哪一类');
});
