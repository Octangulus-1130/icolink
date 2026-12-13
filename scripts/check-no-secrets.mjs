/**
 * 提交内容里的凭据扫描。
 *
 * CI 里最容易泄露的不是构建产物，而是**提交本身**：一份本地调试用的配置被
 * `git add -A` 带上去，比任何运行时漏洞都直接。这个脚本只做一件事——在干净
 * 检出上把「看起来是真的凭据」找出来，找到就红。
 *
 * 三条原则：
 * 1. 只扫**已跟踪**文件（`git ls-files`）。node_modules、.icolink、临时目录
 *    本来就不该出现，扫它们只会拖慢并制造噪声。
 * 2. 规则要窄。宽规则（比如「含 KEY 的行」）会在 README 和正则源码里天天误报，
 *    红了三次之后所有人都会开始忽略它——那比没有检查更糟。
 * 3. `test/` 里的合成样本显式排除：测试必须能写出「长得像密钥」的字符串，
 *    否则没法验证脱敏。这个排除要在文件里写明白，不能靠 `.gitleaksignore` 之类
 *    的外部配置，否则下一个人不知道该不该往里加。
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

/** 高置信度的凭据形状。宁可漏掉一条已经废弃的令牌，也不要天天误报。 */
const PATTERNS = [
  {
    name: 'PEM 私钥',
    // 必须同时出现 BEGIN 行与一段像 base64 的正文，才算真的私钥；
    // 只有标记的话（src/util.js 的正则源码）不该命中。
    re: /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]{0,200}?[A-Za-z0-9+/=]{40,}/,
  },
  { name: 'OpenAI / Anthropic 密钥', re: /\bsk-(?:ant-)?[A-Za-z0-9_-]{32,}\b/ },
  { name: 'GitHub 令牌', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b/ },
  { name: 'AWS 访问键', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Slack 令牌', re: /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/ },
  { name: 'JWT', re: /\beyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/ },
];

/** 逐条说明为什么跳过，而不是一个笼统的忽略列表。 */
const SKIP_PATHS = [
  { test: (file) => file.startsWith('test/'), why: '测试需要写出合成凭据来验证脱敏' },
  { test: (file) => file === 'scripts/check-no-secrets.mjs', why: '本文件自己就带着这些正则' },
];

/** 单个文件超过这个大小就不扫：真实凭据不会藏在 2 MB 的单行里。 */
const MAX_BYTES = 2 * 1024 * 1024;

/** 明显不是文本的后缀直接跳过，避免把二进制读成乱码再误判。 */
const BINARY_EXT = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.exe',
  '.dll',
  '.node',
  '.zip',
  '.gz',
  '.pdf',
  '.woff',
  '.woff2',
  '.ttf',
  '.icns',
  '.asar',
]);

function trackedFiles(root) {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' });
  return out.split('\0').filter(Boolean);
}

function skipped(file) {
  return SKIP_PATHS.find((entry) => entry.test(file)) || null;
}

function scan(root, file) {
  if (BINARY_EXT.has(path.extname(file).toLowerCase())) return [];
  const full = path.join(root, file);
  let size = 0;
  try {
    size = statSync(full).size;
  } catch {
    return [];
  }
  if (!size || size > MAX_BYTES) return [];

  let text = '';
  try {
    text = readFileSync(full, 'utf8');
  } catch {
    return [];
  }
  if (text.includes('\0')) return [];

  const hits = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    for (const pattern of PATTERNS) {
      if (!pattern.re.test(line)) continue;
      // 命中行本身可能就含密钥：只报行列与「像什么」，不要把原文打出来。
      hits.push(`${file}:${index + 1}  ${pattern.name}`);
      break;
    }
  }
  return hits;
}

const root = process.argv[2] || process.cwd();
const files = trackedFiles(root);
const hits = [];
let scanned = 0;
for (const file of files) {
  if (skipped(file)) continue;
  scanned += 1;
  hits.push(...scan(root, file));
}

if (hits.length) {
  console.error(`[check-no-secrets] 发现 ${hits.length} 处疑似凭据：`);
  for (const hit of hits) console.error(`  ${hit}`);
  console.error('这些内容不能进版本库。删掉之后用 git commit --amend 或 filter-repo 清历史。');
  process.exit(1);
}

console.log(`[check-no-secrets] 已扫描 ${scanned} 个已跟踪文件，未发现凭据。`);
