import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  parseCompatArgs,
  pickHarnesses,
  summarizeRun,
  latestRunRecord,
  runCompatCli,
  compatConfigForWork,
  classifyCompatFailure,
  summarizeCompatResults,
} from '../scripts/compat-harnesses.mjs';

test('compat 临时配置：保留自定义项/凭据，只把 workspaceRoots 换成临时 work 目录', () => {
  const work = path.join(os.tmpdir(), 'icolink-compat-work');
  const user = {
    version: 1,
    settings: { workspaceRoots: ['D:\\real-project'], maxConcurrent: 4 },
    secrets: { TEST_KEY: 'value' },
    overrides: { codex: { args: ['exec', '{prompt}'] } },
  };
  const next = compatConfigForWork(user, work);
  assert.deepEqual(next.settings.workspaceRoots, [path.resolve(work)]);
  assert.equal(next.settings.maxConcurrent, 4);
  assert.deepEqual(next.overrides, user.overrides);
  assert.deepEqual(next.secrets, user.secrets);
  assert.deepEqual(user.settings.workspaceRoots, ['D:\\real-project'], '不得修改入参');
  assert.notEqual(next.settings, user.settings, 'settings 必须是新对象');
  assert.deepEqual(compatConfigForWork(null, work), {
    settings: { workspaceRoots: [path.resolve(work)] },
  });
  assert.deepEqual(compatConfigForWork([], work), {
    settings: { workspaceRoots: [path.resolve(work)] },
  });
  for (const badSettings of [null, [], 'x']) {
    assert.deepEqual(compatConfigForWork({ settings: badSettings, secrets: { K: 'v' } }, work), {
      settings: { workspaceRoots: [path.resolve(work)] },
      secrets: { K: 'v' },
    });
  }
  for (const badTop of ['str', 42, null, []]) {
    assert.deepEqual(compatConfigForWork(badTop, work), {
      settings: { workspaceRoots: [path.resolve(work)] },
    });
  }
});

test('兼容性：解析 --only / --timeout / --plan', () => {
  assert.deepEqual(parseCompatArgs(['--plan']), { plan: true });
  assert.deepEqual(parseCompatArgs(['--only', 'claude,codex', '--timeout', '60']), {
    only: 'claude,codex',
    timeout: '60',
  });
  assert.deepEqual(parseCompatArgs(['--yes', '--json']), { yes: true, json: true });
});

test('兼容性：只保留已检测到且命中 --only 的 Harness', () => {
  const list = [
    { id: 'claude', detected: true },
    { id: 'codex', detected: false },
    { id: 'gemini', detected: true },
  ];
  assert.deepEqual(
    pickHarnesses(list).map((item) => item.id),
    ['claude', 'gemini'],
  );
  assert.deepEqual(
    pickHarnesses(list, 'gemini').map((item) => item.id),
    ['gemini'],
  );
  assert.deepEqual(pickHarnesses(list, 'codex'), []);
});

test('兼容性：运行摘要带状态、失败分类与耗时', () => {
  const summary = summarizeRun({
    state: 'FAILED',
    startedAt: '2026-12-14T00:00:00.000Z',
    endedAt: '2026-12-14T00:00:05.000Z',
    steps: [{ harnessId: 'claude', error: 'rate limit', output: 'abc' }],
  });
  assert.equal(summary.state, 'FAILED');
  assert.equal(summary.durationMs, 5000);
  assert.equal(summary.error, 'rate limit');
  assert.equal(summary.outputChars, 3);
});

test('兼容性：没有运行记录时明确报 NO_RUN', () => {
  assert.equal(summarizeRun(null).state, 'NO_RUN');
  assert.equal(summarizeRun(null).failure, 'no_run');
});

