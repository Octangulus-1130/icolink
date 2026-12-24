import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  MCP_ACTIONS,
  MCP_WORKFLOW_ACTIONS,
  McpAuditLog,
  checkRunAccess,
  checkToolPermission,
  checkWorkspaceAccess,
  defaultMcpClient,
  resolveMcpClient,
  sanitizeMcpClient,
  sanitizeMcpClients,
  scopeAllows,
  workflowActionAllowed,
  workflowAllowed,
  workflowProjectAllowed,
} from '../src/mcp-permissions.js';
import { ConfigStore } from '../src/config.js';

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-mcp-perm-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

/** 一个「什么都能做但只限指定范围」的 profile，便于逐项改。 */
function profile(overrides = {}) {
  const base = defaultMcpClient();
  return {
    ...base,
    id: 'work',
    implicit: false,
    // 测试对象是「已配置的具名客户端」：内置 default 现在是只读，
    // 这里显式给全动作，再按用例逐项收窄。
    requireConfirm: false,
    ...overrides,
    allow: { ...base.allow, ...(overrides.allow || {}) },
    actions: {
      read: true,
      dispatch: true,
      cancel: true,
      budget: true,
      ...(overrides.actions || {}),
    },
  };
}

test('A-402 内置 default 是只读身份：派发/取消/预算默认关闭', () => {
  const client = defaultMcpClient();
  assert.deepEqual(client.actions, {
    read: true,
    dispatch: false,
    cancel: false,
    budget: false,
  });
  assert.equal(client.requireConfirm, true, '只读身份也保持高风险确认');
  assert.match(client.name, /只读/);
});

test('A-402 客户端 id 规则：小写、长度、default 不可被配置覆盖', () => {
  assert.equal(sanitizeMcpClient({ id: 'Work' }).id, 'work', '大写归一化成小写');
  assert.equal(sanitizeMcpClient({ id: 'a' }), null, '太短');
  assert.equal(sanitizeMcpClient({ id: 'has space' }), null, '不允许空格');
  assert.equal(sanitizeMcpClient({ id: 'ok-id_1' }).id, 'ok-id_1');

  const list = sanitizeMcpClients([{ id: 'default' }, { id: 'work' }, { id: 'work' }, { id: 'bad id' }]);
  assert.deepEqual(
    list.map((item) => item.id),
    ['work'],
    'default 不能出现在表里，重复只留一条',
  );
});

test('A-402 范围清洗：非法项丢弃而不是整条拒绝，但只认真正的 true', () => {
  const client = sanitizeMcpClient({
    id: 'work',
    allow: {
      harnesses: ['claude', 42, 'x'.repeat(50), 'codex'],
      projects: ['prj_abcdefgh', 'not-a-project'],
      modes: ['broadcast', 'discuss', 'lead'],
      workspaceRoots: ['C:/tmp'],
    },
    actions: { read: true, dispatch: 'yes', cancel: 1, budget: false },
    requireConfirm: 'true',
  });
  assert.deepEqual(client.allow.harnesses, ['claude', 'codex']);
  assert.deepEqual(client.allow.projects, ['prj_abcdefgh']);
  assert.deepEqual(client.allow.modes, ['broadcast', 'lead'], 'discuss 不在枚举里');
  assert.deepEqual(client.actions, { read: true, dispatch: false, cancel: false, budget: false });
  assert.equal(client.requireConfirm, false, '字符串 "true" 不能打开高风险确认');

  assert.equal(sanitizeMcpClient({ id: 'work', allow: { harnesses: '*' } }).allow.harnesses, '*');
  assert.equal(sanitizeMcpClient({ id: 'work', allow: { modes: '*' } }).allow.modes, '*');
});

