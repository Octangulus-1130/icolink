/**
 * P0-1 / P0-1a / P0-2a：展示过滤的结构化标记与 Go / Rust 栈帧续行。
 *
 * 这一组只测纯过滤器：被安全丢弃时要有明确统计（不只是输出为空），
 * 诊断续行要覆盖 Go / Rust 形态，并记录被截断的诊断行数。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createOutputFilter, filterOutputText } from '../src/output-filter.js';

const PROMPT = '查看当前目录';
const OPTIONS = { prompt: PROMPT };

function toolTailTranscript(tail) {
  return [
    'OpenAI Codex v0.167.0-alpha.3.2',
    '--------',
    'model: Qwen',
    '--------',
    'user',
    PROMPT,
    'hook: SessionStart',
    'hook: SessionStart Completed',
    'exec',
    '"/bin/sh" -c X in /tmp/a',
    ' succeeded in 1ms:',
    'tool output',
    ...tail,
  ].join('\n');
}

function transcriptLines(answerLines) {
  return [
    'Reading additional input from stdin...',
    'OpenAI Codex v0.167.0-alpha.3.2',
    '--------',
    'workdir: /tmp/a',
    'model: Qwen',
    'provider: custom',
    '--------',
    'user',
    PROMPT,
    'hook: SessionStart',
    'hook: SessionStart Completed',
    'hook: PreToolUse',
    'hook: PreToolUse Completed',
    'exec',
    '"/bin/sh" -c X in /tmp/a',
    ' succeeded in 1ms:',
    'tool output',
    'hook: PostToolUse',
    'hook: PostToolUse Completed',
    'codex',
    '',
    ...answerLines,
    'hook: Stop',
    'hook: Stop Completed',
    'tokens used',
    '1,694',
  ].join('\n');
}

test('P0-1a 无受信标记的闭合围栏暂定正文：统计 droppedAnswer 与原因', () => {
  const noHook = [
    'OpenAI Codex v0.167.0-alpha.3.2',
    '--------',
    'model: Qwen',
    '--------',
    'user',
    PROMPT,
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
  const filter = createOutputFilter(OPTIONS);
  const out = filter.push(noHook) + filter.flush();
  assert.equal(out, '');
  const stats = filter.stats();
  assert.equal(stats.droppedAnswer, true, '被丢弃的暂定回答必须被标记');
  assert.match(String(stats.dropReason), /codex_/);
});

test('受信 transcript 的闭合围栏回答正常释放，不误报 droppedAnswer', () => {
  const filter = createOutputFilter(OPTIONS);
  const out =
    filter.push(transcriptLines(['## 结论', '', '```js', 'const a = 1;', '```', '完成'])) + filter.flush();
  assert.match(out, /## 结论/);
  const stats = filter.stats();
  assert.equal(stats.droppedAnswer, false);
  assert.equal(stats.dropReason, '');
});

test('P0-2a Go 栈帧续行保留：ERROR + goroutine / func / tab file:line', () => {
  const out = filterOutputText(
    toolTailTranscript([
      'codex',
      'SECRET',
      'ERROR: boom',
      'goroutine 1 [running]:',
      'main.main()',
      '\t/app/main.go:10 +0x1d',
    ]),
    OPTIONS,
  );
  assert.match(out, /ERROR: boom/);
  assert.match(out, /goroutine 1 \[running\]:/);
  assert.match(out, /main\.main\(\)/);
  assert.match(out, /\n\t\/app\/main\.go:10/);
  assert.ok(!out.includes('SECRET'));
});

test('P0-2a Rust 栈帧续行保留：thread panicked / stack backtrace / 0: frame', () => {
  const out = filterOutputText(
    toolTailTranscript([
      'codex',
      'SECRET',
      'thread main panicked at src/main.rs:3',
      'stack backtrace:',
      '   0: std::panicking::begin_panic',
      '   at src/main.rs:3:5',
    ]),
    OPTIONS,
  );
  assert.match(out, /thread main panicked at src\/main\.rs:3/);
  assert.match(out, /stack backtrace:/);
  assert.match(out, /\n {3}0: std::panicking::begin_panic/);
  assert.ok(!out.includes('SECRET'));
});

test('P0-2a 诊断续行被预算截断时记录计数提示', () => {
  const frames = Array.from({ length: 60 }, (_, index) => `    at frame${index}.js:${index}`);
  const filter = createOutputFilter(OPTIONS);
  const out =
    filter.push(toolTailTranscript(['codex', 'SECRET', 'ERROR: first', ...frames, 'ERROR: late'])) +
    filter.flush();
  assert.match(out, /ERROR: first/);
  assert.match(out, /ERROR: late/);
  assert.ok((out.match(/at frame/g) || []).length <= 20);
  const stats = filter.stats();
  assert.ok(
    stats.diagnosticsTruncated >= 30,
    `截断计数应体现被丢弃的续行，实际：${stats.diagnosticsTruncated}`,
  );
});

test('P0-2a 深层 Rust backtrace 帧同样受限并计数', () => {
  const frames = Array.from({ length: 30 }, (_, index) => `   ${index}: core::ops::function${index}`);
  const filter = createOutputFilter(OPTIONS);
  const out =
    filter.push(
      toolTailTranscript([
        'codex',
        'SECRET',
        'thread main panicked at src/main.rs:3',
        'stack backtrace:',
        ...frames,
      ]),
    ) + filter.flush();
  assert.ok(!out.includes('SECRET'));
  assert.ok((out.match(/core::ops::function/g) || []).length <= 20);
  assert.ok(filter.stats().diagnosticsTruncated >= 10);
});
