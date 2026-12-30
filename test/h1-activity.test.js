import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  applyActivityEvent,
  deriveActivity,
  sanitizeActivitySnapshot,
  sanitizeActivitySummary,
  summarizeToolInput,
} from '../src/activity.js';
import { createStreamParser } from '../src/parsers.js';
import { Store, publicRun } from '../src/store.js';
import { sanitizeStoredRun } from '../src/store/sanitizers.js';
import {
  activityAnnouncement,
  activityLine,
  taskWaitLine,
  sanitizeActivityText,
} from '../public/app/activity-model.js';
import { setLocale } from '../public/i18n.js';

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-activity-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

test('H1.3 活动纯函数：思考/命令/文件/等待/降级与脱敏截断', () => {
  let now = Date.parse('2026-12-30T10:00:00.000Z');
  let state = applyActivityEvent(null, { type: 'thinking' }, now);
  assert.equal(state.kind, 'thinking');
  assert.equal(state.summary, '');
  now += 5000;
  let derived = deriveActivity(
    { state: 'RUNNING', startedAt: '2026-12-30T10:00:00.000Z', activity: state },
    now,
  );
  assert.equal(derived.kind, 'thinking');
  assert.ok(derived.thoughtMs >= 5000);
  assert.ok(derived.workingMs >= 5000);

  // 命令：脱敏密钥、家目录缩成 ~、截断 ≤60 字；命令计数 +1
  const fakeKey = `sk_live_${'b'.repeat(24)}`;
  const longCmd = `Get-Content C:\\Users\\Alice\\Documents\\secret-report.txt ${fakeKey} ${'x'.repeat(120)}`;
  state = applyActivityEvent(
    state,
    { type: 'tool_start', name: 'Bash', kind: 'command', detail: longCmd },
    now + 1000,
  );
  assert.equal(state.kind, 'command');
  assert.equal(state.commandCount, 1);
  assert.ok(state.summary.length <= 60, `摘要应 ≤60 字：${state.summary.length}`);
  assert.equal(state.summary.includes(fakeKey), false, '摘要不得泄露密钥');
  assert.equal(state.summary.includes('Alice'), false, '家目录应缩成 ~');
  assert.ok(state.summary.startsWith('Get-Content ~'), `实际：${state.summary}`);
  // 思考时间在切换时累计
  assert.ok(state.thoughtMs >= 5000);

  // 未知工具或纯文本 Harness：降级为正在执行，不假装细节
  state = applyActivityEvent(state, { type: 'tool_end' }, now + 2000);
  assert.equal(state.kind, 'running');
  assert.equal(state.summary, '');
  assert.equal(state.commandCount, 1, '命令总数保留');
  now += 3000;
  derived = deriveActivity({ state: 'RUNNING', startedAt: '2026-12-30T10:00:00.000Z', activity: state }, now);
  assert.equal(derived.kind, 'running');
  assert.equal(derived.commandCount, 1);

  // 读写文件摘要
  let fileState = applyActivityEvent(
    null,
    { type: 'tool_start', name: 'Write', kind: 'file_write', detail: '/Users/bob/demo/app.js' },
    now,
  );
  assert.equal(fileState.kind, 'file_write');
  assert.equal(fileState.summary, '~/demo/app.js');
  fileState = applyActivityEvent(
    fileState,
    { type: 'tool_start', name: 'Read', kind: 'file_read', detail: 'src/index.js' },
    now,
  );
  assert.equal(fileState.kind, 'file_read');
  assert.equal(fileState.summary, 'src/index.js');

  // 等待：只说明在等什么
  const waiting = applyActivityEvent(null, { type: 'waiting', reason: 'approval' }, now);
  assert.equal(waiting.kind, 'waiting');
  assert.equal(waiting.waitReason, 'approval');
  const inputWait = applyActivityEvent(null, { type: 'waiting', reason: 'input' }, now);
  assert.equal(inputWait.waitReason, 'input');

  // 工具输入提取
  assert.deepEqual(summarizeToolInput('Bash', { command: 'echo hi' }), {
    kind: 'command',
    detail: 'echo hi',
  });
  assert.equal(summarizeToolInput('Read', { file_path: 'a.md' }).kind, 'file_read');
  assert.equal(summarizeToolInput('Edit', { file_path: 'a.md' }).kind, 'file_write');
  assert.equal(summarizeToolInput('TodoWrite', { todos: [] }).kind, 'running');
  assert.equal(sanitizeActivitySummary('C:\\Users\\zz\\x'.repeat(20)).length <= 60, true);
  assert.equal(
    sanitizeActivitySnapshot({ kind: 'command', summary: 'x'.repeat(200), commandCount: 3 }).summary.length <=
      60,
    true,
  );

  // 无细粒度事件（纯文本 Harness）→ 已工作 N 秒 · 正在执行；排队说明等什么
  const plain = deriveActivity(
    { state: 'RUNNING', startedAt: new Date(Date.now() - 4200).toISOString() },
    Date.now(),
  );
  assert.equal(plain.kind, 'running');
  assert.equal(plain.summary, '');
  assert.ok(plain.workingMs >= 4000);
  const queued = deriveActivity(
    { state: 'QUEUED', waitingOn: 'slot', stateAt: new Date().toISOString() },
    Date.now(),
  );
  assert.equal(queued.kind, 'waiting');
  assert.equal(queued.waitReason, 'slot');
  const done = deriveActivity(
    { state: 'COMPLETED', durationMs: 1200, startedAt: new Date().toISOString(), activity: state },
    Date.now(),
  );
  assert.equal(done.kind, 'done');
  assert.equal(done.workingMs, 1200);
});

