/**
 * `commandMcpClients` 子命令（Batch 3e）。
 */

import path from 'node:path';
import process from 'node:process';
import { createCore } from '../../src/core.js';
import { MCP_ACTIONS, McpAuditLog, defaultMcpClient } from '../../src/mcp-permissions.js';

/** 把一个 --xxx 的取值解析成「`*` 或字符串数组」。不传返回 undefined（保持原值）。 */
function parseScope(value) {
  if (value === undefined) return undefined;
  // `--harnesses` 后面没给值：按「空清单」处理，不是「全部」。
  if (value === true) return [];
  if (String(value).trim() === '*') return '*';
  return String(value)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function scopeText(value, empty) {
  if (value === '*') return '全部';
  if (Array.isArray(value) && value.length) return value.join(', ');
  return empty;
}

function describeClient(client) {
  const actions = MCP_ACTIONS.filter((action) => client.actions?.[action]);
  return [
    `  Harness  ${scopeText(client.allow?.harnesses, '（无，不能调用任何 Harness）')}`,
    `  项目     ${scopeText(client.allow?.projects, '（仅无项目的运行）')}`,
    `  工作区   ${scopeText(client.allow?.workspaceRoots, '跟随全局')}`,
    `  模式     ${scopeText(client.allow?.modes, '（无）')}`,
    `  动作     ${actions.length ? actions.join(', ') : '（无）'}`,
    `  配额     同时 ${client.limits?.maxActiveRuns || '不限'} 个 · 每分钟 ${client.limits?.maxDispatchesPerMinute || '不限'} 次`,
    `  高风险   ${client.requireConfirm ? '需要 confirm: true' : '不额外确认'}`,
  ].join('\n');
}

export async function commandMcpClients(argv, { parseArgs }) {
  const { flags, rest } = parseArgs(argv);
  const action = rest[0] || 'list';
  const core = createCore();
  const audit = new McpAuditLog(path.join(path.dirname(core.config.file), 'mcp-audit.json'));
  const clients = core.config.mcpClients;

  if (action === 'list') {
    console.log('内置身份：default（未传 --client 时使用，权限与升级前一致）');
    if (!clients.length) {
      console.log('还没有配置任何独立的 MCP 客户端。');
      console.log(
        '例如：icolink mcp-clients add work --harnesses claude,codex --modes broadcast,lead --actions read,dispatch',
      );
      return;
    }
    for (const client of clients) {
      console.log('');
      console.log(`${client.id} — ${client.name}`);
      console.log(describeClient(client));
    }
    return;
  }

  if (action === 'show') {
    const id = String(rest[1] || '')
      .trim()
      .toLowerCase();
    if (id === 'default' || !id) {
      console.log('内置身份 default（未传 --client 时使用，不可修改）');
      console.log(describeClient(defaultMcpClient()));
      return;
    }
    const client = clients.find((item) => item.id === id);
    if (!client) {
      console.error(`找不到客户端 ${id || '(未指定 id)'}。`);
      process.exitCode = 1;
      return;
    }
    console.log(`${client.id} — ${client.name}`);
    console.log(describeClient(client));
    return;
  }

  if (action === 'add') {
    const id = String(rest[1] || '')
      .trim()
      .toLowerCase();
    if (!id) {
      console.error('用法：icolink mcp-clients add <id> [--harnesses a,b] [--actions read,dispatch]');
      process.exitCode = 1;
      return;
    }
    const current = clients.find((item) => item.id === id) || null;
    // `--roots` 的空值必须报错：空数组的语义是「跟随全局」，把它当成一次
    // 收紧操作写进去，结果是权限反而变大（例如想撤销某个目录却清空了清单）。
    // 先认 `*`：它表示「恢复跟随全局」，parseScope 会把它处理成字符串，
    // 不能落到下面的「空清单」检查里。
    const rootsIsWildcard = flags.roots === '*';
    if (flags.roots !== undefined && !rootsIsWildcard) {
      const given = parseScope(flags.roots);
      if (!Array.isArray(given) || !given.length) {
        console.error('--roots 需要一个或多个目录；要恢复「跟随全局」请用 --roots "*"');
        process.exitCode = 1;
        return;
      }
    }
    const rootsFlag = rootsIsWildcard ? '*' : parseScope(flags.roots);
    // 未指定的项保留原值：改个名字不该顺手把权限清空。
    const allow = {
      harnesses: parseScope(flags.harnesses) ?? current?.allow?.harnesses ?? [],
      projects: parseScope(flags.projects) ?? current?.allow?.projects ?? [],
      workspaceRoots: rootsFlag === '*' ? [] : (rootsFlag ?? current?.allow?.workspaceRoots ?? []),
      modes: parseScope(flags.modes) ?? current?.allow?.modes ?? [],
    };
    let actions;
    if (flags.actions !== undefined) {
      const list = parseScope(flags.actions);
      if (list !== '*') {
        // 拼错的动作名以前会被静默忽略，用户以为授了权、实际没有。
        const unknown = (Array.isArray(list) ? list : []).filter((item) => !MCP_ACTIONS.includes(item));
        if (unknown.length) {
          console.error(`未知动作：${unknown.join('、')}。可用：${MCP_ACTIONS.join('、')}`);
          process.exitCode = 1;
          return;
        }
      }
      actions = {};
      for (const item of MCP_ACTIONS) {
        actions[item] = list === '*' || (Array.isArray(list) && list.includes(item));
      }
    } else {
      // 新建时默认只读：dispatch 会启动本机 CLI，必须显式授予。
      actions = current?.actions || Object.fromEntries(MCP_ACTIONS.map((item) => [item, item === 'read']));
    }
    // 配额：不传就保留原值；新建时用默认（8 个活跃 / 每分钟 30 次）。
    const numeric = (raw, min, max, label) => {
      if (raw === undefined) return undefined;
      const value = Number(raw);
      if (!Number.isFinite(value) || value < min || value > max) {
        throw new Error(`${label} 需要 ${min}–${max} 之间的整数`);
      }
      return Math.trunc(value);
    };
    let limits;
    try {
      const maxActive = numeric(flags['max-active'], 0, 64, '--max-active');
      const rate = numeric(flags.rate, 0, 600, '--rate');
      limits = {
        maxActiveRuns: maxActive ?? current?.limits?.maxActiveRuns ?? 8,
        maxDispatchesPerMinute: rate ?? current?.limits?.maxDispatchesPerMinute ?? 30,
      };
    } catch (error) {
      console.error(String(error?.message || error));
      process.exitCode = 1;
      return;
    }
    let requireConfirm = current?.requireConfirm || false;
    if (flags.confirm !== undefined) {
      requireConfirm = !(flags.confirm === 'false' || flags.confirm === false);
    }
    try {
      const { before, client } = core.config.upsertMcpClient({
        id,
        name: typeof flags.name === 'string' ? flags.name : current?.name || id,
        allow,
        actions,
        limits,
        requireConfirm,
      });
      audit.recordChange({
        actor: 'cli',
        clientId: client.id,
        change: before ? 'update' : 'create',
        before,
        after: client,
      });
      console.log(`${before ? '已更新' : '已创建'} MCP 客户端 ${client.id} — ${client.name}`);
      console.log(describeClient(client));
      console.log('');
      console.log(`让客户端用这个身份启动：icolink mcp --client ${client.id}`);
      // 权限是每次调用时按文件 mtime 重读的，不需要重启进程。
      console.log('已在运行的 mcp 进程会在下一次调用时用上新权限。');
      if (audit.lastError) {
        console.error(`警告：审计写入失败（${audit.lastError}）。权限已改，但这次变更没有记进历史。`);
        process.exitCode = 1;
      }
    } catch (error) {
      console.error(String(error?.message || error));
      process.exitCode = 1;
    }
    return;
  }

  if (action === 'remove') {
    const id = String(rest[1] || '')
      .trim()
      .toLowerCase();
    try {
      const { before } = core.config.removeMcpClient(id);
      audit.recordChange({ actor: 'cli', clientId: id, change: 'remove', before, after: null });
      console.log(
        `已删除 MCP 客户端 ${id}。用这个 id 新启动的 mcp 进程会拒绝启动；` +
          '已经在运行的进程会在下一次调用时被拒绝。',
      );
      if (audit.lastError) {
        console.error(`警告：审计写入失败（${audit.lastError}）。权限已改，但这次变更没有记进历史。`);
        process.exitCode = 1;
      }
    } catch (error) {
      console.error(String(error?.message || error));
      process.exitCode = 1;
    }
    return;
  }

  console.error(`未知子命令：${action}（可用：list / show / add / remove）`);
  process.exitCode = 1;
}

/** 自动触发器（A-405）。 */
