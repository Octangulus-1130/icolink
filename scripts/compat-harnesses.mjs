/**
 * 真实 Harness 兼容性测试。
 *
 * 目的不是「再跑一遍单测」，而是回答：本机装的这几个 CLI，在当前版本下
 * 能不能真的走完 icolink 的完整链路（启动 → 流式输出 → 落库 → 终态）。
 *
 * 默认只列计划；真正调用必须加 `--yes`。每次运行使用独立的临时 ICOLINK_HOME，
 * 不写用户的 sessions.json；config.json 会复制过去（自定义命令与凭据），
 * 临时目录用完即删。
 *
 * P1-5：v2 运行记录拆成 sessions.json 索引 + runs/<id>.json 完整记录，
 * 摘要必须读运行文件（索引里没有 steps / startedAt）。`--json` 无论是否
 * 加 `--yes` 都只输出一份纯 JSON，进度日志走 stderr。
 */

import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactBoundedText } from '../src/redact-value.js';

/** compat 报告的 error/stderr 统一先脱敏再把长度截到 300（C5-3）。 */
export function sanitizeCompatText(value, max = 300) {
  return redactBoundedText(String(value ?? ''), max);
}

function sanitizeCompatResult(item) {
  if (!item || typeof item !== 'object') return item;
  return {
    ...item,
    error: sanitizeCompatText(item.error),
    stderr: sanitizeCompatText(item.stderr),
  };
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CLI = path.join(ROOT, 'bin', 'icolink.js');
const DEFAULT_PROMPT = '只回复两个字：正常。不要调用任何工具。';
const RUN_ID_RE = /^run_[A-Za-z0-9_-]{4,40}$/;
const MAX_RUN_FILE_BYTES = 64 * 1024 * 1024;
const MAX_USER_CONFIG_BYTES = 2 * 1024 * 1024;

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
  const started = Date.parse(run.startedAt || run.createdAt || '');
  const ended = Date.parse(run.endedAt || '');
  const durationMs =
    Number.isFinite(started) && Number.isFinite(ended) && ended >= started ? ended - started : null;
  const failed = steps.find((step) => step.error || step.failure);
  return {
    state: String(run.state || 'UNKNOWN'),
    durationMs,
    failure: String(failed?.failure?.kind || failed?.failure || ''),
    error: sanitizeCompatText(failed?.error || run.error || ''),
    outputChars: steps.reduce((sum, step) => sum + String(step.output || '').length, 0),
  };
}

/** 稳定失败分类：成功为空串；其它用于 JSON 摘要聚合，不依赖错误文案。 */
export function classifyCompatFailure(item) {
  if (!item || typeof item !== 'object') return 'unknown';
  if (String(item.state || '') === 'COMPLETED') return '';
  if (item.timedOut === true || String(item.state || '') === 'TIMED_OUT') return 'timeout';
  if (String(item.state || '') === 'NO_RUN') return 'no_run';
  const failure = typeof item.failure === 'string' ? item.failure.trim() : '';
  if (failure) return failure.slice(0, 40);
  if (item.exitCode === null || item.exitCode === undefined) return 'no_exit';
  return 'exit_nonzero';
}

/** 按状态与失败分类汇总结果，供 --json/文本摘要使用（有界）。 */
export function summarizeCompatResults(results) {
  const list = Array.isArray(results) ? results : [];
  const byState = {};
  const byFailure = {};
  let completed = 0;
  for (const item of list) {
    const state = String(item?.state || 'UNKNOWN').slice(0, 40) || 'UNKNOWN';
    byState[state] = (byState[state] || 0) + 1;
    if (state === 'COMPLETED') {
      completed += 1;
      continue;
    }
    const failure = classifyCompatFailure(item) || 'unknown';
    byFailure[failure] = (byFailure[failure] || 0) + 1;
  }
  return {
    total: list.length,
    completed,
    failed: list.length - completed,
    byState,
    byFailure,
  };
}

