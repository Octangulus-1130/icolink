/**
 * 批次 6B：受控插话/纠偏（steer）最小版本。
 *
 * 覆盖：
 * 1. 脱敏/去控制字符/有界清洗（steerLog ≤20 条、单条 ≤2000 字、旧 nodeId 记录兼容）；
 * 2. 提示词预算优先保留 `## 用户插话（优先遵守）` 段；
 * 3. 检查点注入：主管/任务节点启动前、接力下一棒（含 relaySegments）、圆桌下一轮、汇总开始前；
 * 4. API 契约：校验错误码、终态/跨进程所有权拒绝、项目范围、限流、审计不含正文；
 * 5. 与 H2 followup/取消的关系：未消费插话收口为 discarded/expired，不重复注入。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { Orchestrator } from '../src/orchestrator.js';
import { Store, publicRun } from '../src/store.js';
import { sanitizeSteerLog } from '../src/store/sanitizers.js';
import { fitPromptForArgv, STRATEGY_PROMPT_CAP } from '../src/orchestrator/prompts.js';
import { startServer } from '../src/server.js';
import { translateErrorCode } from '../public/error-i18n.js';

const SECRET = 'sk-steer-secret-1234567890abcdef';
const HEADING = '## 用户插话（优先遵守）';

function tempDir(t, prefix = 'icolink-steer-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function tempStore(t) {
  const file = path.join(os.tmpdir(), `icolink-steer-${randomUUID()}.json`);
  t.after(() => {
    try {
      fs.unlinkSync(file);
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(`${file}.runs`, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });
  return new Store(file);
}

function makeHarness(id, name = id) {
  return { id, name, monogram: name.slice(0, 2), detected: true, timeoutMs: 60_000 };
}

function fakeConfig(harnesses, roots) {
  const config = {
    settings: {
      maxConcurrent: 4,
      defaultTimeoutMs: 60_000,
      workspaceRoots: roots,
      sandbox: { mode: 'off' },
      budget: {},
      empiricalScoring: { enabled: false },
      qualityModelReview: false,
    },
    findHarness: (id) => harnesses.find((item) => item.id === id) || null,
    runtimeSecrets: () => ({}),
    listHarnessesAsync: async () => harnesses.map((item) => ({ ...item })),
    mergeHarnesses: () => harnesses.map((item) => ({ merged: { ...item } })),
    updateSettings: (patch) => {
      Object.assign(config.settings, patch || {});
      return config.settings;
    },
    capabilityProfiles: () => ({}),
    secretsSummary: () => ({ detected: [], missing: [] }),
    bridgeEndpoint: () => '',
  };
  return config;
}

const ok = (harness, text = `${harness.name} 的产出`, extra = {}) => ({
  state: 'COMPLETED',
  reason: 'ok',
  output: text,
  exitCode: 0,
  durationMs: 3,
  error: '',
  truncated: false,
  stdinMode: false,
  ...extra,
});

async function waitRun(store, id) {
  for (let index = 0; index < 1200; index += 1) {
    const run = store.get(id);
    if (run && ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(run.state)) return run;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('运行没有在预期时间内结束');
}

function bench(t, { harnesses, execute }) {
  const dir = tempDir(t);
  const store = tempStore(t);
  const audits = [];
  const config = fakeConfig(harnesses, [dir]);
  const orchestrator = new Orchestrator({
    store,
    config,
    board: null,
    audit: { append: (record) => audits.push(record) },
    execute,
  });
  return {
    dir,
    store,
    config,
    orchestrator,
    audits,
    async start(input) {
      const run = await orchestrator.start({
        cwd: dir,
        harnessIds: harnesses.map((item) => item.id),
        ...input,
      });
      return run;
    },
    async run(input) {
      const run = await this.start(input);
      return waitRun(store, run.id);
    },
  };
}

/* ── 清洗与有界 ───────────────────────────────────────── */