test('A-402 身份解析：未指定用 default，指定未知 id 必须报错而不是回落', () => {
  const clients = [sanitizeMcpClient({ id: 'work' })];
  const implicit = resolveMcpClient(clients, '');
  assert.equal(implicit.client.id, 'default');
  assert.equal(implicit.implicit, true);

  const explicitDefault = resolveMcpClient(clients, 'default');
  assert.equal(explicitDefault.client.id, 'default');
  assert.equal(explicitDefault.implicit, false, '显式写 default 与「没写」要能区分');

  assert.equal(resolveMcpClient(clients, 'WORK').client.id, 'work', '大小写不敏感');

  const missing = resolveMcpClient(clients, 'ghost');
  assert.match(missing.error, /没有名为 ghost/);
  assert.match(missing.error, /已有：work/);
  assert.match(resolveMcpClient(clients, 'bad id').error, /不合法/);
});

test('A-402 动作权限：只读客户端不能 dispatch，未知工具一律拒绝', () => {
  const readOnly = profile({ actions: { read: true, dispatch: false, cancel: false, budget: false } });
  assert.equal(checkToolPermission(readOnly, 'icolink_get_run', {}).ok, true);
  assert.equal(
    checkToolPermission(readOnly, 'icolink_dispatch', { prompt: 'x', harnesses: ['a'] }).code,
    'action_forbidden',
  );
  assert.equal(checkToolPermission(readOnly, 'icolink_make_coffee', {}).code, 'tool_unknown');
  assert.equal(
    checkToolPermission(readOnly, 'icolink_decide_budget', { runId: 'r' }).code,
    'action_forbidden',
  );
});

test('A-402 高风险确认：requireConfirm 打开后 dispatch/cancel 必须带 confirm:true', () => {
  const strict = profile({ requireConfirm: true });
  const denied = checkToolPermission(strict, 'icolink_dispatch', { prompt: 'x', harnesses: ['a'] });
  assert.equal(denied.code, 'confirm_required');
  assert.equal(
    checkToolPermission(strict, 'icolink_dispatch', { prompt: 'x', harnesses: ['a'], confirm: true }).ok,
    true,
  );
  assert.equal(checkToolPermission(strict, 'icolink_cancel', { runId: 'r' }).code, 'confirm_required');
  assert.equal(checkToolPermission(strict, 'icolink_cancel', { runId: 'r', confirm: true }).ok, true);
  // 只读工具不受影响：每次都要求确认会让读取也变难用。
  assert.equal(checkToolPermission(strict, 'icolink_get_run', { runId: 'r' }).ok, true);
});

test('A-402 Harness 白名单：越界直接拒绝，且检查发生在启动之前', () => {
  const limited = profile({ allow: { harnesses: ['claude'] } });
  assert.equal(
    checkToolPermission(limited, 'icolink_dispatch', { prompt: 'x', harnesses: ['claude'] }).ok,
    true,
  );
  const denied = checkToolPermission(limited, 'icolink_dispatch', {
    prompt: 'x',
    harnesses: ['claude', 'codex'],
  });
  assert.equal(denied.code, 'harness_forbidden');
  assert.match(denied.message, /codex/);
});

test('A-402 模式白名单：不传 mode 时按实际默认值 broadcast 校验，不能靠省略绕过', () => {
  const leadOnly = profile({ allow: { modes: ['lead'] } });
  const bypass = checkToolPermission(leadOnly, 'icolink_dispatch', { prompt: 'x', harnesses: ['a'] });
  assert.equal(bypass.code, 'mode_forbidden', '省略 mode 不能绕过白名单');
  assert.match(bypass.message, /broadcast/);
  assert.equal(
    checkToolPermission(leadOnly, 'icolink_dispatch', { prompt: 'x', harnesses: ['a'], mode: 'lead' }).ok,
    true,
  );
});

