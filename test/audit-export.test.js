import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildAuditExport } from '../src/audit/export.js';
import { registerSecrets, clearKnownSecrets } from '../src/util.js';

function tempDir(t, prefix = 'icolink-export-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function record(at, extra = {}) {
  return {
    v: 1, at, type: 'run', event: 'run.state', n: 1,
    scope: { runId: 'run_abcd1234' },
    ...extra,
  };
}

function writeMonth(dir, month, records) {
  fs.writeFileSync(
    path.join(dir, `audit-${month}.jsonl`),
    `${records.map((item) => JSON.stringify(item)).join('\n')}\n`,
  );
}

test('导出：jsonl 头尾哨兵行，行数与实际一致', (t) => {
  const dir = tempDir(t);
  writeMonth(dir, '2026-02', [
    record('2026-02-01T00:00:00.000Z'),
    record('2026-02-02T00:00:00.000Z'),
  ]);
  const result = buildAuditExport(dir, {
    format: 'jsonl',
    now: () => new Date('2026-02-28T12:00:00Z'),
  });
  const lines = result.text.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines[0].type, 'export.header');
  assert.equal(lines[0].records, 2);
  assert.equal(lines[1].event, 'run.state');
  assert.equal(lines[lines.length - 1].type, 'export.footer');
  assert.equal(lines[lines.length - 1].lines, 2);
  assert.equal(lines[lines.length - 1].truncated, false);
  assert.equal(result.filename, 'icolink-audit-all-now.jsonl');
});

test('导出：筛选条件写进头行，结果按条件收敛', (t) => {
  const dir = tempDir(t);
  writeMonth(dir, '2026-02', [
    record('2026-02-01T00:00:00.000Z', { type: 'run' }),
    record('2026-02-02T00:00:00.000Z', { type: 'agent', event: 'agent.spawn' }),
  ]);
  const result = buildAuditExport(dir, { type: 'agent' });
  const lines = result.text.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines[0].filters.type, 'agent');
  assert.equal(result.lines, 1);
  assert.equal(lines[1].event, 'agent.spawn');
});

test('导出：csv 对逗号与引号正确转义', (t) => {
  const dir = tempDir(t);
  writeMonth(dir, '2026-02', [
    record('2026-02-01T00:00:00.000Z', {
      reason: '带,逗号 与 "引号" 的原因',
      detail: { note: 'a,b"c' },
    }),
  ]);
  const result = buildAuditExport(dir, { format: 'csv' });
  const lines = result.text.trim().split('\n');
  assert.ok(lines[0].startsWith('at,type,event'));
  assert.ok(lines[1].includes('"带,逗号 与 ""引号"" 的原因"'), lines[1]);
  assert.ok(lines[1].includes('""c'), 'detail 里的引号应当双写');
});

test('导出：旧文件里的密钥在导出时被再脱敏一次', (t) => {
  const dir = tempDir(t);
  const secret = 'sk-live-EXPORTSECRET-1234567890';
  registerSecrets([secret]);
  t.after(() => clearKnownSecrets());
  writeMonth(dir, '2026-02', [
    record('2026-02-01T00:00:00.000Z', {
      reason: `带着 ${secret}`,
      detail: { note: secret },
    }),
  ]);
  const jsonl = buildAuditExport(dir, { format: 'jsonl' });
  const csv = buildAuditExport(dir, { format: 'csv' });
  assert.ok(!jsonl.text.includes(secret), 'jsonl 导出里出现密钥原值');
  assert.ok(!csv.text.includes(secret), 'csv 导出里出现密钥原值');
  assert.ok(jsonl.text.includes('[已隐藏'));
});

test('导出：空目录给出头尾齐全的空文件，而不是报错', (t) => {
  const dir = tempDir(t);
  const result = buildAuditExport(dir, {});
  const lines = result.text.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].records, 0);
  assert.equal(lines[1].lines, 0);
});

test('导出：坏行跳过并写进尾行，不让整份导出失败', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(
    path.join(dir, 'audit-2026-02.jsonl'),
    `${JSON.stringify(record('2026-02-01T00:00:00.000Z'))}\n{oops\n`,
  );
  const result = buildAuditExport(dir, {});
  assert.equal(result.lines, 1);
  assert.equal(result.skipped, 1);
  const footer = JSON.parse(result.text.trim().split('\n').pop());
  assert.equal(footer.skipped, 1);
});
