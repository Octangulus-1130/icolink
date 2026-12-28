/* 同一话题的多轮对话（多轮协作）。
 *
 * 盯住四件事：
 *   1. 一轮协作的回答怎么取（有汇总用汇总，没汇总退回参与者最终发言）；
 *   2. 历史对话注入的格式、顺序与长度上限（更早的轮次要明说省略了多少轮）；
 *   3. 每轮仍是独立运行记录：沿用 threadId / mode / harnessIds / cwd，
 *      turn 递增，原运行一个字节不改；四种协作模式都要能接着聊；
 *   4. HTTP 端点：GET /thread 回放对话、POST /turns 追加下一轮且运行中拒绝。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  THREAD_CONTEXT_CHARS,
  answerOfRun,
  buildThreadTranscript,
  composeThreadPrompt,
  threadAnswer,
  trimThreadTranscript,
  turnOf,
} from '../src/thread.js';
import { Orchestrator } from '../src/orchestrator.js';
import {
  STEP_PROMPT_CAP,
  STRATEGY_PROMPT_CAP,
  fitPromptForArgv,
  relayPrompt,
  roundtablePrompt,
  synthPrompt,
} from '../src/orchestrator/prompts.js';
import { Store } from '../src/store.js';
import { startServer } from '../src/server.js';

const SYNTH_MARK = '你是这次协作的汇总者';

function tempDir(t, prefix = 'icolink-thread-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function tempStore(t) {
  const dir = tempDir(t, 'icolink-thread-store-');
  return new Store(path.join(dir, 'sessions.json'));
}

function makeHarness(id, name) {
  return { id, name, monogram: name.slice(0, 2), detected: true, timeoutMs: 60_000 };
}

function fakeConfig(harnesses, roots, extra = {}) {
  return {
    settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: roots, ...extra },
    findHarness: (id) => harnesses.find((item) => item.id === id) || null,
    runtimeSecrets: () => ({}),
  };
}

const okStep = (harness, output) => ({
  state: 'COMPLETED',
  reason: 'ok',
  output: output ?? `${harness.name} 的产出`,
  exitCode: 0,
  durationMs: 5,
  error: '',
  truncated: false,
  stdinMode: false,
});

async function waitRun(store, id) {
  for (let i = 0; i < 600; i += 1) {
    const run = store.get(id);
    if (run && ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(run.state)) return run;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('运行没有在预期时间内结束');
}

/* ── 纯函数：回答摘要与历史注入 ─────────────────────────── */

test('回答摘要：有汇总取汇总，没汇总退回参与者最终发言', () => {
  const withSynthesis = {
    synthesis: { output: ' 汇总结论 \n' },
    steps: [{ harnessId: 'a', output: 'A 的话' }],
  };
  assert.deepEqual(answerOfRun(withSynthesis), { text: '汇总结论', kind: 'synthesis' });

  // 圆桌：同一位参与者有多轮，只取最后一轮；排产步骤（不可交付）不参与。
  const roundtable = {
    synthesis: null,
    steps: [
      { id: 's1', harnessId: 'a', name: '甲', round: 1, deliverable: false, output: '拆解' },
      { id: 's2', harnessId: 'a', name: '甲', round: 1, output: '甲的旧立场' },
      { id: 's3', harnessId: 'b', name: '乙', round: 1, output: '乙的旧立场' },
      { id: 's4', harnessId: 'a', name: '甲', round: 2, output: '甲的新立场' },
      { id: 's5', harnessId: 'b', name: '乙', round: 2, output: '乙的新立场' },
    ],
  };
  const answer = answerOfRun(roundtable);
  assert.equal(answer.kind, 'steps');
  assert.match(answer.text, /甲的新立场/);
  assert.match(answer.text, /乙的新立场/);
  assert.equal(answer.text.includes('甲的旧立场'), false);
  assert.equal(answer.text.includes('拆解'), false);

  // 主管模式：每个任务是独立交付物，不能按参与者合并掉。
  const tasks = {
    synthesis: null,
    steps: [
      {
        id: 't1',
        harnessId: 'w',
        taskId: 'task-1',
        name: '执行者',
        label: '第一块',
        output: '第一块的成果',
      },
      {
        id: 't2',
        harnessId: 'w',
        taskId: 'task-2',
        name: '执行者',
        label: '第二块',
        output: '第二块的成果',
      },
    ],
  };
  const taskAnswer = answerOfRun(tasks);
  assert.equal(taskAnswer.kind, 'steps');
  assert.match(taskAnswer.text, /第一块的成果/);
  assert.match(taskAnswer.text, /第二块的成果/);

  assert.deepEqual(answerOfRun({ steps: [] }), { text: '', kind: '' });
});

