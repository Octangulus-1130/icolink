/**
 * `commandMcpClients` 子命令（Batch 3e）。
 *
 * 四个动作各一个函数：list / show / add / remove。校验顺序与退出码保持不变，
 * 顶层只做分发——add 的参数最多，所以它内部再按 roots / actions / limits /
 * confirm 分开，改一个参数不会牵动另外三个。
 */

import path from 'node:path';
import process from 'node:process';
import { createCore } from '../../src/core.js';
import {
  MCP_ACTIONS,
  MCP_WORKFLOW_ACTIONS,
  McpAuditLog,
  defaultMcpClient,
} from '../../src/mcp-permissions.js';
import { withWrite } from './lease.js';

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
  const workflowActions = [];
  if (client.workflows?.read === true) workflowActions.push('workflow:read');
  if (client.workflows?.run === true) workflowActions.push('workflow:run');
  const workflowIds = Array.isArray(client.workflows?.allowedIds) ? client.workflows.allowedIds : [];
  const workflowProjects =
    client.workflows?.projects === '*'
      ? '全部项目'
      : Array.isArray(client.workflows?.projects)
        ? scopeText(client.workflows.projects, '（仅无项目）')
        : '沿用项目范围';
  return [
    `  Harness  ${scopeText(client.allow?.harnesses, '（无，不能调用任何 Harness）')}`,
    `  项目     ${scopeText(client.allow?.projects, '（仅无项目的运行）')}`,
    `  工作区   ${scopeText(client.allow?.workspaceRoots, '跟随全局')}`,
    `  模式     ${scopeText(client.allow?.modes, '（无）')}`,
    `  动作     ${actions.length ? actions.join(', ') : '（无）'}`,
    `  工作流   ${workflowActions.length ? workflowActions.join(', ') : '（无）'} · 白名单 ${
      workflowIds.length ? workflowIds.join(', ') : '（空，不能运行任何工作流）'
    } · 项目 ${workflowProjects}`,
    `  工作流确认 ${client.workflows?.requireConfirm ? '需要 confirm: true' : '不额外确认'}`,
    `  配额     同时 ${client.limits?.maxActiveRuns || '不限'} 个 · 每分钟 ${client.limits?.maxDispatchesPerMinute || '不限'} 次`,
    `  高风险   ${client.requireConfirm ? '需要 confirm: true' : '不额外确认'}`,
  ].join('\n');
}

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

function clientIdOf(rest) {
  return String(rest[1] || '')
    .trim()
    .toLowerCase();
}

function listAction(clients) {
  console.log('内置身份：default（未传 --client 时使用，权限与升级前一致）');
  if (!clients.length) {
    console.log('还没有配置任何独立的 MCP 客户端。');
    console.log(
      '例如：icolink mcp-clients add work --harnesses claude,codex --modes broadcast,lead --actions read,dispatch --workflow-ids wf_xxxxxxxx',
    );
    return;
  }
  for (const client of clients) {
    console.log('');
    console.log(`${client.id} — ${client.name}`);
    console.log(describeClient(client));
  }
}

function showAction(clients, rest) {
  const id = clientIdOf(rest);
  if (id === 'default' || !id) {
    console.log('内置身份 default（未传 --client 时使用，不可修改）');
    console.log(describeClient(defaultMcpClient()));
    return;
  }
  const client = clients.find((item) => item.id === id);
  if (!client) {
    fail(`找不到客户端 ${id || '(未指定 id)'}。`);
    return;
  }
  console.log(`${client.id} — ${client.name}`);
  console.log(describeClient(client));
}

/**
 * `--roots` 的空值必须报错：空数组的语义是「跟随全局」，把它当成一次
 * 收紧操作写进去，结果是权限反而变大（例如想撤销某个目录却清空了清单）。
 * 先认 `*`：它表示「恢复跟随全局」，parseScope 会把它处理成字符串，
 * 不能落到「空清单」检查里。
 */
function rootsOf(flags) {
  const wildcard = flags.roots === '*';
  if (flags.roots !== undefined && !wildcard) {
    const given = parseScope(flags.roots);
    if (!Array.isArray(given) || !given.length) {
      throw new Error('--roots 需要一个或多个目录；要恢复「跟随全局」请用 --roots "*"');
    }
  }
  return wildcard ? '*' : parseScope(flags.roots);
}

// 未指定的项保留原值：改个名字不该顺手把权限清空。
function allowOf(flags, current, roots) {
  return {
    harnesses: parseScope(flags.harnesses) ?? current?.allow?.harnesses ?? [],
    projects: parseScope(flags.projects) ?? current?.allow?.projects ?? [],
    workspaceRoots: roots === '*' ? [] : (roots ?? current?.allow?.workspaceRoots ?? []),
    modes: parseScope(flags.modes) ?? current?.allow?.modes ?? [],
  };
}

function parseActionList(value, allowed, label) {
  const list = parseScope(value);
  if (list !== '*') {
    // 拼错的动作名以前会被静默忽略，用户以为授了权、实际没有。
    const unknown = (Array.isArray(list) ? list : []).filter((item) => !allowed.includes(item));
    if (unknown.length) {
      throw new Error(`未知${label}：${unknown.join('、')}。可用：${allowed.join('、')}`);
    }
  }
  return list;
}

function parseWorkflowIds(value) {
  const list = parseScope(value);
  if (list === '*') throw new Error('--workflow-ids 不支持通配，请列出具体的 wf_ id');
  const items = Array.isArray(list) ? list : [];
  const invalid = items.filter((id) => !/^wf_[a-z0-9]{8,16}$/.test(id));
  if (invalid.length) {
    throw new Error(`工作流 id 格式不正确：${invalid.join('、')}（需要 wf_ 开头）`);
  }
  return [...new Set(items)];
}

