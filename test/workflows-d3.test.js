import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { WorkflowStore } from '../src/workflows/store.js';
import { normalizeTemplate, validateTemplate } from '../src/workflows/schema.js';
import { compareTemplates } from '../src/workflows/versioning.js';
import { templateFingerprint } from '../src/workflows/fingerprint.js';
import { WORKFLOW_EXAMPLES, filterWorkflowExamples, prepareExampleTemplate } from '../public/examples.js';

const HARNESSES = ['workbuddy', 'dsh'];

function tempDir(t, prefix = 'icolink-d3-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function sample(overrides = {}) {
  return {
    name: '登录修复流程',
    description: '定位登录问题并复核',
    domain: 'engineering',
    riskLevel: 'medium',
    tags: ['登录', 'review'],
    defaults: { harnesses: ['workbuddy'], mode: 'lead', rounds: 2, synthesize: true },
    promptTemplate: '修复 {{target}}',
    params: [{ name: 'target', label: '目标', type: 'string', required: false, default: '登录' }],
    graph: {
      tasks: [
        { id: 'a', title: '定位', description: '定位问题', assignedHarness: 'workbuddy' },
        {
          id: 'b',
          title: '修复',
          description: '修复问题',
          assignedHarness: 'workbuddy',
          dependencies: ['a'],
        },
      ],
    },
    ...overrides,
  };
}

function fakeCore(t, dir) {
  const store = new WorkflowStore(path.join(dir, 'workflows.json'));
  return {
    workflows: store,
    config: {
      settings: { workspaceRoots: [dir] },
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id } })),
      listHarnessesAsync: async () => [],
    },
    projects: { get: () => null, rootsFor: () => [dir] },
    store: { get: () => null, storage: { readRun: () => null } },
    artifacts: { list: () => [] },
  };
}

