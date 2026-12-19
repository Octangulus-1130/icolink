/* 安装目录覆盖与「默认命令不落库」的配置层回归测试。
 *
 * 从 test/config.test.js 拆出（避免后者超过 lint 的 800 行上限）；覆盖：
 *   - 手选安装目录的保存 / 替换 / 清空，以及非法（相对路径、UNC、设备路径、
 *     超长、带引号 / %）与不存在目录的拒绝；
 *   - 保存详情页时原样提交的默认命令名（claude / codex）不被存成覆盖，
 *     否则会把按手选目录找到的绝对路径顶回命令名；读配置时自愈丢弃旧记录；
 *   - 读配置时丢弃非法的安装目录记录。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { ConfigStore } from '../src/config.js';

function freshStore() {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-test-'));
  const file = path.join(dir, 'config.json');
  // 能力画像也放临时目录：自检类用例会写能力缓存，绝不能碰用户的 ~/.icolink。
  const store = new ConfigStore(file, path.join(dir, 'capabilities.json'));
  return { store, file, dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const pick = (store, id) => store.listHarnesses().find((item) => item.id === id);

test('用户手选安装目录：保存、替换、清空，非法值或不存在目录被拒绝', () => {
  const { store, file, dir, done } = freshStore();
  const chosen = mkdtempSync(path.join(tmpdir(), 'icolink-chosen-'));
  try {
    const expected = path.resolve(chosen);
    const saved = store.updateOverride('claude', { installDir: chosen });
    assert.equal(saved.installDir, expected);
    assert.equal(pick(store, 'claude').installDir, expected);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).overrides.claude.installDir, expected);

    // 空串与 null 都能清掉覆盖。
    store.updateOverride('claude', { installDir: '' });
    assert.equal(pick(store, 'claude').installDir || '', '');
    store.updateOverride('claude', { installDir: chosen });
    store.updateOverride('claude', { installDir: null });
    assert.equal(pick(store, 'claude').installDir || '', '');

    for (const bad of [
      'relative/dir',
      '%LOCALAPPDATA%\\WorkBuddy',
      `${chosen}"bad`,
      '\\\\server\\share\\dir',
      '//server/share/dir',
      '\\\\?\\C:\\Windows',
      `${chosen}${path.sep}${'a'.repeat(400)}`,
    ]) {
      assert.throws(
        () => store.updateOverride('claude', { installDir: bad }),
        (error) => error.code === 'install_dir_invalid',
        `应拒绝：${bad.slice(0, 60)}`,
      );
    }
    assert.throws(
      () => store.updateOverride('claude', { installDir: path.join(dir, 'does-not-exist') }),
      (error) => error.code === 'install_dir_missing',
    );
    const plainFile = path.join(dir, 'plain.txt');
    writeFileSync(plainFile, 'x', 'utf8');
    assert.throws(
      () => store.updateOverride('claude', { installDir: plainFile }),
      (error) => error.code === 'install_dir_missing',
      '文件不是安装目录',
    );
  } finally {
    rmSync(chosen, { recursive: true, force: true });
    done();
  }
});

test('详情页原样提交的默认命令名不落成覆盖：手选安装目录后保存仍能检测到', () => {
  const { store, file, done } = freshStore();
  const chosen = mkdtempSync(path.join(tmpdir(), 'icolink-defaultcmd-'));
  try {
    const exe = path.join(chosen, process.platform === 'win32' ? 'claude.cmd' : 'claude');
    writeFileSync(exe, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', 'utf8');
    if (process.platform !== 'win32') chmodSync(exe, 0o755);
    // 详情页保存时会把表单里的「启动命令」输入框（模板 = claude）一起提交回来。
    store.updateOverride('claude', {
      command: 'claude',
      args: ['-p', '{prompt}'],
      installDir: chosen,
      timeoutMs: 300_000,
    });
    const claude = pick(store, 'claude');
    assert.equal(claude.detected, true, '保存后仍应按手选目录检测到');
    assert.equal(claude.resolvedEntry, exe);
    assert.equal(claude.command, exe);
    assert.equal(claude.commandTemplate, 'claude');
    assert.equal(
      'command' in (JSON.parse(readFileSync(file, 'utf8')).overrides.claude || {}),
      false,
      '默认命令名不该被存成覆盖',
    );
  } finally {
    rmSync(chosen, { recursive: true, force: true });
    done();
  }
});

test('读取配置时丢弃等于预设默认命令的覆盖（历史保存留下的模板命令），避免把手选目录找到的路径顶掉', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-test-'));
  const file = path.join(dir, 'config.json');
  try {
    writeFileSync(
      file,
      JSON.stringify({ overrides: { claude: { command: 'claude' }, gemini: { command: 'gemini' } } }),
      'utf8',
    );
    const store = new ConfigStore(file, path.join(dir, 'capabilities.json'));
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(saved.overrides?.claude?.command, undefined);
    assert.equal(saved.overrides?.gemini?.command, undefined);
    assert.equal(pick(store, 'claude').commandTemplate, 'claude');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('布局预设特意改回纯命令名时保留覆盖（如 codex 强制走 PATH）；纯 CLI 预设的默认命令仍不落库', () => {
  const { store, file, done } = freshStore();
  try {
    store.updateOverride('codex', { command: 'codex' });
    store.updateOverride('claude', { command: 'claude' });
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(
      saved.overrides?.codex?.command,
      'codex',
      'codex 的布局默认是 {entry}，填 codex 是显式走 PATH',
    );
    assert.equal(saved.overrides?.claude?.command, undefined, 'claude 的默认命令就是 claude，不落覆盖');
  } finally {
    done();
  }
});

test('布局预设经 plain 路径命中时，保存默认命令名不会把手选目录结果顶掉（codex/ollama）', () => {
  const { store, done } = freshStore();
  const chosen = mkdtempSync(path.join(tmpdir(), 'icolink-plainsave-'));
  try {
    for (const [id, fileName, versionText] of [
      ['codex', process.platform === 'win32' ? 'codex.cmd' : 'codex', 'codex-cli 9.9.9'],
      ['ollama', process.platform === 'win32' ? 'ollama.cmd' : 'ollama', 'ollama version 9.9.9'],
    ]) {
      const exe = path.join(chosen, fileName);
      writeFileSync(
        exe,
        process.platform === 'win32'
          ? `@echo off\r\necho ${versionText}\r\n`
          : `#!/bin/sh\necho ${versionText}\n`,
        'utf8',
      );
      if (process.platform !== 'win32') chmodSync(exe, 0o755);
      // 详情页保存：提交的启动命令仍是模板（预设默认命令名）+ 手选安装目录。
      store.updateOverride(id, { command: id === 'codex' ? 'codex' : 'ollama', installDir: chosen });
      const item = pick(store, id);
      assert.equal(item.detected, true, `${id} 保存后仍应检测到`);
      assert.equal(item.resolvedEntry, exe);
      assert.equal(item.command, exe, `${id} 的命令应是找到的绝对路径，而不是纯命令名`);
      assert.equal(item.installSource, 'user');
    }
  } finally {
    rmSync(chosen, { recursive: true, force: true });
    done();
  }
});

test('读取配置时丢弃非法的安装目录记录，不留下永远匹配不到的死路径', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-test-'));
  const file = path.join(dir, 'config.json');
  try {
    writeFileSync(
      file,
      JSON.stringify({ overrides: { claude: { installDir: 'relative/dir' } }, custom: [] }),
      'utf8',
    );
    const store = new ConfigStore(file, path.join(dir, 'capabilities.json'));
    assert.equal(pick(store, 'claude').installDir || '', '');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(saved.overrides?.claude?.installDir, undefined, '非法记录应被回写清理');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
