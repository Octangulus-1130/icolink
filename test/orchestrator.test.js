/* 协作上下文的回归测试。
 *
 * 这些断言盯的是「Agent 能不能意识到自己在协作」，而不是文案好不好看：
 *   - 单人运行时绝不能注入 —— 没有别人可协作时，这些话只是噪音。
 *   - 主管拆解那一步也不能注入 —— 它只输出 JSON，多余的规范会干扰格式，
 *     解析失败就会退化成广播，等于白拆。
 *   - 主管不算执行者。它只跑拆解和最后汇总，算进去会让 worker 去找一份
 *     并不存在的并行产出，人数也报大一个。
 *   - 接力必须按执行顺序判断是不是最后一棒。曾经用「名单里还有没有别人」
 *     来判断，结果是每一棒都被安慰「你是最后一棒」，最后一棒反而收到
 *     「写清楚交接状态」，方向整个反了。所以位置判断被抽成 relaySlots，
 *     单独一条测试盯着它，而不是只在文案函数上打转。
 *   - 圆桌里同伴全空手时，前言不能说「发言已附上」—— 同一份 prompt 的
 *     任务段会明说「暂时还没有发言」，两句话不能互相拆台。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  Orchestrator,
  Semaphore,
  collabBrief,
  globalBrief,
  harnessLaneLimit,
  parseGraphPlan,
  relaySlots,
  rosterOf,
  roundtablePrompt,
  roundtableVerdict,
  stepTimeoutMs,
  synthesisCandidates,
  writeGuardHint,
} from '../src/orchestrator.js';
import { Store, publicRun } from '../src/store.js';
import { CheckpointStore } from '../src/recovery.js';
import { Board } from '../src/board.js';
import { waitForAclPins } from '../src/acl.js';
import { cleanStepOutput, synthPrompt } from '../src/orchestrator/prompts.js';

test('单人运行不注入协作上下文', () => {
  assert.equal(collabBrief({ total: 1, mode: 'broadcast' }), '');
  assert.equal(collabBrief({ total: 1, mode: 'relay' }), '');
  assert.equal(collabBrief({ total: 0, mode: 'roundtable' }), '');
});

test('主管的拆解步骤不注入', () => {
  assert.equal(collabBrief({ total: 3, peers: ['A', 'B'], mode: 'lead', role: 'lead' }), '');
});

test('广播会点名同批的其他 Agent，并说明产出去向', () => {
  const text = collabBrief({
    total: 3,
    peers: ['DSH', 'WorkBuddy'],
    mode: 'broadcast',
    synthesize: true,
  });
  assert.match(text, /^【协作上下文】/);
  assert.match(text, /3 个 Agent/);
  assert.match(text, /DSH、WorkBuddy/);
  // 汇总与并列展示是两种不同的去向，措辞不能混。
  assert.match(text, /合并成一份最终答案/);
  assert.doesNotMatch(text, /并列展示/);
});

test('关掉汇总时改口径为并列展示', () => {
  const text = collabBrief({
    total: 2,
    peers: ['DSH'],
    mode: 'broadcast',
    synthesize: false,
  });
  assert.match(text, /并列展示/);
  assert.doesNotMatch(text, /合并成一份/);
});

test('接力：中间棒次要求写清交接状态', () => {
  const text = collabBrief({
    total: 3,
    peers: ['DSH', 'WorkBuddy'],
    mode: 'relay',
    isLast: false,
  });
  assert.match(text, /交给下一位继续推进/);
  assert.doesNotMatch(text, /最后一棒/);
});

test('接力：最后一棒要求收口，不写交接说明', () => {
  const text = collabBrief({
    total: 3,
    peers: ['DSH', 'WorkBuddy'],
    mode: 'relay',
    isLast: true,
  });
  assert.match(text, /最后一棒/);
  assert.match(text, /不用再写交接说明/);
  assert.doesNotMatch(text, /交给下一位继续推进/);
});

test('圆桌：第 1 轮明确告知看不到别人的发言', () => {
  const text = collabBrief({
    total: 3,
    peers: ['DSH', 'WorkBuddy'],
    mode: 'roundtable',
    rounds: 4,
    round: 1,
  });
  assert.match(text, /4 轮/);
  assert.match(text, /看不到别人的发言/);
  assert.doesNotMatch(text, /已经附在后面的任务里/);
});

test('圆桌：第 2 轮起说明发言已附上', () => {
  const text = collabBrief({
    total: 2,
    peers: ['DSH'],
    mode: 'roundtable',
    rounds: 2,
    round: 2,
  });
  assert.match(text, /已经附在后面的任务里/);
  assert.doesNotMatch(text, /看不到别人的发言/);
});

test('主管下属：点名自己负责的那一块', () => {
  const text = collabBrief({
    total: 2,
    peers: ['Claude Code'],
    mode: 'lead',
    role: 'worker',
    label: '整理接口清单',
    leadName: 'DSH',
  });
  assert.match(text, /整理接口清单/);
  assert.match(text, /主管 DSH 把任务拆给/);
  assert.match(text, /你、Claude Code/);
});

test('名单给的是完整名单，不用「另有」把人再加一遍', () => {
  // 线上事故：两位参与者的圆桌，双方都说「还有一位没输出」。
  // 原因是「2 个 Agent 的圆桌（另有 DeepSeek Harness）」——总数已经含了对方，
  // 再用「另有」追加，读起来就是三个人。
  const text = collabBrief({
    total: 2,
    peers: ['DeepSeek Harness'],
    mode: 'roundtable',
    rounds: 4,
    round: 2,
  });
  assert.doesNotMatch(text, /另有|还有/, `名单不该用加法措辞：${text}`);
  assert.match(text, /2 个 Agent/);
  assert.match(text, /你、DeepSeek Harness/);
  assert.match(text, /名单之外没有其他参与者/);
  // 人名的出现次数要跟 total 对得上：2 个人，除了名单本体不该再被点名。
  assert.equal((text.match(/DeepSeek Harness/g) || []).length, 1);
});

test('广播与接力同样给完整名单', () => {
  for (const mode of ['broadcast', 'relay']) {
    const text = collabBrief({ total: 3, peers: ['甲', '乙'], mode });
    assert.doesNotMatch(text, /另有|还有/, `${mode} 用了加法措辞：${text}`);
    assert.match(text, /你、甲、乙/, `${mode} 名单不全：${text}`);
  }
});

test('主管不算执行者，人数也不含它', () => {
  // 主管只跑拆解和最后汇总，不执行任何一块。把它算进执行者，worker 会以为
  // 有一份「主管在做的那部分」可以读，实际那个文件里只有一段 JSON。
  const roster = rosterOf({ mode: 'lead', harnessIds: ['DSH', 'Claude Code', 'WorkBuddy'] });
  assert.equal(roster.leadId, 'DSH');
  assert.equal(roster.total, 2);
  assert.deepEqual(roster.executors, ['Claude Code', 'WorkBuddy']);

  const text = collabBrief({
    total: roster.total,
    peers: ['WorkBuddy'],
    mode: 'lead',
    role: 'worker',
    label: '整理接口清单',
    leadName: 'DSH',
  });
  assert.match(text, /2 个 Agent/);
  assert.doesNotMatch(text, /另有 DSH/);
});

test('非主管模式下第 1 个人也是执行者，不能被摘掉', () => {
  const roster = rosterOf({ mode: 'broadcast', harnessIds: ['A', 'B', 'C'] });
  assert.equal(roster.leadId, '');
  assert.equal(roster.total, 3);
});

test('带显式任务图的 lead 运行全员都是执行者，不摘掉第一个人', () => {
  const two = rosterOf({ mode: 'lead', harnessIds: ['A', 'B'] }, { preset: true });
  assert.equal(two.leadId, '');
  assert.equal(two.total, 2);
  assert.deepEqual(two.executors, ['A', 'B']);
  const three = rosterOf({ mode: 'lead', harnessIds: ['A', 'B', 'C'] }, { preset: true });
  assert.equal(three.leadId, '');
  assert.equal(three.total, 3);
  assert.deepEqual(three.executors, ['A', 'B', 'C']);
});

test('主管模式下只剩一个执行者，仍然要告诉它自己在协作里', () => {
  // 这一块是从主管的拆解里分出来的，写完还要交回去汇总。没人可点名，
  // 但「你不知道自己这一块是从哪来的」这个问题依然存在。
  const roster = rosterOf({ mode: 'lead', harnessIds: ['DSH', 'Claude Code'] });
  assert.equal(roster.total, 1);
  const text = collabBrief({
    total: roster.total,
    mode: 'lead',
    role: 'worker',
    label: '整理接口清单',
    leadName: 'DSH',
  });
  assert.match(text, /主管 DSH 把任务拆给了你/);
  assert.doesNotMatch(text, /1 个 Agent/);
});

test('圆桌：同伴全空手时不许说发言已附上', () => {
  // 同伴第 1 轮全部失败或产出为空时，roundtablePrompt 会明说「暂时还没有发言」。
  // 协作前言要是还在说「已经附在后面的任务里」，同一份 prompt 就前后打架。
  const text = collabBrief({
    total: 2,
    peers: ['DSH'],
    mode: 'roundtable',
    rounds: 3,
    round: 2,
    hasPeerOutput: false,
  });
  assert.match(text, /看不到别人的发言/);
  assert.doesNotMatch(text, /已经附在后面的任务里/);
});

test('接力位置：只有最后一棒是最后一棒', () => {
  // 这条守的是曾经的真实故障：用「名单里还有没有别人」判断末棒，结果每一棒
  // 都被告知自己是最后一棒。名单是所有参与者，跟谁排在最后是两回事。
  const slots = relaySlots([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
  assert.deepEqual(
    slots.map((slot) => slot.isLast),
    [false, false, true],
  );
  assert.equal(slots.filter((slot) => slot.isLast).length, 1, '只能有一个末棒');
  // 一个人跑接力时，它既是第一棒也是最后一棒。
  assert.deepEqual(
    relaySlots([{ id: 'only' }]).map((slot) => slot.isLast),
    [true],
  );
  assert.deepEqual(relaySlots([]), []);
});

test('汇总候选：点名的人排第一，其余按名单顺序兜底', () => {
  const roster = [{ id: 'wb' }, { id: 'dsh' }, { id: 'other' }];
  const order = synthesisCandidates({ id: 'dsh' }, ['wb', 'dsh'], roster);
  assert.deepEqual(
    order.map((item) => item.id),
    ['dsh', 'wb'],
  );
});

test('汇总候选：点名的人这一轮没发过言就直接跳过', () => {
  const roster = [{ id: 'wb' }, { id: 'dsh' }];
  const order = synthesisCandidates({ id: 'wb' }, ['dsh'], roster);
  assert.deepEqual(
    order.map((item) => item.id),
    ['dsh'],
  );
});

test('汇总候选：没人发过言时为空，同一个人不重复出现', () => {
  const roster = [{ id: 'wb' }, { id: 'wb' }, { id: 'dsh' }];
  assert.deepEqual(synthesisCandidates({ id: 'wb' }, [], roster), []);
  // 名单里重复出现的同一个 id 只留一次，否则会对着同一个人重试两遍。
  const order = synthesisCandidates({ id: 'wb' }, ['wb', 'dsh'], roster);
  assert.deepEqual(
    order.map((item) => item.id),
    ['wb', 'dsh'],
  );
});

test('每条协作前言都带上这三条硬要求', () => {
  const cases = [
    { total: 2, peers: ['A'], mode: 'broadcast' },
    { total: 2, peers: ['A'], mode: 'relay', isLast: false },
    { total: 2, peers: ['A'], mode: 'roundtable', round: 1 },
    { total: 2, peers: ['A'], mode: 'lead', role: 'worker', label: 'x' },
  ];
  for (const input of cases) {
    const text = collabBrief(input);
    assert.match(text, /不要开场白/, `${input.mode} 缺开场白约束`);
    assert.match(text, /别替他们说话/, `${input.mode} 缺越界约束`);
    assert.match(text, /把握不足的地方单独标出来/, `${input.mode} 缺不确定性约束`);
  }
});

/* ── 汇总重试循环 ─────────────────────────────────────────
 *
 * 这一段是线上故障的直接修复点：点名汇总的那个 Harness 一个字都没吐，
 * 整次协作就以「汇总失败」收尾，前面几轮全白跑。只测 synthesisCandidates
 * 是不够的 —— 那只测了「选谁」，没测「选完跑空之后会不会真的换人」。
 * 所以这里用真实 Store + 注入的假执行器，把循环本身跑一遍。
 */

const SYNTH_MARK = '你是这次协作的汇总者';

function makeHarness(id, name) {
  return { id, name, monogram: name.slice(0, 2), detected: true, timeoutMs: 60_000 };
}

/**
 * 一次性并发闸门：够 capacity 个进入才一起放行。
 *
 * 用它代替 `setTimeout(40)`：串行用例里第二个人永远不会到，靠 300ms 超时
 * 收尾；并行用例里两个人到齐就立刻放行。这样「peak 是几」由调度决定，
 * 不由机器快慢决定。
 */
function makeGate(capacity) {
  let arrived = 0;
  let open;
  const opened = new Promise((resolve) => {
    open = resolve;
  });
  return async function enter() {
    arrived += 1;
    if (arrived >= capacity) open();
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(resolve, 300);
    });
    await Promise.race([opened, timeout]);
    clearTimeout(timer);
  };
}

function fakeConfig(harnesses, roots, extra = {}) {
  return {
    settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: roots, ...extra },
    findHarness: (id) => harnesses.find((item) => item.id === id) || null,
    runtimeSecrets: () => ({}),
  };
}

/** 每个用例一份独立的会话文件，跑完就删，不碰用户真实的 sessions.json。 */
function tempStore(t) {
  const file = path.join(os.tmpdir(), `icolink-test-${randomUUID()}.json`);
  t.after(() => {
    try {
      fs.unlinkSync(file);
    } catch {
      /* 文件可能压根没落盘 */
    }
    // P-301 之后每条运行单独落一个文件，清理时也要带走这个目录。
    try {
      fs.rmSync(`${file}.runs`, { recursive: true, force: true });
    } catch {
      /* 目录可能没建起来 */
    }
  });
  return new Store(file);
}

const TERMINAL_STATES = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);

