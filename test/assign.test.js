/**
 * 分配器的回归测试（O-205）。
 *
 * 这个文件里最重要的不是「能不能挑出人来」，而是三条边界：
 * 1. **unknown 不淘汰**——没测过不等于不支持，混为一谈会让一个刚装好的 CLI
 *    在整个任务里都不出现，而且不报错；
 * 2. **false 才淘汰**——只有预设明确声明不支持，才有资格把人筛掉；
 * 3. **理由必须能说清**——自动分配被用户质疑时，答不上「为什么是它」就等于错了。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { EVIDENCE, assignHarness, createAssigner, evidenceOf } from '../src/task-graph/assign.js';

/** 造一张能力画像：`entries` 直接给 `{能力: ['probe'|'declared'|false|null]}`。 */
function profile(entries) {
  const out = {};
  for (const [key, value] of Object.entries(entries)) {
    if (value === false) out[key] = { value: false, source: 'declared' };
    else if (value === null) out[key] = { value: null, source: 'unknown' };
    else out[key] = { value: true, source: value };
  }
  return { entries: out };
}

const CANDIDATES = [
  { id: 'a', name: '甲' },
  { id: 'b', name: '乙' },
];

/* ── 证据等级 ───────────────────────────────────────────── */

test('O-205 证据：四种等级不能混淆', () => {
  const p = profile({
    jsonOutput: 'probe',
    streaming: 'declared',
    tools: false,
    mcp: null,
  });
  assert.equal(evidenceOf(p, 'jsonOutput'), EVIDENCE.PROVEN);
  assert.equal(evidenceOf(p, 'streaming'), EVIDENCE.DECLARED);
  assert.equal(evidenceOf(p, 'tools'), EVIDENCE.ABSENT);
  assert.equal(evidenceOf(p, 'mcp'), EVIDENCE.UNKNOWN);
});

test('O-205 证据：没有画像的人一律是 unknown，不是 absent', () => {
  assert.equal(evidenceOf(null, 'jsonOutput'), EVIDENCE.UNKNOWN);
  assert.equal(evidenceOf({ entries: {} }, 'jsonOutput'), EVIDENCE.UNKNOWN);
});

/* ── 硬性筛选 ───────────────────────────────────────────── */

test('O-205 筛选：unknown 不淘汰——没测过不等于不支持', () => {
  const result = assignHarness({ requires: ['jsonOutput'] }, CANDIDATES, {
    profiles: { a: profile({ jsonOutput: null }), b: profile({ jsonOutput: null }) },
  });
  assert.ok(result.harnessId, '两个人都只是「不知道」，绝不能因此没人可派');
  assert.deepEqual(result.rejected, []);
});

test('O-205 筛选：完全没有画像也不淘汰', () => {
  const result = assignHarness({ requires: ['jsonOutput', 'tools'] }, CANDIDATES, {});
  assert.ok(result.harnessId);
  assert.equal(result.rejected.length, 0);
});

test('O-205 筛选：declared 不淘汰，但会被记为「未验证」', () => {
  const result = assignHarness({ requires: ['jsonOutput'] }, [CANDIDATES[0]], {
    profiles: { a: profile({ jsonOutput: 'declared' }) },
  });
  assert.equal(result.harnessId, 'a');
  assert.equal(result.ranking[0].declared, 1);
  assert.deepEqual(result.ranking[0].unverifiedKeys, ['jsonOutput']);
});

test('O-205 筛选：只有明确声明不支持才淘汰', () => {
  const result = assignHarness({ requires: ['jsonOutput'] }, CANDIDATES, {
    profiles: { a: profile({ jsonOutput: false }), b: profile({ jsonOutput: 'probe' }) },
  });
  assert.equal(result.harnessId, 'b');
  assert.equal(result.rejected.length, 1);
  assert.equal(result.rejected[0].id, 'a');
  assert.match(result.rejected[0].why, /明确不支持 jsonOutput/);
});

test('O-205 筛选：全员明确不支持时返回 null，并说清是哪项能力没人满足', () => {
  const result = assignHarness({ requires: ['jsonOutput'] }, CANDIDATES, {
    profiles: { a: profile({ jsonOutput: false }), b: profile({ jsonOutput: false }) },
  });
  assert.equal(result.harnessId, null);
  assert.equal(result.rejected.length, 2);
  assert.match(result.reasons[0], /没有任何一个执行者/);
  assert.match(result.reasons[0], /jsonOutput/);
});

/* ── 排序 ───────────────────────────────────────────────── */

test('O-205 排序：本机确认过的优先于只是声明的', () => {
  const result = assignHarness({ requires: ['jsonOutput'] }, CANDIDATES, {
    profiles: { a: profile({ jsonOutput: 'declared' }), b: profile({ jsonOutput: 'probe' }) },
  });
  assert.equal(result.harnessId, 'b');
});

test('O-205 排序：负载高的往后排', () => {
  const result = assignHarness({ requires: [] }, CANDIDATES, { load: { a: 3, b: 0 } });
  assert.equal(result.harnessId, 'b', '甲已经很忙了，该给乙');
});

test('O-205 排序：历史完成率高的优先', () => {
  const result = assignHarness({ requires: [] }, CANDIDATES, {
    history: { a: { ok: 1, total: 10 }, b: { ok: 9, total: 10 } },
  });
  assert.equal(result.harnessId, 'b');
});

test('O-205 排序：分数相同时按 id 稳定排序，不能这次甲下次乙', () => {
  const first = assignHarness({ requires: [] }, CANDIDATES, {});
  const second = assignHarness(
    { requires: [] },
    [
      { id: 'b', name: '乙' },
      { id: 'a', name: '甲' },
    ],
    {},
  );
  assert.equal(first.harnessId, second.harnessId, '同样的输入必须得到同样的选择');
});

