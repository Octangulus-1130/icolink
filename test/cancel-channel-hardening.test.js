/**
 * C5-2：Windows 取消通道 DACL 收紧/复核与 baseDir/cancel/文件链接预检。
 *
 * - baseDir 与 cancel/ 拒绝符号链接/Junction/非目录；创建后 realpath 必须仍归属 baseDir；
 * - Windows 上登记 owner 前必须断开继承、去掉 Everyone/Authenticated Users/Users 并回读复核，
 *   失败一律 fail-closed（requestCancel -> channel_unavailable，poller 不登记 owner）；
 * - 注入 ACL 实现覆盖「pin 失败 / 读不到 ACL / 仍存在宽主体」三种 fail-closed 路径；
 * - owner/marker 文件是符号链接时拒绝读取且不跟随、不误删链接目标（平台允许时）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { broadAclEntries, readAclSddl } from '../src/acl.js';
import { createCancelChannel } from '../src/cancel-channel.js';

const onlyWindows = process.platform === 'win32' ? false : '该用例只在 Windows 上有意义';
const RUN_ID = 'run_cancel0001';

function tempDir(t, prefix = 'icolink-cancel-hard-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch {
      /* 清理失败不影响测试结论 */
    }
  });
  return dir;
}

function linkDir(target, link) {
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

/** 给目录授 Everyone，模拟父目录被放宽；读不到 ACL 时返回 false 让用例 skip。 */
function grantEveryone(dir) {
  execFileSync('icacls', [dir, '/grant', '*S-1-1-0:(OI)(CI)R'], { stdio: 'pipe' });
  let sddl = '';
  for (let attempt = 0; attempt < 5; attempt += 1) {
    sddl = readAclSddl(dir);
    if (broadAclEntries(sddl).includes('Everyone')) return true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  if (!sddl) return false;
  throw new Error(`前置条件未建立：Everyone 已授权但 SDDL 读不到宽主体。SDDL=${sddl}`);
}

test('C5-2 预检：baseDir 是链接/Junction 时拒绝，requestCancel 返回 channel_unavailable', (t) => {
  const parent = tempDir(t);
  const realBase = path.join(parent, 'real-data');
  fs.mkdirSync(realBase, { recursive: true, mode: 0o700 });
  const linkedBase = path.join(parent, 'linked-data');
  linkDir(realBase, linkedBase);
  const channel = createCancelChannel({ dataDir: linkedBase, pid: 424242, token: 'a'.repeat(48) });
  assert.throws(() => channel.ensurePrivateDir(), /取消通道|目录/);
  assert.throws(() => channel.registerOwner(), /取消通道|目录/);
  const requested = channel.requestCancel({ runId: RUN_ID, ownerPid: 424242 });
  assert.equal(requested.ok, false);
  assert.equal(requested.reason, 'channel_unavailable');
  assert.equal(fs.existsSync(path.join(realBase, 'cancel')), false, '不能在链接目标里创建 cancel/');
});

test('C5-2 预检：cancel 是链接/Junction 或普通文件时拒绝；正常目录保持私有权限', (t) => {
  const dataDir = tempDir(t);
  const outside = tempDir(t, 'icolink-cancel-outside-');
  const cancelLink = path.join(dataDir, 'cancel');
  linkDir(outside, cancelLink);
  const linked = createCancelChannel({ dataDir, pid: 424242, token: 'b'.repeat(48) });
  assert.throws(() => linked.ensurePrivateDir(), /普通目录|取消通道/);
  const refused = linked.requestCancel({ runId: RUN_ID, ownerPid: 424242 });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'channel_unavailable');
  assert.equal(fs.existsSync(path.join(outside, 'owner-424242.json')), false);

  const fileData = tempDir(t, 'icolink-cancel-filedata-');
  fs.writeFileSync(path.join(fileData, 'cancel'), 'not-a-dir', 'utf8');
  const asFile = createCancelChannel({ dataDir: fileData, pid: 424242, token: 'c'.repeat(48) });
  assert.throws(() => asFile.ensurePrivateDir(), /普通目录|取消通道/);
  assert.equal(asFile.requestCancel({ runId: RUN_ID, ownerPid: 424242 }).reason, 'channel_unavailable');

  const okData = tempDir(t, 'icolink-cancel-okdata-');
  const ok = createCancelChannel({ dataDir: okData, pid: 424242, token: 'd'.repeat(48) });
  t.after(() => ok.disposeOwnerFile());
  ok.registerOwner();
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(okData, 'cancel')).mode & 0o077, 0, 'POSIX 上取消目录应是 0700');
    assert.equal(
      fs.statSync(path.join(okData, 'cancel', 'owner-424242.json')).mode & 0o077,
      0,
      'POSIX 上通道文件应是 0600',
    );
  }
});