test('A-402 项目白名单：数组是白名单，空数组只允许「无项目」运行', () => {
  const oneProject = profile({ allow: { projects: ['prj_abcdefgh'] } });
  assert.equal(
    checkToolPermission(oneProject, 'icolink_get_run', {}).ok,
    true,
    '读操作不带项目参数时由运行级检查兜底',
  );

  assert.equal(
    checkToolPermission(oneProject, 'icolink_dispatch', {
      prompt: 'x',
      harnesses: ['a'],
      projectId: 'prj_abcdefgh',
    }).ok,
    true,
  );
  assert.equal(
    checkToolPermission(oneProject, 'icolink_dispatch', {
      prompt: 'x',
      harnesses: ['a'],
      projectId: 'prj_zzzzzzzz',
    }).code,
    'project_forbidden',
  );
  assert.equal(
    checkToolPermission(oneProject, 'icolink_dispatch', { prompt: 'x', harnesses: ['a'] }).code,
    'project_forbidden',
    '白名单里没有「无项目」，就不能发起无项目的运行',
  );

  const noProjects = profile({ allow: { projects: [] } });
  assert.equal(
    checkToolPermission(noProjects, 'icolink_dispatch', { prompt: 'x', harnesses: ['a'] }).ok,
    true,
  );
  assert.equal(
    checkToolPermission(noProjects, 'icolink_dispatch', {
      prompt: 'x',
      harnesses: ['a'],
      projectId: 'prj_abcdefgh',
    }).code,
    'project_forbidden',
  );
});

test('A-402 运行级边界：项目数组按运行的归属判断，与参数检查是两层', () => {
  const oneProject = profile({ allow: { projects: ['prj_abcdefgh'] } });
  assert.equal(checkRunAccess(oneProject, { projectId: 'prj_abcdefgh' }).ok, true);
  assert.equal(checkRunAccess(oneProject, { projectId: 'prj_zzzzzzzz' }).code, 'project_forbidden');
  assert.equal(checkRunAccess(oneProject, { projectId: '' }).code, 'project_forbidden');

  const noProjects = profile({ allow: { projects: [] } });
  assert.equal(checkRunAccess(noProjects, { projectId: '' }).ok, true);
  assert.equal(checkRunAccess(noProjects, { projectId: 'prj_abcdefgh' }).code, 'project_forbidden');

  const all = profile({ allow: { projects: '*' } });
  assert.equal(checkRunAccess(all, { projectId: '' }).ok, true);
  assert.equal(checkRunAccess(all, { projectId: 'prj_abcdefgh' }).ok, true);
});

test('A-402 工作区收窄：空清单表示跟随全局，非空按真实路径比对', () => {
  const follow = profile({ allow: { workspaceRoots: [] } });
  assert.equal(checkWorkspaceAccess(follow, '/x/y', () => null).ok, true, '空不是「什么都不允许」');

  const narrowed = profile({ allow: { workspaceRoots: ['/work'] } });
  const hit = checkWorkspaceAccess(narrowed, '/work/sub', (real, roots) =>
    roots.includes('/work') ? '/work' : null,
  );
  assert.equal(hit.ok, true);
  const miss = checkWorkspaceAccess(narrowed, '/other', () => null);
  assert.equal(miss.code, 'cwd_forbidden');
});

test('A-402 审计：调用与权限变更落盘，环形裁剪，不留 prompt', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'mcp-audit.json');
  const audit = new McpAuditLog(file, { maxCalls: 20, maxChanges: 20 });

  for (let index = 0; index < 25; index += 1) {
    audit.recordCall({
      clientId: 'work',
      tool: 'icolink_get_run',
      action: 'read',
      runId: `run_${index}`,
      ok: true,
    });
  }
  audit.recordChange({
    actor: 'cli',
    clientId: 'work',
    change: 'create',
    before: null,
    after: sanitizeMcpClient({ id: 'work', allow: { harnesses: ['claude'] }, actions: { read: true } }),
  });

  // 追加日志：另一个进程（另一个实例）刚写的一条不能被覆盖。
  const other = new McpAuditLog(file, { maxCalls: 20, maxChanges: 20 });
  other.recordCall({
    clientId: 'other',
    tool: 'icolink_get_run',
    action: 'read',
    runId: 'run_from_other',
    ok: true,
  });

  const again = new McpAuditLog(file, { maxCalls: 20, maxChanges: 20 });
  const recent = again.recent({ calls: 25, changes: 5 });
  assert.equal(recent.calls.length, 20, '超过上限要环形裁剪');
  assert.equal(recent.calls.at(-1).runId, 'run_from_other', '多进程写入的条目必须保留');
  assert.ok(
    recent.calls.some((item) => item.runId === 'run_24'),
    '本进程写过的仍在',
  );
  assert.equal(recent.changes.length, 1);
  assert.deepEqual(recent.changes[0].after.harnesses, ['claude']);
  assert.equal(JSON.stringify(recent.calls).includes('prompt'), false, '审计不能复制 prompt');
});