test('steer 清洗：去控制字符/脱敏/≤2000/≤20 条，保留 applied 字段并兼容旧 nodeId 记录', () => {
  assert.deepEqual(sanitizeSteerLog(undefined), []);
  const many = Array.from({ length: 25 }, (_, index) => ({
    id: `steer_${index}`,
    at: '2026-12-27T00:00:00.000Z',
    target: 'run',
    text: `第 ${index} 条`,
    status: 'queued',
  }));
  const bounded = sanitizeSteerLog(many);
  assert.equal(bounded.length, 20, 'steerLog 最多 20 条');
  assert.equal(bounded[0].id, 'steer_5', '超出时丢弃最旧记录');
  assert.equal(bounded[19].id, 'steer_24');

  const list = sanitizeSteerLog([
    {
      id: 'steer_legacy',
      at: '2026-12-27T00:00:00.000Z',
      nodeId: 't1',
      text: `请检查\u0000\u0007 ${SECRET} ${'长'.repeat(3000)}`,
      status: 'queued',
    },
    {
      id: 'steer_applied',
      at: '2026-12-27T00:00:01.000Z',
      target: 'run',
      text: '按新格式输出',
      status: 'applied',
      appliedAt: '2026-12-27T00:00:02.000Z',
      appliedStepId: 'stp_abc',
    },
    {
      id: 'steer_cancel_legacy',
      at: '2026-12-27T00:00:03.000Z',
      target: 'run',
      text: '旧取消状态',
      status: 'cancelled',
    },
    {
      id: 'steer_old',
      at: '2026-12-27T00:00:04.000Z',
      target: 'run',
      text: '没有状态字段的旧记录',
    },
  ]);
  assert.equal(list.length, 4);
  assert.equal(list[0].target, 't1', '旧 nodeId 记录归一为 target');
  assert.equal(list[0].nodeId, 't1', '保留 nodeId 兼容旧读取方');
  assert.ok(list[0].text.length <= 2000);
  assert.equal(list[0].text.includes(SECRET), false, '插话正文脱敏');
  assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(list[0].text), false);
  assert.equal(list[1].status, 'applied');
  assert.equal(list[1].appliedAt, '2026-12-27T00:00:02.000Z');
  assert.equal(list[1].appliedStepId, 'stp_abc');
  assert.equal(list[2].status, 'discarded', '旧 cancelled 归一为 discarded');
  assert.equal(list[3].status, 'queued', '缺状态默认 queued');
});

test('publicRun 暴露有界 steerLog，旧记录无字段时为空数组', () => {
  const old = publicRun({
    id: 'run_steer_old',
    prompt: '旧记录',
    harnessIds: ['a'],
    state: 'COMPLETED',
    mode: 'lead',
    createdAt: '2026-12-27T00:00:00.000Z',
    updatedAt: '2026-12-27T00:00:01.000Z',
  });
  assert.deepEqual(old.steerLog, []);
  const view = publicRun({
    id: 'run_steer_new',
    prompt: '新记录',
    harnessIds: ['a'],
    state: 'RUNNING',
    mode: 'lead',
    createdAt: '2026-12-27T00:00:00.000Z',
    updatedAt: '2026-12-27T00:00:01.000Z',
    steerLog: [
      { id: 's1', at: '2026-12-27T00:00:02.000Z', target: 'run', text: `内容 ${SECRET}`, status: 'queued' },
    ],
  });
  assert.equal(view.steerLog.length, 1);
  assert.equal(view.steerLog[0].text.includes(SECRET), false);
  assert.ok(JSON.stringify(view.steerLog).length < 4000);
});

/* ── 提示词预算优先保留 ───────────────────────────────── */

test('fitPromptForArgv：超长时优先保留用户插话段，压缩其余正文', () => {
  const base = `任务说明：${'背景'.repeat(1200)}`;
  const steer = `${HEADING}\n\n下一步请用表格输出，并保留来源编号`;
  const prompt = `${base}\n\n${steer}`;
  const fitted = fitPromptForArgv(prompt, { limit: 600 });
  assert.ok(fitted.length <= 600, `长度 ${fitted.length} 应 ≤ 600`);
  assert.ok(fitted.includes(HEADING), '插话标题必须保留');
  assert.ok(fitted.includes('下一步请用表格输出，并保留来源编号'), '插话正文必须保留');
  assert.ok(fitted.length < prompt.length, '总长度收紧');
  assert.ok((fitted.match(/背景/g) || []).length < 300, '超长正文被大幅压缩');

  const strategy = fitPromptForArgv(`${'策略'.repeat(11_000)}\n\n${steer}`, {
    limit: STRATEGY_PROMPT_CAP,
  });
  assert.ok(strategy.length <= STRATEGY_PROMPT_CAP);
  assert.ok(strategy.includes(HEADING));
  assert.ok(strategy.includes('下一步请用表格输出'));
});

