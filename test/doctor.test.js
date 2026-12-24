/**
 * 快捷方式目标判定。
 *
 * 这几条断言对应两次真实的误判：第一版按「盘符开头、.exe 结尾」去正则切串，
 * 一条都切不出来；第二版按整串绝对路径做字节匹配，可 IShellLink 把目标拆成
 * 「工作目录 + 相对目标 + 图标」三段，完整的 `C:\…\icolink.exe` 从来没被写进
 * 文件。两次都表现为「明明指向正确却报指向错了」。
 *
 * 所以这里只锁两件事：指向本安装目录时必须判过，指向别处时必须判不过。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { lnkPointsTo } from '../scripts/doctor.mjs';

const INSTALL_DIR = path.join('C:', 'Users', 'someone', 'AppData', 'Local', 'Programs', 'icolink');
const EXE = path.join(INSTALL_DIR, 'icolink.exe');

function tempLnk(t, chunks) {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-lnk-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const file = path.join(dir, 'icolink.lnk');
  writeFileSync(file, Buffer.concat(chunks));
  return file;
}

/** 按真实 .lnk 的形态：目录和文件名分别出现，且相邻段首尾相连。 */
test('目录与 exe 名都在，就判为指向正确', (t) => {
  const file = tempLnk(t, [
    Buffer.from('..\\AppData\\Local\\Programs\\icolink\\icolink.exe', 'utf16le'),
    Buffer.from(INSTALL_DIR, 'utf16le'),
    Buffer.from(`${path.join(INSTALL_DIR, 'resources', 'app', 'public', 'icolink.ico')}`, 'utf16le'),
  ]);
  assert.equal(lnkPointsTo(file, EXE), true);
});

test('ANSI 存的 LocalBasePath 也认', (t) => {
  const file = tempLnk(t, [
    Buffer.from(INSTALL_DIR, 'latin1'),
    Buffer.from('\u0000\u0000', 'latin1'),
    Buffer.from('icolink.exe', 'utf16le'),
  ]);
  assert.equal(lnkPointsTo(file, EXE), true);
});

test('指向别的目录时判不过', (t) => {
  const other = path.join('C:', 'Users', 'someone', 'Desktop', 'Workbuddy', 'dist', 'icolink');
  const file = tempLnk(t, [Buffer.from(other, 'utf16le'), Buffer.from('icolink.exe', 'utf16le')]);
  assert.equal(lnkPointsTo(file, EXE), false);
});

test('只有 exe 名、目录对不上时判不过', (t) => {
  const file = tempLnk(t, [Buffer.from('icolink.exe', 'utf16le')]);
  assert.equal(lnkPointsTo(file, EXE), false);
});

test('文件读不到时判不过，而不是抛异常', () => {
  const missing = path.join(tmpdir(), 'icolink-does-not-exist', 'icolink.lnk');
  assert.equal(lnkPointsTo(missing, EXE), false);
});
