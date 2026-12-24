/**
 * 快捷方式写手（desktop/shortcut.js）。
 *
 * 这里不开 Electron：shell 是注入的，用一个假实现把「交给系统的那组参数」
 * 和「落盘之后怎么验收」都钉住。真机的 IShellLink 行为靠一次性冒烟
 * （npm run shortcut）覆盖，没有别的办法在单元测试里复刻。
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  assertShortcutName,
  DEFAULT_NAME,
  parseShortcutArgs,
  SHORTCUT_FLAG,
  shortcutOptions,
  writeShortcut,
} from '../desktop/shortcut.js';

function tempRoot(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-shortcut-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

/** 假 shell：记下参数，并按指定体积造一个文件，模拟 IShellLink 的落盘。 */
function fakeShell({ bytes = 700, result = true, throws = '' } = {}) {
  const calls = [];
  return {
    calls,
    writeShortcutLink(lnkPath, action, options) {
      calls.push({ lnkPath, action, options });
      if (throws) throw new Error(throws);
      mkdirSync(path.dirname(lnkPath), { recursive: true });
      writeFileSync(lnkPath, Buffer.alloc(bytes));
      return result;
    },
  };
}

// 快捷方式本身是 Windows 的东西。绝大多数用例靠注入的假 shell，与平台无关；
// 但涉及 `path.dirname('C:\\...')` 的那条只在 Windows 上成立——POSIX 的 path
// 不把反斜杠当分隔符，整串会被当成一个文件名，dirname 得到 '.'。
const onlyWindows = process.platform === 'win32' ? false : '快捷方式的路径语义只在 Windows 上成立';

test('参数里 cwd 取 exe 所在目录：成品靠它定位同级的 resources/', { skip: onlyWindows }, () => {
  const options = shortcutOptions({ exePath: 'C:\\Apps\\icolink\\icolink.exe', appRoot: '' });
  assert.equal(options.target, 'C:\\Apps\\icolink\\icolink.exe');
  assert.equal(options.cwd, 'C:\\Apps\\icolink');
});

test('找不到专门图标时退回 exe 自带图标，而不是留一个空字符串', (t) => {
  const root = tempRoot(t);
  const options = shortcutOptions({ exePath: 'C:\\Apps\\icolink\\icolink.exe', appRoot: root });
  assert.equal(options.icon, 'C:\\Apps\\icolink\\icolink.exe');
});

test('有 public/icolink.ico 就用它', (t) => {
  const root = tempRoot(t);
  mkdirSync(path.join(root, 'public'), { recursive: true });
  const ico = path.join(root, 'public', 'icolink.ico');
  writeFileSync(ico, Buffer.alloc(4));

  const options = shortcutOptions({ exePath: 'C:\\Apps\\icolink\\icolink.exe', appRoot: root });
  assert.equal(options.icon, ico);
});

test('没有 exePath 直接报错，不去猜一个路径', () => {
  assert.throws(() => shortcutOptions({ exePath: '', appRoot: '' }), /缺少可执行文件路径/);
});

test('写入时用 create 模式，否则旧的错指向会留下来', (t) => {
  const root = tempRoot(t);
  const shell = fakeShell();
  const lnkPath = path.join(root, 'icolink.lnk');

  const result = writeShortcut({
    shell,
    lnkPath,
    exePath: 'C:\\Apps\\icolink\\icolink.exe',
    appRoot: root,
  });

  assert.equal(shell.calls.length, 1);
  assert.equal(shell.calls[0].action, 'create');
  assert.equal(shell.calls[0].lnkPath, lnkPath);
  assert.equal(result.size, 700);
  assert.equal(statSync(lnkPath).size, 700);
});

test('系统返回 false 要当失败，不能静默当成功', (t) => {
  const root = tempRoot(t);
  const shell = fakeShell({ result: false });
  assert.throws(
    () => writeShortcut({ shell, lnkPath: path.join(root, 'a.lnk'), exePath: 'C:\\a\\icolink.exe' }),
    /系统拒绝了写入/,
  );
});

test('落盘文件太小要报错：300 字节那种只写了 LinkInfo，Shell 不认', (t) => {
  const root = tempRoot(t);
  const shell = fakeShell({ bytes: 300 });
  assert.throws(
    () => writeShortcut({ shell, lnkPath: path.join(root, 'a.lnk'), exePath: 'C:\\a\\icolink.exe' }),
    /不像有效的快捷方式/,
  );
});

test('shell 抛错时带上原因，别只说失败了', (t) => {
  const root = tempRoot(t);
  const shell = fakeShell({ throws: '拒绝访问' });
  assert.throws(
    () => writeShortcut({ shell, lnkPath: path.join(root, 'a.lnk'), exePath: 'C:\\a\\icolink.exe' }),
    /拒绝访问/,
  );
});

test('没有 shell API 的进程要明确拒绝，而不是写个空文件', (t) => {
  const root = tempRoot(t);
  assert.throws(
    () => writeShortcut({ shell: {}, lnkPath: path.join(root, 'a.lnk'), exePath: 'C:\\a\\icolink.exe' }),
    /shell\.writeShortcutLink/,
  );
});

test('--name 能解析，缺省是 icolink', () => {
  assert.equal(SHORTCUT_FLAG, '--write-shortcut');
  assert.deepEqual(parseShortcutArgs([]), { name: DEFAULT_NAME });
  assert.deepEqual(parseShortcutArgs(['--name', 'icolink-dev']), { name: 'icolink-dev' });
  // 后面跟的是另一个开关时不要把它当成名字吃掉
  assert.deepEqual(parseShortcutArgs(['--name', '--dev']), { name: DEFAULT_NAME });
  assert.deepEqual(parseShortcutArgs(['--name']), { name: DEFAULT_NAME });
});

test('快捷方式名不许带路径分隔符：`..\\..\\Startup\\x` 能把快捷方式种进启动目录', () => {
  for (const bad of ['..\\..\\Startup\\x', 'a/b', 'a:b', '..', '.', '', 'a*b', 'x'.repeat(81)]) {
    assert.throws(() => assertShortcutName(bad), /快捷方式名不合法/, `应当拒绝：${JSON.stringify(bad)}`);
  }
  for (const good of ['icolink', 'icolink-dev', '多 Harness']) {
    assert.equal(assertShortcutName(good), good);
  }
});

test('保留设备名要拒绝：`CON.lnk` 在 Windows 上不是文件而是控制台设备', () => {
  for (const bad of ['CON', 'nul', 'COM1', 'lpt9', 'Aux']) {
    assert.throws(() => assertShortcutName(bad), /系统保留名/);
  }
  // 只是含有关键字但不等于是保留名的照常放行
  assert.equal(assertShortcutName('console'), 'console');
});

test('落点不是 .lnk 就直接拒绝：`create` 会把同名文件覆盖成快捷方式', (t) => {
  const root = tempRoot(t);
  const shell = fakeShell();
  assert.throws(
    () => writeShortcut({ shell, lnkPath: path.join(root, 'notes.txt'), exePath: 'C:\\a\\icolink.exe' }),
    /必须写进 \.lnk 文件/,
  );
  // 拒绝了就不该碰 shell
  assert.equal(shell.calls.length, 0);
});

test('父目录不存在时提前报错，别让用户只看到「系统拒绝了写入」', (t) => {
  const root = tempRoot(t);
  const shell = fakeShell();
  assert.throws(
    () =>
      writeShortcut({
        shell,
        lnkPath: path.join(root, 'nope', 'a.lnk'),
        exePath: 'C:\\a\\icolink.exe',
      }),
    /目录不存在/,
  );
  assert.equal(shell.calls.length, 0);
});