test('threadAnswer：按上限截断并标明原文长度，不连环改调用方的对象', () => {
  const run = { synthesis: { output: '一二三四五六七八九十' } };
  const short = threadAnswer(run, { limit: 20 });
  assert.deepEqual(short, {
    text: '一二三四五六七八九十',
    kind: 'synthesis',
    truncated: false,
    length: 10,
  });
  const cut = threadAnswer(run, { limit: 4 });
  assert.deepEqual(cut, { text: '一二三四', kind: 'synthesis', truncated: true, length: 10 });
});

test('历史对话：按轮次升序注入用户问题与回答，超长回答留头留尾并标明出处', () => {
  const long = `${'开头'.repeat(3000)}${'结尾'.repeat(3000)}`;
  const turns = [
    { id: 'run_t2', turn: 2, prompt: '第二轮追问', synthesis: { output: '第二轮回答' }, steps: [] },
    { id: 'run_t1', turn: 1, prompt: '第一轮问题', synthesis: { output: long }, steps: [] },
  ];
  const text = buildThreadTranscript(turns);
  assert.ok(text.indexOf('第一轮问题') < text.indexOf('第二轮追问'), '历史应按轮次从早到晚');
  assert.match(text, /### 第 1 轮 · 协作结果/);
  assert.match(text, /### 第 2 轮 · 协作结果\n第二轮回答/);
  assert.match(text, /中间省略/);
  assert.match(text, /run_t1/);
  assert.ok(text.length <= THREAD_CONTEXT_CHARS, `总长度不应超过上限，实际 ${text.length}`);
});

test('历史对话：总长度不够时优先保留最新一轮，并明说省略了几轮', () => {
  const turns = [
    { id: 'run_a', turn: 1, prompt: '很早的问题', synthesis: { output: '旧回答' } },
    { id: 'run_b', turn: 2, prompt: '刚才的问题', synthesis: { output: '新回答' } },
  ];
  const text = buildThreadTranscript(turns, { maxChars: 70 });
  assert.match(text, /刚才的问题/);
  assert.match(text, /新回答/);
  assert.equal(text.includes('很早的问题'), false);
  assert.match(text, /更早的 1 轮对话因长度限制已省略/);
  // 一小段上限连一轮都装不下时返回空串，由调用方决定不注入。
  assert.equal(buildThreadTranscript(turns, { maxChars: 20 }), '');
});

test('composeThreadPrompt：历史在前、本轮在最后，并写明是同一话题的延续', () => {
  assert.equal(composeThreadPrompt('', '新问题', 2), '新问题');
  const composed = composeThreadPrompt(
    '### 第 1 轮 · 用户\n旧问题\n### 第 1 轮 · 协作结果\n旧回答',
    '新问题',
    2,
  );
  assert.match(composed, /^## 同一话题的历史对话（前 1 轮）/);
  assert.match(composed, /不要当成新话题重新开始/);
  assert.ok(composed.indexOf('旧问题') < composed.indexOf('## 本轮用户消息（第 2 轮）'));
  assert.ok(composed.endsWith('新问题'));
  assert.equal(turnOf({ turn: 0 }), 1);
});

test('buildThreadTranscript：最新轮装不下时不会跳过它去保留旧轮；超长单轮先压短', () => {
  const turns = [
    {
      id: 'run_old',
      turn: 1,
      prompt: '旧问题：' + '旧背景'.repeat(1_000),
      synthesis: { output: '旧回答：' + '旧内容'.repeat(1_000) },
    },
    {
      id: 'run_new',
      turn: 2,
      prompt: '新追问：' + '新背景'.repeat(1_000),
      synthesis: { output: '新回答：' + '新内容'.repeat(1_000) },
    },
  ];
  // 两轮都超长：装下最新一轮后已没有旧轮的位置——旧轮必须整轮省略。
  const text = buildThreadTranscript(turns, { maxChars: 4000, perTurn: 1500 });
  assert.match(text, /^（更早的 1 轮对话因长度限制已省略）\n\n### 第 2 轮 · 用户\n新追问：/);
  assert.match(text, /同一话题历史对话/, '超长内容应先压短并带省略标记');
  assert.match(text, /新回答：/);
  assert.equal(text.includes('旧问题'), false);
  assert.ok(text.length <= 4000, `总长度不应超过上限，实际 ${text.length}`);
  // 连压短后的最新一轮都装不下时返回空串，而不是丢掉它去保留旧轮。
  const none = buildThreadTranscript(turns, { maxChars: 120, perTurn: 1500 });
  assert.equal(none, '');
});

test('trimThreadTranscript：到 start() 再按剩余预算整轮丢弃，最新轮保持在最后', () => {
  const turns = [
    { id: 'run_a', turn: 1, prompt: '第一问', synthesis: { output: '第一答' } },
    { id: 'run_b', turn: 2, prompt: '第二问', synthesis: { output: '第二答' } },
    { id: 'run_c', turn: 3, prompt: '第三问', synthesis: { output: '第三答' } },
  ];
  const history = buildThreadTranscript(turns);
  const trimmed = trimThreadTranscript(history, 110);
  assert.ok(trimmed.length <= 110);
  assert.match(trimmed, /第三问/);
  assert.match(trimmed, /第三答/);
  assert.equal(trimmed.includes('第一问'), false);
  assert.match(trimmed, /更早的 \d+ 轮对话因长度限制已省略/);
  // 最新一段自己就超长：压短它而不是整段丢掉。
  const huge = buildThreadTranscript([
    {
      id: 'run_big',
      turn: 1,
      prompt: '大问题',
      synthesis: { output: `${'开头'.repeat(200)}${'结尾'.repeat(200)}` },
    },
  ]);
  const cut = trimThreadTranscript(huge, 400);
  assert.ok(cut.length <= 400);
  assert.match(cut, /大问题/);
  assert.match(cut, /中间省略/);
  assert.match(cut, /结尾结尾/);
  // 预算小到连省略说明都放不下时返回空串，调用方据此不注入。
  assert.equal(trimThreadTranscript(history, 30), '');
});

/* ── Store：话题字段、排序、落盘与旧记录兼容 ─────────────── */

test('Store：首轮运行自成话题，旧记录读盘补成第 1 轮，runsOfThread 按轮次排序', (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const cwd = roots[0];
  const first = store.createRun({ prompt: '第一问', mode: 'broadcast', cwd, harnessIds: ['a'] });
  assert.equal(first.threadId, first.id, '首轮的话题串就是自己的 id');
  assert.equal(first.turn, 1);
  assert.equal(first.continuedFrom, null);

  const second = store.createRun({
    prompt: '第二问',
    mode: 'broadcast',
    cwd,
    harnessIds: ['a'],
    threadId: first.id,
    turn: 2,
    continuedFrom: first.id,
  });
  const other = store.createRun({ prompt: '别的话题', mode: 'relay', cwd, harnessIds: ['a'] });
  assert.deepEqual(
    store.runsOfThread(first.id).map((run) => run.id),
    [first.id, second.id],
  );
  assert.deepEqual(
    store.runsOfThread(other.id).map((run) => run.id),
    [other.id],
  );
  assert.equal(store.runsOfThread('').length, 0);

  // 落盘再读回来：字段不能丢。
  store.persist();
  const reloaded = new Store(store.file);
  const back = reloaded.get(second.id);
  assert.equal(back.threadId, first.id);
  assert.equal(back.turn, 2);
  assert.equal(back.continuedFrom, first.id);
});

test('Store：手写坏字段的落盘记录读回时按第 1 轮/自身话题兜底', (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const run = store.createRun({ prompt: '旧记录', mode: 'broadcast', cwd: dir, harnessIds: ['a'] });
  store.persist();
  const file = store.storage.runPath(run.id);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete raw.threadId;
  delete raw.turn;
  raw.continuedFrom = 'not-a-run-id';
  fs.writeFileSync(file, JSON.stringify(raw));
  const reloaded = new Store(store.file);
  const back = reloaded.get(run.id);
  assert.equal(back.threadId, run.id);
  assert.equal(back.turn, 1);
  assert.equal(back.continuedFrom, null);
});

/* ── Orchestrator：四种协作模式都能接着聊 ─────────────────── */

test('多轮协作：广播的第一轮结果进入第二轮上下文，原运行保持不变', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const calls = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    execute: async ({ harness, prompt, onChunk }) => {
      calls.push({ id: harness.id, prompt });
      const second = prompt.includes('第二轮追问');
      const output = prompt.includes(SYNTH_MARK)
        ? second
          ? '第二轮结论'
          : '第一轮结论'
        : `${harness.name}${second ? '第二轮' : '第一轮'}回答`;
      onChunk?.(output);
      return okStep(harness, output);
    },
  });

  const firstStarted = await orchestrator.start({
    prompt: '第一轮问题',
    harnessIds: ['a', 'b'],
    mode: 'broadcast',
    synthesize: true,
    cwd: roots[0],
  });
  const firstDone = await waitRun(store, firstStarted.id);
  assert.equal(firstDone.synthesis.output, '第一轮结论');
  const firstPromptCount = calls.length;

  const secondStarted = await orchestrator.continueThread(firstStarted.id, { prompt: '第二轮追问' });
  assert.equal(secondStarted.threadId, firstStarted.id);
  assert.equal(secondStarted.turn, 2);
  assert.equal(secondStarted.continuedFrom, firstStarted.id);
  assert.equal(secondStarted.prompt, '第二轮追问', 'run.prompt 只放本轮用户消息，不混历史');
  assert.equal(secondStarted.mode, 'broadcast');
  assert.deepEqual(secondStarted.harnessIds, ['a', 'b']);
  assert.equal(secondStarted.cwd, firstDone.cwd);

  const secondDone = await waitRun(store, secondStarted.id);
  assert.equal(secondDone.state, 'COMPLETED');
  assert.equal(secondDone.synthesis.output, '第二轮结论');

  const secondTurnCalls = calls.slice(firstPromptCount);
  assert.ok(secondTurnCalls.length >= 2, '第二轮应重新跑了两位参与者');
  for (const call of secondTurnCalls) {
    assert.match(call.prompt, /同一话题的历史对话（前 1 轮）/);
    assert.match(call.prompt, /第一轮问题/);
    assert.match(call.prompt, /第一轮结论/, '上一轮交出的结论必须进入下一轮上下文');
    assert.match(call.prompt, /第二轮追问/);
  }

  // 原运行一个字节不改：仍是第 1 轮，只有自己的步骤。
  const firstAgain = store.get(firstStarted.id);
  assert.equal(firstAgain.turn, 1);
  assert.equal(firstAgain.state, 'COMPLETED');
  assert.equal(firstAgain.steps.length, 2);
  assert.equal(firstAgain.prompt, '第一轮问题');
});

test('多轮协作：本轮执行选项可覆盖，完全访问不随话题继承，resume 追问退回广播', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots, { allowFullAccess: true }),
    board: null,
    execute: async ({ harness, prompt, onChunk }) => {
      const output = prompt.includes(SYNTH_MARK) ? '汇总结论' : `${harness.name} 的回答`;
      onChunk?.(output);
      return okStep(harness, output);
    },
  });
  const first = await orchestrator.start({
    prompt: '第一轮',
    harnessIds: ['a', 'b'],
    mode: 'broadcast',
    synthesize: true,
    synthesizerId: 'b',
    fullAccess: true,
    acknowledgeFullAccess: true,
    cwd: roots[0],
  });
  const firstDone = await waitRun(store, first.id);
  assert.equal(firstDone.permission.mode, 'full');
  assert.equal(firstDone.synthesizerId, 'b');

  const second = await orchestrator.continueThread(first.id, {
    prompt: '换个方式再问',
    mode: 'roundtable',
    harnessIds: ['a', 'b'],
    rounds: 2,
    synthesize: false,
    synthesizerId: '',
  });
  assert.equal(second.mode, 'roundtable', '请求给的合法模式覆盖上一轮');
  assert.equal(second.rounds, 2);
  assert.equal(second.synthesize, false, '请求显式关掉汇总应生效');
  assert.equal(second.synthesizerId, 'a', '空串表示自动：不是沿用上一轮点名的 b');
  assert.notEqual(second.permission.mode, 'full', '完全访问是单次授权，不能随话题继承');
  await waitRun(store, second.id);

  // 续跑（mode=resume）不是可选的协作模式：追问退回广播。
  const resumed = store.createRun({
    prompt: '续跑历史',
    mode: 'resume',
    cwd: roots[0],
    harnessIds: ['a'],
    synthesize: false,
  });
  store.finishRun(resumed.id, 'COMPLETED', '', 'ok');
  const afterResume = await orchestrator.continueThread(resumed.id, { prompt: '接着讲' });
  assert.equal(afterResume.mode, 'broadcast');
  assert.equal(afterResume.turn, 2);
  await waitRun(store, afterResume.id);
});

