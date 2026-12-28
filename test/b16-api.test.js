/**
 * B16 的 HTTP 边界。
 *
 * 单元测试证明各模块自身成立；这一组证明**路由接线**没有把边界弄丢：
 *
 * - 项目 id 非法 / 不存在 / 已归档 → 明确的 4xx，而不是跑起来再说；
 * - cwd 不落在项目文件范围 → 403（项目只能收窄全局）；
 * - 工作空间结束后第一次访问就冻结，归档条目需要先有一份快照；
 * - 导出目录不能指定到授权范围之外；
 * - 统计接口只返回计数，不夹带指令正文。
 *
 * 用真实 Store / ProjectStore / WorkspaceStore / ArtifactManager + 假 orchestrator。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { ProjectStore } from '../src/projects.js';
import { WorkspaceStore } from '../src/workspace.js';
import { ArtifactManager } from '../src/artifacts/manager.js';

function tempDir(t, prefix = 'icolink-b16-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

async function boot(t, root) {
  const dataDir = path.join(root, '.icolink');
  fs.mkdirSync(dataDir, { recursive: true });
  const store = new Store(path.join(dataDir, 'sessions.json'));
  const projects = new ProjectStore(path.join(dataDir, 'projects.json'), {
    globalRoots: () => [root],
  });
  projects.ensureDefault();
  const workspaces = new WorkspaceStore(path.join(dataDir, 'workspaces'));
  const artifacts = new ArtifactManager({
    file: path.join(dataDir, 'artifacts', 'index.json'),
    resolveRoots: () => [root],
  });
  const started = [];
  const orchestrator = {
    async start(input) {
      started.push(input);
      return store.createRun({
        prompt: input.prompt,
        mode: input.mode || 'broadcast',
        projectId: input.projectId || '',
        harnessIds: input.harnessIds || ['h1'],
        cwd: input.cwd,
        permission: { mode: 'workspace' },
      });
    },
    knowledgeOf: () => ({
      entries: [
        {
          id: 'knowledge-001',
          type: 'conclusion',
          content: '接口用 REST',
          stage: 'confirmed',
          verification: 'verified',
          sourceHarness: 'h1',
          sourceTask: 'task-001',
          references: [],
          createdAt: '2026-12-08T00:00:00.000Z',
          updatedAt: '2026-12-08T00:00:00.000Z',
        },
      ],
      counts: { total: 1, confirmed: 1, disputed: 0 },
    }),
    queueStats: () => ({}),
  };
  const core = {
    store,
    projects,
    workspaces,
    artifacts,
    orchestrator,
    board: { snapshot: () => ({ entries: [{ name: 'h1', chars: 5 }] }) },
    config: {
      settings: { workspaceRoots: [root], allowFullAccess: false },
      listHarnessesAsync: async () => [],
    },
  };
  const token = 'test-token';
  const startedServer = await startServer({ core, token, port: 0 });
  t.after(() => startedServer.close());
  const base = `http://127.0.0.1:${startedServer.port}`;
  const auth = { Authorization: `Bearer ${token}` };
  const json = { ...auth, 'Content-Type': 'application/json' };
  return { core, base, auth, json, started };
}

async function post(base, url, headers, body = {}) {
  return fetch(`${base}${url}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

test('B16 项目创建、运行归属与范围校验走真实路由', async (t) => {
  const root = tempDir(t);
  const work = path.join(root, 'work');
  const other = path.join(root, 'other');
  fs.mkdirSync(work);
  fs.mkdirSync(other);
  const { base, auth, json, started } = await boot(t, root);

  const created = await post(base, '/api/projects', json, {
    name: '公司仓库',
    cwd: work,
    allowedRoots: [work],
    defaultMode: 'lead',
  });
  assert.equal(created.status, 201);
  const project = (await created.json()).project;
  assert.match(project.id, /^prj_/);

  const runRes = await post(base, '/api/run', json, {
    prompt: '在项目里干点活',
    harnessIds: ['h1'],
    projectId: project.id,
    confirm: true,
  });
  assert.equal(runRes.status, 201);
  const run = (await runRes.json()).run;
  assert.equal(run.projectId, project.id);
  assert.equal(started.length, 1);
  assert.equal(started[0].cwd, work, '没给 cwd 时用项目工作目录');
  assert.equal(started[0].projectId, project.id);

  // cwd 在全局根内、但不在项目文件范围：项目边界必须先生效。
  const outside = await post(base, '/api/run', json, {
    prompt: '越界',
    harnessIds: ['h1'],
    projectId: project.id,
    cwd: other,
    confirm: true,
  });
  assert.equal(outside.status, 403);
  assert.equal(started.length, 1, '越界请求不该真的启动运行');

  const archived = await post(base, `/api/projects/${project.id}/archive`, json, { archived: true });
  assert.equal(archived.status, 200);
  const denied = await post(base, '/api/run', json, {
    prompt: '归档之后还能跑吗',
    harnessIds: ['h1'],
    projectId: project.id,
    confirm: true,
  });
  assert.equal(denied.status, 409);
  assert.equal((await denied.json()).code, 'project_archived');

  const list = await fetch(`${base}/api/projects`, { headers: auth });
  const body = await list.json();
  assert.ok(body.projects.some((item) => item.id === project.id && item.archivedAt));
});

test('B16 工作空间：结束后自动冻结，归档需要真实条目', async (t) => {
  const root = tempDir(t);
  const { base, auth, json, core } = await boot(t, root);
  const run = core.store.createRun({
    prompt: '工作空间测试',
    mode: 'lead',
    harnessIds: ['h1'],
    cwd: root,
    projectId: '',
    permission: { mode: 'workspace' },
  });
  core.store.updateRun(run.id, { state: 'COMPLETED', outcome: 'ok' });

  const first = await fetch(`${base}/api/runs/${run.id}/workspace`, { headers: auth });
  assert.equal(first.status, 200);
  const data = await first.json();
  assert.equal(data.frozen, true);
  assert.ok(data.workspace.frozenAt);
  assert.equal(data.workspace.live, false);
  assert.equal(data.workspace.knowledge.length, 1);
  assert.equal(data.workspace.board.entries.length, 1);

  const second = await fetch(`${base}/api/runs/${run.id}/workspace`, { headers: auth });
  assert.equal((await second.json()).created, false, '第二次访问不重新冻结');

  const missing = await post(base, `/api/runs/${run.id}/workspace/archive`, json, {
    kind: 'knowledge',
    id: 'knowledge-999',
  });
  assert.equal(missing.status, 404);

  const archived = await post(base, `/api/runs/${run.id}/workspace/archive`, json, {
    kind: 'knowledge',
    id: 'knowledge-001',
    archived: true,
  });
  assert.equal(archived.status, 200);
  const updated = (await archived.json()).workspace;
  assert.equal(updated.knowledge.find((entry) => entry.id === 'knowledge-001').archived, true);
  assert.equal(updated.stats.knowledge.archived, 1);
});

test('B16 导出：默认目录可写，指定到授权范围外返回 403', async (t) => {
  const root = tempDir(t);
  const outside = tempDir(t, 'icolink-b16-outside-');
  const { base, json, core } = await boot(t, root);
  const run = core.store.createRun({
    prompt: '导出测试',
    mode: 'lead',
    harnessIds: ['h1'],
    cwd: root,
    permission: { mode: 'workspace' },
  });
  core.store.updateRun(run.id, { state: 'COMPLETED', outcome: 'ok' });

  const ok = await post(base, `/api/runs/${run.id}/export`, json, { include: ['report', 'json'] });
  assert.equal(ok.status, 201);
  const body = await ok.json();
  assert.ok(fs.existsSync(body.path), '导出的 ZIP 必须真的落盘');
  assert.ok(fs.statSync(body.path).size > 0);
  assert.equal(body.manifest.kind, 'run');
  assert.match(body.path, /\.zip$/);

  const denied = await post(base, `/api/runs/${run.id}/export`, json, {
    include: ['report'],
    dir: outside,
  });
  assert.equal(denied.status, 403, '导出不能成为任意写盘入口');
});

test('B16 导出目录可以不存在但必须建在授权根内：根外链接拒绝，根内链接放行', async (t) => {
  const root = tempDir(t);
  const outside = tempDir(t, 'icolink-b16-link-');
  const { base, json, core } = await boot(t, root);
  const run = core.store.createRun({
    prompt: '导出目录测试',
    mode: 'lead',
    harnessIds: ['h1'],
    cwd: root,
    permission: { mode: 'workspace' },
  });
  core.store.updateRun(run.id, { state: 'COMPLETED', outcome: 'ok' });

  // 第一次导出时目录通常还不存在：要求它先存在等于让默认目录永远不可用。
  const fresh = path.join(root, 'reports', '2026');
  assert.equal(fs.existsSync(fresh), false);
  const created = await post(base, `/api/runs/${run.id}/export`, json, {
    include: ['report'],
    dir: fresh,
  });
  assert.equal(created.status, 201);
  assert.equal(fs.statSync(fresh).isDirectory(), true);

  // 但「不存在」不等于「可以随便建」：根外的路径仍然 403，且不能被创建。
  const outsideNew = path.join(outside, 'nope');
  const refused = await post(base, `/api/runs/${run.id}/export`, json, {
    include: ['report'],
    dir: outsideNew,
  });
  assert.equal(refused.status, 403);
  assert.equal(fs.existsSync(outsideNew), false, '被拒的导出不能留下目录');

  // 指向根外的链接目录：lstat 就拦下来，不去跟随。
  const link = path.join(root, 'link-out');
  let linked = true;
  try {
    fs.symlinkSync(outside, link, 'junction');
  } catch {
    linked = false;
  }
  if (linked) {
    const viaLink = await post(base, `/api/runs/${run.id}/export`, json, {
      include: ['report'],
      dir: path.join(link, 'deep'),
    });
    assert.equal(viaLink.status, 403);
    assert.equal(fs.existsSync(path.join(outside, 'deep')), false);
  }

  // 但根内的链接祖先要放行：数据目录被 junction 挪到别的盘是常见做法，
  // 一律拒绝会让这些用户永远导不出东西。判定依据是真实路径，不是「有没有链接」。
  const insideTarget = path.join(root, 'inside-target');
  fs.mkdirSync(insideTarget);
  const insideLink = path.join(root, 'link-in');
  let insideLinked = true;
  try {
    fs.symlinkSync(insideTarget, insideLink, 'junction');
  } catch {
    insideLinked = false;
  }
  if (insideLinked) {
    const viaInside = await post(base, `/api/runs/${run.id}/export`, json, {
      include: ['report'],
      dir: path.join(insideLink, 'out'),
    });
    assert.equal(viaInside.status, 201);
    assert.equal(fs.existsSync(path.join(insideTarget, 'out')), true);
  }
});

test('B16 统计只返回计数，项目导出带项目清单', async (t) => {
  const root = tempDir(t);
  const { base, auth, json, core } = await boot(t, root);
  const project = core.projects.create(
    { name: '统计项目', cwd: root, allowedRoots: [root] },
    {
      globalRoots: [root],
    },
  ).project;
  const run = core.store.createRun({
    prompt: '这段指令不该出现在统计里',
    mode: 'lead',
    harnessIds: ['h1'],
    cwd: root,
    projectId: project.id,
    permission: { mode: 'workspace' },
    graph: { tasks: [{ id: 'task-001', title: '任务标题', status: 'COMPLETED', assignedHarness: 'h1' }] },
  });
  core.store.updateRun(run.id, { state: 'COMPLETED', outcome: 'ok' });

  const statsRes = await fetch(`${base}/api/stats?days=0&projectId=${project.id}`, { headers: auth });
  assert.equal(statsRes.status, 200);
  const { stats } = await statsRes.json();
  assert.equal(stats.insufficient, false);
  assert.equal(stats.overall.runs.total, 1);
  assert.equal(JSON.stringify(stats).includes('这段指令不该出现在统计里'), false);

  const exported = await post(base, `/api/projects/${project.id}/export`, json, { include: ['json'] });
  assert.equal(exported.status, 201);
  const body = await exported.json();
  assert.equal(body.manifest.kind, 'project');
  assert.ok(fs.existsSync(body.path));
});

test('B16 审计路由拆分后仍走统一入口', async (t) => {
  const root = tempDir(t);
  const { base, auth } = await boot(t, root);

  // 没有审计目录时给空页而不是 404：界面要能区分「还没有记录」与「加载失败」。
  const list = await fetch(`${base}/api/audit`, { headers: auth });
  assert.equal(list.status, 200);
  const payload = await list.json();
  assert.deepEqual(payload.records, []);
  assert.equal(payload.truncated, false);

  const status = await fetch(`${base}/api/audit/status`, { headers: auth });
  assert.equal(status.status, 200);
  const summary = await status.json();
  assert.equal(typeof summary.files, 'number');
  assert.equal(typeof summary.writable, 'boolean');

  // 路由搬出 handle 之后，令牌校验仍必须在分发之前生效。
  assert.equal((await fetch(`${base}/api/audit`)).status, 401);
  assert.equal((await fetch(`${base}/api/audit/status`)).status, 401);
});

test('B16 运行导出路由拆分后仍先校验令牌与运行', async (t) => {
  const root = tempDir(t);
  const { base, json } = await boot(t, root);

  // 不存在的运行：400/404 之前必须先过令牌；这里验证「有令牌 → 404」。
  const missing = await post(base, '/api/runs/run_abcdef/export', json, { include: ['report'] });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, 'run_missing');

  // 无令牌：不能因为路由搬出 handle 就绕过统一鉴权。
  const anonymous = await fetch(`${base}/api/runs/run_abcdef/export`, { method: 'POST' });
  assert.equal(anonymous.status, 401);
});

test('B16 触发器与恢复路由拆分后仍先校验令牌', async (t) => {
  const root = tempDir(t);
  const { base, auth } = await boot(t, root);

  // 无令牌一律 401：路由搬出 handle 不能绕过统一鉴权。
  assert.equal((await fetch(`${base}/api/triggers`)).status, 401);
  assert.equal((await fetch(`${base}/api/recovery`)).status, 401);

  // 恢复读取在没有 recovery 组件时给空页，而不是 500。
  const recovery = await fetch(`${base}/api/recovery`, { headers: auth });
  assert.equal(recovery.status, 200);
  const payload = await recovery.json();
  assert.deepEqual(payload.entries, []);
  assert.equal(payload.degraded, '');
});

test('B16 设置与 Harness 路由拆分后仍先校验令牌', async (t) => {
  const root = tempDir(t);
  const { base } = await boot(t, root);

  const probes = [
    ['PATCH', '/api/settings'],
    ['PATCH', '/api/secrets'],
    ['POST', '/api/harnesses'],
    ['GET', '/api/harnesses/example/capabilities'],
    ['POST', '/api/detect'],
  ];
  for (const [method, url] of probes) {
    const response = await fetch(`${base}${url}`, { method });
    assert.equal(response.status, 401, `${method} ${url} 应先要求令牌`);
  }
});

test('B16 产物与材料路由拆分后仍先校验令牌', async (t) => {
  const root = tempDir(t);
  const { base } = await boot(t, root);

  const probes = [
    '/api/artifacts',
    '/api/artifacts/art_0123456789abcdef',
    '/api/artifacts/art_0123456789abcdef/preview',
    '/api/runs/run_abcdef/steps/step1/output',
    '/api/runs/run_abcdef/materials/M1/text',
    '/api/runs/run_abcdef/materials/M1/raw',
  ];
  for (const url of probes) {
    assert.equal((await fetch(`${base}${url}`)).status, 401, `${url} 应先要求令牌`);
  }
});
