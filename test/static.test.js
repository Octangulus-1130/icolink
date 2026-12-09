/* 静态资源白名单的回归。
 *
 * 服务端只发 STATIC_FILES 里登记过的文件，路径完全由代码决定——这是为了
 * 不让用户输入拼进文件路径。代价是：前端每拆一个新模块，都得记得来这里
 * 补一行。B06 拆出 public/progress.js 时就漏了，浏览器拿到 404 后整个
 * app.js 都不执行，界面永远停在「正在连接本地服务」。
 *
 * 这个测试盯的就是「import 得到、路由发不出」这一类静默失败：
 * 它不启动服务，只做两件事——把前端模块的 import 和静态表对齐，
 * 再把静态表里登记的每个文件确认真的存在。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { STATIC_FILES } from '../src/server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');

/** 抓出 `import x from './y.js'` / `import './y.js'` 里的相对路径。 */
function relativeImports(file) {
  const text = readFileSync(path.join(PUBLIC, file), 'utf8');
  const found = new Set();
  const patterns = [
    /from\s+['"]\.\/([^'"]+\.js)['"]/g,
    /import\s+['"]\.\/([^'"]+\.js)['"]/g,
    /import\(\s*['"]\.\/([^'"]+\.js)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    let match = pattern.exec(text);
    while (match) {
      found.add(match[1]);
      match = pattern.exec(text);
    }
  }
  return [...found];
}

test('前端模块的每一个相对 import 都能被静态路由命中', () => {
  // 只扫入口还不够：编辑器与触发器本身也有相对导入（pointer-gesture、
  // workflow-preview、trigger-draft、trigger-status），它们同样要能拿到。
  const entries = ['app.js', 'i18n.js', 'progress.js', 'theme.js', 'workflows.js', 'triggers.js'];
  const missing = [];
  for (const file of entries) {
    for (const dep of relativeImports(file)) {
      const url = `/${dep.replace(/^\.\//, '')}`;
      if (!STATIC_FILES.has(url)) missing.push(`${file} -> ${url}`);
      // 光登记还不够：文件本身也得在，否则 200 之后是空响应。
      if (!existsSync(path.join(PUBLIC, dep))) missing.push(`${file} -> public/${dep}（文件不存在）`);
    }
  }
  assert.deepEqual(missing, [], `这些模块浏览器拿不到：\n${missing.join('\n')}`);
});

test('静态表里登记的每个文件都真实存在', () => {
  const missing = [...STATIC_FILES.values()]
    .map(([file]) => file)
    .filter((file) => !existsSync(path.join(PUBLIC, file)));
  assert.deepEqual(missing, []);
});

test('index.html 只引用登记过的本地资源', () => {
  const html = readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
  const refs = new Set();
  const pattern = /(?:src|href)="([^"]+)"/g;
  let match = pattern.exec(html);
  while (match) {
    const value = match[1];
    if (value.startsWith('#') || /^(?:https?:|data:|mailto:)/.test(value)) {
      match = pattern.exec(html);
      continue;
    }
    refs.add(value.split('?')[0]);
    match = pattern.exec(html);
  }
  const missing = [...refs].filter((ref) => !STATIC_FILES.has(ref));
  assert.deepEqual(missing, [], `index.html 引用了未登记的资源：${missing.join(', ')}`);
});

test('所有 .js 静态资源都以 JavaScript MIME 发出', () => {
  const wrong = [];
  for (const [url, [, type]] of STATIC_FILES) {
    if (!url.endsWith('.js')) continue;
    if (!/javascript/.test(type)) wrong.push(`${url}: ${type}`);
  }
  assert.deepEqual(wrong, []);
});
