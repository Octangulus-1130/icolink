import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { runTool } from '../src/mcp-tools.js';
import { defaultMcpClient } from '../src/mcp-permissions.js';
import { Store } from '../src/store.js';
import { DraftStore, ThreadStore } from '../src/drafts/store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'icolink.js');

function setupCli(t) {
  const dataDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-cli-p2-')));
  const ws = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-cli-p2-ws-')));
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    fs.rmSync(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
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
  const env = { ...process.env, ICOLINK_HOME: dataDir, CONDUCTOR_HOME: dataDir };
  const cli = (args) =>
    spawnSync(process.execPath, [BIN, ...args], { cwd: ROOT, env, encoding: 'utf8', timeout: 60_000 });
  return { dataDir, ws, cli };
}

test('CLI drafts apply/versions/undo/patch 与 HTTP 共用校验，--json 纯 JSON、无运行', (t) => {
  const { dataDir, ws, cli } = setupCli(t);
  const planned = cli(['threads', 'new', '写一个简短说明', '--with', 'custom_fake', '--cwd', ws, '--json']);
  assert.equal(planned.status, 0, planned.stderr);
  const created = JSON.parse(planned.stdout);
  const id = created.draft.id;
  assert.equal(created.draft.revision, 1);

  // 预览自然语言改图：不改 revision
  const preview = cli([
    'drafts',
    'apply',
    id,
    '--revision',
    '1',
    '--instruction',
    '加一步独立复核',
    '--json',
  ]);
  assert.equal(preview.status, 0, preview.stderr);
  const previewBody = JSON.parse(preview.stdout);
  assert.equal(previewBody.ok, true);
  assert.equal(previewBody.applied, false);
  assert.equal(previewBody.ops[0].op, 'addReview');
  const gotPreview = JSON.parse(cli(['drafts', 'get', id, '--json']).stdout);
  assert.equal(gotPreview.draft.revision, 1);

  // 应用
  const applied = cli([
    'drafts',
    'apply',
    id,
    '--revision',
    '1',
    '--instruction',
    '加一步独立复核',
    '--mode',
    'apply',
    '--request-id',
    'cli-req-0001',
    '--json',
  ]);
  assert.equal(applied.status, 0, applied.stderr);
  const appliedBody = JSON.parse(applied.stdout);
  assert.equal(appliedBody.applied, true);
  assert.equal(appliedBody.revision, 2);
  assert.equal(appliedBody.impact.risk, 'low');

  // 版本列表与指定版本查看
  const versions = JSON.parse(cli(['drafts', 'versions', id, '--json']).stdout);
  assert.equal(versions.currentRevision, 2);
  assert.ok(versions.items.some((i) => i.revision === 1));
  assert.ok(versions.items.some((i) => i.revision === 2 && i.current));
  const v1 = JSON.parse(cli(['drafts', 'versions', id, '--rev', '1', '--json']).stdout);
  assert.equal(v1.revision, 1);
  assert.equal(v1.draft.graph.tasks[0].reviewer, null);

  // PATCH via --file
  const patchFile = path.join(dataDir, 'patch.json');
  fs.writeFileSync(patchFile, JSON.stringify({ title: 'CLI 改名' }));
  const patched = cli(['drafts', 'patch', id, '--revision', '2', '--file', patchFile, '--json']);
  assert.equal(patched.status, 0, patched.stderr);
  const patchedBody = JSON.parse(patched.stdout);
  assert.equal(patchedBody.draft.revision, 3);
  assert.equal(patchedBody.draft.title, 'CLI 改名');

  // 撤销到 v1 → 新 v4
  const undo = cli(['drafts', 'undo', id, '--revision', '3', '--to', '1', '--json']);
  assert.equal(undo.status, 0, undo.stderr);
  const undoBody = JSON.parse(undo.stdout);
  assert.equal(undoBody.revision, 4);
  assert.equal(undoBody.restoredFrom, 1);
  assert.equal(undoBody.draft.graph.tasks[0].reviewer, null);

  // 旧 revision 返回非零且错误码可读
  const stale = cli(['drafts', 'patch', id, '--revision', '1', '--file', patchFile, '--json']);
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /刷新|draft_stale|已在别处更新/);

  // 全程没有启动运行
  const runsDir = path.join(dataDir, 'runs');
  assert.equal(
    fs.existsSync(runsDir) ? fs.readdirSync(runsDir).filter((n) => n.endsWith('.json')).length : 0,
    0,
    'CLI 改图/撤销不启动运行',
  );
});

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-mcp-p2-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function makeCore(t) {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const drafts = new DraftStore(path.join(dir, 'drafts.json'));
  drafts.load();
  const threads = new ThreadStore(path.join(dir, 'threads.json'));
  threads.load();
  const started = [];
  const core = {
    dir,
    store,
    drafts,
    threads,
    audit: { append: () => {} },
    config: {
      settings: {
        workspaceRoots: [dir],
        budget: { policy: 'stop', limits: {} },
        planner: { llm: { enabled: 'off' } },
      },
      mergeHarnesses: () =>
        ['alpha', 'beta', 'gamma'].map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnesses: () => ['alpha', 'beta', 'gamma'].map((id) => ({ id, name: id, detected: true })),
      listHarnessesAsync: async () =>
        ['alpha', 'beta', 'gamma'].map((id) => ({ id, name: id, detected: true })),
      findHarness: (id) =>
        ['alpha', 'beta', 'gamma'].includes(id) ? { id, name: id, detected: true } : null,
      capabilityProfiles: () => ({}),
    },
    projects: { get: () => null, rootsFor: () => [dir], list: () => [] },
    orchestrator: {
      start: async (input) => {
        started.push(input);
        throw new Error('MCP phase2 test 不应启动运行');
      },
    },
  };
  return { core, dir, store, drafts, threads, started };
}