test('A-402 配置持久化：upsert 返回前后值，default 不可覆盖，remove 写回文件', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'config.json');
  const config = new ConfigStore(file);

  assert.deepEqual(config.mcpClients, []);
  const created = config.upsertMcpClient({
    id: 'work',
    name: '工作用',
    allow: { harnesses: ['claude'], projects: ['prj_abcdefgh'], modes: ['broadcast'] },
    actions: { read: true, dispatch: true },
  });
  assert.equal(created.created, true);
  assert.equal(created.before, null);
  assert.equal(created.client.id, 'work');

  const updated = config.upsertMcpClient({ id: 'work', name: '改过名', actions: { read: true } });
  assert.equal(updated.created, false);
  assert.equal(updated.before.name, '工作用');
  assert.equal(updated.client.name, '改过名');
  assert.deepEqual(updated.client.allow.harnesses, [], '未指定的范围被清空（全量替换由调用方保证合并）');

  assert.throws(() => config.upsertMcpClient({ id: 'default' }), /default/);
  assert.throws(() => config.upsertMcpClient({ id: 'Bad Id' }), /不合法/);

  // 权限表落在独立文件：config.json 的保存不能碰它。
  const clientsFile = path.join(dir, 'mcp-clients.json');
  const onDisk = JSON.parse(fs.readFileSync(clientsFile, 'utf8'));
  assert.equal(onDisk.clients.length, 1);

  const reloaded = new ConfigStore(file);
  assert.equal(reloaded.mcpClients[0].name, '改过名');

  // B2 回归：另一个长生命周期实例（桌面端）保存设置，不能把权限表写回或抹掉。
  const desktop = new ConfigStore(file);
  config.upsertMcpClient({ id: 'late', actions: { read: true } });
  desktop.updateSettings({ historyLimit: 10 });
  const reloadedAfter = new ConfigStore(file);
  const afterSettings = reloadedAfter.mcpClients.map((item) => item.id).sort();
  assert.deepEqual(afterSettings, ['late', 'work'], '保存设置不能复活或删除权限表');

  const removed = config.removeMcpClient('work');
  assert.equal(removed.before.id, 'work');
  assert.deepEqual(
    new ConfigStore(file).mcpClients.map((item) => item.id),
    ['late'],
  );
  assert.throws(() => config.removeMcpClient('work'), /找不到/);
  assert.throws(() => config.removeMcpClient('default'), /default/);
});

test('A-402 动作词表与范围判断：每个动作都在枚举里，通配与数组语义固定', () => {
  assert.deepEqual([...MCP_ACTIONS].sort(), ['budget', 'cancel', 'dispatch', 'read']);
  assert.equal(scopeAllows('*', 'anything'), true);
  assert.equal(scopeAllows([], 'anything'), false);
  assert.equal(scopeAllows(['a'], 'a'), true);
  assert.equal(scopeAllows(['a'], 'b'), false);
});

