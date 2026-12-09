import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * C05：前端没有打包器，模块与 DOM 的接线错一条，界面会静默少一块。
 * 这三条静态检查把「拼错的 id」「不存在的导入」挡在运行之前。
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const HTML = read('public/index.html');
const APP = read('public/app.js');

test('C05 UI 静态：index.html 的 id 不重复', () => {
  const ids = [...HTML.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
  const seen = new Set();
  const duplicates = [];
  for (const id of ids) {
    if (seen.has(id)) duplicates.push(id);
    seen.add(id);
  }
  assert.deepEqual(duplicates, [], `重复的 id：${duplicates.join('、')}`);
});

test('C05 UI 静态：app.js 引用的 DOM id 都存在于 index.html', () => {
  const ids = new Set([...APP.matchAll(/getElementById\('([^']+)'\)/g)].map((match) => match[1]));
  assert.ok(ids.size > 100, `只解析到 ${ids.size} 个 id，解析器大概坏了`);
  const missing = [...ids].filter((id) => !HTML.includes(`id="${id}"`));
  assert.deepEqual(missing, [], `这些 id 在 index.html 里找不到：\n${missing.join('\n')}`);
});

test('C05 UI 静态：app.js 的相对导入文件都存在', () => {
  const specs = [...APP.matchAll(/^import[^'"]*['"](\.[^'"]+)['"]/gm)].map((match) => match[1]);
  assert.ok(specs.length > 3, `只解析到 ${specs.length} 个导入`);
  const missing = specs.filter((spec) => !fs.existsSync(path.join(ROOT, 'public', spec)));
  assert.deepEqual(missing, [], `导入的文件不存在：${missing.join('、')}`);
});