test('多轮协作：本轮指令很长时历史按命令行剩余预算截断，不拼出必炸的超长 prompt', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('a', '甲')];
  const prompts = [];
  let secondTurn = false;
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    execute: async ({ harness, prompt, onChunk }) => {
      prompts.push(prompt);
      const output = secondTurn ? '第二轮的答复'.repeat(50) : '第一轮很长的结论'.repeat(800);
      onChunk?.(output);
      return okStep(harness, output);
    },
  });
  const first = await orchestrator.start({
    prompt: '第一轮',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: roots[0],
  });
  await waitRun(store, first.id);
  const before = prompts.length;
  secondTurn = true;
  const second = await orchestrator.continueThread(first.id, { prompt: '追'.repeat(15_000) });
  await waitRun(store, second.id);
  const secondPrompt = prompts.slice(before).join('\n');
  assert.ok(secondPrompt.length <= 18_500, `单步指令应控制在命令行余量内，实际 ${secondPrompt.length}`);
  assert.match(secondPrompt, /本轮用户消息（第 2 轮）/);
  assert.match(secondPrompt, /同一话题的历史对话/);
  // 长到完全没有历史余地时明说未注入，而不是悄悄不带或拼炸。
  const beforeThird = prompts.length;
  const third = await orchestrator.continueThread(second.id, { prompt: '问'.repeat(19_000) });
  await waitRun(store, third.id);
  const thirdPrompt = prompts.slice(beforeThird).join('\n');
  assert.ok(thirdPrompt.length < 19_600, `历史没余地时不应再硬塞，实际 ${thirdPrompt.length}`);
  assert.match(thirdPrompt, /此前对话因单条指令长度上限未注入/);
});