/* ── 检查点注入 ───────────────────────────────────────── */

test('检查点（主管/任务节点）：只在下一次步骤开始前注入，不改正在运行的步骤，应用后落盘并审计', async (t) => {
  const harnesses = [makeHarness('a', '主管'), makeHarness('b', '执行')];
  const seen = [];
  let env = null;
  const execute = async ({ harness, prompt }) => {
    seen.push({ id: harness.id, prompt });
    if (prompt.includes('只负责拆解')) {
      return ok(
        harness,
        JSON.stringify({
          tasks: [
            {
              id: 't1',
              title: '第一件事',
              description: '做第一件事',
              assignedHarness: 'b',
              dependencies: [],
              requires: [],
              expectedOutput: ['a.txt'],
            },
            {
              id: 't2',
              title: '第二件事',
              description: '做第二件事',
              assignedHarness: 'b',
              dependencies: ['t1'],
              requires: [],
              expectedOutput: ['b.txt'],
            },
          ],
        }),
      );
    }
    if (prompt.includes('做第一件事')) {
      const active = env.store.list(5)[0];
      env.orchestrator.queueSteer(active.id, { text: '下一步请用表格输出，并列出证据', target: 'run' });
      return ok(harness, '第一件事完成');
    }
    return ok(harness, '第二件事完成');
  };
  env = bench(t, { harnesses, execute });
  const run = await env.run({
    prompt: '完成两件事',
    mode: 'lead',
    rounds: 1,
    synthesize: false,
  });
  assert.equal(run.state, 'COMPLETED');
  const t1Prompt = seen.find((item) => item.prompt.includes('做第一件事'))?.prompt || '';
  const t2Prompt = seen.find((item) => item.prompt.includes('做第二件事'))?.prompt || '';
  assert.ok(t1Prompt.length > 0 && t2Prompt.length > 0);
  assert.equal(t1Prompt.includes(HEADING), false, '正在运行的步骤不改写');
  assert.ok(t2Prompt.includes(HEADING), '下一步开始时注入用户插话段');
  assert.ok(t2Prompt.includes('下一步请用表格输出，并列出证据'));
  assert.match(t2Prompt, /用户指令/);
  assert.match(t2Prompt, /不能绕过权限、沙箱、预算与安全边界/);

  const entry = run.steerLog.find((item) => item.text.includes('下一步请用表格输出'));
  const t2Step = run.steps.find((step) => step.taskId === 't2');
  assert.equal(entry.status, 'applied');
  assert.equal(entry.appliedStepId, t2Step.id);
  assert.ok(entry.appliedAt, '应用时间落盘');

  const appliedAudit = env.audits.find((record) => record.event === 'steer.applied');
  assert.ok(appliedAudit, '写入 steer.applied 审计');
  assert.equal(appliedAudit.detail.steerId, entry.id);
  assert.equal(appliedAudit.detail.target, 'run');
  assert.equal(appliedAudit.detail.chars, entry.text.length);
  assert.equal(appliedAudit.detail.stepId, t2Step.id);
  assert.equal(JSON.stringify(appliedAudit).includes('下一步请用表格'), false, '审计绝不写插话正文');

  const event = (run.events || []).find((item) => item.code === 'steer.applied');
  assert.ok(event, 'run.events 记录 steer.applied');
  assert.equal(event.stepId, t2Step.id);
  assert.equal(JSON.stringify(event).includes('下一步请用表格'), false);
  assert.ok((run.events || []).length <= 200);
});

