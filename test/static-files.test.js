/**
 * 静态白名单必须覆盖 public 下的每个前端模块。
 *
 * 这一层是白名单式静态路由：`app.js` 里 `import` 了某个模块，但
 * `STATIC_FILES` 没登记，浏览器就会拿到 404，整个 app.js 不执行，界面停在
 * 「正在连接本地服务」。这个坑已经踩过两次（progress.js、diagnostics.js），
 * 所以用测试把「模块文件」和「白名单」绑在一起。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { STATIC_FILES } from '../src/server.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PUBLIC = path.join(ROOT, 'public');

test('静态白名单覆盖 public 下的每个 .js 模块', () => {
  const modules = readdirSync(PUBLIC)
    .filter((name) => name.endsWith('.js'))
    .sort();
  assert.ok(modules.length > 0);
  const missing = modules.filter((name) => !STATIC_FILES.has(`/${name}`));
  assert.deepEqual(missing, [], `这些模块没登记进 STATIC_FILES：${missing.join('、')}`);
});

test('静态白名单没有指向不存在的文件', () => {
  const names = new Set(readdirSync(PUBLIC));
  const missing = [...STATIC_FILES.values()]
    .map(([file]) => file)
    .filter((file) => !names.has(file));
  assert.deepEqual([...new Set(missing)], [], `STATIC_FILES 指向了不存在的文件：${missing.join('、')}`);
});