test('策略提示词总额受命令行上限约束：接力/圆桌/汇总都留头留尾并保留结尾指令', () => {
  const longTask = '任务'.repeat(10_000);
  const huge = '产出'.repeat(5_000);
  const prompts = [
    relayPrompt(longTask, '甲', huge),
    roundtablePrompt(longTask, 2, [{ name: '乙', output: huge }]),
    synthPrompt(longTask, [
      { name: '甲', output: huge },
      { name: '乙', output: huge },
    ]),
  ];
  for (const text of prompts) {
    assert.ok(
      text.length <= STRATEGY_PROMPT_CAP,
      `策略提示词应 <= ${STRATEGY_PROMPT_CAP}，实际 ${text.length}`,
    );
    assert.match(text, /中间省略/, '超长时应留头留尾并标明省略');
  }
  assert.match(prompts[0], /直接给出你更新后的完整结果。/);
  assert.match(prompts[1], /最后单独一行写结论标记/);
  assert.match(prompts[2], /按「结论 \/ 方案 \/ 风险 \/ 下一步」四段输出/);
  const capped = fitPromptForArgv('长'.repeat(40_000));
  assert.ok(capped.length <= STEP_PROMPT_CAP);
  assert.match(capped, /长$/);
});

test('多轮协作：圆桌 / 接力 / 主管同样能追加下一轮并带上历史', async (t) => {
  const roots = [os.tmpdir()];
  for (const mode of ['roundtable', 'relay', 'lead']) {
    const store = tempStore(t);
    const harnesses = [makeHarness('lead', '主管'), makeHarness('w', '执行者')];
    const calls = [];
    const orchestrator = new Orchestrator({
      store,
      config: fakeConfig(harnesses, roots),
      board: null,
      execute: async ({ harness, prompt, onChunk }) => {
        calls.push(prompt);
        let output = `${harness.name} 在 ${mode} 里的产出`;
        if (mode === 'lead' && prompt.includes('只负责拆解')) {
          output = '{"tasks":[{"id":"t1","description":"回答用户","assignedHarness":"w"}]}';
        } else if (prompt.includes(SYNTH_MARK)) {
          output = `${mode} 的结论`;
        }
        onChunk?.(output);
        return okStep(harness, output);
      },
    });
    const first = await orchestrator.start({
      prompt: `${mode} 第一问`,
      harnessIds: ['lead', 'w'],
      mode,
      rounds: 1,
      synthesize: true,
      cwd: roots[0],
    });
    const firstDone = await waitRun(store, first.id);
    assert.equal(firstDone.state, 'COMPLETED', `${mode} 第一轮应当完成`);
    const before = calls.length;

    const second = await orchestrator.continueThread(first.id, { prompt: `${mode} 追问` });
    assert.equal(second.mode, mode, `${mode} 追问应沿用同一模式`);
    assert.equal(second.turn, 2);
    await waitRun(store, second.id);
    const secondCalls = calls.slice(before);
    assert.ok(secondCalls.length > 0, `${mode} 第二轮应当有执行`);
    assert.ok(
      secondCalls.some((prompt) => prompt.includes(`${mode} 第一问`) && prompt.includes(`${mode} 追问`)),
      `${mode} 第二轮上下文应同时包含首轮问题与本轮追问`,
    );
    assert.ok(
      secondCalls.some((prompt) => prompt.includes('同一话题')),
      `${mode} 第二轮上下文应声明这是同一话题的延续`,
    );
  }
});