test('P1-5 v2 分文件：索引没有 steps 时读取 runs/<id>.json 生成准确摘要', (t) => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-compat-v2-')));
  t.after(() => {
    try {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
    } catch {
      /* 清理失败不影响测试结论 */
    }
  });
  fs.mkdirSync(path.join(home, 'runs'), { recursive: true });
  fs.writeFileSync(
    path.join(home, 'sessions.json'),
    JSON.stringify({
      version: 2,
      runs: [
        {
          id: 'run_old00001',
          state: 'COMPLETED',
          createdAt: '2026-12-14T00:00:00.000Z',
          updatedAt: '2026-12-14T00:00:01.000Z',
          endedAt: '2026-12-14T00:00:01.000Z',
          stepCount: 1,
        },
        {
          id: 'run_last0002',
          state: 'FAILED',
          createdAt: '2026-12-14T00:00:00.000Z',
          updatedAt: '2026-12-14T00:00:06.000Z',
          endedAt: '2026-12-14T00:00:06.000Z',
          stepCount: 1,
        },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(home, 'runs', 'run_last0002.json'),
    JSON.stringify({
      id: 'run_last0002',
      state: 'FAILED',
      startedAt: '2026-12-14T00:00:00.000Z',
      endedAt: '2026-12-14T00:00:06.000Z',
      steps: [
        {
          harnessId: 'codex',
          state: 'FAILED',
          failure: { kind: 'auth' },
          error: '未登录',
          output: 'abcde',
        },
      ],
    }),
  );
  const run = latestRunRecord(home);
  assert.equal(run?.id, 'run_last0002');
  assert.equal(run?.steps?.length, 1);
  const summary = summarizeRun(run);
  assert.equal(summary.state, 'FAILED');
  assert.equal(summary.durationMs, 6000);
  assert.equal(summary.failure, 'auth');
  assert.equal(summary.error, '未登录');
  assert.equal(summary.outputChars, 5);
});

test('P1-5 v2 分文件：运行文件缺失回退索引且非法 id 不拼路径', (t) => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-compat-miss-')));
  t.after(() => {
    try {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
    } catch {
      /* 清理失败不影响测试结论 */
    }
  });
  fs.writeFileSync(
    path.join(home, 'sessions.json'),
    JSON.stringify({
      version: 2,
      runs: [{ id: 'run_missing1', state: 'COMPLETED', endedAt: '2026-12-14T00:00:01.000Z' }],
    }),
  );
  const run = latestRunRecord(home);
  assert.equal(run?.id, 'run_missing1');
  assert.equal(summarizeRun(run).state, 'COMPLETED');

  fs.writeFileSync(
    path.join(home, 'sessions.json'),
    JSON.stringify({ version: 2, runs: [{ id: '../escape', state: 'FAILED' }] }),
  );
  assert.equal(latestRunRecord(home), null);
});

test('P1-5 compat CLI：--json 无论是否加 --yes 都只输出纯 JSON', () => {
  const discover = () => [
    { id: 'codex', name: 'Codex', detected: true, version: '1.2.3' },
    { id: 'claude', name: 'Claude', detected: false, version: '' },
  ];
  const runOne = (harness) => ({
    id: harness.id,
    name: harness.name,
    version: harness.version,
    exitCode: 0,
    timedOut: false,
    wallMs: 1200,
    state: 'COMPLETED',
    durationMs: 1000,
    failure: '',
    error: '',
    outputChars: 2,
    stderr: '',
  });

  const plan = { stdout: [], stderr: [] };
  let code = runCompatCli(['--json'], {
    discover,
    runOne,
    stdout: (line) => plan.stdout.push(line),
    stderr: (line) => plan.stderr.push(line),
  });
  assert.equal(code, 0);
  assert.equal(plan.stderr.length, 0);
  const planJson = JSON.parse(plan.stdout.join('\n'));
  assert.equal(planJson.ok, true);
  assert.equal(planJson.dryRun, true);
  assert.equal(planJson.harnesses.length, 1);
  assert.equal(planJson.harnesses[0].id, 'codex');

  const run = { stdout: [], stderr: [] };
  code = runCompatCli(['--yes', '--json'], {
    discover,
    runOne,
    stdout: (line) => run.stdout.push(line),
    stderr: (line) => run.stderr.push(line),
  });
  assert.equal(code, 0);
  const runJson = JSON.parse(run.stdout.join('\n'));
  assert.equal(runJson.ok, true);
  assert.equal(runJson.results.length, 1);
  assert.equal(runJson.results[0].state, 'COMPLETED');
  assert.ok(
    run.stderr.some((line) => line.includes('测试 codex')),
    '进度日志必须走 stderr',
  );
  assert.ok(!run.stdout.join('\n').includes('测试 codex'), 'stdout 不能混入进度日志');
});

test('P1-5 compat CLI：--json 失败时也输出纯 JSON', () => {
  const out = { stdout: [], stderr: [] };
  const code = runCompatCli(['--json', '--only', 'missing'], {
    discover: () => [{ id: 'codex', detected: true }],
    runOne: () => {
      throw new Error('不应调用真实 Harness');
    },
    stdout: (line) => out.stdout.push(line),
    stderr: (line) => out.stderr.push(line),
  });
  assert.equal(code, 1);
  const parsed = JSON.parse(out.stdout.join('\n'));
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error, 'no_harnesses');
});