/** 有界读取普通文件；拒绝符号链接、非普通文件与超限文件。 */
function readSafeJson(file, maxBytes) {
  try {
    const info = lstatSync(file);
    if (info.isSymbolicLink() || !info.isFile() || info.size > maxBytes) return null;
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 把用户配置复制到临时 ICOLINK_HOME 时，只把允许工作目录收窄为本次的临时 work 目录，
 * 保留自定义命令、覆盖项与凭据。否则临时 work 不在用户 workspaceRoots 内，
 * `icolink run --cwd work` 会在启动前被安全校验拒绝（cwd_forbidden），测不到真实 CLI。
 */
export function compatConfigForWork(config, work) {
  const base = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  const settings =
    base.settings && typeof base.settings === 'object' && !Array.isArray(base.settings) ? base.settings : {};
  return {
    ...base,
    settings: {
      ...settings,
      workspaceRoots: [path.resolve(work)],
    },
  };
}

/**
 * 读取 ICOLINK_HOME 里最新一条完整运行记录（P1-5）。
 *
 * v2 的 sessions.json 索引只有列表字段；完整记录在 runs/<id>.json。
 * 运行文件缺失/损坏时回退索引条目（仍然有状态），但绝不拼非法 runId 路径。
 */
export function latestRunRecord(home) {
  const base = String(home || '');
  if (!base) return null;
  const index = readSafeJson(path.join(base, 'sessions.json'), MAX_RUN_FILE_BYTES);
  const runs = Array.isArray(index?.runs) ? index.runs : [];
  const entry = runs.length ? runs[runs.length - 1] : null;
  if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string') return null;
  if (!RUN_ID_RE.test(entry.id)) return null;
  const record = readSafeJson(path.join(base, 'runs', `${entry.id}.json`), MAX_RUN_FILE_BYTES);
  if (record && typeof record === 'object' && !Array.isArray(record)) {
    return { ...entry, ...record, id: entry.id };
  }
  return entry;
}

function discover() {
  const result = spawnSync(process.execPath, [CLI, 'list', '--json'], {
    encoding: 'utf8',
    timeout: 120000,
  });
  if (result.status !== 0)
    throw new Error(sanitizeCompatText(String(result.stderr || '').trim() || 'icolink list 失败'));
  return JSON.parse(result.stdout);
}

function hasUserConfig(file) {
  try {
    lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

function runOne(harness, { prompt, timeoutSec, keep = false, log = () => {} }) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'icolink-compat-'));
  const home = path.join(root, 'home');
  const work = path.join(root, 'work');
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    mkdirSync(work, { recursive: true });
    const userHome = process.env.USERPROFILE || os.homedir();
    const userConfig = path.join(userHome, '.icolink', 'config.json');
    const rawConfig = readSafeJson(userConfig, MAX_USER_CONFIG_BYTES);
    if (rawConfig === null && hasUserConfig(userConfig)) {
      log('  提示：用户 config.json 不可读/过大/为符号链接，本次使用空配置');
    }
    writeFileSync(
      path.join(home, 'config.json'),
      JSON.stringify(compatConfigForWork(rawConfig, work), null, 2),
      { mode: 0o600 },
    );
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
    // P1-5：v2 的完整记录在 runs/<id>.json，索引里没有 steps / startedAt。
    const run = latestRunRecord(home);
    const summary = summarizeRun(run);
    return {
      id: harness.id,
      name: harness.name,
      version: harness.version || '',
      exitCode: child.status,
      timedOut: child.error?.code === 'ETIMEDOUT',
      wallMs: Date.now() - started,
      ...summary,
      stderr: sanitizeCompatText(String(child.stderr || '').trim()),
    };
  } finally {
    if (keep) log(`  临时目录保留（含用户配置副本与凭据）：${root}`);
    else {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        log(`  临时目录清理失败：${root}`);
      }
    }
  }
}

function printPlan(harnesses, prompt, log) {
  log(`兼容性测试计划：${harnesses.length} 个 Harness`);
  for (const item of harnesses) {
    log(`  · ${item.id}  ${item.name || ''}  ${item.version || '版本未知'}`);
  }
  log(`  prompt：${prompt}`);
  log('  这会真实调用每个 CLI，可能消耗额度。确认后加 --yes。');
}

function printResults(results, log) {
  log('');
  for (const item of results) {
    const mark = item.state === 'COMPLETED' ? '✓' : '✗';
    const seconds = item.wallMs ? `${(item.wallMs / 1000).toFixed(1)}s` : '--';
    const detail = item.failure ? ` · ${item.failure}` : '';
    const error = item.error
      ? ` · ${sanitizeCompatText(String(item.error).replace(/\s+/g, ' ')).slice(0, 300)}`
      : '';
    log(`${mark} ${item.id} ${item.version} · ${item.state} · ${seconds}${detail}${error}`);
  }
  const failed = results.filter((item) => item.state !== 'COMPLETED').length;
  log('');
  log(`结论：${results.length - failed} 通过 / ${failed} 失败`);
}

