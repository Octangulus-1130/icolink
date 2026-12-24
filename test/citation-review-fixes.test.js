/**
 * B-01/B-02 ECC 复审修复回归：装配、fail-closed 校验、取消竞态、
 * 单任务续跑/严格重试、只读续跑预演、外部来源协议、截断产物与提取材料指纹。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

import { createCore } from '../src/core.js';
import { Orchestrator } from '../src/orchestrator.js';
import { Store } from '../src/store.js';
import { assembleMaterials, summarizeMaterials } from '../src/materials.js';
import { resolveCitations } from '../src/citations.js';
import { resolveCitationsForRun, revalidateRunCitations } from '../src/citation-validation.js';
import { sanitizeSourceList, sanitizeProvenanceShape } from '../src/source-shape.js';
import { sanitizeMaterials } from '../src/store/sanitizers.js';
import { publicRun } from '../src/store/public-shape.js';

const OK_STEP = {
  state: 'COMPLETED',
  reason: 'ok',
  output: '好了',
  exitCode: 0,
  durationMs: 3,
  error: '',
  truncated: false,
  stdinMode: true,
};

function tempDir(t, prefix = 'icolink-review-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function tempStore(t) {
  const file = path.join(os.tmpdir(), `icolink-review-${randomUUID()}.json`);
  t.after(() => {
    try {
      fs.unlinkSync(file);
    } catch {
      /* 可能没落盘 */
    }
    try {
      fs.rmSync(`${file}.runs`, { recursive: true, force: true });
    } catch {
      /* 可能没建 */
    }
  });
  return new Store(file);
}

function shaOf(text) {
  return createHash('sha256').update(text).digest('hex');
}

function harness(id, name) {
  return { id, name, monogram: id.slice(0, 1), detected: true, timeoutMs: 60_000 };
}

function fakeConfig(harnesses, roots, extra = {}) {
  return {
    settings: {
      maxConcurrent: 2,
      defaultTimeoutMs: 60_000,
      workspaceRoots: roots,
      citationPolicy: 'warn',
      ...extra,
    },
    findHarness: (id) => harnesses.find((item) => item.id === id) || null,
    runtimeSecrets: () => ({}),
    capabilityProfiles: () => ({}),
  };
}

async function waitRun(store, id, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = store.get(id);
    if (run && ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(run.state)) return run;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('运行没有在预期时间内结束');
}

test('复审 Critical 1：createCore 正确装配 projectShares 与 artifacts，跨项目 imports 不再 409', async (t) => {
  const base = tempDir(t, 'icolink-corefix-');
  const alpha = path.join(base, 'alpha');
  const beta = path.join(base, 'beta');
  const dataDir = path.join(base, 'data');
  fs.mkdirSync(path.join(alpha, 'shared'), { recursive: true });
  fs.mkdirSync(beta, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(alpha, 'shared', 'report.md'), '# 报告');
  const core = createCore({
    configFile: path.join(dataDir, 'config.json'),
    sessionsFile: path.join(dataDir, 'sessions.json'),
    boardRoot: path.join(dataDir, 'board'),
    capabilitiesFile: path.join(dataDir, 'capabilities.json'),
  });
  t.after(async () => {
    try {
      await core.bridge?.close?.();
    } catch {
      /* 关闭失败不阻断清理 */
    }
  });

  assert.equal(core.orchestrator.projectShares, core.projectShares, 'projectShares 必须装配进编排层');
  assert.equal(core.orchestrator.artifacts, core.artifacts, 'artifacts 也不能在装配中丢失');

  core.config.settings.workspaceRoots = [alpha, beta];
  const fakeHarness = harness('a', '甲');
  core.config.findHarness = (id) => (id === 'a' ? fakeHarness : null);
  core.config.runtimeSecrets = () => ({});
  core.orchestrator.execute = async () => OK_STEP;

  const projectA = core.projects.create(
    { name: 'A 项目', cwd: alpha, allowedRoots: [alpha] },
    { globalRoots: [alpha, beta] },
  );
  const projectB = core.projects.create(
    { name: 'B 项目', cwd: beta, allowedRoots: [beta] },
    { globalRoots: [alpha, beta] },
  );
  assert.equal(projectA.ok, true, projectA.error);
  assert.equal(projectB.ok, true, projectB.error);
  const share = core.projectShares.create({
    fromProjectId: projectA.project.id,
    toProjectId: projectB.project.id,
    paths: ['shared/report.md'],
  });
  const started = await core.orchestrator.start({
    prompt: '用 A 的报告',
    harnessIds: ['a'],
    mode: 'broadcast',
    projectId: projectB.project.id,
    cwd: beta,
    imports: [share.id],
  });
  const done = await waitRun(core.store, started.id);
  assert.equal(done.state, 'COMPLETED');
  assert.equal(done.crossProject.length, 1);
  assert.equal(done.crossProject[0].shareId, share.id);
});

