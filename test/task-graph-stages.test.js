/**
 * 任务图四个「阶段模块」的单元测试。
 *
 * 调度集成在 task-graph.test.js 里；这里只钉纯函数部分，因为它们的错法更隐蔽：
 * 不是抛错，而是**安静地给出一个看起来合理的错答案**——
 * 比如把「没测过」当成「不支持」、把「审查没跑成」当成「审查通过」、
 * 把「没追踪到」当成「没有产出」。每一条都要有一个用例守着。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  attachProvenance,
  classifyArtifacts,
  collectRecentArtifacts,
  diffTree,
  provenanceOf,
  snapshotTree,
  trackArtifacts,
} from '../src/task-graph/artifacts.js';
import { backoffMs, classifyFailure } from '../src/task-graph/errors.js';
import {
  REVIEW_STATUS,
  buildReviewPrompt,
  isApproved,
  needsRevision,
  parseReview,
  pickReviewer,
} from '../src/task-graph/review.js';
import {
  CHECK_LEVEL,
  VERDICT,
  assessQuality,
  buildQualityPrompt,
  parseQualityReview,
  runRuleChecks,
} from '../src/task-graph/quality.js';

function tempDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'icolink-stage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

/* ── artifacts：快照与来源 ──────────────────────────────── */

test('O-212 快照：能看到文件，也认得出新增与修改', async (t) => {
  const dir = tempDir(t);
  writeFileSync(path.join(dir, 'a.txt'), 'one');
  const before = await snapshotTree(dir);

  writeFileSync(path.join(dir, 'b.txt'), 'two');
  writeFileSync(path.join(dir, 'a.txt'), 'one-changed');
  const after = await snapshotTree(dir);

  const diff = diffTree(before, after);
  assert.deepEqual(diff.added, ['b.txt']);
  assert.deepEqual(diff.modified, ['a.txt']);
  assert.deepEqual(diff.removed, []);
});

test('O-212 快照：读不到的目录是「没追踪到」，不是「目录是空的」', async () => {
  const snapshot = await snapshotTree(path.join(os.tmpdir(), 'icolink-not-exist-xyz'));
  assert.equal(snapshot.tracked, false);
  assert.equal(snapshot.files.size, 0);
});

test('O-212 快照：不跟符号链接，也不会被它带出目录', async (t) => {
  const dir = tempDir(t);
  const outside = tempDir(t);
  writeFileSync(path.join(outside, 'secret.txt'), 'x');
  try {
    // Windows 上普通符号链接要权限，建不出来就跳过——这条在 POSIX 上才真跑。
    const { symlinkSync } = await import('node:fs');
    symlinkSync(outside, path.join(dir, 'link'), 'dir');
  } catch {
    t.skip('当前环境不允许创建目录链接');
    return;
  }
  const snapshot = await snapshotTree(dir);
  assert.equal(snapshot.tracked, true);
  assert.deepEqual([...snapshot.files.keys()], [], '链接里的内容不该被算进本目录');
});

test('O-212 时间过滤：只收起点之后写过的文件', async (t) => {
  const dir = tempDir(t);
  writeFileSync(path.join(dir, 'old.txt'), '旧');
  // 把旧文件的时间戳压到「很久以前」，避免文件系统精度把它算进来。
  const { utimesSync } = await import('node:fs');
  const past = Date.now() / 1000 - 120;
  utimesSync(path.join(dir, 'old.txt'), past, past);

  const since = Date.now() - 1000;
  writeFileSync(path.join(dir, 'new.txt'), '新');
  const picked = await collectRecentArtifacts(dir, since);
  assert.equal(picked.tracked, true);
  assert.deepEqual(picked.artifacts, ['new.txt']);
});

test('O-212 追踪：失败也要交回已落盘的中间成果', async (t) => {
  const dir = tempDir(t);
  let thrown = null;
  try {
    await trackArtifacts(dir, async () => {
      writeFileSync(path.join(dir, 'half.md'), '写了一半');
      throw new Error('执行超时');
    });
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, '错误必须继续往上抛');
  assert.deepEqual(thrown.artifacts.artifacts, ['half.md'], '中间成果不能随异常一起丢掉');
});

