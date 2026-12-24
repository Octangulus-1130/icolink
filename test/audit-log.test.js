import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AuditLog, monthOf } from '../src/audit/log.js';
import { registerSecrets, clearKnownSecrets } from '../src/util.js';

function tempDir(t, prefix = 'icolink-audit-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function readLines(file) {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** 固定时钟：跨月/清理都按这个时间算，测试不依赖真实日期。 */
function clock(iso) {
  const value = new Date(iso);
  return () => value;
}

test('审计：追加顺序稳定，文件内序号单调递增', (t) => {
  const dir = tempDir(t);
  const log = new AuditLog(dir, { now: clock('2026-02-27T10:00:00Z') });
  for (let i = 0; i < 3; i += 1) {
    const out = log.append({ type: 'run', event: 'run.state', at: `2026-02-27T10:00:0${i}.000Z` });
    assert.equal(out.ok, true);
  }
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl'));
  assert.deepEqual(files, ['audit-2026-02.jsonl']);
  const lines = readLines(path.join(dir, files[0]));
  assert.equal(lines.length, 3);
  assert.deepEqual(
    lines.map((item) => item.n),
    [1, 2, 3],
  );
  assert.deepEqual(
    lines.map((item) => item.at),
    ['2026-02-27T10:00:00.000Z', '2026-02-27T10:00:01.000Z', '2026-02-27T10:00:02.000Z'],
  );
});

test('审计：跨月写到新文件，不追加到上个月', (t) => {
  let now = new Date('2026-01-31T23:59:59Z');
  const dir = tempDir(t);
  const log = new AuditLog(dir, { now: () => now });
  log.append({ type: 'run', event: 'run.created', at: '2026-01-31T23:59:59.000Z' });

  now = new Date('2026-02-01T00:00:01Z');
  log.append({ type: 'run', event: 'run.created', at: '2026-02-01T00:00:01.000Z' });

  const files = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.jsonl'))
    .sort();
  assert.deepEqual(files, ['audit-2026-01.jsonl', 'audit-2026-02.jsonl']);
  assert.equal(readLines(path.join(dir, 'audit-2026-01.jsonl')).length, 1);
  assert.equal(readLines(path.join(dir, 'audit-2026-02.jsonl')).length, 1);
});

test('审计：单文件超限溢出到 .p2，序号在同月内连续', (t) => {
  const dir = tempDir(t);
  const log = new AuditLog(dir, {
    now: clock('2026-02-10T00:00:00Z'),
    maxFileBytes: 420,
  });
  for (let i = 0; i < 12; i += 1) {
    log.append({
      type: 'tool',
      event: 'tool.call',
      at: `2026-02-10T00:00:${String(i).padStart(2, '0')}.000Z`,
      detail: { name: 'bash', ms: 12, note: 'x'.repeat(60) },
    });
  }
  const files = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.jsonl'))
    .sort();
  assert.ok(files.length >= 2, `应当溢出，实际只有 ${files.join(',')}`);
  assert.ok(files.includes('audit-2026-02.jsonl'));
  assert.ok(files.includes('audit-2026-02.p2.jsonl'));
  const all = files.flatMap((name) => readLines(path.join(dir, name)));
  assert.deepEqual(
    all.map((item) => item.n),
    Array.from({ length: 12 }, (_, i) => i + 1),
  );
});

test('审计：单条超长按三级截断，truncated 置位', (t) => {
  const dir = tempDir(t);
  const log = new AuditLog(dir, { now: clock('2026-02-10T00:00:00Z') });
  const out = log.append({
    type: 'run',
    event: 'run.created',
    at: '2026-02-10T00:00:00.000Z',
    detail: {
      k1: 'a'.repeat(500),
      k2: 'b'.repeat(500),
      k3: 'c'.repeat(500),
      k4: 'd'.repeat(500),
      k5: 'e'.repeat(500),
      k6: 'f'.repeat(500),
      k7: 'g'.repeat(500),
      k8: 'h'.repeat(500),
    },
  });
  assert.equal(out.ok, true);
  const file = path.join(dir, 'audit-2026-02.jsonl');
  const raw = fs.readFileSync(file, 'utf8').trim();
  assert.ok(raw.length <= 2048, `单条记录 ${raw.length} 字符，超过上限`);
  const item = JSON.parse(raw);
  assert.equal(item.detail.truncated, true);
  // 单条记录上限（2048 字符）仍然有效：8 个 500 字的值必须被压掉一部分。
  // detail 的键上限是 12（run.end 现在有 11 个字段），这里只约束「不超上限」。
  assert.ok(Object.keys(item.detail).length <= 13, `detail 有 ${Object.keys(item.detail).length} 个键`);
  for (const value of Object.values(item.detail)) {
    if (typeof value === 'string') assert.ok(value.length <= 120);
  }
});

test('审计：写不进去时不抛异常，lastError 可见', (t) => {
  const dir = tempDir(t);
  // 让「目录」实际是一个文件：appendFileSync 会 ENOTDIR
  const fake = path.join(dir, 'audit');
  fs.writeFileSync(fake, 'not a dir');
  const log = new AuditLog(fake, { now: clock('2026-02-10T00:00:00Z') });
  const out = log.append({ type: 'run', event: 'run.created' });
  assert.equal(out.ok, false);
  assert.ok(String(out.error || '').length > 0);
  assert.equal(log.status().writable, false);
  assert.ok(log.status().lastError.length > 0);
});

test('审计：两个实例交替追加，互不覆盖', (t) => {
  const dir = tempDir(t);
  const a = new AuditLog(dir, { now: clock('2026-02-10T00:00:00Z') });
  const b = new AuditLog(dir, { now: clock('2026-02-10T00:00:00Z') });
  a.append({ type: 'run', event: 'run.created', at: '2026-02-10T00:00:00.000Z' });
  b.append({ type: 'run', event: 'run.created', at: '2026-02-10T00:00:01.000Z' });
  a.append({ type: 'run', event: 'run.end', at: '2026-02-10T00:00:02.000Z' });
  const lines = readLines(path.join(dir, 'audit-2026-02.jsonl'));
  assert.equal(lines.length, 3);
  assert.deepEqual(
    lines.map((item) => item.at),
    ['2026-02-10T00:00:00.000Z', '2026-02-10T00:00:01.000Z', '2026-02-10T00:00:02.000Z'],
  );
});

test('审计：清理只删整月且早于保留期的文件，当月永不删', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'audit-2025-11.jsonl'), '');
  fs.writeFileSync(path.join(dir, 'audit-2026-01.jsonl'), '');
  fs.writeFileSync(path.join(dir, 'audit-2026-02.jsonl'), '');
  const log = new AuditLog(dir, { now: clock('2026-02-27T10:00:00Z'), retentionDays: 30 });
  const result = log.prune();
  const left = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.jsonl'))
    .sort();
  assert.deepEqual(left, ['audit-2026-01.jsonl', 'audit-2026-02.jsonl']);
  assert.deepEqual(result.removed, ['audit-2025-11.jsonl']);
});

