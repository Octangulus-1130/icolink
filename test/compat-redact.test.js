/**
 * C5-3：compat 开发脚本的 error / stderr / 兜底消息必须先脱敏再截断（≤300），
 * --json stdout 仍是单一纯 JSON，进度走 stderr。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { summarizeRun, runCompatCli, sanitizeCompatText } from '../scripts/compat-harnesses.mjs';

const SECRETS = ['sk-compat-1234567890abcdefghijklmn', 'SECRETBEARER1234567890', 'SECRETQUERY123'];

function assertSanitized(text, label) {
  for (const secret of SECRETS) {
    assert.equal(text.includes(secret), false, `${label} 泄漏 ${secret}`);
  }
  assert.ok(text.length <= 300, `${label} 长度应 ≤300，实际 ${text.length}`);
}

test('C5-3 compat：summarizeRun 的 error 先脱敏再截断 ≤300', () => {
  const raw = `Authorization: Bearer ${SECRETS[1]} https://x.test/a?token=${SECRETS[2]} ${SECRETS[0]} ${'烟'.repeat(400)}`;
  const summary = summarizeRun({
    state: 'FAILED',
    startedAt: '2026-12-25T00:00:00.000Z',
    endedAt: '2026-12-25T00:00:01.000Z',
    steps: [{ harnessId: 'codex', error: raw, output: '' }],
  });
  assertSanitized(summary.error, 'summarizeRun.error');
});

test('C5-3 compat：runCompatCli 输出对注入的 stderr/error/discover 错误统一脱敏且 --json 纯 JSON', () => {
  const dirty = `sk-compat-1234567890abcdefghijklmn Authorization: Bearer ${SECRETS[1]} ?token=${SECRETS[2]} ${'x'.repeat(500)}`;
  assertSanitized(sanitizeCompatText(dirty), 'sanitizeCompatText');

  const stdout = [];
  const stderr = [];
  const code = runCompatCli(['--yes', '--json'], {
    discover: () => [{ id: 'codex', name: 'Codex', detected: true, version: '1.0.0' }],
    runOne: (harness) => ({
      id: harness.id,
      name: harness.name,
      version: harness.version,
      exitCode: 1,
      timedOut: false,
      wallMs: 20,
      state: 'FAILED',
      failure: 'auth',
      error: `error ${dirty}`,
      outputChars: 0,
      stderr: `stderr ${dirty}`,
    }),
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  });
  assert.equal(code, 1);
  const parsed = JSON.parse(stdout.join('\n'));
  assert.equal(parsed.results[0].state, 'FAILED');
  for (const field of ['error', 'stderr']) {
    assertSanitized(parsed.results[0][field], `json ${field}`);
  }
  assert.ok(stderr.some((line) => line.includes('测试 codex')));

  const textOut = [];
  const textErr = [];
  const textCode = runCompatCli(['--yes'], {
    discover: () => [{ id: 'codex', name: 'Codex', detected: true, version: '1.0.0' }],
    runOne: (harness) => ({
      id: harness.id,
      name: harness.name,
      version: harness.version,
      exitCode: 1,
      timedOut: false,
      wallMs: 20,
      state: 'FAILED',
      failure: 'auth',
      error: `error ${dirty}`,
      outputChars: 0,
      stderr: `stderr ${dirty}`,
    }),
    stdout: (line) => textOut.push(line),
    stderr: (line) => textErr.push(line),
  });
  assert.equal(textCode, 1);
  assertSanitized(textOut.join('\n'), 'text stdout');

  const failedOut = [];
  const failedCode = runCompatCli(['--json'], {
    discover: () => {
      throw new Error(`list failed ${dirty}`);
    },
    runOne: () => {
      throw new Error('不应调用');
    },
    stdout: (line) => failedOut.push(line),
    stderr: () => {},
  });
  assert.equal(failedCode, 1);
  const failedJson = JSON.parse(failedOut.join('\n'));
  assert.equal(failedJson.error, 'discover_failed');
  assertSanitized(failedJson.message, 'discover message');
});