test('O-212 来源：记录生成者与生成时间，追踪失败时不冒充「没有产出」', () => {
  const task = { artifacts: ['a.md'] };
  attachProvenance(task, {
    harnessId: 'codex',
    files: ['a.md'],
    tracked: true,
    startedAt: '2026-12-07T00:00:00Z',
    endedAt: '2026-12-07T00:01:00Z',
  });
  assert.equal(task.provenance.harnessId, 'codex');
  assert.equal(task.provenance.artifacts[0].by, 'codex');
  assert.equal(task.provenance.artifacts[0].at, '2026-12-07T00:01:00Z');
  assert.deepEqual(provenanceOf(task).files, ['a.md']);
  assert.equal(provenanceOf(task).known, true);

  const untracked = { artifacts: [] };
  attachProvenance(untracked, { harnessId: 'x', files: [], tracked: false });
  assert.equal(provenanceOf(untracked).known, false, 'known=false 表示没追踪到，不是没产出');
});

/* ── errors：失败分类 ──────────────────────────────────── */

test('O-206 分类：瞬时故障可重试', () => {
  for (const [text, kind] of [
    ['request timeout after 30s', 'timeout'],
    ['429 Too Many Requests', 'rate_limit'],
    ['Quota exceeded for quota metric Generate Content requests per minute', 'rate_limit'],
    ['ECONNRESET', 'network'],
    ['进程崩溃', 'crash'],
    ['没有产出', 'empty_output'],
  ]) {
    const info = classifyFailure({ error: text });
    assert.equal(info.retryable, true, `${text} 应当可重试`);
    assert.equal(info.kind, kind);
  }
});

test('O-206 分类：永久故障不重试，且给出可执行的说明', () => {
  const missing = classifyFailure({ error: 'spawn my-agent ENOENT' });
  assert.equal(missing.retryable, false);
  assert.match(missing.reason, /找不到可执行命令/);

  const auth = classifyFailure({ error: 'HTTP 401 Unauthorized' });
  assert.equal(auth.retryable, false);
  assert.match(auth.reason, /鉴权/);
});

test('O-206 分类：凭据报错的几种真实写法都归到鉴权', () => {
  // 第一条是 dsh 在 key 不对时原样吐出来的报文：`Invalid token`。
  // 旧规则只认 `invalid api key`，这条会被判成 unknown——验收时就这么漏了。
  for (const text of [
    'dsh: AUTH: {"error":{"code":"","message":"Invalid token (request id: 20261207)","type":"new_api_error"}}',
    'Your api key is invalid',
    'HTTP 403 Forbidden',
    '登录已过期，请重新登录',
  ]) {
    const info = classifyFailure({ error: text });
    assert.equal(info.kind, 'auth', text);
    assert.equal(info.retryable, false, text);
    assert.match(info.reason, /鉴权/);
  }
});

test('O-206 分类：报错在 output 里时也要认得出来（执行器的 error 只有「进程退出码 N」）', () => {
  const auth = classifyFailure({
    error: '进程退出码 1',
    output: 'dsh: AUTH: {"error":{"message":"Invalid token","type":"new_api_error"}}\n',
  });
  assert.equal(auth.kind, 'auth', '只看 error 会把它判成 crash，从而误重试');
  assert.equal(auth.retryable, false);

  // 没有任何可识别文本时，普通的非零退出不该被当成「崩溃可重试」。
  const plain = classifyFailure({ error: '进程退出码 1', output: '' });
  assert.equal(plain.kind, 'unknown');
  assert.equal(plain.retryable, false);
});

test('O-206 分类：长正文里的「429 / quota」是讨论，不能压过真实错误', () => {
  // 失败任务是「写一份限流方案」，输出里自然会出现这些词。真实原因只是退出码。
  const prose = `${'这是一份关于限流的说明，正文很长。'.repeat(80)}\n客户端应在 429 时退避；quota exceeded 表示配额用尽。`;
  const info = classifyFailure({ error: '进程退出码 1', output: prose });
  assert.equal(info.kind, 'unknown', '长输出不参与判定，宁可 unknown');
  assert.equal(info.retryable, false);

  // 有 stderr 时以 stderr 为准，长正文再像也不影响。
  const real = classifyFailure({
    error: '进程退出码 1',
    stderr: 'HTTP 429 Too Many Requests',
    output: prose,
  });
  assert.equal(real.kind, 'rate_limit');
  assert.equal(real.retryable, true);
});