test('审计：retentionDays=0 表示永久保留', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'audit-2024-01.jsonl'), '');
  const log = new AuditLog(dir, { now: clock('2026-02-27T10:00:00Z'), retentionDays: 0 });
  const result = log.prune();
  assert.deepEqual(result.removed, []);
  assert.ok(fs.existsSync(path.join(dir, 'audit-2024-01.jsonl')));
});

test('审计：总字节超闸时从最旧文件删起，当月仍保留', (t) => {
  const dir = tempDir(t);
  const big = `${JSON.stringify({ pad: 'x'.repeat(400) })}\n`;
  fs.writeFileSync(path.join(dir, 'audit-2025-12.jsonl'), big.repeat(10));
  fs.writeFileSync(path.join(dir, 'audit-2026-01.jsonl'), big.repeat(10));
  fs.writeFileSync(path.join(dir, 'audit-2026-02.jsonl'), big.repeat(10));
  const log = new AuditLog(dir, {
    now: clock('2026-02-27T10:00:00Z'),
    retentionDays: 3650,
    maxTotalBytes: 9000,
  });
  const result = log.prune();
  assert.ok(result.removed.includes('audit-2025-12.jsonl'));
  assert.ok(fs.existsSync(path.join(dir, 'audit-2026-02.jsonl')));
});

test('审计：登记过的密钥不会落进文件', (t) => {
  const dir = tempDir(t);
  const secret = 'sk-live-AUDITSECRET-9f8e7d6c5b4a';
  registerSecrets([secret]);
  t.after(() => clearKnownSecrets());
  const log = new AuditLog(dir, { now: clock('2026-02-10T00:00:00Z') });
  log.append({
    type: 'run',
    event: 'run.created',
    reason: `带着 ${secret} 跑`,
    detail: { note: `令牌是 ${secret}` },
  });
  const raw = fs.readFileSync(path.join(dir, 'audit-2026-02.jsonl'), 'utf8');
  assert.ok(!raw.includes(secret), '密钥原值出现在审计文件里');
  assert.ok(raw.includes('[已隐藏'), '应当留下脱敏占位符');
});

test('审计：月份名按 UTC 计算', () => {
  assert.equal(monthOf(new Date('2026-02-01T00:00:00Z')), '2026-02');
  assert.equal(monthOf(new Date('2026-12-31T23:59:59Z')), '2026-12');
});

/* ── 审计修复第二批（A-410）：运行期清理、链接防护、覆盖时间 ─ */

test('A-410 写入：运行期按写入次数触发清理（长驻进程不必等重启）', (t) => {
  const dir = tempDir(t);
  const log = new AuditLog(dir, { now: clock('2026-02-10T00:00:00Z'), pruneEveryWrites: 1 });
  let pruned = 0;
  log.prune = () => {
    pruned += 1;
    return { removed: [], bytes: 0, oldestAt: '', newestAt: '' };
  };
  log.append({ type: 'run', event: 'run.state' });
  assert.equal(pruned, 1, '写满阈值后应当清理一次');
});

test('A-410 写入：文件被做成硬链接时拒绝追加', (t) => {
  const dir = tempDir(t);
  const log = new AuditLog(dir, { now: clock('2026-02-10T00:00:00Z') });
  const first = log.append({ type: 'run', event: 'run.state' });
  assert.equal(first.ok, true);
  const file = path.join(dir, 'audit-2026-02.jsonl');
  const victim = path.join(dir, 'victim.txt');
  fs.writeFileSync(victim, '别的文件');
  fs.rmSync(file);
  fs.linkSync(victim, file);
  const second = log.append({ type: 'run', event: 'run.state' });
  assert.equal(second.ok, false);
  assert.match(second.error, /多链接|链接/);
});

test('A-410 状态：oldestAt/newestAt 取真实记录时间，不是月首零点', (t) => {
  const dir = tempDir(t);
  const log = new AuditLog(dir, { now: clock('2026-02-10T00:00:00Z') });
  log.append({ type: 'run', event: 'run.state', at: '2026-02-03T08:00:00.000Z' });
  log.append({ type: 'run', event: 'run.state', at: '2026-02-09T21:30:00.000Z' });
  const status = log.status();
  assert.equal(status.oldestAt, '2026-02-03T08:00:00.000Z');
  assert.equal(status.newestAt, '2026-02-09T21:30:00.000Z');
});