test('检查点（任务目标）：target=taskId 只在目标任务开始前注入；运行中目标已启动则收口为 expired', async (t) => {
  const harnesses = [makeHarness('a', '主管'), makeHarness('b', '执行')];
  const seen = [];
  let env = null;
  const execute = async ({ harness, prompt }) => {
    seen.push(prompt);
    if (prompt.includes('只负责拆解')) {
      return ok(
        harness,
        JSON.stringify({
          tasks: [
            {
              id: 't1',
              title: '第一件事',
              description: '做第一件事',
              assignedHarness: 'b',
              dependencies: [],
              requires: [],
              expectedOutput: ['a.txt'],
            },
            {
              id: 't2',
              title: '第二件事',
              description: '做第二件事',
              assignedHarness: 'b',
              dependencies: ['t1'],
              requires: [],
              expectedOutput: ['b.txt'],
            },
          ],
        }),
      );
    }
    if (prompt.includes('做第一件事')) {
      const active = env.store.list(5)[0];
      env.orchestrator.queueSteer(active.id, { text: '给已经运行的 t1 的插话', target: 't1' });
      return ok(harness, '第一件事完成');
    }
    return ok(harness, '第二件事完成');
  };
  env = bench(t, { harnesses, execute });
  const run = await env.run({
    prompt: '完成两件事',
    mode: 'lead',
    rounds: 1,
    synthesize: false,
  });
  assert.equal(run.state, 'COMPLETED');
  const t2Prompt = seen.find((item) => item.includes('做第二件事')) || '';
  assert.equal(t2Prompt.includes('给已经运行的 t1 的插话'), false, '目标 t1 的插话不能注入到 t2');
  const entry = run.steerLog.find((item) => item.text.includes('给已经运行的 t1 的插话'));
  assert.equal(entry.status, 'expired', '未消费的排队插话在运行结束时过期');
});

test('检查点（接力 relaySegments）：下一棒开始时注入，正在跑的这一棒不被改动', async (t) => {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const seen = [];
  let env = null;
  const execute = async ({ harness, prompt }) => {
    seen.push({ id: harness.id, prompt });
    if (harness.id === 'a') {
      const active = env.store.list(5)[0];
      env.orchestrator.queueSteer(active.id, { text: '下一棒请先给结论再给证据', target: 'run' });
      return ok(harness, '摘要：已调研现有接口\n证据/文件：src/a.js');
    }
    return ok(harness, '实现完成');
  };
  env = bench(t, { harnesses, execute });
  const run = await env.run({
    prompt: '接力完成任务',
    mode: 'relay',
    synthesize: false,
    relaySegments: [
      { harnessId: 'a', objective: '调研接口', role: '调研者' },
      { harnessId: 'b', objective: '实现改造', role: '实现者' },
    ],
  });
  assert.equal(run.state, 'COMPLETED');
  const first = seen.find((item) => item.id === 'a')?.prompt || '';
  const second = seen.find((item) => item.id === 'b')?.prompt || '';
  assert.equal(first.includes('下一棒请先给结论再给证据'), false, '当前棒不被改写');
  assert.ok(second.includes(HEADING), '下一棒开始前注入');
  assert.ok(second.includes('下一棒请先给结论再给证据'));
  assert.match(second, /本棒职责|实现者/, '原有接力职责提示保持');
  assert.ok(second.length <= STRATEGY_PROMPT_CAP);
  const entry = run.steerLog.find((item) => item.status === 'applied');
  const secondStep = run.steps.find((step) => step.harnessId === 'b');
  assert.equal(entry.appliedStepId, secondStep.id);
});

test('检查点（圆桌下一轮）：下一轮所有参与者都收到插话，只消费一次', async (t) => {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const seen = [];
  let env = null;
  const execute = async ({ harness, prompt }) => {
    seen.push({ id: harness.id, prompt });
    const isRound2 = prompt.includes('这是第 2 轮');
    if (!isRound2 && harness.id === 'a') {
      const active = env.store.list(5)[0];
      env.orchestrator.queueSteer(active.id, { text: '第二轮请给出风险清单', target: 'run' });
    }
    return ok(harness, isRound2 ? '第二轮结论 [共识]' : '第一轮观点，继续讨论');
  };
  env = bench(t, { harnesses, execute });
  const run = await env.run({
    prompt: '圆桌讨论',
    mode: 'roundtable',
    rounds: 2,
    synthesize: false,
  });
  assert.equal(run.state, 'COMPLETED');
  const round1 = seen.filter((item) => !item.prompt.includes('这是第 2 轮'));
  const round2 = seen.filter((item) => item.prompt.includes('这是第 2 轮'));
  assert.equal(round1.length, 2);
  assert.equal(round2.length, 2);
  for (const item of round1) {
    assert.equal(item.prompt.includes('第二轮请给出风险清单'), false, '第 1 轮不注入后续插话');
  }
  for (const item of round2) {
    assert.ok(item.prompt.includes(HEADING), '第 2 轮每位参与者都注入');
    assert.ok(item.prompt.includes('第二轮请给出风险清单'));
  }
  const applied = run.steerLog.filter((item) => item.status === 'applied');
  assert.equal(applied.length, 1, '同一条插话只消费一次');
  const round2StepIds = run.steps.filter((step) => Number(step.round) === 2).map((step) => step.id);
  assert.ok(round2StepIds.includes(applied[0].appliedStepId), 'appliedStepId 指向本轮实际步骤');
  const events = (run.events || []).filter((item) => item.code === 'steer.applied');
  assert.equal(events.length, 1, '只记一条 steer.applied 事件');
});

