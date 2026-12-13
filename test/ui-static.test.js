import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * C05：前端没有打包器，模块与 DOM 的接线错一条，界面会静默少一块。
 * 这三条静态检查把「拼错的 id」「不存在的导入」挡在运行之前。
 *
 * 扫的是 public 下**所有**模块，不只是 app.js：工作流编辑器与触发器视图
 * 各自持有一批 id（wf-*、trg-*），它们拼错时页面照样能打开，只是那一块
 * 永远不生效——正是最难靠肉眼发现的一类。
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const HTML = read('public/index.html');

/** public 下所有前端模块（递归）：子目录里的模块也要算进来。 */
function moduleFiles(dir = '', prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(path.join(PUBLIC, dir), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...moduleFiles(path.join(dir, entry.name), rel));
    else if (entry.name.endsWith('.js')) out.push(rel);
  }
  return out;
}

const MODULES = moduleFiles().sort();
const SOURCES = MODULES.map((file) => ({ file, text: read(`public/${file}`) }));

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

test('C05 UI 静态：前端模块引用的 DOM id 都存在于 index.html', () => {
  assert.ok(MODULES.length >= 10, `只扫到 ${MODULES.length} 个前端模块，扫描器大概坏了`);
  const missing = [];
  let count = 0;
  for (const { file, text } of SOURCES) {
    const ids = new Set([...text.matchAll(/getElementById\('([^']+)'\)/g)].map((match) => match[1]));
    count += ids.size;
    for (const id of ids) {
      if (!HTML.includes(`id="${id}"`)) missing.push(`${file} -> #${id}`);
    }
  }
  assert.ok(count > 100, `只解析到 ${count} 个 id，解析器大概坏了`);
  assert.deepEqual(missing, [], `这些 id 在 index.html 里找不到：\n${missing.join('\n')}`);
});

test('C05 UI 静态：前端模块的相对导入文件都存在', () => {
  const missing = [];
  let count = 0;
  for (const { file, text } of SOURCES) {
    const specs = [...text.matchAll(/^import[^'"]*['"](\.[^'"]+)['"]/gm)].map((match) => match[1]);
    count += specs.length;
    for (const spec of specs) {
      // 相对导入相对「该文件自己的目录」，子目录模块不能用 public 根来解。
      if (!fs.existsSync(path.join(PUBLIC, path.dirname(file), spec))) missing.push(`${file} -> ${spec}`);
    }
  }
  assert.ok(count > 5, `只解析到 ${count} 个导入`);
  assert.deepEqual(missing, [], `导入的文件不存在：\n${missing.join('\n')}`);
});

test('H2 UI 静态：public 下没有空 catch，失败必须有出口', () => {
  // 用户主动操作走 runUiAction（toast），后台刷新走 noteBackgroundError
  // （控制台诊断）。两种都行，唯独不能再出现「吞掉」。
  const hits = [];
  for (const { file, text } of SOURCES) {
    text.split('\n').forEach((line, index) => {
      if (/catch\s*(\([^)]*\))?\s*\{\s*\}|\.catch\(\(\)\s*=>\s*\{\s*\}\)/.test(line)) {
        hits.push(`${file}:${index + 1}`);
      }
    });
  }
  assert.deepEqual(hits, [], `这些空 catch 会把失败吞掉：\n${hits.join('\n')}`);
});
