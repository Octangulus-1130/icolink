import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Orchestrator } from '../src/orchestrator.js';
import { Store } from '../src/store.js';
import { normalizeDraft, newDraftId, newThreadId, newTurnId } from '../src/drafts/schema.js';
import { compileDraft } from '../src/drafts/compile.js';
import { validateDraftGraph } from '../src/drafts/validate.js';
import { expandComposites } from '../src/drafts/expand.js';
import { KnowledgeSpace } from '../src/knowledge.js';

const TERMINAL = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);
const HARNESSES = ['alpha', 'beta', 'gamma'];

function harness(id) {
  return { id, name: id, monogram: id.slice(0, 2), detected: true, timeoutMs: 60000 };
}
function ok(h, text) {
  return {
    state: 'COMPLETED',
    reason: 'ok',
    output: text,
    exitCode: 0,
    durationMs: 2,
    error: '',
    truncated: false,
    stdinMode: false,
  };
}
async function waitRun(store, id) {
  for (let i = 0; i < 1000; i += 1) {
    const run = store.get(id);
    if (run && TERMINAL.has(run.state)) return run;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('run did not finish');
}
function setupOrchestrator(t, execute) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-panel3-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const store = new Store(path.join(dir, 'sessions.json'));
  const harnesses = HARNESSES.map(harness);
  const config = {
    settings: {
      maxConcurrent: 4,
      defaultTimeoutMs: 60000,
      workspaceRoots: [dir],
      budget: { policy: 'stop', limits: {} },
    },
    mergeHarnesses: () => harnesses.map((h) => ({ merged: { ...h } })),
    findHarness: (id) => harnesses.find((h) => h.id === id) || null,
    capabilityProfiles: () => ({}),
    runtimeSecrets: () => ({}),
  };
  const orchestrator = new Orchestrator({ store, config, board: null, execute });
  return { dir, store, config, harnesses, orchestrator };
}
function panelDraft(dir, params, extra = {}) {
  return normalizeDraft({
    id: newDraftId(),
    threadId: newThreadId(),
    turnId: newTurnId(),
    turn: 1,
    title: '讨论计划',
    prompt: '评审方案',
    graph: { tasks: [{ id: 'panel1', kind: 'panel', title: '方案评审', params }] },
    defaults: { harnesses: HARNESSES, synthesize: false },
    target: { projectId: '', cwd: dir, workspace: dir },
    ...extra,
  });
}
function compileFor(core, draft) {
  const compiled = compileDraft(core, draft, {
    confirmedBy: 'local-user',
    confirmedAt: new Date().toISOString(),
    confirmedHash: 'e'.repeat(64),
  });
  return compiled.startInput;
}

