import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ConfigStore } from '../src/config.js';
import { Store } from '../src/store.js';
import { DraftStore, ThreadStore } from '../src/drafts/store.js';
import { createThreadWithPlan, applyDraftPatch, getDraft } from '../src/drafts/service.js';

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-nl-detect-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function makeCore(dir) {
  const drafts = new DraftStore(path.join(dir, 'drafts.json'));
  drafts.load();
  const threads = new ThreadStore(path.join(dir, 'threads.json'));
  threads.load();
  const roster = [
    { id: 'claude', name: 'Claude Code', detected: false, enabled: false },
    { id: 'codex', name: 'Codex', detected: true, enabled: true },
    { id: 'dsh', name: 'DeepSeek Harness', detected: true, enabled: true },
  ];
  const core = {
    dir,
    store: new Store(path.join(dir, 'sessions.json')),
    drafts,
    threads,
    audit: { append: () => {} },
    config: {
      settings: {
        workspaceRoots: [dir],
        budget: { policy: 'stop', limits: {} },
        planner: { llm: { enabled: 'off' } },
      },
      // 生产 mergeHarnesses 只返回合并配置，不含 detected；探测结果走 cachedHarnesses/listHarnessesAsync。
      mergeHarnesses: () => ['claude', 'codex', 'dsh'].map((id) => ({ merged: { id, name: id } })),
      cachedHarnesses: () => roster,
      listHarnessesAsync: async () =>
        roster.map((item) => ({ ...item, authStatus: item.detected ? 'ready' : 'none' })),
      capabilityProfiles: () => ({}),
      findHarness: (id) => roster.find((item) => item.id === id) || { id, name: id, detected: false },
    },
    projects: { get: () => null, rootsFor: () => [dir], list: () => [] },
    orchestrator: {
      start: async () => {
        throw new Error('测试不应启动真实运行');
      },
      cancel: () => null,
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
    },
  };
  return { core, drafts, threads };
}

test('ConfigStore.cachedHarnesses 回放最近一次异步探测的可用性摘要，不把未安装预设当成可用', async (t) => {
  const dir = tempDir(t);
  const cfg = new ConfigStore(
    path.join(dir, 'config.json'),
    path.join(dir, 'capabilities.json'),
    path.join(dir, 'mcp.json'),
  );
  // 用可控的轻量命令替身，避免测试去真机探测全部 Harness/触发全盘扫描。
  cfg.mergeHarnesses = () => [
    {
      merged: { id: 'alpha', name: 'Alpha', command: process.execPath, args: ['--version'], enabled: true },
      override: {},
    },
    {
      merged: {
        id: 'dsh',
        name: 'DeepSeek Harness',
        command: process.execPath,
        args: ['--version'],
        enabled: cfg.data.overrides.dsh?.enabled ?? true,
      },
      override: {},
    },
    {
      merged: { id: 'beta', name: 'Beta', command: 'icolink-missing-command-xyz', args: [], enabled: true },
      override: {},
    },
  ];
  const listed = await cfg.listHarnessesAsync();
  const cached = cfg.cachedHarnesses();
  assert.deepEqual(
    cached.map((item) => item.id),
    ['alpha', 'dsh', 'beta'],
  );
  assert.deepEqual(
    cached.map((item) => item.detected),
    [true, true, false],
  );
  for (const item of cached) {
    assert.deepEqual(Object.keys(item).sort(), ['detected', 'enabled', 'id', 'name']);
    const source = listed.find((one) => one.id === item.id);
    assert.equal(item.detected, source.detected === true && source.enabled !== false);
    assert.equal(typeof item.enabled, 'boolean');
  }
  // 返回拷贝：调用方修改不会污染缓存。
  const tampered = cfg.cachedHarnesses();
  tampered[0].detected = !tampered[0].detected;
  assert.equal(cfg.cachedHarnesses()[0].detected, cached[0].detected);
  // 配置变更（save）会立即失效缓存；在途探测也不得把旧结果写回。
  const pending = cfg.listHarnessesAsync();
  cfg.save();
  await pending;
  assert.equal(cfg.inspectedHarnesses, null);
  // 禁用已安装 Harness 后，摘要必须立即反映不可用。
  cfg.cachedHarnesses();
  assert.equal(cfg.inspectedHarnesses?.find((item) => item.id === 'dsh')?.detected, true);
  cfg.updateOverride('dsh', { enabled: false });
  assert.equal(cfg.inspectedHarnesses, null);
  const afterDisable = cfg.cachedHarnesses().find((item) => item.id === 'dsh');
  assert.equal(afterDisable && afterDisable.enabled, false, '禁用后的摘要不得仍标记启用');
  assert.equal(afterDisable && afterDisable.detected, false, '禁用后的摘要不得仍标记可用');
});

test('草稿改图只用已探测可用的 Harness：自动复核跳过未安装预设，点名未安装返回未知', async (t) => {
  const dir = tempDir(t);
  const { core, drafts } = makeCore(dir);
  const created = await createThreadWithPlan(core, {
    prompt: '只回复甲',
    harnessIds: ['dsh'],
    cwd: dir,
  });
  const draftId = created.draft.id;

  // 未安装的 claude 不能被自动选作独立复核者，应选已安装的 codex。
  const preview = await applyDraftPatch(core, draftId, {
    baseRevision: 1,
    instruction: '加一步独立复核',
    mode: 'preview',
  });
  assert.equal(preview.ok, true);
  assert.equal(preview.applied, false);
  const op = preview.ops.find((item) => item.op === 'addReview');
  assert.ok(op, JSON.stringify(preview.ops));
  assert.equal(op.reviewerHarness, 'codex');
  assert.notEqual(op.reviewerHarness, 'claude');

  const applied = await applyDraftPatch(core, draftId, {
    baseRevision: 1,
    instruction: '加一步独立复核',
    mode: 'apply',
    requestId: 'nl-detect-add-review',
  });
  assert.equal(applied.ok, true);
  const afterAdd = getDraft(core, draftId);
  const afterDraft = afterAdd.draft || afterAdd;
  assert.equal(afterDraft.graph.tasks.find((task) => task.id === 'm1_task').reviewer, 'codex');
  assert.ok(drafts.get(draftId));

  // 点名未安装的 claude 必须被未知 Harness 拒绝，不能写入草稿。
  await assert.rejects(
    () =>
      applyDraftPatch(core, draftId, {
        baseRevision: 2,
        instruction: '把执行者换成 Claude',
        mode: 'preview',
      }),
    (error) => {
      const code = error?.code || error?.body?.code || '';
      return code === 'patch_unknown_harness' || code === 'harness_unknown';
    },
  );
  const unchanged = getDraft(core, draftId);
  assert.equal((unchanged.draft || unchanged).revision, 2);

  // 可用性缓存为空/失败时必须 fail-closed（不回退成全部预设可用）。
  core.config.cachedHarnesses = () => [];
  await assert.rejects(
    () =>
      applyDraftPatch(core, draftId, {
        baseRevision: 2,
        instruction: '把执行者换成 Codex',
        mode: 'preview',
      }),
    (error) => (error?.code || error?.body?.code || '') === 'patch_unknown_harness',
  );
});