async function boot(t, core) {
  const token = 'd3-token';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const auth = { Authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  return { base, auth };
}

test('D3 模板标签：旧模板兼容 tags=[]，新模板去重限长，校验明确拒绝坏 tags', () => {
  const legacy = normalizeTemplate({
    name: '旧模板',
    graph: { tasks: [{ id: 'a', title: 'A', description: '做 A' }] },
  });
  assert.deepEqual(legacy.tags, []);
  assert.equal(validateTemplate(legacy, { harnessIds: HARNESSES }).ok, true);

  const tagged = normalizeTemplate(sample({ tags: ['登录', '登录', ' review ', 42, 'x'.repeat(80)] }));
  assert.deepEqual(tagged.tags, ['登录', 'review', 'x'.repeat(24)]);

  const bad = validateTemplate({ ...sample(), tags: 'not-array' }, { harnessIds: HARNESSES });
  assert.equal(bad.ok, false);
  assert.match(bad.problems.join('；'), /标签必须是字符串数组/);
});

test('D3 标签参与指纹与版本对比，空标签保持旧指纹兼容', () => {
  const base = normalizeTemplate(sample({ tags: [] }));
  const legacy = normalizeTemplate(sample({ tags: [], name: base.name }));
  assert.equal(templateFingerprint(base), templateFingerprint(legacy));
  const tagged = normalizeTemplate(sample({ tags: ['新标签'] }));
  assert.notEqual(templateFingerprint(base), templateFingerprint(tagged));
  const diff = compareTemplates(base, tagged);
  assert.equal(diff.metadata.changed, true);
  assert.ok(diff.metadata.changes.tags);
  assert.equal(diff.unchanged, false);
  const cleared = normalizeTemplate(sample({ tags: [] }));
  assert.equal(compareTemplates(base, cleared).unchanged, true);
});

test('D3 示例元数据与检索：每份示例有分类/标签/版本，支持 query/category/domain/tag/risk 过滤', () => {
  for (const example of WORKFLOW_EXAMPLES) {
    assert.ok(example.category, `${example.id} 缺少 category`);
    assert.ok(Array.isArray(example.tags) && example.tags.length > 0, `${example.id} 缺少 tags`);
    assert.ok(Number.isInteger(example.exampleVersion) && example.exampleVersion >= 1);
    const payload = prepareExampleTemplate(example, 'workbuddy', 'zh');
    assert.deepEqual(payload.tags, example.tags);
  }
  const all = filterWorkflowExamples(WORKFLOW_EXAMPLES, {});
  assert.equal(all.length, WORKFLOW_EXAMPLES.length);
  const research = filterWorkflowExamples(WORKFLOW_EXAMPLES, { category: 'research' });
  assert.ok(research.length >= 1);
  assert.ok(research.every((item) => item.category === 'research'));
  const byQuery = filterWorkflowExamples(WORKFLOW_EXAMPLES, { query: '反方' });
  assert.ok(byQuery.some((item) => item.id === 'adversarial-review'));
  const byTag = filterWorkflowExamples(WORKFLOW_EXAMPLES, { tag: WORKFLOW_EXAMPLES[0].tags[0] });
  assert.ok(byTag.length >= 1);
  const byRisk = filterWorkflowExamples(WORKFLOW_EXAMPLES, { risk: 'high' });
  assert.ok(byRisk.every((item) => item.riskLevel === 'high'));
  const empty = filterWorkflowExamples(WORKFLOW_EXAMPLES, { query: '不存在的关键词xyz' });
  assert.equal(empty.length, 0);
});

test('D3 模板列表检索与恢复旧版：store 过滤/恢复为新版本/备注持久化/历史不改写', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'workflows.json');
  const store = new WorkflowStore(file);
  const created = store.create(sample(), { harnessIds: HARNESSES });
  assert.equal(created.ok, true, created.error);
  const id = created.workflow.id;
  assert.deepEqual(created.workflow.tags, ['登录', 'review']);

  const other = store.create(
    sample({ name: '研究结论核查', domain: 'research', riskLevel: 'high', tags: ['证据'] }),
    { harnessIds: HARNESSES },
  );
  assert.equal(other.ok, true, other.error);

  assert.equal(store.list().length, 2);
  assert.equal(store.list({ query: '修复流程' }).length, 1);
  assert.equal(store.list({ domain: 'research' })[0].id, other.workflow.id);
  assert.equal(store.list({ risk: 'high' }).length, 1);
  assert.equal(store.list({ tag: '证据' }).length, 1);
  assert.equal(store.list({ query: '不存在xyz' }).length, 0);

  const v2 = store.update(
    id,
    {
      name: '登录修复流程 v2',
      graph: { tasks: [{ id: 'a', title: '新版', description: '新版任务', assignedHarness: 'workbuddy' }] },
    },
    { harnessIds: HARNESSES, note: '改名为 v2' },
  );
  assert.equal(v2.ok, true, v2.error);
  assert.equal(v2.workflow.version, 2);
  assert.equal(v2.workflow.name, '登录修复流程 v2');

  const restored = store.restore(id, 1, { note: '回滚到初版', harnessIds: HARNESSES });
  assert.equal(restored.ok, true, restored.error);
  assert.equal(restored.workflow.version, 3);
  assert.equal(restored.workflow.name, '登录修复流程');
  assert.deepEqual(restored.workflow.tags, ['登录', 'review']);
  assert.equal(restored.workflow.graph.tasks.length, 2);
  assert.equal(restored.restoredFrom, 1);

  const history = store.historyOf(id);
  assert.deepEqual(
    history.map((item) => item.version),
    [1, 2, 3],
  );
  assert.equal(history[1].note, '改名为 v2');
  assert.equal(history[2].note, '回滚到初版');
  assert.match(history[2].source, /restore:v1/);
  assert.equal(history[0].snapshot.name, '登录修复流程');

  const reloaded = new WorkflowStore(file);
  reloaded.load();
  const reloadedHistory = reloaded.historyOf(id);
  assert.equal(reloadedHistory[2].note, '回滚到初版');
  assert.match(reloadedHistory[2].source, /restore:v1/);
  assert.equal(reloaded.get(id).name, '登录修复流程');

  const missing = store.restore(id, 99, { harnessIds: HARNESSES });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'workflow_version_missing');

  const badNote = store.restore(id, 1, { note: 'x'.repeat(500), harnessIds: HARNESSES });
  assert.equal(badNote.ok, true, badNote.error);
  const last = store.historyOf(id).at(-1);
  assert.ok(last.note.length <= 300);
});