test('复审 Critical 2：缺失 cwd/空文件/超大文件/预算耗尽/读失败/超时均 fail-closed', async (t) => {
  const dir = tempDir(t);
  const note = path.join(dir, 'note.txt');
  const content = '材料内容';
  fs.writeFileSync(note, content);
  const empty = path.join(dir, 'empty.txt');
  fs.writeFileSync(empty, '');
  const big = path.join(dir, 'big.bin');
  const fd = fs.openSync(big, 'w');
  fs.ftruncateSync(fd, 17 * 1024 * 1024);
  fs.closeSync(fd);
  const out = path.join(dir, 'out.md');
  fs.writeFileSync(out, '产物内容');
  const sha = shaOf(content);

  const materialRun = (cwd, file = 'note.txt', status = 'text') => ({
    id: 'run_fail0001',
    cwd,
    materials: [
      {
        id: 'M1',
        name: 'note.txt',
        status,
        path: file,
        text: '缓存正文',
        sha256: sha,
        textSha256: sha,
        truncated: false,
      },
    ],
  });
  const artifactRun = (cwd, file = 'out.md') => ({
    id: 'run_fail0002',
    cwd,
    graph: { tasks: [{ id: 't1', status: 'COMPLETED', assignedHarness: 'a', artifacts: [file] }] },
  });

  // 缺失/不可用 cwd
  const noCwd = path.join(dir, 'missing-cwd');
  const noCwdMaterial = await resolveCitationsForRun({
    run: materialRun(noCwd),
    output: '[M1:1]',
  });
  assert.equal(noCwdMaterial[0].valid, false);
  assert.equal(noCwdMaterial[0].status, 'unverified');
  assert.match(noCwdMaterial[0].reason, /工作目录不可用/);
  assert.equal(noCwdMaterial[0].excerpt, '');
  assert.equal(JSON.stringify(noCwdMaterial).includes(noCwd), false);
  const noCwdArtifact = await resolveCitationsForRun({
    run: artifactRun(noCwd),
    output: '[artifact:out.md]',
  });
  assert.equal(noCwdArtifact[0].valid, false);
  assert.equal(noCwdArtifact[0].status, 'unverified');
  assert.match(noCwdArtifact[0].reason, /工作目录不可用/);
  assert.equal(JSON.stringify(noCwdArtifact).includes(noCwd), false);

  // 空文件
  const emptyMaterial = await resolveCitationsForRun({
    run: materialRun(dir, 'empty.txt'),
    output: '[M1:1]',
    cwd: dir,
  });
  assert.equal(emptyMaterial[0].valid, false);
  assert.equal(emptyMaterial[0].status, 'unverified');
  assert.match(emptyMaterial[0].reason, /文件为空/);
  const emptyArtifact = await resolveCitationsForRun({
    run: artifactRun(dir, 'empty.txt'),
    output: '[artifact:empty.txt]',
    cwd: dir,
  });
  assert.equal(emptyArtifact[0].valid, false);
  assert.equal(emptyArtifact[0].status, 'unverified');
  assert.match(emptyArtifact[0].reason, /文件为空/);

  // 超过 16 MB（稀疏文件，不做实际哈希读取）
  const bigMaterial = await resolveCitationsForRun({
    run: materialRun(dir, 'big.bin'),
    output: '[M1:1]',
    cwd: dir,
  });
  assert.equal(bigMaterial[0].valid, false);
  assert.equal(bigMaterial[0].status, 'unverified');
  assert.match(bigMaterial[0].reason, /超过指纹校验上限/);
  assert.equal(JSON.stringify(bigMaterial).includes(dir), false);
  assert.equal(bigMaterial[0].excerpt, '');

  // 哈希预算耗尽
  const noBudget = await resolveCitationsForRun({
    run: materialRun(dir),
    output: '[M1:1]',
    cwd: dir,
    maxTotalHashBytes: 1,
  });
  assert.equal(noBudget[0].valid, false);
  assert.equal(noBudget[0].status, 'unverified');
  assert.match(noBudget[0].reason, /预算不足/);

  // 读失败（hash 返回空 / 抛错）
  const readFail = await resolveCitationsForRun({
    run: materialRun(dir),
    output: '[M1:1]',
    cwd: dir,
    hashFile: async () => '',
  });
  assert.equal(readFail[0].valid, false);
  assert.equal(readFail[0].status, 'unverified');
  assert.match(readFail[0].reason, /读取失败/);
  const readThrow = await resolveCitationsForRun({
    run: materialRun(dir),
    output: '[M1:1]',
    cwd: dir,
    hashFile: async () => {
      throw new Error('EACCES C:\\secret\\path');
    },
  });
  assert.equal(readThrow[0].valid, false);
  assert.equal(readThrow[0].status, 'unverified');
  assert.match(readThrow[0].reason, /读取失败/);
  assert.equal(readThrow[0].reason.includes('secret'), false);
  assert.equal(readThrow[0].reason.includes('EACCES'), false);

  // 超时
  const started = Date.now();
  const timedOut = await resolveCitationsForRun({
    run: materialRun(dir),
    output: '[M1:1]',
    cwd: dir,
    hashFile: () => new Promise(() => {}),
    timeoutMs: 20,
  });
  assert.equal(timedOut[0].valid, false);
  assert.equal(timedOut[0].status, 'unverified');
  assert.match(timedOut[0].reason, /超时/);
  assert.ok(Date.now() - started < 1000);

  // 调用方传入 sourceChecks 不能覆盖真实校验结果
  const forged = await resolveCitationsForRun({
    run: materialRun(noCwd),
    output: '[M1:1]',
    sourceChecks: {
      'material:M1': { valid: true, sha256: sha },
      'artifact:out.md': { valid: true },
    },
  });
  assert.equal(forged[0].valid, false, '外部 sourceChecks 不得伪造有效');
});

