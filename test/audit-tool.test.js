import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createStreamParser } from '../src/parsers.js';
import { Store } from '../src/store.js';
import { AuditLog } from '../src/audit/log.js';
import { createAuditSink } from '../src/audit/from-store.js';

function tempDir(t, prefix = 'icolink-tool-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

/** 一行 Claude stream-json。 */
function line(event) {
  return `${JSON.stringify(event)}\n`;
}

function assistantToolUse(id, name, input) {
  return line({
    type: 'assistant',
    message: {
      content: [
        { type: 'text', text: '我先看一下。' },
        { type: 'tool_use', id, name, input },
      ],
    },
  });
}

function userToolResult(id, isError = false) {
  return line({
    type: 'user',
    message: {
      content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: '读到了 3 行' }],
    },
  });
}

function readRecords(dir) {
  const auditDir = path.join(dir, 'audit');
  if (!fs.existsSync(auditDir)) return [];
  return fs
    .readdirSync(auditDir)
    .filter((name) => name.endsWith('.jsonl'))
    .sort()
    .flatMap((name) =>
      fs
        .readFileSync(path.join(auditDir, name), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((item) => JSON.parse(item)),
    );
}

test('解析器：tool_use 与 tool_result 配对后回调一次，带工具名与参数键名', () => {
  const calls = [];
  const parser = createStreamParser('claude-json', { onTool: (info) => calls.push(info) });
  parser.push(assistantToolUse('toolu_1', 'Read', { file_path: '/tmp/a.md', offset: 10 }));
  assert.equal(calls.length, 0, '结果没回来之前不该回调');

  parser.push(userToolResult('toolu_1'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'Read');
  assert.deepEqual(calls[0].argKeys, ['file_path', 'offset']);
  assert.equal(calls[0].ok, true);
  assert.equal(calls[0].phase, 'end');
  assert.ok(calls[0].ms >= 0);
});

test('解析器：tool_result 标 is_error 时 ok=false', () => {
  const calls = [];
  const parser = createStreamParser('claude-json', { onTool: (info) => calls.push(info) });
  parser.push(assistantToolUse('toolu_2', 'Bash', { command: 'rm -rf /' }));
  parser.push(userToolResult('toolu_2', true));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].ok, false);
});

test('解析器：没有配对的 tool_use 不回调，避免半条记录', () => {
  const calls = [];
  const parser = createStreamParser('claude-json', { onTool: (info) => calls.push(info) });
  parser.push(assistantToolUse('toolu_3', 'Grep', { pattern: 'x' }));
  // 进程被杀：结果永远不会来
  parser.flush();
  assert.equal(calls.length, 0);
});

test('解析器：纯文本格式没有工具事件，也不报错', () => {
  const calls = [];
  const parser = createStreamParser('plain', { onTool: (info) => calls.push(info) });
  parser.push('正在思考…\n');
  parser.push('做完了。\n');
  parser.flush();
  assert.equal(calls.length, 0);
});

test('解析器：文本输出不受影响，工具噪声仍然不进正文', () => {
  const parser = createStreamParser('claude-json', { onTool: () => {} });
  const segments = parser.push(assistantToolUse('toolu_4', 'Read', { file_path: '/tmp/a.md' }));
  assert.deepEqual(
    segments.map((item) => item.text),
    ['我先看一下。\n'],
  );
});

test('接线：recordToolCall 落一条 tool.call，参数值不进审计', (t) => {
  const dir = tempDir(t);
  const audit = new AuditLog(path.join(dir, 'audit'), {
    now: () => new Date('2026-02-27T10:00:00Z'),
  });
  const store = new Store(path.join(dir, 'sessions.json'));
  store.observer = createAuditSink({ audit });

  const run = store.createRun({ prompt: 'x', mode: 'broadcast', cwd: dir, harnessIds: ['claude'] });
  const step = store.addStep(run.id, { harnessId: 'claude', name: '成员一' });

  store.recordToolCall(run.id, step.id, {
    name: 'Read',
    argKeys: ['file_path'],
    ms: 12,
    ok: true,
    phase: 'end',
  });

  const record = readRecords(dir).find((item) => item.event === 'tool.call');
  assert.ok(
    record,
    `应落一条 tool.call，实际：${readRecords(dir)
      .map((x) => x.event)
      .join(',')}`,
  );
  assert.equal(record.type, 'tool');
  assert.equal(record.outcome, 'ok');
  assert.equal(record.scope.runId, run.id);
  assert.equal(record.scope.stepId, step.id);
  assert.equal(record.scope.harnessId, 'claude');
  assert.equal(record.detail.name, 'Read');
  assert.equal(record.detail.argKeys, 'file_path');
  assert.equal(record.detail.ms, 12);
});