function jsonEmit(stdout, value) {
  stdout(JSON.stringify(value, null, 2));
}

const HELP_TEXT = `用法：npm run compat -- [--plan|--yes] [--only claude,codex] [--timeout 180] [--json]

  --plan     只列出会测哪些 Harness（默认）
  --yes      真实调用；每个 Harness 跑一条只读小任务
  --only     只测指定 id，逗号分隔
  --timeout  单个 Harness 的超时秒数（默认 180）
  --json     输出机器可读报告（纯 JSON；进度日志走 stderr）
  --keep     保留临时数据目录，便于排查`;

/**
 * CLI 主体（可注入发现与运行函数，测试不消耗真实额度）。
 * @returns {number} 退出码
 */
export function runCompatCli(argv, deps = {}) {
  const discoverFn = deps.discover || discover;
  const runOneFn = deps.runOne || runOne;
  const stdout = deps.stdout || ((line) => console.log(line));
  const stderr = deps.stderr || ((line) => console.error(line));
  const flags = parseCompatArgs(argv);
  const json = flags.json === true;
  const progress = json ? stderr : stdout;

  if (flags.help) {
    if (json) jsonEmit(stdout, { ok: true, help: HELP_TEXT });
    else stdout(HELP_TEXT);
    return 0;
  }
  if (flags.plan === true && flags.yes === true) {
    if (json) {
      jsonEmit(stdout, {
        ok: false,
        error: 'conflicting_flags',
        message: '--plan 与 --yes 不能同时使用；请先只看计划，再明确加 --yes 执行真实调用',
      });
    } else {
      stderr('--plan 与 --yes 不能同时使用；请先只看计划，再明确加 --yes 执行真实调用');
    }
    return 1;
  }
  const prompt = typeof flags.prompt === 'string' ? flags.prompt : DEFAULT_PROMPT;
  let list;
  try {
    list = discoverFn();
  } catch (error) {
    const message = sanitizeCompatText(error?.message || error);
    if (json) jsonEmit(stdout, { ok: false, error: 'discover_failed', message });
    else stderr(`兼容性测试失败：${message}`);
    return 1;
  }
  const harnesses = pickHarnesses(list, flags.only);
  if (!harnesses.length) {
    if (json) jsonEmit(stdout, { ok: false, error: 'no_harnesses', results: [] });
    else stderr('没有检测到可测试的 Harness（先安装 CLI，或检查 --only）');
    return 1;
  }
  if (flags.yes !== true) {
    if (json) {
      const planned = summarizeCompatResults([]);
      jsonEmit(stdout, {
        ok: true,
        dryRun: true,
        prompt,
        harnesses: harnesses.map((item) => ({
          id: item.id,
          name: item.name || '',
          version: item.version || '',
        })),
        results: [],
        summary: { ...planned, total: harnesses.length, planned: harnesses.length },
      });
    } else {
      printPlan(harnesses, prompt, stdout);
    }
    return 0;
  }

  const results = [];
  for (const harness of harnesses) {
    progress(`测试 ${harness.id} …`);
    results.push(
      sanitizeCompatResult(
        runOneFn(harness, {
          prompt,
          timeoutSec: flags.timeout,
          keep: flags.keep === true,
          log: progress,
        }),
      ),
    );
  }

  if (json) {
    const summary = summarizeCompatResults(results);
    jsonEmit(stdout, { ok: summary.failed === 0, summary, results });
  } else {
    printResults(results, stdout);
  }
  return results.some((item) => item.state !== 'COMPLETED') ? 1 : 0;
}

function main() {
  const json = process.argv.includes('--json');
  try {
    process.exitCode = runCompatCli(process.argv.slice(2));
  } catch (error) {
    const message = sanitizeCompatText(error?.message || error);
    if (json) {
      console.log(JSON.stringify({ ok: false, error: 'compat_failed', message }));
    } else {
      console.error(`兼容性测试失败：${message}`);
    }
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
