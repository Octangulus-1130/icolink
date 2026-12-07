/* Windows ACL 专项测试。
 *
 * 背景：`chmod` 在 NTFS 上只改「只读」属性位，`0o700` 在 Windows 上什么也没
 * 发生。所以这里验的是真实 DACL：通过 SDDL 断言「本机所有用户」这类宽主体
 * 是否还在，而不是看 mode。
 *
 * 只在 Windows 跑。POSIX 那一侧的行为由 board 里既有的 mode 断言覆盖，两边
 * 不互相代替。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import {
  ACL_SUPPORTED,
  broadAclEntries,
  pinWindowsAcl,
  readAclSddl,
  resetAclCacheForTest,
  waitForAclPins,
} from '../src/acl.js';
import { atomicWriteJson } from '../src/util.js';
import { Board } from '../src/board.js';

const onlyWindows = process.platform === 'win32' ? false : '该用例只在 Windows 上有意义';

function tempDir(t) {
  const dir = path.join(os.tmpdir(), `icolink-acl-${randomUUID()}`);
  fs.mkdirSync(dir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 故意把目录放开给 Everyone，模拟「父目录被放宽」的机器。 */
function grantEveryone(dir) {
  execFileSync('icacls', [dir, '/grant', '*S-1-1-0:(OI)(CI)R'], { stdio: 'pipe' });
}

test('ACL_SUPPORTED 与平台一致', () => {
  assert.equal(ACL_SUPPORTED, process.platform === 'win32');
});

test('pinWindowsAcl 去掉 Everyone，目录仍可正常写入', { skip: onlyWindows }, (t) => {
  const dir = tempDir(t);
  grantEveryone(dir);
  assert.deepEqual(broadAclEntries(readAclSddl(dir)), ['Everyone'], '前置条件：Everyone 已授权');

  resetAclCacheForTest();
  const result = pinWindowsAcl(dir, { force: true });
  assert.equal(result.ok, true, `收紧失败：${result.reason}`);

  assert.deepEqual(broadAclEntries(readAclSddl(dir)), [], '收紧后不该还有 Everyone');
  // 收紧不能把自己锁在门外：写一个文件验证仍然可用。
  fs.writeFileSync(path.join(dir, 'probe.txt'), 'ok');
  assert.equal(fs.readFileSync(path.join(dir, 'probe.txt'), 'utf8'), 'ok');
});

test('pinWindowsAcl 幂等：重复调用不报错、不改变结论', { skip: onlyWindows }, (t) => {
  const dir = tempDir(t);
  resetAclCacheForTest();
  assert.equal(pinWindowsAcl(dir).ok, true);
  const first = readAclSddl(dir);
  assert.equal(pinWindowsAcl(dir, { force: true }).ok, true, '第二次仍应成功');
  assert.equal(readAclSddl(dir), first, '重复收紧不该改出不同的 DACL');
  assert.deepEqual(broadAclEntries(first), []);
});

test('broadAclEntries 不把 deny 和 Administrators 算成宽主体', { skip: onlyWindows }, (t) => {
  tempDir(t);
  // 只断言解析逻辑本身：SY/BA 是正常主体，不该被当成问题。
  assert.deepEqual(broadAclEntries('D:(D;OICI;FR;;;WD)'), [], 'deny Everyone 不是风险');
  assert.deepEqual(broadAclEntries('D:(A;OICI;FR;;;AU)'), ['Authenticated Users']);
});

test('配置目录写入时即固定 ACL：atomicWriteJson 不依赖继承', { skip: onlyWindows }, async (t) => {
  const dir = tempDir(t);
  grantEveryone(dir);
  resetAclCacheForTest();
  atomicWriteJson(path.join(dir, 'config.json'), { hello: 'world' }, 0o600, { pinAcl: true });
  // 落盘不等 icacls（见 acl.js 的异步收紧），测试必须等后台排队的动作完成。
  await waitForAclPins();
  assert.deepEqual(broadAclEntries(readAclSddl(dir)), [], '配置文件所在目录不能留给 Everyone');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')).hello, 'world');
});

test('Board 建根目录与运行目录时固定 ACL', { skip: onlyWindows }, async (t) => {
  const root = path.join(os.tmpdir(), `icolink-acl-board-${randomUUID()}`);
  fs.mkdirSync(root, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  grantEveryone(root);
  assert.deepEqual(broadAclEntries(readAclSddl(root)), ['Everyone'], '前置条件：根目录已放开');

  resetAclCacheForTest();
  const board = new Board({ root });
  // 构造函数里的 hardenTree 就该把根目录的 DACL 固定下来（后台执行）。
  await waitForAclPins();
  assert.deepEqual(broadAclEntries(readAclSddl(root)), [], '根目录不该继续依赖父目录的继承');

  const dir = board.open('run_acl00001', { prompt: '任务' });
  await waitForAclPins();
  assert.ok(dir, '黑板应当正常打开');
  assert.ok(dir.startsWith(root), '运行目录要在根目录内');
  // 运行目录继承了根目录的显式 ACE，同样不该带宽主体。
  assert.deepEqual(broadAclEntries(readAclSddl(dir)), [], '运行目录不该出现宽主体');
});

test('运行目录创建后不再随父目录继承放宽', { skip: onlyWindows }, async (t) => {
  const root = path.join(os.tmpdir(), `icolink-acl-board-${randomUUID()}`);
  fs.mkdirSync(root, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  resetAclCacheForTest();
  const board = new Board({ root });
  const dir = board.open('run_acl00002', { prompt: '任务' });
  await waitForAclPins();
  assert.ok(dir);

  // 事后把根目录放开——已经被固定的运行目录不该跟着变宽。
  grantEveryone(root);
  assert.deepEqual(broadAclEntries(readAclSddl(dir)), [], '运行目录的 ACE 已是显式项，不该随父目录放宽');
});
