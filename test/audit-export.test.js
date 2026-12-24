import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildAuditExport } from '../src/audit/export.js';
import { registerSecrets, clearKnownSecrets } from '../src/util.js';

function tempDir(t, prefix = 'icolink-export-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function record(at, extra = {}) {
  return {
    v: 1,
    at,
    type: 'run',
    event: 'run.state',
    n: 1,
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
  writeMonth(dir, '2026-02', [record('2026-02-01T00:00:00.000Z'), record('2026-02-02T00:00:00.000Z')]);
  const result = buildAuditExport(dir, {
    format: 'jsonl',
    now: () => new Date('2026-02-28T12:00:00Z'),
  });
  const lines = result.text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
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
  const lines = result.text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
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
  const lines = result.text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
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

/* ── 审计修复（A-410）：导出不得比查询侧更弱 ─────────────── */

test('导出：嵌套/禁用字段被丢弃，路径与 reason 都被掩码', (t) => {
  const dir = tempDir(t);
  writeMonth(dir, '2026-02', [
    record('2026-02-01T00:00:00.000Z', {
      reason: '工作区 /work/proj（复制 3 个文件）',
      detail: {
        argv: ['--token', 'sk-live-abcdefghijklmnop'],
        headers: { authorization: 'Bearer secret' },
        prompt: '用户的完整提示词',
        tool: 'read',
      },
      scope: { runId: 'run_abcd1234', file: '/home/alice/.ssh/id_rsa' },
    }),
  ]);
  const result = buildAuditExport(dir, {
    format: 'jsonl',
    home: '/home/alice',
    roots: ['/work'],
  });
  const line = JSON.parse(result.text.trim().split('\n')[1]);
  // 禁用键与嵌套值一律不写
  assert.equal(Object.hasOwn(line.detail, 'argv'), false);
  assert.equal(Object.hasOwn(line.detail, 'headers'), false);
  assert.equal(Object.hasOwn(line.detail, 'prompt'), false);
  assert.equal(line.detail.tool, 'read');
  // reason 与 detail 路径都掩码（detail 里的路径值仍保留，但前缀被替换）
  assert.equal(JSON.stringify(result.text).includes('/work/proj'), false);
  assert.equal(JSON.stringify(result.text).includes('/home/alice'), false);
});

test('导出：CSV 公式前缀被中和', (t) => {
  const dir = tempDir(t);
  writeMonth(dir, '2026-02', [
    record('2026-02-01T00:00:00.000Z', {
      reason: '=HYPERLINK("http://evil","click")',
    }),
  ]);
  const result = buildAuditExport(dir, { format: 'csv' });
  const dataLine = result.text.trim().split('\n')[1];
  assert.ok(dataLine.includes("'=HYPERLINK"), `公式必须被中和：${dataLine}`);
});

test('导出：触顶时保留**最新**记录，并按时间升序输出', (t) => {
  const dir = tempDir(t);
  writeMonth(dir, '2026-02', [
    record('2026-02-01T00:00:00.000Z', { reason: 'r1' }),
    record('2026-02-02T00:00:00.000Z', { reason: 'r2' }),
    record('2026-02-03T00:00:00.000Z', { reason: 'r3' }),
  ]);
  const result = buildAuditExport(dir, { format: 'jsonl', maxRecords: 2 });
  const lines = result.text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const data = lines.filter((item) => item.type !== 'export.header' && item.type !== 'export.footer');
  assert.deepEqual(
    data.map((item) => item.reason),
    ['r2', 'r3'],
    '应当保留最近两条，且升序输出',
  );
  assert.equal(result.truncated, true);
});

test('导出：at 缺失的记录不被伪造时间', (t) => {
  const dir = tempDir(t);
  writeMonth(dir, '2026-02', [
    {
      v: 1,
      type: 'run',
      event: 'run.state',
      n: 9,
      scope: { runId: 'run_abcd1234' },
    },
  ]);
  const result = buildAuditExport(dir, { format: 'jsonl' });
  const line = JSON.parse(result.text.trim().split('\n')[1]);
  assert.equal(line.at, '');
  assert.equal(line.invalidAt, true);
});

test('A-410 导出：?mcp=1 时外部流的记录并入，且与文件流共享筛选条件', (t) => {
  const dir = tempDir(t);
  writeMonth(dir, '2026-02', [
    record('2026-02-10T00:00:00.000Z', { n: 1 }),
    record('2026-02-20T00:00:00.000Z', { n: 2 }),
  ]);
  const extraRecords = [
    // 在范围内：应该出现
    {
      v: 1,
      at: '2026-02-15T00:00:00.000Z',
      type: 'tool',
      event: 'tool.call',
      outcome: 'ok',
      scope: { runId: 'run_abcd1234' },
      detail: { tool: 'search', action: 'call' },
    },
    // 范围外：同一个 from/to 也必须把它过滤掉
    {
      v: 1,
      at: '2025-12-01T00:00:00.000Z',
      type: 'tool',
      event: 'tool.call',
      outcome: 'ok',
      scope: { runId: 'run_abcd1234' },
      detail: { tool: 'old', action: 'call' },
    },
  ];
  const out = buildAuditExport(dir, {
    format: 'jsonl',
    from: '2026-02-01T00:00:00.000Z',
    to: '2026-02-28T23:59:59.999Z',
    extraRecords,
  });
  const rows = out.text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const tools = rows.filter((item) => item.event === 'tool.call');
  assert.equal(tools.length, 1, '范围外的 MCP 记录不该出现');
  assert.equal(tools[0].detail.tool, 'search');
  // 顺序：从旧到新，两条流按 at 合并。
  const times = rows
    .filter((item) => item.at && !String(item.type || '').startsWith('export.'))
    .map((item) => item.at);
  assert.deepEqual(times, [...times].sort());
});
