import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * MCP 协议传输层（P1）。
 *
 * 工具层与权限层已有 mcp-async / mcp-permissions 覆盖；这里只打 stdio 传输：
 * 握手顺序、非法 JSON、超长行、半行缓冲、未知方法，以及「会话期间权限被删」。
 * 用真实子进程，不 mock process.stdin——缓冲与分行逻辑就在那条路径上。
 */

const MODULE = new URL('../src/mcp.js', import.meta.url).href;
const MAX_LINE = 2 * 1024 * 1024;

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-mcp-proto-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function boot(t, { clientId = '', clients = [], mcpFile = '' } = {}) {
  const dir = tempDir(t);
  const script = `
    import { startMcpServer } from ${JSON.stringify(MODULE)};
    startMcpServer({
      core: { config: { mcpClients: ${JSON.stringify(clients)}, mcpFile: ${JSON.stringify(mcpFile)} }, store: {} },
      clientId: ${JSON.stringify(clientId)},
      auditFile: ${JSON.stringify(path.join(dir, 'audit.json'))},
      idempotencyFile: ${JSON.stringify(path.join(dir, 'idem.json'))},
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());

  const queue = [];
  const waiters = [];
  let buffer = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (waiters.length) waiters.shift()(message);
      else queue.push(message);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  // 等的是「必须回来的那条响应」，所以放宽等待不会掩盖错误结论：超时只会把
  // 一次慢启动判成失败（本机实测过：同时跑十几个测试文件时，导入整棵模块树
  // 能超过 5 秒，报的却是「等待 MCP 响应超时」）。「不该有响应」的用例走的是
  // 下面的 silently()，不经过这里。
  const next = (timeout = 20_000) =>
    queue.length
      ? Promise.resolve(queue.shift())
      : new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            // 把子进程自己的 stderr 带上：只报「超时」时，一次启动失败
            // （例如数据目录被别的进程占着）看起来和「协议不回包」一模一样。
            const tail = stderr.trim().split('\n').slice(-3).join(' / ');
            reject(new Error(`等待 MCP 响应超时${tail ? `：${tail}` : '（子进程没有任何 stderr）'}`));
          }, timeout);
          waiters.push((message) => {
            clearTimeout(timer);
            resolve(message);
          });
        });

  const silently = async (ms = 300) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    assert.equal(queue.length, 0, '不该有任何响应');
  };

  return {
    send: (message) => child.stdin.write(`${JSON.stringify(message)}\n`),
    raw: (text) => child.stdin.write(text),
    next,
    silently,
    stderr: () => stderr,
  };
}

test('MCP 协议：initialize 之前调用工具被拒绝', async (t) => {
  const s = boot(t);
  s.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_runs', arguments: {} } });
  const reply = await s.next();
  assert.equal(reply.id, 1);
  assert.equal(reply.result.isError, true);
  assert.match(reply.result.content[0].text, /initialize/);

  s.send({
    jsonrpc: '2.0',
    id: 100,
    method: 'tools/call',
    params: { name: 'icolink_workflow_run', arguments: { workflowId: 'wf_aaaaaaaa' } },
  });
  const wfReply = await s.next();
  assert.equal(wfReply.id, 100);
  assert.equal(wfReply.result.isError, true);
  assert.match(wfReply.result.content[0].text, /initialize/);
});

test('MCP 协议：握手后能列工具，serverInfo 带版本', async (t) => {
  const s = boot(t);
  s.send({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} });
  const init = await s.next();
  assert.equal(init.id, 2);
  assert.equal(init.result.protocolVersion, '2024-11-05');
  assert.equal(init.result.serverInfo.name, 'icolink');
  assert.match(init.result.serverInfo.version, /^\d+\.\d+\.\d+/);

  s.send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  const list = await s.next();
  assert.ok(Array.isArray(list.result.tools));
  assert.ok(list.result.tools.length >= 11);
  const names = new Set(list.result.tools.map((tool) => tool.name));
  for (const name of ['icolink_workflows_list', 'icolink_workflow_preview', 'icolink_workflow_run']) {
    assert.ok(names.has(name), `缺少工具 ${name}`);
  }
  const runTool = list.result.tools.find((tool) => tool.name === 'icolink_workflow_run');
  assert.deepEqual(runTool.inputSchema.required, ['workflowId']);
  assert.equal(runTool.inputSchema.additionalProperties, false);
  assert.ok(runTool.inputSchema.properties.confirm);
  assert.ok(runTool.inputSchema.properties.idempotencyKey);
});

test('MCP 协议：非法 JSON 被丢弃，后续请求仍然可用', async (t) => {
  const s = boot(t);
  s.raw('{ this is not json }\n');
  await s.silently();
  s.send({ jsonrpc: '2.0', id: 4, method: 'ping' });
  const pong = await s.next();
  assert.equal(pong.id, 4);
  assert.deepEqual(pong.result, {});
});

test('MCP 协议：超过 2 MB 的单行被丢弃并留 stderr', async (t) => {
  const s = boot(t);
  s.raw(`${'x'.repeat(MAX_LINE + 16)}\n`);
  await s.silently(500);
  s.send({ jsonrpc: '2.0', id: 5, method: 'ping' });
  const pong = await s.next();
  assert.equal(pong.id, 5);
  assert.match(s.stderr(), /超过/);
});

test('MCP 协议：半行不会提前触发解析，补全换行后才响应', async (t) => {
  const s = boot(t);
  s.raw('{"jsonrpc":"2.0","id":6,"method":');
  await s.silently();
  s.raw('"ping"}\n');
  const pong = await s.next();
  assert.equal(pong.id, 6);
});

test('B08 MCP 协议：同长度、同 mtime 的权限收紧仍会刷新', async (t) => {
  const dir = tempDir(t);
  const mcpFile = path.join(dir, 'mcp.json');
  const probe = {
    id: 'probe',
    name: 'Probe',
    allow: { harnesses: '*', projects: '*', modes: '*' },
    actions: { read: true, budget: false },
  };
  const revoked = {
    ...probe,
    actions: { read: false, budget: true },
  };
  const initial = JSON.stringify({ clients: [probe] });
  const changed = JSON.stringify({ clients: [revoked] });
  assert.equal(initial.length, changed.length, '构造的用例必须等长，才能证明不是 size 变化触发');
  fs.writeFileSync(mcpFile, initial);

  const s = boot(t, { clientId: 'probe', clients: [probe], mcpFile });
  s.send({ jsonrpc: '2.0', id: 10, method: 'initialize', params: {} });
  assert.equal((await s.next()).id, 10);

  const before = fs.statSync(mcpFile);
  fs.writeFileSync(mcpFile, changed);
  // 把 mtime 拨回原值，模拟低精度文件系统上同一时间窗口内的修改。
  fs.utimesSync(mcpFile, before.atime, before.mtime);

  s.send({
    jsonrpc: '2.0',
    id: 11,
    method: 'tools/call',
    params: { name: 'list_runs', arguments: {} },
  });
  const reply = await s.next();
  assert.equal(reply.id, 11);
  assert.equal(reply.result.isError, true, '权限已被收紧为 read:false，调用必须被拒绝');
});

test('D-02/D-04 MCP 协议：运行中撤销工作流运行权限，下一次调用立即被拒绝', async (t) => {
  const dir = tempDir(t);
  const mcpFile = path.join(dir, 'mcp.json');
  const profile = {
    id: 'probe',
    name: 'Probe',
    allow: { harnesses: '*', projects: '*', modes: '*' },
    actions: { read: true },
    workflows: { read: true, run: true, allowedIds: ['wf_aaaaaaaa'], requireConfirm: false },
    requireConfirm: false,
  };
  const revoked = {
    ...profile,
    workflows: { ...profile.workflows, run: false },
  };
  fs.writeFileSync(mcpFile, JSON.stringify({ clients: [profile] }));
  const s = boot(t, { clientId: 'probe', clients: [profile], mcpFile });
  s.send({ jsonrpc: '2.0', id: 20, method: 'initialize', params: {} });
  assert.equal((await s.next()).id, 20);

  fs.writeFileSync(mcpFile, JSON.stringify({ clients: [revoked] }));
  s.send({
    jsonrpc: '2.0',
    id: 21,
    method: 'tools/call',
    params: {
      name: 'icolink_workflow_run',
      arguments: { workflowId: 'wf_aaaaaaaa', params: {} },
    },
  });
  const reply = await s.next();
  assert.equal(reply.id, 21);
  assert.equal(reply.result.isError, true);
  assert.match(reply.result.content[0].text, /workflow:run/);
});

test('MCP 协议：未知方法返回 -32601', async (t) => {
  const s = boot(t);
  s.send({ jsonrpc: '2.0', id: 7, method: 'no/such/method' });
  const reply = await s.next();
  assert.equal(reply.id, 7);
  assert.equal(reply.error.code, -32601);
});

test('MCP 协议：会话期间权限被删，工具调用被拒绝', async (t) => {
  const dir = tempDir(t);
  const mcpFile = path.join(dir, 'mcp.json');
  const probe = {
    id: 'probe',
    name: 'Probe',
    allow: { harnesses: '*', projects: '*', modes: '*' },
    actions: { read: true },
  };
  fs.writeFileSync(mcpFile, JSON.stringify({ clients: [probe] }));

  const s = boot(t, { clientId: 'probe', clients: [probe], mcpFile });
  s.send({ jsonrpc: '2.0', id: 8, method: 'initialize', params: {} });
  const init = await s.next();
  assert.equal(init.id, 8);

  // 模拟用户在另一个进程里把客户端删掉：文件大小变化，currentProfile 会重读。
  fs.writeFileSync(mcpFile, JSON.stringify({ clients: [] }));
  s.send({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'list_runs', arguments: {} } });
  const reply = await s.next();
  assert.equal(reply.id, 9);
  assert.equal(reply.result.isError, true);
  assert.match(reply.result.content[0].text, /权限配置已被删除或改名/);
});
