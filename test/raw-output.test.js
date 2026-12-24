/**
 * P0-1 / P0-1a / P0-2：原始输出留档、查看接口与 runner 状态区分。
 *
 * 覆盖：
 * - runner 返回脱敏后、展示过滤前的 raw / stderr 与结构化过滤标记；
 * - 被安全过滤丢弃与真正空输出分成 output_filtered / empty_output；
 * - finishStep 把 raw/stderr 写进独立 sidecar 文件（不进入运行记录与公开快照）；
 * - GET /api/runs/:id/steps/:stepId/raw 的令牌、路径与下载边界，以及旧记录降级。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { executeHarness } from '../src/runner.js';
import { Store, publicRun } from '../src/store.js';
import { finishStep } from '../src/orchestrator/step-finish.js';
import { MAX_RAW_SIDECAR_BYTES } from '../src/store/constants.js';
import { startServer } from '../src/server.js';

const TEMP_DIRS = [];
function tempDir(prefix = 'icolink-raw-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TEMP_DIRS.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of TEMP_DIRS.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
    } catch {
      /* 清理失败不影响测试结论 */
    }
  }
});

function plainHarness(script) {
  return {
    id: 'plain-raw-test',
    name: 'Plain Raw Test',
    monogram: 'PR',
    command: process.execPath,
    args: ['-e', script],
    promptMode: 'stdin',
    streamFormat: 'plain',
    timeoutMs: 20_000,
  };
}

async function runScript(script, prompt = 'hi') {
  return executeHarness({
    harness: plainHarness(script),
    prompt,
    cwd: process.cwd(),
    envPassthrough: [],
  });
}

const NO_HOOK_FENCED_TRANSCRIPT = [
  'OpenAI Codex v0.167.0-alpha.3.2',
  '--------',
  'model: Qwen',
  '--------',
  'user',
  'hi',
  'exec',
  '"/bin/sh" -c X in /tmp/a',
  ' succeeded in 1ms:',
  'tool output',
  'codex',
  '',
  '## 结论',
  '',
  '```js',
  'const a = 1;',
  '```',
  '完成',
  'tokens used',
  '10',
].join('\n');

const dropScript = `process.stderr.write(${JSON.stringify(NO_HOOK_FENCED_TRANSCRIPT)});`;