test('检查点（汇总开始前）：只注入汇总提示词，不改参与者步骤', async (t) => {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const seen = [];
  let env = null;
  const execute = async ({ harness, prompt }) => {
    seen.push({ id: harness.id, prompt });
    if (!prompt.includes('你是这次协作的汇总者')) {
      if (harness.id === 'a') {
        const active = env.store.list(5)[0];
        env.orchestrator.queueSteer(active.id, { text: '汇总时先给结论再列风险', target: 'run' });
      }
      return ok(harness, `${harness.name} 的结论产出`);
    }
    return ok(harness, '汇总完成');
  };
  env = bench(t, { harnesses, execute });
  const run = await env.run({
    prompt: '广播并汇总',
    mode: 'broadcast',
    synthesize: true,
  });
  assert.equal(run.state, 'COMPLETED');
  const participantPrompts = seen.filter((item) => !item.prompt.includes('你是这次协作的汇总者'));
  const synthesisPrompt = seen.find((item) => item.prompt.includes('你是这次协作的汇总者'))?.prompt || '';
  assert.equal(participantPrompts.length, 2);
  for (const item of participantPrompts) {
    assert.equal(item.prompt.includes('汇总时先给结论再列风险'), false, '参与者步骤不注入汇总前插话');
  }
  assert.ok(synthesisPrompt.includes(HEADING), '汇总开始前注入');
  assert.ok(synthesisPrompt.includes('汇总时先给结论再列风险'));
  const entry = run.steerLog.find((item) => item.status === 'applied');
  assert.equal(entry.appliedStepId, run.synthesis.id);
  const audit = env.audits.find((record) => record.event === 'steer.applied');
  assert.ok(audit && audit.detail.stepId === run.synthesis.id);
  assert.equal(JSON.stringify(audit).includes('汇总时先给结论'), false);
});

/* ── API 契约与安全 ───────────────────────────────────── */

