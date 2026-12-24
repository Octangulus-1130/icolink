/**
 * P-307：统一成果导出。
 *
 * 测试要证明的不是「能生成一个文件」，而是导出包本身可迁移、可复核：
 *
 *   1. ZIP 结构正确（含中文名），条目内容与写入一致；
 *   2. 报告 / JSON / 记录 / 输入引用 / 附件 / 知识六类内容各就各位；
 *   3. 文本脱敏、明显是凭据的文件被跳过且留下原因；
 *   4. 同名导出不覆盖，冲突时加序号。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  EXPORT_INCLUDES,
  buildProjectBundle,
  buildRunBundle,
  buildZip,
  normalizeInclude,
  safeEntryName,
  writeBundle,
} from '../src/export.js';

const SECRET = 'sk-abcdefghijklmnopqrstuvwx';

function tempDir(t, prefix = 'icolink-export-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

/** 读 store 模式的 ZIP：名字 → 内容。够测试用，不追求完整 ZIP 语义。 */
function readZip(buffer) {
  const out = new Map();
  let eocd = -1;
  for (let at = buffer.length - 22; at >= 0; at -= 1) {
    if (buffer.readUInt32LE(at) === 0x06054b50) {
      eocd = at;
      break;
    }
  }
  assert.ok(eocd >= 0, '找不到 ZIP 结束目录');
  const count = buffer.readUInt16LE(eocd + 10);
  let cursor = buffer.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i += 1) {
    assert.equal(buffer.readUInt32LE(cursor), 0x02014b50);
    const method = buffer.readUInt16LE(cursor + 10);
    const size = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localAt = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    assert.equal(method, 0, '导出用的是 store 模式');
    assert.equal(buffer.readUInt32LE(localAt), 0x04034b50);
    const localNameLen = buffer.readUInt16LE(localAt + 26);
    const localExtraLen = buffer.readUInt16LE(localAt + 28);
    const start = localAt + 30 + localNameLen + localExtraLen;
    out.set(name, buffer.subarray(start, start + size));
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

function sampleRun(overrides = {}) {
  return {
    id: 'run_export0001',
    projectId: 'prj_ab12cd34',
    title: '导出测试',
    mode: 'lead',
    state: 'COMPLETED',
    outcome: 'ok',
    cwd: '/work',
    harnessIds: ['alpha', 'beta'],
    prompt: '把 /work/brief.md 整理成报告',
    createdAt: '2026-12-08T00:00:00.000Z',
    endedAt: '2026-12-08T00:10:00.000Z',
    graph: {
      tasks: [
        {
          id: 'task-001',
          title: '整理',
          status: 'COMPLETED',
          assignedHarness: 'alpha',
          attempts: 1,
          artifacts: ['notes.md'],
          error: '',
        },
      ],
    },
    steps: [
      {
        id: 'stp_0001',
        harnessId: 'alpha',
        name: '甲',
        state: 'COMPLETED',
        output: `整理完成。临时密钥 ${SECRET} 不应出现在导出里。`,
      },
    ],
    synthesis: null,
    failures: [],
    events: [{ kind: 'run', id: 'run_export0001', state: 'COMPLETED', at: '2026-12-08T00:10:00.000Z' }],
    ...overrides,
  };
}

function makeArtifacts(dir) {
  const projectId = 'prj_ab12cd34';
  const notes = path.join(dir, 'notes.md');
  const pic = path.join(dir, 'pic.png');
  const env = path.join(dir, '.env');
  const brief = path.join(dir, 'brief.md');
  fs.writeFileSync(notes, `# 结果\n密钥 ${SECRET}\n`);
  fs.writeFileSync(pic, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(env, 'TOKEN=1');
  fs.writeFileSync(brief, '# 需求');
  return [
    {
      artifactId: 'art_1111111111111111',
      projectId,
      scope: 'output',
      name: 'notes.md',
      path: notes,
      size: fs.statSync(notes).size,
      mediaType: 'text/markdown',
      sha256: 'a'.repeat(64),
      taskId: 'task-001',
      sourceHarness: 'alpha',
      versions: [],
    },
    {
      artifactId: 'art_2222222222222222',
      projectId,
      scope: 'output',
      name: 'pic.png',
      path: pic,
      size: 4,
      mediaType: 'image/png',
      sha256: 'b'.repeat(64),
      taskId: 'task-001',
      sourceHarness: 'alpha',
      versions: [],
    },
    {
      artifactId: 'art_3333333333333333',
      projectId,
      scope: 'output',
      name: '.env',
      path: env,
      size: 8,
      mediaType: 'text/plain',
      sha256: 'c'.repeat(64),
      taskId: '',
      sourceHarness: 'beta',
      versions: [],
    },
    {
      artifactId: 'art_4444444444444444',
      projectId,
      scope: 'input',
      name: 'brief.md',
      path: brief,
      size: fs.statSync(brief).size,
      mediaType: 'text/markdown',
      sha256: 'd'.repeat(64),
      extractStatus: 'text',
      versions: [],
    },
  ];
}

function fakeManager(artifacts) {
  return {
    list: ({ scope } = {}) => artifacts.filter((item) => !scope || item.scope === scope),
    readArtifactBytes: async (artifactId) => {
      const item = artifacts.find((entry) => entry.artifactId === artifactId);
      if (!item) throw new Error('不该读这个文件');
      return { artifact: item, buffer: fs.readFileSync(item.path) };
    },
  };
}

test('P-307 ZIP 能装中文名条目并按原样读回', () => {
  const zip = buildZip([
    { name: '报告.md', data: Buffer.from('# 报告', 'utf8') },
    { name: 'records/事件.json', data: Buffer.from('[]', 'utf8') },
  ]);
  const entries = readZip(zip);
  assert.equal(entries.get('报告.md').toString('utf8'), '# 报告');
  assert.equal(entries.get('records/事件.json').toString('utf8'), '[]');
});

test('P-307 条目名只留叶子名，挡住 ../ 穿越', () => {
  assert.equal(safeEntryName('../../etc/passwd'), 'passwd');
  assert.equal(safeEntryName('..\\..\\windows\\win.ini'), 'win.ini');
  assert.equal(safeEntryName('a/报告.md'), '报告.md');
  assert.equal(safeEntryName('', 'fallback'), 'fallback');
});

test('P-307 导出范围：缺省全选，显式空数组是空集', () => {
  assert.deepEqual([...normalizeInclude(undefined)], [...EXPORT_INCLUDES]);
  assert.deepEqual([...normalizeInclude([])], [], '显式「什么都不导出」不能被当成全选');
  assert.deepEqual([...normalizeInclude(['report', 'nope', 'artifacts'])], ['report', 'artifacts']);
});

test('P-307 一次运行的包：六类内容齐全，文本脱敏，凭据文件被跳过', async (t) => {
  const dir = tempDir(t);
  const artifactFixtures = makeArtifacts(dir);
  const bundle = await buildRunBundle({
    run: sampleRun({
      cwd: dir,
      prompt: `把 ${path.join(dir, 'brief.md')} 整理成报告`,
    }),
    manager: fakeManager(artifactFixtures),
    knowledge: [
      {
        id: 'knowledge-001',
        type: 'conclusion',
        content: '结论里也不能有密钥 ' + SECRET,
        stage: 'confirmed',
        verification: 'verified',
        sourceHarness: 'alpha',
        sourceTask: 'task-001',
        createdAt: '2026-12-08T00:00:00.000Z',
      },
    ],
    exportedAt: '2026-12-08T03:00:00.000Z',
  });
  const entries = readZip(buildZip(bundle.entries));
  for (const name of [
    'report.md',
    'run.json',
    'records/tasks.json',
    'records/events.json',
    'records/steps.json',
    'inputs.json',
    'knowledge.json',
    'artifacts.json',
    'manifest.json',
  ]) {
    assert.ok(entries.has(name), `缺少 ${name}`);
  }

  const allText = [...entries.entries()]
    .filter(([name]) => name.endsWith('.json') || name.endsWith('.md'))
    .map(([, data]) => data.toString('utf8'))
    .join('\n');
  assert.equal(allText.includes(SECRET), false, '导出内容不能夹带密钥');
  assert.equal(allText.includes('[已隐藏:OpenAI 密钥]'), true);

  const artifacts = JSON.parse(entries.get('artifacts.json').toString('utf8'));
  const notes = artifacts.find((item) => item.name === 'notes.md');
  assert.equal(notes.redactedText, true);
  assert.ok(notes.bundledAs.startsWith('artifacts/'));
  const png = artifacts.find((item) => item.name === 'pic.png');
  assert.deepEqual([...entries.get(png.bundledAs)], [0x89, 0x50, 0x4e, 0x47], '二进制按原字节打包');
  assert.equal(
    artifacts.some((item) => item.name === '.env'),
    false,
    '凭据文件不进包',
  );

  const manifest = JSON.parse(entries.get('manifest.json').toString('utf8'));
  assert.equal(manifest.kind, 'run');
  assert.equal(manifest.exportedAt, '2026-12-08T03:00:00.000Z');
  assert.ok(manifest.skipped.some((item) => item.reason === 'sensitive_name' && item.path.endsWith('.env')));

  const inputs = JSON.parse(entries.get('inputs.json').toString('utf8'));
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].name, 'brief.md');

  const runJson = JSON.parse(entries.get('run.json').toString('utf8'));
  assert.equal(runJson.id, 'run_export0001');
  assert.ok(runJson.steps[0].output.includes('[已隐藏:OpenAI 密钥]'));
});