test('多轮协作：这一轮还在跑时拒绝追加，结束后才能继续', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('a', '甲')];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    execute: async ({ harness }) => {
      await gate;
      return okStep(harness, '跑完了');
    },
  });
  const started = await orchestrator.start({
    prompt: '慢任务',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: roots[0],
  });
  // 等它真的进入执行（步骤已登记、子进程在等）。
  for (let i = 0; i < 200; i += 1) {
    if ((store.get(started.id)?.steps || []).length) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await assert.rejects(
    () => orchestrator.continueThread(started.id, { prompt: '接着讲' }),
    (error) => error.status === 409 && error.code === 'thread_active',
  );
  release();
  await waitRun(store, started.id);
  const second = await orchestrator.continueThread(started.id, { prompt: '接着讲' });
  const done = await waitRun(store, second.id);
  assert.equal(done.state, 'COMPLETED');
});

/* ── HTTP：GET /thread 与 POST /turns ────────────────────── */

test('HTTP：GET /runs/:id/thread 回放截至该轮的对话，POST /turns 追加一轮并返回此前各轮', async (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const first = store.createRun({ prompt: '第一轮问题', mode: 'broadcast', cwd: dir, harnessIds: ['a'] });
  const step = store.addStep(first.id, { harnessId: 'a', name: '甲' });
  store.appendOutput(first.id, step.id, '第一轮回答');
  store.finishRun(first.id, 'COMPLETED', '', 'ok');

  const core = {
    store,
    orchestrator: {
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
      start: async (input, options = {}) => {
        const created = store.createRun(
          {
            prompt: input.prompt,
            mode: input.mode || 'lead',
            cwd: input.cwd,
            workspace: input.workspace,
            projectId: input.projectId || '',
            harnessIds: input.harnessIds || ['a'],
            threadId: input.thread?.id,
            turn: input.thread?.turn,
            continuedFrom: input.thread?.previousRunId,
            draftId: input.draftId,
            draftRevision: input.draftRevision,
            confirmedBy: input.confirmedBy,
            confirmedAt: input.confirmedAt,
            confirmedHash: input.confirmedHash,
            origin: input.origin,
          },
          { id: options.runId || options.id },
        );
        store.finishRun(created.id, 'COMPLETED', '', 'ok');
        return store.get(created.id);
      },
    },
    config: {
      settings: { workspaceRoots: [dir] },
      listHarnessesAsync: async () => [],
      mergeHarnesses: () => [{ merged: { id: 'a', name: '甲', detected: true } }],
    },
  };
  const token = 'thread-token-0123456789';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const auth = { Authorization: `Bearer ${token}` };

  // 只有第 1 轮时：GET 返回自己这一轮。
  const one = await fetch(`http://127.0.0.1:${server.port}/api/runs/${first.id}/thread`, {
    headers: auth,
  });
  assert.equal(one.status, 200);
  const oneBody = await one.json();
  assert.equal(oneBody.threadId, first.id);
  assert.equal(oneBody.latestTurn, 1);
  assert.equal(oneBody.turns.length, 1);
  assert.equal(oneBody.turns[0].run.id, first.id);
  assert.equal(oneBody.turns[0].answer.text, '第一轮回答');
  assert.equal(oneBody.turns[0].answer.kind, 'steps');

  // 追加第 2 轮：响应带回新运行与此前各轮（供界面铺历史）。
  const posted = await fetch(`http://127.0.0.1:${server.port}/api/runs/${first.id}/turns`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: '第二轮追问', harnessIds: ['a'], mode: 'broadcast', confirm: true }),
  });
  assert.equal(posted.status, 201, await posted.clone().text());
  const postedBody = await posted.json();
  assert.equal(postedBody.run.threadId, first.id);
  assert.equal(postedBody.run.turn, 2);
  assert.equal(postedBody.run.prompt, '第二轮追问');
  assert.equal(postedBody.turns.length, 1, '追加响应只带此前各轮');
  assert.equal(postedBody.turns[0].run.id, first.id);
  assert.equal(postedBody.turns[0].answer.text, '第一轮回答');

  // 打开第 2 轮：GET 返回两轮，按轮次升序；打开第 1 轮仍只到第 1 轮。
  const two = await fetch(`http://127.0.0.1:${server.port}/api/runs/${postedBody.run.id}/thread`, {
    headers: auth,
  });
  const twoBody = await two.json();
  assert.equal(twoBody.latestTurn, 2);
  assert.deepEqual(
    twoBody.turns.map((item) => item.run.turn),
    [1, 2],
  );
  const older = await fetch(`http://127.0.0.1:${server.port}/api/runs/${first.id}/thread`, {
    headers: auth,
  });
  const olderBody = await older.json();
  assert.equal(olderBody.turns.length, 1, '打开旧轮次不应把后来的追问塞进去');
  assert.equal(olderBody.latestTurn, 2, '打开旧轮次也要知道话题已经到第 2 轮');
});