async function waitRun(store, id) {
  for (let i = 0; i < 400; i += 1) {
    const run = store.get(id);
    if (run && TERMINAL_STATES.has(run.state)) return run;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('运行没有在预期时间内结束');
}

const okStep = (harness) => ({
  state: 'COMPLETED',
  reason: 'ok',
  output: `${harness.name} 的产出`,
  exitCode: 0,
  durationMs: 5,
  error: '',
  truncated: false,
  stdinMode: false,
});

test('汇总：点名的人跑空就换下一个，attempt 如实记下来', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const ref = { runId: '' };
  let noteDuringRetry = '';

  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    execute: async ({ harness, prompt }) => {
      if (!prompt.includes(SYNTH_MARK)) return okStep(harness);
      if (harness.id === 'a') {
        return {
          ...okStep(harness),
          state: 'FAILED',
          reason: 'empty_output',
          output: '',
          error: '一个字都没写',
        };
      }
      // 换到第二个人时，界面上应该已经能看到「正在换人重试」。
      noteDuringRetry = store.get(ref.runId)?.note || '';
      return { ...okStep(harness), output: '合并后的结论' };
    },
  });

  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a', 'b'],
    mode: 'broadcast',
    synthesize: true,
    synthesizerId: 'a',
    cwd: roots[0],
  });
  ref.runId = started.id;
  const done = await waitRun(store, started.id);

  assert.equal(done.synthesis.state, 'COMPLETED');
  assert.equal(done.synthesis.harnessId, 'b', '跑空之后必须换人');
  assert.equal(done.synthesis.attempt, 2, '第二次尝试要标成 2');
  assert.match(noteDuringRetry, /正在换人重试/, '重试期间要能看出第一个人已经跑空');
  assert.equal(done.note, '', '成了之后要把过程提示清掉，恢复原来的 note');
});

test('汇总：用户点了停止就不再换人重试', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const ref = { runId: '' };
  let synthCalls = 0;

  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    execute: async ({ harness, prompt }) => {
      if (!prompt.includes(SYNTH_MARK)) return okStep(harness);
      synthCalls += 1;
      orchestrator.cancel(ref.runId);
      return { ...okStep(harness), state: 'CANCELLED', reason: 'cancelled', output: '', error: '已取消' };
    },
  });

  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a', 'b'],
    mode: 'broadcast',
    synthesize: true,
    synthesizerId: 'a',
    cwd: roots[0],
  });
  ref.runId = started.id;
  const done = await waitRun(store, started.id);

  assert.equal(synthCalls, 1, '停止不是故障，不该换人再跑一遍');
  assert.equal(done.state, 'CANCELLED');
  assert.match(done.note, /汇总已取消/);
});

test('汇总：全都跑空时说清试了几个', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙'), makeHarness('c', '丙')];
  const attempts = [];

  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    execute: async ({ harness, prompt }) => {
      if (!prompt.includes(SYNTH_MARK)) return okStep(harness);
      attempts.push(harness.id);
      return { ...okStep(harness), state: 'FAILED', reason: 'empty_output', output: '', error: '没有输出' };
    },
  });

  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a', 'b', 'c'],
    mode: 'broadcast',
    synthesize: true,
    synthesizerId: 'a',
    cwd: roots[0],
  });
  const done = await waitRun(store, started.id);

  assert.deepEqual(attempts, ['a', 'b', 'c'], '按名单顺序依次兜底，不多不少');
  assert.match(done.note, /试了 3 个 Harness/);
});

test('圆桌轮数：上界 12、默认 4，越界与非法值都有确定结果', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('a', '甲')];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    execute: async ({ harness }) => okStep(harness),
  });

  const start = (rounds) =>
    orchestrator.start({
      prompt: '做点事',
      harnessIds: ['a'],
      mode: 'roundtable',
      rounds,
      cwd: roots[0],
    });

  // 12 是上限本身，必须原样落地：曾经编排层放到 12、store 又压回 4，
  // 界面上填 12 跑出来还是 4 轮，谁也不知道是被哪一层吃掉的。
  assert.equal((await start(12)).rounds, 12);
  assert.equal((await start(99)).rounds, 12, '超过上限要钳到 12');
  assert.equal((await start(0)).rounds, 1, '下限是 1');
  assert.equal((await start(undefined)).rounds, 4, '没填就用默认值 4');
  assert.equal((await start('abc')).rounds, 4, '非数字退回默认值');
});

test('单步超时：Harness 自己配的 600 秒不该被全局默认的 300 秒吃掉', () => {
  // 旧写法取 min(run, harness)，run 没指定时是全局默认的 300 秒，于是每个预设
  // 里的 600 秒从来没生效过，报错永远是「超时（300 秒）」。
  const harness = { id: 'dsh', timeoutMs: 600_000 };
  const autoRun = { timeoutMs: 0, timeoutExplicit: false };
  assert.equal(stepTimeoutMs(autoRun, harness, 300_000), 600_000, '没指定时用 Harness 自己的值');

  // 用户在本次运行里显式点了 900 秒，就该用 900 —— 那是针对这一单的决定。
  assert.equal(stepTimeoutMs({ timeoutMs: 900_000, timeoutExplicit: true }, harness, 300_000), 900_000);
  // 显式指定比 Harness 小也是用户的意思，不替他改大。
  assert.equal(stepTimeoutMs({ timeoutMs: 120_000, timeoutExplicit: true }, harness, 300_000), 120_000);

  // Harness 没配过（自定义 Harness）才回落到全局默认。
  assert.equal(stepTimeoutMs(autoRun, { id: 'x' }, 240_000), 240_000);
  // 全都没有时给一个不会 0 毫秒就杀进程的兜底值。
  assert.equal(stepTimeoutMs(autoRun, { id: 'x' }, 0), 600_000);
});

test('圆桌：上一轮缺席的人要按名字说清楚，不能只从名单里消失', () => {
  // 两位参与者的圆桌里，一位超时后另一位说「还有第三位没输出」——空位被模型
  // 自己补成了一个不存在的人。所以缺席必须点名。
  const text = roundtablePrompt('任务', 2, [{ name: '甲', output: '我说完了' }], ['乙']);
  assert.match(text, /上一轮没有产出的是：乙/);
  assert.match(text, /名单之外也没有其他参与者/);
  assert.match(text, /【甲】/, '发过言的人仍要附上正文');
  assert.doesNotMatch(text, /暂时还没有发言/);
});

test('圆桌：全员空手时不再逐个点名，只说没有产出', () => {
  const text = roundtablePrompt('任务', 3, [], []);
  assert.match(text, /其他人上一轮没有产出（超时或失败）/);
  assert.doesNotMatch(text, /上一轮没有产出的是：/);
});

test('圆桌：第 1 轮不提交缺席名单', () => {
  const text = roundtablePrompt('任务', 1, [], []);
  assert.match(text, /暂时还没有发言/);
  assert.doesNotMatch(text, /名单之外也没有其他参与者/, '第 1 轮还没人说话，不该谈缺席');
});

/* ── F-101：主管分工的校验 ──────────────────────────────────
 *
 * 这一节的每一条都对应一个「看起来正常、实际分错了人」的输入。旧实现用
 * `worker.name.includes(wanted)`，wanted 为空时任何名字都命中，于是漏填
 * 执行者会被静默塞给第一个 worker；重名时 find 拿到的也只是名单里的第一个。
 */

const ROSTER = [
  { id: 'codex', name: 'Codex', monogram: 'Co' },
  { id: 'claude', name: 'Claude Code', monogram: 'Cl' },
];

test('F-101：漏写 harness 时报校验错误，不再默认分给第一个人', () => {
  const plan = parseGraphPlan('{"tasks":[{"id":"a","description":"做点事"}]}', ROSTER);
  assert.equal(plan.ok, false);
  assert.equal(plan.graph.tasks.length, 1, '图仍然返回，供排查「模型到底写了什么」');
  assert.ok(plan.problems.some((p) => p.includes('缺少执行者')));
});

test('F-101：未知执行者明确报错，并点出是哪个任务', () => {
  const plan = parseGraphPlan(
    '{"tasks":[{"id":"a","description":"做点事","assignedHarness":"copilot"}]}',
    ROSTER,
  );
  assert.equal(plan.ok, false);
  assert.ok(plan.problems.some((p) => p.includes('a') && p.includes('找不到执行者')));
});

test('F-101：精确 id 与唯一名称都能解析', () => {
  const plan = parseGraphPlan(
    JSON.stringify({
      tasks: [
        { id: 'a', description: 'A', assignedHarness: 'codex' },
        { id: 'b', description: 'B', assignedHarness: 'Claude Code' },
      ],
    }),
    ROSTER,
  );
  assert.deepEqual(plan.problems, []);
  assert.deepEqual(
    plan.graph.tasks.map((item) => item.assignedHarness),
    ['codex', 'claude'],
  );
});

test('F-101：重名 Harness 要求改用 id，不能挑第一个', () => {
  const dup = [
    { id: 'a', name: 'Same', monogram: 'SA' },
    { id: 'b', name: 'Same', monogram: 'SB' },
  ];
  const plan = parseGraphPlan('{"tasks":[{"id":"a","description":"A","assignedHarness":"Same"}]}', dup);
  assert.equal(plan.ok, false);
  assert.ok(plan.problems.some((p) => p.includes('多个同名')));
});

test('F-101：空字符串不是通配符', () => {
  const plan = parseGraphPlan('{"tasks":[{"id":"a","description":"A","assignedHarness":"   "}]}', ROSTER);
  assert.equal(plan.ok, false);
  assert.ok(plan.problems.some((p) => p.includes('缺少执行者')));
});

test('F-101：分工两次校验失败时默认停止，不把原任务广播给所有人', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('lead', '主管'), makeHarness('a', '甲'), makeHarness('b', '乙')];
  const calls = [];

  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    execute: async ({ harness, prompt }) => {
      calls.push(harness.id);
      if (harness.id === 'lead' && prompt.includes('拆解')) {
        return { ...okStep(harness), output: '{"tasks":[{"id":"t1","description":"没有写执行者"}]}' };
      }
      return okStep(harness);
    },
  });

  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['lead', 'a', 'b'],
    mode: 'lead',
    synthesize: false,
    cwd: roots[0],
  });
  const done = await waitRun(store, started.id);

  // 默认停止：状态是失败，而不是「部分完成」——一个子任务都没跑。
  assert.equal(done.state, 'FAILED');
  assert.match(done.note, /两次都没给出合法的任务图/);
  assert.match(done.note, /缺少执行者/);
  assert.match(done.note, /未执行任何子任务/);
  assert.equal(calls.includes('a') || calls.includes('b'), false, '默认不该广播给 worker');
  // O-202 第 11 条：非法规划给一次修正机会，所以主管应被调用两次（原始 + 修正）。
  assert.equal(calls.filter((id) => id === 'lead').length, 2, '非法规划应当只修正一次');
});

test('F-101：显式 planFallback=broadcast 时才退回广播', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('lead', '主管'), makeHarness('a', '甲'), makeHarness('b', '乙')];
  const calls = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    execute: async ({ harness, prompt }) => {
      calls.push(harness.id);
      if (harness.id === 'lead' && prompt.includes('拆解')) {
        return { ...okStep(harness), output: '{"tasks":[{"id":"t1","description":"没有写执行者"}]}' };
      }
      return okStep(harness);
    },
  });

  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['lead', 'a', 'b'],
    mode: 'lead',
    synthesize: false,
    cwd: roots[0],
    planFallback: 'broadcast',
  });
  const done = await waitRun(store, started.id);
  assert.match(done.note, /退化为广播/);
  assert.ok(calls.includes('a') && calls.includes('b'), '显式选择时才广播');
});

test('F-101：重复缩写不能落到部分匹配上', () => {
  const roster = [
    { id: 'a', name: 'Alpha', monogram: 'Al' },
    { id: 'b', name: 'Beta', monogram: 'Al' },
    { id: 'c', name: 'Alp', monogram: 'Cp' },
  ];
  const plan = parseGraphPlan('{"tasks":[{"id":"a","description":"A","assignedHarness":"Al"}]}', roster);
  assert.equal(plan.ok, false);
  assert.ok(plan.problems.some((p) => p.includes('缩写')));
});

/* ── F-102：圆桌结论只看最后一行 ─────────────────────────── */

test('F-102：只认最后一行的结论标记', () => {
  assert.equal(roundtableVerdict('我同意，就这样。[共识]'), 'CONSENSUS');
  assert.equal(roundtableVerdict('上一轮说的 [共识]\n我不同意\n[待议]'), 'DISAGREEMENT');
  assert.equal(roundtableVerdict('正文里提到 [共识]\n但这句才是结尾'), 'INCOMPLETE');
  assert.equal(roundtableVerdict('  \n'), 'INVALID');
});

test('F-102：同一行出现两个标记时以最后那个为准', () => {
  assert.equal(roundtableVerdict('先撤回 [共识]，结论是 [待议]'), 'DISAGREEMENT');
  assert.equal(roundtableVerdict('虽然写了 [待议]，现在定稿 [共识]'), 'CONSENSUS');
});

test('F-102：标记不在行尾、或行尾标记被否定时都不算共识', () => {
  assert.equal(roundtableVerdict('这里提到 [共识] 但后面还有话'), 'INCOMPLETE');
  assert.equal(roundtableVerdict('现在还不能算 [共识]，还差一项验证'), 'INCOMPLETE');
  assert.equal(roundtableVerdict('结论：不是 [共识]'), 'DISAGREEMENT');
  assert.equal(roundtableVerdict('我的结论是 [待议]，不是 [共识]'), 'DISAGREEMENT');
  // 句号、加粗都不该影响行尾判断。
  assert.equal(roundtableVerdict('就这样定了。**[共识]**'), 'CONSENSUS');
});

test('F-102：支持最后一行是结构化 JSON', () => {
  assert.equal(roundtableVerdict('说明\n{"status":"CONSENSUS"}'), 'CONSENSUS');
  assert.equal(roundtableVerdict('{"status":"REQUEST_CHANGES"}'), 'INCOMPLETE');
});