test('复审 Medium：extracted 材料分别校验原件与纯文本副本指纹，字段映射一致', async (t) => {
  const dir = tempDir(t);
  const original = path.join(dir, 'doc.pdf');
  const extracted = path.join(dir, 'doc.pdf.extracted.txt');
  const originalContent = '%PDF-1.4 fake original bytes';
  const textContent = '第一行：规则\n第二行：约束';
  fs.writeFileSync(original, originalContent);
  fs.writeFileSync(extracted, textContent);
  const shaOriginal = shaOf(originalContent);
  const shaText = shaOf(textContent);

  const [item] = assembleMaterials(
    [
      {
        path: original,
        name: 'doc.pdf',
        textPath: extracted,
        textStatus: 'extracted',
        sha256: shaOriginal,
      },
    ],
    { cwd: dir },
  );
  assert.equal(item.status, 'extracted');
  assert.equal(item.sha256, shaOriginal);
  assert.equal(item.textSha256, shaText, '提取文本副本必须有独立指纹');
  const summary = summarizeMaterials([item]);
  assert.equal(summary[0].sha256, shaOriginal);
  assert.equal(summary[0].textSha256, shaText);
  assert.equal(sanitizeMaterials(summary)[0].textSha256, shaText);

  const run = { id: 'run_extmat01', cwd: dir, materials: summary };
  const resolved = await resolveCitationsForRun({
    run,
    output: '依据 [M1:2]',
    cwd: dir,
  });
  assert.equal(resolved[0].valid, true, resolved[0].reason);
  assert.equal(resolved[0].sha256, shaOriginal);
  assert.equal(resolved[0].textSha256, shaText);
  assert.match(resolved[0].excerpt, /第二行：约束/);

  const saved = { ...run, citations: [resolved[0]] };
  fs.writeFileSync(extracted, `${textContent}\n第三行：被篡改`);
  const textStale = await revalidateRunCitations(saved, { cwd: dir });
  assert.equal(textStale[0].valid, false);
  assert.equal(textStale[0].status, 'stale');
  assert.match(textStale[0].reason, /材料正文副本指纹已变化/);
  assert.equal(textStale[0].observedTextSha256, shaOf(`${textContent}\n第三行：被篡改`));
  assert.equal(textStale[0].raw, '[M1:2]');

  fs.writeFileSync(extracted, textContent);
  fs.writeFileSync(original, '%PDF-1.4 changed original bytes');
  const originalStale = await revalidateRunCitations(saved, { cwd: dir });
  assert.equal(originalStale[0].valid, false);
  assert.equal(originalStale[0].status, 'stale');
  assert.match(originalStale[0].reason, /材料文件指纹已变化/);

  fs.writeFileSync(original, originalContent);
  fs.rmSync(extracted);
  const textMissing = await revalidateRunCitations(saved, { cwd: dir });
  assert.equal(textMissing[0].valid, false);
  assert.match(textMissing[0].reason, /正文副本已移动或删除/);
});

