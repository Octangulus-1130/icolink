/**
 * E：已装目录 `安装说明.txt` 必须与当前版本一致；由打包脚本按 package.json 版本生成，
 * 重建时自动更新旧版脚本生成的说明，但不覆盖用户自建说明。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { installNoteText, syncInstallNote } from '../scripts/install-note.mjs';

test('E 安装说明：按当前版本生成，包含数据/备份/卸载/体检与签名现状指引', () => {
  const note = installNoteText('2.4.0');
  assert.match(note, /^icolink 2\.4\.0 · 便携版（Windows x64）/);
  assert.ok(note.includes('%USERPROFILE%\\.icolink'));
  assert.ok(note.includes('icolink.cmd backup'));
  assert.ok(note.includes('icolink.cmd restore'));
  assert.ok(note.includes('icolink.cmd doctor'));
  assert.ok(note.includes('docs/operations') || note.includes('签名'));
  assert.equal(note.includes('2.0.0-beta.12'), false);
});

test('E 安装说明同步：缺失或旧版脚本生成时更新，用户自建说明不被覆盖', (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-note-')));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });
  const target = path.join(dir, '安装说明.txt');
  assert.equal(syncInstallNote(dir, '2.4.0'), true);
  assert.ok(fs.readFileSync(target, 'utf8').startsWith('icolink 2.4.0'));

  fs.writeFileSync(target, 'icolink 2.0.0-beta.12 · 便携版（Windows x64）\n旧说明', 'utf8');
  assert.equal(syncInstallNote(dir, '2.4.0'), true);
  assert.ok(fs.readFileSync(target, 'utf8').startsWith('icolink 2.4.0'));

  fs.writeFileSync(target, '主人自己的安装笔记\n不要覆盖', 'utf8');
  assert.equal(syncInstallNote(dir, '2.4.0'), false);
  assert.equal(fs.readFileSync(target, 'utf8'), '主人自己的安装笔记\n不要覆盖');
});
