import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readAudit, selectAuditFiles } from '../src/audit/query.js';
import { startServer } from '../src/server.js';

function tempDir(t, prefix = 'icolink-query-') {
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

test('查询：按时间范围选文件，不依赖「本月＝当期」', (t) => {
  const dir = tempDir(t);
  writeMonth(dir, '2026-01', [record('2026-01-05T00:00:00.000Z')]);
  writeMonth(dir, '2026-02', [record('2026-02-05T00:00:00.000Z')]);
  writeMonth(dir, '2026-03', [record('2026-03-05T00:00:00.000Z')]);

  // 两端各多带相邻一个月：文件名按月来自**写入时刻**，记录 at 来自事件时刻，
  // 23:59:5x 的事件会写进次月文件；只读当月的范围会永远查不到它。
  assert.deepEqual(
    selectAuditFiles(dir, { from: '2026-02-01T00:00:00.000Z', to: '2026-02-28T00:00:00.000Z' }).map(
      (file) => file.name,
    ),
    ['audit-2026-01.jsonl', 'audit-2026-02.jsonl', 'audit-2026-03.jsonl'],
  );
  // 记录本身仍按 at 精确过滤：多带文件不等于放宽结果。
  const result = readAudit(dir, {
    from: '2026-02-01T00:00:00.000Z',
    to: '2026-02-28T00:00:00.000Z',
    limit: 10,
  });
  assert.deepEqual(
    result.records.map((item) => item.at),
    ['2026-02-05T00:00:00.000Z'],
  );
  assert.equal(selectAuditFiles(dir, {}).length, 3);
});

test('查询：结果按时间倒序，最新在前', (t) => {
  const dir = tempDir(t);
  writeMonth(dir, '2026-02', [
    record('2026-02-01T00:00:00.000Z'),
    record('2026-02-03T00:00:00.000Z'),
    record('2026-02-02T00:00:00.000Z'),
  ]);
  const result = readAudit(dir, { limit: 10 });
  assert.deepEqual(
    result.records.map((item) => item.at),
    ['2026-02-03T00:00:00.000Z', '2026-02-02T00:00:00.000Z', '2026-02-01T00:00:00.000Z'],
  );
});

test('查询：按 type / runId / harnessId 过滤', (t) => {
  const dir = tempDir(t);
  writeMonth(dir, '2026-02', [
    record('2026-02-01T00:00:00.000Z', { type: 'run' }),
    record('2026-02-02T00:00:00.000Z', {
      type: 'agent',
      event: 'agent.spawn',
      scope: { runId: 'run_abcd1234', harnessId: 'claude' },
    }),
    record('2026-02-03T00:00:00.000Z', {
      type: 'agent',
      event: 'agent.spawn',
      scope: { runId: 'run_other999', harnessId: 'codex' },
    }),
  ]);
  assert.equal(readAudit(dir, { type: 'agent' }).records.length, 2);
  assert.equal(readAudit(dir, { runId: 'run_abcd1234' }).records.length, 2);
  assert.equal(readAudit(dir, { harnessId: 'codex' }).records.length, 1);
});

test('查询：游标翻页不重不漏', (t) => {
  const dir = tempDir(t);
  writeMonth(dir, '2026-02', [
    record('2026-02-01T00:00:00.000Z'),
    record('2026-02-02T00:00:00.000Z'),
    record('2026-02-03T00:00:00.000Z'),
    record('2026-02-04T00:00:00.000Z'),
    record('2026-02-05T00:00:00.000Z'),
  ]);
  const first = readAudit(dir, { limit: 2 });
  assert.equal(first.records.length, 2);
  assert.ok(first.nextCursor);

  const second = readAudit(dir, { limit: 2, cursor: first.nextCursor });
  assert.equal(second.records.length, 2);
  assert.ok(second.nextCursor);

  const third = readAudit(dir, { limit: 2, cursor: second.nextCursor });
  assert.equal(third.records.length, 1);
  assert.equal(third.nextCursor, '');

  const seen = [...first.records, ...second.records, ...third.records].map((item) => item.at);
  assert.equal(new Set(seen).size, 5, '翻页出现重复');
});

test('查询：坏行被跳过并计数，不影响其它记录', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(
    path.join(dir, 'audit-2026-02.jsonl'),
    `${JSON.stringify(record('2026-02-01T00:00:00.000Z'))}\n{ half a line\n${JSON.stringify(record('2026-02-02T00:00:00.000Z'))}\n`,
  );
  const result = readAudit(dir, { limit: 10 });
  assert.equal(result.records.length, 2);
  assert.equal(result.skipped, 1);
});