test('D-02 工作流权限：默认与旧配置都拒绝，白名单精确匹配且防通配/原型绕过', () => {
  const builtin = defaultMcpClient();
  assert.deepEqual(builtin.actions, {
    read: true,
    dispatch: false,
    cancel: false,
    budget: false,
  });
  assert.equal(builtin.workflows.read, false);
  assert.equal(builtin.workflows.run, false);
  assert.deepEqual(builtin.workflows.allowedIds, []);

  const legacy = sanitizeMcpClient({
    id: 'legacy',
    allow: { harnesses: '*', projects: '*', modes: '*' },
    actions: { read: true, dispatch: true },
  });
  assert.equal(legacy.actions.dispatch, true);
  assert.deepEqual(legacy.workflows, {
    read: false,
    run: false,
    allowedIds: [],
    projects: null,
    requireConfirm: false,
  });

  const configured = sanitizeMcpClient({
    id: 'wf',
    allow: { harnesses: ['a'], projects: ['prj_abcdefgh'], modes: ['lead'] },
    actions: { read: true, 'workflow:read': true },
    workflows: {
      read: true,
      run: true,
      allowedIds: ['wf_aaaaaaaa', 'wf_bbbbbbbb', 'wf_aaaaaaaa', '*', '__proto__', 'constructor'],
      projects: ['prj_abcdefgh'],
      requireConfirm: true,
    },
  });
  assert.equal(configured.workflows.read, true);
  assert.equal(configured.workflows.run, true);
  assert.deepEqual(configured.workflows.allowedIds, ['wf_aaaaaaaa', 'wf_bbbbbbbb']);
  assert.deepEqual(configured.workflows.projects, ['prj_abcdefgh']);
  assert.equal(configured.workflows.requireConfirm, true);

  // 旧写法 actions['workflow:read'] 也能识别，但不会改变旧动作对象的形状。
  assert.equal(configured.actions['workflow:read'], undefined);
  assert.equal(sanitizeMcpClient({ id: 'alias', actions: { 'workflow:run': true } }).workflows.run, true);

  assert.equal(workflowAllowed(configured, 'wf_aaaaaaaa'), true);
  assert.equal(workflowAllowed(configured, 'wf_cccccccc'), false);
  assert.equal(workflowAllowed(configured, '__proto__'), false);
  assert.equal(workflowAllowed(configured, 'wf_*'), false);
  assert.equal(workflowAllowed({ workflows: { allowedIds: '*' } }, 'wf_aaaaaaaa'), false);
  assert.equal(workflowAllowed({ workflows: { allowedIds: ['*'] } }, 'wf_aaaaaaaa'), false);
  assert.equal(workflowAllowed({ workflows: { allowedIds: { wf_aaaaaaaa: true } } }, 'wf_aaaaaaaa'), false);
  assert.equal(workflowAllowed(configured, 'constructor'), false);

  const client = {
    ...configured,
    requireConfirm: false,
    workflows: { ...configured.workflows, requireConfirm: false },
  };
  assert.equal(checkToolPermission(client, 'icolink_workflows_list', {}).ok, true);
  assert.equal(
    checkToolPermission(client, 'icolink_workflow_preview', { workflowId: 'wf_aaaaaaaa' }).ok,
    true,
  );
  assert.equal(
    checkToolPermission(client, 'icolink_workflow_preview', { workflowId: 'wf_cccccccc' }).code,
    'workflow_forbidden',
  );
  assert.equal(
    checkToolPermission(client, 'icolink_workflow_run', {
      workflowId: 'wf_aaaaaaaa',
      projectId: 'prj_abcdefgh',
    }).ok,
    true,
  );
  assert.equal(
    checkToolPermission(client, 'icolink_workflow_run', {
      workflowId: 'wf_cccccccc',
      projectId: 'prj_abcdefgh',
    }).code,
    'workflow_forbidden',
  );
  assert.equal(
    checkToolPermission(client, 'icolink_workflow_run', {
      workflowId: '__proto__',
      projectId: 'prj_abcdefgh',
    }).code,
    'workflow_id_invalid',
  );
  assert.equal(
    checkToolPermission(client, 'icolink_workflow_run', {
      workflowId: 'wf_aaaaaaaa',
      projectId: 'prj_zzzzzzzz',
    }).code,
    'project_forbidden',
  );
  assert.equal(
    checkToolPermission(client, 'icolink_workflow_run', { workflowId: 'wf_aaaaaaaa' }).code,
    'project_forbidden',
    '项目白名单只给了 prj_abcdefgh 时不能运行无项目工作流',
  );

  const readOnly = profile({ actions: { read: true, dispatch: false, cancel: false, budget: false } });
  assert.equal(
    checkToolPermission(readOnly, 'icolink_workflow_run', { workflowId: 'wf_aaaaaaaa' }).code,
    'action_forbidden',
  );
  assert.equal(checkToolPermission(readOnly, 'icolink_workflows_list', {}).code, 'action_forbidden');

  const needConfirm = profile({
    requireConfirm: true,
    workflows: { read: true, run: true, allowedIds: ['wf_aaaaaaaa'], requireConfirm: true },
  });
  assert.equal(
    checkToolPermission(needConfirm, 'icolink_workflow_run', { workflowId: 'wf_aaaaaaaa' }).code,
    'confirm_required',
  );
  assert.equal(
    checkToolPermission(needConfirm, 'icolink_workflow_run', {
      workflowId: 'wf_aaaaaaaa',
      confirm: true,
    }).ok,
    true,
  );
  const onlyWorkflowConfirm = profile({
    requireConfirm: false,
    workflows: { read: true, run: true, allowedIds: ['wf_aaaaaaaa'], requireConfirm: true },
  });
  assert.equal(
    checkToolPermission(onlyWorkflowConfirm, 'icolink_workflow_run', { workflowId: 'wf_aaaaaaaa' }).code,
    'confirm_required',
  );

  assert.deepEqual([...MCP_WORKFLOW_ACTIONS], ['workflow:read', 'workflow:run']);
  assert.equal(workflowActionAllowed(client, 'workflow:read'), true);
  assert.equal(workflowActionAllowed({ actions: { 'workflow:run': true } }, 'workflow:run'), true);
  assert.equal(workflowProjectAllowed(client, 'prj_abcdefgh'), true);
  assert.equal(workflowProjectAllowed({ allow: { projects: '*' }, workflows: {} }, 'prj_abcdefgh'), true);
});

