/* P2-5 输出上限优雅降级：超软上限落盘截断继续跑、硬上限才终止、历史全文分页与搜索。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { executeHarness } from '../src/runner.js';
import { pruneSpills } from '../src/output-spill.js';
import { ConfigStore } from '../src/config.js';
import { Orchestrator } from '../src/orchestrator.js';
import { Store } from '../src/store.js';
import { startServer } from '../src/server.js';

function tempDir(t, prefix = 'icolink-out-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function nodeHarness(script) {
  return {
    id: 'out-test',
    name: 'Out Test',
    monogram: 'OT',
    command: process.execPath,
    args: ['-e', script],
    promptMode: 'stdin',
    streamFormat: 'plain',
    timeoutMs: 20_000,
  };
}

test('超过软输出上限：截断展示并落盘溢出，继续完成当前步骤而不是终止进程', async (t) => {
  const dir = tempDir(t);
  const spillPath = path.join(dir, 'output-spills', 'run_demo01-stp_demo01.txt');
  const script = [
    'const out = "BEGIN-MARK " + "A".repeat(2500) + " sk-verysecretoutput1234567890 " + "END-MARK\\n";',
    'process.stdout.write(out);',
  ].join('');
  const result = await executeHarness({
    harness: nodeHarness(script),
    prompt: 'hi',
    cwd: process.cwd(),
    envPassthrough: [],
    maxOutputChars: 1000,
    spillPath,
  });
  assert.equal(result.state, 'COMPLETED', `不应因超过 2 MB 展示上限终止：${result.error}`);
  assert.equal(result.reason, 'ok');
  assert.equal(result.truncated, true);
  assert.equal(result.output.length, 1000);
  assert.match(result.output, /BEGIN-MARK/);
  assert.equal(result.output.includes('END-MARK'), false);
  assert.ok(result.outputLimit, '应带结构化输出上限说明');
  assert.equal(result.outputLimit.limitChars, 1000);
  assert.ok(result.outputLimit.spilledChars >= 1500);
  assert.equal(result.outputLimit.spillSaved, true);
  assert.equal(result.outputLimit.spillTruncated, false);
  assert.equal(fs.existsSync(spillPath), true);
  const saved = fs.readFileSync(spillPath, 'utf8');
  assert.match(saved, /END-MARK/);
  assert.ok(saved.length >= 1500);
  assert.equal(saved.includes('sk-verysecretoutput1234567890'), false, '落盘溢出同样必须脱敏');
  // 没有落盘路径时也只截断不杀进程，并明确标记未落盘。
  const noSpill = await executeHarness({
    harness: nodeHarness(script),
    prompt: 'hi',
    cwd: process.cwd(),
    envPassthrough: [],
    maxOutputChars: 1000,
  });
  assert.equal(noSpill.state, 'COMPLETED');
  assert.equal(noSpill.truncated, true);
  assert.equal(noSpill.outputLimit.spillSaved, false);
  assert.equal(noSpill.outputLimit.spilledChars >= 1500, true);
});

test('输出上限可配置且有安全边界：默认 2 MB，设置可调低到 100k..2M', (t) => {
  const dir = tempDir(t);
  const store = new ConfigStore(path.join(dir, 'config.json'));
  assert.equal(store.settings.stepOutputLimitChars, 2_000_000);
  const low = store.updateSettings({ stepOutputLimitChars: 5000 });
  assert.equal(low.stepOutputLimitChars, 100_000);
  const custom = store.updateSettings({ stepOutputLimitChars: 400_000 });
  assert.equal(custom.stepOutputLimitChars, 400_000);
  const high = store.updateSettings({ stepOutputLimitChars: 99_000_000 });
  assert.equal(high.stepOutputLimitChars, 2_000_000);
  const bad = store.updateSettings({ stepOutputLimitChars: 'oops' });
  assert.equal(bad.stepOutputLimitChars, 2_000_000);
});

test('步骤落盘保留输出上限元数据，Orchestrator 把配置上限与安全落盘路径传给 runner', async (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const harness = { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60_000 };
  let seen = null;
  const orchestrator = new Orchestrator({
    store,
    dataDir: dir,
    config: {
      settings: {
        maxConcurrent: 2,
        defaultTimeoutMs: 60_000,
        workspaceRoots: [dir],
        stepOutputLimitChars: 123_456,
      },
      findHarness: (id) => (id === 'a' ? harness : null),
      runtimeSecrets: () => ({}),
    },
    board: null,
    execute: async (options) => {
      seen = options;
      options.onChunk?.('开头内容', 'out');
      return {
        state: 'COMPLETED',
        reason: 'ok',
        output: '开头内容' + 'x'.repeat(20),
        exitCode: 0,
        durationMs: 3,
        error: '',
        truncated: true,
        stdinMode: true,
        outputLimit: {
          limitChars: 123_456,
          spilledChars: 500,
          spillSaved: true,
          spillTruncated: false,
        },
      };
    },
  });
  const started = await orchestrator.start({
    prompt: '写长报告',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: dir,
  });
  for (let i = 0; i < 400; i += 1) {
    const run = store.get(started.id);
    if (run && ['COMPLETED', 'FAILED'].includes(run.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const step = store.get(started.id).steps[0];
  assert.equal(step.state, 'COMPLETED');
  assert.equal(step.truncated, true);
  assert.equal(step.outputLimitChars, 123_456);
  assert.equal(step.outputSpilledChars, 500);
  assert.equal(step.outputSpillSaved, true);
  assert.equal(step.outputSpillTruncated, false);
  assert.equal(seen.maxOutputChars, 123_456);
  assert.ok(seen.spillPath.startsWith(path.join(dir, 'output-spills')));
  assert.match(path.basename(seen.spillPath), new RegExp(`^${started.id}-${step.id}\\.txt$`));
  store.persist();
  const reloaded = new Store(store.file);
  const back = reloaded.get(started.id).steps[0];
  assert.equal(back.outputLimitChars, 123_456);
  assert.equal(back.outputSpilledChars, 500);
  assert.equal(back.outputSpillSaved, true);
});

test('溢出落盘硬上限终止与目录清理：删 run/裁剪总量会移除溢出文件；合成步骤读取最新设置', async (t) => {
  const dir = tempDir(t);
  const script = ['process.stdout.write("A".repeat(4200000));', 'setTimeout(() => {}, 5000);'].join('');
  const spillPath = path.join(dir, 'output-spills', 'run_hardcap1-stp_hardcap1.txt');
  const hard = await executeHarness({
    harness: nodeHarness(script),
    prompt: 'hi',
    cwd: process.cwd(),
    envPassthrough: [],
    maxOutputChars: 1000,
    spillPath,
  });
  assert.equal(hard.state, 'FAILED');
  assert.equal(hard.reason, 'output_limit_chars');
  assert.match(hard.error, /OUTPUT_LIMIT_EXCEEDED|落盘/);
  assert.equal(hard.truncated, true);
  assert.equal(hard.outputLimit.spillTruncated, true);
  assert.equal(fs.existsSync(spillPath), true);

  // 删除话题会同时清理溢出文件。
  const store = new Store(path.join(dir, 'sessions.json'));
  const run = store.createRun({
    prompt: '写长输出',
    mode: 'broadcast',
    cwd: dir,
    harnessIds: ['a'],
  });
  const step = store.addStep(run.id, { harnessId: 'a', name: '甲' });
  store.finishRun(run.id, 'COMPLETED', '', 'ok');
  const file = path.join(dir, 'output-spills', `${run.id}-${step.id}.txt`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'spill');
  const deleted = store.deleteThread(run.id);
  assert.equal(deleted.removed.includes(run.id), true);
  assert.equal(fs.existsSync(file), false, '删除运行记录时必须清理溢出文件');

  // 总量上限：按修改时间从旧到新裁剪，保留最新文件。
  const spillDir = path.join(dir, 'output-spills');
  const oldFile = path.join(spillDir, 'run_oldspill1-stp_old1.txt');
  const newFile = path.join(spillDir, 'run_newspill1-stp_new1.txt');
  fs.writeFileSync(oldFile, 'o'.repeat(80));
  fs.writeFileSync(newFile, 'n'.repeat(30));
  const oldTime = new Date(Date.now() - 60_000);
  fs.utimesSync(oldFile, oldTime, oldTime);
  const pruned = pruneSpills(dir, { maxTotalBytes: 40 });
  assert.ok(pruned.removed >= 1);
  assert.equal(fs.existsSync(oldFile), false);
  assert.equal(fs.existsSync(newFile), true);

  // 汇总步骤读取运行期更新后的输出上限（settings 改为 getter）。
  const harnessA = { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60_000 };
  const harnessB = { id: 'b', name: '乙', monogram: '乙', detected: true, timeoutMs: 60_000 };
  const config = {
    settings: {
      maxConcurrent: 2,
      defaultTimeoutMs: 60_000,
      workspaceRoots: [dir],
      stepOutputLimitChars: 2_000_000,
    },
    findHarness: (id) => (id === 'a' ? harnessA : id === 'b' ? harnessB : null),
    runtimeSecrets: () => ({}),
  };
  const store2 = new Store(path.join(dir, 'sessions2.json'));
  const seenLimits = [];
  const orchestrator = new Orchestrator({
    store: store2,
    config,
    board: null,
    execute: async ({ harness, prompt, onChunk, maxOutputChars }) => {
      seenLimits.push(maxOutputChars);
      const output =
        prompt.includes('汇总结论') || prompt.includes('你是这次协作的汇总者')
          ? '汇总结论'
          : `${harness.name} 产出`;
      onChunk?.(output);
      return {
        state: 'COMPLETED',
        reason: 'ok',
        output,
        exitCode: 0,
        durationMs: 2,
        error: '',
        truncated: false,
        stdinMode: true,
      };
    },
  });
  // 运行期更换 settings 对象（ConfigStore.updateSettings 会整对象替换）。
  config.settings = { ...config.settings, stepOutputLimitChars: 234_567 };
  const started = await orchestrator.start({
    prompt: '两个参与者',
    harnessIds: ['a', 'b'],
    mode: 'broadcast',
    synthesize: true,
    cwd: dir,
  });
  for (let i = 0; i < 600; i += 1) {
    const current = store2.get(started.id);
    if (current && ['COMPLETED', 'FAILED'].includes(current.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(seenLimits.length >= 3, `应包含两个参与者与汇总：${seenLimits.join(',')}`);
  assert.ok(
    seenLimits.every((value) => value === 234_567),
    `所有步骤与汇总都应读到新上限：${seenLimits}`,
  );
});

test('历史输出接口：支持分页与关键词搜索全文（含落盘溢出），默认仍返回完整正文', async (t) => {
  const dir = tempDir(t);
  const sessions = path.join(dir, 'sessions.json');
  fs.writeFileSync(sessions, '{}');
  const spillDir = path.join(dir, 'output-spills');
  fs.mkdirSync(spillDir, { recursive: true });
  const runId = 'run_pages01';
  const spillText = `${'y'.repeat(40)} NEEDLE-CLAUSE ${'z'.repeat(60)} sk-pagesecret1234567890`;
  fs.writeFileSync(path.join(spillDir, `${runId}-s1.txt`), spillText);
  const run = {
    id: runId,
    cwd: dir,
    steps: [
      {
        id: 's1',
        state: 'COMPLETED',
        output: 'x'.repeat(100),
        truncated: true,
        outputLimitChars: 100,
        outputSpilledChars: spillText.length,
        outputSpillSaved: true,
        outputSpillTruncated: false,
      },
    ],
    synthesis: null,
    materials: [],
  };
  const core = {
    store: { file: sessions, get: (id) => (id === run.id ? run : null) },
    config: { settings: { workspaceRoots: [dir] }, listHarnessesAsync: async () => [] },
  };
  const token = 'pages-token-0123456789';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const auth = { Authorization: `Bearer ${token}` };
  const base = `http://127.0.0.1:${server.port}/api/runs/${runId}/steps/s1/output`;

  const full = await fetch(base, { headers: auth });
  assert.equal(full.status, 200);
  const fullBody = await full.json();
  assert.equal(fullBody.length, fullBody.output.length);
  assert.ok(fullBody.output.length >= 200, `完整正文应包含落盘溢出，实际 ${fullBody.output.length}`);
  assert.ok(fullBody.output.length <= 100 + spillText.length);
  assert.equal(fullBody.output.includes('sk-pagesecret1234567890'), false, '接口回显同样脱敏');
  assert.match(fullBody.output, /NEEDLE-CLAUSE/);
  assert.equal(fullBody.spilled, true);
  assert.equal(fullBody.outputLimit.limitChars, 100);

  const first = await fetch(`${base}?limit=20&offset=0`, { headers: auth });
  assert.equal(first.status, 200);
  const firstBody = await first.json();
  assert.equal(firstBody.output.length, 20);
  assert.equal(firstBody.hasMore, true);
  assert.equal(firstBody.nextOffset, 20);
  assert.ok(firstBody.totalLength >= 200);
  assert.equal(firstBody.pageOffset, 0);

  const spillPage = await fetch(`${base}?limit=30&offset=100`, { headers: auth });
  const spillBody = await spillPage.json();
  assert.equal(spillBody.output, spillText.slice(0, 30));

  const found = await fetch(`${base}?limit=120&offset=100&q=needle-clause`, { headers: auth });
  assert.equal(found.status, 200);
  const foundBody = await found.json();
  assert.ok(foundBody.matchCount >= 1);
  assert.ok(foundBody.matches[0].offset >= 100);
  assert.equal(foundBody.output.includes('NEEDLE-CLAUSE'), true);
  assert.ok(foundBody.length <= 120);

  const tooLongQuery = await fetch(`${base}?q=${'a'.repeat(201)}`, { headers: auth });
  assert.equal(tooLongQuery.status, 400);
  const badLimit = await fetch(`${base}?limit=abc`, { headers: auth });
  assert.equal(badLimit.status, 400);
});