test('复审 Medium：产物列表截断不丢可验证性，未知超出部分标 unverified', async (t) => {
  const dir = tempDir(t);
  const files = Array.from({ length: 8 }, (_, index) => `a${index + 1}.txt`);
  for (const file of files) fs.writeFileSync(path.join(dir, file), `内容 ${file}`);
  const sha8 = shaOf('内容 a8.txt');
  const provenanceArtifacts = files.map((file) => ({
    path: file,
    by: 'a',
    at: 'now',
    sha256: file === 'a8.txt' ? sha8 : '',
  }));
  const run = {
    id: 'run_truncart1',
    cwd: dir,
    sources: [
      {
        type: 'task',
        id: 't1',
        harnessId: 'a',
        artifacts: files.slice(0, 6),
        artifactCount: 8,
        artifactsTruncated: true,
        runId: 'run_truncart1',
      },
    ],
    graph: {
      tasks: [
        {
          id: 't1',
          status: 'COMPLETED',
          assignedHarness: 'a',
          artifacts: files.slice(0, 6),
          provenance: {
            runId: 'run_truncart1',
            harnessId: 'a',
            artifactCount: 8,
            artifactsTruncated: false,
            artifacts: provenanceArtifacts,
          },
        },
      ],
    },
  };
  const resolved = await resolveCitationsForRun({
    run,
    output: '见 [artifact:a8.txt] 与 [artifact:not-listed.txt]',
    cwd: dir,
  });
  const eighth = resolved.find((item) => item.id === 'a8.txt');
  assert.equal(eighth.valid, true, eighth.reason);
  assert.equal(eighth.sha256, sha8);
  const missing = resolved.find((item) => item.id === 'not-listed.txt');
  assert.equal(missing.valid, false);
  assert.equal(missing.status, 'unverified', '列表被截断时缺失引用至少标未知，不能声称不存在');
  assert.match(missing.reason, /产物来源列表已被截断/);

  const highCountRun = {
    ...run,
    sources: [],
    graph: {
      tasks: [
        {
          ...run.graph.tasks[0],
          provenance: {
            ...run.graph.tasks[0].provenance,
            artifactCount: 20,
            artifactsTruncated: true,
          },
        },
      ],
    },
  };
  const truncated = await resolveCitationsForRun({
    run: highCountRun,
    output: '[artifact:beyond.txt]',
    cwd: dir,
  });
  assert.equal(truncated[0].status, 'unverified');
  assert.match(truncated[0].reason, /已被截断/);

  const sanitizedSource = sanitizeSourceList(run.sources)[0];
  assert.equal(sanitizedSource.artifacts.length, 6, '展示列表仍保持 6 条上限');
  assert.equal(sanitizedSource.artifactCount, 8);
  assert.equal(sanitizedSource.artifactsTruncated, true);
  const provenance = sanitizeProvenanceShape(highCountRun.graph.tasks[0].provenance);
  assert.equal(provenance.artifacts.length, 8);
  assert.equal(provenance.artifactCount, 20);
  assert.equal(provenance.artifactsTruncated, true);
});