test('查询：超出扫描上限时明确标记 truncated', (t) => {
  const dir = tempDir(t);
  const many = Array.from({ length: 300 }, (_, i) =>
    record(`2026-02-01T00:00:${String(i % 60).padStart(2, '0')}.000Z`),
  );
  writeMonth(dir, '2026-02', many);
  // 把上限压到 100（clampInt 的下限）来触发截断
  const result = readAudit(dir, { limit: 10, maxScanLines: 100 });
  assert.equal(result.truncated, true);
  assert.equal(result.reason, 'scan_capped');
  assert.ok(result.scanned <= 101);
});

test('查询：空目录返回空页而不是报错', (t) => {
  const dir = tempDir(t);
  const result = readAudit(dir, {});
  assert.deepEqual(result.records, []);
  assert.equal(result.truncated, false);
});

async function bootApi(t) {
  const dir = tempDir(t, 'icolink-audit-api-');
  const auditDir = path.join(dir, '.icolink', 'audit');
  fs.mkdirSync(auditDir, { recursive: true });
  writeMonth(auditDir, '2026-02', [record('2026-02-01T00:00:00.000Z')]);

  const core = {
    audit: {
      dir: auditDir,
      status: () => ({
        dir: auditDir,
        writable: true,
        files: 1,
        fileNames: ['audit-2026-02.jsonl'],
        bytes: 120,
        retentionDays: 30,
        oldestAt: '2026-02-01T00:00:00.000Z',
        newestAt: '2026-02-01T00:00:00.000Z',
        lastError: '',
      }),
    },
    store: { observerError: '' },
    config: { settings: { workspaceRoots: [dir] }, listHarnessesAsync: async () => [] },
  };
  const token = 'audit-api-token-0123456789';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close?.());
  return { base: `http://127.0.0.1:${server.port}`, token, auditDir };
}

test('接口：GET /api/audit 需要令牌，返回记录与分页字段', async (t) => {
  const { base, token } = await bootApi(t);
  const denied = await fetch(`${base}/api/audit`);
  assert.equal(denied.status, 401);

  const ok = await fetch(`${base}/api/audit?limit=10`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.records.length, 1);
  assert.equal(body.records[0].event, 'run.state');
  assert.ok('nextCursor' in body);
  assert.ok('scanned' in body);
});

test('接口：GET /api/audit/status 带出写入错误与观察者错误', async (t) => {
  const { base, token } = await bootApi(t);
  const res = await fetch(`${base}/api/audit/status`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.files, 1);
  assert.equal(body.retentionDays, 30);
  assert.ok('observerError' in body);
});

/* ── 审计修复第二批（A-410）：游标、时间窗、整份不可读 ───── */

test('A-410 查询：同一毫秒的多行翻页不重不漏（游标与排序同源）', (t) => {
  const dir = tempDir(t);
  const at = '2026-02-02T00:00:00.000Z';
  writeMonth(dir, '2026-02', [record(at), record(at), record(at), record(at)]);
  const seen = [];
  let cursor = '';
  for (let page = 0; page < 5; page += 1) {
    const result = readAudit(dir, { limit: 1, cursor });
    if (!result.records.length) break;
    seen.push(...result.records.map((item) => item.reason || 'x'));
    cursor = result.nextCursor;
    if (!cursor) break;
  }
  assert.equal(seen.length, 4, `四行都应当被翻到，实际 ${seen.length}`);
});

test('A-410 查询：游标不在扫描窗口时明确报 staleCursor，不假装「没有更多」', (t) => {
  const dir = tempDir(t);
  writeMonth(dir, '2026-02', [record('2026-02-02T00:00:00.000Z')]);
  const result = readAudit(dir, { limit: 10, cursor: '1999-01-01T00:00:00.000Z|audit-1999-01.jsonl|3' });
  assert.equal(result.staleCursor, true);
  assert.equal(result.reason, 'cursor_stale');
  assert.equal(result.nextCursor, '');
});

test('A-410 查询：at 缺失的记录不落进任何指定时间窗', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(
    path.join(dir, 'audit-2026-02.jsonl'),
    `${JSON.stringify({ v: 1, type: 'run', event: 'run.state', reason: '没有时间' })}\n`,
  );
  const all = readAudit(dir, {});
  assert.equal(all.records.length, 1, '不带时间范围时仍然可读');
  const ranged = readAudit(dir, { from: '2026-01-01T00:00:00.000Z', to: '2026-12-31T00:00:00.000Z' });
  assert.equal(ranged.records.length, 0, '给了时间范围就不能收留无法定位时间的记录');
});

test('A-410 查询：整份文件不可读单独计数（unreadable），不算成坏行', (t) => {
  const dir = tempDir(t);
  // 同名文件做成目录：statSync 不是普通文件 → readAuditFile 返回 null。
  fs.mkdirSync(path.join(dir, 'audit-2026-02.jsonl'));
  const result = readAudit(dir, {});
  assert.equal(result.unreadable, 1);
  assert.equal(result.skipped, 0);
});
