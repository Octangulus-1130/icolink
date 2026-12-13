import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  MCP_ACTIONS,
  McpAuditLog,
  checkRunAccess,
  checkToolPermission,
  checkWorkspaceAccess,
  defaultMcpClient,
  resolveMcpClient,
  sanitizeMcpClient,
  sanitizeMcpClients,
  scopeAllows,
} from '../src/mcp-permissions.js';
import { ConfigStore } from '../src/config.js';

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-mcp-perm-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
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
