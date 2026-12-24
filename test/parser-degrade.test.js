/**
 * P1-5：结构化事件解析降级。
 *
 * 未知 JSON 事件或非 JSON 行不能静默丢失：
 * - 解析器通过 onDegrade 上报计数与原始行；
 * - runner 把脱敏原始行写入 raw 捕获（复用 P0 sidecar），并汇总到 filtering；
 * - 只有未知事件、没有可显示正文时，错误原因说明发生了降级而不是笼统空输出；
 * - 回调抛异常不影响正文解析。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createStreamParser } from '../src/parsers.js';
import { executeHarness } from '../src/runner.js';
import { Store, publicRun } from '../src/store.js';
import { finishStep } from '../src/orchestrator/step-finish.js';
import { MAX_RAW_SIDECAR_BYTES } from '../src/store/constants.js';

const TEMP_DIRS = [];
function tempDir(prefix = 'icolink-degrade-') {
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

function structuredHarness(format, script) {
  return {
    id: `${format}-degrade-test`,
    name: 'Structured Degrade Test',
    monogram: 'SD',
    command: process.execPath,
    args: ['-e', script],
    promptTransport: 'stdin',
    streamFormat: format,
    timeoutMs: 20_000,
  };
}

async function runStructured(format, script, prompt = 'hi') {
  return executeHarness({
    harness: structuredHarness(format, script),
    prompt,
    cwd: process.cwd(),
    envPassthrough: [],
  });
}

test('P1-5 Claude 解析器：未知事件与非 JSON 行上报降级且保留原行为', () => {
  const events = [];
  const parser = createStreamParser('claude-json', {
    onDegrade: (info) => events.push(info),
    onTool: () => {},
  });
  const out = [
    ...parser.push('{"type":"mystery_event","payload":1}\n'),
    ...parser.push('{"type":"mystery_text","text":"兜底正文"}\n'),
    ...parser.push('不是 JSON 的进度提示\n'),
    ...parser.push('{"type":"assistant","message":{"content":[{"type":"text","text":"正常回答"}]}}\n'),
    ...parser.flush(),
  ];
  const text = out.map((item) => item.text).join('');
  assert.match(text, /兜底正文/);
  assert.match(text, /不是 JSON 的进度提示/);
  assert.match(text, /正常回答/);
  assert.equal(events.filter((item) => item.kind === 'unknown_json').length, 2);
  assert.equal(events.filter((item) => item.kind === 'non_json').length, 1);
  assert.equal(events.find((item) => item.kind === 'unknown_json')?.type, 'mystery_event');
  assert.match(String(events.find((item) => item.kind === 'non_json')?.line), /不是 JSON 的进度提示/);
});

test('P1-5 DSH 解析器：未知 JSON 事件不静默丢失，非 JSON 行进诊断并上报', () => {
  const events = [];
  const parser = createStreamParser('dsh-json', {
    onDegrade: (info) => events.push(info),
    onUsage: () => {},
  });
  const out = [
    ...parser.push('{"type":"unknown_event","data":{"x":1}}\n'),
    ...parser.push('plain diagnostic line\n'),
    ...parser.push('{"type":"text","text":"正文"}\n'),
    ...parser.flush(),
  ];
  assert.match(out.map((item) => item.text).join(''), /正文/);
  assert.match(
    out
      .filter((item) => item.stream === 'err')
      .map((item) => item.text)
      .join(''),
    /plain diagnostic line/,
  );
  assert.equal(events.filter((item) => item.kind === 'unknown_json').length, 1);
  assert.equal(events.filter((item) => item.kind === 'non_json').length, 1);
  assert.equal(events[0]?.type, 'unknown_event');
});

test('P1-5 解析器降级回调抛异常时不影响正文', () => {
  const parser = createStreamParser('dsh-json', {
    onDegrade: () => {
      throw new Error('boom');
    },
  });
  let out = [];
  assert.doesNotThrow(() => {
    out = parser.push('{"type":"unknown_event"}\n{"type":"text","text":"没事"}\n');
  });
  assert.match(out.map((item) => item.text).join(''), /没事/);
});

test('P1-5 runner（claude-json）：未知事件写入脱敏 raw 并计入过滤标记', async () => {
  const secret = 'sk-degrade-secret-1234567890abcdef';
  const script = [
    `process.stdout.write(${JSON.stringify(
      `{"type":"future_event","secret":"${secret}"}\n{"type":"assistant","message":{"content":[{"type":"text","text":"正常回答"}]}}\n`,
    )});`,
  ].join(' ');
  const result = await runStructured('claude-json', script);
  assert.equal(result.state, 'COMPLETED');
  assert.match(result.output, /正常回答/);
  assert.equal(result.filtering.parserUnknownEvents, 1);
  assert.equal(result.filtering.parserNonJsonLines, 0);
  assert.match(String(result.raw), /future_event/);
  assert.ok(!String(result.raw).includes(secret), 'raw 里的原始行也必须脱敏');
});

test('P1-5 runner（dsh-json）：只有未知事件时判为 output_filtered 并说明降级', async () => {
  const script = `process.stdout.write('{"type":"future_schema","body":"新字段"}\\n');`;
  const result = await runStructured('dsh-json', script);
  assert.equal(result.state, 'FAILED');
  assert.equal(result.reason, 'output_filtered');
  assert.equal(result.output, '');
  assert.equal(result.filtering.parserUnknownEvents, 1);
  assert.match(String(result.raw), /future_schema/);
  assert.match(result.error, /原始输出|原始行/);
  assert.match(result.error, /降级|无法识别|未识别/);
});

test('P1-5 runner（dsh-json）：非 JSON 行作为诊断并计入降级计数', async () => {
  const script = `process.stdout.write('not json line\\n{"type":"text","text":"正文"}\\n');`;
  const result = await runStructured('dsh-json', script);
  assert.equal(result.state, 'COMPLETED');
  assert.match(result.output, /正文/);
  assert.equal(result.filtering.parserNonJsonLines, 1);
  assert.match(String(result.raw), /not json line/);
});

test('P1-5 finishStep 落盘解析降级标记与 raw sidecar', () => {
  const dir = tempDir();
  const store = new Store(path.join(dir, 'sessions.json'));
  const run = store.createRun({
    prompt: '解析降级落盘',
    mode: 'broadcast',
    cwd: dir,
    harnessIds: ['dsh'],
  });
  const step = store.addStep(run.id, { harnessId: 'dsh', name: 'DSH', monogram: 'DS' });
  finishStep({
    runId: run.id,
    step,
    harness: { id: 'dsh', name: 'DSH' },
    taskId: '',
    label: '',
    result: {
      state: 'FAILED',
      exitCode: 0,
      error: '只有未知事件',
      reason: 'output_filtered',
      output: '',
      raw: '{"type":"future_event"}',
      stderr: '',
      rawTruncated: false,
      stderrTruncated: false,
      filtering: {
        filteredLines: 1,
        filteredChars: 24,
        droppedAnswer: false,
        dropReason: '',
        diagnosticsTruncated: 0,
        parserUnknownEvents: 1,
        parserNonJsonLines: 2,
      },
    },
    stderrText: '',
    store,
    board: null,
    budget: null,
    collectKnowledge: () => {},
    syncBudget: () => {},
    stopForBudget: () => {},
  });
  const saved = store.get(run.id).steps[0];
  assert.equal(saved.parserUnknownEvents, 1);
  assert.equal(saved.parserNonJsonLines, 2);
  assert.equal(saved.rawSaved, true);
  const pub = publicRun(store.get(run.id)).steps[0];
  assert.equal(pub.parserUnknownEvents, 1);
  assert.equal(pub.parserNonJsonLines, 2);
  const raw = store.readStepRaw(run.id, step.id);
  assert.equal(raw.ok, true);
  assert.equal(raw.data.filtering.parserUnknownEvents, 1);
  assert.equal(raw.data.filtering.parserNonJsonLines, 2);
  assert.ok(MAX_RAW_SIDECAR_BYTES > 0);
});