test('复审 Medium：external 仅允许 http/https，且无生产闭环时标 unverified 而非已验证', () => {
  const refs = ['[external:safe]', '[external:js]', '[external:file]', '[external:data]'];
  const resolved = resolveCitations(
    refs.map((raw) => ({ type: 'external', id: raw.slice(10, -1), raw })),
    [],
    {
      externalSources: [
        { id: 'safe', title: '规范', url: 'https://example.test/spec' },
        { id: 'js', title: 'x', url: 'javascript:alert(1)' },
        { id: 'file', title: 'x', url: 'file:///etc/passwd' },
        { id: 'data', title: 'x', url: 'data:text/plain,abc' },
      ],
      runId: 'run_extfix01',
    },
  );
  const safe = resolved.find((item) => item.id === 'safe');
  assert.equal(safe.valid, false);
  assert.equal(safe.status, 'unverified');
  assert.equal(safe.path, 'https://example.test/spec');
  assert.match(safe.reason, /外部来源尚无可验证闭环/);
  for (const id of ['js', 'file', 'data']) {
    const bad = resolved.find((item) => item.id === id);
    assert.equal(bad.valid, false);
    assert.equal(bad.status, 'invalid');
    assert.match(bad.reason, /协议不受支持|不合法/);
    assert.equal(bad.path, '');
  }
  const sanitized = sanitizeSourceList([
    { type: 'external', id: 'safe', url: 'https://example.test/spec', path: 'file:///etc/passwd' },
    { type: 'external', id: 'js', url: 'javascript:alert(1)' },
  ]);
  assert.equal(sanitized[0].url, 'https://example.test/spec');
  assert.equal(sanitized[0].path, undefined);
  assert.equal(sanitized[1].url, undefined);
});

test('复审 Medium：只读 resume-plan 不触发 ArtifactManager.indexRun 写盘', async (t) => {
  const store = tempStore(t);
  const dir = tempDir(t);
  const out = path.join(dir, 'out.md');
  fs.writeFileSync(out, '产物内容');
  const sha = shaOf('产物内容');
  let indexCalls = 0;
  const manager = {
    list: () => [],
    indexRun: async () => {
      indexCalls += 1;
      return { artifacts: [], skipped: [], indexedAt: new Date().toISOString() };
    },
  };
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig([harness('a', '甲')], [dir]),
    board: null,
    artifacts: manager,
    execute: async () => OK_STEP,
  });
  const parent = store.createRun({ prompt: '旧任务', mode: 'lead', harnessIds: ['a'], cwd: dir });
  store.updateRun(parent.id, {
    graph: {
      tasks: [
        { id: 't1', status: 'COMPLETED', assignedHarness: 'a', artifacts: ['out.md'] },
        { id: 't2', status: 'FAILED', assignedHarness: 'a', dependencies: ['t1'], error: '超时' },
      ],
    },
    citations: [
      {
        type: 'artifact',
        id: 'out.md',
        raw: '[artifact:out.md]',
        from: 0,
        to: 0,
        valid: true,
        status: 'valid',
        reason: '',
        excerpt: '',
        sha256: sha,
        path: 'out.md',
        runId: parent.id,
      },
    ],
  });
  store.finishRun(parent.id, 'FAILED', '有任务没完成');
  const plan = await orchestrator.resumePlanOf(parent.id);
  assert.equal(indexCalls, 0, 'resume-plan 是只读预演，不能触发 indexRun 写盘');
  assert.equal(plan.citations[0].valid, true, plan.citations[0].reason);
  assert.equal(plan.citations[0].sha256, sha);
});

