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

import { Orchestrator, collabBrief, relaySlots, rosterOf, roundtablePrompt, stepTimeoutMs, synthesisCandidates } from '../src/orchestrator.js';
import { Store, publicRun } from '../src/store.js';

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
  assert.deepEqual(slots.map((slot) => slot.isLast), [false, false, true]);
  assert.equal(slots.filter((slot) => slot.isLast).length, 1, '只能有一个末棒');
  // 一个人跑接力时，它既是第一棒也是最后一棒。
  assert.deepEqual(relaySlots([{ id: 'only' }]).map((slot) => slot.isLast), [true]);
  assert.deepEqual(relaySlots([]), []);
});

test('汇总候选：点名的人排第一，其余按名单顺序兜底', () => {
  const roster = [{ id: 'wb' }, { id: 'dsh' }, { id: 'other' }];
  const order = synthesisCandidates({ id: 'dsh' }, ['wb', 'dsh'], roster);
  assert.deepEqual(order.map((item) => item.id), ['dsh', 'wb']);
});

test('汇总候选：点名的人这一轮没发过言就直接跳过', () => {
  const roster = [{ id: 'wb' }, { id: 'dsh' }];
  const order = synthesisCandidates({ id: 'wb' }, ['dsh'], roster);
  assert.deepEqual(order.map((item) => item.id), ['dsh']);
});

test('汇总候选：没人发过言时为空，同一个人不重复出现', () => {
  const roster = [{ id: 'wb' }, { id: 'wb' }, { id: 'dsh' }];
  assert.deepEqual(synthesisCandidates({ id: 'wb' }, [], roster), []);
  // 名单里重复出现的同一个 id 只留一次，否则会对着同一个人重试两遍。
  const order = synthesisCandidates({ id: 'wb' }, ['wb', 'dsh'], roster);
  assert.deepEqual(order.map((item) => item.id), ['wb', 'dsh']);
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

function fakeConfig(harnesses, roots) {
  return {
    settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: roots },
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
  });
  return new Store(file);
}

async function waitRun(store, id) {
  for (let i = 0; i < 400; i += 1) {
    const run = store.get(id);
    if (run && ['done', 'partial', 'failed', 'cancelled'].includes(run.status)) return run;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('运行没有在预期时间内结束');
}

const okStep = (harness) => ({
  status: 'ok',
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
        return { ...okStep(harness), status: 'empty', output: '', error: '一个字都没写' };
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

  assert.equal(done.synthesis.status, 'ok');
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
      return { ...okStep(harness), status: 'cancelled', output: '', error: '已取消' };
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
  assert.equal(done.status, 'cancelled');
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
      return { ...okStep(harness), status: 'empty', output: '', error: '没有输出' };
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

  const start = (rounds) => orchestrator.start({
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
  store.updateStep(run.id, step.id, { status: 'failed', reason: 'timeout_idle', error: '超时' });
  store.persist();

  const reloaded = new Store(file);
  assert.equal(reloaded.get(run.id).steps[0].reason, 'timeout_idle', '重启后退出原因不能丢');
  assert.equal(publicRun(reloaded.get(run.id)).steps[0].reason, 'timeout_idle', '对外快照要带上原因');
});
