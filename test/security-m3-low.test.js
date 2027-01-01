/**
 * Medium-3 / Low-1..4 安全回归：旧/篡改磁盘记录的 step.output/thinking 经
 * 根因清洗与 HTTP 路由兜底都不泄露；provenance/material/budget/board/MCP/crossProject
 * 的残留字段同样按白名单脱敏限长。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { Store } from '../src/store.js';
import { Board } from '../src/board.js';
import { formatRun } from '../src/mcp-tools.js';
import { publicRun } from '../src/store/public-shape.js';
import { sanitizeBudget, sanitizeMaterials, sanitizeTaskGraph } from '../src/store/sanitizers.js';
import { createArtifactRoutes } from '../src/routes/artifacts.js';
import { createRunRoutes } from '../src/routes/runs.js';

const SECRET = 'sk-abcdefghijklmnopqrstuvwxyz123456';

function tempDir(t, prefix = 'icolink-secm3-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      /* Windows 偶发 EBUSY：临时目录清理失败不影响测试断言结果 */
    }
  });
  return dir;
}

function fakeRes() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
    },
    end(body = '') {
      this.body = String(body);
    },
  };
}

function tamperedRun(id, dir) {
  const output = `输出前缀 ${SECRET} 输出后缀`;
  const thinking = `思考前缀 ${SECRET} 思考后缀`;
  return {
    id,
    state: 'COMPLETED',
    mode: 'lead',
    cwd: dir,
    prompt: '旧记录',
    harnessIds: ['a'],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    steps: [
      {
        id: 'stp_outsec1',
        name: '步骤',
        harnessId: 'a',
        state: 'COMPLETED',
        output,
        thinking,
      },
      {
        id: 'stp_norm01',
        name: '正常步骤',
        harnessId: 'a',
        state: 'COMPLETED',
        output: '正常输出内容',
        thinking: '正常思考内容',
      },
    ],
    synthesis: {
      id: 'syn_outsec1',
      name: '汇总',
      harnessId: 'a',
      state: 'COMPLETED',
      output: `汇总输出 ${SECRET}`,
      thinking: `汇总思考 ${SECRET}`,
    },
    events: [],
  };
}

