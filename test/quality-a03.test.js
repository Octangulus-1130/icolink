/**
 * A-03 结果质量判定：规则层补强、模型评审分离、持久化保留与 UI 状态辅助。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  CHECK_LEVEL,
  VERDICT,
  assessQuality,
  checkExpectedArtifacts,
  parseQualityReview,
  runRuleChecks,
} from '../src/task-graph/quality.js';
import { sanitizeQuality } from '../src/store/sanitizers.js';
import { Store } from '../src/store.js';
import { publicRun } from '../src/store/public-shape.js';
import { CheckpointStore, RecoveryManager, buildCheckpoint } from '../src/recovery.js';
import { setLocale } from '../public/i18n.js';
import {
  qualityModelReviewDetails,
  qualityModelReviewHeadline,
  qualityReasonLines,
  qualityStatusItems,
} from '../public/app/format.js';

function tempDir(t, prefix = 'icolink-qa03-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function task(id, status, extra = {}) {
  return {
    id,
    title: id,
    status,
    dependencies: [],
    artifacts: [],
    attempts: 0,
    error: '',
    needsHuman: false,
    skipped: false,
    conditionEvaluated: false,
    when: null,
    outputDigest: '',
    recoverySafe: false,
    ...extra,
  };
}

function completedTask(extra = {}) {
  return {
    id: 't1',
    status: 'COMPLETED',
    output: '已完成',
    artifacts: [],
    expectedOutput: [],
    dependencies: [],
    reviews: [],
    ...extra,
  };
}

test('A-03 规则：依赖未完成/缺失显式报错，全部完成不误报', () => {
  const broken = runRuleChecks({
    tasks: [
      { id: 'a', status: 'FAILED', output: '', artifacts: [] },
      completedTask({ id: 'b', dependencies: ['a', 'ghost'] }),
    ],
  });
  const hit = broken.checks.find((check) => check.id === 'dependency_unsatisfied');
  assert.ok(hit);
  assert.equal(hit.level, CHECK_LEVEL.ERROR);
  assert.equal(hit.taskId, 'b');
  assert.ok(hit.params.deps.some((dep) => dep.includes('a')));
  assert.ok(hit.params.deps.some((dep) => dep.includes('ghost')));

  const ok = runRuleChecks({
    tasks: [completedTask({ id: 'a' }), completedTask({ id: 'b', dependencies: ['a'] })],
  });
  assert.equal(
    ok.checks.some((check) => check.id === 'dependency_unsatisfied'),
    false,
  );
  // 条件跳过的任务不参与依赖满足判定。
  const skipped = runRuleChecks({
    tasks: [completedTask({ id: 'a', skipped: true }), completedTask({ id: 'b', dependencies: ['a'] })],
  });
  assert.equal(
    skipped.checks.some((check) => check.id === 'dependency_unsatisfied'),
    false,
  );
});

test('A-03 规则：已解析引用可注入检查，无效引用明确报错且旧调用不受影响', () => {
  const citations = [
    { id: 'M1', from: 1, to: 2, valid: true, reason: '' },
    { id: 'M9', from: 0, to: 0, valid: false, reason: '没有这个材料编号' },
    { id: 'M2', from: 3, to: 3, valid: false, reason: '行号超出范围（这份材料共 2 行）' },
  ];
  const result = runRuleChecks({ tasks: [completedTask()] }, { citations });
  const hit = result.checks.find((check) => check.id === 'invalid_citations');
  assert.ok(hit);
  assert.equal(hit.level, CHECK_LEVEL.ERROR);
  assert.equal(hit.params.count, 2);
  assert.deepEqual(hit.params.refs, ['M9', 'M2:3']);
  assert.match(hit.detail, /没有这个材料编号/);

  const allValid = runRuleChecks(
    { tasks: [completedTask()] },
    { citations: [{ id: 'M1', from: 1, to: 1, valid: true, reason: '' }] },
  );
  assert.equal(
    allValid.checks.some((check) => check.id === 'invalid_citations'),
    false,
  );
  const oldCall = runRuleChecks({ tasks: [completedTask()] });
  assert.equal(
    oldCall.checks.some((check) => check.id === 'invalid_citations'),
    false,
  );
});

test('A-03 文件检查：真实存在/缺失，注入检查可识别不可读/非普通文件', async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'ok.md'), 'ok');
  const graph = {
    tasks: [completedTask({ expectedOutput: ['ok.md', 'missing.md'], artifacts: ['ok.md'] })],
  };
  const real = await checkExpectedArtifacts(graph, { cwd: dir });
  assert.equal(real.checked, 2);
  const missing = real.checks.find((check) => check.id === 'expected_file_missing');
  assert.ok(missing);
  assert.equal(missing.level, CHECK_LEVEL.ERROR);
  assert.equal(missing.params.file, 'missing.md');
  assert.equal(
    real.checks.some((check) => check.params.file === 'ok.md'),
    false,
  );

  const injected = await checkExpectedArtifacts(
    {
      tasks: [
        completedTask({
          expectedOutput: ['unreadable.md', 'dir.md', 'throw.md'],
          artifacts: ['unreadable.md', 'dir.md', 'throw.md'],
        }),
      ],
    },
    {
      cwd: dir,
      inspect: async (full) => {
        if (full.endsWith('unreadable.md'))
          return { ok: false, code: 'unreadable', reason: '原始错误 /host/secret' };
        if (full.endsWith('dir.md')) return { ok: false, code: 'not_file', reason: '不是普通文件' };
        if (full.endsWith('throw.md')) throw new Error(`EACCES ${dir}\\secret`);
        return { ok: true };
      },
    },
  );
  const unreadable = injected.checks.filter((check) => check.id === 'expected_file_unreadable');
  assert.equal(unreadable.length, 3);
  assert.deepEqual(unreadable.map((check) => check.params.reason).sort(), [
    'not_file',
    'unreadable',
    'unreadable',
  ]);
  assert.ok(unreadable.every((check) => check.level === CHECK_LEVEL.ERROR));
  assert.equal(JSON.stringify(unreadable).includes(dir), false, '不能泄露宿主绝对路径或原始错误');
  assert.equal(JSON.stringify(unreadable).includes('/host/secret'), false);

  const limited = await checkExpectedArtifacts(
    {
      tasks: [
        completedTask({
          expectedOutput: Array.from({ length: 10 }, (_, i) => `f${i}.md`),
          artifacts: Array.from({ length: 10 }, (_, i) => `f${i}.md`),
        }),
      ],
    },
    { cwd: dir, limit: 3, inspect: async () => ({ ok: false, code: 'missing' }) },
  );
  assert.equal(limited.checked, 3, '文件检查有条数上限');
});

test('A-03 文件检查安全：cwd 必填、路径穿越/绝对/UNC/软链逃逸被拒、无泄露', async (t) => {
  const dir = tempDir(t);
  const outside = tempDir(t, 'icolink-qa03-out-');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside');
  let calls = 0;
  const inspect = async () => {
    calls += 1;
    return { ok: true };
  };

  const noCwd = await checkExpectedArtifacts(
    { tasks: [completedTask({ expectedOutput: ['a.md'], artifacts: ['a.md'] })] },
    { cwd: '   ', inspect },
  );
  assert.equal(noCwd.checked, 0);
  assert.equal(noCwd.checks.length, 0);
  assert.equal(noCwd.skipped, true);
  assert.equal(calls, 0, 'cwd 为空时不得读盘或落到进程 cwd');

  const unsafePaths = [
    '../secret.txt',
    'sub/../../secret.txt',
    '/etc/passwd',
    'C:\\Windows\\win.ini',
    'C:secret.txt',
    '\\\\server\\share\\x',
    '//otherserver/share/y',
    'bad\u0000name.txt',
    './',
  ];
  const unsafeGraph = {
    tasks: [
      completedTask({
        expectedOutput: unsafePaths,
        artifacts: unsafePaths,
      }),
    ],
  };
  const unsafe = await checkExpectedArtifacts(unsafeGraph, { cwd: dir, inspect });
  assert.equal(calls, 0, '越界路径必须在 inspect 前拒绝');
  assert.equal(unsafe.checks.length, unsafePaths.length);
  assert.ok(unsafe.checks.every((check) => check.id === 'expected_file_unsafe'));
  assert.ok(unsafe.checks.every((check) => check.level === CHECK_LEVEL.ERROR));
  const unsafeBlob = JSON.stringify(unsafe);
  assert.equal(unsafeBlob.includes(dir), false);
  assert.equal(unsafeBlob.includes(outside), false);
  assert.equal(unsafeBlob.includes('win.ini'), false, '不安全路径不回显');
  assert.equal(unsafeBlob.includes('secret.txt'), false);

  // 同目录内的正常相对路径（子目录）仍可通过。
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'ok.md'), 'ok');
  const nested = await checkExpectedArtifacts(
    { tasks: [completedTask({ expectedOutput: ['sub/ok.md'], artifacts: ['sub/ok.md'] })] },
    { cwd: dir },
  );
  assert.equal(nested.checked, 1);
  assert.equal(nested.checks.length, 0);

  // 符号链接逃逸（平台允许创建软链时验证）。
  const linkPath = path.join(dir, 'escape.md');
  let linked = true;
  try {
    fs.symlinkSync(path.join(outside, 'secret.txt'), linkPath, 'file');
  } catch {
    linked = false;
  }
  if (linked) {
    const linkGraph = {
      tasks: [completedTask({ expectedOutput: ['escape.md'], artifacts: ['escape.md'] })],
    };
    const escaped = await checkExpectedArtifacts(linkGraph, { cwd: dir });
    assert.equal(escaped.checks.length, 1);
    assert.equal(escaped.checks[0].id, 'expected_file_unsafe');
    assert.equal(escaped.checks[0].params.reason, 'outside_cwd');
    assert.equal(JSON.stringify(escaped).includes(outside), false);
  }

  // 默认检查的目录/超限/错误文本都不泄露宿主路径。
  fs.mkdirSync(path.join(dir, 'dir.md'));
  fs.writeFileSync(path.join(dir, 'big.md'), '1234567890');
  const defaultChecks = await checkExpectedArtifacts(
    {
      tasks: [
        completedTask({
          expectedOutput: ['dir.md', 'big.md', 'missing.md'],
          artifacts: ['dir.md', 'big.md', 'missing.md'],
        }),
      ],
    },
    { cwd: dir, maxBytes: 5 },
  );
  assert.deepEqual(defaultChecks.checks.map((check) => check.params.reason || 'missing').sort(), [
    'missing',
    'not_file',
    'too_large',
  ]);
  const defaultBlob = JSON.stringify(defaultChecks);
  assert.equal(defaultBlob.includes(dir), false);
  assert.equal(defaultBlob.includes('EACCES'), false);
});

test('A-03 文件检查有界：inspect 超时与整体时限都会返回安全失败', async (t) => {
  const dir = tempDir(t);
  const graph = { tasks: [completedTask({ expectedOutput: ['slow.md'], artifacts: ['slow.md'] })] };
  const started = Date.now();
  const timed = await checkExpectedArtifacts(graph, {
    cwd: dir,
    timeoutMs: 20,
    maxDurationMs: 500,
    inspect: () => new Promise(() => {}),
  });
  assert.ok(Date.now() - started < 1000, '超时必须及时返回');
  assert.equal(timed.checks.length, 1);
  assert.equal(timed.checks[0].id, 'expected_file_unreadable');
  assert.equal(timed.checks[0].params.reason, 'timeout');

  // maxDurationMs 边界：多文件串行也必须在总 deadline 附近返回，不会逐个卡住。
  const many = {
    tasks: [
      completedTask({
        expectedOutput: Array.from({ length: 6 }, (_, i) => `slow-${i}.md`),
        artifacts: Array.from({ length: 6 }, (_, i) => `slow-${i}.md`),
      }),
    ],
  };
  const startedMany = Date.now();
  const bounded = await checkExpectedArtifacts(many, {
    cwd: dir,
    timeoutMs: 50,
    maxDurationMs: 80,
    inspect: () => new Promise(() => {}),
  });
  const elapsed = Date.now() - startedMany;
  assert.ok(elapsed < 1000, `整体时限应约束全部文件检查（实际 ${elapsed}ms）`);
  assert.ok(bounded.checked <= 6);
  assert.ok(bounded.checks.length >= 1);
  assert.ok(bounded.checks.some((check) => check.params.reason === 'timeout'));
});

test('A-03 分离：规则错误不能被正向模型评审覆盖，模型评审负面也不改规则通过', async (t) => {
  const dir = tempDir(t);
  const missingFileGraph = {
    tasks: [completedTask({ expectedOutput: ['gone.md'], artifacts: ['gone.md'] })],
  };
  const checks = await checkExpectedArtifacts(missingFileGraph, { cwd: dir });
  const defective = assessQuality(missingFileGraph, {
    artifactChecks: checks,
    citations: [{ id: 'M9', valid: false, reason: '没有这个材料编号' }],
    modelReview: { coversRequest: true, contradictions: [], actionable: '看起来不错', notes: '' },
  });
  assert.equal(defective.verdict, VERDICT.DEFECTIVE);
  assert.ok(defective.ruleChecks.checks.some((check) => check.id === 'expected_file_missing'));
  assert.ok(defective.ruleChecks.checks.some((check) => check.id === 'invalid_citations'));
  assert.equal(defective.modelReview.coversRequest, true, '模型意见原样保留，但不改 verdict');

  const goodGraph = { tasks: [completedTask()] };
  const stillOk = assessQuality(goodGraph, {
    modelReview: { coversRequest: false, contradictions: ['自相矛盾'], actionable: '重写', notes: '备注' },
  });
  assert.equal(stillOk.verdict, VERDICT.OK, '模型评审失败不能反向判失败');
  assert.deepEqual(stillOk.modelReview.contradictions, ['自相矛盾']);

  const noModel = assessQuality(goodGraph, { modelReview: null });
  assert.equal(noModel.verdict, VERDICT.OK);
  assert.equal(noModel.modelReview, null, '模型评审缺失不补默认通过/失败');
  assert.equal(parseQualityReview('不是 JSON'), null, '模型评审解析失败仍只是无附加信息，不影响规则 verdict');
});

test('A-03 持久化：sanitizeQuality 保留 ruleChecks 与真实 modelReview 字段并脱敏截断', () => {
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz123456';
  const sanitized = sanitizeQuality({
    verdict: 'attention',
    reasons: [`原因 ${secret}`],
    reasonItems: [{ id: 'unreviewed_review', taskId: 't1', params: { taskId: 't1', raw: `原始 ${secret}` } }],
    summary: `总结 ${secret} ${'长'.repeat(400)}`,
    ruleChecks: {
      checks: [
        {
          id: 'missing_expected',
          level: 'error',
          detail: `详细 ${secret} ${'细'.repeat(500)}`,
          taskId: 't1',
          params: { taskId: 't1', files: ['a.md'], raw: `参数 ${secret}` },
        },
      ],
      errors: 1,
      warnings: 2,
    },
    modelReview: {
      score: 72,
      verdict: '需要留意',
      coversRequest: false,
      contradictions: [`矛盾 ${secret}`],
      actionable: `建议 ${secret}`,
      notes: `观察 ${secret} ${'注'.repeat(700)}`,
    },
  });
  assert.equal(sanitized.verdict, 'attention');
  assert.equal(sanitized.modelReview.score, 72);
  assert.equal(sanitized.modelReview.verdict, '需要留意');
  assert.equal(sanitized.modelReview.coversRequest, false);
  assert.equal(sanitized.modelReview.contradictions.length, 1);
  assert.ok(sanitized.modelReview.actionable.length > 0);
  assert.ok(sanitized.modelReview.notes.length <= 600);
  assert.equal(sanitized.ruleChecks.errors, 1);
  assert.equal(sanitized.ruleChecks.warnings, 2);
  assert.equal(sanitized.ruleChecks.checks.length, 1);
  assert.equal(sanitized.ruleChecks.checks[0].id, 'missing_expected');
  assert.ok(sanitized.ruleChecks.checks[0].detail.length <= 400);
  assert.ok(sanitized.summary.length <= 300);
  const blob = JSON.stringify(sanitized);
  assert.equal(blob.includes(secret), false, '质量报告的所有字符串都要脱敏');
  assert.match(blob, /\[已隐藏/);

  const pub = publicRun({
    id: 'run_qsec1',
    prompt: 'x',
    state: 'COMPLETED',
    harnessIds: ['a'],
    steps: [],
    quality: {
      verdict: 'defective',
      reasons: [`原因 ${secret}`],
      modelReview: { notes: `备注 ${secret}`, contradictions: [`矛盾 ${secret}`] },
    },
  });
  assert.equal(JSON.stringify(pub.quality).includes(secret), false, 'publicRun 直接投影也脱敏');
  assert.match(pub.quality.modelReview.notes, /\[已隐藏/);
});

test('A-03 兼容：旧 quality（仅 score/verdict）与空记录仍可读取', () => {
  const legacy = sanitizeQuality({
    verdict: 'defective',
    reasons: ['缺少测试覆盖'],
    modelReview: { verdict: '需要留意', score: 72 },
  });
  assert.equal(legacy.verdict, 'defective');
  assert.deepEqual(legacy.reasons, ['缺少测试覆盖']);
  assert.equal(legacy.ruleChecks, null);
  assert.equal(legacy.summary, '');
  assert.deepEqual(legacy.modelReview, {
    score: 72,
    verdict: '需要留意',
    coversRequest: null,
    contradictions: [],
    actionable: '',
    notes: '',
  });
  assert.equal(sanitizeQuality(null), null);
  const noModel = sanitizeQuality({ verdict: 'ok', reasons: [] });
  assert.equal(noModel.modelReview, null);
  // 非法 verdict 仍回落 attention（旧行为）。
  assert.equal(sanitizeQuality({ verdict: 'weird' }).verdict, 'attention');

  // 模型评审缺 coversRequest 时保留未知 null，不误报「不覆盖」。
  const unknownCover = parseQualityReview('{"contradictions":["x"],"notes":"n"}');
  assert.equal(unknownCover.coversRequest, null);
  assert.equal(parseQualityReview('{"coversRequest":false}').coversRequest, false);
  assert.equal(parseQualityReview('{"coversRequest":true}').coversRequest, true);

  // 规则计数缺失/为 null 时保留未知，不伪造成 0。
  const unknownCounts = sanitizeQuality({
    verdict: 'ok',
    ruleChecks: { checks: [], errors: null, warnings: null },
  });
  assert.equal(unknownCounts.ruleChecks.errors, null);
  assert.equal(unknownCounts.ruleChecks.warnings, null);
  const missingCounts = sanitizeQuality({ verdict: 'ok', ruleChecks: { checks: [] } });
  assert.equal(missingCounts.ruleChecks.errors, null);
  assert.equal(missingCounts.ruleChecks.warnings, null);
});

test('A-03 读写路径：Store 落盘重读、检查点与 publicRun 保留质量明细', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'runs.json');
  const store = new Store(file);
  const run = store.createRun({ prompt: '检查质量', mode: 'lead', cwd: dir, harnessIds: ['a'] });
  const quality = {
    verdict: 'defective',
    reasons: ['任务 t1 声明的产出文件不存在：a.md'],
    reasonItems: [{ id: 'expected_file_missing', taskId: 't1', params: { taskId: 't1', file: 'a.md' } }],
    summary: '发现 1 个必须处理的问题',
    ruleChecks: {
      checks: [
        {
          id: 'expected_file_missing',
          level: 'error',
          detail: '任务 t1 声明的产出文件不存在：a.md',
          taskId: 't1',
          params: { taskId: 't1', file: 'a.md' },
        },
      ],
      errors: 1,
      warnings: 0,
    },
    modelReview: {
      score: null,
      verdict: '',
      coversRequest: false,
      contradictions: ['结论前后矛盾'],
      actionable: '补齐文件',
      notes: '人工核对',
    },
  };
  store.updateRun(run.id, { quality });
  store.persist();
  const reloaded = new Store(file).get(run.id);
  assert.equal(reloaded.quality.ruleChecks.checks[0].id, 'expected_file_missing');
  assert.equal(reloaded.quality.modelReview.coversRequest, false);
  assert.deepEqual(reloaded.quality.modelReview.contradictions, ['结论前后矛盾']);
  assert.equal(reloaded.quality.modelReview.actionable, '补齐文件');
  assert.equal(reloaded.quality.summary, '发现 1 个必须处理的问题');

  const pub = publicRun(reloaded);
  assert.equal(pub.quality.modelReview.notes, '人工核对');
  assert.equal(pub.quality.ruleChecks.errors, 1);

  const checkpoint = buildCheckpoint(reloaded, { tasks: [], progress: null });
  assert.equal(checkpoint.quality.modelReview.actionable, '补齐文件');
  assert.equal(checkpoint.quality.ruleChecks.checks[0].id, 'expected_file_missing');
});

test('A-03 恢复：检查点里的 quality 会回灌，已有新结果不被覆盖，旧检查点兼容', async (t) => {
  const dir = tempDir(t);
  const store = new Store(path.join(dir, 'sessions.json'));
  const checkpoints = new CheckpointStore(path.join(dir, 'checkpoints'));
  let seenQuality = null;
  const orchestrator = {
    store,
    isRunning: () => false,
    resumeRun: async (parentRunId) => {
      seenQuality = store.get(parentRunId)?.quality || null;
      return { id: 'run_child0001', state: 'RUNNING' };
    },
  };
  const recovery = new RecoveryManager({ store, orchestrator, checkpoints });

  const run = store.createRun({ prompt: 'x', mode: 'lead', cwd: dir, harnessIds: ['a'] });
  const quality = {
    verdict: 'defective',
    reasons: ['任务 a 声明的产出文件不存在：a.md'],
    reasonItems: [{ id: 'expected_file_missing', taskId: 'a', params: { taskId: 'a', file: 'a.md' } }],
    ruleChecks: {
      checks: [
        {
          id: 'expected_file_missing',
          level: 'error',
          detail: '任务 a 声明的产出文件不存在：a.md',
          taskId: 'a',
          params: { taskId: 'a', file: 'a.md' },
        },
      ],
      errors: 1,
      warnings: 0,
    },
    modelReview: {
      score: null,
      verdict: '',
      coversRequest: false,
      contradictions: ['矛盾'],
      actionable: '补齐文件',
      notes: '人工核对',
    },
  };
  checkpoints.write(
    { ...store.get(run.id), quality },
    { tasks: [task('a', 'COMPLETED'), task('b', 'PENDING')] },
  );
  const result = await recovery.recover(run.id, { reason: '测试' });
  assert.equal(result.ok, true);
  assert.ok(store.get(run.id).quality, '父运行记录恢复后 quality 不应恒为 null');
  assert.equal(store.get(run.id).quality.modelReview.actionable, '补齐文件');
  assert.equal(store.get(run.id).quality.ruleChecks.checks[0].id, 'expected_file_missing');
  assert.equal(seenQuality?.modelReview?.actionable, '补齐文件', '续跑前回灌的 quality 已可见');

  // 运行记录已有更新结果时，旧检查点不覆盖新结果。
  const kept = store.createRun({ prompt: 'y', mode: 'lead', cwd: dir, harnessIds: ['a'] });
  store.updateRun(kept.id, { quality: { verdict: 'ok', reasons: [] } });
  checkpoints.write(
    { ...store.get(kept.id), quality: { verdict: 'defective', reasons: ['旧结果'] } },
    { tasks: [task('a', 'COMPLETED'), task('b', 'PENDING')] },
  );
  await recovery.recover(kept.id);
  assert.equal(store.get(kept.id).quality.verdict, 'ok');

  // 旧检查点没有 quality 字段时保持兼容（仍为 null，不报错）。
  const legacy = store.createRun({ prompt: 'z', mode: 'lead', cwd: dir, harnessIds: ['a'] });
  checkpoints.write(legacy, { tasks: [task('a', 'COMPLETED'), task('b', 'PENDING')] });
  const oldResult = await recovery.recover(legacy.id);
  assert.equal(oldResult.ok, true);
  assert.equal(store.get(legacy.id).quality, null);
});

test('Low 复核历史字节上限：32 任务大量长复核仍低于 2MB 检查点上限且保留最新状态', (t) => {
  const dir = tempDir(t);
  const long = '很'.repeat(600);
  const reviews = Array.from({ length: 12 }, (_, revision) => ({
    revision,
    status: revision === 11 ? 'REQUEST_CHANGES' : 'REQUEST_CHANGES',
    executorId: 'a',
    reviewerId: 'b',
    independenceOk: true,
    reason: long,
    issues: Array.from({ length: 8 }, (_, j) => ({
      id: `issue-${j + 1}`,
      severity: 'high',
      description: `${long}${j}`,
      evidence: [long, long],
      suggestion: long,
    })),
    criteria: Array.from({ length: 8 }, () => ({ name: long, status: 'FAIL', reason: long })),
    summary: long,
    unverified: Array.from({ length: 6 }, () => long),
    raw: long,
    outputDigest: long,
  }));
  const tasks = Array.from({ length: 32 }, (_, index) => ({
    id: `t${index}`,
    title: `任务 ${index}`,
    status: 'FAILED',
    reviews,
  }));
  const snapshot = { tasks, progress: null };
  const run = { id: 'run_big00001', prompt: 'x', cwd: dir, mode: 'lead', harnessIds: ['a'] };
  const checkpoint = buildCheckpoint(run, snapshot);
  const bytes = Buffer.byteLength(JSON.stringify(checkpoint), 'utf8');
  assert.ok(bytes < 2 * 1024 * 1024, `检查点体积 ${bytes} 必须低于 2MB`);
  assert.equal(checkpoint.tasks.length, 32);
  for (const task of checkpoint.tasks) {
    assert.ok(task.reviews.length >= 1, '最新复核记录必须保留');
    const latest = task.reviews.at(-1);
    assert.equal(latest.revision, 11);
    assert.equal(latest.status, 'REQUEST_CHANGES');
  }
  assert.ok(
    checkpoint.tasks.some((task) => task.reviews.length < 12),
    '旧版本可被裁剪以守住字节预算',
  );
  const checkpoints = new CheckpointStore(path.join(dir, 'checkpoints'));
  assert.ok(checkpoints.write(run, snapshot));
  assert.notEqual(checkpoints.read(run.id), null, '写出的检查点必须能被读回（不被 2MB 拒绝）');
});

test('A-03 UI 辅助：状态标签、模型评审明细中英文与旧记录兼容', () => {
  const previous = globalThis.document;
  globalThis.document = { documentElement: {} };
  try {
    setLocale('zh');
    const run = {
      quality: {
        verdict: 'ok',
        reasons: [],
        modelReview: {
          score: null,
          verdict: '',
          coversRequest: true,
          contradictions: [],
          actionable: '保持现状',
          notes: '已核对',
        },
      },
      graph: { tasks: [{ id: 't1', reviews: [{ status: 'PASS', independenceOk: true }] }] },
    };
    assert.deepEqual(
      qualityStatusItems(run).map((item) => item.label),
      ['已通过确定性检查', '已通过独立复核'],
    );
    assert.equal(qualityModelReviewHeadline(run.quality.modelReview), '模型评审：已提供评审意见');
    assert.deepEqual(qualityModelReviewDetails(run.quality.modelReview), [
      '覆盖用户要求：是',
      '可执行建议：保持现状',
      '其他观察：已核对',
    ]);

    const unreviewed = {
      quality: { verdict: 'defective', reasons: [], modelReview: null },
      graph: {
        tasks: [{ id: 't1', reviews: [{ status: 'UNREVIEWED' }], needsHuman: true }],
      },
    };
    assert.deepEqual(
      qualityStatusItems(unreviewed).map((item) => item.label),
      ['存在待处理问题', '未完成复核'],
    );
    assert.equal(
      qualityModelReviewHeadline(unreviewed.quality.modelReview),
      '模型评审：未做（结论只由规则决定）',
    );

    // 旧记录/伪造记录缺 independenceOk：不能显示「已通过独立复核」。
    for (const review of [
      { status: 'PASS' },
      { status: 'PASS', independenceOk: false },
      { status: 'PASS', independenceOk: 'yes' },
    ]) {
      const labels = qualityStatusItems({
        quality: { verdict: 'ok', reasons: [], modelReview: null },
        graph: { tasks: [{ id: 't1', reviews: [review] }] },
      }).map((item) => item.label);
      assert.equal(labels.includes('已通过独立复核'), false);
      assert.ok(labels.includes('部分未验证'), `${JSON.stringify(review)} 按未验证显示`);
    }

    const attention = {
      quality: { verdict: 'attention', reasons: ['有 1 处需要留意'], modelReview: null },
      graph: { tasks: [] },
    };
    assert.deepEqual(
      qualityStatusItems(attention).map((item) => item.label),
      ['部分未验证'],
    );

    setLocale('en');
    const enStatus = qualityStatusItems({
      quality: { verdict: 'defective', reasons: [], modelReview: null },
      graph: { tasks: [{ id: 't1', reviews: [{ status: 'PASS', independenceOk: true }] }] },
    }).map((item) => item.label);
    assert.deepEqual(enStatus, ['Issues to address', 'Independent review passed']);
    assert.equal(/[\u4e00-\u9fff]/.test(enStatus.join(' ')), false);
    const enDetails = qualityModelReviewDetails({
      coversRequest: false,
      contradictions: ['a'],
      actionable: 'fix',
      notes: 'note',
    });
    assert.equal(/[\u4e00-\u9fff]/.test(enDetails.join(' ')), false);
    assert.ok(enDetails.some((line) => line.includes('Covers user request: no')));
    const lines = qualityReasonLines({
      verdict: 'defective',
      reasons: ['中文旧理由'],
      reasonItems: [
        { id: 'dependency_unsatisfied', taskId: 't1', params: { taskId: 't1', deps: ['a (FAILED)'] } },
        {
          id: 'expected_file_unreadable',
          taskId: 't1',
          params: { taskId: 't1', file: 'a.md', reason: '无法读取' },
        },
        { id: 'invalid_citations', params: { count: 1, refs: ['M9'] } },
      ],
    });
    assert.equal(/[\u4e00-\u9fff]/.test(lines.join(' ')), false);
    assert.ok(lines.some((line) => line.includes('a (FAILED)')));
    assert.ok(lines.some((line) => line.includes('unreadable')));
    assert.ok(lines.some((line) => line.includes('M9')));
  } finally {
    setLocale('zh');
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});