test('接线：工具失败记为 failed，未知 run 不抛', (t) => {
  const dir = tempDir(t);
  const audit = new AuditLog(path.join(dir, 'audit'), {
    now: () => new Date('2026-02-27T10:00:00Z'),
  });
  const store = new Store(path.join(dir, 'sessions.json'));
  store.observer = createAuditSink({ audit });

  const run = store.createRun({ prompt: 'x', mode: 'broadcast', cwd: dir, harnessIds: ['claude'] });
  const step = store.addStep(run.id, { harnessId: 'claude', name: '成员一' });
  store.recordToolCall(run.id, step.id, {
    name: 'Bash',
    argKeys: ['command'],
    ms: 30,
    ok: false,
    phase: 'end',
  });
  store.recordToolCall('run_missing', 'stp_missing', { name: 'Read', phase: 'end' });

  const records = readRecords(dir).filter((item) => item.event === 'tool.call');
  assert.equal(records.length, 1);
  assert.equal(records[0].outcome, 'failed');
});

test('接线：观察者没实现 onToolCall 时，recordToolCall 安静跳过', (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  store.observer = { onEvent() {} };
  const run = store.createRun({ prompt: 'x', mode: 'broadcast', cwd: dir, harnessIds: ['claude'] });
  const step = store.addStep(run.id, { harnessId: 'claude', name: 's' });
  assert.doesNotThrow(() => {
    store.recordToolCall(run.id, step.id, { name: 'Read', argKeys: [], ms: 1, ok: true, phase: 'end' });
  });
});

test('合流接缝：runner 把 onTool 透传给解析器（真实子进程）', { timeout: 60_000 }, async () => {
  // 这一层此前没有任何覆盖：parser 单独测过、store 单独测过，但
  // `createStreamParser(harness.streamFormat, { onTool })` 这一行接线没人验。
  // 它断掉时表现是「审计里没有 tool.call」，而所有单测仍然是绿的。
  const { executeHarness } = await import('../src/runner.js');
  const script = [
    'const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");',
    'out({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/etc/hosts" } }] } });',
    'out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: false }] } });',
    'out({ type: "assistant", message: { content: [{ type: "text", text: "done" }] } });',
  ].join('\n');
  const harness = {
    id: 'fake-claude',
    name: 'Fake Claude',
    monogram: 'FC',
    command: process.execPath,
    args: ['-e', script],
    promptMode: 'stdin',
    streamFormat: 'claude-json',
    timeoutMs: 20_000,
  };
  const seen = [];
  const result = await executeHarness({
    harness,
    prompt: 'hi',
    cwd: process.cwd(),
    envPassthrough: [],
    onTool: (info) => seen.push(info),
  });
  assert.equal(result.state, 'COMPLETED');
  assert.equal(seen.length, 1, '一次配对成功的工具调用应该只回调一次');
  assert.equal(seen[0].name, 'Read');
  assert.deepEqual(seen[0].argKeys, ['file_path']);
  assert.equal(seen[0].ok, true);
  // 参数值绝不能出现在回调里。
  assert.equal(JSON.stringify(seen[0]).includes('/etc/hosts'), false);
});

test('审计：工具名与参数键名只留标识符形态，凭据形态的键名不落盘', (t) => {
  const dir = tempDir(t);
  const log = new AuditLog(path.join(dir, 'audit'));
  const store = new Store(path.join(dir, 'sessions.json'));
  store.observer = createAuditSink({ audit: log });
  const run = store.createRun({ prompt: 'x', mode: 'broadcast', cwd: dir, harnessIds: ['claude'] });
  const step = store.addStep(run.id, { harnessId: 'claude', name: 's' });

  // 假凭据用**运行时拼接**：直接写完整字面量会被 GitHub 的 push protection
  // 当成真的 Stripe 密钥拦下（它只看文本形状，不看上下文）。拼接后的运行时值
  // 仍然是凭据形状，能验证脱敏器确实认得出它。
  const fakeKey = `sk_live_${'a'.repeat(24)}`;
  store.recordToolCall(run.id, step.id, {
    // 模型可以把任意内容塞进这两个字段：键名本身也能是一段凭据。
    name: fakeKey,
    argKeys: ['file_path', fakeKey, 'a'.repeat(40), '__proto__'],
    ms: 5,
    ok: true,
    phase: 'end',
  });

  const file = path.join(dir, 'audit');
  const record = fs
    .readdirSync(file)
    .filter((name) => name.endsWith('.jsonl'))
    .flatMap((name) => fs.readFileSync(path.join(file, name), 'utf8').split('\n').filter(Boolean))
    .map((line) => JSON.parse(line))
    .find((item) => item.event === 'tool.call');
  assert.ok(record);
  // 工具名要么被形状过滤成 unknown，要么被脱敏器换成占位符——总之不能原样落盘。
  assert.match(record.detail.name, /unknown|已隐藏/, `实际：${record.detail.name}`);
  assert.equal(record.detail.argKeys, 'file_path,__proto__', '标识符形态保留，凭据与超长键名丢弃');
  assert.equal(JSON.stringify(record).includes('sk_live'), false);
});