test('R5 多轮追问：显式 cwd 用新目录，旧轮次保留原 cwd；未传时沿用最新一轮', async (t) => {
  const store = tempStore(t);
  const dirA = tempDir(t, 'icolink-thread-a-');
  const dirB = tempDir(t, 'icolink-thread-b-');
  const harnesses = [makeHarness('a', '甲')];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, [dirA, dirB]),
    board: null,
    execute: async ({ harness }) => okStep(harness, '完成'),
  });
  const first = await orchestrator.start({
    prompt: '第一轮',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: dirA,
  });
  await waitRun(store, first.id);
  assert.equal(store.get(first.id).cwd, dirA);

  const second = await orchestrator.continueThread(first.id, {
    prompt: '第二轮换目录',
    cwd: dirB,
    workspace: dirB,
    projectId: '',
  });
  await waitRun(store, second.id);
  assert.equal(store.get(second.id).cwd, dirB, '追问按显式新 cwd 执行');
  assert.equal(store.get(second.id).workspace, dirB, '工作空间归属同步新目录');
  assert.equal(store.get(first.id).cwd, dirA, '旧轮次记录保留原 cwd');

  const third = await orchestrator.continueThread(second.id, { prompt: '第三轮沿用' });
  await waitRun(store, third.id);
  assert.equal(store.get(third.id).cwd, dirB, '未传 cwd 时沿用话题最新一轮');
});