test('F-102：末尾跟 knowledge 代码块或 CLI 噪声时仍按结论标记判定', () => {
  const knowledge = '\n\n```knowledge\n{"type":"fact","content":"x"}\n```';
  assert.equal(roundtableVerdict(`同意，就这样。\n[共识]${knowledge}`), 'CONSENSUS');
  assert.equal(roundtableVerdict(`还有分歧\n[待议]${knowledge}\n`), 'DISAGREEMENT');
  // 知识块写在标记之后（旧提示词顺序）也能认出标记。
  assert.equal(
    roundtableVerdict('同意\n```knowledge\n{"type":"fact","content":"x"}\n```\n[共识]'),
    'CONSENSUS',
  );
  // 未闭合的末尾 knowledge 围栏不能把前面的标记一起吞掉（含无换行 / 同行内容）。
  assert.equal(roundtableVerdict('同意\n[共识]\n```knowledge\n{"type":"fact"'), 'CONSENSUS');
  assert.equal(roundtableVerdict('同意\n[共识]\n```knowledge'), 'CONSENSUS');
  assert.equal(roundtableVerdict('同意\n[共识]\n```knowledge {"type":"fact"}'), 'CONSENSUS');
  // 单行写完的 knowledge 块只跳过这一行，不能把后面的标记吞掉。
  assert.equal(roundtableVerdict('同意\n```knowledge {"type":"fact"} ```\n[共识]'), 'CONSENSUS');
  // 正文行内提到围栏字样（不是行首围栏）不能被当成 knowledge 块删掉。
  const inline = '按约定应使用 ```knowledge 代码块记录事实。\n我的结论是可以定稿。\n[共识]';
  assert.equal(roundtableVerdict(inline), 'CONSENSUS');
  assert.match(cleanStepOutput(inline), /我的结论是可以定稿/);
  // ANSI 颜色、hook 状态行与 tokens used 不应遮住最后一行标记。
  const noisy = '\u001b[32m同意\u001b[0m\n[共识]\nhook: Stop\nhook: Stop Completed\ntokens used\n10,370\n';
  assert.equal(roundtableVerdict(noisy), 'CONSENSUS');
});

test('F-102：有人跑空时不算全员共识，必须跑满轮次', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];

  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    execute: async ({ harness }) => {
      if (harness.id === 'b')
        return { ...okStep(harness), state: 'FAILED', reason: 'empty_output', output: '' };
      return { ...okStep(harness), output: '同意\n[共识]' };
    },
  });

  const started = await orchestrator.start({
    prompt: '讨论',
    harnessIds: ['a', 'b'],
    mode: 'roundtable',
    rounds: 3,
    synthesize: false,
    cwd: roots[0],
  });
  const done = await waitRun(store, started.id);
  assert.equal(Math.max(...done.steps.map((step) => step.round)), 3, '缺席的人不该被移出分母');
});

test('F-102：正文提到共识、结尾却是待议时，不能提前结束', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];

  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    execute: async ({ harness }) => ({
      ...okStep(harness),
      output: '上一轮看起来已经 [共识]\n但我还有依据不足的地方\n[待议]',
    }),
  });

  const started = await orchestrator.start({
    prompt: '讨论',
    harnessIds: ['a', 'b'],
    mode: 'roundtable',
    rounds: 2,
    synthesize: false,
    cwd: roots[0],
  });
  const done = await waitRun(store, started.id);
  assert.equal(Math.max(...done.steps.map((step) => step.round)), 2);
  assert.doesNotMatch(done.note, /提前结束/);
});

test('F-102：全员在最后一行给出 [共识] 时提前收束', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];

  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    execute: async ({ harness }) => ({
      ...okStep(harness),
      output: `${harness.name} 同意这个结论\n[共识]`,
    }),
  });

  const started = await orchestrator.start({
    prompt: '讨论',
    harnessIds: ['a', 'b'],
    mode: 'roundtable',
    rounds: 3,
    synthesize: false,
    cwd: roots[0],
  });
  const done = await waitRun(store, started.id);

  assert.equal(Math.max(...done.steps.map((step) => step.round)), 1, '全员共识应当在第 1 轮收束');
  assert.match(done.note, /提前结束/);
});

/* ── F-103：轮次上限只有一份 ─────────────────────────────── */

test('F-103：第 5 轮之后不再被压回第 4 轮', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('a', '甲')];

  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    execute: async ({ harness }) => ({ ...okStep(harness), output: '还有分歧\n[待议]' }),
  });

  const started = await orchestrator.start({
    prompt: '讨论',
    harnessIds: ['a'],
    mode: 'roundtable',
    rounds: 6,
    synthesize: false,
    cwd: roots[0],
  });
  const done = await waitRun(store, started.id);
  assert.equal(Math.max(...done.steps.map((step) => step.round)), 6);
});

/* ── F-104：Harness 级并发 ───────────────────────────────── */

test('F-104：并发上限默认 1，可按 Harness 覆盖，非法值回到默认', () => {
  assert.equal(harnessLaneLimit({}, 'a'), 1);
  assert.equal(harnessLaneLimit({ defaultHarnessConcurrency: 3 }, 'a'), 3);
  assert.equal(harnessLaneLimit({ defaultHarnessConcurrency: 3, harnessConcurrency: { a: 2 } }, 'a'), 2);
  assert.equal(harnessLaneLimit({ defaultHarnessConcurrency: 0 }, 'a'), 1, '0 不是「不限」');
  assert.equal(harnessLaneLimit({ defaultHarnessConcurrency: 99 }, 'a'), 8, '再大也封顶');
});

test('F-104：调整上限不能丢掉已经排队的任务', async () => {
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const sem = new Semaphore(1);
  await sem.acquire();

  let admitted = false;
  const waiting = sem.acquire().then(() => {
    admitted = true;
  });
  await tick();
  assert.equal(admitted, false, '满员时应当排队');

  // 换成新 Semaphore 会让这个 Promise 永远不 resolve；setLimit 则应当立刻放行。
  sem.setLimit(2);
  await waiting;
  assert.equal(admitted, true);

  // 降限不打断在跑的，但不再放新的进来。
  sem.setLimit(1);
  let blocked = false;
  const again = sem.acquire().then(() => {
    blocked = true;
  });
  sem.release();
  await tick();
  assert.equal(blocked, false, '降到 1 之后、active 仍为 1 时不该再放行');
  sem.release();
  await again;
  assert.equal(blocked, true);
});

test('F-104：同一个 Harness 的两次运行不会同时开进程', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('a', '甲')];
  let active = 0;
  let peak = 0;
  const enter = makeGate(2);

  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    execute: async ({ harness }) => {
      active += 1;
      peak = Math.max(peak, active);
      await enter();
      active -= 1;
      return okStep(harness);
    },
  });

  const [one, two] = await Promise.all([
    orchestrator.start({
      prompt: '一',
      harnessIds: ['a'],
      mode: 'broadcast',
      synthesize: false,
      cwd: roots[0],
    }),
    orchestrator.start({
      prompt: '二',
      harnessIds: ['a'],
      mode: 'broadcast',
      synthesize: false,
      cwd: roots[0],
    }),
  ]);
  await Promise.all([waitRun(store, one.id), waitRun(store, two.id)]);

  assert.equal(peak, 1, '同一个 CLI 同时开两个会话会抢同一份登录态');
});

test('F-104：显式放宽后才会并行，不同 Harness 之间不受影响', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('a', '甲')];
  let active = 0;
  let peak = 0;
  const enter = makeGate(2);

  const config = fakeConfig(harnesses, roots);
  config.settings.harnessConcurrency = { a: 2 };

  const orchestrator = new Orchestrator({
    store,
    config,
    board: null,
    execute: async ({ harness }) => {
      active += 1;
      peak = Math.max(peak, active);
      await enter();
      active -= 1;
      return okStep(harness);
    },
  });

  const [one, two] = await Promise.all([
    orchestrator.start({
      prompt: '一',
      harnessIds: ['a'],
      mode: 'broadcast',
      synthesize: false,
      cwd: roots[0],
    }),
    orchestrator.start({
      prompt: '二',
      harnessIds: ['a'],
      mode: 'broadcast',
      synthesize: false,
      cwd: roots[0],
    }),
  ]);
  await Promise.all([waitRun(store, one.id), waitRun(store, two.id)]);

  assert.equal(peak, 2, '显式改成 2 才允许同一 Harness 并行');
});

/* S-103：进程结束后资源必须归还。
 *
 * 这里模拟的是「runner 收到 abort 后收敛」的那一半。真正的杀进程在
 * runner.test.js 里用真实子进程验证过；这一条盯编排层：取消之后
 * Harness lane、全局槽位和排队者是不是都回到了零。
 */

test('S-103 取消后 Harness lane、全局槽位与排队任务全部收敛', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('a', '甲')];
  let entered = 0;

  const cancelledStep = {
    state: 'CANCELLED',
    reason: 'cancelled',
    output: '',
    exitCode: null,
    durationMs: 1,
    error: '已取消',
    truncated: false,
    stdinMode: false,
  };

  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    execute: async ({ signal }) => {
      entered += 1;
      if (signal?.aborted) return cancelledStep;
      // 真实 runner 收到 abort 会收掉进程并 resolve；这里等价地等信号。
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      return cancelledStep;
    },
  });

  const runs = await Promise.all([
    orchestrator.start({
      prompt: '一',
      harnessIds: ['a'],
      mode: 'broadcast',
      synthesize: false,
      cwd: roots[0],
    }),
    orchestrator.start({
      prompt: '二',
      harnessIds: ['a'],
      mode: 'broadcast',
      synthesize: false,
      cwd: roots[0],
    }),
    orchestrator.start({
      prompt: '三',
      harnessIds: ['a'],
      mode: 'broadcast',
      synthesize: false,
      cwd: roots[0],
    }),
  ]);

  // 等第一个真的进到 execute：此时另外两个已经排在 lane 上。
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(entered, 1, 'lane 上限是 1，不该同时进两个人');

  for (const run of runs) orchestrator.cancel(run.id);
  await Promise.all(runs.map((run) => waitRun(store, run.id)));

  // B01：取消不能只收敛 run，已经进入 RUNNING 的 step 也必须落终态。
  for (const run of runs) {
    const done = store.get(run.id);
    for (const step of done.steps) {
      assert.notEqual(step.state, 'RUNNING', `取消后 ${run.id}/${step.id} 仍停在 RUNNING`);
      assert.ok(step.endedAt, `取消后 ${run.id}/${step.id} 缺少 endedAt`);
    }
  }

  const lane = orchestrator.harnessSems.get('a');
  assert.equal(orchestrator.sem.active, 0, '全局槽位没有归还');
  assert.equal(orchestrator.sem.queue.length, 0, '全局队列还有等待者');
  assert.equal(lane.active, 0, 'Harness lane 没有归还');
  assert.equal(lane.queue.length, 0, 'lane 队列还有等待者');
});

/* S-103：退出原因必须能被程序读到。
 *
 * 以前只有 status + 一句中文 error，调用方想区分「超时」和「取消」只能
 * 去匹配句子。这里盯三处：写进去、重启后读回来、对外快照里还在。
 * 任何一处漏了，前端就只能回到截字符串的老路。
 */

test('S-103 退出原因能落盘、读回，也出现在对外快照里', async (t) => {
  const file = path.join(os.tmpdir(), `icolink-reason-${randomUUID()}.json`);
  t.after(() => {
    try {
      fs.unlinkSync(file);
    } catch {
      /* 已删 */
    }
  });

  const store = new Store(file);
  const run = store.createRun({ prompt: '做点事', mode: 'broadcast', cwd: os.tmpdir(), harnessIds: ['a'] });
  const step = store.addStep(run.id, { harnessId: 'a', name: '甲', monogram: '甲' });
  store.updateStep(run.id, step.id, { state: 'FAILED', reason: 'timeout_idle', error: '超时' });
  store.persist();

  const reloaded = new Store(file);
  assert.equal(reloaded.get(run.id).steps[0].reason, 'timeout_idle', '重启后退出原因不能丢');
  assert.equal(publicRun(reloaded.get(run.id)).steps[0].reason, 'timeout_idle', '对外快照要带上原因');
});

/* ── 预算（O-210）──────────────────────────────────────────── */

/**
 * 预算的集成用例。
 *
 * 单测盯的是账本本身（test/budget.test.js）；这里盯的是「账本有没有真的
 * 拦住调度」。两件事容易分家：预算算得对，但编排器在步前不判、步后不查，
 * 用户看到的仍是「跑完了，超了也不知道」。
 */

test('O-210 输出超限按停止策略收场，note 说清是哪一项', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-budget-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const store = tempStore(t);
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    // 上限取模块允许的最小值 1000；两个人各产 600 字，各自没超、合起来超。
    // 用 6 会被夹到 1000——那条夹取规则本身有测试盯着，这里不该重复踩。
    execute: async ({ harness }) => ({ ...okStep(harness), output: 'x'.repeat(600) }),
  });

  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a', 'b'],
    mode: 'broadcast',
    synthesize: false,
    cwd: roots[0],
    budget: { limits: { maxOutputChars: 1000 } },
  });
  const done = await waitRun(store, started.id);

  assert.equal(done.state, 'CANCELLED', '预算用尽的运行不能显示成「完成」');
  assert.match(done.note, /预算用尽/);
  assert.match(done.note, /输出总量/);
  const snapshot = publicRun(done).budget;
  assert.equal(snapshot.status, 'exceeded');
  assert.equal(snapshot.usage.find((row) => row.key === 'maxOutputChars').status, 'exceeded');
  assert.ok(
    snapshot.events.some((event) => event.kind === 'stop'),
    '超限必须留痕',
  );
});

