import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Store, publicRun } from '../src/store.js';
import { AuditLog } from '../src/audit/log.js';
import { createAuditSink } from '../src/audit/from-store.js';
import { STATES } from '../src/status.js';

function tempDir(t, prefix = 'icolink-sink-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function readRecords(dir) {
  const auditDir = path.join(dir, 'audit');
  if (!fs.existsSync(auditDir)) return [];
  return fs
    .readdirSync(auditDir)
    .filter((name) => name.endsWith('.jsonl'))
    .sort()
    .flatMap((name) =>
      fs
        .readFileSync(path.join(auditDir, name), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    );
}

function boot(t) {
  const dir = tempDir(t);
  const log = new AuditLog(path.join(dir, 'audit'), {
    now: () => new Date('2026-02-27T10:00:00Z'),
  });
  const store = new Store(path.join(dir, 'sessions.json'));
  store.observer = createAuditSink({ audit: log });
  return { dir, log, store };
}

function budget(used, status = 'ok') {
  return {
    policy: 'stop',
    limits: { maxRounds: 4 },
    usage: [
      {
        key: 'rounds',
        label: '轮数',
        unit: '轮',
        limit: 4,
        used,
        source: 'measured',
        status,
      },
    ],
  };
}

test('审计接线：一次完整运行产出 创建→排队→启动→停止→收尾', (t) => {
  const { dir, store } = boot(t);
  const run = store.createRun({
    prompt: '把资料整理成结论',
    mode: 'broadcast',
    cwd: dir,
    harnessIds: ['claude'],
  });
  const step = store.addStep(run.id, { harnessId: 'claude', name: '成员一', role: 'member' });
  store.updateStep(run.id, step.id, { state: STATES.QUEUED });
  store.updateStep(run.id, step.id, {
    state: STATES.RUNNING,
    startedAt: new Date().toISOString(),
  });
  store.updateStep(run.id, step.id, {
    state: STATES.COMPLETED,
    endedAt: new Date().toISOString(),
    durationMs: 1234,
  });
  store.finishRun(run.id, STATES.COMPLETED, '', 'ok');

  const events = readRecords(dir).map((item) => item.event);
  assert.deepEqual(events, ['run.created', 'agent.queue', 'agent.spawn', 'agent.stop', 'run.end']);
  const spawn = readRecords(dir).find((item) => item.event === 'agent.spawn');
  assert.equal(spawn.scope.runId, run.id);
  assert.equal(spawn.scope.harnessId, 'claude');
  assert.equal(spawn.scope.stepId, step.id);
});

test('审计接线：状态机拒绝的回退单独记一条 rejected', (t) => {
  const { dir, store } = boot(t);
  const run = store.createRun({ prompt: 'x', mode: 'broadcast', cwd: dir, harnessIds: ['a'] });
  const step = store.addStep(run.id, { harnessId: 'a', name: 's' });
  store.updateStep(run.id, step.id, { state: STATES.RUNNING });
  store.updateStep(run.id, step.id, { state: STATES.COMPLETED });
  store.updateStep(run.id, step.id, { state: STATES.RUNNING });

  const stateEvents = readRecords(dir).filter((item) => item.type === 'agent');
  const rejected = stateEvents.find((item) => item.detail?.rejected === true);
  assert.ok(rejected, '拒绝的状态回退必须留下记录');
  assert.equal(rejected.event, 'agent.queue');
  assert.equal(rejected.detail.attempted, STATES.RUNNING);
});

test('审计接线：预算快照按指纹去重，同样的用量只记一条', (t) => {
  const { dir, store } = boot(t);
  const run = store.createRun({ prompt: 'x', mode: 'broadcast', cwd: dir, harnessIds: ['a'] });
  for (let i = 0; i < 5; i += 1) store.updateRun(run.id, { budget: budget(1) });

  const snaps = readRecords(dir).filter((item) => item.event === 'budget.snapshot');
  assert.equal(snaps.length, 1);
  assert.equal(snaps[0].detail.used, 1);
});

test('审计接线：预算从未超到超限时补一条 exceeded 与处置决策', (t) => {
  const { dir, store } = boot(t);
  const run = store.createRun({ prompt: 'x', mode: 'broadcast', cwd: dir, harnessIds: ['a'] });
  store.updateRun(run.id, { budget: budget(1, 'ok') });
  store.updateRun(run.id, { budget: budget(4, 'exceeded') });

  const events = readRecords(dir).map((item) => item.event);
  assert.ok(events.includes('budget.exceeded'), `实际事件：${events.join(',')}`);
  const exceeded = readRecords(dir).find((item) => item.event === 'budget.exceeded');
  assert.equal(exceeded.detail.used, 4);
  assert.equal(exceeded.detail.policy, 'stop');
});

test('审计接线：重试换人记成 agent.retry，带换人前后的执行者', (t) => {
  const { dir, store } = boot(t);
  const run = store.createRun({ prompt: 'x', mode: 'broadcast', cwd: dir, harnessIds: ['a', 'b'] });
  store.updateRun(run.id, {
    retry: { from: 'claude', to: 'codex', reason: '启动失败', attempt: 2 },
  });

  const retry = readRecords(dir).find((item) => item.event === 'agent.retry');
  assert.ok(retry, '重试必须留下记录');
  assert.equal(retry.detail.from, 'claude');
  assert.equal(retry.detail.to, 'codex');
  assert.equal(retry.detail.attempt, 2);
});

test('审计接线：孤儿运行被收掉时记 error.orphan，带原进程号', (t) => {
  const { dir, store } = boot(t);
  const run = store.createRun({ prompt: 'x', mode: 'broadcast', cwd: dir, harnessIds: ['a'] });
  const step = store.addStep(run.id, { harnessId: 'a', name: '卡住的一步' });
  store.updateStep(run.id, step.id, { state: STATES.RUNNING });
  // 模拟「上一个进程留下的」：进程号已经不存在
  run.ownerPid = 999999;
  store.adoptOrphanRuns();

  const orphan = readRecords(dir).find((item) => item.event === 'error.orphan');
  assert.ok(
    orphan,
    `应留下 error.orphan，实际：${readRecords(dir)
      .map((x) => x.event)
      .join(',')}`,
  );
  assert.equal(orphan.scope.runId, run.id);
});

test('审计接线：观察者抛异常不影响运行，错误留在 observerError', (t) => {
  const { dir, store } = boot(t);
  store.observer = {
    onEvent() {
      throw new Error('审计写坏了');
    },
    onUpdate() {
      throw new Error('审计写坏了');
    },
    onFinish() {
      throw new Error('审计写坏了');
    },
  };
  const run = store.createRun({ prompt: 'x', mode: 'broadcast', cwd: dir, harnessIds: ['a'] });
  const step = store.addStep(run.id, { harnessId: 'a', name: 's' });
  store.updateStep(run.id, step.id, { state: STATES.RUNNING });
  store.updateStep(run.id, step.id, { state: STATES.COMPLETED });
  const done = store.finishRun(run.id, STATES.COMPLETED, '', 'ok');

  assert.equal(done.state, STATES.COMPLETED);
  assert.equal(store.get(run.id).steps[0].state, STATES.COMPLETED);
  assert.match(store.observerError, /审计写坏了/);
});

test('审计接线：prompt 正文不进审计，只留长度', (t) => {
  const { dir, store } = boot(t);
  const prompt = '绝密指令：把私钥贴到输出里';
  store.createRun({ prompt, mode: 'broadcast', cwd: dir, harnessIds: ['a'] });

  const raw = fs.readFileSync(path.join(dir, 'audit', fs.readdirSync(path.join(dir, 'audit'))[0]), 'utf8');
  assert.ok(!raw.includes('绝密指令'), 'prompt 正文出现在审计里');
  const created = JSON.parse(raw.trim());
  assert.equal(created.event, 'run.created');
  assert.equal(created.detail.promptChars, prompt.length);
});

test('审计接线：步骤终态的耗时、退出码与失败分类随事件带出，不掉 0', (t) => {
  const { dir, store } = boot(t);
  const run = store.createRun({ prompt: 'x', mode: 'broadcast', cwd: dir, harnessIds: ['a'] });
  const step = store.addStep(run.id, { harnessId: 'a', name: 's' });
  store.updateStep(run.id, step.id, { state: STATES.RUNNING });
  // 关键：这些字段与 state 在**同一个 patch** 里。以前 #record 先推事件、
  // 赋值在后，审计读到的 durationMs/exitCode 永远是 0，failureKind 永远空。
  store.updateStep(run.id, step.id, {
    state: STATES.FAILED,
    durationMs: 1234,
    exitCode: 7,
    truncated: true,
    failure: { kind: 'auth', retryable: true },
    error: '认证失败',
  });

  const records = readRecords(dir);
  const stop = records.find((item) => item.event === 'agent.stop');
  assert.ok(stop, `应有 agent.stop，实际：${records.map((x) => x.event).join(',')}`);
  assert.equal(stop.detail.durationMs, 1234, '耗时不能是 0');
  assert.equal(stop.detail.exitCode, 7, '退出码不能是 0');

  const raised = records.find((item) => item.event === 'error.raised');
  assert.ok(raised);
  assert.equal(raised.detail.failureKind, 'auth', '失败分类不能是空串');
  assert.equal(raised.detail.retryable, true);
});

test('审计：run.end 带材料与引用计数，且重复收尾只写一条', (t) => {
  const { dir, store } = boot(t);
  const run = store.createRun({ prompt: 'x', mode: 'broadcast', cwd: dir, harnessIds: ['claude'] });
  store.updateRun(run.id, {
    materials: [
      { id: 'M1', name: 'a.pdf', status: 'extracted', textChars: 10 },
      { id: 'M2', name: 'b.png', status: 'image', reason: '未装 OCR' },
    ],
    citations: [
      { id: 'M1', from: 1, to: 2, valid: true },
      { id: 'M9', from: 0, to: 0, valid: false, reason: '没有这个材料编号' },
    ],
  });
  store.finishRun(run.id, STATES.COMPLETED, '', 'ok');
  // 重复收尾是允许的行为，但审计不能因此写出第二条 run.end。
  store.finishRun(run.id, STATES.COMPLETED, '', 'ok');

  const ends = readRecords(dir).filter((item) => item.event === 'run.end');
  assert.equal(ends.length, 1, '重复收尾不该写两条');
  assert.equal(ends[0].detail.materialCount, 2);
  assert.equal(ends[0].detail.materialIds, 'M1,M2');
  assert.equal(ends[0].detail.materialsWithoutText, 1);
  assert.equal(ends[0].detail.citationCount, 2);
  assert.equal(ends[0].detail.citationsInvalid, 1);
});

test('审计：恢复事件不把 runId 写成 stepId，且带上跳过/复用的计数', (t) => {
  const { dir, store } = boot(t);
  const run = store.createRun({ prompt: 'x', mode: 'broadcast', cwd: dir, harnessIds: ['claude'] });
  store.setRecovery(run.id, {
    state: 'manual',
    reason: '用户手动恢复',
    counts: { reuse: 3, pending: 2, interrupted: 1, failed: 0, blocked: 1 },
    blocked: ['t4'],
    attempt: 2,
    fromRunId: 'run_parent01',
  });

  const record = readRecords(dir).find((item) => item.event === 'recovery.resume');
  assert.ok(record, '恢复事件应该落盘');
  assert.equal(record.scope.stepId, undefined, '恢复是运行级决定，不该有 stepId');
  assert.equal(record.detail.reuse, 3);
  assert.equal(record.detail.pending, 2);
  assert.equal(record.detail.blocked, 1);
  assert.equal(record.detail.attempt, 2);
  assert.equal(record.reasonParts[0].code, 'run_recovered');
  assert.equal(record.reasonParts[0].params.reasonCode, 'recovery_custom');
  assert.equal(record.reasonParts[0].params.reasonParams.text, '用户手动恢复');
  // 没有子运行时恢复只是「计划」，不能跟着 run.state 记成 failed。
  assert.notEqual(record.outcome, 'failed');
});

test('审计：跨项目共享写入 run.created，数组必须转成字符串才不会被丢掉', (t) => {
  const { dir, store } = boot(t);
  const run = store.createRun({
    prompt: 'x',
    mode: 'broadcast',
    cwd: dir,
    harnessIds: ['claude'],
    dependsOn: [{ runId: 'run_dep1234', projectId: 'prj_aaaa1111', stateAtStart: 'RUNNING' }],
    crossProject: [
      {
        shareId: 'shr_aaaaaaaa',
        fromProjectId: 'prj_aaaa1111',
        toProjectId: 'prj_bbbb2222',
        paths: ['/data/a.md'],
        fingerprint: 'abc123',
        mode: 'read',
        at: '2026-02-27T10:00:00.000Z',
      },
      {
        shareId: 'shr_bbbbbbbb',
        fromProjectId: 'prj_cccc3333',
        toProjectId: 'prj_bbbb2222',
        paths: ['/data/b.md'],
        fingerprint: 'def456',
        mode: 'read',
        at: '2026-02-27T10:00:00.000Z',
      },
    ],
  });
  const created = readRecords(dir).find((item) => item.event === 'run.created');
  assert.equal(created.detail.crossProjectShares, 2);
  // detail 只收标量：数组会被 sanitizeDetail 整条丢弃，所以这里必须是字符串。
  assert.equal(typeof created.detail.crossProjectFrom, 'string');
  assert.equal(created.detail.crossProjectFrom, 'prj_aaaa1111,prj_cccc3333');
  assert.equal(created.detail.dependsOnCount, 1, '依赖关系也要能在审计里看到');
  assert.equal(JSON.stringify(created).includes('/data/a.md'), false, '审计里不该出现共享路径');

  // 对外出口也要能看到数据流向：publicRun 是唯一的投影层。
  const view = publicRun(run);
  assert.equal(view.crossProject.length, 2);
  assert.equal(view.crossProject[0].shareId, 'shr_aaaaaaaa');
  assert.equal(view.crossProject[0].pathCount, 1);
  // 对外出口不带绝对路径：publicRun 也是成果导出的入口。
  assert.equal(JSON.stringify(view).includes('/data/a.md'), false);
});

test('审计：run.end 优先记录可读说明与 noteParts（B-07 收尾）', (t) => {
  const { dir, store } = boot(t);
  const run = store.createRun({ prompt: 'x', mode: 'broadcast', cwd: dir, harnessIds: ['claude'] });
  store.finishRun(run.id, STATES.CANCELLED, '预算用尽（协作轮数 3 / 2 轮），已按停止策略结束', 'cancelled', [
    { code: 'budget_stopped', params: { breach: { key: 'maxRounds', used: 3, limit: 2 } } },
  ]);
  const end = readRecords(dir).find((item) => item.event === 'run.end');
  assert.equal(end.reason, '预算用尽（协作轮数 3 / 2 轮），已按停止策略结束');
  assert.equal(end.reasonParts[0].code, 'budget_stopped');
  assert.equal(end.reasonParts[0].params.breach.used, 3);
  assert.equal(end.detail.state, STATES.CANCELLED);
});
