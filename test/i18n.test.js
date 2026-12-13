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
import { readFileSync, readdirSync } from 'node:fs';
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
  // 两种键都要认：手写时统一带引号，Prettier 会把「合法标识符」的引号去掉——
  // 中文同样是合法标识符（`侧边栏: 'Sidebar'`）。只认带引号的那种，全仓格式化
  // 之后整张表会被读空，测试就变成「所有文案都没翻译」的假红。
  const entry = /^\s*(?:'((?:[^'\\]|\\.)*)'|([\p{ID_Start}$][\p{ID_Continue}$]*))\s*:/gmu;
  for (const match of source.matchAll(entry)) {
    keys.push(unescapeLiteral(match[1] ?? match[2]));
  }
  return keys;
}

const I18N = read('public/i18n.js');
const EN = new Set(enKeys(I18N));

/**
 * 只扫 app.js 会漏掉一半文案：触发器、工作流编辑器、运行视图各自是一个模块，
 * C01–C03 加的提示语就写在它们里面。这里扫 public 下所有 JS。
 */
const PUBLIC_MODULES = readdirSync(path.join(ROOT, 'public'))
  .filter((file) => file.endsWith('.js') && file !== 'i18n.js')
  .sort();

/** 取出源码里的动态文案键；注释里出现的 t('…') 不算。 */
function dynamicKeys(source) {
  const keys = new Set();
  for (const line of source.split('\n')) {
    const trimmed = line.trim();
    // 注释里也会写 t('字面量')（例如说明「别拿本地的 t('找不到') 去比」），
    // 扫进来会逼着往 EN 表里塞一条并不存在的文案。
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
    for (const match of line.matchAll(/\bt\(\s*'((?:[^'\\]|\\.)*)'/g)) {
      keys.add(unescapeLiteral(match[1]));
    }
  }
  return keys;
}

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

test('I18N 动态文案：public 下每个 t(字面量) 都有英文映射', () => {
  const keys = new Set();
  for (const file of PUBLIC_MODULES) {
    for (const key of dynamicKeys(read(`public/${file}`))) keys.add(key);
  }
  assert.ok(keys.size > 100, `只解析到 ${keys.size} 条字面量，解析器大概坏了`);
  const missing = [...keys].filter((key) => !EN.has(key)).sort();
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