test('P0-1 runner 捕获脱敏后、展示过滤前的 raw 与 stderr', async () => {
  const secret = 'sk-raw-capture-1234567890abcdef';
  const script = [
    `process.stdout.write(${JSON.stringify(`正常回答 ${secret}\n`)});`,
    `process.stderr.write(${JSON.stringify(`WARN detail ${secret}\n`)});`,
  ].join(' ');
  const result = await runScript(script);
  assert.equal(result.state, 'COMPLETED');
  assert.match(result.raw, /^正常回答 \[已隐藏/);
  assert.match(result.stderr, /^WARN detail \[已隐藏/);
  assert.ok(!String(result.raw).includes(secret));
  assert.ok(!String(result.stderr).includes(secret));
  assert.equal(typeof result.filtering, 'object');
  assert.ok(Number.isInteger(result.filtering.filteredLines));
});

test('P0-1a Codex fail-closed 丢围栏回答：output_filtered + droppedAnswer + raw 保留', async () => {
  const result = await runScript(dropScript);
  assert.equal(result.state, 'FAILED');
  assert.equal(result.reason, 'output_filtered');
  assert.equal(result.output, '');
  assert.equal(result.filtering.droppedAnswer, true);
  assert.match(String(result.filtering.dropReason), /codex_/);
  assert.match(String(result.filtering.dropReason), /fence|tentative|unsafe/);
  assert.match(result.stderr, /```js/);
  assert.match(result.stderr, /const a = 1;/);
  assert.ok(!result.error.includes('完整会话记录里保留了原始 stderr'));
  assert.match(result.error, /原始输出/);
});

test('P0-2 真正空输出仍保持 empty_output，不冒充被过滤', async () => {
  const result = await runScript('process.exit(0);');
  assert.equal(result.state, 'FAILED');
  assert.equal(result.reason, 'empty_output');
  assert.equal(result.filtering.droppedAnswer, false);
  assert.ok(!result.error.includes('完整会话记录里保留了原始 stderr'));
});

test('P0-1 finishStep 落盘 raw/stderr sidecar 并在 step 上记录结构化标记', () => {
  const dir = tempDir();
  const store = new Store(path.join(dir, 'sessions.json'));
  const run = store.createRun({
    prompt: '测试原始输出留档',
    mode: 'broadcast',
    cwd: dir,
    harnessIds: ['plain-raw-test'],
  });
  const step = store.addStep(run.id, { harnessId: 'plain-raw-test', name: '甲', monogram: '甲' });
  const result = {
    state: 'FAILED',
    reason: 'output_filtered',
    exitCode: 0,
    error: '回答被安全过滤丢弃（保持 fail-closed 安全取舍）',
    durationMs: 12,
    output: '',
    raw: 'RAW_UNIQUE_PRE_FILTER',
    stderr: 'STDERR_UNIQUE_LINE\n',
    rawTruncated: false,
    stderrTruncated: true,
    truncation: {
      rawTruncated: false,
      stderrTruncated: true,
    },
    filtering: {
      filteredLines: 7,
      filteredChars: 45,
      droppedAnswer: true,
      dropReason: 'codex_unsafe_fence',
      diagnosticsTruncated: 3,
    },
    truncated: false,
    stdinMode: false,
  };
  const finished = finishStep({
    runId: run.id,
    step,
    harness: { id: 'plain-raw-test', name: '甲' },
    taskId: '',
    label: '',
    result,
    stderrText: result.stderr,
    store,
    board: null,
    budget: null,
    collectKnowledge: () => {},
    syncBudget: () => {},
    stopForBudget: () => {},
  });
  assert.equal(finished.state, 'FAILED');
  const stored = store.get(run.id).steps.find((item) => item.id === step.id);
  assert.equal(stored.reason, 'output_filtered');
  assert.equal(stored.failure.kind, 'output_filtered');
  assert.equal(stored.filteredLines, 7);
  assert.equal(stored.filteredChars, 45);
  assert.equal(stored.droppedAnswer, true);
  assert.equal(stored.dropReason, 'codex_unsafe_fence');
  assert.equal(stored.diagnosticsTruncated, 3);
  assert.equal(stored.rawSaved, true);
  assert.equal(stored.rawTruncated, false);
  assert.equal(stored.stderrSaved, true);
  assert.equal(stored.stderrTruncated, true);

  const record = store.readStepRaw(run.id, step.id);
  assert.equal(record.ok, true);
  assert.equal(record.data.raw, 'RAW_UNIQUE_PRE_FILTER');
  assert.equal(record.data.stderr, 'STDERR_UNIQUE_LINE\n');
  assert.equal(record.data.stderrTruncated, true);
  assert.equal(record.data.filtering.droppedAnswer, true);

  const publicStep = publicRun(store.get(run.id)).steps.find((item) => item.id === step.id);
  assert.equal(publicStep.rawAvailable, true);
  assert.equal(publicStep.stderrAvailable, true);
  assert.equal(publicStep.droppedAnswer, true);
  assert.equal(publicStep.filteredLines, 7);
  assert.equal(publicStep.stderrTruncated, true);
  assert.equal(
    JSON.stringify(publicRun(store.get(run.id))).includes('RAW_UNIQUE_PRE_FILTER'),
    false,
    '原始文本不能进公开快照',
  );
});

test('P0-1 旧记录没有 raw sidecar：读取返回缺失，不伪造内容', () => {
  const dir = tempDir();
  const store = new Store(path.join(dir, 'sessions.json'));
  const run = store.createRun({ prompt: '旧记录', mode: 'broadcast', cwd: dir, harnessIds: ['h'] });
  const step = store.addStep(run.id, { harnessId: 'h', name: '旧', monogram: '旧' });
  store.updateStep(run.id, step.id, { state: 'COMPLETED', output: '旧记录输出' });
  store.persist();
  const record = store.readStepRaw(run.id, step.id);
  assert.equal(record.ok, false);
  assert.equal(record.reason, 'missing');
  const pub = publicRun(store.get(run.id)).steps.find((item) => item.id === step.id);
  assert.equal(pub.rawAvailable, false);
  assert.equal(pub.droppedAnswer, false);
});

test('P0-1 raw sidecar 路径校验拒绝穿越、超限读取拒绝', () => {
  const dir = tempDir();
  const store = new Store(path.join(dir, 'sessions.json'));
  const run = store.createRun({ prompt: '路径', mode: 'broadcast', cwd: dir, harnessIds: ['h'] });
  const step = store.addStep(run.id, { harnessId: 'h', name: '甲', monogram: '甲' });
  assert.equal(store.saveStepRaw(run.id, '../escape', { raw: 'x', stderr: '' }), false);
  assert.equal(store.readStepRaw(run.id, '../escape').ok, false);
  store.saveStepRaw(run.id, step.id, { raw: 'ok', stderr: 'err' });
  const rawFile = store.rawPath(run.id, step.id);
  assert.ok(fs.existsSync(rawFile));
  fs.writeFileSync(rawFile, 'x'.repeat(MAX_RAW_SIDECAR_BYTES + 16));
  const tooLarge = store.readStepRaw(run.id, step.id);
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.reason, 'too_large');
});

async function bootRawServer(t, store) {
  const token = 'raw-api-token';
  const core = {
    store,
    config: { settings: { workspaceRoots: [] }, listHarnessesAsync: async () => [] },
    orchestrator: { queueStats: () => ({ queued: 0, running: 0 }) },
  };
  const server = await startServer({ core, token, port: 0 });
  t.after(async () => {
    await server.close();
  });
  return { base: `http://127.0.0.1:${server.port}`, token };
}

test('P0-1 GET /api/runs/:id/steps/:stepId/raw：鉴权、安全头、JSON 与下载', async (t) => {
  const dir = tempDir();
  const store = new Store(path.join(dir, 'sessions.json'));
  const run = store.createRun({ prompt: '接口', mode: 'broadcast', cwd: dir, harnessIds: ['h'] });
  const step = store.addStep(run.id, { harnessId: 'h', name: '甲', monogram: '甲' });
  store.updateStep(run.id, step.id, {
    state: 'FAILED',
    reason: 'output_filtered',
    error: '被过滤丢弃',
    output: '',
    filteredLines: 4,
    droppedAnswer: true,
    dropReason: 'codex_unsafe_fence',
    rawSaved: true,
    stderrSaved: true,
  });
  assert.equal(
    store.saveStepRaw(run.id, step.id, {
      raw: '<script>RAW_HTML</script>',
      stderr: 'STDERR_BODY\n',
      rawTruncated: true,
      stderrTruncated: false,
      filtering: {
        filteredLines: 4,
        filteredChars: 20,
        droppedAnswer: true,
        dropReason: 'codex_unsafe_fence',
        diagnosticsTruncated: 2,
      },
    }),
    true,
  );
  const { base, token } = await bootRawServer(t, store);
  const url = `${base}/api/runs/${run.id}/steps/${step.id}/raw`;
  const auth = { Authorization: `Bearer ${token}` };

  const anon = await fetch(url);
  assert.equal(anon.status, 401, '原始输出需要令牌');
  await anon.text();

  const res = await fetch(url, { headers: auth });
  assert.equal(res.status, 200);
  assert.match(String(res.headers.get('cache-control')), /no-store/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  const data = await res.json();
  assert.equal(data.available, true);
  assert.equal(data.raw, '<script>RAW_HTML</script>');
  assert.equal(data.stderr, 'STDERR_BODY\n');
  assert.equal(data.rawTruncated, true);
  assert.equal(data.stderrTruncated, false);
  assert.equal(data.filtering.droppedAnswer, true);
  assert.equal(data.filtering.diagnosticsTruncated, 2);

  const dl = await fetch(`${url}?download=1&kind=stderr`, { headers: auth });
  assert.equal(dl.status, 200);
  assert.match(String(dl.headers.get('content-type')), /^text\/plain/);
  assert.match(String(dl.headers.get('content-disposition')), /attachment/);
  assert.equal(await dl.text(), 'STDERR_BODY\n');

  const badKind = await fetch(`${url}?download=1&kind=../x`, { headers: auth });
  assert.equal(badKind.status, 400);
  await badKind.text();

  const traversal = await fetch(`${base}/api/runs/${run.id}/steps/..%2F..%2Fraw/raw`, { headers: auth });
  assert.notEqual(traversal.status, 200);
  await traversal.text();
});

test('P0-1 GET .../raw：旧记录无 raw 返回明确 404，超限返回 413', async (t) => {
  const dir = tempDir();
  const store = new Store(path.join(dir, 'sessions.json'));
  const run = store.createRun({ prompt: '旧记录', mode: 'broadcast', cwd: dir, harnessIds: ['h'] });
  const step = store.addStep(run.id, { harnessId: 'h', name: '旧', monogram: '旧' });
  store.updateStep(run.id, step.id, { state: 'COMPLETED', output: '旧内容' });
  const { base, token } = await bootRawServer(t, store);
  const auth = { Authorization: `Bearer ${token}` };
  const url = `${base}/api/runs/${run.id}/steps/${step.id}/raw`;

  const legacy = await fetch(url, { headers: auth });
  assert.equal(legacy.status, 404);
  const body = await legacy.json();
  assert.equal(body.code, 'raw_not_saved');
  assert.match(body.error, /原始输出/);

  store.saveStepRaw(run.id, step.id, { raw: 'x', stderr: '' });
  fs.writeFileSync(store.rawPath(run.id, step.id), 'x'.repeat(MAX_RAW_SIDECAR_BYTES + 16));
  const tooLarge = await fetch(url, { headers: auth });
  assert.equal(tooLarge.status, 413);
  const largeBody = await tooLarge.json();
  assert.equal(largeBody.code, 'raw_too_large');
});

test('P0-1 删除会话时同步清理 raw sidecar', () => {
  const dir = tempDir();
  const store = new Store(path.join(dir, 'sessions.json'));
  const run = store.createRun({ prompt: '删除', mode: 'broadcast', cwd: dir, harnessIds: ['h'] });
  const step = store.addStep(run.id, { harnessId: 'h', name: '甲', monogram: '甲' });
  store.updateStep(run.id, step.id, { state: 'COMPLETED', rawSaved: true });
  store.updateRun(run.id, { state: 'COMPLETED', outcome: 'ok' });
  assert.equal(store.saveStepRaw(run.id, step.id, { raw: 'RAW_DELETE_ME', stderr: '' }), true);
  const rawFile = store.rawPath(run.id, step.id);
  const rawDir = path.dirname(rawFile);
  assert.equal(fs.existsSync(rawFile), true);
  const result = store.deleteThread(run.id);
  assert.ok(result.removed.includes(run.id));
  assert.equal(fs.existsSync(rawDir), false, '删除会话后 raw sidecar 目录也应清理');
});
