/**
 * 真实 Harness 兼容性测试。
 *
 * 目的不是「再跑一遍单测」，而是回答：本机装的这几个 CLI，在当前版本下
 * 能不能真的走完 icolink 的完整链路（启动 → 流式输出 → 落库 → 终态）。
 *
 * 默认只列计划；真正调用必须加 `--yes`。每次运行使用独立的临时 ICOLINK_HOME，
 * 不写用户的 sessions.json；config.json 会复制过去（自定义命令与凭据），
 * 临时目录用完即删。
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CLI = path.join(ROOT, 'bin', 'icolink.js');
const DEFAULT_PROMPT = '只回复两个字：正常。不要调用任何工具。';

export function parseCompatArgs(argv) {
  const flags = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) continue;
    const name = arg.slice(2);
    const value = argv[index + 1];
    if (value && !value.startsWith('--')) {
      flags[name] = value;
      index += 1;
    } else {
      flags[name] = true;
    }
  }
  return flags;
}

/** 只测已检测到、且在 `--only` 里的 Harness。 */
export function pickHarnesses(list, only = '') {
  const wanted = String(only || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return (Array.isArray(list) ? list : []).filter(
    (item) => item?.detected && (!wanted.length || wanted.includes(item.id)),
  );
}

/** 把一次运行压成报告：状态、失败分类、耗时、输出量，不带 prompt 正文。 */
export function summarizeRun(run) {
  if (!run) {
    return { state: 'NO_RUN', durationMs: null, failure: 'no_run', error: '', outputChars: 0 };
  }
  const steps = Array.isArray(run.steps) ? run.steps : [];
  const started = Date.parse(run.startedAt || '');
  const ended = Date.parse(run.endedAt || '');
  const durationMs =
    Number.isFinite(started) && Number.isFinite(ended) && ended >= started ? ended - started : null;
  const failed = steps.find((step) => step.error || step.failure);
  return {
    state: String(run.state || 'UNKNOWN'),
    durationMs,
    failure: String(failed?.failure?.kind || failed?.failure || ''),
    error: String(failed?.error || run.error || '').slice(0, 300),
    outputChars: steps.reduce((sum, step) => sum + String(step.output || '').length, 0),
  };
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function discover() {
  const result = spawnSync(process.execPath, [CLI, 'list', '--json'], {
    encoding: 'utf8',
    timeout: 120000,
  });
  if (result.status !== 0) throw new Error(result.stderr || 'icolink list 失败');
  return JSON.parse(result.stdout);
}

function runOne(harness, { prompt, timeoutSec }) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'icolink-compat-'));
  const home = path.join(root, 'home');
  const work = path.join(root, 'work');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(work, { recursive: true });
  const userHome = process.env.USERPROFILE || os.homedir();
  const userConfig = path.join(userHome, '.icolink', 'config.json');
  if (existsSync(userConfig)) copyFileSync(userConfig, path.join(home, 'config.json'));

  try {
    const started = Date.now();
    const child = spawnSync(
      process.execPath,
      [CLI, 'run', prompt, '--with', harness.id, '--mode', 'broadcast', '--no-synthesize', '--cwd', work],
      {
        encoding: 'utf8',
        timeout: Math.max(10, Number(timeoutSec) || 180) * 1000,
        maxBuffer: 20 * 1024 * 1024,
        env: { ...process.env, ICOLINK_HOME: home },
        windowsHide: true,
      },
    );
    const sessions = readJson(path.join(home, 'sessions.json'));
    const run = sessions?.runs?.[sessions.runs.length - 1];
    const summary = summarizeRun(run);
    return {
      id: harness.id,
      name: harness.name,
      version: harness.version || '',
      exitCode: child.status,
      timedOut: child.error?.code === 'ETIMEDOUT',
      wallMs: Date.now() - started,
      ...summary,
      stderr: String(child.stderr || '')
        .trim()
        .slice(0, 300),
    };
  } finally {
    if (process.argv.includes('--keep')) console.log(`  临时目录保留：${root}`);
    else rmSync(root, { recursive: true, force: true });
  }
}

function printPlan(harnesses, prompt) {
  console.log(`兼容性测试计划：${harnesses.length} 个 Harness`);
  for (const item of harnesses) {
    console.log(`  · ${item.id}  ${item.name || ''}  ${item.version || '版本未知'}`);
  }
  console.log(`  prompt：${prompt}`);
  console.log('  这会真实调用每个 CLI，可能消耗额度。确认后加 --yes。');
}

function printResults(results) {
  console.log('');
  for (const item of results) {
    const mark = item.state === 'COMPLETED' ? '✓' : '✗';
    const seconds = item.wallMs ? `${(item.wallMs / 1000).toFixed(1)}s` : '--';
    const detail = item.failure ? ` · ${item.failure}` : '';
    const error = item.error ? ` · ${item.error.replace(/\s+/g, ' ').slice(0, 120)}` : '';
    console.log(`${mark} ${item.id} ${item.version} · ${item.state} · ${seconds}${detail}${error}`);
  }
  const failed = results.filter((item) => item.state !== 'COMPLETED').length;
  console.log('');
  console.log(`结论：${results.length - failed} 通过 / ${failed} 失败`);
}

function main() {
  const flags = parseCompatArgs(process.argv.slice(2));
  if (flags.help) {
    console.log(`用法：npm run compat -- [--plan|--yes] [--only claude,codex] [--timeout 180] [--json]

  --plan     只列出会测哪些 Harness（默认）
  --yes      真实调用；每个 Harness 跑一条只读小任务
  --only     只测指定 id，逗号分隔
  --timeout  单个 Harness 的超时秒数（默认 180）
  --json     输出机器可读报告
  --keep     保留临时数据目录，便于排查`);
    return;
  }

  const prompt = typeof flags.prompt === 'string' ? flags.prompt : DEFAULT_PROMPT;
  const harnesses = pickHarnesses(discover(), flags.only);
  if (!harnesses.length) {
    console.error('没有检测到可测试的 Harness（先安装 CLI，或检查 --only）');
    process.exitCode = 1;
    return;
  }
  if (flags.yes !== true) {
    printPlan(harnesses, prompt);
    return;
  }

  const results = [];
  for (const harness of harnesses) {
    console.log(`测试 ${harness.id} …`);
    results.push(runOne(harness, { prompt, timeoutSec: flags.timeout }));
  }

  if (flags.json) {
    console.log(
      JSON.stringify({ ok: results.every((item) => item.state === 'COMPLETED'), results }, null, 2),
    );
  } else {
    printResults(results);
  }
  if (results.some((item) => item.state !== 'COMPLETED')) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`兼容性测试失败：${error?.message || error}`);
    process.exitCode = 1;
  }
}
