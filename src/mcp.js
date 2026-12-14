import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { APP_VERSION } from './appinfo.js';
import { acquireWriteLease } from './data-lease.js';
import { HOME_DATA_DIR } from './util.js';
import { McpAuditLog, defaultMcpClient, resolveMcpClient, sanitizeMcpClients } from './mcp-permissions.js';
import { IdempotencyStore } from './mcp-idempotency.js';
import { TOOLS, createQuota, runTool } from './mcp-tools.js';

// 兼容导出：这两个函数原先定义在这里，测试与外部调用一直从 mcp.js 导入。
export { checkWorkspaceScope, resolveScopedRun } from './mcp-tools.js';

const PROTOCOL_VERSION = '2024-11-05';
/** 单行 JSON-RPC 上限：正常请求几 KB，超过这个量级说明客户端在灌垃圾。 */
const MAX_RPC_LINE = 2 * 1024 * 1024;

/** 审计与幂等键与运行记录放在同一个数据目录。 */
function dataDirOf(core) {
  const indexFile = core?.store?.storage?.indexFile;
  return typeof indexFile === 'string' && indexFile ? path.dirname(indexFile) : HOME_DATA_DIR;
}

/**
 * 最小可用的 MCP stdio 服务：换行分隔 JSON-RPC，只实现工具相关方法。
 *
 * 这一层只负责传输与身份；工具定义与执行在 `mcp-tools.js`，权限与审计在
 * `mcp-permissions.js`。身份由启动参数 `--client` 决定——协议里 initialize
 * 带的 clientInfo 是客户端自称，不能当权限依据。
 *
 * `clientId` 指向不存在的配置时**拒绝启动**：回落到 default 等于把用户
 * 刚配好的限制取消，而客户端只会看到「工具突然什么都能做」。
 */
