/**
 * JSDoc 类型的守门测试。
 *
 * 类型只活在注释里，改名、挪文件、加字段都不会有任何运行时东西变红。这个文件
 * 把「注释与代码对得上」变成可执行断言：
 *
 * 1. 每处 `import('./x.js').Name` 都指向真实文件里真实声明过的 `@typedef`；
 * 2. `PublicRun` 声明的字段与 `publicRun()` 实际返回的键完全一致——加字段忘了
 *    写类型、或者类型里留着一个早被删掉的字段，都会红；
 * 3. 十二个跨模块类型都在，且 `types.js` 保持「只有类型、没有运行时导出」。
 *
 * 不做的事：不校验每个 `@property` 的类型是否精确（那需要真正的类型检查器）。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { publicRun } from '../src/store/public-shape.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const BIN = path.join(ROOT, 'bin');
const TYPES_FILE = path.join(SRC, 'types.js');

/** 计划文档 §4.4 点名要有的跨模块结构。删掉任何一个都会让边界重新变成口口相传。 */
const CROSS_MODULE_TYPES = [
  'RunRecord',
  'StepRecord',
  'PublicRun',
  'PublicStep',
  'PublicEvent',
  'TaskSnapshot',
  'TaskGraph',
  'DesignTask',
  'HarnessProfile',
  'McpClientProfile',
  'Trigger',
  'WorkflowTemplate',
];

const rel = (file) => path.relative(ROOT, file).split(path.sep).join('/');

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

/** 从 `{` 开始，返回配对 `}` 之后的下标。@property 的类型里有嵌套花括号。 */
function afterBraces(text, start) {
  if (text[start] !== '{') return start;
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return text.length;
}

function propertiesOf(block) {
  const names = [];
  for (const match of block.matchAll(/@property\s+\{/g)) {
    const after = afterBraces(block, match.index + match[0].length - 1);
    const hit = /^\s+\[?([A-Za-z_$][\w$]*)\]?/.exec(block.slice(after));
    if (hit) names.push(hit[1]);
  }
  return names;
}

/**
 * 一个文件里声明了哪些类型，以及每个类型声明了哪些字段。
 *
 * 按 `/**` 切块而不是全文扫描：否则下一个类型的 @property 会被算进上一个。
 */
function typedefsOf(text) {
  const out = new Map();
  for (const chunk of text.split('/**').slice(1)) {
    const block = chunk.split('*/')[0];
    const at = block.indexOf('@typedef');
    if (at < 0) continue;
    let i = at + '@typedef'.length;
    while (i < block.length && /\s/.test(block[i])) i += 1;
    if (block[i] === '{') i = afterBraces(block, i);
    const name = /^\s+([A-Za-z_$][\w$]*)/.exec(block.slice(i));
    if (name) out.set(name[1], new Set(propertiesOf(block)));
  }
  return out;
}

/** 注释里的类型引用；写法统一是 import('./x.js').Name。 */
function referencesOf(text) {
  const out = [];
  for (const match of text.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)\s*\.\s*([A-Za-z_$][\w$]*)/g)) {
    out.push({ spec: match[1], name: match[2] });
  }
  return out;
}

test('JSDoc 类型引用都指向真实存在且声明过的类型', () => {
  const problems = [];
  let count = 0;
  for (const file of [...walk(SRC), ...walk(BIN)]) {
    for (const ref of referencesOf(fs.readFileSync(file, 'utf8'))) {
      count += 1;
      const target = path.resolve(path.dirname(file), ref.spec);
      if (!fs.existsSync(target)) {
        problems.push(`${rel(file)} -> ${ref.spec}：文件不存在`);
        continue;
      }
      if (!typedefsOf(fs.readFileSync(target, 'utf8')).has(ref.name)) {
        problems.push(`${rel(file)} -> ${ref.spec}#${ref.name}：没有这个 @typedef`);
      }
    }
  }
  // 阈值防的是「正则失效 → 一条都没匹配到 → 测试假绿」。
  assert.ok(count >= 10, `只解析到 ${count} 处类型引用，检查 referencesOf 的匹配规则`);
  assert.deepEqual(problems, [], `类型引用有问题：\n${problems.join('\n')}`);
});

test('PublicRun 与 publicRun() 返回的字段完全一致', () => {
  const declared = typedefsOf(fs.readFileSync(TYPES_FILE, 'utf8')).get('PublicRun');
  assert.ok(declared && declared.size > 0, 'src/types.js 里没有 PublicRun');

  const sample = {
    id: 'run_sample',
    prompt: '整理一下这次改动',
    projectId: '',
    cwd: '/tmp',
    harnessIds: ['claude'],
    state: 'PENDING',
    mode: 'lead',
    note: '',
    rounds: 1,
    synthesize: false,
    synthesizerId: null,
    timeoutMs: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    steps: [],
  };
  const actual = new Set(Object.keys(publicRun(sample)));
  const missing = [...actual].filter((key) => !declared.has(key));
  const extra = [...declared].filter((key) => !actual.has(key));

  assert.deepEqual(missing, [], `PublicRun 缺字段（publicRun 已经返回）：${missing.join(', ')}`);
  assert.deepEqual(extra, [], `PublicRun 多声明了不存在的字段：${extra.join(', ')}`);
});

test('跨模块类型齐全，types.js 没有运行时导出', () => {
  const all = typedefsOf(fs.readFileSync(TYPES_FILE, 'utf8'));
  for (const name of CROSS_MODULE_TYPES) {
    assert.ok(all.has(name), `缺少类型：${name}`);
  }

  // 去掉注释后应当只剩 `export {}`：一旦有人往这里加函数或常量，
  // 「零运行时依赖」的假设就被打破了。
  const code = fs.readFileSync(TYPES_FILE, 'utf8').replace(/\/\*\*[\s\S]*?\*\//g, '');
  const exported = [...code.matchAll(/^export\s+(.+)$/gm)].map((match) => match[1].trim().replace(/;$/, ''));
  assert.deepEqual(exported, ['{}'], `types.js 应当只有 export {}，实际：${exported.join(' | ')}`);
});