test('O-206 分类：余额不足不是限流，重试没有意义', () => {
  for (const text of [
    'HTTP 402 Payment Required',
    'insufficient balance',
    '账户余额不足，请充值',
    '额度不足',
    'insufficient_quota',
  ]) {
    const info = classifyFailure({ error: text });
    assert.equal(info.kind, 'billing', text);
    assert.equal(info.retryable, false, `${text} 不该重试`);
    assert.match(info.reason, /额度|余额/);
  }
});

test('O-206 分类：上下文超限与模型不存在给出可操作的说明', () => {
  const ctx = classifyFailure({ error: 'context length exceeded: 200000 > 128000' });
  assert.equal(ctx.kind, 'context');
  assert.equal(ctx.retryable, false);
  assert.match(ctx.reason, /上下文/);

  const model = classifyFailure({ error: 'model not found: gpt-9' });
  assert.equal(model.kind, 'model');
  assert.match(model.reason, /模型名/);
});

test('O-206 分类：永久故障优先于瞬时故障', () => {
  // 混合文本：既有「超时」又说明是权限问题。真正该修的是权限。
  const info = classifyFailure({ error: 'permission denied after timeout' });
  assert.equal(info.retryable, false);
  assert.equal(info.kind, 'permission');
});

test('O-206 分类：取消不是失败，绝不重试', () => {
  assert.equal(classifyFailure({ status: 'cancelled' }).retryable, false);
  assert.equal(classifyFailure({ cancelled: true }).retryable, false);
});

test('O-206 分类：不认识的错误默认不重试', () => {
  const info = classifyFailure({ error: 'something odd happened' });
  assert.equal(info.retryable, false);
  assert.equal(info.kind, 'unknown');
});

test('O-206 退避：指数增长但有封顶', () => {
  assert.equal(backoffMs(0), 1000);
  assert.equal(backoffMs(1), 2000);
  assert.equal(backoffMs(2), 4000);
  assert.equal(backoffMs(9), 8000, '不能无限退避');
});

/* ── review：审查 ──────────────────────────────────────── */

test('O-207 审查请求：只给必要证据，不给全部上下文', () => {
  const prompt = buildReviewPrompt({
    description: '写一份报告',
    expectedOutput: ['report.md'],
    artifacts: ['report.md'],
    output: '报告正文',
    // 这个字段是执行者的私有上下文，审查者不该看到。
    privateNotes: '这是我的草稿思路',
  });
  assert.match(prompt, /写一份报告/);
  assert.match(prompt, /report\.md/);
  assert.match(prompt, /报告正文/);
  assert.doesNotMatch(prompt, /草稿思路/, '无关上下文不能进审查请求');
});

test('O-207 解析：三种结论都认', () => {
  assert.equal(parseReview('{"status":"PASS","issues":[]}').status, REVIEW_STATUS.PASS);
  assert.equal(parseReview('{"status":"REQUEST_CHANGES","issues":[]}').status, REVIEW_STATUS.REQUEST_CHANGES);
  assert.equal(parseReview('{"status":"REJECT","issues":[]}').status, REVIEW_STATUS.REJECT);
});

test('O-207 解析：解析不了就是「未审查」，绝不冒充通过', () => {
  for (const raw of ['', '我觉得还行', '{"status":"LOOKS_GOOD"}']) {
    const result = parseReview(raw);
    assert.equal(result.ok, false, `${raw} 不该被当成合法结论`);
    assert.equal(result.status, REVIEW_STATUS.UNREVIEWED);
    assert.equal(isApproved(result.status), false, '未审查不能算通过');
  }
});

test('O-207 解析：PASS 却带 high 级问题时按需要修改处理', () => {
  const result = parseReview(
    JSON.stringify({
      status: 'PASS',
      issues: [{ severity: 'high', description: '缺少关键论证' }],
    }),
  );
  assert.equal(result.status, REVIEW_STATUS.REQUEST_CHANGES);
  assert.ok(result.problems.length, '这种自相矛盾要说出来');
});

test('O-207 解析：严重程度不认识时保守按 high 阻断，不丢问题', () => {
  const result = parseReview(
    JSON.stringify({
      status: 'REQUEST_CHANGES',
      issues: [{ severity: 'catastrophic', description: '有问题' }],
    }),
  );
  assert.equal(result.issues[0].severity, 'high');
  const passWithUnknownSeverity = parseReview(
    JSON.stringify({
      status: 'PASS',
      issues: [{ severity: 'critical', description: '未知但严重' }],
    }),
  );
  assert.equal(passWithUnknownSeverity.status, REVIEW_STATUS.REQUEST_CHANGES);
});