function actionsOf(flags, current) {
  const currentWorkflows = current?.workflows || {};
  let actions = current?.actions || Object.fromEntries(MCP_ACTIONS.map((item) => [item, item === 'read']));
  let workflowRead = currentWorkflows.read === true;
  let workflowRun = currentWorkflows.run === true;
  const combined = [...MCP_ACTIONS, ...MCP_WORKFLOW_ACTIONS];
  if (flags.actions !== undefined) {
    const list = parseActionList(flags.actions, combined, '动作');
    const has = (item) => list === '*' || (Array.isArray(list) && list.includes(item));
    actions = Object.fromEntries(MCP_ACTIONS.map((item) => [item, has(item)]));
    workflowRead = has('workflow:read');
    workflowRun = has('workflow:run');
  }
  if (flags['workflow-actions'] !== undefined) {
    const list = parseActionList(flags['workflow-actions'], MCP_WORKFLOW_ACTIONS, '工作流动作');
    workflowRead = list === '*' || (Array.isArray(list) && list.includes('workflow:read'));
    workflowRun = list === '*' || (Array.isArray(list) && list.includes('workflow:run'));
  }
  const allowedIds =
    flags['workflow-ids'] !== undefined
      ? parseWorkflowIds(flags['workflow-ids'])
      : Array.isArray(currentWorkflows.allowedIds)
        ? [...currentWorkflows.allowedIds]
        : [];
  let projects = currentWorkflows.projects ?? null;
  if (flags['workflow-projects'] !== undefined) projects = parseScope(flags['workflow-projects']);
  const requireConfirm =
    flags['workflow-confirm'] !== undefined
      ? !(flags['workflow-confirm'] === 'false' || flags['workflow-confirm'] === false)
      : currentWorkflows.requireConfirm === true;
  return {
    actions,
    workflows: { read: workflowRead, run: workflowRun, allowedIds, projects, requireConfirm },
  };
}

// 配额：不传就保留原值；新建时用默认（8 个活跃 / 每分钟 30 次）。
function limitsOf(flags, current) {
  const numeric = (raw, min, max, label) => {
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < min || value > max) {
      throw new Error(`${label} 需要 ${min}–${max} 之间的整数`);
    }
    return Math.trunc(value);
  };
  const maxActive = numeric(flags['max-active'], 0, 64, '--max-active');
  const rate = numeric(flags.rate, 0, 600, '--rate');
  return {
    maxActiveRuns: maxActive ?? current?.limits?.maxActiveRuns ?? 8,
    maxDispatchesPerMinute: rate ?? current?.limits?.maxDispatchesPerMinute ?? 30,
  };
}

function confirmOf(flags, current) {
  if (flags.confirm === undefined) return current?.requireConfirm || false;
  return !(flags.confirm === 'false' || flags.confirm === false);
}

function addAction({ core, audit, clients, flags, rest }) {
  const id = clientIdOf(rest);
  if (!id) {
    fail('用法：icolink mcp-clients add <id> [--harnesses a,b] [--actions read,dispatch]');
    return;
  }
  const current = clients.find((item) => item.id === id) || null;
  try {
    const roots = rootsOf(flags);
    const permissions = actionsOf(flags, current);
    const { before, client } = core.config.upsertMcpClient({
      id,
      name: typeof flags.name === 'string' ? flags.name : current?.name || id,
      allow: allowOf(flags, current, roots),
      actions: permissions.actions,
      workflows: permissions.workflows,
      limits: limitsOf(flags, current),
      requireConfirm: confirmOf(flags, current),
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
      fail(`警告：审计写入失败（${audit.lastError}）。权限已改，但这次变更没有记进历史。`);
    }
  } catch (error) {
    fail(String(error?.message || error));
  }
}

function removeAction({ core, audit, rest }) {
  const id = clientIdOf(rest);
  try {
    const { before } = core.config.removeMcpClient(id);
    audit.recordChange({ actor: 'cli', clientId: id, change: 'remove', before, after: null });
    console.log(
      `已删除 MCP 客户端 ${id}。用这个 id 新启动的 mcp 进程会拒绝启动；` +
        '已经在运行的进程会在下一次调用时被拒绝。',
    );
    if (audit.lastError) {
      fail(`警告：审计写入失败（${audit.lastError}）。权限已改，但这次变更没有记进历史。`);
    }
  } catch (error) {
    fail(String(error?.message || error));
  }
}

export async function commandMcpClients(argv, { parseArgs }) {
  const { flags, rest } = parseArgs(argv);
  const action = rest[0] || 'list';
  const core = createCore();
  const audit = new McpAuditLog(path.join(path.dirname(core.config.file), 'mcp-audit.json'));
  const clients = core.config.mcpClients;

  if (action === 'list') return listAction(clients);
  if (action === 'show') return showAction(clients, rest);
  // add / remove 改的是权限表与审计，两处都在数据目录里：必须登记写入租约。
  // 备份期间改权限，恢复后会被旧快照覆盖回去——用户以为撤销了，实际又回来了。
  if (action === 'add') {
    return withWrite(core, 'CLI MCP 权限', () => addAction({ core, audit, clients, flags, rest }));
  }
  if (action === 'remove') {
    return withWrite(core, 'CLI MCP 权限', () => removeAction({ core, audit, rest }));
  }

  fail(`未知子命令：${action}（可用：list / show / add / remove）`);
}