test('P-307 项目包：运行放在 runs/<id>/ 下，带项目清单与索引', async (t) => {
  const dir = tempDir(t);
  const artifactFixtures = makeArtifacts(dir);
  const project = { id: 'prj_ab12cd34', name: '测试项目' };
  const prompt = `把 ${path.join(dir, 'brief.md')} 整理成报告`;
  const runs = [
    sampleRun({ id: 'run_export0001', cwd: dir, prompt }),
    sampleRun({ id: 'run_export0002', title: '第二次', cwd: dir, prompt }),
  ];
  const bundle = await buildProjectBundle({
    project,
    runs,
    manager: fakeManager(artifactFixtures),
    include: ['report', 'json'],
    exportedAt: '2026-12-08T03:00:00.000Z',
  });
  const entries = readZip(buildZip(bundle.entries));
  assert.ok(entries.has('project.json'));
  assert.ok(entries.has('index.json'));
  assert.ok(entries.has('runs/run_export0001/report.md'));
  assert.ok(entries.has('runs/run_export0002/report.md'));
  assert.ok(entries.has('runs/run_export0002/run.json'));
  assert.equal(entries.has('report.md'), false, '项目包里不混入根级报告');

  const index = JSON.parse(entries.get('index.json').toString('utf8'));
  assert.equal(index.length, 2);
  assert.equal(bundle.manifest.kind, 'project');
  assert.equal(bundle.manifest.counts.runs, 2);
});

test('P-307 同名导出不覆盖：冲突时加序号', async (t) => {
  const dir = tempDir(t);
  const now = new Date('2026-12-08T03:00:00.000Z');
  const entries = [{ name: 'a.txt', data: '第一次' }];
  const first = await writeBundle({ entries, dir, baseName: 'icolink-run_export0001', now });
  const second = await writeBundle({ entries, dir, baseName: 'icolink-run_export0001', now });
  assert.notEqual(first.path, second.path);
  assert.ok(fs.existsSync(first.path));
  assert.ok(fs.existsSync(second.path));
  assert.match(second.path, /-1\.zip$/);
  assert.equal(readZip(fs.readFileSync(first.path)).get('a.txt').toString('utf8'), '第一次');
});