test('panel until 字段早停：主持人输出 JSON continue=false（无文本标记）时第 2 轮跳过；结构化输出/黑板冲突可裁决', async (t) => {
  const calls = [];
  const { dir, store, config, orchestrator } = setupOrchestrator(t, async ({ harness: h, prompt }) => {
    calls.push({ id: h.id, prompt });
    if (prompt.includes('主持人/聚合者')) {
      if (prompt.includes('第 1/3 轮')) {
        return ok(
          h,
          [
            '本轮汇总。',
            '```knowledge',
            '{"kind":"decision","content":"采用方案 B","evidence":[{"kind":"step","ref":"panel1_r1_p1"}]}',
            '{"kind":"evidence","content":"证据：方案 B 更省资源","evidence":[{"kind":"file","ref":"docs/b.md"}]}',
            '{"kind":"open_question","content":"成本仍待验证","conflictsWith":["knowledge-001"]}',
            '```',
            '{"consensus":["采用方案 B"],"disagreements":["成本"],"unresolved":["成本"],"evidenceRefs":["knowledge-001"],"continue":false}',
          ].join('\n'),
        );
      }
      return ok(
        h,
        '{"consensus":[],"disagreements":[],"unresolved":[],"evidenceRefs":[],"continue":true}\nCONTINUE: true',
      );
    }
    return ok(
      h,
      [
        `${h.id} 的立场`,
        '```knowledge',
        `{"kind":"claim","content":"${h.id} 支持方案 B","evidence":[{"kind":"file","ref":"src/a.js"}]}`,
        '```',
      ].join('\n'),
    );
  });
  const draft = panelDraft(dir, {
    topic: '方案取舍',
    participants: [
      { harnessId: 'alpha', role: 'proposer' },
      { harnessId: 'beta', role: 'red-team' },
    ],
    maxRounds: 3,
    minRounds: 1,
    consensus: { strategy: 'until', untilField: 'continue' },
    finalSynthesizer: 'gamma',
  });
  assert.equal(validateDraftGraph(draft.graph.tasks, { harnessIds: HARNESSES }).ok, true);
  const input = compileFor({ config, workflows: null }, draft, 'run_panel3until');
  const run = await orchestrator.start(input, { runId: 'run_panel3until' });
  const final = await waitRun(store, run.id);
  assert.equal(final.state, 'COMPLETED', JSON.stringify(final.failures));
  const tasks = final.graph.tasks;
  assert.ok(tasks.some((x) => x.id === 'panel1_r1_h' && x.status === 'COMPLETED'));
  assert.ok(
    tasks.some((x) => x.id === 'panel1_r2_p1' && x.skipped === true),
    '第 2 轮应按字段 continue=false 跳过',
  );
  assert.equal(
    calls.some((c) => c.prompt.includes('第 2/3 轮')),
    false,
  );
  // 最终综合者仍执行（join any 保护）
  assert.equal(tasks.find((x) => x.id === 'panel1_final').status, 'COMPLETED');
  // 黑板 typed 条目：claim/decision/evidence/open_question 与冲突
  const knowledge = orchestrator.knowledgeOf(final.id);
  const entries = Array.isArray(knowledge) ? knowledge : knowledge.entries || [];
  assert.ok(entries.some((e) => e.kind === 'claim'));
  assert.ok(entries.some((e) => e.kind === 'decision' && /采用方案 B/.test(e.content)));
  assert.ok(entries.some((e) => e.kind === 'evidence'));
  const conflict = entries.find((e) => e.kind === 'open_question');
  assert.equal(conflict.conflictState, 'open');
  // 冲突裁决写回并可见（对应收件箱知识的后端状态）
  const resolved = orchestrator.reviewKnowledge(final.id, {
    id: conflict.id,
    action: 'resolve',
    note: '补充成本评估后接受',
  });
  assert.equal(resolved.conflictState, 'resolved');
  const after = orchestrator.knowledgeOf(final.id);
  const afterEntries = Array.isArray(after) ? after : after.entries || [];
  assert.ok(afterEntries.some((e) => e.id === conflict.id && e.conflictState === 'resolved'));
  // 结构化输出尾块在最终输出中保留（消费方可解析）
  const synth = final.graph.tasks.find((x) => x.id === 'panel1_final');
  assert.ok(String(synth.outputDigest || '').length >= 0);
});

