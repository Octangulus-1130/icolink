/**
 * 第三轮复审 B1–B3、N1–N3 安全回归：
 * noteParts 落盘递归脱敏、恢复/工作流 API 公开投影、深层 redactDeep、
 * quality reasonItems.taskId、旧检查点清洗与列表上限。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { Store } from '../src/store.js';
import { appendNotePatch, notePatch, sanitizeNoteParams, sanitizeNoteParts } from '../src/note-parts.js';
import { CheckpointStore, RecoveryManager } from '../src/recovery.js';
import { sanitizeQuality } from '../src/store/sanitizers.js';
import { redactBoundedText, redactValue } from '../src/redact-value.js';
import { publicRun, redactDeep } from '../src/store/public-shape.js';
import { createRecoveryRoutes } from '../src/routes/recovery.js';
import { createWorkflowRoutes } from '../src/routes/workflows.js';
import { normalizeTemplate } from '../src/workflows/schema.js';

const SECRET = 'sk-abcdefghijklmnopqrstuvwxyz123456';

function tempDir(t, prefix = 'icolink-secb13-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function deepObject(depth, leaf) {
  const root = {};
  let cur = root;
  for (let i = 0; i < depth; i += 1) {
    cur.next = {};
    cur = cur.next;
  }
  cur.leaf = leaf;
  return root;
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

test('N1 quality reasonItems.taskId/id 也脱敏限长', () => {
  const quality = sanitizeQuality({
    verdict: 'defective',
    reasons: [`原因 ${SECRET}`],
    reasonItems: [
      {
        id: `id-${SECRET}`,
        taskId: `task-${SECRET}`,
        params: { taskId: `param-${SECRET}`, nested: { list: [SECRET] } },
      },
    ],
  });
  const blob = JSON.stringify(quality);
  assert.equal(blob.includes(SECRET), false);
  assert.match(blob, /\[已隐藏/);
  assert.match(quality.reasonItems[0].taskId, /^task-\[已隐藏/);
});

test('B1 sanitizeNoteParams：嵌套/数组/深层/超深/循环/键名全部递归脱敏且有界', () => {
  const cyclic = { a: SECRET };
  cyclic.self = cyclic;
  const params = sanitizeNoteParams({
    plain: SECRET,
    list: [SECRET, { inner: SECRET }],
    deep: deepObject(12, SECRET),
    tooDeep: deepObject(40, SECRET),
    cyclic,
    [`key-${SECRET}`]: SECRET,
  });
  const blob = JSON.stringify(params);
  assert.equal(blob.includes(SECRET), false, 'notes params 不能保留任何层级的 secret');
  assert.match(blob, /\[已隐藏/);
  assert.equal(typeof params.list, 'object');
  assert.ok(blob.length <= 2000);
  assert.equal(JSON.stringify(sanitizeNoteParams(deepObject(200, SECRET))).includes(SECRET), false);
});

test('B1 Store 落盘 noteParts/note 脱敏：更新、追加、收尾与旧记录读取', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'sessions.json');
  const store = new Store(file);
  const run = store.createRun({ prompt: `提示 ${SECRET}`, mode: 'lead', harnessIds: ['a'], cwd: dir });

  const cyclic = { seed: SECRET };
  cyclic.self = cyclic;
  const patched = notePatch(
    `code-${SECRET}`,
    {
      plain: SECRET,
      nested: { list: [SECRET, { inner: SECRET }] },
      deep: deepObject(10, SECRET),
      cyclic,
      [`key-${SECRET}`]: SECRET,
    },
    `说明 ${SECRET}`,
  );
  store.updateRun(run.id, patched);
  store.persist();
  const runFile = path.join(dir, 'runs', `${run.id}.json`);
  assert.equal(fs.existsSync(runFile), true);
  let disk = fs.readFileSync(runFile, 'utf8');
  assert.equal(disk.includes(SECRET), false, 'runs/*.json 不能写入 note/params secret');
  assert.match(disk, /\[已隐藏/);

  // 追加式说明与 finishRun 同样走脱敏。
  const appended = appendNotePatch(
    store.get(run.id),
    'resume_code',
    { nested: [SECRET, { deep: deepObject(8, SECRET) }] },
    `追加 ${SECRET}`,
  );
  store.finishRun(run.id, 'COMPLETED', appended.note, 'ok', appended.noteParts);
  store.persist();
  disk = fs.readFileSync(runFile, 'utf8');
  assert.equal(disk.includes(SECRET), false, 'finishRun 落盘不能包含 secret');
  const parsed = JSON.parse(disk);
  assert.equal(JSON.stringify(parsed.noteParts).includes(SECRET), false);

  // 旧记录读取：磁盘里手工放未脱敏 noteParts，重开 Store 读取仍必须脱敏。
  parsed.note = `旧说明 ${SECRET}`;
  parsed.noteParts = [{ code: `旧 ${SECRET}`, params: { old: SECRET, nested: { list: [SECRET] } } }];
  fs.writeFileSync(runFile, JSON.stringify(parsed));
  const reloaded = new Store(file).get(run.id);
  const reloadBlob = JSON.stringify({ note: reloaded.note, noteParts: reloaded.noteParts });
  assert.equal(reloadBlob.includes(SECRET), false, '读取旧记录也要脱敏');
  assert.ok(Array.isArray(reloaded.noteParts));
  assert.match(reloadBlob, /\[已隐藏/);

  // noteParts 条数与 code 也有界。
  const manyParts = sanitizeNoteParts(
    Array.from({ length: 20 }, (_, i) => ({ code: `c${i}-${SECRET}`, params: { x: SECRET } })),
  );
  assert.ok(manyParts.length <= 6);
  assert.equal(JSON.stringify(manyParts).includes(SECRET), false);
});

test('B3 redactDeep：深度 6/12/40 密钥继续脱敏或安全截断，循环引用不崩', () => {
  for (const depth of [6, 12, 40, 60]) {
    const value = {
      level: `top ${SECRET}`,
      tree: deepObject(depth, SECRET),
      list: [deepObject(depth, SECRET)],
    };
    const safe = redactDeep(value);
    const blob = JSON.stringify(safe);
    assert.equal(blob.includes(SECRET), false, `深度 ${depth} 泄露了 secret`);
    if (depth < 32) assert.match(blob, /\[已隐藏/, `深度 ${depth} 应继续递归脱敏`);
    if (depth > 48) assert.match(blob, /已截断:嵌套过深/, '超过 maxDepth 必须返回安全占位符');
  }
  const cyclic = { value: SECRET };
  cyclic.self = cyclic;
  const safeCyclic = redactDeep(cyclic);
  assert.equal(JSON.stringify(safeCyclic).includes(SECRET), false);
  assert.match(JSON.stringify(safeCyclic), /循环引用/);

  const pub = publicRun({
    id: 'run_deep001',
    prompt: 'x',
    state: 'RUNNING',
    harnessIds: ['a'],
    steps: [
      {
        id: 's1',
        name: `n ${SECRET}`,
        error: `e ${SECRET}`,
        state: 'RUNNING',
        context: { deep: deepObject(12, SECRET) },
        limits: { deep: [deepObject(10, SECRET)] },
      },
    ],
    materials: [{ name: `m ${SECRET}`, nested: deepObject(12, SECRET) }],
    graph: { tasks: [] },
  });
  assert.equal(JSON.stringify(pub).includes(SECRET), false, '公开投影深层也不能泄露');
});

test('B2 /api/recovery：POST 返回 publicRun，GET entries 脱敏且条数有界', async (t) => {
  const dir = tempDir(t);
  const rawRun = {
    id: 'run_recsec01',
    state: 'RUNNING',
    mode: 'resume',
    prompt: `原始指令 ${SECRET}`,
    note: `说明 ${SECRET}`,
    cwd: dir,
    harnessIds: ['a'],
    steps: [
      {
        id: 's1',
        name: `步骤 ${SECRET}`,
        state: 'RUNNING',
        error: `错误 ${SECRET}`,
        output: `长输出 ${SECRET}`,
      },
    ],
    events: [{ seq: 1, kind: 'run', state: 'RUNNING', reason: `事件 ${SECRET}` }],
    internalSecret: SECRET,
  };
  const recovery = {
    recover: async () => ({ run: rawRun, plan: { reuse: [], rerun: ['a'] } }),
    scan: () =>
      Array.from({ length: 70 }, (_, index) => ({
        runId: `run_scan${String(index).padStart(4, '0')}`,
        prompt: `扫描提示 ${index} ${SECRET}`,
        cwd: dir,
        projectId: `prj_${SECRET}`,
        updatedAt: 'now',
        action: 'auto',
        reason: `原因 ${SECRET}`,
        blockedTasks: [`task-${SECRET}`],
      })),
    drop: () => ({ ok: true }),
  };
  const handle = createRecoveryRoutes({
    core: { recovery, checkpoints: { degraded: `降级 ${SECRET}` } },
  });
  const res = fakeRes();
  await handle(
    {
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('{}');
      },
    },
    res,
    {
      pathname: '/api/recovery/run_recsec01',
      method: 'POST',
    },
  );
  assert.equal(res.status, 201);
  const body = JSON.parse(res.body);
  assert.equal(body.run.id, 'run_recsec01');
  assert.equal(body.run.state, 'RUNNING');
  assert.equal(body.run.mode, 'resume');
  assert.equal('internalSecret' in body.run, false, '不能泄露 raw RunRecord 内部字段');
  assert.equal('output' in body.run.steps[0], false, 'publicRun step 投影不带原始 output');
  assert.equal(body.run.steps[0].outputLength, `长输出 ${SECRET}`.length);
  assert.equal(res.body.includes(SECRET), false, '恢复响应不能含 secret');
  assert.ok(Array.isArray(body.plan.rerun));

  // 409 需要人工确认：返回计划与稳定 code。
  const needsConfirmation = createRecoveryRoutes({
    core: {
      recovery: {
        recover: async () => ({
          needsConfirmation: true,
          error: `需要确认 ${SECRET}`,
          plan: { action: 'manual', reason: `确认 ${SECRET}` },
        }),
      },
    },
  });
  const confirmRes = fakeRes();
  await needsConfirmation(
    {
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('{}');
      },
    },
    confirmRes,
    { pathname: '/api/recovery/run_recsec01', method: 'POST' },
  );
  assert.equal(confirmRes.status, 409);
  const confirmBody = JSON.parse(confirmRes.body);
  assert.equal(confirmBody.code, 'recovery_needs_confirmation');
  assert.equal(confirmBody.plan.action, 'manual');
  assert.equal(confirmRes.body.includes(SECRET), false);

  // nothing 分支：200 + nothing:true。
  const nothing = createRecoveryRoutes({
    core: {
      recovery: {
        recover: async () => ({
          nothing: true,
          plan: { action: 'nothing', reason: `无需恢复 ${SECRET}` },
        }),
      },
    },
  });
  const nothingRes = fakeRes();
  await nothing(
    {
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('{}');
      },
    },
    nothingRes,
    { pathname: '/api/recovery/run_recsec01', method: 'POST' },
  );
  assert.equal(nothingRes.status, 200);
  const nothingBody = JSON.parse(nothingRes.body);
  assert.equal(nothingBody.nothing, true);
  assert.equal(nothingRes.body.includes(SECRET), false);

  const listRes = fakeRes();
  await handle({}, listRes, { pathname: '/api/recovery', method: 'GET' });
  const listed = JSON.parse(listRes.body);
  assert.ok(listed.entries.length <= 50, '恢复列表条目有界');
  assert.equal(listRes.body.includes(SECRET), false);
  assert.match(listed.degraded, /\[已隐藏/);
});

test('B2 /api/workflows/:id/run 返回 publicRun 投影而非 raw RunRecord', async (t) => {
  const dir = tempDir(t);
  const template = normalizeTemplate(
    {
      name: '安全测试流程',
      description: 'run 投影',
      defaults: { harnesses: ['a'], mode: 'lead', synthesize: false },
      graph: {
        tasks: [{ id: 't1', kind: 'agent', title: '任务', description: '做点事' }],
      },
    },
    { id: 'wf_abcdef12' },
  );
  const rawRun = {
    id: 'run_wfsec001',
    state: 'RUNNING',
    mode: 'lead',
    prompt: `工作流提示 ${SECRET}`,
    cwd: dir,
    harnessIds: ['a'],
    projectId: '',
    graph: {
      tasks: [
        {
          id: 't1',
          title: `标题 ${SECRET}`,
          description: `描述 ${SECRET}`,
          artifacts: [`a-${SECRET}.md`],
          when: { ref: 't0', op: 'contains', value: `条件 ${SECRET}`, negate: true },
          join: { mode: 'quorum', count: 2, done: 1, secret: SECRET },
        },
      ],
      nodeMap: { [`node-${SECRET}`]: [`t1-${SECRET}`] },
      progress: { [`metric-${SECRET}`]: 2 },
      extra: { secret: SECRET },
    },
    steps: [{ id: 's1', name: `步骤 ${SECRET}`, state: 'RUNNING', output: `输出 ${SECRET}` }],
    events: [{ seq: 1, kind: 'run', state: 'RUNNING', reason: `原因 ${SECRET}` }],
    internalSecret: SECRET,
  };
  const core = {
    workflows: { get: (id) => (id === template.id ? template : null) },
    config: {
      settings: { workspaceRoots: [dir] },
      mergeHarnesses: () => [{ merged: { id: 'a' } }],
      listHarnessesAsync: async () => [],
    },
    projects: { get: () => null, rootsFor: () => [dir] },
    orchestrator: { start: async () => rawRun },
  };
  const handle = createWorkflowRoutes({ core });
  const res = fakeRes();
  await handle(
    {
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('{"confirm":true}');
      },
    },
    res,
    { pathname: `/api/workflows/${template.id}/run`, method: 'POST' },
  );
  assert.equal(res.status, 201);
  const body = JSON.parse(res.body);
  assert.equal(body.run.id, 'run_wfsec001');
  assert.equal(body.run.state, 'RUNNING');
  assert.equal(body.run.mode, 'lead');
  assert.ok(body.run.graph);
  assert.equal(body.run.graph.tasks[0].when.op, 'contains');
  assert.equal(body.run.graph.tasks[0].when.value.includes(SECRET), false);
  assert.equal(body.run.graph.tasks[0].join.mode, 'quorum');
  assert.equal('secret' in body.run.graph.tasks[0].join, false);
  assert.equal('extra' in body.run.graph, false);
  assert.equal('internalSecret' in body.run, false);
  assert.equal(res.body.includes(SECRET), false);
});

test('N2/N3 CheckpointStore：旧检查点读取/列表脱敏，list 与 scan 上限有界', (t) => {
  const dir = tempDir(t);
  const checkpoints = new CheckpointStore(path.join(dir, 'checkpoints'));
  fs.mkdirSync(checkpoints.dir, { recursive: true });
  const rawOld = {
    schema: 1,
    runId: 'run_oldsec001',
    prompt: `旧提示 ${SECRET}`,
    cwd: `C:\\host\\${SECRET}`,
    mode: 'lead',
    harnessIds: ['a'],
    updatedAt: '2026-12-21T00:00:00.000Z',
    recovery: { state: 'failed', reason: `恢复 ${SECRET}`, attempt: 1 },
    design: { tasks: [{ id: 'n1', kind: 'agent', title: `设计 ${SECRET}`, description: `说明 ${SECRET}` }] },
    nodeMap: { [`node-${SECRET}`]: [`task-${SECRET}`] },
    progress: { total: 1, weird: `x ${SECRET}` },
    tasks: [
      {
        id: 'a',
        title: `任务 ${SECRET}`,
        description: `描述 ${SECRET}`,
        status: 'PENDING',
        error: `错误 ${SECRET}`,
        outputDigest: `摘要 ${SECRET}`,
        when: { ref: 'b', op: 'contains', value: `条件 ${SECRET}` },
        artifacts: [`art-${SECRET}.md`],
      },
    ],
  };
  fs.writeFileSync(path.join(checkpoints.dir, 'run_oldsec001.json'), JSON.stringify(rawOld));
  const read = checkpoints.read('run_oldsec001');
  assert.ok(read);
  assert.equal(JSON.stringify(read).includes(SECRET), false, 'read 旧检查点必须脱敏');
  assert.equal(read.tasks[0].status, 'PENDING');
  assert.deepEqual(Object.keys(read.nodeMap), ['node-[已隐藏:OpenAI 密钥]']);
  assert.equal('weird' in read.progress, false);

  // 写入 210 个不同检查点：默认 list 最多 50，显式更大也被封顶在 200。
  for (let index = 0; index < 210; index += 1) {
    const id = `run_many${String(index).padStart(4, '0')}`;
    const cp = {
      schema: 1,
      runId: id,
      prompt: `批量 ${index} ${SECRET}`,
      updatedAt: new Date(2026, 0, 1, 0, 0, index).toISOString(),
      tasks: [{ id: 'a', status: 'PENDING' }],
    };
    fs.writeFileSync(path.join(checkpoints.dir, `${id}.json`), JSON.stringify(cp));
  }
  const defaultList = checkpoints.list();
  assert.equal(defaultList.length, 50, '默认列表条数有上限');
  assert.equal(JSON.stringify(defaultList).includes(SECRET), false);
  const capped = checkpoints.list(9999);
  assert.ok(capped.length <= 200, '即使请求很大也封顶 200');
  assert.equal(checkpoints.list(5).length, 5, '支持显式 limit');

  // 旧检查点的 scan 路径也安全并限制条目数。
  const storeRuns = new Map();
  for (let index = 0; index < 210; index += 1) {
    const id = `run_many${String(index).padStart(4, '0')}`;
    storeRuns.set(id, { id, state: 'PENDING', cancelled: false, ownerPid: 0 });
  }
  const recovery = {
    checkpoints,
    store: { get: (id) => storeRuns.get(id) || null },
    orchestrator: { isRunning: () => false },
  };
  // 用真实 RecoveryManager 的方法验证 scan 上限行为（不触发网络）。
  const manager = new RecoveryManager({
    store: recovery.store,
    orchestrator: recovery.orchestrator,
    checkpoints,
  });
  const entries = manager.scan({ limit: 30 });
  assert.ok(entries.length > 0);
  assert.ok(entries.length <= 30, 'scan 条目数受 limit 约束');
  assert.equal(JSON.stringify(entries).includes(SECRET), false);
});

test('M1 publicRun/publicGraph 严格白名单：raw nodeMap/progress/extra/join/permission 不泄露', () => {
  const pub = publicRun({
    id: 'run_m1probe01',
    prompt: 'x',
    state: 'RUNNING',
    mode: `lead ${SECRET}`,
    harnessIds: ['a'],
    permission: {
      mode: 'workspace',
      roots: [`/roots/${SECRET}`],
      source: `src-${SECRET}`,
      acknowledgedAt: `2026-01-01 ${SECRET}`,
    },
    envPolicy: {
      h1: {
        passthrough: [`VAR-${SECRET}`],
        blocked: [`BLOCK-${SECRET}`],
        highPrivilege: [`HIGH-${SECRET}`],
      },
      ['__proto__']: { passthrough: [SECRET] },
    },
    graph: {
      tasks: [
        {
          id: `task-${SECRET}`,
          title: `标题 ${SECRET}`,
          description: `描述 ${SECRET}`,
          status: 'PENDING',
          join: { mode: 'quorum', count: 2, done: 1, secret: SECRET },
          when: { ref: 't0', op: 'contains', value: `条件 ${SECRET}`, negate: true },
        },
      ],
      nodeMap: { [`node-${SECRET}`]: [`task-${SECRET}`] },
      progress: { [`metric-${SECRET}`]: 3 },
      extra: { secret: SECRET },
      secretField: SECRET,
    },
  });
  const blob = JSON.stringify(pub);
  assert.equal(blob.includes(SECRET), false, 'publicRun 不能透传 raw graph/permission/envPolicy 的 secret');
  assert.equal('extra' in pub.graph, false);
  assert.equal('secretField' in pub.graph, false);
  assert.deepEqual(Object.keys(pub.graph.tasks[0].join).sort(), ['count', 'done', 'mode']);
  assert.equal(pub.graph.tasks[0].when.negate, true);
  assert.equal(publicRun({ graph: { tasks: 'not-array' } }).graph, null);
  // 原型不被污染，危险键不进入 envPolicy。
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal(Object.keys(pub.envPolicy).includes('__proto__'), false);
});

test('M2 Store ensureRun/peekRun 清洗旧/篡改磁盘记录，并保留合法字段', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'sessions.json');
  const store = new Store(file);
  const id1 = 'run_olddisk01';
  const id2 = 'run_olddisk02';
  fs.mkdirSync(path.join(dir, 'runs'), { recursive: true });
  const oldRun = (id) => ({
    id,
    state: 'FAILED',
    mode: 'lead',
    cwd: dir,
    threadId: id,
    turn: 1,
    harnessIds: ['a'],
    prompt: `旧提示 ${SECRET}`,
    noteParts: [{ code: `旧说明 ${SECRET}`, params: { nested: { list: [SECRET] } } }],
    quality: {
      verdict: 'defective',
      reasons: [`质量问题 ${SECRET}`],
      reasonItems: [{ id: `qi-${SECRET}`, taskId: `qt-${SECRET}`, params: { x: SECRET } }],
    },
    materials: [{ id: 'M1', name: `材料 ${SECRET}`, kind: 'file', status: 'ready', path: `/p/${SECRET}` }],
    graph: {
      tasks: [
        {
          id: 't1',
          title: `标题 ${SECRET}`,
          description: `描述 ${SECRET}`,
          status: 'PENDING',
          error: `错误 ${SECRET}`,
        },
      ],
      progress: { [`metric-${SECRET}`]: 2 },
      nodeMap: { [`node-${SECRET}`]: [`t1-${SECRET}`] },
    },
    steps: [
      {
        id: 's1',
        harnessId: `h-${SECRET}`,
        name: `名称 ${SECRET}`,
        label: `标签 ${SECRET}`,
        state: 'FAILED',
        error: `步骤错误 ${SECRET}`,
        reason: `步骤原因 ${SECRET}`,
        failure: { kind: 'timeout', reason: `失败 ${SECRET}`, retryable: true },
      },
    ],
    synthesis: {
      id: 'syn1',
      name: `汇总 ${SECRET}`,
      state: 'FAILED',
      failure: { kind: 'error', reason: `汇总失败 ${SECRET}`, retryable: false },
    },
    recovery: {
      state: 'failed',
      reason: `恢复失败 ${SECRET}`,
      counts: { [`count-${SECRET}`]: 2, ok: 1 },
    },
    permission: { mode: 'workspace', roots: [`/r/${SECRET}`], source: `src-${SECRET}` },
    envPolicy: { h1: { passthrough: [`VAR-${SECRET}`], blocked: [], highPrivilege: [] } },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  fs.writeFileSync(path.join(dir, 'runs', `${id1}.json`), JSON.stringify(oldRun(id1)));
  fs.writeFileSync(path.join(dir, 'runs', `${id2}.json`), JSON.stringify(oldRun(id2)));

  const ensured = store.ensureRun(id1);
  assert.ok(ensured, '合法 id 的记录应读入');
  assert.equal(JSON.stringify(ensured).includes(SECRET), false, 'ensureRun 不能把未清洗字段带进内存');
  assert.equal(ensured.threadId, id1);
  assert.equal(ensured.noteParts.length, 1);
  assert.equal(ensured.quality.verdict, 'defective');
  assert.equal(ensured.materials[0].id, 'M1');
  assert.equal(ensured.graph.tasks[0].id, 't1');
  assert.equal(ensured.graph.tasks[0].status, 'PENDING');
  assert.equal(ensured.steps[0].id, 's1');
  assert.equal(ensured.steps[0].failure.kind, 'timeout');
  assert.equal(ensured.steps[0].failure.retryable, true);
  assert.equal(ensured.synthesis.failure.kind, 'error');
  assert.equal(store.get(id1), ensured, 'ensureRun 应缓存已清洗记录');

  const peeked = store.peekRun(id2);
  assert.ok(peeked);
  assert.equal(store.get(id2), null, 'peekRun 不应把磁盘记录写入缓存');
  assert.equal(JSON.stringify(peeked).includes(SECRET), false, 'peekRun 也不能返回未清洗字段');
  assert.equal(peeked.graph.tasks[0].id, 't1');
  assert.match(peeked.graph.tasks[0].title, /\[已隐藏/);
});

test('L1 redactValue 数组/getter 抛错安全、预算截断有标记、长字符串有界脱敏', () => {
  const getterObject = { ok: `ok ${SECRET}` };
  Object.defineProperty(getterObject, 'bad', {
    enumerable: true,
    get() {
      throw new Error('boom');
    },
  });
  const safeObject = redactValue(getterObject);
  assert.equal(JSON.stringify(safeObject).includes(SECRET), false);
  assert.equal(safeObject.bad, '[无法读取]');

  const throwingArray = [SECRET];
  Object.defineProperty(throwingArray, 0, {
    enumerable: true,
    configurable: true,
    get() {
      throw new Error('boom');
    },
  });
  const safeArray = redactValue(throwingArray);
  assert.equal(safeArray[0], '[无法读取]');

  const truncated = redactValue(
    { list: Array.from({ length: 20 }, () => `v ${SECRET}`) },
    { maxNodes: 5, maxItems: 20 },
  );
  const truncatedBlob = JSON.stringify(truncated);
  assert.equal(truncatedBlob.includes(SECRET), false);
  assert.match(truncatedBlob, /\[已省略:内容过多\]/);

  const huge = `${'a'.repeat(500_000)}${SECRET}`;
  const bounded = redactBoundedText(huge, 100);
  assert.equal(bounded.length <= 100, true);
  assert.equal(bounded.includes(SECRET), false);
  const boundary = redactBoundedText(`${'a'.repeat(95)}${SECRET}`, 100);
  assert.equal(boundary.includes(SECRET), false);
  assert.equal(boundary.includes('sk-abcdefghij'), false, '跨截断边界的凭据也不能漏出前缀');

  // sanitizeNoteParams 遇到恶意 getter 时降级为安全对象而不是抛出。
  const params = sanitizeNoteParams(getterObject);
  assert.equal(typeof params, 'object');
  assert.equal(JSON.stringify(params).includes(SECRET), false);
});

test('L5 CheckpointStore.list 总字节预算：超过预算停止解析（保留最新优先）', (t) => {
  const dir = tempDir(t);
  const checkpoints = new CheckpointStore(path.join(dir, 'checkpoints'));
  const ids = ['run_byte0001', 'run_byte0002', 'run_byte0003', 'run_byte0004', 'run_byte0005'];
  for (const [index, id] of ids.entries()) {
    checkpoints.write(
      { id, state: 'FAILED', cwd: dir, prompt: `批次 ${index}` },
      {
        tasks: [
          {
            id: 'a',
            title: `任务 ${index}`,
            description: '描述'.repeat(240),
            status: 'PENDING',
          },
        ],
        progress: { total: 1 },
      },
    );
    const full = path.join(checkpoints.dir, `${id}.json`);
    const stamp = new Date(Date.now() + index * 1000);
    fs.utimesSync(full, stamp, stamp);
  }
  const sizes = ids.map((id) => fs.statSync(path.join(checkpoints.dir, `${id}.json`)).size);
  // 按 mtime 最新是最后一个；预算只够读最新两份。
  const budget = sizes[sizes.length - 1] + sizes[sizes.length - 2];
  const bounded = new CheckpointStore(checkpoints.dir, { maxListBytes: budget });
  const listed = bounded.list(10);
  assert.equal(listed.length, 2, '总字节预算用完后应停止解析');
  assert.deepEqual(listed.map((item) => item.runId).sort(), ['run_byte0004', 'run_byte0005']);
  assert.equal(checkpoints.list(10).length, 5, '默认预算下仍能列出全部小文件');
});
