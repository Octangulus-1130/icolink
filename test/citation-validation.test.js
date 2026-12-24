/**
 * B-02 引用校验升级：文件存在/移动/删除/哈希变化、材料行号与截断全文、
 * 产物索引与 sha256 复用、安全边界、编排层落库与续跑重新校验。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

import { citationsForRecord, parseCitations } from '../src/citations.js';
import { resolveCitationsForRun, revalidateRunCitations } from '../src/citation-validation.js';
import { Orchestrator } from '../src/orchestrator.js';
import { Store } from '../src/store.js';
import { publicRun } from '../src/store/public-shape.js';
import { ArtifactManager } from '../src/artifacts/manager.js';
import { artifactIdOf } from '../src/artifacts/metadata.js';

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

function tempDir(t, prefix = 'icolink-b02-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function tempStore(t) {
  const file = path.join(os.tmpdir(), `icolink-b02-${randomUUID()}.json`);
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

function fakeConfig(harnesses, roots) {
  return {
    settings: {
      maxConcurrent: 2,
      defaultTimeoutMs: 60_000,
      workspaceRoots: roots,
      citationPolicy: 'warn',
    },
    findHarness: (id) => harnesses.find((item) => item.id === id) || null,
    runtimeSecrets: () => ({}),
    capabilityProfiles: () => ({}),
  };
}

async function waitRun(store, id) {
  for (let index = 0; index < 500; index += 1) {
    const run = store.get(id);
    if (run && ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(run.state)) return run;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('运行没有在预期时间内结束');
}

test('B-02 材料引用：行号/缺失/移动/哈希变化与续跑重校验', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'note.txt');
  const content = '第一行：登录\n第二行：二次验证\n第三行：审计';
  fs.writeFileSync(file, content);
  const originalSha = shaOf(content);
  const run = {
    id: 'run_matval001',
    projectId: 'prj_abcdefgh',
    cwd: dir,
    materials: [
      {
        id: 'M1',
        name: 'note.txt',
        status: 'text',
        path: 'note.txt',
        text: content,
        sha256: originalSha,
        textChars: content.length,
        truncated: false,
      },
    ],
  };
  const resolved = await resolveCitationsForRun({
    run,
    output: '依据 [M1:1-2]；另见 [M1:9] 与编造的 [M2:1]',
    cwd: dir,
  });
  const valid = resolved.find((item) => item.raw === '[M1:1-2]');
  assert.equal(valid.valid, true);
  assert.equal(valid.type, 'material');
  assert.equal(valid.status, 'valid');
  assert.equal(valid.sha256, originalSha);
  assert.equal(valid.runId, run.id);
  assert.equal(valid.projectId, run.projectId);
  assert.match(valid.excerpt, /第一行：登录\n第二行：二次验证/);

  const outOfRange = resolved.find((item) => item.raw === '[M1:9]');
  assert.equal(outOfRange.valid, false);
  assert.match(outOfRange.reason, /共 3 行/);
  assert.equal(outOfRange.excerpt, '');

  const missing = resolved.find((item) => item.raw === '[M2:1]');
  assert.equal(missing.valid, false);
  assert.match(missing.reason, /没有这个材料编号/);

  const saved = { ...run, citations: citationsForRecord(resolved.filter((item) => item.valid)) };
  // 文件内容变化：重新校验必须标为 stale，不能继承旧 valid。
  fs.writeFileSync(file, '第一行：登录\n第二行：已被人改掉\n第三行：审计');
  const afterChange = await revalidateRunCitations(saved, { cwd: dir });
  assert.equal(afterChange.length, 1);
  assert.equal(afterChange[0].valid, false);
  assert.equal(afterChange[0].status, 'stale');
  assert.equal(afterChange[0].sha256, originalSha);
  assert.equal(afterChange[0].observedSha256, shaOf(fs.readFileSync(file, 'utf8')));
  assert.match(afterChange[0].reason, /指纹已变化/);
  assert.match(afterChange[0].reason, /只能证明文件版本一致/);
  assert.equal(afterChange[0].raw, '[M1:1-2]');

  // 移动到别处/删除：来源失效，保留原引用内容。
  fs.rmSync(file);
  const afterDelete = await revalidateRunCitations(saved, { cwd: dir });
  assert.equal(afterDelete[0].valid, false);
  assert.equal(afterDelete[0].status, 'invalid');
  assert.match(afterDelete[0].reason, /已移动或删除/);
  assert.equal(afterDelete[0].raw, '[M1:1-2]');
});

test('B-02 截断材料：按需读全文校验行号（旧行为保留）', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'long.txt');
  const content = Array.from({ length: 2000 }, (_, index) => `第 ${index + 1} 行`).join('\n');
  fs.writeFileSync(file, content);
  const run = {
    id: 'run_trunc0001',
    cwd: dir,
    materials: [
      {
        id: 'M1',
        name: 'long.txt',
        status: 'text',
        path: 'long.txt',
        text: '第 1 行',
        truncated: true,
        sha256: shaOf(content),
      },
    ],
  };
  const resolved = await resolveCitationsForRun({
    run,
    output: '见 [M1:2000] 与 [M1:2001]',
    cwd: dir,
  });
  const ok = resolved.find((item) => item.raw === '[M1:2000]');
  assert.equal(ok.valid, true, ok.reason);
  assert.match(ok.excerpt, /第 2000 行/);
  const bad = resolved.find((item) => item.raw === '[M1:2001]');
  assert.equal(bad.valid, false);
  assert.match(bad.reason, /行号超出范围（这份材料共 2000 行）/);
});

test('B-02 产物引用：任务图产物路径可校验、sha256 复用管理器记录、变化/删除/越界被拒', async (t) => {
  const dir = tempDir(t);
  const out = path.join(dir, 'out.md');
  const content = '# 产物 v1';
  fs.writeFileSync(out, content);
  const sha = shaOf(content);
  const run = {
    id: 'run_artval001',
    projectId: 'prj_abcdefgh',
    cwd: dir,
    graph: {
      tasks: [
        { id: 't1', status: 'COMPLETED', assignedHarness: 'a', artifacts: ['out.md'] },
        { id: 't2', status: 'FAILED', assignedHarness: 'a', artifacts: [] },
      ],
      steps: [],
    },
  };
  const viaPath = await resolveCitationsForRun({
    run,
    output: '产物 [artifact:out.md] 来源 [t1] [t2] [t9]',
    cwd: dir,
  });
  const artifact = viaPath.find((item) => item.type === 'artifact');
  assert.equal(artifact.valid, true, artifact.reason);
  assert.equal(artifact.id, 'out.md');
  assert.equal(artifact.path, 'out.md');
  assert.equal(artifact.sha256, sha);
  assert.equal(artifact.runId, run.id);
  assert.equal(artifact.projectId, run.projectId);
  const taskValid = viaPath.find((item) => item.type === 'task' && item.id === 't1');
  assert.equal(taskValid.valid, true);
  const taskFailed = viaPath.find((item) => item.type === 'task' && item.id === 't2');
  assert.equal(taskFailed.valid, false);
  assert.match(taskFailed.reason, /尚未完成/);
  const taskMissing = viaPath.find((item) => item.type === 'task' && item.id === 't9');
  assert.equal(taskMissing.valid, false);
  assert.match(taskMissing.reason, /没有这个任务来源/);

  // 注入 ArtifactManager：触发一次运行产物登记，后续复用索引里记录的 sha256。
  const manager = new ArtifactManager({
    file: path.join(dir, 'artifacts', 'index.json'),
    resolveRoots: () => [dir],
  });
  const viaManager = await resolveCitationsForRun({
    run,
    output: `产物 [${artifactIdOf(out)}]`,
    artifactsManager: manager,
    cwd: dir,
  });
  const managed = manager.list({ runId: run.id });
  assert.equal(managed.length, 1);
  assert.equal(managed[0].sha256, sha);
  assert.equal(viaManager[0].valid, true, viaManager[0].reason);
  assert.equal(viaManager[0].sha256, managed[0].sha256);

  const saved = { ...run, citations: citationsForRecord(viaManager) };
  fs.writeFileSync(out, '# 产物 v2');
  const stale = await revalidateRunCitations(saved, { cwd: dir, artifactsManager: manager });
  assert.equal(stale[0].valid, false);
  assert.equal(stale[0].status, 'stale');
  assert.match(stale[0].reason, /产物文件指纹已变化/);
  assert.equal(stale[0].raw, `[${artifactIdOf(out)}]`);

  fs.rmSync(out);
  const gone = await revalidateRunCitations(saved, { cwd: dir, artifactsManager: manager });
  assert.equal(gone[0].valid, false);
  assert.match(gone[0].reason, /已移动或删除/);

  // 任务状态变化后，旧任务引用重新判定为无效，不继承旧 valid。
  const taskSaved = {
    ...run,
    citations: citationsForRecord(viaPath.filter((item) => item.type === 'task' && item.id === 't1')),
  };
  const changedRun = {
    ...taskSaved,
    graph: {
      ...run.graph,
      tasks: run.graph.tasks.map((task) => (task.id === 't1' ? { ...task, status: 'FAILED' } : task)),
    },
  };
  const revalidatedTask = await revalidateRunCitations(changedRun, { cwd: dir });
  assert.equal(revalidatedTask[0].valid, false);
  assert.match(revalidatedTask[0].reason, /尚未完成/);
});

test('B-02 安全边界：材料/产物越界与符号链接拒绝读取，失败安全降级', async (t) => {
  const dir = tempDir(t);
  const outsideDir = tempDir(t, 'icolink-b02-out-');
  const outside = path.join(outsideDir, 'secret.txt');
  const secretContent = '不该被读取的外部内容';
  fs.writeFileSync(outside, secretContent);
  const rel = path.relative(dir, outside).split(path.sep).join('/');

  const materialRun = {
    id: 'run_escape001',
    cwd: dir,
    materials: [
      {
        id: 'M1',
        name: 'secret.txt',
        status: 'text',
        path: rel,
        text: '缓存正文',
        sha256: shaOf(secretContent),
      },
    ],
  };
  const materialResolved = await resolveCitationsForRun({
    run: materialRun,
    output: '引用 [M1:1]',
    cwd: dir,
  });
  assert.equal(materialResolved[0].valid, false);
  assert.match(materialResolved[0].reason, /工作目录内/);
  assert.equal(materialResolved[0].excerpt, '');
  assert.equal(JSON.stringify(materialResolved).includes(secretContent), false);

  const outArtifactId = artifactIdOf(outside);
  const artifactRun = {
    id: 'run_escape002',
    cwd: dir,
    graph: {
      tasks: [{ id: 't1', status: 'COMPLETED', assignedHarness: 'a', artifacts: [rel] }],
    },
  };
  const artifactResolved = await resolveCitationsForRun({
    run: artifactRun,
    output: `引用 [${outArtifactId}]`,
    cwd: dir,
  });
  assert.equal(artifactResolved[0].valid, false);
  assert.match(artifactResolved[0].reason, /不在本次运行工作目录内|不安全/);
  assert.equal(artifactResolved[0].excerpt, '');
  assert.equal(JSON.stringify(artifactResolved).includes(secretContent), false);

  // 符号链接逃逸：产物 ID 与生产口径一致按 realpath 计算（ArtifactManager 用 info.real），
  // 校验时仍按原链接路径 lstat 拒绝，不能仅因 ID 不匹配落到「没有这个产物来源」。
  const link = path.join(dir, 'escape.txt');
  const linkRun = {
    id: 'run_escape003',
    cwd: dir,
    graph: {
      tasks: [{ id: 't1', status: 'COMPLETED', assignedHarness: 'a', artifacts: ['escape.txt'] }],
    },
  };
  const assertArtifactRefused = (resolved, pattern, label) => {
    assert.equal(resolved.valid, false, label);
    assert.equal(resolved.status, 'invalid', label);
    assert.match(resolved.reason, pattern, `${label} 应命中来源并明确拒绝：${resolved.reason}`);
    assert.equal(resolved.path, '', `${label} 失败引用不保留路径`);
    assert.equal(resolved.excerpt, '', `${label} 不保留摘录`);
    const serialized = JSON.stringify(resolved);
    assert.equal(serialized.includes(secretContent), false, `${label} 不泄露正文`);
    assert.equal(serialized.includes(dir), false, `${label} 不泄露工作目录`);
    assert.equal(serialized.includes(outsideDir), false, `${label} 不泄露宿主路径`);
    assert.equal(/ELOOP|EACCES|Error:/i.test(serialized), false, `${label} 不泄露原始 fs 错误`);
  };

  let fileLinked = true;
  try {
    fs.symlinkSync(outside, link, 'file');
  } catch {
    fileLinked = false;
  }
  if (fileLinked) {
    const linkReal = fs.realpathSync.native(link);
    assert.notEqual(linkReal, link, '临时目录应指向真实路径，符号链接应解析到外部目标');
    // 与 ArtifactManager 的 artifactIdOf(info.real) 口径一致：按真实目标路径构造来源 ID。
    const linkAI = artifactIdOf(linkReal);
    const linkedArtifact = await resolveCitationsForRun({
      run: linkRun,
      output: `引用 [${linkAI}]`,
      cwd: dir,
    });
    assertArtifactRefused(linkedArtifact[0], /符号链接/, `symlink id ${linkAI}`);
    // 按链接路径引用同样命中并按符号链接拒绝。
    const linkedByPath = await resolveCitationsForRun({
      run: linkRun,
      output: '引用 [artifact:escape.txt]',
      cwd: dir,
    });
    assertArtifactRefused(linkedByPath[0], /符号链接/, 'symlink path');
  } else {
    // Windows 无 symlink 权限时跳过真实文件链接；用目录联结覆盖同一条「符号链接拒绝」分支，
    // 保证本地也能真正走到 assertArtifactFile 的 lstat 拒绝逻辑。
    const junction = path.join(dir, 'escape.txt');
    try {
      fs.symlinkSync(outsideDir, junction, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      /* 平台既不能建文件链接也不能建目录链接时，下面的目录/祖先链接用例仍覆盖安全拒绝 */
    }
    if (fs.existsSync(junction)) {
      const junctionId = artifactIdOf(fs.realpathSync.native(junction));
      const linked = await resolveCitationsForRun({
        run: linkRun,
        output: `引用 [${junctionId}]`,
        cwd: dir,
      });
      assertArtifactRefused(linked[0], /符号链接/, 'symlink fallback');
    }
  }

  // 目录产物不是普通文件：在任何平台（包括无 symlink 权限的本地 Windows）都覆盖安全拒绝。
  fs.mkdirSync(path.join(dir, 'not-a-file'));
  const dirEntry = await resolveCitationsForRun({
    run: {
      id: 'run_escape004',
      cwd: dir,
      graph: {
        tasks: [{ id: 't1', status: 'COMPLETED', assignedHarness: 'a', artifacts: ['not-a-file'] }],
      },
    },
    output: '引用 [artifact:not-a-file]',
    cwd: dir,
  });
  assertArtifactRefused(dirEntry[0], /不是普通文件/, 'directory artifact');

  // 祖先目录是符号链接/联结：真实链接可用时覆盖逃逸拒绝（Windows 本地用 junction）。
  const linkedDir = path.join(dir, 'escape-dir');
  let dirLinked = true;
  try {
    fs.symlinkSync(outsideDir, linkedDir, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    dirLinked = false;
  }
  if (dirLinked) {
    const viaDir = await resolveCitationsForRun({
      run: {
        id: 'run_escape005',
        cwd: dir,
        graph: {
          tasks: [
            {
              id: 't1',
              status: 'COMPLETED',
              assignedHarness: 'a',
              artifacts: ['escape-dir/secret.txt'],
            },
          ],
        },
      },
      output: '引用 [artifact:escape-dir/secret.txt]',
      cwd: dir,
    });
    assertArtifactRefused(viaDir[0], /不在本次运行工作目录内|不安全/, 'symlink ancestor escape');
  }
});

