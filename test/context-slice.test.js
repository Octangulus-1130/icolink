/**
 * 批次 6A：ContextSlice 可解释上下文（纯函数）。
 * 覆盖角色配方、预算、省略原因、hash 稳定性、无正文落盘与旧记录兼容。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { Orchestrator } from '../src/orchestrator.js';
import { Store } from '../src/store.js';
import {
  CONTEXT_SLICE_MAX_BUDGET,
  buildContextSlice,
  contextRecordForSlice,
  resolveSliceBudget,
  summarizeContextSlice,
} from '../src/context-slice.js';
import { sanitizeContextStats, sanitizeStoredRun } from '../src/store/sanitizers.js';
import { publicRun } from '../src/store/public-shape.js';

const SECRET_BODY = 'MAKER_SECRET_BODY_'.repeat(80);

function baseTask(over = {}) {
  return {
    id: 't2',
    title: '实现登录',
    description: '实现登录接口并补测试。约束：不要改 package.json。',
    expectedOutput: ['src/login.js', 'test/login.test.js'],
    artifacts: [],
    ...over,
  };
}

test('ContextSlice maker：包含任务/直接依赖/交接（验证优先）/材料/复核意见/写保护', () => {
  const slice = buildContextSlice({
    role: 'maker',
    bucket: 'code',
    task: baseTask(),
    directDeps: [
      {
        id: 't1',
        title: '调研接口',
        output: `${SECRET_BODY}结论：使用现有 auth 模块`,
        artifacts: ['docs/research.md'],
      },
    ],
    handoffBrief: {
      entries: [
        { id: 'k2', kind: 'claim', content: '普通主张：稍后确认', verification: 'unverified' },
        { id: 'k1', kind: 'evidence', content: '验证结论：接口已测通', verification: 'verified' },
      ],
    },
    artifacts: ['docs/research.md'],
    materialIndex: [{ id: 'M1', name: '需求.md', status: 'extracted', textChars: 1200 }],
    threadSlice: '上一轮：先做登录',
    previousReview: '复核意见：补上错误处理',
    writeGuard: '## 上一轮已经写过的文件\n- src/login.js',
    budgetChars: 8000,
  });

  assert.equal(slice.budgetChars, 8000);
  assert.ok(slice.brief.length <= 8000, 'brief 不得超过预算');
  assert.match(slice.brief, /实现登录接口/);
  assert.match(slice.brief, /docs\/research\.md/);
  assert.match(slice.brief, /验证结论：接口已测通/);
  assert.match(slice.brief, /需求\.md/);
  assert.match(slice.brief, /复核意见：补上错误处理/);
  assert.match(slice.brief, /上一轮已经写过的文件/);
  assert.match(slice.brief, /上一轮：先做登录/);
  assert.ok(
    slice.brief.indexOf('验证结论：接口已测通') < slice.brief.indexOf('普通主张：稍后确认'),
    'handoff 中已验证条目优先',
  );

  const sources = slice.included.map((item) => item.source);
  for (const expected of [
    'task',
    'dep:t1',
    'handoffBrief',
    'materialIndex',
    'artifacts',
    'threadSlice',
    'previousReview',
    'writeGuard',
  ]) {
    assert.ok(sources.includes(expected), `maker 应包含来源 ${expected}`);
  }
  for (const item of slice.included) {
    assert.equal(typeof item.source, 'string');
    assert.equal(typeof item.kind, 'string');
    assert.ok(Array.isArray(item.refs));
    assert.ok(Number.isFinite(item.chars) && item.chars >= 0);
    assert.equal(typeof item.reason, 'string');
  }
  assert.ok(Array.isArray(slice.omitted));
  assert.match(slice.hash, /^[0-9a-f]{16,64}$/);
});

test('ContextSlice maker：预算紧张时压缩并给出明确的省略原因', () => {
  const long = `${'开头约束：必须保留。'}${'中间正文'.repeat(1200)}结尾结论：可以发布。`;
  const slice = buildContextSlice({
    role: 'maker',
    task: { id: 't1', description: '任务要求' },
    directDeps: [{ id: 'd1', title: '上游', output: long }],
    handoffBrief: { entries: [{ id: 'k1', content: '交接摘要'.repeat(50) }] },
    artifacts: ['out/a.md'],
    threadSlice: '话题历史'.repeat(80),
    budgetChars: 600,
  });

  assert.ok(slice.brief.length <= 600, `brief ${slice.brief.length} 超出 600`);
  const dep = slice.included.find((item) => item.source === 'dep:d1');
  assert.ok(dep, '上游依赖应有记录');
  assert.ok(['summary', 'truncate'].includes(dep.action), `依赖应被压缩，实际 ${dep.action}`);
  assert.ok(dep.chars < long.length);
  assert.match(slice.brief, /中间省略 \d+ 字/);
  assert.match(slice.brief, /结尾结论：可以发布/);
  const dropped = slice.omitted.filter((item) => item.reason === 'budget_exhausted');
  assert.ok(dropped.length > 0, '预算耗尽的部分要记录省略原因');
  assert.ok(dropped.some((item) => item.source === 'handoffBrief' || item.source === 'artifacts'));
});

test('ContextSlice maker：缺字段记为 missing，不估算也不编造来源', () => {
  const slice = buildContextSlice({
    role: 'maker',
    task: { id: 't1', description: '只做这个' },
    budgetChars: 2000,
  });
  const included = slice.included.map((item) => item.source);
  assert.deepEqual(included, ['task']);
  const missing = slice.omitted.filter((item) => item.reason === 'missing').map((item) => item.source);
  for (const source of ['directDeps', 'handoffBrief', 'materialIndex', 'artifacts', 'threadSlice']) {
    assert.ok(missing.includes(source), `缺少 ${source} 应标记 missing`);
  }
});

test('ContextSlice checker：只给任务原文/预期产出/产物/输出摘要，拒绝 maker 全上下文', () => {
  const secret = 'CHECKER_MUST_NOT_SEE_MAKER_BODY_1234567890';
  const slice = buildContextSlice({
    role: 'checker',
    task: baseTask({ description: '任务原文：实现登录' }),
    directDeps: [{ id: 'd1', output: secret }],
    handoffBrief: { entries: [{ id: 'k1', content: secret }] },
    materialIndex: [{ id: 'M1', name: `材料-${secret}.md` }],
    threadSlice: secret,
    previousReview: secret,
    artifacts: ['src/login.js'],
    output: '最终结论：已完成登录。',
    budgetChars: 4000,
  });

  assert.equal(slice.brief.includes(secret), false, 'checker 不得看到 maker 上下文正文');
  assert.match(slice.brief, /任务原文：实现登录/);
  assert.match(slice.brief, /src\/login\.js/);
  assert.match(slice.brief, /最终结论：已完成登录/);
  assert.match(slice.brief, /src\/login\.js/);
  const included = slice.included.map((item) => item.source);
  assert.deepEqual(included.sort(), ['artifacts', 'expectedOutput', 'outputDigest', 'task']);
  const independence = slice.omitted.filter((item) => item.reason === 'role_independence');
  assert.ok(independence.length >= 3, '越权/无关上下文要明确标为角色独立性省略');
  assert.ok(independence.some((item) => item.source === 'directDeps'));
  assert.ok(independence.some((item) => item.source === 'handoffBrief'));
});

test('ContextSlice checker：缺产物/输出摘要时省略原因为 missing', () => {
  const slice = buildContextSlice({
    role: 'checker',
    task: { id: 't1', description: '任务原文' },
    budgetChars: 2000,
  });
  const missing = slice.omitted.filter((item) => item.reason === 'missing').map((item) => item.source);
  assert.ok(missing.includes('artifacts'));
  assert.ok(missing.includes('outputDigest'));
  assert.ok(missing.includes('expectedOutput'));
});

test('ContextSlice verifier：验收规则/产物清单/命令约束，不含 maker 上下文', () => {
  const secret = 'VERIFIER_MUST_NOT_SEE_123';
  const slice = buildContextSlice({
    role: 'verifier',
    task: baseTask(),
    rules: ['单元测试必须通过', '不得修改依赖锁定文件'],
    artifacts: ['src/login.js'],
    commandConstraints: '仅允许 npm test，不得联网',
    directDeps: [{ id: 'd1', output: secret }],
    handoffBrief: secret,
    budgetChars: 3000,
  });
  assert.equal(slice.brief.includes(secret), false);
  assert.match(slice.brief, /单元测试必须通过/);
  assert.match(slice.brief, /不得修改依赖锁定文件/);
  assert.match(slice.brief, /src\/login\.js/);
  assert.match(slice.brief, /仅允许 npm test/);
  const included = slice.included.map((item) => item.source).sort();
  assert.deepEqual(included, ['artifacts', 'commands', 'rules']);
  assert.ok(
    slice.omitted.some((item) => item.source === 'directDeps' && item.reason === 'role_independence'),
  );

  const sparse = buildContextSlice({
    role: 'verifier',
    task: { id: 't1', title: '验证' },
    budgetChars: 1500,
  });
  assert.ok(sparse.omitted.some((item) => item.source === 'artifacts' && item.reason === 'missing'));
  assert.ok(sparse.omitted.some((item) => item.source === 'commands' && item.reason === 'missing'));
});

test('ContextSlice synthesizer：来源索引 + 每来源摘要，预算不足省略后续来源', () => {
  const long = '来源正文'.repeat(1500) + '来源结论：可行。';
  const slice = buildContextSlice({
    role: 'synthesizer',
    task: { id: 'synth', title: '汇总', description: '汇总多个来源' },
    sources: [
      { id: 's1', name: '甲', output: long, artifacts: ['out/a.md'] },
      { id: 's2', name: '乙', output: `另一个来源 ${'内容'.repeat(800)}` },
      { id: 's3', name: '丙', output: `第三个来源 ${'内容'.repeat(800)}` },
    ],
    materialIndex: [{ id: 'M1', name: '需求.md' }],
    budgetChars: 900,
  });
  assert.ok(slice.brief.length <= 900);
  assert.match(slice.brief, /来源索引/);
  assert.match(slice.brief, /out\/a\.md/);
  const sourceEntries = slice.included.filter((item) => item.kind === 'source');
  assert.ok(sourceEntries.length >= 1, '至少包含一个来源摘要');
  assert.ok(sourceEntries[0].chars < long.length);
  assert.ok(sourceEntries[0].refs.includes('out/a.md'));
  assert.ok(
    slice.omitted.some((item) => item.reason === 'budget_exhausted'),
    '超预算来源要记录省略原因',
  );
});

test('ContextSlice：hash 稳定，内容变化则变化，不依赖时间/对象键顺序', () => {
  const make = () =>
    buildContextSlice({
      role: 'maker',
      bucket: 'code',
      task: baseTask(),
      directDeps: [{ id: 't1', title: '上游', output: '上游产出', artifacts: ['out/a.md'] }],
      budgetChars: 4000,
    });
  const a = make();
  const b = make();
  assert.equal(a.hash, b.hash);
  assert.equal(a.brief, b.brief);
  const c = buildContextSlice({
    role: 'maker',
    bucket: 'code',
    task: baseTask({ description: '换了一段任务描述' }),
    directDeps: [{ id: 't1', title: '上游', output: '上游产出', artifacts: ['out/a.md'] }],
    budgetChars: 4000,
  });
  assert.notEqual(a.hash, c.hash);
});

test('ContextSlice 预算：任务级覆盖生效且硬上限 400k', () => {
  assert.equal(CONTEXT_SLICE_MAX_BUDGET, 400_000);
  assert.equal(resolveSliceBudget({ budgetChars: 5000 }), 5000);
  assert.equal(resolveSliceBudget({ budgetChars: 999_999 }), 400_000);
  assert.equal(resolveSliceBudget({ task: { contextBudgetChars: 900_000 } }), 400_000);
  assert.equal(resolveSliceBudget({ task: { contextBudgetChars: 6000 }, budgetChars: 3000 }), 6000);
  assert.equal(
    resolveSliceBudget({
      harness: { inputBudgetChars: 8000 },
      settings: { context: { inputChars: 12_000 } },
    }),
    8000,
  );
  assert.equal(resolveSliceBudget({}), 24_000);
});

test('ContextSlice 落盘摘要不含正文/秘密，旧 context 记录兼容', () => {
  const slice = buildContextSlice({
    role: 'maker',
    task: baseTask(),
    directDeps: [{ id: 't1', output: SECRET_BODY, artifacts: ['docs/research.md'] }],
    handoffBrief: { entries: [{ id: 'k1', content: SECRET_BODY, verification: 'verified' }] },
    budgetChars: 4000,
  });
  assert.ok(slice.brief.includes('MAKER_SECRET_BODY_'), 'brief 本身是给模型的正文（仍含用户内容）');

  const summary = summarizeContextSlice(slice);
  assert.equal('brief' in summary, false, '步骤摘要不存 brief 正文');
  assert.equal(JSON.stringify(summary).includes('MAKER_SECRET_BODY_'), false, '摘要序列化不得含正文');
  assert.equal(summary.budgetChars, 4000);
  assert.equal(summary.hash, slice.hash);
  assert.ok(Array.isArray(summary.included) && summary.included.length > 0);
  assert.ok(Array.isArray(summary.omitted));

  const record = contextRecordForSlice(slice, { budgetSource: 'settings' });
  assert.equal(record.usedChars, slice.brief.length);
  assert.equal(record.budgetSource, 'settings');
  assert.ok(record.slice);
  const stats = sanitizeContextStats(record);
  assert.equal(stats.budgetChars, 4000);
  assert.ok(stats.slice);
  assert.equal(stats.slice.hash, slice.hash);
  assert.equal(JSON.stringify(stats).includes('MAKER_SECRET_BODY_'), false, '落盘摘要不含正文');

  const old = sanitizeContextStats({
    budgetChars: 1200,
    usedChars: 10,
    blocks: 1,
    budgetSource: 'default',
    actions: [],
  });
  assert.equal(old.budgetChars, 1200);
  assert.equal(old.slice, undefined, '旧记录没有 slice 时不补造');

  const pub = publicRun({
    id: 'run_oldslice01',
    prompt: '旧运行',
    state: 'COMPLETED',
    steps: [{ id: 'stp_old', state: 'COMPLETED', context: old }],
  });
  assert.equal(pub.steps[0].context.slice, undefined);
  const stored = sanitizeStoredRun({
    id: 'run_oldslice01',
    prompt: '旧运行',
    state: 'COMPLETED',
    steps: [{ id: 'stp_old', state: 'COMPLETED', context: old }],
  });
  assert.equal(stored.steps[0].context.slice, undefined);
  const unknown = sanitizeContextStats({ injected: SECRET_BODY });
  assert.equal(JSON.stringify(unknown).includes('MAKER_SECRET_BODY_'), false);
  assert.equal(unknown.slice, undefined);
});

test('ContextSlice 接入主管任务图执行：maker/checker 步骤 context 落 slice 摘要且不含正文', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-slice-int-')));
  const file = path.join(os.tmpdir(), `icolink-slice-int-${randomUUID()}.json`);
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 });
    } catch {
      /* ignore */
    }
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
  const store = new Store(file);
  const makeHarness = (id, name) => ({
    id,
    name,
    monogram: id.slice(0, 1),
    detected: true,
    timeoutMs: 30000,
  });
  const harnesses = [makeHarness('lead', '主管'), makeHarness('a', '甲'), makeHarness('r', '复核')];
  const config = {
    settings: {
      maxConcurrent: 2,
      defaultTimeoutMs: 30000,
      workspaceRoots: [dir],
      context: { inputChars: 3000 },
    },
    findHarness: (id) => harnesses.find((item) => item.id === id) || null,
    runtimeSecrets: () => ({}),
    capabilityProfiles: () => ({}),
  };
  const okStep = (harness, output) => ({
    state: 'COMPLETED',
    exitCode: 0,
    output,
    durationMs: 3,
    error: '',
    truncated: false,
    stdinMode: true,
    harnessId: harness.id,
    name: harness.name,
    monogram: harness.monogram,
  });
  const taskSecret = 'MAKER_TASK_BODY_SECRET_987654321';
  const orchestrator = new Orchestrator({
    store,
    config,
    board: null,
    execute: async ({ harness, prompt }) => {
      if (harness.id === 'lead' && prompt.includes('拆解')) {
        return okStep(
          harness,
          JSON.stringify({
            tasks: [
              {
                id: 't1',
                title: '写文件',
                description: `写一个文件。约束正文 ${taskSecret} 不要外泄到摘要`,
                assignedHarness: 'a',
                reviewer: 'r',
                reviewPolicy: { maxRevisions: 0 },
                contextBudgetChars: 2500,
              },
            ],
          }),
        );
      }
      if (prompt.includes('你是一名独立复核者')) {
        return okStep(
          harness,
          '{"status":"PASS","issues":[],"criteria":[{"name":"检查项","status":"PASS"}]}',
        );
      }
      return okStep(harness, '完成。');
    },
  });
  const started = await orchestrator.start({
    prompt: '整体任务',
    harnessIds: ['lead', 'a', 'r'],
    mode: 'lead',
    synthesize: false,
    cwd: dir,
  });
  let done = null;
  for (let i = 0; i < 300; i += 1) {
    const run = store.get(started.id);
    if (run && ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT'].includes(run.state)) {
      done = run;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(done, '运行应结束');
  assert.equal(done.state, 'COMPLETED');
  const steps = done.steps;
  const makerStep = steps.find((step) => step.role === 'maker' && step.taskId === 't1');
  const checkerStep = steps.find((step) => step.role === 'checker' && step.taskId === 't1');
  assert.ok(makerStep?.context?.slice, 'maker 步骤应记录 slice 摘要');
  assert.ok(checkerStep?.context?.slice, 'checker 步骤应记录 slice 摘要');
  assert.equal(makerStep.context.slice.role, 'maker');
  assert.equal(makerStep.context.slice.budgetChars, 2500, '任务级 contextBudgetChars 覆盖生效');
  assert.equal(makerStep.context.budgetSource, 'task');
  assert.ok(makerStep.context.slice.included.some((item) => item.source === 'task'));
  assert.equal(makerStep.context.slice.budgetChars <= CONTEXT_SLICE_MAX_BUDGET, true);

  assert.equal(checkerStep.context.slice.role, 'checker');
  assert.ok(checkerStep.context.slice.included.some((item) => item.source === 'task'));
  assert.ok(
    checkerStep.context.slice.omitted.some(
      (item) => item.source === 'directDeps' && item.reason === 'role_independence',
    ),
    'checker 摘要要明确省略 maker 上下文',
  );
  for (const step of [makerStep, checkerStep]) {
    const serialized = JSON.stringify(step.context.slice);
    assert.equal(serialized.includes(taskSecret), false, '步骤 slice 摘要不得包含任务正文');
    assert.equal(serialized.includes('完成。'), false, '步骤 slice 摘要不得包含输出正文');
    assert.equal('brief' in step.context.slice, false, '落盘摘要不存 brief');
  }
});