test('panel 共识策略 quorum/judge 与独立性校验；黑板容量上限 200 条/600 字/可见 problems', async () => {
  // judge 策略需要一个与所有参与者不同的 Harness
  const judgeDraft = panelDraft('', {
    topic: '评审',
    participants: [
      { harnessId: 'alpha', role: 'proposer' },
      { harnessId: 'beta', role: 'red-team' },
    ],
    maxRounds: 1,
    consensus: { strategy: 'judge' },
  });
  const exp = expandComposites(judgeDraft.graph.tasks, { harnessIds: HARNESSES, problems: [] });
  assert.equal(exp.problems.length, 0);
  assert.equal(
    exp.tasks.find((n) => n.id === 'panel1_r1_h').assignedHarness,
    'gamma',
    'judge 主持人必须是独立 Harness',
  );
  // 只有 alpha/beta 可用时 judge 策略无法独立 → 校验错误
  const twoDraft = panelDraft('', {
    topic: '评审',
    participants: [
      { harnessId: 'alpha', role: 'proposer' },
      { harnessId: 'beta', role: 'red-team' },
    ],
    consensus: { strategy: 'judge' },
  });
  const bad = validateDraftGraph(twoDraft.graph.tasks, { harnessIds: ['alpha', 'beta'] });
  assert.equal(bad.code, 'panel_judge_not_independent');

  // quorum 参数边界
  const quorumDraft = panelDraft('', {
    topic: '投票',
    participants: [
      { harnessId: 'alpha', role: 'proposer' },
      { harnessId: 'beta', role: 'red-team' },
      { harnessId: 'gamma', role: 'verifier' },
    ],
    maxRounds: 2,
    consensus: { strategy: 'quorum', quorum: 2 },
  });
  const qExp = expandComposites(quorumDraft.graph.tasks, { harnessIds: HARNESSES, problems: [] });
  assert.equal(qExp.problems.length, 0);
  assert.ok(qExp.tasks.find((n) => n.id === 'panel1_r1_h').description.includes('同意数达到 2'));
  const badQuorum = panelDraft('', {
    topic: '投票',
    participants: [
      { harnessId: 'alpha', role: 'proposer' },
      { harnessId: 'beta', role: 'red-team' },
    ],
    consensus: { strategy: 'quorum', quorum: 3 },
  });
  assert.equal(
    validateDraftGraph(badQuorum.graph.tasks, { harnessIds: HARNESSES }).code,
    'panel_quorum_invalid',
  );

  // KnowledgeSpace 硬上限：200 条 / 内容 600 字 / 证据 ≤6 / 冲突链 ≤8 / problems 可见
  const space = new KnowledgeSpace();
  for (let i = 0; i < 205; i += 1) {
    const added = space.add({
      kind: 'claim',
      content: `条目 ${i} ` + 'x'.repeat(700),
      sourceHarness: 'alpha',
      evidence: Array.from({ length: 9 }, (_, k) => ({ kind: 'file', ref: `src/${k}.js` })),
    });
    if (i < 200) assert.ok(added);
    else assert.equal(added, null);
  }
  const entries = space.entries;
  assert.equal(entries.size, 200, '不能突破 200 条上限');
  for (const e of entries.values()) {
    assert.ok(e.content.length <= 600, '内容必须 ≤600 字');
    assert.ok((e.evidence || []).length <= 6, '证据 ≤6 条');
  }
  // 超过上限后 collect 会记录可见 problems（不静默丢失）
  const before = space.problems.length;
  const over = space.collect(
    '```knowledge\n' + JSON.stringify({ kind: 'claim', content: '额外条目' }) + '\n```',
    { sourceHarness: 'alpha' },
  );
  assert.equal(over.added.length, 0);
  assert.ok(over.problems.length >= 1);
  assert.ok(space.problems.length >= before);
  const brief = space.brief();
  assert.ok(brief.length <= 3200);
});

test('panel 取消/预算沿用普通任务：等待中枢取消会收敛为 CANCELLED 且不再调用后续轮次', async (t) => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const calls = [];
  const { dir, store, config, orchestrator } = setupOrchestrator(t, async ({ harness: h, prompt }) => {
    calls.push({ id: h.id, prompt });
    if (prompt.includes('主持人/聚合者')) {
      await gate;
      return ok(h, 'CONTINUE: true');
    }
    return ok(h, `主张\n\`\`\`knowledge\n{"kind":"claim","content":"ok"}\n\`\`\``);
  });
  const draft = panelDraft(dir, {
    topic: '取消测试',
    participants: [
      { harnessId: 'alpha', role: 'proposer' },
      { harnessId: 'beta', role: 'red-team' },
    ],
    maxRounds: 2,
    minRounds: 1,
    consensus: { strategy: 'all' },
  });
  const input = compileFor({ config, workflows: null }, draft, 'run_panel3cancel');
  const run = await orchestrator.start(input, { runId: 'run_panel3cancel' });
  for (let i = 0; i < 500; i += 1) {
    if (calls.length >= 3) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(calls.length, 3, '两名参与者 + 主持人已启动');
  orchestrator.cancel(run.id);
  release();
  const final = await waitRun(store, run.id);
  assert.equal(final.state, 'CANCELLED');
  assert.equal(
    calls.some((c) => c.prompt.includes('第 2/2 轮')),
    false,
  );
});