test('O-207 判定：只有 PASS 算通过，需要修改才触发修订', () => {
  assert.equal(needsRevision(REVIEW_STATUS.REQUEST_CHANGES), true);
  assert.equal(needsRevision(REVIEW_STATUS.PASS), false);
  assert.equal(isApproved(REVIEW_STATUS.UNREVIEWED), false);
});

test('O-207 选人：优先不是执行者本人；只有一个人时不硬凑', () => {
  const candidates = [{ id: 'a' }, { id: 'b' }];
  assert.equal(pickReviewer({}, candidates, 'a'), 'b');
  assert.equal(pickReviewer({}, [{ id: 'a' }], 'a'), null, '自己审自己不算复核');
  assert.equal(pickReviewer({ reviewer: 'a' }, candidates, 'b'), 'a', '指定的审查者优先');
});

/* ── quality：质量评估 ─────────────────────────────────── */

function graph(tasks) {
  return { tasks };
}

test('O-208 规则：声明要产出的文件没出现，报 error 并点名', () => {
  const { checks } = runRuleChecks(
    graph([
      {
        id: 'a',
        status: 'COMPLETED',
        expectedOutput: ['report.md'],
        artifacts: [],
        output: '写了',
      },
    ]),
  );
  const hit = checks.find((check) => check.id === 'missing_expected');
  assert.ok(hit);
  assert.equal(hit.level, CHECK_LEVEL.ERROR);
  assert.match(hit.detail, /report\.md/);
});

test('O-208 规则：无扩展名的常见文件（Makefile / Dockerfile）仍按文件校验', () => {
  const { checks } = runRuleChecks(
    graph([
      {
        id: 'a',
        status: 'COMPLETED',
        expectedOutput: ['Makefile', 'Dockerfile'],
        artifacts: [],
        output: '写了',
      },
    ]),
  );
  const hit = checks.find((check) => check.id === 'missing_expected');
  assert.ok(hit, '这两个是真文件，缺了要报');
  assert.match(hit.detail, /Makefile/);
});

test('O-208 规则：产出文件带目录前缀也算命中', () => {
  const { checks } = runRuleChecks(
    graph([
      {
        id: 'a',
        status: 'COMPLETED',
        expectedOutput: ['report.md'],
        artifacts: ['out/report.md'],
        output: '写了',
      },
    ]),
  );
  assert.equal(checks.filter((check) => check.id === 'missing_expected').length, 0);
});

test('O-208 规则：expectedOutput 写的是结论时，不按文件校验（真实模型验收回归）', () => {
  const { checks } = runRuleChecks(
    graph([
      {
        id: 't1',
        status: 'COMPLETED',
        expectedOutput: ['文本回复：OK'],
        artifacts: [],
        output: 'OK',
      },
      {
        id: 't2',
        status: 'COMPLETED',
        expectedOutput: ['v1.2', '结论：可以上线'],
        artifacts: [],
        output: '可以上线',
      },
    ]),
  );
  assert.equal(
    checks.filter((check) => check.id === 'missing_expected').length,
    0,
    '结论不是文件，按文件校验必然误报——真实模型规划里就这么写',
  );
});

test('O-208 规则：两个任务输出开头完全相同，判为疑似重复', () => {
  const same = '这是一段足够长的开头用来判断两个任务是不是在说同一件事，我们需要超过三十个字符';
  const { checks } = runRuleChecks(
    graph([
      { id: 'a', status: 'COMPLETED', output: same, artifacts: [] },
      { id: 'b', status: 'COMPLETED', output: same, artifacts: [] },
    ]),
  );
  assert.ok(checks.some((check) => check.id === 'duplicate_output'));
});

test('O-208 规则：多个任务声明同一个产出文件会被指出来', () => {
  const { checks } = runRuleChecks(
    graph([
      {
        id: 'a',
        status: 'COMPLETED',
        expectedOutput: ['x.md'],
        artifacts: ['x.md'],
        output: 'A',
      },
      {
        id: 'b',
        status: 'COMPLETED',
        expectedOutput: ['x.md'],
        artifacts: ['x.md'],
        output: 'B',
      },
    ]),
  );
  assert.ok(checks.some((check) => check.id === 'shared_output'));
});