test('R5 HTTP：POST /turns 原样转发 cwd/workspace/projectId；编排层拒绝越界与非法项目', async (t) => {
  const store = tempStore(t);
  const dirA = tempDir(t, 'icolink-thread-a-');
  const dirB = tempDir(t, 'icolink-thread-b-');
  const first = store.createRun({ prompt: '第一轮问题', mode: 'broadcast', cwd: dirA, harnessIds: ['a'] });
  const step = store.addStep(first.id, { harnessId: 'a', name: '甲' });
  store.appendOutput(first.id, step.id, '第一轮回答');
  store.finishRun(first.id, 'COMPLETED', '', 'ok');

  const turnCalls = [];
  const core = {
    store,
    orchestrator: {
      queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }),
      start: async (input, options = {}) => {
        turnCalls.push(input);
        const created = store.createRun(
          {
            prompt: input.prompt,
            mode: input.mode || 'lead',
            cwd: input.cwd,
            workspace: input.workspace,
            projectId: input.projectId || '',
            harnessIds: input.harnessIds || ['a'],
            threadId: input.thread?.id,
            turn: input.thread?.turn,
            continuedFrom: input.thread?.previousRunId,
            draftId: input.draftId,
            draftRevision: input.draftRevision,
            confirmedBy: input.confirmedBy,
            confirmedAt: input.confirmedAt,
            confirmedHash: input.confirmedHash,
            origin: input.origin,
          },
          { id: options.runId || options.id },
        );
        store.finishRun(created.id, 'COMPLETED', '', 'ok');
        return store.get(created.id);
      },
    },
    config: {
      settings: { workspaceRoots: [dirA, dirB] },
      listHarnessesAsync: async () => [],
      mergeHarnesses: () => [{ merged: { id: 'a', name: '甲', detected: true } }],
    },
    projects: {
      get: (id) => (id === 'prj_aaaaaaaa11111111' ? { id, cwd: dirB, roots: [dirB] } : null),
      rootsFor: (project, roots) => project?.roots || roots,
    },
  };
  const token = 'thread-token-0123456789';
  const server = await startServer({ core, token, port: 0 });
  t.after(async () => server.close());
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const post = (body) =>
    fetch(`http://127.0.0.1:${server.port}/api/runs/${first.id}/turns`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ prompt: '追问', harnessIds: ['a'], mode: 'broadcast', confirm: true, ...body }),
    });

  const moved = await post({ cwd: dirB, workspace: dirB, projectId: '' });
  assert.equal(moved.status, 201);
  const movedBody = await moved.json();
  assert.equal(turnCalls.at(-1).cwd, dirB);
  assert.equal(turnCalls.at(-1).workspace, dirB);
  assert.equal(turnCalls.at(-1).projectId, '');
  assert.equal(movedBody.run.cwd, dirB);
  assert.equal(movedBody.run.workspace, dirB);
  assert.equal(store.get(first.id).cwd, dirA, '旧轮次保留原 cwd');

  // 显式空串 workspace = 无归属会话；不能因为 cwd 非空就被路由改写成 dirB。
  const unassigned = await post({ cwd: dirB, workspace: '', projectId: '' });
  assert.equal(unassigned.status, 201);
  await unassigned.json();
  assert.equal(turnCalls.at(-1).workspace, '', '显式无归属 workspace 原样转发');

  const project = await post({ cwd: dirB, workspace: dirB, projectId: 'prj_aaaaaaaa11111111' });
  assert.equal(project.status, 201);
  await project.json();
  assert.equal(turnCalls.at(-1).projectId, 'prj_aaaaaaaa11111111', '显式 projectId 原样转发');

  // 真实编排层校验：越界 cwd / 非法 projectId 仍由 start() 的 resolveScope 拒绝，不会被覆盖绕过。
  const outside = tempDir(t, 'icolink-thread-out-');
  const harnesses = [makeHarness('a', '甲')];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, [dirA, dirB]),
    board: null,
    execute: async ({ harness }) => okStep(harness, '完成'),
  });
  const base = await orchestrator.start({
    prompt: '第一轮',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: dirA,
  });
  await waitRun(store, base.id);
  await assert.rejects(
    () => orchestrator.continueThread(base.id, { prompt: '越界', cwd: outside }),
    (error) => error.status >= 400 && error.status < 500,
    '越界 cwd 被 assertCwd 拒绝',
  );
  await assert.rejects(
    () => orchestrator.continueThread(base.id, { prompt: '坏项目', cwd: dirB, projectId: 'bad project id' }),
    (error) => error.status === 400 && error.code === 'project_id_invalid',
    '非法 projectId 被 resolveProjectScope 拒绝',
  );
});