test('O-210 ask 策略挂起等授权，授权后继续跑完', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-budget-ask-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const store = tempStore(t);
  const calls = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async ({ harness }) => {
      calls.push(harness.id);
      return { ...okStep(harness), output: 'x'.repeat(1200) };
    },
  });

  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a', 'b'],
    mode: 'relay',
    synthesize: false,
    cwd: roots[0],
    budget: { policy: 'ask', limits: { maxOutputChars: 1000 } },
  });

  // 第一棒产出 5 个字就超了；第二棒开跑前的闸门把运行挂起。
  let paused = null;
  for (let i = 0; i < 200; i += 1) {
    const run = store.get(started.id);
    if (run?.budget?.paused) {
      paused = run;
      break;
    }
    if (run && TERMINAL_STATES.has(run.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(paused, '策略是 ask 时必须停下来等授权，不能一路跑完');
  assert.match(paused.note, /等待授权/);
  assert.equal(calls.length, 1, '等授权期间不该再开新任务');

  // 放宽到 6000：两棒共 2400 字，授权后要够跑完，否则会再停一次。
  const result = orchestrator.grantBudget(started.id, { maxOutputChars: 5000 });
  assert.equal(result.ok, true);
  const done = await waitRun(store, started.id);
  assert.equal(done.state, 'COMPLETED');
  assert.deepEqual(calls, ['a', 'b'], '授权之后第二棒要真的跑');
  assert.equal(publicRun(done).budget.paused, false);
});

test('O-210 拒绝授权等同停止', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-budget-deny-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const store = tempStore(t);
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    // 第一棒就超限（1200 > 1000），运算会停在等授权。
    execute: async ({ harness }) => ({ ...okStep(harness), output: 'x'.repeat(1200) }),
  });

  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a', 'b'],
    mode: 'relay',
    synthesize: false,
    cwd: roots[0],
    budget: { policy: 'ask', limits: { maxOutputChars: 1000 } },
  });

  for (let i = 0; i < 200; i += 1) {
    const run = store.get(started.id);
    if (run?.budget?.paused) break;
    if (run && TERMINAL_STATES.has(run.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  orchestrator.denyBudget(started.id);
  const done = await waitRun(store, started.id);
  assert.equal(done.state, 'CANCELLED');
  assert.match(done.note, /预算用尽/);
});

test('O-210 degrade 策略不中断，只跳过汇总', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-budget-degrade-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const store = tempStore(t);
  const calls = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async ({ harness, prompt }) => {
      calls.push({ id: harness.id, prompt });
      return { ...okStep(harness), output: 'x'.repeat(1200) };
    },
  });

  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a', 'b'],
    mode: 'relay',
    // 汇总开着：降级要能把这一步切掉，否则「降级」只是换个说法的停止。
    synthesize: true,
    cwd: roots[0],
    budget: { policy: 'degrade', limits: { maxOutputChars: 1000 } },
  });
  const done = await waitRun(store, started.id);

  assert.equal(done.state, 'COMPLETED', '降级是收口，不是中断');
  assert.equal(done.outcome, 'partial', '少了一棒与汇总，不能算完整完成');
  assert.match(done.note, /降级|跳过最终汇总/);
  assert.equal(
    calls.some((call) => call.prompt.includes('汇总')),
    false,
    '降级后不该再起汇总',
  );
});

test('O-210 没设预算时不出现任何限制，也不写预算事件', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-budget-none-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('a', '甲')];
  const store = tempStore(t);
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async ({ harness }) => okStep(harness),
  });

  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: roots[0],
  });
  const done = await waitRun(store, started.id);
  assert.equal(done.state, 'COMPLETED');
  const snapshot = publicRun(done).budget;
  assert.ok(snapshot, '快照本身要在，界面据此显示「未知」的那两项');
  assert.equal(snapshot.status, 'ok');
  assert.equal(snapshot.events.length, 0);
  assert.equal(snapshot.limits.maxOutputChars, null);
});

test('O-211 主管模式按预算压缩上游材料，并把压缩记录挂到那一步上', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-ctx-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('lead', '主管'), makeHarness('a', '甲'), makeHarness('b', '乙')];
  const store = tempStore(t);
  const prompts = [];
  const orchestrator = new Orchestrator({
    store,
    // 输入预算压到 1200 字：甲那 4000 字的产出必须被摘要，否则下游会被整段淹没。
    config: {
      settings: {
        maxConcurrent: 2,
        defaultTimeoutMs: 60_000,
        workspaceRoots: roots,
        context: { inputChars: 1200 },
      },
      findHarness: (id) => harnesses.find((item) => item.id === id) || null,
      runtimeSecrets: () => ({}),
    },
    execute: async ({ harness, prompt }) => {
      if (harness.id === 'lead' && prompt.includes('拆解')) {
        return {
          ...okStep(harness),
          output: JSON.stringify({
            tasks: [
              { id: 'a', description: '先做 A', assignedHarness: 'a' },
              { id: 'b', description: '再做 B', assignedHarness: 'b', dependencies: ['a'] },
            ],
          }),
        };
      }
      prompts.push({ id: harness.id, prompt });
      if (harness.id === 'a')
        return {
          ...okStep(harness),
          output: `关键约束：必须保留这段。\n${'中间正文'.repeat(1000)}\n结论：可以发布。`,
        };
      return okStep(harness);
    },
  });

  const started = await orchestrator.start({
    prompt: '整体任务',
    harnessIds: ['lead', 'a', 'b'],
    mode: 'lead',
    synthesize: false,
    cwd: roots[0],
  });
  const done = await waitRun(store, started.id);
  assert.equal(done.state, 'COMPLETED');

  const bPrompt = prompts.find((item) => item.id === 'b')?.prompt || '';
  assert.match(bPrompt, /上游成果/, '下游要收到上游材料');
  assert.match(bPrompt, /中间省略 \d+ 字/, '超预算的部分要被压缩');
  assert.match(bPrompt, /关键约束：必须保留这段/, '开头约束不能被摘要吃掉');
  assert.match(bPrompt, /结论：可以发布/, '结尾结论也要留住');

  const bStep = publicRun(done).steps.find((step) => step.harnessId === 'b');
  assert.ok(bStep.context, '压缩行为要记在步骤上');
  assert.equal(bStep.context.budgetSource, 'settings');
  assert.equal(bStep.context.budgetChars, 1200);
  assert.ok(bStep.context.actions.length > 0);
  assert.ok(bStep.context.usedChars <= 1200 + 200, `实际注入 ${bStep.context.usedChars} 字，超出预算太多`);
});

test('O-209 前一人提交的条目会出现在后一人的提示里', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-kn-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const store = tempStore(t);
  const prompts = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async ({ harness, prompt }) => {
      if (harness.id === 'a') {
        return {
          ...okStep(harness),
          output: [
            '我查完了。',
            '```knowledge',
            '{"type":"fact","content":"项目用 Electron 管理窗口"}',
            '```',
          ].join('\n'),
        };
      }
      prompts.push({ id: harness.id, prompt });
      return okStep(harness);
    },
  });

  // 接力是串行的：甲先跑完，乙的提示里必须已经能看到甲提交的那条。
  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a', 'b'],
    mode: 'relay',
    synthesize: false,
    cwd: roots[0],
  });
  const done = await waitRun(store, started.id);
  assert.equal(done.state, 'COMPLETED');

  const knowledge = orchestrator.knowledgeOf(started.id);
  assert.equal(knowledge.counts.total, 1);
  assert.equal(knowledge.entries[0].type, 'fact');
  assert.equal(knowledge.entries[0].sourceHarness, 'a');
  assert.match(knowledge.entries[0].content, /Electron/);

  // 关键断言：乙的提示里真的出现了甲提交的条目，而且是可引用的 ID 形式。
  const bPrompt = prompts.find((item) => item.id === 'b')?.prompt || '';
  assert.match(bPrompt, /已知条目/, '后一人要看到结构化知识摘要');
  assert.match(bPrompt, new RegExp(knowledge.entries[0].id), '摘要里要带可引用的 ID');
  assert.match(bPrompt, /Electron/, '条目内容要真的出现');
  assert.match(bPrompt, /@knowledge-001/, '要告诉 Agent 引用写法');
});

test('O-209 展示输出去掉提交块后，knowledgeSource 仍能把条目收进知识空间', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-kn-src-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('a', '甲')];
  const store = tempStore(t);
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async ({ harness }) => ({
      ...okStep(harness),
      output: '展示正文（已去掉提交块）',
      knowledgeSource: [
        '展示正文（已去掉提交块）',
        '```knowledge',
        '{"type":"fact","content":"快照里保留的条目"}',
        '```',
      ].join('\n'),
    }),
  });
  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: roots[0],
  });
  await waitRun(store, started.id);
  const knowledge = orchestrator.knowledgeOf(started.id);
  assert.equal(knowledge.counts.total, 1);
  assert.match(knowledge.entries[0].content, /快照里保留的条目/);
});

test('O-209 失败会被记成一条知识，而不是只剩一行报错', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-kn-fail-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('a', '甲')];
  const store = tempStore(t);
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async () => ({ ...okStep({ name: '甲' }), state: 'FAILED', output: '', error: '沙箱不给网络' }),
  });

  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: roots[0],
  });
  await waitRun(store, started.id);

  const knowledge = orchestrator.knowledgeOf(started.id);
  assert.equal(knowledge.counts.total, 1);
  assert.equal(knowledge.entries[0].type, 'failure');
  assert.match(knowledge.entries[0].content, /沙箱不给网络/);
});