function profileFor(overrides = {}) {
  const base = defaultMcpClient();
  return {
    ...base,
    id: 'work',
    implicit: false,
    requireConfirm: false,
    ...overrides,
    allow: { harnesses: '*', projects: '*', modes: '*', ...(overrides.allow || {}) },
    actions: { read: true, dispatch: true, cancel: true, budget: true, ...(overrides.actions || {}) },
  };
}

const textOf = (result) => result.content.map((item) => item.text).join('\n');

test('MCP 草稿工具 Phase2：draft_apply_patch(instruction)/draft_patch/draft_versions/draft_undo 与权限', async (t) => {
  const { core, drafts, started } = makeCore(t);
  const profile = profileFor();
  const created = JSON.parse(
    textOf(
      await runTool(
        core,
        'icolink_threads_create',
        { prompt: '实现登录页', harnesses: ['alpha'], cwd: core.dir },
        { profile },
      ),
    ),
  );
  const draftId = created.draft.id;
  const nodeId = created.draft.graph.tasks[0].id;
  assert.equal(drafts.get(draftId).revision, 1);

  // 自然语言 preview / apply
  const preview = await runTool(
    core,
    'icolink_draft_apply_patch',
    { draftId, baseRevision: 1, instruction: '把执行者换成 beta' },
    { profile },
  );
  assert.equal(preview.isError, undefined, textOf(preview));
  const previewBody = JSON.parse(textOf(preview));
  assert.equal(previewBody.ok, true);
  assert.equal(previewBody.applied, false);
  assert.equal(drafts.get(draftId).revision, 1);

  const applied = await runTool(
    core,
    'icolink_draft_apply_patch',
    { draftId, baseRevision: 1, mode: 'apply', instruction: '把执行者换成 beta', requestId: 'mcp-req-0001' },
    { profile },
  );
  assert.equal(applied.isError, undefined, textOf(applied));
  const appliedBody = JSON.parse(textOf(applied));
  assert.equal(appliedBody.applied, true);
  assert.equal(appliedBody.revision, 2);
  assert.equal(appliedBody.draft.graph.tasks.find((n) => n.id === nodeId).assignedHarness, 'beta');
  assert.equal(started.length, 0);

  // 结构化 PATCH
  const patched = await runTool(
    core,
    'icolink_draft_patch',
    { draftId, baseRevision: 2, title: 'MCP 改名', prompt: '新的需求描述' },
    { profile },
  );
  assert.equal(patched.isError, undefined, textOf(patched));
  const patchedBody = JSON.parse(textOf(patched));
  assert.equal(patchedBody.draft.revision, 3);
  assert.equal(patchedBody.draft.title, 'MCP 改名');
  assert.equal(patchedBody.draft.prompt, '新的需求描述');

  // 版本读取
  const versions = await runTool(core, 'icolink_draft_versions', { draftId }, { profile });
  assert.equal(versions.isError, undefined, textOf(versions));
  const versionsBody = JSON.parse(textOf(versions));
  assert.equal(versionsBody.currentRevision, 3);
  const v1 = await runTool(core, 'icolink_draft_versions', { draftId, revision: 1 }, { profile });
  assert.equal(v1.isError, undefined, textOf(v1));
  assert.equal(JSON.parse(textOf(v1)).revision, 1);

  // 撤销 → 新 v4
  const undone = await runTool(
    core,
    'icolink_draft_undo',
    { draftId, baseRevision: 3, toRevision: 1 },
    { profile },
  );
  assert.equal(undone.isError, undefined, textOf(undone));
  const undoneBody = JSON.parse(textOf(undone));
  assert.equal(undoneBody.revision, 4);
  assert.equal(undoneBody.restoredFrom, 1);
  assert.equal(undoneBody.draft.title, created.draft.title);
  assert.equal(started.length, 0);

  // 权限：只读客户端不能 patch/undo/apply，但能读版本
  const readOnly = profileFor({ actions: { read: true, dispatch: false, cancel: false, budget: false } });
  assert.equal(
    (await runTool(core, 'icolink_draft_versions', { draftId }, { profile: readOnly })).isError,
    undefined,
  );
  for (const [tool, args] of [
    ['icolink_draft_patch', { draftId, baseRevision: 4, title: 'x' }],
    ['icolink_draft_undo', { draftId, baseRevision: 4 }],
    ['icolink_draft_apply_patch', { draftId, baseRevision: 4, instruction: '加一步复核' }],
  ]) {
    const denied = await runTool(core, tool, args, { profile: readOnly });
    assert.equal(denied.isError, true, tool);
    assert.match(textOf(denied), /dispatch/, tool);
  }

  // requireConfirm 客户端需要显式 confirm:true；带确认后通过
  const strict = profileFor({ requireConfirm: true });
  const noConfirm = await runTool(
    core,
    'icolink_draft_patch',
    { draftId, baseRevision: 4, title: '严格确认改名' },
    { profile: strict },
  );
  assert.equal(noConfirm.isError, true);
  assert.match(textOf(noConfirm), /confirm/);
  const withConfirm = await runTool(
    core,
    'icolink_draft_patch',
    { draftId, baseRevision: 4, title: '严格确认改名', confirm: true },
    { profile: strict },
  );
  assert.equal(withConfirm.isError, undefined, textOf(withConfirm));
  assert.equal(JSON.parse(textOf(withConfirm)).draft.revision, 5);
  assert.equal(started.length, 0);

  // 旧 revision 冲突返回结构化错误且不覆盖
  const stale = await runTool(
    core,
    'icolink_draft_patch',
    { draftId, baseRevision: 1, title: '覆盖', confirm: true },
    { profile: strict },
  );
  assert.equal(stale.isError, true);
  assert.match(textOf(stale), /草稿已|draft_stale|revision/i);
  assert.equal(drafts.get(draftId).revision, 5);

  // 受限 Harness 范围：自然语言改图换成未授权 Harness 必须在 apply 前被拒
  const restricted = profileFor({ allow: { harnesses: ['alpha'], projects: '*', modes: '*' } });
  const forbiddenNl = await runTool(
    core,
    'icolink_draft_apply_patch',
    { draftId, baseRevision: 5, mode: 'apply', instruction: '把执行者换成 gamma' },
    { profile: restricted },
  );
  assert.equal(forbiddenNl.isError, true, textOf(forbiddenNl));
  assert.match(textOf(forbiddenNl), /harness_forbidden|不允许调用 Harness/);
  assert.equal(drafts.get(draftId).revision, 5, '未授权改图不得落盘');
});