test('复审 High 3：取消发生在 finalize 前/中/后都不会被覆盖，也不写过期引用', async (t) => {
  const store = tempStore(t);
  const dir = tempDir(t);
  const out = path.join(dir, 'out.md');
  fs.writeFileSync(out, '产物');
  let releaseGate = null;
  let enteredResolve = null;
  const entered = new Promise((resolve) => {
    enteredResolve = resolve;
  });
  const gate = new Promise((resolve) => {
    releaseGate = resolve;
  });
  const manager = {
    list: () => [],
    indexRun: async () => {
      enteredResolve();
      await gate;
      return { artifacts: [], skipped: [], indexedAt: new Date().toISOString() };
    },
  };
  const finishStates = [];
  const originalFinish = store.finishRun.bind(store);
  store.finishRun = (...args) => {
    finishStates.push(args[1]);
    return originalFinish(...args);
  };
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig([harness('a', '甲')], [dir]),
    board: null,
    artifacts: manager,
    execute: async () => ({ ...OK_STEP, output: '结论 [artifact:out.md]' }),
  });
  const started = await orchestrator.start({
    prompt: '任务',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: dir,
  });
  await entered;
  // finalize 正在异步校验引用时取消。
  orchestrator.cancel(started.id);
  assert.equal(store.get(started.id).state, 'CANCELLED');
  releaseGate();
  await new Promise((resolve) => setTimeout(resolve, 80));
  const after = store.get(started.id);
  assert.equal(after.state, 'CANCELLED', 'finalize 不得把 CANCELLED 覆盖回 COMPLETED');
  assert.equal(after.outcome, null);
  assert.equal(after.citations, null, '取消后不得写入过期引用结果');
  assert.match(after.note || '', /已停止/);
  assert.deepEqual(finishStates, ['CANCELLED'], '只允许取消路径收尾一次');
  assert.equal(
    (after.events || []).some((event) => event.rejected === true && event.attempted === 'COMPLETED'),
    false,
  );

  // 取消发生在 finalize 前（execute 尚未返回）：finalize 看到 cancelled 后收成 CANCELLED。
  let releaseExecute;
  const executeGate = new Promise((resolve) => {
    releaseExecute = resolve;
  });
  const orchestrator2 = new Orchestrator({
    store,
    config: fakeConfig([harness('a', '甲')], [dir]),
    board: null,
    execute: async () => {
      await executeGate;
      return OK_STEP;
    },
  });
  const second = await orchestrator2.start({
    prompt: '任务 2',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: dir,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  orchestrator2.cancel(second.id);
  releaseExecute();
  const secondDone = await waitRun(store, second.id);
  assert.equal(secondDone.state, 'CANCELLED');
  assert.equal(secondDone.outcome, null);

  // 已完成后取消：保持 COMPLETED，不回退状态。
  const orchestrator3 = new Orchestrator({
    store,
    config: fakeConfig([harness('a', '甲')], [dir]),
    board: null,
    execute: async () => OK_STEP,
  });
  const third = await orchestrator3.start({
    prompt: '任务 3',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: dir,
  });
  const thirdDone = await waitRun(store, third.id);
  assert.equal(thirdDone.state, 'COMPLETED');
  orchestrator3.cancel(third.id);
  assert.equal(store.get(third.id).state, 'COMPLETED');
});

test('复审 Medium：严格引用重试前清理旧引用，失败/无引用时无残留', async (t) => {
  const store = tempStore(t);
  const dir = tempDir(t);
  const note = path.join(dir, 'note.txt');
  const content = '必须二次验证';
  fs.writeFileSync(note, content);
  const harnesses = [harness('lead', '主管'), harness('worker', '协助者')];
  const synthPrompts = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, [dir], { citationPolicy: 'strict' }),
    board: null,
    execute: async ({ prompt }) => {
      if (prompt.includes('汇总者')) {
        synthPrompts.push(prompt);
        return {
          ...OK_STEP,
          output: synthPrompts.length === 1 ? '结论：编造 [M9]' : '结论：没有标注来源',
        };
      }
      return { ...OK_STEP, output: '子任务完成' };
    },
  });
  const started = await orchestrator.start({
    prompt: '整体任务',
    harnessIds: ['lead', 'worker'],
    mode: 'broadcast',
    synthesize: true,
    cwd: dir,
    materials: [{ path: note, name: 'note.txt', textStatus: 'text', mediaCategory: 'text' }],
  });
  const run = await waitRun(store, started.id);
  assert.equal(synthPrompts.length, 2);
  assert.ok(!run.citations || run.citations.length === 0, '第一轮无效引用不能在重试后残留');
  assert.equal(JSON.stringify(run.citations || []).includes('M9'), false);
  assert.match(run.note || '', /严格引用模式下/);
});

test('复审 Medium：sanitize/public 保留新字段与旧数据兼容', () => {
  const provenance = sanitizeProvenanceShape({
    artifacts: [{ path: 'a.md', by: 'a', at: 'now' }],
  });
  assert.equal(provenance.runId, '');
  assert.equal(provenance.artifactCount, 1);
  assert.equal(provenance.artifactsTruncated, false);
  const pub = publicRun({
    id: 'run_compat01',
    state: 'COMPLETED',
    harnessIds: ['a'],
    citations: [
      {
        id: 'M1',
        from: 1,
        to: 1,
        valid: true,
        textSha256: shaOf('text'),
        excerpt: 'x',
      },
    ],
    graph: {
      tasks: [
        {
          id: 't1',
          status: 'COMPLETED',
          provenance: { harnessId: 'a', artifactCount: 20, artifacts: [] },
        },
      ],
    },
  });
  assert.equal(pub.citations[0].type, 'material');
  assert.equal(pub.citations[0].textSha256, shaOf('text'));
  assert.equal(pub.graph.tasks[0].provenance.artifactCount, 20);
  assert.equal(pub.graph.tasks[0].provenance.artifactsTruncated, true);
});
