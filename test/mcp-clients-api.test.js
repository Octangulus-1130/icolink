import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { AuditLog } from '../src/audit/log.js';
import { ConfigStore } from '../src/config.js';

/**
 * C02：MCP 客户端权限的图形管理需要一组 HTTP 接口。
 *
 * 权限模型（A-402）本身已经完整，但此前只能通过 CLI 改。界面要能列出
 * 内置 default 与自建客户端、新增/更新、删除；每次变更都要进审计——这正是
 * CLI 那条路径存在的理由，HTTP 不能成为绕过审计的旁路。
 */

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-mcp-api-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function readAudit(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.jsonl'))
    .flatMap((name) =>
      fs
        .readFileSync(path.join(dir, name), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    );
}

async function boot(t) {
  const root = tempDir(t);
  const configFile = path.join(root, 'config.json');
  fs.writeFileSync(configFile, '{}');
  const config = new ConfigStore(
    configFile,
    path.join(root, 'capabilities.json'),
    path.join(root, 'mcp-clients.json'),
  );
  const auditDir = path.join(root, 'audit');
  const audit = new AuditLog(auditDir);
  const token = 'mcp-clients-token';
  const server = await startServer({ core: { config, audit }, token, port: 0 });
  t.after(() => server.close());
  return {
    config,
    auditDir,
    token,
    base: `http://127.0.0.1:${server.port}`,
  };
}

function request(ctx, pathname, options = {}) {
  return fetch(`${ctx.base}${pathname}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${ctx.token}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
}

test('C02 MCP 客户端：GET 返回内置 default 与已配置列表', async (t) => {
  const ctx = await boot(t);
  const response = await request(ctx, '/api/mcp-clients');
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.default.id, 'default');
  assert.deepEqual(data.clients, []);
});

test('C02 MCP 客户端：POST 新增并写审计，再 POST 是更新', async (t) => {
  const ctx = await boot(t);
  const created = await request(ctx, '/api/mcp-clients', {
    method: 'POST',
    body: JSON.stringify({
      id: 'work',
      name: 'Work',
      allow: { harnesses: ['claude'], projects: [], modes: ['broadcast'] },
      actions: { read: true, dispatch: true },
      limits: { maxActiveRuns: 2, maxDispatchesPerMinute: 10 },
      requireConfirm: true,
    }),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const first = await created.json();
  assert.equal(first.client.id, 'work');
  assert.equal(ctx.config.mcpClients.length, 1);

  const updated = await request(ctx, '/api/mcp-clients', {
    method: 'POST',
    body: JSON.stringify({ ...first.client, name: 'Work 2' }),
  });
  assert.equal(updated.status, 200);
  assert.equal(ctx.config.mcpClients[0].name, 'Work 2');

  const changes = readAudit(ctx.auditDir).filter((item) => item.reason?.startsWith('mcp.client.'));
  assert.equal(changes.length, 2);
  assert.equal(changes[0].reason, 'mcp.client.create');
  assert.equal(changes[0].detail.client, 'work');
  assert.equal(changes[1].reason, 'mcp.client.update');
  // 审计只记范围大小与动作，不复制完整权限表。
  assert.equal(changes[0].detail.actions, 'read,dispatch');
  assert.equal(changes[0].detail.confirm, true);
});

test('C02 MCP 客户端：DELETE 删除并写审计；default 不能覆盖也不能删', async (t) => {
  const ctx = await boot(t);
  await request(ctx, '/api/mcp-clients', {
    method: 'POST',
    body: JSON.stringify({ id: 'readonly', actions: { read: true } }),
  });

  const removed = await request(ctx, '/api/mcp-clients/readonly', { method: 'DELETE' });
  assert.equal(removed.status, 200);
  assert.equal(ctx.config.mcpClients.length, 0);

  const removeDefault = await request(ctx, '/api/mcp-clients/default', { method: 'DELETE' });
  assert.equal(removeDefault.status, 400);

  const overwriteDefault = await request(ctx, '/api/mcp-clients', {
    method: 'POST',
    body: JSON.stringify({ id: 'default' }),
  });
  assert.equal(overwriteDefault.status, 400);

  const invalid = await request(ctx, '/api/mcp-clients', {
    method: 'POST',
    body: JSON.stringify({ id: 'BAD ID' }),
  });
  assert.equal(invalid.status, 400);

  const changes = readAudit(ctx.auditDir).filter((item) => item.reason === 'mcp.client.remove');
  assert.equal(changes.length, 1);
  assert.equal(changes[0].detail.client, 'readonly');
});

test('D-02 MCP 客户端 API：工作流权限可保存/读取，缺字段默认拒绝，审计记录摘要', async (t) => {
  const ctx = await boot(t);
  const initial = await request(ctx, '/api/mcp-clients');
  const initialData = await initial.json();
  assert.equal(initialData.default.workflows.read, false);
  assert.equal(initialData.default.workflows.run, false);
  assert.deepEqual(initialData.default.workflows.allowedIds, []);

  const created = await request(ctx, '/api/mcp-clients', {
    method: 'POST',
    body: JSON.stringify({
      id: 'wfwork',
      allow: { harnesses: '*', projects: '*', modes: ['lead'] },
      actions: { read: true },
      workflows: {
        read: true,
        run: true,
        allowedIds: ['wf_aaaaaaaa', 'wf_bbbbbbbb'],
        projects: ['prj_aaaaaaaa', 'prj_bbbbbbbb'],
        requireConfirm: true,
      },
    }),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const body = await created.json();
  assert.equal(body.client.workflows.read, true);
  assert.equal(body.client.workflows.run, true);
  assert.deepEqual(body.client.workflows.allowedIds, ['wf_aaaaaaaa', 'wf_bbbbbbbb']);
  assert.deepEqual(body.client.workflows.projects, ['prj_aaaaaaaa', 'prj_bbbbbbbb']);
  assert.equal(body.client.workflows.requireConfirm, true);

  const changes = readAudit(ctx.auditDir).filter((item) => item.reason === 'mcp.client.create');
  assert.equal(changes.length, 1);
  assert.equal(changes[0].detail.workflowRead, true);
  assert.equal(changes[0].detail.workflowRun, true);
  assert.equal(changes[0].detail.workflowIds, 2);
  assert.equal(changes[0].detail.workflowProjects, '2');
  assert.equal(changes[0].detail.workflowConfirm, true);

  // 旧形状 POST（缺 workflows）保存后仍是默认拒绝。
  const legacy = await request(ctx, '/api/mcp-clients', {
    method: 'POST',
    body: JSON.stringify({ id: 'legacyapi', actions: { read: true } }),
  });
  assert.equal(legacy.status, 201);
  const legacyBody = await legacy.json();
  assert.equal(legacyBody.client.workflows.read, false);
  assert.equal(legacyBody.client.workflows.run, false);
  assert.deepEqual(legacyBody.client.workflows.allowedIds, []);
});
