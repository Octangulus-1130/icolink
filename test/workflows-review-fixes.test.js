/* 批次 C ECC 复审阻断项回归测试：
 * 1) 撤销共享对 trial 生效（路由取消 + spawn 前复查撤销）
 * 2) CLI workflows run 写 C-03 溯源
 * 3) trial 活跃子运行也阻止并发重跑
 * 4) 版本历史/工作流文件硬预算 + 超限抢救保留当前模板
 * 5) 多版本导出 > 256KB 仍可导入且超限安全失败
 * 6) trial 不占正式运行保留配额/加载窗口
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { Orchestrator } from '../src/orchestrator.js';
import { ProjectStore } from '../src/projects.js';
import { ProjectShareStore } from '../src/projects/shares.js';
import { WorkflowStore, WORKFLOW_IMPORT_MAX_BODY_BYTES } from '../src/workflows/store.js';
import { normalizeTemplate, WORKFLOW_LIMITS } from '../src/workflows/schema.js';
import { readJsonBody, MAX_BODY } from '../src/http/body.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HARNESSES = ['workbuddy', 'dsh'];

function tempDir(t, prefix = 'icolink-crev-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function projectPair(t) {
  const base = tempDir(t, 'icolink-crev-share-');
  const alpha = path.join(base, 'alpha');
  const beta = path.join(base, 'beta');
  fs.mkdirSync(path.join(alpha, 'shared'), { recursive: true });
  fs.mkdirSync(beta, { recursive: true });
  fs.writeFileSync(path.join(alpha, 'shared', 'report.md'), '# report\n数据');
  fs.writeFileSync(path.join(beta, 'work.txt'), '目标项目');
  const globalRoots = [alpha, beta];
  const projects = new ProjectStore(path.join(base, 'projects.json'), { globalRoots: () => globalRoots });
  const a = projects.create({ name: 'A', cwd: alpha, allowedRoots: [alpha] }, { globalRoots });
  const b = projects.create({ name: 'B', cwd: beta, allowedRoots: [beta] }, { globalRoots });
  const shares = new ProjectShareStore(path.join(base, 'shares.json'), {
    projects,
    globalRoots: () => globalRoots,
  });
  return { base, alpha, beta, projects, shares, aId: a.project.id, bId: b.project.id };
}

function harnessOf(id = 'a') {
  return { id, name: id, monogram: id.toUpperCase(), detected: true, timeoutMs: 60_000 };
}

function fakeExecute(seen) {
  return async (options) => {
    seen?.push(options);
    return {
      state: 'COMPLETED',
      reason: 'ok',
      output: '好了',
      exitCode: 0,
      durationMs: 3,
      error: '',
      truncated: false,
      stdinMode: true,
    };
  };
}

test('复审1a：撤销跨项目共享时正在运行的 trial 也会被取消', async (t) => {
  const { shares, projects, aId, bId, beta } = projectPair(t);
  const share = shares.create({ fromProjectId: aId, toProjectId: bId, paths: ['shared/report.md'] });
  const store = new Store(path.join(tempDir(t, 'icolink-crev-revoke-'), 'sessions.json'));
  const run = store.createRun({
    prompt: 'trial 跨项目',
    mode: 'broadcast',
    cwd: beta,
    harnessIds: ['a'],
    projectId: bId,
    kind: 'trial',
    crossProject: [
      {
        shareId: share.id,
        fromProjectId: aId,
        toProjectId: bId,
        paths: share.paths,
        mode: 'read',
      },
    ],
  });
  store.updateRun(run.id, { state: 'RUNNING' });
  // 默认正式列表确实看不到 trial（证明修复不能只靠默认 list）。
  assert.equal(
    store.list(500).some((item) => item.id === run.id),
    false,
  );

  const canceled = [];
  const core = {
    store,
    projects,
    projectShares: shares,
    orchestrator: {
      cancel: (id) => {
        canceled.push(id);
        return store.get(id);
      },
    },
    audit: { append: () => {} },
    config: {
      settings: { workspaceRoots: [projects.get(aId).cwd, beta] },
      listHarnessesAsync: async () => [],
      mergeHarnesses: () => [],
    },
  };
  const token = 'review-share-token';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const res = await fetch(`http://127.0.0.1:${server.port}/api/shares/${share.id}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.canceledRuns, [run.id]);
  assert.deepEqual(canceled, [run.id]);
  assert.equal(shares.get(share.id), null);
});

test('复审1b：trial 运行期间共享被撤销，spawn 前复查失败关闭', async (t) => {
  const { shares, projects, aId, bId, alpha, beta } = projectPair(t);
  const share = shares.create({ fromProjectId: aId, toProjectId: bId, paths: ['shared'] });
  const store = new Store(path.join(tempDir(t, 'icolink-crev-toctou-'), 'sessions.json'));
  const dep = store.createRun({
    prompt: '上游',
    mode: 'broadcast',
    cwd: alpha,
    harnessIds: ['a'],
    projectId: aId,
  });
  store.updateRun(dep.id, { state: 'RUNNING' });
  const seen = [];
  const orchestrator = new Orchestrator({
    store,
    projects,
    projectShares: shares,
    config: {
      settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: [alpha, beta] },
      findHarness: (id) => (id === 'a' ? harnessOf('a') : null),
      runtimeSecrets: () => ({}),
    },
    board: null,
    execute: fakeExecute(seen),
  });
  const started = await orchestrator.start({
    prompt: 'trial 共享读取',
    harnessIds: ['a'],
    mode: 'broadcast',
    projectId: bId,
    cwd: beta,
    kind: 'trial',
    imports: [share.id],
    dependsOnRuns: [dep.id],
  });
  assert.equal(started.kind, 'trial');
  // 不经过 HTTP 取消路径直接撤销授权，模拟另一进程/窗口撤销后 trial 继续跑。
  shares.revoke(share.id);
  store.finishRun(dep.id, 'COMPLETED', '上游完成');
  let run = null;
  for (let index = 0; index < 500; index += 1) {
    run = store.get(started.id);
    if (run && ['COMPLETED', 'FAILED', 'CANCELLED'].includes(run.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(run?.kind, 'trial');
  assert.equal(seen.length, 0, '授权撤销后不能 spawn 真实 Harness');
  assert.notEqual(run?.state, 'COMPLETED');
  const step = (run?.steps || [])[0] || {};
  const text = `${run?.note || ''} ${step.error || ''} ${step.reason || ''}`;
  assert.match(text, /撤销|共享授权|cross_project_revoked/);
});

test('复审2：CLI workflows run 写入完整 workflowId/version/fingerprint/快照溯源', (t) => {
  const dataDir = tempDir(t, 'icolink-crev-cli-data-');
  const wsRoot = path.join(ROOT, '.tmp-test');
  fs.mkdirSync(wsRoot, { recursive: true });
  const ws = fs.realpathSync.native(fs.mkdtempSync(path.join(wsRoot, 'crev-cli-')));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const script = path.join(dataDir, 'fake-harness.mjs');
  fs.writeFileSync(
    script,
    'if (process.argv.includes("--version")) { console.log("1.0.0"); process.exit(0); }\n' +
      'let input = ""; process.stdin.on("data", (d) => { input += d; });\n' +
      'process.stdin.on("end", () => { console.log("fake-ok"); });\n',
  );
  fs.writeFileSync(
    path.join(dataDir, 'config.json'),
    JSON.stringify({
      version: 1,
      settings: { workspaceRoots: [ws], maxConcurrent: 2, defaultTimeoutMs: 10_000 },
      secrets: {},
      custom: [
        {
          id: 'custom_fake',
          name: 'Fake',
          command: process.execPath,
          args: [script],
          versionArgs: [script, '--version'],
          promptTransport: 'stdin',
          timeoutMs: 10_000,
        },
      ],
      overrides: {},
    }),
  );
  const templateFile = path.join(dataDir, 'template.json');
  fs.writeFileSync(
    templateFile,
    JSON.stringify({
      name: 'CLI 溯源模板',
      description: 'CLI run provenance',
      defaults: { harnesses: ['custom_fake'] },
      promptTemplate: '做点事',
      graph: { tasks: [{ id: 'a', kind: 'agent', title: 'A', description: '做 A' }] },
    }),
  );
  const env = { ...process.env, ICOLINK_HOME: dataDir, CONDUCTOR_HOME: dataDir };
  const runCli = (args) =>
    spawnSync(process.execPath, [path.join(ROOT, 'bin', 'icolink.js'), ...args], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
      timeout: 60_000,
    });
  const imported = runCli(['workflows', 'import', templateFile]);
  assert.equal(imported.status, 0, `${imported.stdout}\n${imported.stderr}`);
  const storeFile = path.join(dataDir, 'workflows.json');
  const saved = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
  const template = saved.workflows[0];
  assert.ok(template?.id);
  // Phase 1 确认门：无 --confirm 只生成草稿（退出码 2），带 --confirm 才运行。
  const noConfirm = runCli(['workflows', 'run', template.id, '--cwd', ws]);
  assert.equal(noConfirm.status, 2, `${noConfirm.stdout}\n${noConfirm.stderr}`);
  assert.match(noConfirm.stdout, /尚未运行|草稿/);
  const ran = runCli(['workflows', 'run', template.id, '--cwd', ws, '--confirm']);
  assert.equal(ran.status, 0, `${ran.stdout}\n${ran.stderr}`);
  assert.match(ran.stdout + ran.stderr, /COMPLETED/);
  const runsDir = path.join(dataDir, 'runs');
  const files = fs.readdirSync(runsDir).filter((name) => name.endsWith('.json'));
  assert.equal(files.length, 1);
  const record = JSON.parse(fs.readFileSync(path.join(runsDir, files[0]), 'utf8'));
  assert.equal(record.workflowId, template.id, 'CLI 运行必须记录 workflowId');
  assert.equal(record.workflowName, template.name);
  assert.equal(record.workflowVersion, template.version);
  assert.match(record.workflowFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(record.workflow?.id, template.id);
  assert.equal(record.workflowSnapshot?.name, template.name);
  assert.equal(record.workflowSnapshot?.version, template.version);
  assert.equal(record.kind, 'run');
});

test('复审3：trial 活跃子运行也阻止同一父运行的并发重跑（409）', async (t) => {
  const dir = tempDir(t, 'icolink-crev-rerun-');
  const store = new Store(path.join(dir, 'sessions.json'));
  const parent = store.createRun({
    prompt: 'trial 父运行',
    mode: 'lead',
    harnessIds: ['a'],
    cwd: dir,
    kind: 'trial',
  });
  store.updateRun(parent.id, {
    state: 'COMPLETED',
    outcome: 'ok',
    graph: {
      tasks: [
        {
          id: 't1',
          title: 'T1',
          description: '做',
          status: 'COMPLETED',
          assignedHarness: 'a',
          dependencies: [],
        },
      ],
    },
  });
  const child = store.createRun({
    prompt: 'trial 重跑子运行',
    mode: 'lead',
    harnessIds: ['a'],
    cwd: dir,
    kind: 'trial',
    parentRunId: parent.id,
  });
  store.updateRun(child.id, { state: 'RUNNING' });
  assert.equal(
    store.list(500).some((item) => item.id === child.id),
    false,
    '默认列表不含 trial 子运行',
  );
  const orchestrator = new Orchestrator({
    store,
    config: {
      settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: [dir] },
      findHarness: () => harnessOf('a'),
      runtimeSecrets: () => ({}),
    },
    board: null,
    execute: fakeExecute(),
  });
  await assert.rejects(
    () => orchestrator.rerunTask(parent.id, 't1'),
    (error) => error?.status === 409 && error?.code === 'rerun_in_progress',
    '正在运行的 trial 子运行必须被重跑闸门看见',
  );
});

function bigTemplate(index, taskLength = 4000, taskCount = 32) {
  const tasks = Array.from({ length: taskCount }, (_, i) => ({
    id: `t${i + 1}`,
    kind: 'agent',
    title: `任务 ${i + 1}`,
    description: `${index}-${i}-` + 'x'.repeat(taskLength),
    expectedOutput: [`out-${i + 1}.md`],
  }));
  return {
    name: `大模板 ${index}`,
    description: '历史体积测试',
    defaults: { harnesses: ['workbuddy'] },
    promptTemplate: '执行大流程',
    graph: { tasks },
  };
}

test('复审4：版本历史超总预算时裁剪最旧历史，保留全部当前模板且不触发清空', (t) => {
  const dir = tempDir(t, 'icolink-crev-budget-');
  const file = path.join(dir, 'workflows.json');
  const store = new WorkflowStore(file);
  const created = [];
  for (let index = 0; index < 3; index += 1) {
    const result = store.create(bigTemplate(index), { harnessIds: HARNESSES });
    assert.equal(result.ok, true, result.error);
    created.push(result.workflow.id);
  }
  for (let round = 0; round < 19; round += 1) {
    for (const [index, id] of created.entries()) {
      const result = store.update(id, { name: `大模板 ${index} v${round + 2}` }, { harnessIds: HARNESSES });
      assert.equal(result.ok, true, result.error);
    }
  }
  const size = fs.statSync(file).size;
  assert.ok(size <= WORKFLOW_LIMITS.maxFileBytes, `worflows.json 超预算：${size}`);
  assert.equal(store.list().length, 3, '当前模板一个都不能少');
  const totalHistory = created.reduce((sum, id) => sum + store.historyOf(id).length, 0);
  assert.ok(totalHistory < 60 && totalHistory >= 3, `历史应被预算裁剪，实际条目 ${totalHistory}`);
  for (const [index, id] of created.entries()) {
    assert.ok(store.get(id), `模板 ${index} 被清空了`);
    assert.equal(store.get(id).version, 20);
    const history = store.historyOf(id);
    assert.ok(history.length <= 20 && history.length > 0);
    assert.equal(history.at(-1).version, 20, '最新版本快照要保留');
  }
  const reloaded = new WorkflowStore(file);
  const loaded = reloaded.load();
  assert.equal(loaded.workflows.length, 3, '重启加载仍是完整模板库');
  for (const id of created) assert.ok(reloaded.get(id));
  assert.equal(loaded.blocked, false);
});

test('复审4b：旧文件本身已超 8MB 时抢救当前模板并裁剪历史，不整体清空', (t) => {
  const dir = tempDir(t, 'icolink-crev-salvage-');
  const file = path.join(dir, 'workflows.json');
  const template = normalizeTemplate(
    {
      name: '可抢救模板',
      description: '保留当前模板',
      defaults: { harnesses: ['workbuddy'] },
      graph: { tasks: [{ id: 'a', kind: 'agent', title: 'A', description: '做 A' }] },
    },
    { id: 'wf_salvage01', version: 2 },
  );
  // 人为造一份 >8MB 的旧格式文件：当前模板正常，历史里塞一个超大快照。
  const hugeSnapshot = { ...template, version: 1, description: 'y'.repeat(9 * 1024 * 1024) };
  const raw = {
    version: 1,
    workflows: [template],
    history: {
      wf_salvage01: [
        { version: 1, createdAt: template.createdAt, updatedAt: template.createdAt, snapshot: hugeSnapshot },
        {
          version: 2,
          createdAt: template.createdAt,
          updatedAt: template.updatedAt,
          snapshot: template,
        },
      ],
    },
  };
  fs.writeFileSync(file, JSON.stringify(raw));
  assert.ok(fs.statSync(file).size > WORKFLOW_LIMITS.maxFileBytes);
  const store = new WorkflowStore(file);
  const loaded = store.load();
  assert.equal(loaded.workflows.length, 1, '超限旧文件不能按空表启动');
  assert.equal(loaded.repaired, true);
  const templateAfter = store.get('wf_salvage01');
  assert.ok(templateAfter);
  assert.equal(templateAfter.name, '可抢救模板');
  assert.equal(templateAfter.version, 2);
  assert.ok(fs.statSync(file).size <= WORKFLOW_LIMITS.maxFileBytes, '抢救后写回的文件要满足预算');
  const backups = fs.readdirSync(dir).filter((name) => name.includes('.oversized-'));
  assert.equal(backups.length, 1, '原超大文件应留副本备份');
  const reloaded = new WorkflowStore(file);
  assert.ok(reloaded.get('wf_salvage01'), '再次加载仍能读到当前模板');
});

function fakeWorkflowCore(t) {
  const dir = tempDir(t, 'icolink-crev-http-');
  const store = new WorkflowStore(path.join(dir, 'workflows.json'));
  return {
    dir,
    store,
    core: {
      workflows: store,
      config: {
        settings: { workspaceRoots: [dir], budget: {} },
        mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id } })),
        listHarnessesAsync: async () => [],
      },
      projects: { get: () => null, rootsFor: () => [dir], list: () => [] },
      store: { get: () => null, list: () => [], storage: { readRun: () => null } },
      orchestrator: { start: async () => ({ id: 'run_unused1', state: 'RUNNING' }) },
    },
  };
}

test('复审5：多版本大模板导出超过 256KB 仍可 HTTP 导入，超限安全报错', async (t) => {
  const { core, store } = fakeWorkflowCore(t);
  const created = store.create(bigTemplate(1, 3000, 16), { harnessIds: HARNESSES });
  assert.equal(created.ok, true, created.error);
  const id = created.workflow.id;
  for (let round = 0; round < 10; round += 1) {
    const updated = store.update(id, { name: `大模板 1 v${round + 2}` }, { harnessIds: HARNESSES });
    assert.equal(updated.ok, true, updated.error);
  }
  assert.equal(store.historyOf(id).length, 11);
  const token = 'review-import-token';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const auth = { Authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  const exported = await fetch(`${base}/api/workflows/${id}/export`, { headers: auth });
  assert.equal(exported.status, 200);
  const document = await exported.json();
  const serialized = JSON.stringify(document);
  assert.ok(serialized.length > MAX_BODY, `测试样例导出体应大于默认 256KB，实际 ${serialized.length}`);
  assert.equal(document.history.length, 11, '正常体积内导出保留全部历史');
  assert.ok(serialized.length < WORKFLOW_IMPORT_MAX_BODY_BYTES);

  const imported = await fetch(`${base}/api/workflows/import`, {
    method: 'POST',
    headers: auth,
    body: serialized,
  });
  assert.equal(imported.status, 201, await imported.clone().text());
  const importedBody = await imported.json();
  assert.equal(importedBody.renamed, true);
  assert.equal(importedBody.workflow.name, document.workflow.name);
  assert.equal(importedBody.workflow.graph.tasks.length, 16);
  const importedHistory = store.historyOf(importedBody.workflow.id);
  assert.equal(importedHistory.length, 11, '导入要保留多版本历史');
  assert.equal(importedHistory.at(-1).version, 11);

  // 超上限导入安全 413，现有库不被破坏。
  const before = store.list().length;
  const oversizedBody = JSON.stringify({
    workflow: { name: '超限导入' },
    padding: 'z'.repeat(WORKFLOW_IMPORT_MAX_BODY_BYTES + 4096),
  });
  const tooLarge = await fetch(`${base}/api/workflows/import`, {
    method: 'POST',
    headers: auth,
    body: oversizedBody,
  });
  assert.equal(tooLarge.status, 413);
  assert.equal(store.list().length, before);

  // 默认 HTTP body 上限保持不变；readJsonBody 可显式传更小/更大的有界上限。
  await assert.rejects(
    () => readJsonBody(Readable.from([Buffer.alloc(MAX_BODY + 1, 0x78)])),
    (error) => error?.status === 413,
  );
  const accepted = await readJsonBody(Readable.from([Buffer.from('{"ok":true}')]), {
    maxBytes: MAX_BODY * 2,
  });
  assert.deepEqual(accepted, { ok: true });
  await assert.rejects(
    () => readJsonBody(Readable.from([Buffer.from('{"ok":true}')]), { maxBytes: 4 }),
    (error) => error?.status === 413,
  );
});

test('复审6：trial 不占正式运行保留/加载配额，不淘汰正式记录', (t) => {
  const dir = tempDir(t, 'icolink-crev-retention-');
  const file = path.join(dir, 'sessions.json');
  const store = new Store(file, { maxRuns: 4 });
  const formal = [];
  for (let index = 0; index < 4; index += 1) {
    const run = store.createRun({
      prompt: `正式 ${index + 1}`,
      mode: 'lead',
      harnessIds: ['workbuddy'],
      cwd: dir,
    });
    store.updateRun(run.id, { state: 'COMPLETED', outcome: 'ok' });
    // 让正式记录比 trial 更旧，复现「trial 多了把正式挤掉」。
    run.createdAt = new Date(Date.now() - (100 + index) * 1000).toISOString();
    formal.push(run.id);
  }
  const trials = [];
  for (let index = 0; index < 5; index += 1) {
    const run = store.createRun({
      prompt: `试运行 ${index + 1}`,
      mode: 'lead',
      harnessIds: ['workbuddy'],
      cwd: dir,
      kind: 'trial',
    });
    store.updateRun(run.id, { state: 'COMPLETED', outcome: 'ok' });
    run.createdAt = new Date(Date.now() + index * 1000).toISOString();
    trials.push(run.id);
  }
  store.persist();

  for (const id of formal) {
    assert.ok(fs.existsSync(store.recordPath(id)), `正式运行文件被 trial 淘汰了：${id}`);
    assert.ok(store.get(id), `内存里的正式运行不能丢：${id}`);
  }
  assert.equal(store.list(20).length, 4, '正式列表仍是完整 4 条');
  const trialFiles = trials.filter((id) => fs.existsSync(store.recordPath(id))).length;
  assert.equal(trialFiles, 4, 'trial 使用自己的 4 条独立额度，不挤占正式');

  const reloaded = new Store(file, { maxRuns: 4 });
  assert.equal(reloaded.list(20).length, 4, '重启加载不被 trial 挤掉');
  for (const id of formal) assert.ok(reloaded.get(id));
  const history = reloaded.historyRuns();
  const formalHistory = history.runs.filter((run) => run.kind !== 'trial');
  assert.equal(formalHistory.length, 4, '历史读取/统计正式名额不被 trial 挤掉');
});

test('复审残余：模板控制字符全部清除，工作流统计名称取最新运行', async () => {
  const { normalizeTemplate: normalize } = await import('../src/workflows/schema.js');
  const template = normalize({
    name: '控制字符\u0000\u0001\u0007测试',
    description: 'a\u0000b\u0001c',
    defaults: { harnesses: ['workbuddy'] },
    graph: { tasks: [{ id: 'a', kind: 'agent', title: 'A', description: '做 A' }] },
  });
  assert.equal(template.description, 'abc');
  assert.equal(template.name.includes('\u0000'), false);
  const { buildStats } = await import('../src/stats.js');
  const stats = buildStats(
    [
      {
        id: 'run_name_old',
        workflowId: 'wf_name1234',
        workflowName: '旧名字',
        workflowVersion: 1,
        state: 'COMPLETED',
        createdAt: '2026-12-01T00:00:00.000Z',
        graph: { tasks: [] },
        steps: [],
        budget: {},
      },
      {
        id: 'run_name_new',
        workflowId: 'wf_name1234',
        workflowName: '新名字',
        workflowVersion: 1,
        state: 'COMPLETED',
        createdAt: '2026-12-02T00:00:00.000Z',
        graph: { tasks: [] },
        steps: [],
        budget: {},
      },
    ],
    { days: 0, now: Date.parse('2026-12-08T00:00:00.000Z') },
  );
  const row = stats.byWorkflow.find((item) => item.workflowId === 'wf_name1234');
  assert.equal(row.workflowName, '新名字');
});