test('B-02 编排层：汇总产出 [t1]/[M1]/无效任务引用落库，续跑重校验不继承旧结论', async (t) => {
  const store = tempStore(t);
  const dir = tempDir(t);
  const note = path.join(dir, '需求.txt');
  const noteContent = '登录必须支持二次验证';
  fs.writeFileSync(note, noteContent);
  const req = path.join(dir, 'docs', 'req.md');
  fs.mkdirSync(path.dirname(req), { recursive: true });
  fs.writeFileSync(req, '需求清单');
  const harnesses = [harness('lead', '主管'), harness('a', '甲')];

  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig(harnesses, [dir]),
    board: null,
    execute: async ({ harness: current, prompt }) => {
      if (current.id === 'lead' && prompt.includes('汇总者')) {
        return { ...OK_STEP, output: '结论：登录已就绪 [t1]；依据 [M1:1]；编造 [t9]' };
      }
      if (current.id === 'lead' && prompt.includes('拆解')) {
        return {
          ...OK_STEP,
          output: JSON.stringify({
            tasks: [{ id: 't1', description: '实现登录', assignedHarness: 'a' }],
          }),
        };
      }
      if (prompt.includes('原任务：旧任务')) {
        return { ...OK_STEP, output: '结论：已重新完成并引用 [t2]' };
      }
      return OK_STEP;
    },
  });

  const started = await orchestrator.start({
    prompt: '整体任务',
    harnessIds: ['lead', 'a'],
    mode: 'lead',
    synthesize: true,
    cwd: dir,
    materials: [
      {
        path: note,
        name: '需求.txt',
        textStatus: 'text',
        mediaCategory: 'text',
        sha256: shaOf(noteContent),
      },
    ],
  });
  const done = await waitRun(store, started.id);
  const citations = done.citations || [];
  const taskCite = citations.find((item) => item.type === 'task' && item.id === 't1');
  assert.ok(taskCite, '任务引用 [t1] 要结构化落库');
  assert.equal(taskCite.valid, true, taskCite.reason);
  assert.equal(taskCite.runId, done.id);
  assert.equal(taskCite.raw, '[t1]');

  const materialCite = citations.find((item) => item.type === 'material' && item.id === 'M1');
  assert.ok(materialCite);
  assert.equal(materialCite.valid, true, materialCite.reason);
  assert.equal(materialCite.from, 1);
  assert.equal(materialCite.sha256, shaOf(noteContent));
  assert.match(materialCite.excerpt, /二次验证/);

  const bad = citations.find((item) => item.type === 'task' && item.id === 't9');
  assert.ok(bad, '编造的 [t9] 也要保留');
  assert.equal(bad.valid, false);
  assert.match(bad.reason, /没有这个任务来源/);
  assert.equal(bad.raw, '[t9]');

  const source = (done.sources || []).find((item) => item.type === 'task' && item.id === 't1');
  assert.ok(source);
  assert.equal(source.runId, done.id);
  assert.equal(source.status, 'COMPLETED');

  const pub = publicRun(done);
  assert.equal(pub.citations.find((item) => item.id === 't1').type, 'task');
  assert.equal(pub.citations.find((item) => item.id === 'M1').sha256, shaOf(noteContent));
  assert.equal(pub.sources.find((item) => item.id === 't1').runId, done.id);
  assert.equal(pub.graph.tasks[0].provenance.runId, done.id, '任务 provenance 的所属运行与引用一致');

  // 续跑重新校验：父运行里的材料被替换后，预演与单任务续跑都不能继承 old valid。
  const parent = store.createRun({
    prompt: '旧任务',
    mode: 'lead',
    harnessIds: ['a'],
    cwd: dir,
  });
  store.updateRun(parent.id, {
    materials: [
      {
        id: 'M1',
        name: '需求.txt',
        status: 'text',
        path: '需求.txt',
        sha256: shaOf(noteContent),
        truncated: false,
      },
    ],
    citations: citationsForRecord([
      {
        type: 'material',
        id: 'M1',
        raw: '[M1:1]',
        from: 1,
        to: 1,
        valid: true,
        status: 'valid',
        reason: '',
        excerpt: '登录必须支持二次验证',
        sha256: shaOf(noteContent),
      },
    ]),
    graph: {
      tasks: [
        { id: 't1', status: 'COMPLETED', assignedHarness: 'a', artifacts: ['docs/req.md'] },
        { id: 't2', status: 'FAILED', assignedHarness: 'a', dependencies: ['t1'], error: '超时' },
      ],
    },
  });
  store.finishRun(parent.id, 'FAILED', '有任务没完成');
  fs.writeFileSync(note, '登录必须支持二次验证（已被替换）');

  const plan = await orchestrator.resumePlanOf(parent.id);
  assert.equal(plan.citations[0].valid, false);
  assert.equal(plan.citations[0].status, 'stale');
  assert.match(plan.citations[0].reason, /指纹已变化/);

  // 单任务续跑：不继承父运行旧引用，新输出里的 [t2] 必须重新校验并落库。
  const child = await orchestrator.resumeRun(parent.id);
  const childDone = await waitRun(store, child.id);
  const childTask = (childDone.citations || []).find((item) => item.type === 'task' && item.id === 't2');
  assert.ok(childTask, '单任务续跑的新输出引用要校验并落库');
  assert.equal(childTask.valid, true, childTask.reason);
  assert.equal(childTask.raw, '[t2]');
  assert.equal(
    (childDone.citations || []).some((item) => item.type === 'material' && item.id === 'M1'),
    false,
    '不能把父运行的旧引用结论原样带进新运行',
  );
  assert.equal(store.get(parent.id).citations[0].valid, true, '父运行历史记录不因续跑被改写');
  assert.equal(parent.citations[0].valid, true);
});