test('D-02 复审：workflows.projects 只能收窄 allow.projects（取交集），且运行级读取/取消一致', () => {
  const narrowed = {
    id: 'work',
    allow: { projects: ['prj_aaaaaaaa', 'prj_bbbbbbbb'] },
    workflows: { projects: ['prj_aaaaaaaa'] },
  };
  assert.equal(workflowProjectAllowed(narrowed, 'prj_aaaaaaaa'), true);
  assert.equal(
    workflowProjectAllowed(narrowed, 'prj_bbbbbbbb'),
    false,
    '不能访问允许项目之外被工作流再列入的项目',
  );
  assert.equal(workflowProjectAllowed(narrowed, ''), false);
  assert.equal(
    checkRunAccess(narrowed, { projectId: 'prj_aaaaaaaa' }).ok,
    true,
    '能启动的项目必须也能读取/取消',
  );
  assert.equal(checkRunAccess(narrowed, { projectId: 'prj_bbbbbbbb' }).code, 'project_forbidden');
  assert.equal(checkRunAccess(narrowed, { projectId: '' }).code, 'project_forbidden');

  // workflows.projects 不能扩大 allow.projects：交集为空时两个项目都拒绝。
  const cannotExpand = sanitizeMcpClient({
    id: 'expand',
    allow: { harnesses: ['a'], projects: ['prj_aaaaaaaa'], modes: ['lead'] },
    workflows: {
      read: true,
      run: true,
      allowedIds: ['wf_aaaaaaaa'],
      projects: ['prj_bbbbbbbb'],
    },
  });
  assert.equal(workflowProjectAllowed(cannotExpand, 'prj_aaaaaaaa'), false);
  assert.equal(workflowProjectAllowed(cannotExpand, 'prj_bbbbbbbb'), false);
  assert.equal(
    checkToolPermission(cannotExpand, 'icolink_workflow_run', {
      workflowId: 'wf_aaaaaaaa',
      projectId: 'prj_bbbbbbbb',
    }).code,
    'project_forbidden',
  );
  assert.equal(
    checkToolPermission(cannotExpand, 'icolink_workflow_run', {
      workflowId: 'wf_aaaaaaaa',
      projectId: 'prj_aaaaaaaa',
    }).code,
    'project_forbidden',
  );

  const wildcard = {
    id: 'wild',
    allow: { projects: ['prj_aaaaaaaa'] },
    workflows: { projects: '*' },
  };
  assert.equal(workflowProjectAllowed(wildcard, 'prj_aaaaaaaa'), true);
  assert.equal(workflowProjectAllowed(wildcard, 'prj_bbbbbbbb'), false, '* 也不能越过 allow.projects');

  const malformed = {
    id: 'bad',
    allow: { projects: '*' },
    workflows: { projects: 'prj_aaaaaaaa' },
  };
  assert.equal(workflowProjectAllowed(malformed, 'prj_aaaaaaaa'), false, '格式异常 fail-closed');
});