test('4B compat：默认不执行真实探测/调用，--plan 与 --yes 冲突拒绝执行', () => {
  let calls = 0;
  const discover = () => [{ id: 'codex', name: 'Codex', detected: true, version: '1.0.0' }];
  const runOne = () => {
    calls += 1;
    return { id: 'codex', state: 'COMPLETED', failure: '', error: '', stderr: '' };
  };
  const out = [];
  assert.equal(
    runCompatCli(['--json'], {
      discover,
      runOne,
      stdout: (line) => out.push(line),
      stderr: () => {},
    }),
    0,
  );
  assert.equal(calls, 0, '没有 --yes 时不能调用真实 Harness');
  assert.equal(JSON.parse(out.join('\n')).dryRun, true);
  // 布尔门槛必须是真正的 --yes；值形态不能触发真实调用。
  assert.equal(
    runCompatCli(['--json', '--yes=1'], {
      discover,
      runOne,
      stdout: () => {},
      stderr: () => {},
    }),
    0,
  );
  assert.equal(calls, 0, '--yes=1 不是显式 --yes');
  const conflict = [];
  assert.equal(
    runCompatCli(['--plan', '--yes', '--json'], {
      discover,
      runOne,
      stdout: (line) => conflict.push(line),
      stderr: () => {},
    }),
    1,
  );
  assert.equal(calls, 0, '--plan 与 --yes 冲突时不能偷偷真实执行');
  const parsed = JSON.parse(conflict.join('\n'));
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error, 'conflicting_flags');
});

test('4B compat：失败分类与 JSON 摘要稳定（含超时/鉴权/无运行记录）', () => {
  assert.equal(classifyCompatFailure({ state: 'COMPLETED' }), '');
  assert.equal(classifyCompatFailure({ state: 'TIMED_OUT', timedOut: true }), 'timeout');
  assert.equal(classifyCompatFailure({ state: 'FAILED', failure: 'auth' }), 'auth');
  assert.equal(classifyCompatFailure({ state: 'NO_RUN', failure: 'no_run' }), 'no_run');
  assert.equal(classifyCompatFailure({ state: 'FAILED', exitCode: 2 }), 'exit_nonzero');
  assert.equal(classifyCompatFailure(null), 'unknown');

  const summary = summarizeCompatResults([
    { id: 'a', state: 'COMPLETED' },
    { id: 'b', state: 'FAILED', failure: 'auth', exitCode: 1 },
    { id: 'c', state: 'TIMED_OUT', timedOut: true },
  ]);
  assert.equal(summary.total, 3);
  assert.equal(summary.completed, 1);
  assert.equal(summary.failed, 2);
  assert.deepEqual(summary.byState, { COMPLETED: 1, FAILED: 1, TIMED_OUT: 1 });
  assert.deepEqual(summary.byFailure, { auth: 1, timeout: 1 });

  const out = [];
  const code = runCompatCli(['--yes', '--json'], {
    discover: () => [
      { id: 'codex', name: 'Codex', detected: true, version: '1.0.0' },
      { id: 'claude', name: 'Claude', detected: true, version: '2.0.0' },
    ],
    runOne: (harness) =>
      harness.id === 'codex'
        ? { id: 'codex', state: 'COMPLETED', failure: '', error: '', stderr: '' }
        : {
            id: 'claude',
            state: 'TIMED_OUT',
            timedOut: true,
            exitCode: null,
            failure: '',
            error: '超时',
            stderr: '',
          },
    stdout: (line) => out.push(line),
    stderr: () => {},
  });
  assert.equal(code, 1);
  const parsed = JSON.parse(out.join('\n'));
  assert.equal(parsed.ok, false);
  assert.equal(parsed.summary.total, 2);
  assert.equal(parsed.summary.completed, 1);
  assert.equal(parsed.summary.failed, 1);
  assert.deepEqual(parsed.summary.byFailure, { timeout: 1 });
});