test('H1.3 前端活动行纯模型：中英 i18n、等待/思考/命令/文件/降级、收尾隐藏', () => {
  const now = Date.parse('2026-12-30T10:00:10.000Z');
  const base = { state: 'RUNNING', startedAt: '2026-12-30T10:00:00.000Z' };
  setLocale('zh');
  const think = activityLine(
    { ...base, activity: { kind: 'thinking', thoughtMs: 0, thoughtStartedAt: '2026-12-30T10:00:05.000Z' } },
    { now },
  );
  assert.equal(think.visible, true);
  assert.equal(think.text, '已思考 5 秒');
  const command = activityLine(
    {
      ...base,
      activity: {
        kind: 'command',
        summary: `Get-Content ~\\a.txt ${'y'.repeat(100)}`,
        commandCount: 4,
      },
    },
    { now },
  );
  assert.equal(command.kind, 'command');
  assert.match(command.text, /^已工作 10 秒 · 已运行 4 条命令 · Get-Content/);
  assert.ok(command.text.length < 100);
  const read = activityLine({ ...base, activity: { kind: 'file_read', summary: 'src/app.js' } }, { now });
  assert.match(read.text, /正在读取文件 src\/app\.js/);
  const write = activityLine({ ...base, activity: { kind: 'file_write', summary: '~/out.md' } }, { now });
  assert.match(write.text, /正在写入文件 ~\/out\.md/);
  const wait = activityLine({ ...base, activity: { kind: 'waiting', waitReason: 'approval' } }, { now });
  assert.match(wait.text, /正在等待审批/);
  const degraded = activityLine({ ...base, activity: null }, { now });
  assert.equal(degraded.kind, 'running');
  assert.equal(degraded.text, '已工作 10 秒 · 正在执行');
  const queued = activityLine(
    { state: 'QUEUED', waitingOn: 'lane', stateAt: '2026-12-30T10:00:00.000Z' },
    { now },
  );
  assert.match(queued.text, /等待同一 Harness 收工/);
  const finished = activityLine(
    { state: 'COMPLETED', durationMs: 9000, activity: { kind: 'command' } },
    { now },
  );
  assert.equal(finished.visible, false);
  assert.equal(taskWaitLine({ state: 'RUNNING', askUserState: 'pending' }), '正在等待你的回答');
  assert.equal(taskWaitLine({ state: 'RUNNING', approvalState: 'pending' }), '正在等待人工确认');
  // aria-live 只播报离散动作，不含每秒耗时，避免朗诵风暴
  assert.equal(activityAnnouncement({ ...base, activity: { kind: 'thinking' } }), '正在思考');
  assert.equal(
    activityAnnouncement({ ...base, activity: { kind: 'command', commandCount: 2, summary: 'ls' } }),
    '已运行 2 条命令 · ls',
  );
  assert.equal(activityAnnouncement({ ...base, activity: null }), '正在执行');
  assert.equal(/\d+\s*秒/.test(activityAnnouncement({ ...base, activity: { kind: 'thinking' } })), false);
  assert.equal(sanitizeActivityText('C:\\Users\\Alice\\a.txt'), '~\\a.txt');

  setLocale('en');
  const en = activityLine({ ...base, activity: { kind: 'thinking', thoughtMs: 4000 } }, { now });
  assert.equal(en.text, 'Thinking 4s');
  assert.match(
    activityLine({ ...base, activity: { kind: 'command', commandCount: 2, summary: 'ls' } }, { now }).text,
    /Working 10s · ran 2 commands · ls/,
  );
  assert.match(activityLine({ ...base, activity: null }, { now }).text, /Working 10s · running/);
  setLocale('zh');
});

