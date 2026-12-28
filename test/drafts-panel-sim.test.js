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

const TERMINAL = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);

function harness(id) {
  return { id, name: id, monogram: id.slice(0, 2), detected: true, timeoutMs: 60000 };
}

function ok(harnessObj, text) {
  return {
    state: 'COMPLETED',
    reason: 'ok',
    output: text,
    exitCode: 0,
    durationMs: 3,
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

test('panel 展开式运行：第 1 轮 CONTINUE:false 早停，第 2 轮 SKIPPED，黑板 typed 条目与冲突可见', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-panel-sim-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const store = new Store(path.join(dir, 'sessions.json'));
  const harnesses = [harness('alpha'), harness('beta'), harness('gamma')];
  const config = {
    settings: {
      maxConcurrent: 4,
      defaultTimeoutMs: 60000,
      workspaceRoots: [dir],
      budget: { policy: 'stop', limits: {} },
    },
    mergeHarnesses: () => harnesses.map((h) => ({ merged: { ...h } })),
    findHarness: (id) => harnesses.find((h) => h.id === id) || null,
    runtimeSecrets: () => ({}),
  };
  const calls = [];
  const orchestrator = new Orchestrator({
    store,
    config,
    board: null,
    execute: async ({ harness: h, prompt }) => {
      calls.push({ id: h.id, prompt });
      if (prompt.includes('主持人/聚合者')) {
        const round1 = prompt.includes('第 1/2 轮');
        if (round1) {
          return ok(
            h,
            [
              '本轮共识：采用方案 A。',
              '```knowledge',
              '{"kind":"decision","content":"采用方案 A","evidence":[{"kind":"step","ref":"panel1_r1_p1"}]}',
              '{"kind":"open_question","content":"性能尚未验证","conflictsWith":["knowledge-001"]}',
              '```',
              'CONTINUE: false',
            ].join('\n'),
          );
        }
        return ok(h, 'SUMMARY\nCONTINUE: true');
      }
      return ok(
        h,
        [
          `${h.id} 的主张`,
          '```knowledge',
          `{"kind":"claim","content":"${h.id} 支持方案 A","evidence":[{"kind":"file","ref":"src/index.js"}]}`,
          '```',
        ].join('\n'),
      );
    },
  });
  const draft = normalizeDraft({
    id: newDraftId(),
    threadId: newThreadId(),
    turnId: newTurnId(),
    turn: 1,
    title: '讨论计划',
    prompt: '评审方案 A',
    graph: {
      tasks: [
        {
          id: 'panel1',
          kind: 'panel',
          title: '方案评审',
          params: {
            topic: '评估方案 A',
            participants: [
              { harnessId: 'alpha', role: 'proposer' },
              { harnessId: 'beta', role: 'red-team' },
            ],
            maxRounds: 2,
            minRounds: 1,
            consensus: { strategy: 'all' },
            finalSynthesizer: 'gamma',
          },
        },
      ],
    },
    defaults: { harnesses: ['alpha', 'beta', 'gamma'], synthesize: false },
    target: { projectId: '', cwd: dir, workspace: dir },
  });
  const check = validateDraftGraph(draft.graph.tasks, { harnessIds: ['alpha', 'beta', 'gamma'] });
  assert.equal(check.ok, true, JSON.stringify(check.problems));
  const compiled = compileDraft(orchestrator.config ? { config, workflows: null } : {}, draft, {
    confirmedBy: 'local-user',
    confirmedAt: new Date().toISOString(),
    confirmedHash: 'b'.repeat(64),
  });
  const run = await orchestrator.start(compiled.startInput, { runId: 'run_paneltest01' });
  const final = await waitRun(store, run.id);
  assert.equal(final.state, 'COMPLETED', JSON.stringify(final.failures));
  const tasks = final.graph.tasks;
  const byId = new Map(tasks.map((x) => [x.id, x]));
  assert.ok(tasks.some((x) => x.id === 'panel1_r1_h' && x.status === 'COMPLETED'));
  // 第 2 轮参与者与主持人被跳过（CONTINUE: false 早停）
  assert.ok(
    tasks.some((x) => x.id === 'panel1_r2_p1' && (x.status === 'SKIPPED' || x.skipped === true)),
    '第 2 轮参与者应 SKIPPED',
  );
  assert.equal(
    calls.some((c) => c.prompt.includes('第 2/2 轮')),
    false,
    '第 2 轮不应实际调用 Harness',
  );
  // 最终综合仍基于第 1 轮主持人输出（join any 保护）
  const finalNode = byId.get('panel1_final');
  assert.ok(finalNode, '存在 final 节点');
  assert.equal(finalNode.status, 'COMPLETED', JSON.stringify(finalNode));
  // 黑板 typed 条目
  const knowledge = orchestrator.knowledgeOf(final.id);
  assert.ok(knowledge);
  const entries = Array.isArray(knowledge) ? knowledge : knowledge.entries || [];
  const kinds = new Set(entries.map((e) => e.kind || e.type));
  assert.ok(kinds.has('claim') || kinds.has('decision'), JSON.stringify([...kinds]));
  assert.ok(entries.some((e) => e.kind === 'decision' && /采用方案 A/.test(e.content)));
  assert.ok(entries.some((e) => e.kind === 'open_question' && /性能/.test(e.content)));
  const conflict = entries.find((e) => e.kind === 'open_question');
  assert.equal(conflict?.conflictState, 'open', '显式冲突条目应标记 conflictState=open');
  // 取消/预算沿用普通任务图：run 元数据带 draft/确认字段
  assert.equal(final.draftId, draft.id);
  assert.equal(final.draftRevision, draft.revision);
  assert.equal(final.confirmedHash, 'b'.repeat(64));
  assert.equal(final.origin.kind, 'user');
});