test('Medium-3 旧/篡改磁盘记录 step.output/thinking：根因读取与两条路由都脱敏且长度可用', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'sessions.json');
  const store = new Store(file);
  const id = 'run_outsec001';
  const raw = tamperedRun(id, dir);
  fs.mkdirSync(path.join(dir, 'runs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'runs', `${id}.json`), JSON.stringify(raw));

  const loaded = store.ensureRun(id);
  assert.ok(loaded);
  assert.equal(
    JSON.stringify(loaded).includes(SECRET),
    false,
    'sanitizeStoredStep 根因要清洗 output/thinking',
  );
  assert.match(loaded.steps[0].output, /\[已隐藏/);
  assert.match(loaded.steps[0].thinking, /\[已隐藏/);
  assert.equal(loaded.steps[1].output, '正常输出内容');
  assert.equal(loaded.steps[1].thinking, '正常思考内容');

  // 路由层兜底：即使 cached / fake store 仍返回未清洗对象，两条路由也不能回显 secret。
  const core = {
    store: {
      get: (runId) => (runId === id ? raw : null),
      storage: { readRun: (runId) => (runId === id ? raw : null) },
      runsOfThread: () => [raw],
    },
    orchestrator: { queueStats: () => ({ queued: 0, running: 0 }) },
    artifacts: {},
  };

  const artifacts = createArtifactRoutes({ core });
  const stepRes = fakeRes();
  await artifacts({}, stepRes, {
    url: new URLSearchParams(),
    pathname: `/api/runs/${id}/steps/stp_outsec1/output`,
    method: 'GET',
  });
  assert.equal(stepRes.status, 200);
  assert.equal(stepRes.body.includes(SECRET), false, 'step output 路由不能回显 secret');
  const stepBody = JSON.parse(stepRes.body);
  assert.match(stepBody.output, /\[已隐藏/);
  assert.equal(stepBody.length, stepBody.output.length);
  assert.equal(stepBody.truncated, false);

  const runs = createRunRoutes({ core });
  const runRes = fakeRes();
  await runs({}, runRes, { pathname: `/api/runs/${id}`, method: 'GET' });
  assert.equal(runRes.status, 200);
  assert.equal(runRes.body.includes(SECRET), false, 'getRun 不能回显 secret');
  const runBody = JSON.parse(runRes.body);
  assert.match(runBody.outputs.stp_outsec1, /\[已隐藏/);
  assert.match(runBody.thinkingOutputs.stp_outsec1, /\[已隐藏/);
  assert.equal(runBody.outputs.stp_norm01, '正常输出内容');
  assert.equal(runBody.thinkingOutputs.stp_norm01, '正常思考内容');
  assert.equal(
    runBody.run.steps.find((step) => step.id === 'stp_norm01').outputLength,
    '正常输出内容'.length,
  );
  assert.equal(runBody.synthesisOutput.includes(SECRET), false);
  assert.equal(runBody.synthesisThinking.includes(SECRET), false);
});

test('Low-1/4 旧记录 provenance/material.reasonCode/budget.unknown 与 crossProject:[null] 安全', async (t) => {
  const budget = sanitizeBudget({
    policy: 'stop',
    unknown: [`unknown-${SECRET}`, 'total'],
  });
  assert.equal(JSON.stringify(budget).includes(SECRET), false);
  assert.match(budget.unknown[0], /\[已隐藏/);

  const materials = sanitizeMaterials([
    {
      id: 'M1',
      name: `材料 ${SECRET}`,
      status: 'image',
      reason: `原因 ${SECRET}`,
      reasonCode: `rc-${SECRET}`,
      reasonParams: { detail: SECRET },
    },
  ]);
  assert.equal(JSON.stringify(materials).includes(SECRET), false);
  assert.match(materials[0].reasonCode, /\[已隐藏/);

  const graph = sanitizeTaskGraph({
    tasks: [
      {
        id: 't1',
        title: '任务',
        status: 'COMPLETED',
        provenance: {
          harnessId: `h-${SECRET}`,
          startedAt: `start-${SECRET}`,
          endedAt: `end-${SECRET}`,
          artifacts: [{ path: 'a.md', by: 'a', at: `at-${SECRET}` }],
        },
      },
    ],
  });
  assert.equal(JSON.stringify(graph).includes(SECRET), false, 'provenance 时间/harness/at 也要脱敏');

  const pub = publicRun({
    id: 'run_lowprobe1',
    state: 'RUNNING',
    harnessIds: ['a'],
    crossProject: [null, 1, { shareId: `share-${SECRET}`, paths: ['a'], at: `at-${SECRET}` }],
  });
  assert.equal(JSON.stringify(pub).includes(SECRET), false);
  assert.equal(pub.crossProject.length, 1);
  assert.match(pub.crossProject[0].shareId, /\[已隐藏/);

  // 篡改材料对象经 /materials/:id/text 回显时只返回白名单投影并脱敏。
  const materialRun = {
    id: 'run_matsec001',
    cwd: tempDir(t),
    materials: [
      {
        id: 'M1',
        name: `材料 ${SECRET}`,
        status: 'image',
        reason: `原因 ${SECRET}`,
        reasonCode: `rc-${SECRET}`,
        reasonParams: { detail: SECRET },
        extraField: SECRET,
      },
    ],
  };
  const artifacts = createArtifactRoutes({
    core: { store: { get: () => materialRun, storage: { readRun: () => null } } },
  });
  const res = fakeRes();
  await artifacts({}, res, {
    url: new URLSearchParams(),
    pathname: `/api/runs/${materialRun.id}/materials/M1/text`,
    method: 'GET',
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.includes(SECRET), false);
  const body = JSON.parse(res.body);
  assert.equal('extraField' in body.material, false);
  assert.equal(body.material.id, 'M1');
  assert.match(body.material.reasonCode, /\[已隐藏/);
});

test('Low-2/3 看板 harnessId 与 MCP formatRun 头部字段统一脱敏', (t) => {
  const dir = tempDir(t);
  const board = new Board({ root: path.join(dir, 'board') });
  const runId = 'run_boardsec1';
  board.open(runId, { prompt: `任务 ${SECRET}` });
  board.declare(runId, {
    id: 'step_a1',
    harnessId: `h-${SECRET}`,
    name: `成员 ${SECRET}`,
    role: `role-${SECRET}`,
    label: `标签 ${SECRET}`,
  });
  const snapshot = board.snapshot(runId);
  assert.equal(JSON.stringify(snapshot).includes(SECRET), false);
  assert.match(snapshot.entries[0].harnessId, /\[已隐藏/);
  board.close(runId);
  const diskSnapshot = new Board({ root: path.join(dir, 'board') }).snapshot(runId);
  assert.equal(JSON.stringify(diskSnapshot).includes(SECRET), false);
  assert.match(diskSnapshot.entries[0].harnessId, /\[已隐藏/);

  const text = formatRun({
    id: `run_${SECRET}`,
    state: `state-${SECRET}`,
    outcome: `out-${SECRET}`,
    mode: `mode-${SECRET}`,
    prompt: 'x',
    cwd: dir,
    steps: [
      {
        id: 's1',
        name: '步骤',
        state: `step-${SECRET}`,
        output: `输出 ${SECRET}`,
      },
    ],
    synthesis: {
      id: 'syn1',
      name: '汇总',
      state: `syn-${SECRET}`,
      output: `汇总 ${SECRET}`,
    },
  });
  assert.equal(text.includes(SECRET), false);
  assert.match(text, /\[已隐藏/);
});