test('H1.3 解析器→Store：claude-json/dsh-json 活动事件、脱敏截断、不刷原始日志、公开镜像', (t) => {
  const claudeEvents = [];
  const toolCalls = [];
  const claude = createStreamParser('claude-json', {
    onTool: (info) => toolCalls.push(info),
    onActivity: (info) => claudeEvents.push(info),
  });
  claude.push(
    `${JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 't1',
            name: 'Bash',
            input: { command: 'Get-Content C:\\Users\\Alice\\notes.txt' },
          },
        ],
      },
    })}\n`,
  );
  assert.equal(claudeEvents.length, 1);
  assert.equal(claudeEvents[0].type, 'tool_start');
  assert.equal(claudeEvents[0].kind, 'command');
  assert.match(claudeEvents[0].detail, /Get-Content/);
  claude.push(
    `${JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: false }] },
    })}\n`,
  );
  assert.equal(claudeEvents[1].type, 'tool_end');
  assert.equal(toolCalls.length, 1, '既有 onTool 审计回调形态不变');

  const dshEvents = [];
  const dsh = createStreamParser('dsh-json', { onActivity: (info) => dshEvents.push(info) });
  dsh.push(
    `${JSON.stringify({ type: 'tool_call', name: 'Read', input: { file_path: 'src/a.js' } })}\n` +
      `${JSON.stringify({ type: 'tool_result', name: 'Read' })}\n` +
      `${JSON.stringify({ type: 'text', text: '处理完成' })}\n`,
  );
  const dshSegments = dsh.flush();
  assert.equal(dshEvents.length, 2);
  assert.equal(dshEvents[0].kind, 'file_read');
  assert.equal(dshEvents[0].detail, 'src/a.js');
  assert.ok(Array.isArray(dshSegments));

  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const run = store.createRun({ prompt: 'x', mode: 'lead', cwd: dir, harnessIds: ['claude'] });
  const step = store.addStep(run.id, { harnessId: 'claude', name: 'Claude', role: 'maker' });
  store.updateStep(run.id, step.id, {
    state: 'RUNNING',
    startedAt: new Date(Date.now() - 2000).toISOString(),
  });
  store.appendOutput(run.id, step.id, '思考中…', 'think');
  assert.equal(store.get(run.id).steps[0].activity.kind, 'thinking');
  store.recordActivity(run.id, step.id, {
    type: 'tool_start',
    name: 'Bash',
    kind: 'command',
    detail: `echo C:\\Users\\Alice\\workspace\\demo.js ${'z'.repeat(80)}`,
  });
  const mid = store.get(run.id).steps[0];
  assert.equal(mid.activity.kind, 'command');
  assert.equal(mid.activity.commandCount, 1);
  assert.ok(mid.activity.summary.length <= 60);
  assert.equal(mid.activity.summary.includes('Alice'), false);
  const pub = publicRun(store.get(run.id));
  assert.equal(pub.steps[0].activity.kind, 'command');
  assert.ok(pub.steps[0].activity.summary.length <= 60);
  // 原始输出/日志正文不在 activity 中，也不随公开快照多传
  assert.equal(JSON.stringify(pub.steps[0].activity).includes('思考中'), false);
  store.appendOutput(run.id, step.id, '开始回答', 'out');
  assert.equal(store.get(run.id).steps[0].activity.kind, 'running');
  // 落盘清洗保留活动摘要
  const stored = sanitizeStoredRun(store.get(run.id));
  assert.equal(stored.steps[0].activity.kind, 'running');
  assert.equal(stored.steps[0].activity.commandCount, 1);
});