export function startMcpServer({ core, clientId = '', auditFile = '', idempotencyFile = '' } = {}) {
  const dataDir = dataDirOf(core);
  const resolved = resolveMcpClient(core.config?.mcpClients || [], clientId);
  if (resolved.error) {
    console.error(`[icolink] ${resolved.error}`);
    process.exitCode = 1;
    return null;
  }
  const profile = resolved.client;
  // MCP 也是长驻写进程：取写入租约，备份/恢复据此拒绝；取不到就**拒绝启动**。
  // 「登记失败也继续服务」等于让这个进程在名册之外写盘，备份会以为目录空闲。
  let lease;
  try {
    lease = acquireWriteLease(dataDir, 'MCP 服务');
  } catch (error) {
    console.error(`[icolink] MCP 服务无法启动：${error?.message || error}`);
    process.exitCode = 1;
    return null;
  }
  process.once('exit', lease.release);
  const audit = new McpAuditLog(auditFile || path.join(dataDir, 'mcp-audit.json'));
  const idempotency = new IdempotencyStore(idempotencyFile || path.join(dataDir, 'mcp-idempotency.json'));
  const quota = createQuota(core);
  // 协议要求先 initialize 再调用工具；未握手就调说明客户端不对，直接拒绝
  // 比让它「碰巧能用」更容易排查。
  let initialized = false;
  /** 客户端发了 notifications/cancelled 的请求 id：只放弃等待，不停任务。 */
  const cancelled = new Set();

  /**
   * 每次调用前确认权限表还是启动时那一份。
   *
   * 进程启动时把 profile 固化，会让「用 mcp-clients 收紧/删除」对已经连着的
   * 客户端完全无效——用户以为撤销了，实际要等客户端重启。按 mtime 重读的
   * 成本只有一次 stat，正常调用路径上看不出差别。
   */
  const mcpFile = core.config?.mcpFile || '';
  let cached = { key: '', profile };
  function currentProfile() {
    if (!mcpFile) return cached.profile;
    let rawText = '';
    try {
      rawText = readFileSync(mcpFile, 'utf8');
    } catch {
      // 没有权限文件：内置身份仍然有效（default 不可配置，与升级前一致）；
      // 显式指定的客户端则拒绝——它的配置确实不在了。
      if (clientId === '' || clientId === 'default') return defaultMcpClient();
      cached = { key: '', profile: null };
      return null;
    }
    // 用内容指纹而不是 mtime+size：FAT/网络盘的时间精度可能很低，
    // 同长度、同一时间窗口内的权限收紧会被误判成「没变化」。
    const key = createHash('sha256').update(rawText).digest('hex');
    if (key === cached.key) return cached.profile;
    try {
      const raw = JSON.parse(rawText);
      const next = resolveMcpClient(sanitizeMcpClients(raw?.clients), clientId);
      cached = { key, profile: next.error ? null : next.client };
    } catch {
      // 文件损坏：fail-closed。用户把文件写坏，本意通常就是撤销或修改；
      // 保留旧权限会让「我明明删了它却还能调用」变成现实。
      cached = { key, profile: null };
    }
    return cached.profile;
  }

  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

  async function callTool(id, params) {
    if (!initialized) {
      reply(id, {
        content: [{ type: 'text', text: '请先发送 initialize 完成握手，再调用工具。' }],
        isError: true,
      });
      return;
    }
    const active = currentProfile();
    if (!active) {
      audit.recordCall({
        clientId: profile.id,
        tool: 'permission_reload',
        action: 'deny',
        ok: false,
        code: 'client_revoked',
      });
      reply(id, {
        content: [{ type: 'text', text: '这个客户端的权限配置已被删除或改名，拒绝继续调用。' }],
        isError: true,
      });
      return;
    }
    const name = params?.name;
    const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    const result = await runTool(core, name, args, {
      profile: active,
      idempotency,
      audit,
      quota,
      isCancelled: () => cancelled.has(id),
    });
    cancelled.delete(id);
    reply(id, result);
  }

  async function handle(message) {
    const { id, method, params } = message;
    try {
      if (method === 'initialize') {
        initialized = true;
        // 连接本身就是一次「调用来源」：记下来，才能回答「是谁在用这台 MCP」。
        audit.recordCall({
          clientId: profile.id,
          tool: 'initialize',
          action: 'connect',
          ok: true,
          note: resolved.implicit ? 'implicit-default' : 'profile',
        });
        reply(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'icolink', version: APP_VERSION },
        });
        return;
      }
      if (method === 'notifications/initialized') return;
      if (method === 'notifications/cancelled') {
        // 只记下「哪个请求不想等了」；任务本身还在跑，停不停由 cancel 决定。
        const requestId = params?.requestId;
        if (requestId !== undefined && requestId !== null) cancelled.add(requestId);
        return;
      }
      if (method === 'ping') {
        reply(id, {});
        return;
      }
      if (method === 'tools/list') {
        reply(id, { tools: TOOLS });
        return;
      }
      if (method === 'tools/call') {
        await callTool(id, params);
        return;
      }
      if (id !== undefined) fail(id, -32601, `未知方法：${method}`);
    } catch (error) {
      const text = error?.message || '执行失败';
      if (id !== undefined) {
        reply(id, { content: [{ type: 'text', text: `失败：${text}` }], isError: true });
      }
    }
  }

  const handleLine = (line) => {
    if (!line.trim()) return;
    if (line.length > MAX_RPC_LINE) {
      // 超长行连 id 都解析不了，只能丢弃并留一行 stderr；stdout 是协议通道，
      // 不能往里写非 JSON-RPC 的内容。
      console.error(`[icolink] 单行 JSON-RPC 超过 ${MAX_RPC_LINE} 字节，已忽略`);
      return;
    }
    let message;
    try {
      message = JSON.parse(line.replace(/\r$/, ''));
    } catch {
      return;
    }
    if (!message || typeof message !== 'object' || typeof message.method !== 'string') return;
    handle(message);
  };

  // 不用 readline：`line` 事件触发时整行已经在内存里，2 MB 的上限只能事后
  // 拒绝，防不了「一个客户端发 200 MB 单行」把进程撑爆。这里按块自己分行，
  // 缓冲一旦超过上限就丢掉这一行。
  let buffer = '';
  let dropping = false;
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    if (dropping) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) {
        buffer = '';
        return;
      }
      buffer = buffer.slice(newline + 1);
      dropping = false;
    }
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      handleLine(line);
    }
    if (buffer.length > MAX_RPC_LINE) {
      dropping = true;
      buffer = '';
      console.error(`[icolink] 单行 JSON-RPC 超过 ${MAX_RPC_LINE} 字节，已忽略`);
    }
  });

  return process.stdin;
}
