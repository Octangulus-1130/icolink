import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { AuditLog } from '../src/audit/log.js';

function tempDir(t, prefix = 'icolink-audit-perm-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function readAll(auditDir) {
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
        .map((line) => JSON.parse(line)),
    );
}

async function boot(t) {
  const root = tempDir(t);
  const dataDir = path.join(root, '.icolink');
  fs.mkdirSync(dataDir, { recursive: true });
  const auditDir = path.join(dataDir, 'audit');
  const audit = new AuditLog(auditDir, { now: () => new Date('2026-02-27T10:00:00Z') });

  const configFile = path.join(dataDir, 'config.json');
  fs.writeFileSync(configFile, '{}');
  const config = {
    file: configFile,
    settings: {
      historyRetentionRuns: 40,
      auditRetentionDays: 30,
      allowFullAccess: false,
      workspaceRoots: [root],
    },
    updateSettings(patch) {
      this.settings = { ...this.settings, ...patch };
      return this.settings;
    },
    listHarnessesAsync: async () => [],
    listHarnesses: () => [],
  };

  const core = {
    config,
    audit,
    store: {
      observerError: '',
      setRetention: () => ({ removed: 0 }),
    },
  };
  const token = 'audit-perm-token-0123456789';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close?.());
  return { base: `http://127.0.0.1:${server.port}`, token, auditDir, dataDir };
}

test('权限变更：打开完全访问会落一条 perm.change，且不含路径原文', async (t) => {
  const { base, token, auditDir } = await boot(t);
  const res = await fetch(`${base}/api/settings`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ allowFullAccess: true }),
  });
  assert.equal(res.status, 200);

  const records = readAll(auditDir);
  const change = records.find((item) => item.event === 'perm.change');
  assert.ok(change, `应落一条 perm.change，实际：${records.map((x) => x.event).join(',')}`);
  assert.equal(change.type, 'perm');
  assert.equal(change.reason, 'allowFullAccess');
  assert.equal(change.detail.before, false);
  assert.equal(change.detail.after, true);
  // 只记根的数量，不记路径原文：审计要能长期保留。
  assert.equal(change.detail.roots, 1);
  assert.ok(!JSON.stringify(change).includes('.icolink'), '审计里出现了路径原文');
});

test('保留联动：调小审计保留天数会当场删除整月文件并回 removed', async (t) => {
  const { base, token, auditDir } = await boot(t);
  fs.writeFileSync(path.join(auditDir, 'audit-2025-01.jsonl'), '');

  const res = await fetch(`${base}/api/settings`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ auditRetentionDays: 7 }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.audit?.removed, ['audit-2025-01.jsonl']);
  assert.equal(fs.existsSync(path.join(auditDir, 'audit-2025-01.jsonl')), false);
});

test('MCP 合并：?mcp=1 时把调用与权限变更并进同一视图', async (t) => {
  const { base, token, dataDir } = await boot(t);
  const mcpFile = path.join(dataDir, 'mcp-audit.json');
  fs.writeFileSync(
    mcpFile,
    [
      JSON.stringify({
        type: 'call',
        at: '2026-02-20T10:00:00.000Z',
        clientId: 'work',
        tool: 'icolink_dispatch',
        action: 'dispatch',
        runId: 'run_abcd1234',
        projectId: '',
        ok: true,
        code: '',
        note: '',
      }),
      JSON.stringify({
        type: 'change',
        at: '2026-02-20T11:00:00.000Z',
        actor: 'cli',
        clientId: 'work',
        change: 'update',
        before: null,
        after: null,
      }),
    ].join('\n'),
  );

  const res = await fetch(`${base}/api/audit?mcp=1&type=tool`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.mcp, 1);
  const call = body.records.find((item) => item.event === 'tool.call');
  assert.ok(call, 'MCP 调用没有出现在合并结果里');
  assert.equal(call.actor.kind, 'mcp');
  assert.equal(call.actor.id, 'work');
  assert.equal(call.detail.tool, 'icolink_dispatch');
});

test('MCP 合并：默认查询不合并，避免改变分页语义', async (t) => {
  const { base, token, dataDir } = await boot(t);
  fs.writeFileSync(
    path.join(dataDir, 'mcp-audit.json'),
    `${JSON.stringify({
      type: 'call',
      at: '2026-02-20T10:00:00.000Z',
      clientId: 'work',
      tool: 'icolink_dispatch',
      action: 'dispatch',
      runId: '',
      ok: true,
      code: '',
      note: '',
    })}\n`,
  );

  const res = await fetch(`${base}/api/audit`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = await res.json();
  assert.equal(body.mcp, undefined);
  assert.equal(body.records.length, 0);
});

test('权限变更：把沙箱从 required 降成 off 也要落审计（降级比放开更隐蔽）', async (t) => {
  const { base, token, auditDir } = await boot(t);
  // 先把设置改成 required，再改成 off：两次都要有记录，且 before/after 可读。
  await fetch(`${base}/api/settings`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sandbox: { mode: 'required' } }),
  });
  await fetch(`${base}/api/settings`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sandbox: { mode: 'off' } }),
  });

  const changes = readAll(auditDir).filter((item) => item.reason === 'sandbox.mode');
  assert.equal(changes.length, 2, `应记录两次变更，实际 ${changes.length} 次`);
  assert.equal(changes[0].detail.before, 'off');
  assert.equal(changes[0].detail.after, 'required');
  assert.equal(changes[1].detail.before, 'required');
  assert.equal(changes[1].detail.after, 'off');
});