test('D3 API：列表过滤、示例只读列表、恢复旧版接口与旧响应兼容', async (t) => {
  const dir = tempDir(t);
  const core = fakeCore(t, dir);
  const { base, auth } = await boot(t, core);
  const created = await (
    await fetch(`${base}/api/workflows`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify(sample()),
    })
  ).json();
  const id = created.workflow.id;
  const other = await (
    await fetch(`${base}/api/workflows`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify(
        sample({ name: '研究核查', domain: 'research', riskLevel: 'high', tags: ['证据'] }),
      ),
    })
  ).json();
  assert.equal(other.workflow.domain, 'research');

  const all = await (await fetch(`${base}/api/workflows`, { headers: auth })).json();
  assert.equal(all.workflows.length, 2);
  const filtered = await (
    await fetch(
      `${base}/api/workflows?query=${encodeURIComponent('研究')}&domain=research&risk=high&tag=${encodeURIComponent('证据')}`,
      {
        headers: auth,
      },
    )
  ).json();
  assert.equal(filtered.workflows.length, 1);
  assert.equal(filtered.workflows[0].id, other.workflow.id);
  const badRisk = await fetch(`${base}/api/workflows?risk=extreme`, { headers: auth });
  assert.equal(badRisk.status, 400);
  const qFallback = await (
    await fetch(`${base}/api/workflows?query=&q=${encodeURIComponent('研究')}`, { headers: auth })
  ).json();
  assert.equal(qFallback.workflows.length, 1);
  const badPatchNote = await fetch(`${base}/api/workflows/${id}`, {
    method: 'PATCH',
    headers: auth,
    body: JSON.stringify({ name: '坏备注', note: 'x'.repeat(301) }),
  });
  assert.equal(badPatchNote.status, 400);

  const examples = await (
    await fetch(`${base}/api/workflows/examples?category=research&query=${encodeURIComponent('证据')}`, {
      headers: auth,
    })
  ).json();
  assert.ok(examples.examples.length >= 1);
  assert.ok(examples.examples.every((item) => item.category === 'research'));
  assert.equal(examples.total, WORKFLOW_EXAMPLES.length);

  await fetch(`${base}/api/workflows/${id}`, {
    method: 'PATCH',
    headers: auth,
    body: JSON.stringify({ name: '第二版', note: '升级说明' }),
  });
  const restoreRes = await fetch(`${base}/api/workflows/${id}/restore`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ version: 1, note: '恢复初版' }),
  });
  assert.equal(restoreRes.status, 200);
  const restored = await restoreRes.json();
  assert.equal(restored.workflow.version, 3);
  assert.equal(restored.workflow.name, '登录修复流程');
  assert.equal(restored.restoredFrom, 1);

  const history = await (await fetch(`${base}/api/workflows/${id}/history`, { headers: auth })).json();
  assert.equal(history.versions.at(-1).note, '恢复初版');
  assert.match(history.versions.at(-1).source, /restore:v1/);

  const badVersion = await fetch(`${base}/api/workflows/${id}/restore`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ version: 0 }),
  });
  assert.equal(badVersion.status, 400);
  const missingVersion = await fetch(`${base}/api/workflows/${id}/restore`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ version: 99 }),
  });
  assert.equal(missingVersion.status, 404);
});