async function bootApi(t, { execute } = {}) {
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const env = bench(t, { harnesses, execute: execute || (async ({ harness }) => ok(harness)) });
  env.audits.length = 0;
  const projects = { get: () => null, rootsFor: (_p, roots) => roots || [env.dir], list: () => [] };
  const core = {
    store: env.store,
    config: env.config,
    orchestrator: env.orchestrator,
    projects,
    audit: { append: (record) => env.audits.push(record) },
  };
  env.core = core;
  env.projects = projects;
  const token = 'steer-token-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  env.base = `http://127.0.0.1:${server.port}`;
  env.token = token;
  env.seedRun = (over = {}) => {
    const run = env.store.createRun({
      prompt: '插话测试运行',
      mode: 'lead',
      cwd: env.dir,
      workspace: env.dir,
      harnessIds: ['a', 'b'],
      graph: {
        tasks: [
          {
            id: 't1',
            title: '第一件事',
            description: '做第一件事',
            status: 'RUNNING',
            assignedHarness: 'a',
          },
          {
            id: 't2',
            title: '第二件事',
            description: '做第二件事',
            status: 'PENDING',
            assignedHarness: 'b',
            dependencies: ['t1'],
          },
        ],
        nodeMap: {},
        ok: false,
      },
      ...over,
    });
    env.store.updateRun(run.id, { state: 'RUNNING', startedAt: new Date().toISOString() });
    return env.store.get(run.id);
  };
  env.postSteer = async (runId, body) => {
    const response = await fetch(`${env.base}/api/runs/${runId}/steer`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  env.getSteer = async (runId) => {
    const response = await fetch(`${env.base}/api/runs/${runId}/steer`, {
      headers: { Authorization: `Bearer ${env.token}` },
    });
    return { status: response.status, body: await response.json() };
  };
  return env;
}

test('Steer API：排队/查询/脱敏/审计只记 ID 与字符数，不写正文', async (t) => {
  const env = await bootApi(t);
  const run = env.seedRun();
  const text = `请优先检查\u0000 登录 并脱敏 ${SECRET}`;
  const created = await env.postSteer(run.id, { text });
  assert.equal(created.status, 201);
  const steer = created.body.steer;
  assert.ok(steer && steer.id.startsWith('steer_'));
  assert.equal(steer.status, 'queued');
  assert.equal(steer.target, 'run');
  assert.equal(steer.text.includes(SECRET), false, '响应与落盘已脱敏');
  assert.equal(/[\u0000-\u0008]/.test(steer.text), false, '控制字符已去掉');
  assert.equal(created.body.run.id, run.id);
  assert.equal(created.body.run.steerLog.length, 1);
  assert.equal(created.body.steerLog.length, 1);

  const fetched = await env.getSteer(run.id);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.runId, run.id);
  assert.equal(fetched.body.steerLog.length, 1);
  assert.equal(fetched.body.queued.length, 1);
  assert.equal(fetched.body.limits.maxEntries, 20);
  assert.equal(fetched.body.limits.maxTextChars, 2000);

  const queuedAudit = env.audits.find((record) => record.event === 'steer.queued');
  assert.ok(queuedAudit, '写 steer.queued 审计');
  assert.equal(queuedAudit.detail.steerId, steer.id);
  assert.equal(queuedAudit.detail.target, 'run');
  assert.equal(queuedAudit.detail.chars, steer.text.length);
  const serializedDetail = JSON.stringify(queuedAudit.detail);
  assert.equal(serializedDetail.includes('请优先检查'), false, '审计不含插话正文');
  assert.equal(serializedDetail.includes(SECRET), false);

  const targeted = await env.postSteer(run.id, { text: '只给 t2 的补充', target: 't2' });
  assert.equal(targeted.status, 201);
  assert.equal(targeted.body.steer.target, 't2');
});

test('Steer API：参数校验明确 400；未知运行 404；终态 409；跨进程所有权 409', async (t) => {
  const env = await bootApi(t);
  const run = env.seedRun();
  assert.equal((await env.postSteer(run.id, { text: '' })).body.code, 'steer_text_required');
  assert.equal((await env.postSteer(run.id, {})).status, 400);
  assert.equal((await env.postSteer(run.id, { text: 'x'.repeat(2001) })).body.code, 'steer_text_too_long');
  assert.equal(
    (await env.postSteer(run.id, { text: '正常内容', target: 'no_such_task' })).body.code,
    'steer_target_invalid',
  );
  assert.equal(
    (await env.postSteer(run.id, { text: '正常内容', mode: 'realtime' })).body.code,
    'steer_mode_invalid',
  );
  const emptyResponse = await env.postSteer(run.id, { text: '   ' });
  assert.equal(emptyResponse.status, 400);
  assert.equal(emptyResponse.body.code, 'steer_text_required');
  assert.equal(env.store.get(run.id).steerLog?.length || 0, 0, '非法请求不落盘');

  const missing = await env.postSteer('run_missing999', { text: '你好' });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'run_missing');
  const missingGet = await env.getSteer('run_missing999');
  assert.equal(missingGet.status, 404);

  const done = env.seedRun({ prompt: '已结束的运行' });
  env.store.finishRun(done.id, 'COMPLETED', '', 'ok');
  const terminal = await env.postSteer(done.id, { text: '结束后不能插话' });
  assert.equal(terminal.status, 409);
  assert.equal(terminal.body.code, 'run_finished');
  assert.equal((await env.getSteer(done.id)).status, 200, '终态仍可查看历史队列');

  const foreign = env.seedRun({ prompt: '别的进程持有' });
  env.store.updateRun(foreign.id, { ownerPid: process.ppid });
  const owned = await env.postSteer(foreign.id, { text: '不能改别人进程的队列' });
  assert.equal(owned.status, 409);
  assert.equal(owned.body.code, 'run_owned_elsewhere');
  assert.equal(env.store.get(foreign.id).steerLog?.length || 0, 0, '跨进程拒绝不写本地记录');
});