test('O-202 整体任务只给有界摘要，不再把完整指令复制给每个子任务', () => {
  const long = [
    '请重构这个项目里所有的错误处理，目标是不再吞掉异常。',
    ...Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 段：一些背景说明，用来把指令撑长。`),
    '必须保留现有的 API 形状，不要改动对外导出。',
    '禁止在日志里打印任何令牌。',
  ].join('\n');

  const brief = globalBrief(long);
  assert.ok(brief.length <= 900 + 200, `摘要 ${brief.length} 字，超出有界范围`);
  assert.match(brief, /重构这个项目里所有的错误处理/, '开头目标要保留');
  assert.match(brief, /必须保留现有的 API 形状/, '约束不能丢');
  assert.match(brief, /禁止在日志里打印任何令牌/, '约束不能丢');
  assert.match(brief, /其余部分不再重复发送/);
  assert.ok(brief.length < long.length / 2, '长指令应显著变短');

  // 短指令原样返回：为几十个字去做摘要只会引入歧义。
  assert.equal(globalBrief('修一个 bug'), '修一个 bug');
  // limit 是硬上限，不是「大概」：约束行的 `- ` 与标题都要算进去。
  assert.ok(globalBrief('短'.repeat(3000), { limit: 100 }).length <= 100);
});

test('O-201 任务图与质量报告写进运行记录，跑完还能还原', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-graph-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('lead', '主管'), makeHarness('a', '甲'), makeHarness('b', '乙')];
  const store = tempStore(t);
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async ({ harness, prompt }) => {
      if (harness.id === 'lead' && prompt.includes('拆解')) {
        return {
          ...okStep(harness),
          output: JSON.stringify({
            tasks: [
              { id: 't1', description: '先做 A', assignedHarness: 'a' },
              { id: 't2', description: '再做 B', assignedHarness: 'b', dependencies: ['t1'] },
            ],
          }),
        };
      }
      return okStep(harness);
    },
  });

  const started = await orchestrator.start({
    prompt: '整体任务',
    harnessIds: ['lead', 'a', 'b'],
    mode: 'lead',
    synthesize: false,
    cwd: roots[0],
  });
  const done = await waitRun(store, started.id);
  const snapshot = publicRun(done);

  assert.ok(snapshot.graph, '任务图要落进运行记录');
  assert.equal(snapshot.graph.tasks.length, 2);
  const t2 = snapshot.graph.tasks.find((task) => task.id === 't2');
  assert.deepEqual(t2.dependencies, ['t1']);
  assert.equal(t2.status, 'COMPLETED');
  assert.ok(snapshot.graph.tasks.every((task) => typeof task.ok === 'boolean'));
  // 只有索引，不重复存整段输出。
  assert.ok(snapshot.graph.tasks.every((task) => (task.outputDigest || '').length <= 200));

  assert.ok(snapshot.quality, '质量报告要落进运行记录');
  assert.equal(typeof snapshot.quality.verdict, 'string');
  assert.ok(Array.isArray(snapshot.quality.reasons));
});

test('O-209 人工可以把提交的条目标成已验证或有争议', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-knv-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const store = tempStore(t);
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async ({ harness }) =>
      harness.id === 'a'
        ? { ...okStep(harness), output: '```knowledge\n{"type":"fact","content":"端口是 5173"}\n```' }
        : okStep(harness),
  });

  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a', 'b'],
    mode: 'relay',
    synthesize: false,
    cwd: roots[0],
  });
  await waitRun(store, started.id);

  const before = orchestrator.knowledgeOf(started.id);
  assert.equal(before.counts.total, 1);
  assert.equal(before.entries[0].stage, 'draft');

  const verified = orchestrator.reviewKnowledge(started.id, { id: before.entries[0].id, action: 'verify' });
  assert.equal(verified.verification, 'verified');
  assert.equal(verified.stage, 'confirmed');
  assert.equal(orchestrator.knowledgeOf(started.id).counts.confirmed, 1);

  const disputed = orchestrator.reviewKnowledge(started.id, { id: before.entries[0].id, action: 'dispute' });
  assert.equal(disputed.verification, 'disputed');
  assert.equal(disputed.stage, 'draft', '有争议就不能同时算确认');

  assert.throws(
    () => orchestrator.reviewKnowledge(started.id, { id: 'knowledge-999', action: 'verify' }),
    /找不到这条知识/,
  );
  assert.throws(
    () => orchestrator.reviewKnowledge('run_nonexistent', { id: 'knowledge-001', action: 'verify' }),
    /没有知识记录/,
  );
});

test('O-207 复核耗尽：任务图 FAILED，run 不能再报成完成', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-revexh-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('lead', '主管'), makeHarness('a', '甲'), makeHarness('r', '审')];
  const store = tempStore(t);
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async ({ harness, prompt }) => {
      if (harness.id === 'lead' && prompt.includes('拆解')) {
        return {
          ...okStep(harness),
          output: JSON.stringify({
            tasks: [
              {
                id: 't1',
                description: '实现登录',
                assignedHarness: 'a',
                reviewer: 'r',
                reviewPolicy: { maxRevisions: 1 },
              },
            ],
          }),
        };
      }
      if (harness.id === 'r') {
        return {
          ...okStep(harness),
          output:
            '{"status":"REQUEST_CHANGES","issues":[{"severity":"high","description":"没有处理失败分支"}]}',
        };
      }
      return { ...okStep(harness), output: '还是没改好' };
    },
  });

  const started = await orchestrator.start({
    prompt: '整体任务',
    harnessIds: ['lead', 'a', 'r'],
    mode: 'lead',
    synthesize: false,
    cwd: roots[0],
  });
  const done = await waitRun(store, started.id);
  const snapshot = publicRun(done);

  assert.equal(snapshot.graph.tasks[0].needsHuman, true);
  assert.equal(snapshot.graph.ok, false);
  assert.equal(snapshot.state, 'FAILED', '任务图里已经失败，run 不能报 completed');
  assert.equal(snapshot.outcome, null, '没过审的运行不能算 ok');
});

test('O-207 只有主管加一个 worker 时，点名复核也不会静默跳过', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-review1-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('lead', '主管'), makeHarness('a', '甲')];
  const store = tempStore(t);
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async ({ harness, prompt }) => {
      if (harness.id === 'lead' && prompt.includes('拆解')) {
        return {
          ...okStep(harness),
          output: JSON.stringify({
            tasks: [
              {
                id: 't1',
                description: '做点事',
                assignedHarness: 'a',
                reviewer: 'a',
              },
            ],
          }),
        };
      }
      return okStep(harness);
    },
  });

  const started = await orchestrator.start({
    prompt: '整体任务',
    harnessIds: ['lead', 'a'],
    mode: 'lead',
    synthesize: false,
    cwd: roots[0],
  });
  const done = await waitRun(store, started.id);
  const task = publicRun(done).graph.tasks[0];
  assert.equal(task.reviews.length, 1, '点了名就必须留下审查记录');
  assert.equal(task.reviews[0].status, 'UNREVIEWED', '没人可换时记未审查，不冒充通过');
  assert.equal(task.needsHuman, true, '未复核必须留给人看');
  assert.equal(publicRun(done).state, 'FAILED', '未复核不能把运行报成完成');
});

test('B04 取消运行会停止任务图并取消正在执行的节点', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-graph-cancel-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('lead', '主管'), makeHarness('a', '甲'), makeHarness('b', '乙')];
  const store = tempStore(t);
  let started = 0;
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async ({ harness, prompt, signal }) => {
      if (harness.id === 'lead' && prompt.includes('拆解')) {
        return {
          ...okStep(harness),
          output: JSON.stringify({
            tasks: [
              { id: 't1', description: '做 A', assignedHarness: 'a' },
              { id: 't2', description: '做 B', assignedHarness: 'b' },
            ],
          }),
        };
      }
      started += 1;
      if (!signal?.aborted) {
        await new Promise((resolve) => signal?.addEventListener('abort', resolve, { once: true }));
      }
      return { ...okStep(harness), state: 'CANCELLED', reason: 'cancelled', output: '', error: '已取消' };
    },
  });

  const run = await orchestrator.start({
    prompt: '整体任务',
    harnessIds: ['lead', 'a', 'b'],
    mode: 'lead',
    synthesize: false,
    cwd: roots[0],
  });
  for (let i = 0; i < 100 && started < 2; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(started, 2, '两个独立节点应并行启动');
  orchestrator.cancel(run.id);
  const done = await waitRun(store, run.id);

  assert.equal(done.state, 'CANCELLED');
  assert.ok(Array.isArray(done.graph?.tasks), '取消后任务图仍要落盘');
  assert.deepEqual(
    done.graph.tasks.map((task) => task.status),
    ['CANCELLED', 'CANCELLED'],
    '取消不能把节点记成 FAILED/BLOCKED',
  );
  assert.equal(started, 2, '取消后不能再派发新的 Harness 调用');
});

test('N02 预算停止会中止任务图，剩余节点记 CANCELLED 而不是 FAILED', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-graph-budget-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('lead', '主管'), makeHarness('a', '甲'), makeHarness('b', '乙')];
  const store = tempStore(t);
  const started = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async ({ harness, prompt }) => {
      if (harness.id === 'lead' && prompt.includes('拆解')) {
        return {
          ...okStep(harness),
          output: JSON.stringify({
            tasks: [
              { id: 't1', description: '做 A', assignedHarness: 'a' },
              { id: 't2', description: '做 B', assignedHarness: 'b', dependencies: ['t1'] },
              { id: 't3', description: '做 C', assignedHarness: 'a', dependencies: ['t2'] },
            ],
          }),
        };
      }
      started.push(harness.id);
      return { ...okStep(harness), output: 'x'.repeat(600) };
    },
  });

  const run = await orchestrator.start({
    prompt: '整体任务',
    harnessIds: ['lead', 'a', 'b'],
    mode: 'lead',
    synthesize: false,
    cwd: roots[0],
    budget: { limits: { maxOutputChars: 1000 } },
  });
  const done = await waitRun(store, run.id);

  assert.equal(done.state, 'CANCELLED');
  assert.match(done.note, /预算用尽/);
  assert.deepEqual(
    done.graph.tasks.map((task) => task.status),
    ['COMPLETED', 'COMPLETED', 'CANCELLED'],
    '预算停止后的节点不能记成 FAILED/BLOCKED',
  );
  assert.equal(started.length, 2, '预算用尽后不能再启动新的 Harness');
});

test('N03 任务图协调器还在时，停止请求不提前终结运行', (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-cancel-window-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('a', '甲')];
  const store = tempStore(t);
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async ({ harness }) => okStep(harness),
  });
  const run = store.createRun({ prompt: '做点事', mode: 'lead', harnessIds: ['a'], cwd: roots[0] });
  const controller = new AbortController();
  orchestrator.runSignals.set(run.id, controller);

  const pending = orchestrator.cancel(run.id);
  assert.equal(controller.signal.aborted, true, '图信号要被中止');
  assert.equal(pending.cancelled, true);
  assert.notEqual(pending.state, 'CANCELLED', '协调器还在，不能提前写终态');

  orchestrator.runSignals.delete(run.id);
  const settled = orchestrator.cancel(run.id);
  assert.equal(settled.state, 'CANCELLED', '没有协调器时才由 cancel 收尾');
});

test('N16 预算 degrade 记跳过，不把任务判成失败或取消', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-graph-degrade-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('lead', '主管'), makeHarness('a', '甲'), makeHarness('b', '乙')];
  const store = tempStore(t);
  const started = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async ({ harness, prompt }) => {
      if (harness.id === 'lead' && prompt.includes('拆解')) {
        return {
          ...okStep(harness),
          output: JSON.stringify({
            tasks: [
              { id: 't1', description: '做 A', assignedHarness: 'a' },
              { id: 't2', description: '做 B', assignedHarness: 'b', dependencies: ['t1'] },
              { id: 't3', description: '做 C', assignedHarness: 'a', dependencies: ['t2'] },
            ],
          }),
        };
      }
      started.push(harness.id);
      return { ...okStep(harness), output: 'x'.repeat(600) };
    },
  });

  const run = await orchestrator.start({
    prompt: '整体任务',
    harnessIds: ['lead', 'a', 'b'],
    mode: 'lead',
    synthesize: false,
    cwd: roots[0],
    budget: { policy: 'degrade', limits: { maxOutputChars: 1000 } },
  });
  const done = await waitRun(store, run.id);

  assert.notEqual(done.state, 'CANCELLED', '降级不是取消');
  const tasks = done.graph.tasks;
  assert.equal(tasks[2].skipped, true, '超出预算的节点应记跳过');
  assert.equal(tasks[2].status, 'COMPLETED', '跳过不是失败，否则下游会被错误阻断');
  assert.equal(started.length, 2, '降级后不再启动新 Harness');
});

test('O-209 有争议的条目不能直接标成已确认', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-knc-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const store = tempStore(t);
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async ({ harness }) =>
      harness.id === 'a'
        ? { ...okStep(harness), output: '```knowledge\n{"type":"fact","content":"端口是 5173"}\n```' }
        : okStep(harness),
  });
  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a', 'b'],
    mode: 'relay',
    synthesize: false,
    cwd: roots[0],
  });
  await waitRun(store, started.id);

  const id = orchestrator.knowledgeOf(started.id).entries[0].id;
  orchestrator.reviewKnowledge(started.id, { id, action: 'dispute' });
  assert.throws(
    () => orchestrator.reviewKnowledge(started.id, { id, action: 'confirm' }),
    /还有争议/,
    '不能造出「有争议 + 已确认」的自相矛盾状态',
  );
});

test('O-212 汇总提示词带来源编号，结论可以追溯到任务', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-src-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('lead', '主管'), makeHarness('a', '甲'), makeHarness('b', '乙')];
  const store = tempStore(t);
  let synthPromptSeen = '';
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async ({ harness, prompt }) => {
      if (harness.id === 'lead' && prompt.includes('拆解')) {
        return {
          ...okStep(harness),
          output: JSON.stringify({
            tasks: [
              { id: 't1', description: '实现登录', assignedHarness: 'a' },
              { id: 't2', description: '补测试', assignedHarness: 'b', dependencies: ['t1'] },
            ],
          }),
        };
      }
      if (harness.id === 'lead' && prompt.includes('汇总者')) {
        synthPromptSeen = prompt;
        return { ...okStep(harness), output: '结论：登录已就绪 [t1]' };
      }
      return okStep(harness);
    },
  });

  const started = await orchestrator.start({
    prompt: '整体任务',
    harnessIds: ['lead', 'a', 'b'],
    mode: 'lead',
    synthesize: true,
    cwd: roots[0],
  });
  const done = await waitRun(store, started.id);
  const snapshot = publicRun(done);

  assert.match(synthPromptSeen, /\[t1\] 甲/, '汇总者要看到任务编号');
  assert.match(synthPromptSeen, /来源索引/);
  assert.match(synthPromptSeen, /标注来源编号/);
  assert.deepEqual(snapshot.sources.map((item) => item.id).sort(), ['t1', 't2']);
  const t1 = snapshot.sources.find((item) => item.id === 't1');
  assert.equal(t1.harnessId, 'a');
});

test('A-408 汇总提示词带输入材料编号，结论能追到材料', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-mat-synth-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const materialPath = path.join(roots[0], '需求.txt');
  fs.writeFileSync(materialPath, '登录必须支持二次验证');
  const harnesses = [makeHarness('lead', '主管'), makeHarness('a', '甲')];
  const store = tempStore(t);
  let synthPromptSeen = '';
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async ({ harness, prompt }) => {
      if (harness.id === 'lead' && prompt.includes('拆解')) {
        return {
          ...okStep(harness),
          output: JSON.stringify({
            tasks: [{ id: 't1', description: '实现登录', assignedHarness: 'a' }],
          }),
        };
      }
      if (harness.id === 'lead' && prompt.includes('汇总者')) {
        synthPromptSeen = prompt;
        return { ...okStep(harness), output: '结论：已支持二次验证 [M1:1]；另一处引用不存在的材料 [M9]' };
      }
      return okStep(harness);
    },
  });

  const started = await orchestrator.start({
    prompt: '整体任务',
    harnessIds: ['lead', 'a'],
    mode: 'lead',
    synthesize: true,
    cwd: roots[0],
    materials: [{ path: materialPath, name: '需求.txt', textStatus: 'text', mediaCategory: 'text' }],
  });
  const done = await waitRun(store, started.id);

  assert.match(synthPromptSeen, /输入材料索引/, '汇总者要看到材料编号');
  assert.match(synthPromptSeen, /\[?M1\]?：需求\.txt/, '材料编号与文件名要能对上');
  assert.deepEqual(
    (done.materials || []).map((item) => item.id),
    ['M1'],
  );
  // 引用要真的被校验：合法的落到行号与摘录，编出来的编号判无效并留原因。
  const citations = done.citations || [];
  const valid = citations.find((item) => item.id === 'M1');
  const invalid = citations.find((item) => item.id === 'M9');
  assert.ok(valid, '合法引用要落库');
  assert.equal(valid.valid, true);
  assert.equal(valid.from, 1);
  assert.match(valid.excerpt, /登录必须支持二次验证/);
  assert.ok(invalid, '编出来的引用也要留下记录');
  assert.equal(invalid.valid, false);
  assert.match(invalid.reason, /没有这个材料编号/);
});

test('B-W2 invalid_citations 接入真实编排质量报告：任务无效引用不被汇总合法引用抹掉', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-cite-quality-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const materialPath = path.join(roots[0], '约束.txt');
  fs.writeFileSync(materialPath, '必须支持二次验证');
  const harnesses = [makeHarness('lead', '主管'), makeHarness('a', '甲')];
  const store = tempStore(t);
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async ({ harness, prompt }) => {
      if (harness.id === 'lead' && prompt.includes('拆解')) {
        return {
          ...okStep(harness),
          output: JSON.stringify({
            tasks: [{ id: 't1', description: '实现登录', assignedHarness: 'a' }],
          }),
        };
      }
      if (harness.id === 'a') {
        return { ...okStep(harness), output: '实现完成，依据 [M1:1]，另引用了不存在的 [M9]' };
      }
      if (harness.id === 'lead' && prompt.includes('汇总者')) {
        return { ...okStep(harness), output: '结论：已支持二次验证 [M1:1]' };
      }
      return okStep(harness);
    },
  });

  const started = await orchestrator.start({
    prompt: '整体任务',
    harnessIds: ['lead', 'a'],
    mode: 'lead',
    synthesize: true,
    cwd: roots[0],
    materials: [{ path: materialPath, name: '约束.txt', textStatus: 'text', mediaCategory: 'text' }],
  });
  const done = await waitRun(store, started.id);

  assert.equal(done.quality.verdict, 'defective', '任务里的无效引用要让质量结论变成 defective');
  const check = done.quality.ruleChecks.checks.find((item) => item.id === 'invalid_citations');
  assert.ok(check, '真实编排运行的 quality 必须产出 invalid_citations');
  assert.equal(check.params.count, 1);
  assert.deepEqual(check.params.refs, ['M9']);
  assert.ok(
    done.quality.reasonItems.some((item) => item.id === 'invalid_citations'),
    '结构化理由也要包含 invalid_citations',
  );
});

/* ── A-408 引用强制：warn / strict / off 三种策略 ─────────── */

function citationHarnessFixture(t, { citationPolicy, outputs }) {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-cite-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const materialPath = path.join(roots[0], '约束.txt');
  fs.writeFileSync(materialPath, '必须支持二次验证');
  const harnesses = [makeHarness('lead', '主管'), makeHarness('worker', '协助者')];
  const store = tempStore(t);
  const synthPrompts = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots, { citationPolicy }),
    execute: async ({ harness, prompt }) => {
      if (prompt.includes('汇总者')) {
        synthPrompts.push(prompt);
        const output = outputs[Math.min(synthPrompts.length - 1, outputs.length - 1)];
        return { ...okStep(harness), output };
      }
      return { ...okStep(harness), output: '子任务完成' };
    },
  });
  return {
    roots,
    materialPath,
    store,
    orchestrator,
    synthPrompts,
  };
}

async function runWithMaterial(t, fixture) {
  const started = await fixture.orchestrator.start({
    prompt: '整体任务',
    harnessIds: ['lead', 'worker'],
    mode: 'broadcast',
    synthesize: true,
    cwd: fixture.roots[0],
    materials: [{ path: fixture.materialPath, name: '约束.txt', textStatus: 'text', mediaCategory: 'text' }],
  });
  return waitRun(fixture.store, started.id);
}

test('A-408 warn：结论没引用材料时记一条提示，不重试', async (t) => {
  const fixture = citationHarnessFixture(t, {
    citationPolicy: 'warn',
    outputs: ['结论：支持二次验证'],
  });
  const run = await runWithMaterial(t, fixture);
  assert.equal(fixture.synthPrompts.length, 1, 'warn 不该额外重试');
  assert.match(run.note, /没有引用输入材料/);
});

test('A-408 strict：重试一次并强调引用要求；引上了就不留提示', async (t) => {
  const fixture = citationHarnessFixture(t, {
    citationPolicy: 'strict',
    outputs: ['结论：支持二次验证', '结论：支持二次验证 [M1:1]'],
  });
  const run = await runWithMaterial(t, fixture);
  assert.equal(fixture.synthPrompts.length, 2, 'strict 应当重试一次');
  assert.match(fixture.synthPrompts[1], /引用要求（重要）/);
  assert.equal(
    (run.citations || []).some((item) => item.valid),
    true,
  );
  assert.equal(/没有引用输入材料/.test(run.note || ''), false);
});

test('A-408 strict：重试后仍未引用，记提示而不是无限重试', async (t) => {
  const fixture = citationHarnessFixture(t, {
    citationPolicy: 'strict',
    outputs: ['结论：支持二次验证'],
  });
  const run = await runWithMaterial(t, fixture);
  assert.equal(fixture.synthPrompts.length, 2, '只重试一次');
  assert.match(run.note, /严格引用模式下/);
});

test('A-408 off：完全不检查引用', async (t) => {
  const fixture = citationHarnessFixture(t, {
    citationPolicy: 'off',
    outputs: ['结论：支持二次验证'],
  });
  const run = await runWithMaterial(t, fixture);
  assert.equal(fixture.synthPrompts.length, 1);
  assert.equal(/没有引用输入材料/.test(run.note || ''), false);
});

test('O-211 圆桌上一轮发言按预算压缩，不再整段重发', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-rt-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const store = tempStore(t);
  const prompts = [];
  const orchestrator = new Orchestrator({
    store,
    config: {
      settings: {
        maxConcurrent: 2,
        defaultTimeoutMs: 60_000,
        workspaceRoots: roots,
        context: { inputChars: 1000 },
      },
      findHarness: (id) => harnesses.find((item) => item.id === id) || null,
      runtimeSecrets: () => ({}),
    },
    execute: async ({ harness, prompt }) => {
      prompts.push({ id: harness.id, prompt });
      // 第一轮给一份远超预算的产出，第二轮必须看到压缩后的版本。
      return {
        ...okStep(harness),
        output: `开头结论：可用。\n${'中间论述'.repeat(600)}\n结尾风险：需要灰度。`,
      };
    },
  });

  const started = await orchestrator.start({
    prompt: '整体任务',
    harnessIds: ['a', 'b'],
    mode: 'roundtable',
    rounds: 2,
    synthesize: false,
    cwd: roots[0],
  });
  const done = await waitRun(store, started.id);
  assert.equal(done.state, 'COMPLETED');

  const second = prompts.filter((item) => item.prompt.includes('这是第 2 轮讨论'));
  assert.equal(second.length, 2, '两个人各收到一份第二轮提示');
  for (const item of second) {
    assert.match(item.prompt, /中间省略 \d+ 字/, '上一轮的长发言要被摘要');
    assert.match(item.prompt, /开头结论/);
    assert.match(item.prompt, /结尾风险/, '结尾结论不能被砍掉');
    assert.equal((item.prompt.match(/其他人上一轮的发言：/g) || []).length, 1, '上一轮发言标题只应出现一次');
  }
  const withContext = publicRun(done).steps.filter((step) => step.context);
  assert.ok(withContext.length >= 2, '压缩行为要记在步骤上');
});

test('O-206 人工接管：以失败任务另起一次单任务运行，并带上人工说明', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-retry-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('lead', '主管'), makeHarness('a', '甲')];
  const store = tempStore(t);
  const prompts = [];
  let phase = 'fail';
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async ({ harness, prompt }) => {
      prompts.push({ id: harness.id, prompt });
      if (harness.id === 'lead' && prompt.includes('拆解')) {
        return {
          ...okStep(harness),
          output: JSON.stringify({ tasks: [{ id: 't1', description: '实现登录', assignedHarness: 'a' }] }),
        };
      }
      if (phase === 'fail') return { ...okStep(harness), state: 'FAILED', output: '', error: '缺少依赖' };
      return { ...okStep(harness), output: '补好依赖后登录可用' };
    },
  });

  const started = await orchestrator.start({
    prompt: '整体任务',
    harnessIds: ['lead', 'a'],
    mode: 'lead',
    synthesize: false,
    cwd: roots[0],
  });
  const failed = await waitRun(store, started.id);
  assert.equal(failed.graph.tasks[0].status, 'FAILED');

  phase = 'ok';
  const retryRun = await orchestrator.retryTask(started.id, 't1', { note: '先用本地内存实现，不要装新库' });
  const done = await waitRun(store, retryRun.id);

  assert.equal(done.state, 'COMPLETED');
  assert.equal(done.harnessIds.length, 1, '接管只跑这一个任务，不拖上主管');
  const prompt = prompts.at(-1).prompt;
  assert.match(prompt, /人工接管重跑/);
  assert.match(prompt, /实现登录/);
  assert.match(prompt, /先用本地内存实现/);
  assert.match(prompt, /不要重复创建同名文件/);

  await assert.rejects(
    () => orchestrator.retryTask(done.id, 't1', {}),
    /找不到这个任务|没有失败/,
    '成功之后不能再「接管」',
  );
});

test('O-206 重试提示列出已产出文件，减少重复创建', () => {
  const hint = writeGuardHint(['src/a.js', '.icolink/out/report.md', 'src/a.js', '']);
  assert.match(hint, /上一轮已经写过的文件/);
  assert.match(hint, /src\/a\.js/);
  assert.equal(hint.split('src/a.js').length - 1, 1, '重复路径只列一次');
  assert.match(hint, /不要重新创建同名文件/);
  assert.equal(writeGuardHint([]), '');
  assert.equal(writeGuardHint(null), '');
});

test('O-201 步骤记录带 taskId，能回到任务图里的那个任务', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-taskid-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('lead', '主管'), makeHarness('a', '甲')];
  const store = tempStore(t);
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async ({ harness, prompt }) => {
      if (harness.id === 'lead' && prompt.includes('拆解')) {
        return {
          ...okStep(harness),
          output: JSON.stringify({ tasks: [{ id: 't1', description: '实现登录', assignedHarness: 'a' }] }),
        };
      }
      return okStep(harness);
    },
  });

  const started = await orchestrator.start({
    prompt: '整体任务',
    harnessIds: ['lead', 'a'],
    mode: 'lead',
    synthesize: false,
    cwd: roots[0],
  });
  const done = await waitRun(store, started.id);
  const steps = publicRun(done).steps;
  const worker = steps.find((step) => step.harnessId === 'a');
  assert.equal(worker.taskId, 't1', '执行记录要能对回任务');
  // 主管的拆解步骤没有对应任务，空串而不是编一个。
  const plan = steps.find((step) => step.harnessId === 'lead');
  assert.equal(plan.taskId, '');
});

test('P-302 续跑预演：只算不跑，不创建任何运行', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-resume-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('a', '甲')];
  const store = tempStore(t);
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async ({ harness }) => okStep(harness),
  });

  const run = store.createRun({ prompt: '历史任务', mode: 'lead', harnessIds: ['a'], cwd: roots[0] });
  store.updateRun(run.id, {
    graph: {
      tasks: [
        { id: 't1', title: '读需求', status: 'COMPLETED', assignedHarness: 'a', artifacts: ['docs/req.md'] },
        {
          id: 't2',
          title: '写实现',
          status: 'FAILED',
          assignedHarness: 'a',
          dependencies: ['t1'],
          error: '执行超时',
        },
      ],
    },
  });
  // 预演从 C02 起会核对成果文件是否还在；这个用例验证的是「复用」，
  // 材料就必须真实存在，否则它验证的是另一条路径（降级重跑）。
  fs.mkdirSync(path.join(roots[0], 'docs'), { recursive: true });
  fs.writeFileSync(path.join(roots[0], 'docs/req.md'), '# 需求');
  const before = store.list().length;

  const plan = await orchestrator.resumePlanOf(run.id);
  assert.equal(store.list().length, before, '预演不该创建新运行');
  assert.equal(plan.ok, true);
  assert.deepEqual(
    plan.tasks.map((item) => item.id),
    ['t2'],
  );
  assert.deepEqual(
    plan.tasks[0].seeded.map((item) => item.taskId),
    ['t1'],
  );
  assert.equal(plan.tasks[0].previousError, '执行超时');
  assert.match(plan.summary, /复用 1 个已完成任务/);
  assert.equal(plan.parentRunId, run.id);

  await assert.rejects(() => orchestrator.resumePlanOf('run_nonexistent'), /找不到这次运行/);
});

test('C02/P-302 预演也核对成果：文件没了就把任务算作要重跑，不能报「复用」', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-resume-check-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const store = tempStore(t);
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig([makeHarness('a', '甲')], roots),
    execute: async ({ harness }) => okStep(harness),
  });

  const run = store.createRun({ prompt: '历史任务', mode: 'lead', harnessIds: ['a'], cwd: roots[0] });
  store.updateRun(run.id, {
    graph: {
      tasks: [
        { id: 't1', title: '读需求', status: 'COMPLETED', assignedHarness: 'a', artifacts: ['docs/gone.md'] },
        { id: 't2', title: '写实现', status: 'FAILED', assignedHarness: 'a', dependencies: ['t1'] },
      ],
    },
  });
  const before = store.list().length;

  // deliveries/... 不存在：预演必须与执行时一样把 t1 降级，而不是说「复用 1 个」。
  const plan = await orchestrator.resumePlanOf(run.id);
  assert.deepEqual(plan.demoted, ['t1']);
  assert.deepEqual(
    plan.tasks.map((item) => item.id),
    ['t1', 't2'],
  );
  assert.deepEqual(
    plan.missing.map((item) => item.path),
    ['docs/gone.md'],
  );
  assert.match(plan.summary, /已不存在/);
  assert.equal(store.list().length, before, '预演仍然不该创建运行');
});

test('P-302 续跑只重跑未完成任务，复用已完成成果并记录血缘', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-resume-e2e-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const store = tempStore(t);
  const prompts = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async ({ harness, prompt }) => {
      prompts.push(prompt);
      // 独立复核返回合法 PASS；执行任务照常返回产出。
      if (prompt.includes('你是一名独立复核者')) {
        return { ...okStep(harness), output: '{"status":"PASS","issues":[]}' };
      }
      return okStep(harness);
    },
  });

  const parent = store.createRun({
    prompt: '把登录功能做完',
    mode: 'lead',
    harnessIds: ['a', 'b'],
    cwd: roots[0],
  });
  store.updateRun(parent.id, {
    graph: {
      tasks: [
        {
          id: 't1',
          title: '读需求',
          description: '读需求并整理约束',
          status: 'COMPLETED',
          assignedHarness: 'a',
          artifacts: ['docs/req.md'],
          outputDigest: '需求已梳理',
        },
        {
          id: 't2',
          title: '写实现',
          description: '实现登录接口',
          status: 'FAILED',
          assignedHarness: 'a',
          dependencies: ['t1'],
          error: '执行超时',
          // 复核与重试策略必须跨「续跑」保留：丢了就等于静默取消复核。
          reviewer: 'b',
          reviewPolicy: { maxRevisions: 2 },
          retryPolicy: { maxAttempts: 1, fallbackHarness: null },
        },
      ],
    },
  });
  store.finishRun(parent.id, 'FAILED', '有任务没完成');
  // C02：续跑会核对成果文件。真实场景里 t1 的产出当然在磁盘上——
  // 补上它，这条用例才是在验证「复用已有成果」，而不是验证「引用空气」。
  fs.mkdirSync(path.join(roots[0], 'docs'), { recursive: true });
  fs.writeFileSync(path.join(roots[0], 'docs', 'req.md'), '需求清单');

  const child = await orchestrator.resumeRun(parent.id);
  const done = await waitRun(store, child.id);
  const snapshot = publicRun(done);

  assert.equal(snapshot.mode, 'resume');
  assert.equal(snapshot.parentRunId, parent.id);
  assert.deepEqual(
    snapshot.resumedFrom.tasks.map((item) => item.id),
    ['t1'],
  );
  assert.deepEqual(snapshot.resumedFrom.artifacts, ['docs/req.md']);
  assert.equal(done.state, 'COMPLETED');

  assert.equal(prompts.length, 2, '一个执行任务 + 一次独立复核');
  const taskPrompt = prompts.find((item) => item.includes('实现登录接口')) || '';
  assert.match(taskPrompt, /docs\/req\.md/, '要告诉执行者复用哪些文件');
  assert.match(taskPrompt, /不要重新创建/);
  assert.match(taskPrompt, /执行超时/, '上次失败原因要带过去');
  assert.doesNotMatch(taskPrompt, /读需求并整理约束/, '已完成任务不该被重新执行');
  assert.ok(
    prompts.some((item) => item.includes('你是一名独立复核者')),
    '保留的 reviewer 必须真的触发复核',
  );

  assert.deepEqual(
    snapshot.graph.tasks.map((item) => item.id),
    ['t2'],
    '新图只含要重跑的任务',
  );

  // 落盘之后再读：复核人、修订上限、重试策略都要还在（P-302 审查发现的丢字段）。
  const saved = store.get(done.id).graph.tasks[0];
  assert.equal(saved.reviewer, 'b');
  assert.equal(saved.reviewPolicy.maxRevisions, 2);
  assert.equal(saved.retryPolicy.maxAttempts, 1);

  const parentAfter = store.get(parent.id);
  assert.equal(parentAfter.state, 'FAILED', '父运行保持原状');
  assert.equal(parentAfter.steps.length, 0, '父运行不能被写入新步骤');
});

test('P-302 没有可续跑的任务时明确拒绝', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-resume-none-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('a', '甲')];
  const store = tempStore(t);
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async ({ harness }) => okStep(harness),
  });

  const run = store.createRun({ prompt: '已完成的任务', mode: 'lead', harnessIds: ['a'], cwd: roots[0] });
  store.updateRun(run.id, {
    graph: { tasks: [{ id: 't1', status: 'COMPLETED', assignedHarness: 'a' }] },
  });
  store.finishRun(run.id, 'COMPLETED', '完成', 'ok');

  await assert.rejects(() => orchestrator.resumeRun(run.id), /没有需要继续的部分/);
});

test('P-303 分支：改指令与模式另起一支，原运行只读', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-branch-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const store = tempStore(t);
  const prompts = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async ({ harness, prompt }) => {
      prompts.push({ id: harness.id, prompt });
      return okStep(harness);
    },
  });

  const parent = store.createRun({
    prompt: '原任务：解释一下这个模块',
    mode: 'broadcast',
    harnessIds: ['a'],
    cwd: roots[0],
  });
  store.finishRun(parent.id, 'COMPLETED', '完成', 'ok');

  const branch = await orchestrator.branchRun(parent.id, {
    prompt: '换个思路：用类比讲一遍',
    mode: 'relay',
  });
  const done = await waitRun(store, branch.id);
  const snapshot = publicRun(done);

  assert.equal(snapshot.parentRunId, parent.id);
  assert.equal(snapshot.branchOf.runId, parent.id);
  assert.deepEqual(snapshot.branchOf.changes.sort(), ['mode', 'prompt']);
  assert.equal(snapshot.mode, 'relay');
  assert.match(prompts[0].prompt, /用类比讲一遍/);
  assert.doesNotMatch(prompts[0].prompt, /解释一下这个模块/, '分支用的是新指令');

  const parentAfter = store.get(parent.id);
  assert.equal(parentAfter.prompt, '原任务：解释一下这个模块', '父运行的指令不能被改');
  assert.equal(parentAfter.mode, 'broadcast');
  assert.equal(parentAfter.steps.length, 0);
});

test('P-303 分支：换执行者会把改动记下来', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-branch2-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const store = tempStore(t);
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async ({ harness }) => okStep(harness),
  });

  const parent = store.createRun({ prompt: '做点事', mode: 'broadcast', harnessIds: ['a'], cwd: roots[0] });
  store.finishRun(parent.id, 'COMPLETED', '完成', 'ok');

  const branch = await orchestrator.branchRun(parent.id, { harnessIds: ['b'] });
  const done = await waitRun(store, branch.id);
  assert.deepEqual(done.harnessIds, ['b']);
  assert.ok(done.branchOf.changes.includes('harnessIds'));
  assert.equal(done.prompt, '做点事', '没给新指令就沿用原来的');
});

test('P-303 分支：父运行是续跑模式时，退回主管或广播而不是照抄 resume', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-branch3-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙')];
  const store = tempStore(t);
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async ({ harness }) => okStep(harness),
  });

  const parent = store.createRun({
    prompt: '续跑出来的运行',
    mode: 'resume',
    harnessIds: ['a'],
    cwd: roots[0],
  });
  store.finishRun(parent.id, 'COMPLETED', '完成', 'ok');

  const branch = await orchestrator.branchRun(parent.id, {});
  const done = await waitRun(store, branch.id);
  assert.equal(done.mode, 'broadcast', '没有任务图时退回广播');
  assert.ok(done.branchOf.changes.includes('mode'));
});

test('P-303 分支：找不到原运行时报 404，不会凭空造一条', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-branch4-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const store = tempStore(t);
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig([makeHarness('a', '甲')], roots),
    execute: async ({ harness }) => okStep(harness),
  });

  await assert.rejects(() => orchestrator.branchRun('run_nonexistent', {}), /找不到这次运行/);
});

test('P-302 单人续跑：有真实能力画像、任务从未开跑也能跑通', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-resume-real-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('a', '甲')];
  const store = tempStore(t);
  const prompts = [];
  // 真实 ConfigStore 的 capabilityProfiles 对每个 Harness 都返回画像，
  // 即使 workers 为空也非空——这正是「分配器空转」那条阻塞的触发条件。
  const config = {
    ...fakeConfig(harnesses, roots),
    capabilityProfiles: () => ({
      a: { entries: { stdin: { value: true, source: 'probe' } }, source: 'probe' },
    }),
  };
  const orchestrator = new Orchestrator({
    store,
    config,
    execute: async ({ harness, prompt }) => {
      prompts.push(prompt);
      return okStep(harness);
    },
  });

  const parent = store.createRun({ prompt: '历史任务', mode: 'lead', harnessIds: ['a'], cwd: roots[0] });
  store.updateRun(parent.id, {
    graph: {
      tasks: [
        { id: 't1', status: 'COMPLETED', assignedHarness: 'a', artifacts: ['a.md'] },
        // 从未开跑：assignedHarness 为空，续跑必须自己挑人。
        { id: 't2', status: 'PENDING', dependencies: ['t1'] },
      ],
    },
  });
  store.finishRun(parent.id, 'CANCELLED', '中途取消');
  // 同理：已完成任务的产出必须在磁盘上，续跑才会复用而不是重跑它。
  fs.writeFileSync(path.join(roots[0], 'a.md'), '已有成果');

  const child = await orchestrator.resumeRun(parent.id);
  const done = await waitRun(store, child.id);

  assert.equal(prompts.length, 1, 'execute 必须真的被调用（分配器不能空转）');
  assert.equal(done.state, 'COMPLETED');
  const task = publicRun(done).graph.tasks[0];
  assert.equal(task.error, '', '不该再出现「找不到执行者」');
  assert.equal(task.assignedHarness, 'a', '唯一的人就是执行者');
});

test('失败步骤带分类：界面能直接说「鉴权失败」而不是只给原始报文', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-failure-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harnesses = [makeHarness('a', '甲')];
  const store = tempStore(t);
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    execute: async () => ({
      state: 'FAILED',
      reason: 'exit_1',
      output: '',
      exitCode: 1,
      durationMs: 8,
      error: 'dsh: AUTH: {"error":{"message":"Invalid token","type":"new_api_error"}}',
      truncated: false,
      stdinMode: false,
    }),
  });

  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: roots[0],
  });
  const done = await waitRun(store, started.id);
  const step = publicRun(done).steps[0];

  assert.equal(step.state, 'FAILED');
  assert.equal(step.failure.kind, 'auth');
  assert.match(step.failure.reason, /鉴权/);
  assert.equal(step.failure.retryable, false);
  // 落盘之后再读，分类不能丢（否则界面刷新就退回原始报文）。
  assert.equal(store.get(done.id).steps[0].failure.kind, 'auth');
});

/* ── C02：项目范围、续跑成果核对、分支隔离 ─────────────────
 *
 * 三件事的共同点是「不允许静默降级」：
 *   - 项目 ID 非法时不能悄悄按全局根跑；
 *   - 续跑时材料不存在不能假装已完成；
 *   - 分支不能默认和父运行写同一个目录。
 */

test('C02/P-309 非法项目 ID 直接 400，绝不退化成「无项目的全局运行」', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('a', '甲')];
  const calls = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    execute: async ({ harness }) => {
      calls.push(harness.id);
      return okStep(harness);
    },
  });

  for (const bad of ['../../etc', 'prj_不合规', 'x', 42, { id: 'prj_abcdefgh' }]) {
    await assert.rejects(
      () =>
        orchestrator.start({
          prompt: 'x',
          harnessIds: ['a'],
          mode: 'broadcast',
          cwd: roots[0],
          projectId: bad,
        }),
      (error) => error.status === 400 && error.code === 'project_id_invalid',
      `projectId=${JSON.stringify(bad)} 应当被拒绝`,
    );
  }
  assert.deepEqual(calls, [], '被拒绝的请求不能真的开跑');
  assert.equal(store.list(10).length, 0, '也不该留下一条运行记录');

  // 形状合法但项目不存在：404，同样不许退化成全局。
  await assert.rejects(
    () =>
      orchestrator.start({
        prompt: 'x',
        harnessIds: ['a'],
        mode: 'broadcast',
        cwd: roots[0],
        projectId: 'prj_abcdefgh',
      }),
    (error) => error.status === 404 && error.code === 'project_missing',
  );

  // 不传 / 空串仍然是合法的「不指定项目」——这是既有调用方的主路径。
  const started = await orchestrator.start({
    prompt: 'x',
    harnessIds: ['a'],
    mode: 'broadcast',
    cwd: roots[0],
    projectId: '',
  });
  assert.ok(started.id);
  await waitRun(store, started.id);
});

test('C02/P-302 续跑的已完成成果被删掉时，重跑那个任务而不是把死链交给下游', async (t) => {
  const store = tempStore(t);
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-c02-resume-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const roots = [dir];
  const harnesses = [makeHarness('a', '甲')];

  const parent = store.createRun({
    prompt: '先读需求再写实现',
    mode: 'lead',
    harnessIds: ['a'],
    cwd: dir,
  });
  store.updateRun(parent.id, {
    graph: {
      tasks: [
        { id: 't1', title: '读需求', status: 'COMPLETED', artifacts: ['out/req.md'] },
        { id: 't2', title: '写实现', status: 'FAILED', dependencies: ['t1'], error: '超时' },
      ],
    },
  });
  // 产出文件被人删了——这正是要拦住的场景。
  assert.equal(fs.existsSync(path.join(dir, 'out/req.md')), false);

  const ran = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    execute: async ({ harness }) => {
      ran.push(harness.id);
      return okStep(harness);
    },
  });

  const child = await orchestrator.resumeRun(parent.id);
  await waitRun(store, child.id);
  // 查任务图而不是查提示词：提示词里出现「读需求」可能只是材料摘要，
  // 看不出这个任务到底被重新执行了没有。
  const graphIds = (store.get(child.id).graph?.tasks || []).map((task) => task.id);
  assert.ok(graphIds.includes('t1'), '成果失效的已完成任务必须重新进入待跑列表');
  assert.match(store.get(child.id).note || '', /重新执行/, '要在运行说明里交代这件事');
  assert.ok(ran.length >= 2, 't1 与 t2 都应当被执行');
});

test('C02/P-303 分支默认不和父运行共用工作目录，父目录一个字节都不动', async (t) => {
  const store = tempStore(t);
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-c02-branch-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const roots = [dir];
  const harnesses = [makeHarness('a', '甲')];
  fs.writeFileSync(path.join(dir, 'keep.txt'), '父运行的文件');

  const writes = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    execute: async ({ harness, cwd }) => {
      // 模拟 Agent 在它自己的工作目录里写文件。
      writes.push(cwd);
      fs.writeFileSync(path.join(cwd, 'branch-out.txt'), '分支产出');
      return okStep(harness);
    },
  });

  const parent = await orchestrator.start({
    prompt: '原任务',
    harnessIds: ['a'],
    mode: 'broadcast',
    cwd: dir,
  });
  await waitRun(store, parent.id);
  fs.rmSync(path.join(dir, 'branch-out.txt'), { force: true });

  const branch = await orchestrator.branchRun(parent.id, { prompt: '改个说法再来一遍', mode: 'broadcast' });
  await waitRun(store, branch.id);

  assert.notEqual(branch.cwd, parent.cwd, '分支不能沿用父运行的工作目录');
  assert.ok(branch.cwd.startsWith(dir), '分支工作区仍要落在授权根内，否则 assertCwd 会拒绝');
  assert.equal(fs.readFileSync(path.join(dir, 'keep.txt'), 'utf8'), '父运行的文件');
  assert.equal(fs.existsSync(path.join(dir, 'branch-out.txt')), false, '分支的写入不能落到父目录');
  assert.ok(fs.existsSync(path.join(branch.cwd, 'branch-out.txt')), '分支产出应当在它自己的工作区里');
});

test('C02/P-303 分支：原运行没有工作目录时明确拒绝，不把目录建到进程目录', async (t) => {
  const roots = [fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-branch-nocwd-'))];
  t.after(() => fs.rmSync(roots[0], { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const store = tempStore(t);
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig([makeHarness('a', '甲')], roots),
    execute: async ({ harness }) => okStep(harness),
  });

  // 旧数据或人工构造的运行可能没有 cwd。分支不能拿进程启动目录凑数。
  const parent = store.createRun({ prompt: '旧运行', mode: 'broadcast', harnessIds: ['a'], cwd: '' });
  await assert.rejects(
    () => orchestrator.branchRun(parent.id, { prompt: '再来一次' }),
    (error) => error.status === 400 && error.code === 'parent_cwd_missing',
  );
  assert.equal(store.list().length, 1, '被拒绝的分支不能留下运行记录');
});

test('C02/P-303 分支：显式指定与父运行相同的目录会被拒绝', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-branch-same-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const store = tempStore(t);
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig([makeHarness('a', '甲')], [dir]),
    execute: async ({ harness }) => okStep(harness),
  });

  const parent = await orchestrator.start({
    prompt: '原任务',
    harnessIds: ['a'],
    mode: 'broadcast',
    cwd: dir,
  });
  await waitRun(store, parent.id);
  const before = store.list().length;

  await assert.rejects(
    () => orchestrator.branchRun(parent.id, { prompt: '再来一次', cwd: dir }),
    (error) => error.status === 400 && error.code === 'branch_cwd_shared',
  );
  assert.equal(store.list().length, before, '被拒绝的分支不能留下运行记录');
});

test('A-404 条件分支：不成立的一侧级联跳过，运行仍算完成', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('a', '甲')];
  const prompts = [];

  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    execute: async ({ harness, prompt }) => {
      prompts.push(prompt);
      if (prompt.includes('判断')) return { ...okStep(harness), output: '结论：FAIL' };
      return { ...okStep(harness), output: '做完了' };
    },
  });

  const started = await orchestrator.start({
    prompt: '条件分支测试',
    harnessIds: ['a'],
    cwd: roots[0],
    graph: {
      tasks: [
        { id: 't1', title: '判断', description: '判断一下', assignedHarness: 'a' },
        {
          id: 't2',
          title: '通过分支',
          description: '通过时执行',
          assignedHarness: 'a',
          dependencies: ['t1'],
          when: { ref: 't1', op: 'contains', value: 'PASS' },
        },
        {
          id: 't3',
          title: '失败分支',
          description: '不通过时执行',
          assignedHarness: 'a',
          dependencies: ['t1'],
          when: { ref: 't1', op: 'contains', value: 'PASS', negate: true },
        },
        {
          id: 't4',
          title: '后续',
          description: '失败分支的下一步',
          assignedHarness: 'a',
          dependencies: ['t3'],
        },
      ],
    },
  });

  const done = await waitRun(store, started.id);
  const tasks = new Map((done.graph?.tasks || []).map((task) => [task.id, task]));
  assert.equal(tasks.get('t1').status, 'COMPLETED');
  // t1 输出 FAIL：走「不成立」的 t3，t2（成立侧）跳过。
  assert.equal(tasks.get('t2').skipped, true, '条件不成立的一侧要跳过');
  assert.equal(tasks.get('t3').skipped, false);
  assert.equal(tasks.get('t3').status, 'COMPLETED');
  assert.equal(tasks.get('t4').status, 'COMPLETED', 't3 正常完成，下游照跑');
  assert.equal(tasks.get('t4').skipped, false);
  assert.equal(prompts.length, 3, '只该执行 t1 / t3 / t4 三个任务');
  assert.equal(done.state, 'COMPLETED', '有分支被跳过不等于失败');
});

test('A-406 检查点：每个节点定局后落一份，进程被杀也能知道做到哪一步', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('a', '甲')];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-cp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const checkpoints = new CheckpointStore(dir);

  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    checkpoints,
    execute: async ({ harness }) => ({ ...okStep(harness), output: '做完了' }),
  });

  const started = await orchestrator.start({
    prompt: '两步',
    harnessIds: ['a'],
    cwd: roots[0],
    nodeMap: { t1: ['t1'], t2: ['t2'] },
    // 恢复出来的运行要带着血缘：事后要能说清它从哪条运行、按什么原因来的。
    recovery: { fromRunId: 'run_dead0001', reason: '进程被杀了', attempt: 1 },
    graph: {
      tasks: [
        { id: 't1', title: '一', description: '做一', assignedHarness: 'a' },
        { id: 't2', title: '二', description: '做二', assignedHarness: 'a', dependencies: ['t1'] },
      ],
    },
  });
  const done = await waitRun(store, started.id);
  assert.equal(done.state, 'COMPLETED');
  assert.equal(done.recovery.fromRunId, 'run_dead0001', '恢复血缘要落进记录');
  assert.equal(done.recovery.attempt, 1);

  const checkpoint = checkpoints.read(started.id);
  assert.ok(checkpoint, '跑完也要留一份：它是这次运行的执行快照');
  assert.equal(checkpoint.tasks.length, 2);
  assert.deepEqual(checkpoint.nodeMap, { t1: ['t1'], t2: ['t2'] }, '状态要能贴回设计节点');
  assert.deepEqual(
    checkpoint.tasks.map((item) => item.status),
    ['COMPLETED', 'COMPLETED'],
  );
  assert.equal(checkpoint.cwd, fs.realpathSync.native(roots[0]), '恢复要沿用原来的工作目录');
});

test('A-406 检查点：节点开始执行时就落盘，崩溃后能看出它跑过', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const harnesses = [makeHarness('a', '甲')];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-cp-start-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const checkpoints = new CheckpointStore(dir);

  let release = () => {};
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots),
    board: null,
    checkpoints,
    execute: async ({ harness }) => {
      await gate;
      return { ...okStep(harness), output: '做完了' };
    },
  });

  const started = await orchestrator.start({
    prompt: '会卡住的一步',
    harnessIds: ['a'],
    cwd: roots[0],
    graph: {
      tasks: [{ id: 't1', title: '一', description: '做一', assignedHarness: 'a' }],
    },
  });

  // 等到检查点里记下「它开始过」——这条就是崩溃恢复判定「写盘结果未知」的依据。
  let running = false;
  for (let index = 0; index < 200; index += 1) {
    const checkpoint = checkpoints.read(started.id);
    if ((checkpoint?.tasks || []).some((task) => task.id === 't1' && task.status === 'RUNNING')) {
      running = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(running, true, '节点一开始执行就要写进检查点');

  release();
  const done = await waitRun(store, started.id);
  assert.equal(done.state, 'COMPLETED');
});

test('派活：未检测到的 Harness（即便来自扫描）以 harness_missing 拒绝', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const wb = { ...makeHarness('wb', 'WorkBuddy'), detected: false, installSource: 'scan' };
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig([wb], roots),
    board: null,
    execute: async () => okStep(wb),
  });
  await assert.rejects(
    () => orchestrator.start({ prompt: '做点事', harnessIds: ['wb'], mode: 'broadcast', cwd: roots[0] }),
    (error) => error.code === 'harness_missing' && /没有安装/.test(error.message),
  );
});

/* ── 黑板名单一次给全 / 汇总输出清洗 ─────────────────────── */

function testBoard(t) {
  const root = path.join(os.tmpdir(), `icolink-orch-board-${randomUUID()}`);
  const board = new Board({ root });
  t.after(async () => {
    await waitForAclPins();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  return board;
}

function boardRosterLine(prompt) {
  return /参与者共 \d+ 人：[^\n]+/.exec(String(prompt || ''))?.[0] || '';
}

test('黑板名单：并发广播的每个人都看到完整 4 人，不再按 declare 顺序残缺', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const board = testBoard(t);
  const harnesses = [
    makeHarness('a', '甲'),
    makeHarness('b', '乙'),
    makeHarness('c', '丙'),
    makeHarness('d', '丁'),
  ];
  const prompts = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots, { maxConcurrent: 4 }),
    board,
    execute: async ({ harness, prompt }) => {
      prompts.push({ id: harness.id, prompt });
      return okStep(harness);
    },
  });
  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a', 'b', 'c', 'd'],
    mode: 'broadcast',
    synthesize: false,
    cwd: roots[0],
  });
  const done = await waitRun(store, started.id);
  assert.equal(done.state, 'COMPLETED');
  assert.equal(prompts.length, 4);
  for (const item of prompts) {
    const self = harnesses.find((harness) => harness.id === item.id);
    const line = boardRosterLine(item.prompt);
    assert.match(line, /^参与者共 4 人：你、/, `${self.name} 应看到完整名单，实际：${line}`);
    for (const other of harnesses) {
      if (other.id === item.id) continue;
      assert.ok(line.includes(other.name), `${self.name} 的名单缺少 ${other.name}：${line}`);
    }
    assert.ok(!line.includes(self.name), `${self.name} 不应被列进自己的同伴名单：${line}`);
    assert.doesNotMatch(item.prompt, /目前只有你一个参与者/);
    assert.match(item.prompt, /标记单独一行放在代码块之后/, '知识提交约定要写明与结论标记的先后顺序');
  }
});

test('黑板名单：带显式任务图的运行全员执行，不把第一个人摘成「主管」', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const board = testBoard(t);
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙'), makeHarness('c', '丙')];
  const prompts = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots, { maxConcurrent: 3 }),
    board,
    execute: async ({ harness, prompt }) => {
      prompts.push({ id: harness.id, prompt });
      return okStep(harness);
    },
  });
  const started = await orchestrator.start({
    prompt: '按模板执行',
    harnessIds: ['a', 'b', 'c'],
    graph: {
      tasks: [
        { id: 't1', title: '一', description: '任务一', assignedHarness: 'a' },
        { id: 't2', title: '二', description: '任务二', assignedHarness: 'b' },
        { id: 't3', title: '三', description: '任务三', assignedHarness: 'c' },
      ],
    },
    synthesize: false,
    cwd: roots[0],
  });
  const done = await waitRun(store, started.id);
  assert.equal(done.state, 'COMPLETED');
  assert.equal(prompts.length, 3);
  for (const item of prompts) {
    const self = harnesses.find((harness) => harness.id === item.id);
    const line = boardRosterLine(item.prompt);
    assert.match(line, /^参与者共 3 人：你、/, `${self.name} 应看到完整 3 人名单：${line}`);
    for (const other of harnesses) {
      if (other.id === item.id) continue;
      assert.ok(line.includes(other.name), `${self.name} 的名单缺少 ${other.name}：${line}`);
    }
    assert.ok(!line.includes(self.name), `${self.name} 不应被列进自己的同伴名单：${line}`);
    assert.match(item.prompt, /3 个 Agent/, '协作前言与黑板名单人数要一致');
  }
});

test('黑板名单：接力的第一棒也看到全部参与者，不因尚未登记说只有自己', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const board = testBoard(t);
  const harnesses = [makeHarness('a', '甲'), makeHarness('b', '乙'), makeHarness('c', '丙')];
  const prompts = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots, { maxConcurrent: 2 }),
    board,
    execute: async ({ harness, prompt }) => {
      prompts.push({ id: harness.id, prompt });
      return okStep(harness);
    },
  });
  const started = await orchestrator.start({
    prompt: '做点事',
    harnessIds: ['a', 'b', 'c'],
    mode: 'relay',
    synthesize: false,
    cwd: roots[0],
  });
  const done = await waitRun(store, started.id);
  assert.equal(done.state, 'COMPLETED');
  assert.equal(prompts.length, 3);
  for (const item of prompts) {
    const line = boardRosterLine(item.prompt);
    assert.match(line, /^参与者共 3 人：你、/, `接力每一步都应看到 3 人：${line}`);
  }
  assert.doesNotMatch(prompts[0].prompt, /目前只有你一个参与者/);
});

test('黑板名单：主管模式 worker 只看到执行者，主管看到全员', async (t) => {
  const store = tempStore(t);
  const roots = [os.tmpdir()];
  const board = testBoard(t);
  const harnesses = [makeHarness('lead', '主管'), makeHarness('a', '甲'), makeHarness('b', '乙')];
  const prompts = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, roots, { maxConcurrent: 2 }),
    board,
    execute: async ({ harness, prompt }) => {
      prompts.push({ id: harness.id, prompt });
      if (harness.id === 'lead' && prompt.includes('只负责拆解')) {
        return {
          ...okStep(harness),
          output: JSON.stringify({
            tasks: [
              { id: 't1', description: '任务一', assignedHarness: 'a' },
              { id: 't2', description: '任务二', assignedHarness: 'b' },
            ],
          }),
        };
      }
      return okStep(harness);
    },
  });
  const started = await orchestrator.start({
    prompt: '整体任务',
    harnessIds: ['lead', 'a', 'b'],
    mode: 'lead',
    synthesize: false,
    cwd: roots[0],
  });
  const done = await waitRun(store, started.id);
  assert.equal(done.state, 'COMPLETED');
  const leadPrompt = prompts.find((item) => item.id === 'lead')?.prompt || '';
  assert.match(boardRosterLine(leadPrompt), /^参与者共 3 人：你、甲、乙/);
  for (const [id, peer] of [
    ['a', '乙'],
    ['b', '甲'],
  ]) {
    const prompt = prompts.find((item) => item.id === id)?.prompt || '';
    const line = boardRosterLine(prompt);
    assert.equal(line, `参与者共 2 人：你、${peer}。名单之外没有其他参与者。`);
    assert.ok(!line.includes('主管'), '主管不算执行者，不该出现在 worker 的黑板名单里');
  }
});

test('圆桌：调用方传入摘要时「其他人上一轮的发言」标题只出现一次', () => {
  const text = roundtablePrompt('任务', 2, [{ name: '甲', output: 'x' }], [], '【乙】\n乙的摘要');
  assert.equal((text.match(/其他人上一轮的发言：/g) || []).length, 1);
  assert.match(text, /【乙】\n乙的摘要/);
  assert.match(text, /knowledge 代码块，就写在标记前面/);
});

test('汇总前清洗各步输出：ANSI、Codex 噪声、knowledge 块与重复正文不进提示词', () => {
  const answer = `最终结论：可以。${'（细节说明）'.repeat(30)}`;
  const codex = [
    'Reading additional input from stdin...',
    'OpenAI Codex v0.167.0-alpha.3.2',
    '--------',
    'workdir: C:\\work',
    'model: Qwen',
    '--------',
    'user',
    '这段是提示词回显，不该进汇总',
    'hook: UserPromptSubmit',
    'codex',
    '',
    answer,
    '',
    '```knowledge',
    '{"type":"fact","content":"x"}',
    '```',
    'hook: Stop',
    'hook: Stop Completed',
    'tokens used',
    '10,370',
    '',
    answer,
    '',
    '```knowledge',
    '{"type":"fact","content":"x"}',
    '```',
  ].join('\n');
  const opencode = '\u001b[0m\r\n\u001b[32m## 结论\u001b[0m\r\n可用\r\n';
  const prompt = synthPrompt('任务', [
    { name: 'Codex', output: codex },
    { name: 'OpenCode', output: opencode },
  ]);
  assert.match(prompt, /最终结论：可以。/);
  assert.equal((prompt.match(/最终结论：可以。/g) || []).length, 1, '重复打印的正文只留一份');
  assert.ok(!prompt.includes('OpenAI Codex'), '启动头不进汇总');
  assert.ok(!prompt.includes('提示词回显'), '提示词回显不进汇总');
  assert.ok(!prompt.includes('hook: Stop'), 'hook 状态行不进汇总');
  assert.ok(!prompt.includes('tokens used'), 'tokens used 不进汇总');
  assert.ok(!prompt.includes('```knowledge'), 'knowledge 提交块不进汇总');
  assert.ok(!prompt.includes('\u001b'), 'ANSI 控制符不进汇总');
  assert.match(prompt, /## 结论/);
  // 普通正文与普通代码块保持原样；代码块里的 hook: / tokens used 不是 CLI 状态行。
  assert.equal(
    cleanStepOutput('说明\n```js\nconst a = 1;\n```\n结束'),
    '说明\n```js\nconst a = 1;\n```\n结束',
  );
  const yaml = '说明\n```yaml\nhook: pre-commit\ntokens used\n42\n```\n正文';
  assert.equal(cleanStepOutput(yaml), yaml, '代码块内的 hook/tokens 行不能被删');
  const nested = '说明\n```markdown\n```knowledge\n```\n结束';
  assert.equal(cleanStepOutput(nested), nested, '外层围栏里的示例围栏不能被当成 knowledge 块');
});

test('清洗是线性扫描：超长未闭合 knowledge 围栏不会卡住', () => {
  const evil = `\`\`\`knowledge ${'a'.repeat(200_000)}`;
  const started = Date.now();
  assert.equal(cleanStepOutput(evil), '');
  assert.ok(Date.now() - started < 2_000, '清洗超长畸形输出不应阻塞事件循环');
});
