/* 界面文案的英文覆盖测试。
 *
 * 背景：没有 EN 映射的键不会报错、不会留空，而是**静默回落成中文**。于是英文
 * 界面里冒出几个汉字，谁也不觉得是 bug——它就是这么长期没被发现的（B12/B13
 * 加的「任务预算」「质量检查」整块、以及 Harness 详情里的「运行自检」）。
 *
 * 这里盯住两条投递路径，两条都会漏：
 * 1. HTML 静态节点：`data-i18n` 与三个属性变体（title / aria / placeholder）。
 * 2. JS 动态文案：`t('字面量')`——排版、状态、提示语几乎全走这条路。
 *
 * 再加一条：EN 表不能有重复键。对象字面量里重复的键会静默覆盖前一条，
 * 表现和「少了翻译」一模一样，但从 diff 里看不出来。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (relative) => readFileSync(path.join(ROOT, relative), 'utf8');

/**
 * 把 JS 源码里的字符串字面量还原成真正的值。
 *
 * 必须做这一步：键本身可能带转义（示例路径 `D:\\tools\\agent.exe`），
 * 直接拿源码里的原文去比对，会得出「没翻译」的假结论。
 */
function unescapeLiteral(raw) {
  return raw.replace(/\\(.)/g, (match, ch) => (ch === 'n' ? '\n' : ch === 't' ? '\t' : ch));
}

/**
 * 取出 EN 表里的键。
 *
 * 用文本解析而不是 import：一条键写坏会让整个模块起不来，而这里要的是
 * 「把所有缺口一次报全」，不是「在第一个问题上抛异常」。
 */
function enKeys(source) {
  const keys = [];
  for (const match of source.matchAll(/^\s*'((?:[^'\\]|\\.)*)':/gm)) {
    keys.push(unescapeLiteral(match[1]));
  }
  return keys;
}

const I18N = read('public/i18n.js');
const EN = new Set(enKeys(I18N));

test('I18N 静态文案：index.html 里每个 data-i18n* 都有英文映射', () => {
  const html = read('public/index.html');
  const keys = new Set();
  for (const match of html.matchAll(/data-i18n(?:-title|-aria|-placeholder)?="([^"]+)"/g)) {
    keys.add(match[1]);
  }
  // 解析到太少说明正则坏了（而不是「没有键」），否则这条用例会一直假绿。
  assert.ok(keys.size > 100, `只解析到 ${keys.size} 个键，解析器大概坏了`);
  const missing = [...keys].filter((key) => !EN.has(key));
  assert.deepEqual(missing, [], `这些静态文案没有英文映射：\n${missing.join('\n')}`);
});

test('I18N 动态文案：app.js 里每个 t(字面量) 都有英文映射', () => {
  const app = read('public/app.js');
  const keys = new Set();
  for (const match of app.matchAll(/\bt\(\s*'((?:[^'\\]|\\.)*)'/g)) {
    keys.add(unescapeLiteral(match[1]));
  }
  assert.ok(keys.size > 100, `只解析到 ${keys.size} 条字面量，解析器大概坏了`);
  const missing = [...keys].filter((key) => !EN.has(key));
  assert.deepEqual(missing, [], `这些动态文案没有英文映射：\n${missing.join('\n')}`);
});

test('I18N EN 表没有重复键：重复的那条会静默覆盖前面的一条', () => {
  const seen = new Set();
  const duplicates = [];
  for (const key of enKeys(I18N)) {
    if (seen.has(key)) duplicates.push(key);
    seen.add(key);
  }
  assert.deepEqual(duplicates, [], `重复的键：${duplicates.join('、')}`);
});