test('Steer API：项目范围与限流与既有路由一致；新错误码有英文文案', async (t) => {
  const env = await bootApi(t);
  const run = env.seedRun();
  const mismatch = await env.postSteer(run.id, { text: '你好', projectId: 'prj_other00001' });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.body.code, 'steer_project_mismatch');

  const scoped = env.seedRun({ projectId: 'prj_steer000001' });
  const missingProject = await env.postSteer(scoped.id, { text: '你好' });
  assert.equal(missingProject.status, 404);
  assert.equal(missingProject.body.code, 'project_missing');
  assert.equal((await env.getSteer(scoped.id)).status, 404);

  const archived = env.seedRun({ projectId: 'prj_steer000002' });
  env.projects.get = () => ({ id: 'prj_steer000002', archivedAt: '2026-12-27T00:00:00.000Z' });
  const archivedRes = await env.postSteer(archived.id, { text: '你好' });
  assert.equal(archivedRes.status, 409);
  assert.equal(archivedRes.body.code, 'project_archived');
  env.projects.get = () => null;

  const rateEnv = await bootApi(t);
  const rateRun = rateEnv.seedRun();
  let last = null;
  for (let index = 0; index < 21; index += 1) {
    last = await rateEnv.postSteer(rateRun.id, { text: '' });
  }
  assert.equal(last.status, 429);
  assert.equal(last.body.code, 'rate_limited');

  for (const code of [
    'steer_text_required',
    'steer_text_too_long',
    'steer_target_invalid',
    'steer_mode_invalid',
    'steer_project_mismatch',
    'steer_unavailable',
  ]) {
    const en = translateErrorCode(code, '中文', 'en');
    assert.ok(en && !en.includes('中文') && en !== `${code}.`, `${code} 需要登记英文文案`);
  }
  const auditSource = fs.readFileSync(new URL('../public/app/controllers/audit.js', import.meta.url), 'utf8');
  assert.match(auditSource, /'steer\.queued'/);
  assert.match(auditSource, /'steer\.applied'/);
});

test('Steer API：队列有界 ≤20 条，超出丢弃最旧条目', async (t) => {
  const env = await bootApi(t);
  const run = env.seedRun();
  // 路由写限流是 20 次/分钟；这里直接走编排层排队验证队列上限（API 限流另有测试）。
  for (let index = 0; index < 21; index += 1) {
    const result = env.orchestrator.queueSteer(run.id, { text: `第 ${index} 条插话` });
    assert.equal(result.steer.status, 'queued');
  }
  const stored = env.store.get(run.id).steerLog;
  assert.equal(stored.length, 20);
  assert.ok(stored[0].text.includes('第 1 条'));
  assert.ok(stored[19].text.includes('第 20 条'));
  const fetched = await env.getSteer(run.id);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.steerLog.length, 20);
});

/* ── 与取消 / H2 followup 的关系 ─────────────────────── */

test('取消与 H2 followup：排队未消费的插话收口为 discarded，已应用记录保留且不重复注入', async (t) => {
  const harnesses = [makeHarness('a', '甲')];
  const env = bench(t, { harnesses, execute: async ({ harness }) => ok(harness) });
  const run = env.store.createRun({
    prompt: '待取消运行',
    mode: 'broadcast',
    cwd: env.dir,
    workspace: env.dir,
    harnessIds: ['a'],
  });
  env.store.updateRun(run.id, { state: 'RUNNING', startedAt: new Date().toISOString() });
  const applied = await env.orchestrator.queueSteer(run.id, { text: '已应用的旧插话' });
  assert.equal(applied.steer.status, 'queued');
  env.store.updateRun(run.id, {
    steerLog: env.store
      .get(run.id)
      .steerLog.map((item) => ({ ...item, status: 'applied', appliedStepId: 'stp_old' })),
  });
  await env.orchestrator.queueSteer(run.id, { text: '还没生效的插话' });
  env.orchestrator.cancel(run.id, { reason: 'followup', followup: { state: 'interrupted' } });
  const after = env.store.get(run.id);
  assert.equal(after.state, 'CANCELLED');
  const oldApplied = after.steerLog.find((item) => item.text === '已应用的旧插话');
  const queued = after.steerLog.find((item) => item.text === '还没生效的插话');
  assert.equal(oldApplied.status, 'applied', '已应用记录不被取消改写');
  assert.equal(queued.status, 'discarded', 'followup 打断时未消费插话丢弃');
  assert.equal(queued.reason, 'followup');
});