test(
  'C5-2 Windows：登记 owner 前收紧 cancel DACL、断开继承、无宽主体且子文件继承',
  { skip: onlyWindows },
  (t) => {
    const dataDir = tempDir(t);
    if (!grantEveryone(dataDir)) {
      t.skip('这台机器读不到 ACL（Get-Acl 返回空），无法建立前置条件');
      return;
    }
    assert.deepEqual(broadAclEntries(readAclSddl(dataDir)), ['Everyone']);
    const channel = createCancelChannel({ dataDir, pid: 424242, token: 'e'.repeat(48) });
    t.after(() => channel.disposeOwnerFile());
    channel.registerOwner();
    const cancelDir = path.join(dataDir, 'cancel');
    const ownerFile = path.join(cancelDir, 'owner-424242.json');
    assert.equal(fs.existsSync(ownerFile), true);
    const cancelSddl = readAclSddl(cancelDir);
    assert.ok(cancelSddl, '必须能回读 cancel 目录 DACL');
    assert.deepEqual(
      broadAclEntries(cancelSddl),
      [],
      'cancel 目录不能留给 Everyone/Authenticated Users/Users',
    );
    assert.match(cancelSddl, /D:P/, 'cancel 目录 DACL 必须断开继承');
    assert.deepEqual(broadAclEntries(readAclSddl(ownerFile)), [], 'owner 子文件不能继承宽主体');

    // 事后把父目录再次放开：已断继承的 cancel/ 与子文件都不应跟着变宽。
    if (!grantEveryone(dataDir)) {
      t.skip('这台机器后续读不到 ACL，无法验证继承断开');
      return;
    }
    assert.deepEqual(broadAclEntries(readAclSddl(cancelDir)), [], 'cancel 不应随父目录放宽');
    assert.deepEqual(broadAclEntries(readAclSddl(ownerFile)), [], 'owner 文件不应随父目录放宽');
  },
);

test('C5-2 注入 ACL：pin 失败 / 读不到 ACL / 仍有宽主体时全部 fail-closed，poller 不登记', (t) => {
  const cases = [
    {
      label: 'pin 失败',
      acl: {
        supported: true,
        __testOnly: true,
        pin: () => ({ ok: false, reason: '模拟 icacls 失败' }),
        readSddl: () => 'D:P(A;;FA;;;SY)',
        broadEntries: broadAclEntries,
      },
    },
    {
      label: '读不到 ACL',
      acl: {
        supported: true,
        __testOnly: true,
        pin: () => ({ ok: true, reason: 'pinned' }),
        readSddl: () => '',
        broadEntries: broadAclEntries,
      },
    },
    {
      label: '仍有宽主体',
      acl: {
        supported: true,
        __testOnly: true,
        pin: () => ({ ok: true, reason: 'pinned' }),
        readSddl: () => 'D:P(A;OICI;FR;;;WD)',
        broadEntries: broadAclEntries,
      },
    },
  ];
  for (const item of cases) {
    const dataDir = tempDir(t, 'icolink-cancel-acl-');
    const channel = createCancelChannel({
      dataDir,
      pid: 424242,
      token: 'f'.repeat(48),
      acl: item.acl,
    });
    assert.throws(() => channel.ensurePrivateDir(), /ACL|权限|取消通道/, item.label);
    assert.throws(() => channel.registerOwner(), /ACL|权限|取消通道/, item.label);
    const requested = channel.requestCancel({ runId: RUN_ID, ownerPid: 424242 });
    assert.equal(requested.ok, false, item.label);
    assert.equal(requested.reason, 'channel_unavailable', item.label);
    assert.equal(fs.existsSync(path.join(dataDir, 'cancel', 'owner-424242.json')), false, item.label);
    const poller = channel.createPoller({ getOwnedRunIds: () => [RUN_ID] });
    assert.equal(poller.start(), false, `${item.label}：poller 不能启动/登记`);
    poller.stop({ dispose: true });
    assert.equal(fs.existsSync(path.join(dataDir, 'cancel', 'owner-424242.json')), false, item.label);
  }
});

test('C5-2 文件符号链接：owner 通道与取消标记都拒绝读取/跟随（平台允许时）', (t) => {
  const dataDir = tempDir(t);
  const outside = tempDir(t, 'icolink-cancel-symtarget-');
  const targetOwner = path.join(outside, 'target.json');
  fs.writeFileSync(targetOwner, JSON.stringify({ schema: 1, pid: 424242, token: 'a'.repeat(48) }), 'utf8');
  const channel = createCancelChannel({ dataDir, pid: 424243, token: 'b'.repeat(48) });
  t.after(() => channel.disposeOwnerFile());
  channel.registerOwner();
  const ownerLink = path.join(dataDir, 'cancel', 'owner-424242.json');
  try {
    fs.symlinkSync(targetOwner, ownerLink, 'file');
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES' || error?.code === 'ENOSYS') {
      t.skip('当前环境不能创建文件符号链接');
      return;
    }
    throw error;
  }
  const requested = channel.requestCancel({ runId: RUN_ID, ownerPid: 424242 });
  assert.equal(requested.ok, false);
  assert.equal(requested.reason, 'owner_channel_invalid');
  assert.equal(
    fs.readFileSync(targetOwner, 'utf8'),
    JSON.stringify({ schema: 1, pid: 424242, token: 'a'.repeat(48) }),
  );

  const targetMarker = path.join(outside, 'marker.json');
  const markerContent = JSON.stringify({
    schema: 1,
    runId: RUN_ID,
    ownerPid: 424243,
    requesterPid: 424244,
    token: 'b'.repeat(48),
    requestedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
  });
  fs.writeFileSync(targetMarker, markerContent, 'utf8');
  const markerLink = path.join(dataDir, 'cancel', `req-${RUN_ID}.json`);
  fs.symlinkSync(targetMarker, markerLink, 'file');
  let called = 0;
  const polled = channel.poll({
    ownedRunIds: [RUN_ID],
    onCancel: () => {
      called += 1;
      return true;
    },
  });
  assert.equal(called, 0, '符号链接标记不能触发取消回调');
  assert.equal(polled.handled.length, 0);
  assert.equal(polled.rejected[0]?.reason, 'invalid');
  assert.equal(fs.readFileSync(targetMarker, 'utf8'), markerContent, '链接目标不能被删改');
});