test('B-02 外部来源：只认明确登记的记录，任务/来源解析保持旧 M 行号回归', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'note.txt');
  const content = '第一行\n第二行\n第三行';
  fs.writeFileSync(file, content);
  const refs = parseCitations('a [M1:2-3] b [external:doc-1] c [external:nope]');
  const resolved = await resolveCitationsForRun({
    run: {
      id: 'run_ext00001',
      cwd: dir,
      materials: [
        {
          id: 'M1',
          name: 'note.txt',
          status: 'text',
          path: 'note.txt',
          text: content,
          sha256: shaOf(content),
          textSha256: shaOf(content),
          truncated: false,
        },
      ],
    },
    output: refs.map((item) => item.raw).join(' '),
    externalSources: [{ id: 'doc-1', title: '外部规范', url: 'https://example.test/spec' }],
    cwd: dir,
  });
  assert.equal(resolved.find((item) => item.raw === '[M1:2-3]').valid, true);
  assert.equal(resolved.find((item) => item.raw === '[M1:2-3]').excerpt, '第二行\n第三行');
  const external = resolved.find((item) => item.raw === '[external:doc-1]');
  assert.equal(external.valid, false);
  assert.equal(external.status, 'unverified');
  assert.equal(resolved.find((item) => item.raw === '[external:nope]').valid, false);
});
