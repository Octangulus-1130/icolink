/* 工作区授权根的回归测试。
 *
 * 这段逻辑决定「哪些目录可以跑任务、可以接收上传」。判错的后果是双向的：
 * 放太松等于没有白名单，收太紧会让用户自己的目录被无缘无故拒绝。
 *
 * 重点盯 authorizeCwd：它除了校验，还要交出「这个目录属于哪个根」——
 * 上传模块拿它做第二次归属复核，不能只给一个布尔结论。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { assertCwd, authorizeCwd, isInsideRoot, isTooBroadRoot } from '../src/security.js';
import { HOME_DATA_DIR } from '../src/util.js';

function tempDir() {
  // 先过一道 native realpath：`security.js` 判权时用的就是 `realpathSync.native`。
  // 如果这里拿 mkdtemp 的原始路径去比，遇上带 8.3 短名的路径（CI 的
  // `D:\a\_temp` 就是这样）两边会不一致——看起来像实现算错了，其实只是
  // `realpathSync` 不展开短名而 `.native` 会。两者在普通路径下完全相同。
  return realpathSync.native(mkdtempSync(path.join(tmpdir(), 'icolink-security-')));
}

test('authorizeCwd 交出授权根：根下的子目录归属于该根', () => {
  const root = tempDir();
  const sub = path.join(root, 'work');
  try {
    mkdirSync(sub);
    const result = authorizeCwd(sub, [root]);
    assert.equal(result.real, realpathSync(sub));
    assert.equal(result.root, realpathSync(root), 'root 要是工作区根，不是子目录');
    assert.equal(result.fullAccess, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('authorizeCwd 在白名单之外时 403，且错误码可判断', () => {
  const root = tempDir();
  const other = tempDir();
  try {
    assert.throws(
      () => authorizeCwd(other, [root]),
      (error) => error?.status === 403 && error?.code === 'cwd_forbidden',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

test('authorizeCwd 在 fullAccess 下把目录自己当作根', () => {
  const dir = tempDir();
  try {
    const result = authorizeCwd(dir, [], { fullAccess: true });
    assert.equal(result.root, result.real, '完全访问时没有更上一层的授权根');
    assert.equal(result.fullAccess, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('assertCwd 仍然只返回字符串：老调用方的签名没变', () => {
  const root = tempDir();
  try {
    const real = assertCwd(root, [root]);
    assert.equal(typeof real, 'string');
    assert.equal(real, realpathSync(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('isInsideRoot 不把「同前缀的兄弟目录」算进来', () => {
  const root = tempDir();
  try {
    assert.equal(isInsideRoot(root, path.join(root, 'a')), true);
    assert.equal(isInsideRoot(root, `${root}-evil`), false, '前缀相同但不在根内，不能放过');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('isTooBroadRoot：数据目录不能落在工作区里面', () => {
  const root = tempDir();
  const data = path.join(root, '.icolink-state');
  mkdirSync(data);
  try {
    assert.equal(isTooBroadRoot(root, data), true, '工作区包含数据目录必须拒绝');
    const work = path.join(root, 'work');
    mkdirSync(work);
    assert.equal(isTooBroadRoot(work, data), false, '互不包含的普通子目录应放行');
    const nested = path.join(data, 'nested');
    mkdirSync(nested);
    assert.equal(isTooBroadRoot(nested, data), true, '工作区位于数据目录内必须拒绝');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('isTooBroadRoot：符号链接解析后形成的包含关系也要拒绝', () => {
  const root = tempDir();
  const data = path.join(root, 'data');
  mkdirSync(data);
  const link = path.join(tempDir(), 'link-to-root');
  try {
    // Windows 上目录 symlink 常要管理员；junction 不需要。两个平台都用
    // 'junction' 作为类型，POSIX 会忽略第三个参数。
    symlinkSync(root, link, 'junction');
  } catch {
    rmSync(root, { recursive: true, force: true });
    return; // 无权限创建链接的环境跳过，不让 CI 假红
  }
  try {
    assert.equal(isTooBroadRoot(link, data), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(link, { recursive: true, force: true });
  }
});

test('isTooBroadRoot：父级是链接、子路径还不存在时也要判出包含关系', (t) => {
  const base = tempDir();
  const realData = path.join(base, 'real-data');
  mkdirSync(realData, { recursive: true });
  const link = path.join(base, 'link-data');
  try {
    symlinkSync(realData, link, 'junction');
  } catch {
    t.skip('本机建不出目录链接（Windows 需要开发者模式或管理员）');
    rmSync(base, { recursive: true, force: true });
    return;
  }
  try {
    // `audit` 还不存在：realpath 会失败。以前这里退回字面比较，于是
    // 「链接路径下的数据目录子项」与「真实路径的数据目录」永远比不上，
    // 把数据目录当工作区也能通过（CI 的短名临时目录上就是这样红的）。
    assert.equal(isTooBroadRoot(path.join(link, 'audit'), realData), true);
    assert.equal(isTooBroadRoot(path.join(link, 'audit'), link), true);
    // 相邻目录仍然合法：别把「包含」判成「什么都挡」。
    assert.equal(isTooBroadRoot(path.join(base, 'not-data'), realData), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('isTooBroadRoot：icolink 自己的数据目录不能当工作区（里面有密钥与会话）', () => {
  // 用**代码实际使用的**数据目录，而不是拼一个 ~/.icolink：CI 会用
  // ICOLINK_HOME 重定向数据目录，写死字面量会在那种环境里断言错误的路径。
  assert.equal(isTooBroadRoot(HOME_DATA_DIR), true);
  assert.equal(isTooBroadRoot(path.join(HOME_DATA_DIR, 'audit')), true);
  // 旁边同级的普通目录不受影响（用不存在的路径：字面判定即可）。
  const sibling = path.join(path.dirname(HOME_DATA_DIR), `icolink-project-not-exist-${Date.now()}`);
  assert.equal(isTooBroadRoot(sibling), false);
});