/* ── 用户指定 ───────────────────────────────────────────── */

test('O-205 指定：用户点名的人只要没被淘汰就一定用它', () => {
  const result = assignHarness({ requires: ['jsonOutput'] }, CANDIDATES, {
    profiles: { a: profile({ jsonOutput: 'probe' }), b: profile({ jsonOutput: 'declared' }) },
    prefer: 'b',
  });
  assert.equal(result.harnessId, 'b', '用户可以比画像更了解自己的机器');
  assert.match(result.reasons[0], /按你的指定/);
});

test('O-205 指定：点名的人被明确淘汰时改用别人，并说明', () => {
  const result = assignHarness({ requires: ['jsonOutput'] }, CANDIDATES, {
    profiles: { a: profile({ jsonOutput: false }), b: profile({ jsonOutput: 'probe' }) },
    prefer: 'a',
  });
  assert.equal(result.harnessId, 'b');
  assert.ok(result.reasons.some((line) => line.includes('不满足任务的硬性能力要求')));
});

/* ── 理由 ───────────────────────────────────────────────── */

test('O-205 理由：全是未验证能力时必须说出来，不能包装成「已确认」', () => {
  const result = assignHarness({ requires: ['jsonOutput', 'tools'] }, [CANDIDATES[0]], {});
  assert.ok(
    result.reasons.some((line) => line.includes('没有验证依据')),
    result.reasons.join('|'),
  );
  assert.ok(result.reasons.every((line) => !line.includes('已实测确认')));
});

test('O-205 理由：全部本机确认时说明这是实测结论', () => {
  const result = assignHarness({ requires: ['jsonOutput'] }, [CANDIDATES[0]], {
    profiles: { a: profile({ jsonOutput: 'probe' }) },
  });
  assert.ok(result.reasons.some((line) => line.includes('本机已实测确认')));
});

/* ── createAssigner ─────────────────────────────────────── */

test('O-205 接入：createAssigner 把理由写回任务，供界面与日志追溯', async () => {
  const assign = createAssigner(async () => ({
    candidates: CANDIDATES,
    profiles: { a: profile({ jsonOutput: 'probe' }), b: profile({ jsonOutput: null }) },
  }));
  const task = { requires: ['jsonOutput'] };
  const picked = await assign(task);
  assert.equal(picked, 'a');
  assert.ok(Array.isArray(task.assignmentReasons) && task.assignmentReasons.length);
});

test('O-205 接入：主管点名的执行者会被继续尊重（若未被淘汰）', async () => {
  const assign = createAssigner(async () => ({ candidates: CANDIDATES, profiles: {} }));
  const task = { requires: [], assignedHarness: 'b' };
  assert.equal(await assign(task), 'b');
});

test('O-205 接入：一个都不满足时返回 null，让调度层记成失败而不是硬派', async () => {
  const assign = createAssigner(async () => ({
    candidates: CANDIDATES,
    profiles: { a: profile({ tools: false }), b: profile({ tools: false }) },
  }));
  const task = { requires: ['tools'] };
  assert.equal(await assign(task), null);
  assert.equal(task.assignmentRejected.length, 2);
});

test('O-206 分配器要认调度器传来的备用执行者，不能被任务默认值盖回去', async () => {
  let seen = null;
  const assign = createAssigner(async () => {
    seen = {
      candidates: [
        { id: 'a', name: '甲' },
        { id: 'b', name: '乙' },
      ],
      profiles: {},
    };
    return seen;
  });
  const task = { id: 't1', requires: [], assignedHarness: 'a' };

  // 首次：没有 prefer，用任务里的默认执行者。
  assert.equal(await assign(task, { alert: false }), 'a');

  // 重试：调度器已经把 harnessId 换成 b（备用），并把它作为 prefer 传下来。
  // 旧实现会忽略它，返回 'a'，换人重试失效。
  assert.equal(await assign(task, { prefer: 'b' }), 'b', '备用执行者必须被采纳');
  assert.equal(seen.candidates.length, 2);
});

test('B05：实证评分用下界与置信度有限参与派活，样本不足时不主导排序', () => {
  const scores = {
    a: { score: 88, scoreLower: 78, confidence: 'stable', nEff: 14 },
    b: { score: 70, scoreLower: 62, confidence: 'stable', nEff: 12 },
  };
  const picked = assignHarness({ requires: [] }, CANDIDATES, { scores });
  assert.equal(picked.harnessId, 'a');
  assert.ok(picked.reasons.some((line) => /实证评分下界/.test(line)));
  assert.equal(picked.ranking[0].empirical.used, true);

  const insufficient = assignHarness({ requires: [] }, CANDIDATES, {
    scores: {
      a: { score: 99, scoreLower: 99, confidence: 'insufficient', nEff: 1 },
      b: { score: 45, scoreLower: 40, confidence: 'insufficient', nEff: 1 },
    },
  });
  assert.equal(
    insufficient.ranking.every((item) => item.empirical.used === false),
    true,
  );
  assert.ok(insufficient.reasons.some((line) => /样本不足/.test(line)));

  const preliminary = assignHarness({ requires: [] }, CANDIDATES, {
    scores: {
      a: { score: 70, scoreLower: 55, confidence: 'preliminary', nEff: 4 },
      b: { score: 50, scoreLower: 48, confidence: 'insufficient', nEff: 2 },
    },
  });
  assert.equal(preliminary.harnessId, 'a');
  assert.ok(preliminary.ranking[0].empirical.bonus < 1, '初步样本只能产生很小的加分');
});