test('O-208 结论：有 error 就是 defective，只有 warn 才是 attention', () => {
  const bad = assessQuality(
    graph([
      {
        id: 'a',
        status: 'FAILED',
        output: '',
        artifacts: [],
      },
    ]),
  );
  assert.equal(bad.verdict, VERDICT.DEFECTIVE);

  const warn = assessQuality(
    graph([
      {
        id: 'a',
        status: 'COMPLETED',
        output: '有内容',
        artifacts: [],
        provenance: { tracked: false },
      },
    ]),
  );
  assert.equal(warn.verdict, VERDICT.ATTENTION);
});

test('O-208 关键约束：模型评审不参与结论', () => {
  // 规则全过，但模型评审说「不覆盖需求」——结论仍然是 ok。
  const clean = graph([
    {
      id: 'a',
      status: 'COMPLETED',
      output: '完整答案',
      artifacts: [],
    },
  ]);
  const withModel = assessQuality(clean, {
    modelReview: {
      coversRequest: false,
      contradictions: ['自相矛盾'],
      actionable: '',
      notes: '',
    },
  });
  assert.equal(withModel.verdict, VERDICT.OK, 'AI 自评分不能决定任务成败');
  assert.equal(withModel.modelReview.coversRequest, false, '但意见要原样带出去给人看');
});

test('O-208 关键约束：规则不过时，模型说好也救不回来', () => {
  const broken = graph([
    {
      id: 'a',
      status: 'COMPLETED',
      expectedOutput: ['r.md'],
      artifacts: [],
      output: 'x',
    },
  ]);
  const result = assessQuality(broken, { modelReview: { coversRequest: true, contradictions: [] } });
  assert.equal(result.verdict, VERDICT.DEFECTIVE);
});

test('O-208 评审解析：格式不对就当作没有，不影响结论', () => {
  assert.equal(parseQualityReview('不是 JSON'), null);
  const ok = parseQualityReview('{"coversRequest":true,"contradictions":[],"actionable":"可以直接用"}');
  assert.equal(ok.coversRequest, true);
});

test('O-208 评审请求：带上原始任务与各任务产物', () => {
  const prompt = buildQualityPrompt({
    prompt: '做一个网站',
    results: [{ id: 'a', title: '前端', output: '页面写好了' }],
  });
  assert.match(prompt, /做一个网站/);
  assert.match(prompt, /页面写好了/);
});

test('O-212 并发归因：同一文件被别的任务先认领时标 shared', () => {
  const claims = new Map();
  const first = classifyArtifacts(claims, 't1', ['out/a.md', 'out/b.md']);
  assert.deepEqual(first.owned, ['out/a.md', 'out/b.md']);
  assert.deepEqual(first.shared, []);

  // 第二个任务的窗口覆盖了同一批文件：不能把这些文件全算成它的产出。
  const second = classifyArtifacts(claims, 't2', ['out/a.md', 'out/c.md']);
  assert.deepEqual(second.owned, ['out/c.md']);
  assert.deepEqual(second.shared, [{ path: 'out/a.md', owner: 't1' }]);

  // 同一个任务重复上报不算共享。
  const again = classifyArtifacts(claims, 't1', ['out/a.md']);
  assert.deepEqual(again.shared, []);

  // 来源里要能看出哪份是共享的、原始认领者是谁。
  const task = { id: 't2' };
  const provenance = attachProvenance(task, {
    harnessId: 'b',
    files: ['out/a.md', 'out/c.md'],
    shared: second.shared,
    tracked: true,
  });
  assert.equal(provenance.sharedCount, 1);
  const sharedFile = provenance.artifacts.find((item) => item.path === 'out/a.md');
  assert.equal(sharedFile.shared, true);
  assert.equal(sharedFile.claimedBy, 't1');
  assert.equal(provenance.artifacts.find((item) => item.path === 'out/c.md').shared, false);
});

test('O-208 规则：Windows 反斜杠与正斜杠视为同一个文件（真机验收回归）', () => {
  const winPath = `tmp-exp${String.fromCharCode(92)}hello2.txt`;
  const { checks } = runRuleChecks(
    graph([
      {
        id: 'a',
        status: 'COMPLETED',
        expectedOutput: ['tmp-exp/hello2.txt'],
        artifacts: [winPath],
        output: '写了',
      },
    ]),
  );
  assert.equal(
    checks.filter((check) => check.id === 'missing_expected').length,
    0,
    '模型写正斜杠、Windows 记录反斜杠，不归一化就会误报缺文件',
  );
});
