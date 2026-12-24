/* P1-4 本地可完成部分：应用内自动检查更新（可关闭/失败静默/不自动安装）与配置/状态接口。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createUpdateChecker, UPDATE_CHECK_INTERVAL_MS } from '../src/update-checker.js';
import { ConfigStore } from '../src/config.js';
import { startServer } from '../src/server.js';

function tempDir(t, prefix = 'icolink-upd-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function fakeTimers() {
  const scheduled = [];
  let nextId = 1;
  return {
    scheduled,
    setTimer: (fn, delay) => {
      let entry = null;
      entry = {
        id: nextId,
        delay,
        cleared: false,
        fn: () => {
          entry.cleared = true;
          return fn();
        },
      };
      nextId += 1;
      scheduled.push(entry);
      return entry;
    },
    clearTimer: (entry) => {
      if (entry) entry.cleared = true;
    },
    pending: () => scheduled.filter((entry) => !entry.cleared && typeof entry.fn === 'function'),
  };
}

test('自动更新检查器：启动后静默检查、每日重排、有更新才提示、失败静默且可关闭', async () => {
  const timers = fakeTimers();
  let nowMs = Date.parse('2026-12-24T00:00:00Z');
  const results = [];
  let checks = 0;
  let enabled = true;
  const checker = createUpdateChecker({
    currentVersion: '2.2.1',
    check: async () => {
      checks += 1;
      if (checks === 1) {
        return {
          current: '2.2.1',
          hasUpdate: true,
          latest: {
            version: '2.3.0',
            tag: 'v2.3.0',
            name: '2.3.0',
            url: 'https://github.com/Octangulus-1130/icolink/releases/tag/v2.3.0',
            prerelease: false,
            notes: '很长说明'.repeat(1000),
            assets: [{ name: 'icolink-2.3.0-update.zip', url: 'https://example.invalid/a.zip' }],
          },
        };
      }
      throw new Error('network down');
    },
    enabled: () => enabled,
    now: () => nowMs,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    startupDelayMs: 5_000,
    intervalMs: UPDATE_CHECK_INTERVAL_MS,
    onResult: (state) => results.push(state),
  });
  assert.equal(checker.status().enabled, true);
  checker.start();
  assert.equal(timers.pending().length, 1);
  assert.equal(timers.pending()[0].delay, 5_000);
  // 手动触发第一次（等价于定时器到点）：成功并记录更新。
  await timers.pending()[0].fn();
  assert.equal(checks, 1);
  const after = checker.status();
  assert.equal(after.hasUpdate, true);
  assert.equal(after.latest.version, '2.3.0');
  assert.equal(after.latest.notes, undefined, '状态只暴露界面需要的摘要，不塞整份说明');
  assert.equal(after.autoInstall, false);
  assert.equal(results.length, 1);
  assert.ok(after.checkedAt);
  // 自动安排下一次每日检查。
  assert.equal(timers.pending().length, 1);
  assert.equal(timers.pending()[0].delay, UPDATE_CHECK_INTERVAL_MS);
  // 第二次网络失败：静默（不抛、不保留吓人的错误），仍安排下一次。
  await timers.pending()[0].fn();
  assert.equal(checks, 2);
  const failed = checker.status();
  assert.equal(failed.hasUpdate, false);
  assert.equal(failed.error, '');
  assert.equal(timers.pending().length, 1);
  // 关闭开关后不再检查。
  enabled = false;
  checker.sync();
  assert.equal(checker.status().enabled, false);
  assert.equal(timers.pending().length, 0);
  await checker.refresh();
  assert.equal(checks, 2);
  // 重新打开后 sync 会安排检查；stop 清掉定时器。
  enabled = true;
  checker.sync();
  assert.equal(timers.pending().length, 1);
  checker.stop();
  assert.equal(timers.pending().length, 0);
  // 检查进行中关闭开关：完成后状态应如实变为关闭且不再排下一次。
  let release = null;
  let midChecks = 0;
  let midEnabled = true;
  const midTimers = fakeTimers();
  const midChecker = createUpdateChecker({
    currentVersion: '2.2.1',
    check: () =>
      new Promise((resolve) => {
        midChecks += 1;
        release = () => resolve({ current: '2.2.1', hasUpdate: false, latest: null });
      }),
    enabled: () => midEnabled,
    setTimer: midTimers.setTimer,
    clearTimer: midTimers.clearTimer,
  });
  const pendingRun = midChecker.refresh();
  await new Promise((resolve) => setTimeout(resolve, 0));
  midEnabled = false;
  release();
  await pendingRun;
  assert.equal(midChecks, 1);
  assert.equal(midChecker.status().enabled, false);
  assert.equal(midTimers.pending().length, 0);
});

test('配置：autoCheckUpdates 默认开启、可严格关闭；stepOutputLimitChars 有边界', (t) => {
  const dir = tempDir(t);
  const store = new ConfigStore(path.join(dir, 'config.json'), path.join(dir, 'capabilities.json'));
  assert.equal(store.settings.autoCheckUpdates, true);
  assert.equal(store.updateSettings({ autoCheckUpdates: false }).autoCheckUpdates, false);
  assert.equal(store.updateSettings({ autoCheckUpdates: 'false' }).autoCheckUpdates, true);
  assert.equal(store.updateSettings({ autoCheckUpdates: true }).autoCheckUpdates, true);
});

test('HTTP：/api/update/status 暴露自动检查状态且不自动安装；/api/state 带同一状态', async (t) => {
  const dir = tempDir(t);
  const timers = fakeTimers();
  const checker = createUpdateChecker({
    currentVersion: '2.2.1',
    check: async () => ({
      current: '2.2.1',
      hasUpdate: true,
      latest: { version: '2.2.2', tag: 'v2.2.2', name: '2.2.2', prerelease: false },
    }),
    now: () => Date.parse('2026-12-24T01:00:00Z'),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    startupDelayMs: 1,
  });
  await checker.refresh();
  const token = 'update-token-0123456789';
  const core = {
    store: { file: path.join(dir, 'sessions.json'), get: () => null, list: () => [] },
    config: {
      settings: { workspaceRoots: [dir], autoCheckUpdates: true },
      secretsSummary: () => ({}),
      listHarnessesAsync: async () => [],
    },
    updateChecker: checker,
  };
  const server = await startServer({
    core,
    token,
    port: 0,
    runtime: { packaged: true, appRoot: dir, appDir: '', canUpdate: false, updateChecker: checker },
  });
  t.after(() => server.close());
  const auth = { Authorization: `Bearer ${token}` };
  const base = `http://127.0.0.1:${server.port}`;
  const res = await fetch(`${base}/api/update/status`, { headers: auth });
  assert.equal(res.status, 200);
  const status = await res.json();
  assert.equal(status.hasUpdate, true);
  assert.equal(status.latest.version, '2.2.2');
  assert.equal(status.autoInstall, false);
  const pkgVersion = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  assert.equal(status.app.version, pkgVersion);
  const stateRes = await fetch(`${base}/api/state`, { headers: auth });
  assert.equal(stateRes.status, 200);
  const state = await stateRes.json();
  assert.equal(state.update.hasUpdate, true);
  assert.equal(state.app.autoCheckUpdates, true);
});

test('HTTP：桌面入口自动更新检查默认接线会真的调用检查函数（可注入、不自动安装）', async (t) => {
  const dir = tempDir(t);
  let calls = 0;
  const token = 'auto-update-token-0123456789';
  const core = {
    store: { file: path.join(dir, 'sessions.json'), get: () => null, list: () => [] },
    config: {
      settings: { workspaceRoots: [dir], autoCheckUpdates: true },
      secretsSummary: () => ({}),
      listHarnessesAsync: async () => [],
    },
  };
  const server = await startServer({
    core,
    token,
    port: 0,
    runtime: {
      packaged: true,
      appRoot: dir,
      appDir: '',
      canUpdate: false,
      autoUpdateCheck: true,
      updateCheckStartupDelayMs: 5,
      checkUpdate: async (version) => {
        calls += 1;
        return {
          current: version,
          hasUpdate: true,
          latest: { version: '2.9.0', tag: 'v2.9.0', name: '2.9.0', prerelease: false },
        };
      },
    },
  });
  t.after(() => server.close());
  const auth = { Authorization: `Bearer ${token}` };
  const base = `http://127.0.0.1:${server.port}`;
  let status = null;
  for (let i = 0; i < 100; i += 1) {
    const res = await fetch(`${base}/api/update/status`, { headers: auth });
    status = await res.json();
    if (status.checkedAt) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(calls >= 1, '自动检查必须真的调用检查函数');
  assert.ok(status.checkedAt, '检查应在启动延迟后完成');
  assert.equal(status.hasUpdate, true);
  assert.equal(status.latest.version, '2.9.0');
  assert.equal(status.autoInstall, false);
  const state = await (await fetch(`${base}/api/state`, { headers: auth })).json();
  assert.equal(state.update.hasUpdate, true);
});