test('D-02 配置校验与迁移：旧 mcp-clients.json 缺 workflows 字段默认拒绝，新字段可持久化', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'config.json');
  const clientsFile = path.join(dir, 'mcp-clients.json');
  fs.writeFileSync(
    clientsFile,
    JSON.stringify({
      version: 1,
      clients: [
        {
          id: 'old',
          name: 'Old',
          allow: { harnesses: ['claude'], projects: [], modes: ['lead'] },
          actions: { read: true, dispatch: true, cancel: false, budget: false },
          limits: { maxActiveRuns: 2, maxDispatchesPerMinute: 10 },
          requireConfirm: true,
        },
      ],
    }),
  );
  const config = new ConfigStore(file);
  assert.equal(config.mcpClients.length, 1);
  const old = config.mcpClients[0];
  assert.equal(old.actions.dispatch, true, '旧动作保持兼容');
  assert.deepEqual(old.workflows, {
    read: false,
    run: false,
    allowedIds: [],
    projects: null,
    requireConfirm: false,
  });
  assert.equal(
    checkToolPermission(old, 'icolink_workflow_run', { workflowId: 'wf_aaaaaaaa' }).code,
    'action_forbidden',
  );

  const saved = config.upsertMcpClient({
    ...old,
    workflows: {
      read: true,
      run: true,
      allowedIds: ['wf_aaaaaaaa'],
      projects: 'prj_abcdefgh',
      requireConfirm: true,
    },
  });
  assert.equal(saved.client.workflows.read, true);
  assert.deepEqual(saved.client.workflows.allowedIds, ['wf_aaaaaaaa']);
  const data = JSON.parse(fs.readFileSync(clientsFile, 'utf8'));
  assert.deepEqual(data.clients[0].workflows.allowedIds, ['wf_aaaaaaaa']);
  assert.equal(new ConfigStore(file).mcpClients[0].workflows.requireConfirm, true);
});

test('A-402 审计旧格式迁移：读入整份 JSON 后追加，不破坏已有条目', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'mcp-audit.json');
  // 旧版 atomicWriteJson 写出的整份对象，末尾没有换行。
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      calls: [
        {
          at: '2026-12-08T00:00:00Z',
          clientId: 'old',
          tool: 'icolink_get_run',
          action: 'read',
          runId: 'run_old',
          projectId: '',
          ok: true,
          code: 'ok',
          note: '',
        },
      ],
      changes: [],
    }),
  );

  const audit = new McpAuditLog(file);
  audit.recordCall({ clientId: 'new', tool: 'icolink_list_harnesses', action: 'read', ok: true });

  // 重新打开：旧条目与新条目都要能读出来（旧版会在这里丢光）。
  const again = new McpAuditLog(file);
  const recent = again.recent({ calls: 10 });
  assert.equal(recent.calls.length, 2);
  assert.deepEqual(
    recent.calls.map((item) => item.clientId),
    ['old', 'new'],
  );
});
