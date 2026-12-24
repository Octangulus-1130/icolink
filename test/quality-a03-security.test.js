/**
 * A-03/F1–F6 安全与公开投影响应测试：文件检查的路径/deadline 约束、检查点脱敏与
 * 列表上限、公开投影脱敏、工作流验证节点状态口径。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { checkExpectedArtifacts, parseQualityReview } from '../src/task-graph/quality.js';
import { REVIEW_STATUS, parseReview } from '../src/task-graph/review.js';
import { sanitizeCitations, sanitizeDesignGraph, sanitizeTaskGraph } from '../src/store/sanitizers.js';
import { publicRun } from '../src/store/public-shape.js';
import { CheckpointStore, buildCheckpoint } from '../src/recovery.js';
import { computeStatus } from '../public/workflows/status.js';
import { formatRun, runTool } from '../src/mcp-tools.js';
import { defaultMcpClient } from '../src/mcp-permissions.js';

function tempDir(t, prefix = 'icolink-qa03sec-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function task(id, status, extra = {}) {
  return {
    id,
    title: id,
    status,
    dependencies: [],
    artifacts: [],
    attempts: 0,
    error: '',
    needsHuman: false,
    skipped: false,
    conditionEvaluated: false,
    when: null,
    outputDigest: '',
    recoverySafe: false,
    ...extra,
  };
}

function completedTask(extra = {}) {
  return {
    id: 't1',
    status: 'COMPLETED',
    output: '已完成',
    artifacts: [],
    expectedOutput: [],
    dependencies: [],
    reviews: [],
    ...extra,
  };
}

test('A-03 F1：UNC/设备 cwd 与慢 fs realpath/stat 都在 fs 调用前拒绝或受 deadline 约束', async (t) => {
  const dir = tempDir(t);
  let calls = 0;
  const fsSpy = {
    realpath: async () => {
      calls += 1;
      return dir;
    },
    stat: async () => {
      calls += 1;
      return { isDirectory: () => true };
    },
  };
  const graph = { tasks: [completedTask({ expectedOutput: ['a.md'], artifacts: ['a.md'] })] };
  for (const badCwd of [
    '\\\\server\\share\\dir',
    '//server/share/dir',
    '\\\\?\\C:\\Windows',
    '\\\\.\\pipe\\icolink',
    '1:\\bad-drive',
    'C:relative',
    '.',
    '',
    '   ',
  ]) {
    const before = calls;
    const result = await checkExpectedArtifacts(graph, { cwd: badCwd, fsOps: fsSpy });
    assert.equal(result.checked, 0, `${badCwd} 不应进入文件检查`);
    assert.equal(calls, before, `${badCwd} 必须在任何 fs 调用前被拒绝`);
  }

  // 永不 resolve 的 cwd realpath：必须在总 deadline 内返回安全原因。
  const hang = () => new Promise(() => {});
  const slowCwd = Date.now();
  const hungCwd = await checkExpectedArtifacts(graph, {
    cwd: dir,
    maxDurationMs: 30,
    timeoutMs: 20,
    fsOps: { realpath: hang, stat: async () => ({ isDirectory: () => true }) },
  });
  assert.ok(Date.now() - slowCwd < 1000);
  assert.equal(hungCwd.checked, 0);
  assert.equal(hungCwd.skipped, true);
  assert.equal(hungCwd.reason, 'timeout');

  // cwd realpath 成功但 stat 挂起：同样受 deadline 约束。
  const statHang = await checkExpectedArtifacts(graph, {
    cwd: dir,
    maxDurationMs: 30,
    timeoutMs: 20,
    fsOps: { realpath: async () => dir, stat: hang },
  });
  assert.equal(statHang.skipped, true);
  assert.equal(statHang.reason, 'timeout');

  // 入口通过，但目标 realpath 挂起：返回安全 timeout，不泄露错误。
  const targetHang = await checkExpectedArtifacts(graph, {
    cwd: dir,
    maxDurationMs: 40,
    timeoutMs: 20,
    fsOps: {
      realpath: async (target) => (target === dir ? dir : hang()),
      stat: async () => ({ isDirectory: () => true }),
    },
  });
  assert.equal(targetHang.checks.length, 1);
  assert.equal(targetHang.checks[0].id, 'expected_file_unreadable');
  assert.equal(targetHang.checks[0].params.reason, 'timeout');
  assert.equal(JSON.stringify(targetHang).includes(dir), false);
});

test('F2/F4 检查点脱敏：compactTask 自由文本、outputDigest 与设计图都经 redact', (t) => {
  const dir = tempDir(t);
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz123456';
  const cp = buildCheckpoint(
    {
      id: 'run_secp1',
      prompt: `提示 ${secret}`,
      cwd: dir,
      mode: 'lead',
      harnessIds: ['a'],
      design: {
        tasks: [
          {
            id: 'n1',
            kind: 'agent',
            title: `设计标题 ${secret}`,
            description: `设计说明 ${secret}`,
            assignedHarness: 'a',
            expectedOutput: [`文件 ${secret}.md`],
            condition: { op: 'contains', value: `条件 ${secret}` },
            when: { ref: 'n0', op: 'contains', value: `时机 ${secret}` },
          },
        ],
      },
    },
    {
      tasks: [
        task('a', 'FAILED', {
          title: `任务标题 ${secret}`,
          description: `任务说明 ${secret}`,
          error: `错误 ${secret}`,
          outputDigest: `摘要 ${secret}`,
          artifacts: [`artifact-${secret}.md`],
          expectedOutput: [`expected-${secret}.md`],
          when: { ref: 'b', op: 'contains', value: `值 ${secret}` },
          reviewer: 'r',
          reviewPolicy: { maxRevisions: 1 },
          retryPolicy: { maxAttempts: 2, fallbackHarness: null },
        }),
      ],
    },
  );
  const blob = JSON.stringify(cp);
  assert.equal(blob.includes(secret), false, '检查点不能保留 secret-shaped 原文');
  assert.match(cp.prompt, /\[已隐藏/);
  assert.match(cp.tasks[0].title, /\[已隐藏/);
  assert.match(cp.tasks[0].description, /\[已隐藏/);
  assert.match(cp.tasks[0].error, /\[已隐藏/);
  assert.match(cp.tasks[0].outputDigest, /\[已隐藏/);
  assert.match(cp.tasks[0].when.value, /\[已隐藏/);
  assert.match(cp.tasks[0].artifacts[0], /\[已隐藏/);
  assert.match(cp.design.tasks[0].description, /\[已隐藏/);

  const checkpoints = new CheckpointStore(path.join(dir, 'checkpoints'));
  const written = checkpoints.write(
    { id: 'run_secp1', prompt: `提示 ${secret}`, cwd: dir, mode: 'lead', harnessIds: ['a'] },
    cp.tasks.length ? { tasks: cp.tasks } : { tasks: [] },
  );
  assert.ok(written);
  const disk = fs.readFileSync(checkpoints.pathFor('run_secp1'), 'utf8');
  assert.equal(disk.includes(secret), false, '落盘检查点也必须脱敏');
});

test('F4 公开投影脱敏：publicRun/publicSteps/citations/artifacts/assignmentReasons/designGraph', () => {
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz123456';
  const run = {
    id: 'run_pubsec',
    prompt: `提示 ${secret}`,
    state: 'FAILED',
    harnessIds: ['a'],
    note: `说明 ${secret}`,
    steps: [
      {
        id: 's1',
        harnessId: 'a',
        name: `步骤 ${secret}`,
        label: `标签 ${secret}`,
        error: `错误 ${secret}`,
        reason: `原因 ${secret}`,
        state: 'FAILED',
        failure: { kind: 'auth', reason: `失败 ${secret}`, retryable: false },
        context: { actions: [{ source: `来源 ${secret}`, note: `备注 ${secret}` }] },
      },
    ],
    citations: [
      { id: 'M1', from: 1, to: 2, valid: false, reason: `引用原因 ${secret}`, excerpt: `摘录 ${secret}` },
    ],
    materials: [
      { id: 'M1', name: `材料 ${secret}`, path: `path-${secret}.txt`, reason: `材料原因 ${secret}` },
    ],
    graph: {
      tasks: [
        {
          id: 't1',
          title: `标题 ${secret}`,
          description: `描述 ${secret}`,
          error: `任务错误 ${secret}`,
          outputDigest: `任务摘要 ${secret}`,
          status: 'FAILED',
          artifacts: [`artifact-${secret}.md`],
          sharedArtifacts: [`shared-${secret}.md`],
          artifactsShared: [{ path: `shared2-${secret}.md`, owner: `owner-${secret}` }],
          assignmentReasons: [`分配理由 ${secret}`],
          provenance: {
            harnessId: 'a',
            artifacts: [{ path: `prov-${secret}.md`, by: `by-${secret}`, at: 'now' }],
          },
          reviews: [],
        },
      ],
    },
  };
  const pub = publicRun(run);
  assert.equal(JSON.stringify(pub).includes(secret), false, 'publicRun 全量投影不能包含 secret');
  assert.match(pub.prompt, /\[已隐藏/);
  assert.match(pub.steps[0].error, /\[已隐藏/);
  assert.match(pub.steps[0].failure.reason, /\[已隐藏/);
  assert.match(pub.citations[0].reason, /\[已隐藏/);
  assert.match(pub.citations[0].excerpt, /\[已隐藏/);
  assert.match(pub.graph.tasks[0].artifacts[0], /\[已隐藏/);
  assert.match(pub.graph.tasks[0].assignmentReasons[0], /\[已隐藏/);
  assert.match(pub.graph.tasks[0].artifactsShared[0].path, /\[已隐藏/);
  assert.match(pub.graph.tasks[0].provenance.artifacts[0].path, /\[已隐藏/);
  assert.match(pub.artifacts[0].path, /\[已隐藏/);
  assert.match(pub.materials[0].name, /\[已隐藏/);

  const citations = sanitizeCitations([
    { id: 'M1', from: 1, to: 1, valid: false, reason: `r ${secret}`, excerpt: `e ${secret}` },
  ]);
  assert.equal(JSON.stringify(citations).includes(secret), false);
  const design = sanitizeDesignGraph({
    tasks: [
      {
        id: 'n1',
        kind: 'agent',
        title: `设计 ${secret}`,
        description: `说明 ${secret}`,
        expectedOutput: [`out-${secret}.md`],
        condition: { op: 'contains', value: `v ${secret}` },
        when: { ref: 'n0', op: 'contains', value: `w ${secret}` },
      },
    ],
  });
  assert.equal(JSON.stringify(design).includes(secret), false);
  assert.match(design.tasks[0].description, /\[已隐藏/);
  const list = sanitizeTaskGraph({
    tasks: [
      {
        id: 't1',
        status: 'COMPLETED',
        output: `摘要 ${secret}`,
        artifacts: [`art-${secret}.md`],
        expectedOutput: [`exp-${secret}.md`],
        sharedArtifacts: [`shared-${secret}.md`],
        artifactsShared: [{ path: `shared2-${secret}.md`, owner: `owner-${secret}` }],
        assignmentReasons: [`why ${secret}`],
      },
    ],
  });
  assert.equal(JSON.stringify(list).includes(secret), false);
  assert.match(list.tasks[0].outputDigest, /\[已隐藏/);

  const mcp = formatRun({
    id: 'run_mcpsec',
    state: 'FAILED',
    mode: 'lead',
    prompt: `提示 ${secret}`,
    cwd: `C:\\tmp\\${secret}`,
    note: `说明 ${secret}`,
    steps: [
      {
        id: 's1',
        name: `步骤 ${secret}`,
        state: 'FAILED',
        error: `错误 ${secret}`,
        output: `输出 ${secret}`,
      },
    ],
    synthesis: { id: 'syn', name: `汇总 ${secret}`, state: 'COMPLETED', output: `总结 ${secret}` },
  });
  assert.equal(mcp.includes(secret), false, 'MCP formatRun 输出也要脱敏');
  assert.match(mcp, /\[已隐藏/);
});

test('F5 CheckpointStore.list：跳过超 2MB、损坏与非普通文件，不崩溃', (t) => {
  const dir = tempDir(t);
  const checkpoints = new CheckpointStore(path.join(dir, 'checkpoints'));
  fs.mkdirSync(checkpoints.dir, { recursive: true });
  const validRun = { id: 'run_ok000001', prompt: 'ok', cwd: dir, mode: 'lead', harnessIds: ['a'] };
  checkpoints.write(validRun, { tasks: [task('a', 'PENDING')] });

  const oversized = {
    schema: 1,
    runId: 'run_huge0001',
    updatedAt: new Date().toISOString(),
    tasks: [],
    padding: 'x'.repeat(2 * 1024 * 1024 + 100),
  };
  fs.writeFileSync(path.join(checkpoints.dir, 'run_huge0001.json'), JSON.stringify(oversized));
  fs.writeFileSync(path.join(checkpoints.dir, 'run_bad00001.json'), '{ broken json');
  fs.mkdirSync(path.join(checkpoints.dir, 'run_dir00001.json'));

  const entries = checkpoints.list();
  assert.deepEqual(
    entries.map((item) => item.runId),
    ['run_ok000001'],
    '只列出合法且在 2MB 内的检查点',
  );
  assert.equal(checkpoints.read('run_huge0001'), null);
});

test('F6 工作流验证节点状态：只有显式 independenceOk===true 的 PASS 才是 ok', () => {
  const node = { id: 'v', kind: 'verify' };
  const stateFor = (task) =>
    computeStatus([node], {
      graph: { tasks: [{ id: 't1', status: 'COMPLETED', ...task }], nodeMap: { v: ['t1'] } },
    }).v.state;
  assert.equal(stateFor({ reviews: [{ status: 'PASS', independenceOk: true }] }), 'ok');
  assert.equal(stateFor({ reviews: [{ status: 'PASS' }] }), 'unverified');
  assert.equal(stateFor({ reviews: [{ status: 'PASS', independenceOk: false }] }), 'unverified');
  assert.equal(stateFor({ reviews: [{ status: 'PASS', independenceOk: 'yes' }] }), 'unverified');
  assert.equal(stateFor({ reviews: [{ status: 'REQUEST_CHANGES', independenceOk: true }] }), 'failed');
  assert.equal(stateFor({ reviews: [{ status: 'REJECT', independenceOk: true }] }), 'failed');
  assert.equal(stateFor({ reviews: [{ status: 'UNREVIEWED' }] }), 'blocked');
  // COMPLETED 的 verify 节点缺记录/空记录/未知或伪造状态都不得显示 ok。
  assert.equal(stateFor({}), 'unverified');
  assert.equal(stateFor({ reviews: [] }), 'unverified');
  assert.equal(stateFor({ reviews: [null] }), 'unverified');
  assert.equal(stateFor({ reviews: [{ status: 'LOOKS_GOOD', independenceOk: true }] }), 'unverified');
  assert.equal(stateFor({ reviews: [{ independenceOk: true }] }), 'unverified');
  assert.equal(
    stateFor({ reviews: [{ status: 'PASS', independenceOk: true }, { status: 'UNKNOWN' }] }),
    'unverified',
    '最新记录未知状态不能回退到旧 PASS',
  );
});

test('F2 patchRecovery：recovery 自由文本/error/note 全部脱敏并限长', (t) => {
  const dir = tempDir(t);
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz123456';
  const checkpoints = new CheckpointStore(path.join(dir, 'checkpoints'));
  const run = { id: 'run_patch001', prompt: 'x', cwd: dir, mode: 'lead', harnessIds: ['a'] };
  checkpoints.write(run, { tasks: [task('a', 'PENDING')] });
  const ok = checkpoints.patchRecovery(run.id, {
    state: 'failed',
    reason: `恢复失败 ${secret} ${'长'.repeat(1000)}`,
    error: `内部错误 ${secret}`,
    note: `备注 ${secret}`,
    attempt: 2,
    at: '2026-12-21T00:00:00.000Z',
  });
  assert.equal(ok, true);
  const raw = fs.readFileSync(checkpoints.pathFor(run.id), 'utf8');
  assert.equal(raw.includes(secret), false, 'patchRecovery 落盘不得包含 secret');
  assert.match(raw, /\[已隐藏/);
  const parsed = JSON.parse(raw);
  assert.equal(parsed.recovery.state, 'failed');
  assert.equal(parsed.recovery.attempt, 2);
  assert.ok(parsed.recovery.reason.length <= 300);
  assert.match(parsed.recovery.reason, /\[已隐藏/);
  assert.match(parsed.recovery.error, /\[已隐藏/);
  assert.match(parsed.recovery.note, /\[已隐藏/);
});

test('F3 buildCheckpoint：nodeMap/progress 条目与字段限长并脱敏，检查点不膨胀', (t) => {
  const dir = tempDir(t);
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz123456';
  const nodeMap = {};
  for (let i = 0; i < 100; i += 1) {
    nodeMap[`node-${i}-${secret}-${'k'.repeat(100)}`] = Array.from(
      { length: 80 },
      (_, j) => `task-${j}-${secret}-${'v'.repeat(100)}`,
    );
  }
  const progress = {};
  for (let i = 0; i < 40; i += 1) progress[`metric-${i}`] = i;
  progress.bad = `not-a-number ${secret}`;

  const cp = buildCheckpoint(
    { id: 'run_map0001', prompt: 'x', cwd: dir, mode: 'lead', harnessIds: ['a'] },
    { tasks: [task('a', 'PENDING')], nodeMap, progress },
  );
  const blob = JSON.stringify(cp);
  assert.equal(blob.includes(secret), false, 'nodeMap 文本也要脱敏');
  const mapKeys = Object.keys(cp.nodeMap);
  assert.ok(mapKeys.length <= 40);
  assert.ok(mapKeys.every((key) => key.length <= 40));
  for (const ids of Object.values(cp.nodeMap)) {
    assert.ok(ids.length <= 32);
    assert.ok(ids.every((id) => id.length <= 40));
  }
  assert.ok(Object.keys(cp.progress).length <= 16);
  assert.equal('bad' in cp.progress, false, '非数值 progress 被丢弃');
  assert.equal(cp.progress['metric-0'], 0);
  assert.ok(Buffer.byteLength(blob, 'utf8') < 2 * 1024 * 1024);
  // 恢复必要字段保留：简单映射不被删掉。
  const small = buildCheckpoint(
    { id: 'run_map0002', cwd: dir, harnessIds: ['a'] },
    { tasks: [task('a', 'PENDING')], nodeMap: { n1: ['a'] }, progress: { total: 1, completed: 0 } },
  );
  assert.deepEqual(small.nodeMap, { n1: ['a'] });
  assert.deepEqual(small.progress, { total: 1, completed: 0 });
});

test('F4 MCP get_events：规范投影、字段/数量上限与 secret 脱敏', async (t) => {
  const dir = tempDir(t);
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz123456';
  const events = Array.from({ length: 260 }, (_, index) => ({
    seq: index + 1,
    at: 'now',
    kind: 'step',
    id: `s${index + 1}`,
    state: 'COMPLETED',
    name: index === 0 ? `名称 ${secret}` : `step ${index + 1}`,
    reason: index === 0 ? `原因 ${secret}` : 'ok',
    detail: index === 0 ? `细节 ${secret} ${'d'.repeat(2000)}` : '',
    big: `x`.repeat(5000),
  }));
  const run = {
    id: 'run_evt00001',
    state: 'COMPLETED',
    projectId: '',
    cwd: dir,
    events,
    seq: 260,
  };
  const core = {
    config: { settings: { workspaceRoots: [dir] } },
    projects: { get: () => null, rootsFor: () => [dir] },
    store: {
      storage: { maxRuns: 40 },
      get: (id) => (id === run.id ? run : null),
      list: () => [run],
    },
    board: null,
    orchestrator: {},
  };
  const profile = {
    ...defaultMcpClient(),
    id: 'work',
    implicit: false,
    requireConfirm: false,
    actions: { ...defaultMcpClient().actions, read: true },
  };
  const result = await runTool(core, 'icolink_get_events', { runId: run.id, limit: 99999 }, { profile });
  assert.notEqual(result.isError, true);
  const body = JSON.parse(result.content.map((item) => item.text).join('\n'));
  assert.ok(body.events.length <= 200, '超过 200 条要裁剪');
  assert.equal(body.events.length, 200);
  assert.equal(body.hasMore, true);
  assert.equal(body.nextSeq, 200);
  const first = body.events[0];
  assert.equal(first.seq, 1);
  assert.equal('big' in first, false, '规范投影丢弃任意超大字段');
  assert.ok(first.name.length <= 80);
  assert.ok(first.reason.length <= 200);
  assert.ok((first.detail || '').length <= 300);
  assert.equal(JSON.stringify(body).includes(secret), false);
  assert.match(first.reason, /\[已隐藏/);
});

test('F5 JSON 提取：大输入/未闭合或嵌套花括号线性有界，不二次重扫', () => {
  const inputs = [
    '{'.repeat(300_000),
    `${'pre {not-json} '.repeat(20_000)}{"status":"PASS","issues":[]} trailing`,
    `{"status":"PASS","issues":[],"deep":${'{"a":'.repeat(100)}1${'}'.repeat(100)}}`,
    `head ${'x'.repeat(300_000)}{"status":"PASS","issues":[]}}`,
  ];
  const started = Date.now();
  for (const input of inputs) {
    const review = parseReview(input);
    assert.equal(typeof review.status, 'string');
    assert.equal(parseQualityReview(input) === null || typeof parseQualityReview(input) === 'object', true);
  }
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 1000, `大输入解析应在有界时间返回（实际 ${elapsed}ms）`);
  assert.equal(parseReview('{'.repeat(300_000)).status, REVIEW_STATUS.UNREVIEWED);
  assert.equal(parseQualityReview('{'.repeat(300_000)), null);
  // 正常带说明文字/代码围栏的 JSON 仍能解析。
  const prose = '说明 {占位}\n```json\n{"status":"PASS","issues":[]}\n```\n结束';
  assert.equal(parseReview(prose).status, REVIEW_STATUS.PASS);
  assert.equal(parseQualityReview('说明 {"coversRequest":true,"notes":"ok"}').coversRequest, true);
});
