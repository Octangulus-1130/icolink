/**
 * B-01 统一来源引用：类型解析、旧记录兼容、ID 截断修复/安全校验、
 * 任务/材料/产物/外部来源解析、sha256 指纹落库、公开形状/MCP/导出兼容。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import {
  CITATION_LIMITS,
  CITATION_TYPES,
  citationsForRecord,
  normalizeCitationId,
  parseCitations,
  resolveCitations,
  sanitizeCitationList,
} from '../src/citations.js';
import { assembleMaterials, summarizeMaterials } from '../src/materials.js';
import { sanitizeCitations, sanitizeMaterials } from '../src/store/sanitizers.js';
import { sanitizeProvenanceShape, sanitizeSourceList } from '../src/source-shape.js';
import { publicRun } from '../src/store/public-shape.js';
import { formatRun } from '../src/mcp-tools.js';
import { buildRunBundle } from '../src/export.js';

const SECRET = 'sk-abcdefghijklmnopqrstuvwxyz123456';
const ART_ID = 'art_0123456789abcdef';

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-b01-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function shaOf(text) {
  return createHash('sha256').update(text).digest('hex');
}

test('B-01 解析：material/task/artifact/external 四类与旧 [M] 写法共存', () => {
  assert.deepEqual([...CITATION_TYPES], ['material', 'task', 'artifact', 'external']);
  const text = [
    '[M1]',
    '[M1:2]',
    '[M1:2-3]',
    '[t1]',
    '[t12]',
    '[task:t10]',
    '[task-001]',
    '[artifact:out.md]',
    '[artifact:out.md:12-14]',
    `[${ART_ID}:5]`,
    '[external:doc-1]',
    '[ext:doc-2]',
    '[这个不是引用]',
  ].join(' ');
  const refs = parseCitations(text, { taskIds: ['task-001'] });
  const byRaw = new Map(refs.map((item) => [item.raw, item]));
  assert.equal(byRaw.get('[M1]').type, 'material');
  assert.equal(byRaw.get('[M1:2-3]').from, 2);
  assert.equal(byRaw.get('[M1:2-3]').to, 3);
  assert.equal(byRaw.get('[t1]').type, 'task');
  assert.equal(byRaw.get('[t12]').id, 't12', 't12 不应被截成 4 字符');
  assert.equal(byRaw.get('[task:t10]').type, 'task');
  assert.equal(byRaw.get('[task:t10]').id, 't10');
  assert.equal(byRaw.get('[task-001]').type, 'task');
  assert.equal(byRaw.get('[task-001]').id, 'task-001');
  assert.equal(byRaw.get('[artifact:out.md]').type, 'artifact');
  assert.equal(byRaw.get('[artifact:out.md:12-14]').from, 12);
  assert.equal(byRaw.get('[artifact:out.md:12-14]').to, 14);
  assert.equal(byRaw.get(`[${ART_ID}:5]`).type, 'artifact');
  assert.equal(byRaw.get(`[${ART_ID}:5]`).id, ART_ID);
  assert.equal(byRaw.get('[external:doc-1]').type, 'external');
  assert.equal(byRaw.get('[ext:doc-2]').type, 'external');
  assert.equal(byRaw.has('[这个不是引用]'), false);
});

test('B-01 旧记录兼容：缺 type 默认 material、M 编号仍有效、新字段不丢', () => {
  const [resolved] = resolveCitations(
    [{ id: 'M1', from: 1, to: 1 }],
    [{ id: 'M1', text: '第一行\n第二行', status: 'text' }],
  );
  assert.equal(resolved.type, 'material');
  assert.equal(resolved.valid, true);
  assert.equal(resolved.status, 'valid');
  assert.equal(resolved.excerpt, '第一行');

  const legacy = sanitizeCitations([{ id: 'M12', from: 1, to: 2, valid: true, reason: '', excerpt: '摘录' }]);
  assert.equal(legacy[0].type, 'material');
  assert.equal(legacy[0].id, 'M12');
  assert.equal(legacy[0].status, 'valid');
  assert.equal(legacy[0].raw, '');
  assert.equal(legacy[0].runId, '');
  assert.equal(legacy[0].projectId, '');

  const fresh = citationsForRecord([
    {
      type: 'task',
      id: 'task-001',
      raw: '[task-001]',
      from: 0,
      to: 0,
      valid: true,
      reason: '',
      excerpt: '',
      runId: 'run_ok12345',
      projectId: 'prj_abcdefgh',
    },
  ]);
  assert.equal(fresh[0].id, 'task-001');
  assert.equal(fresh[0].type, 'task');
  assert.equal(fresh[0].runId, 'run_ok12345');
  assert.equal(fresh[0].projectId, 'prj_abcdefgh');
});

test('B-01 任务来源 [t1]：完成才有效，未完成/跳过/待人工/不存在判无效并留原因', () => {
  const refs = parseCitations('[t1] [t2] [t3] [t4] [t5] [t9]');
  const tasks = [
    { id: 't1', status: 'COMPLETED' },
    { id: 't2', status: 'FAILED' },
    { id: 't3', status: 'COMPLETED', skipped: true },
    { id: 't4', status: 'COMPLETED', needsHuman: true },
  ];
  const sources = [
    {
      type: 'task',
      id: 't5',
      harnessId: 'a',
      runId: 'run_src12345',
      projectId: 'prj_abcdefgh',
      status: 'COMPLETED',
    },
  ];
  const resolved = resolveCitations(refs, [], {
    tasks,
    sources,
    runId: 'run_local123',
    projectId: 'prj_zzzzzzzz',
  });
  const byId = new Map(resolved.map((item) => [item.id, item]));
  assert.equal(byId.get('t1').valid, true);
  assert.equal(byId.get('t1').runId, 'run_local123');
  assert.equal(byId.get('t1').projectId, 'prj_zzzzzzzz');

  assert.equal(byId.get('t2').valid, false);
  assert.match(byId.get('t2').reason, /尚未完成/);
  assert.equal(byId.get('t2').raw, '[t2]');

  assert.equal(byId.get('t3').valid, false);
  assert.match(byId.get('t3').reason, /已跳过/);
  assert.equal(byId.get('t4').valid, false);
  assert.match(byId.get('t4').reason, /人工确认/);

  assert.equal(byId.get('t5').valid, true);
  assert.equal(byId.get('t5').runId, 'run_src12345');
  assert.equal(byId.get('t5').projectId, 'prj_abcdefgh');

  assert.equal(byId.get('t9').valid, false);
  assert.match(byId.get('t9').reason, /没有这个任务来源/);
  assert.equal(byId.get('t9').raw, '[t9]');
});

test('B-01 artifact/external 类型：有效、缺失与过期状态可区分', () => {
  const artifact = {
    artifactId: ART_ID,
    path: 'out.md',
    sha256: shaOf('产物正文'),
    runId: 'run_art12345',
    projectId: 'prj_abcdefgh',
  };
  const externalSources = [
    { id: 'doc-1', title: '外部规范', url: 'https://example.test/spec', runId: 'run_ext12345' },
  ];
  const refs = parseCitations(
    `[artifact:out.md] [${ART_ID}] [external:doc-1] [artifact:missing.md] [external:missing]`,
  );
  const resolved = resolveCitations(refs, [], {
    artifacts: [artifact],
    externalSources,
    runId: 'run_local123',
  });
  const byRaw = new Map(resolved.map((item) => [item.raw, item]));
  const viaPath = byRaw.get('[artifact:out.md]');
  assert.equal(viaPath.type, 'artifact');
  assert.equal(viaPath.valid, true);
  assert.equal(viaPath.sha256, artifact.sha256);
  assert.equal(viaPath.path, 'out.md');
  assert.equal(viaPath.runId, 'run_art12345');
  assert.equal(viaPath.projectId, 'prj_abcdefgh');
  assert.equal(byRaw.get(`[${ART_ID}]`).valid, true);

  const viaExternal = byRaw.get('[external:doc-1]');
  assert.equal(viaExternal.type, 'external');
  assert.equal(viaExternal.valid, false, '没有生产校验闭环时不能伪装成已验证');
  assert.equal(viaExternal.status, 'unverified');
  assert.match(viaExternal.reason, /外部来源尚无可验证闭环/);
  assert.match(viaExternal.excerpt, /外部规范/);
  assert.equal(viaExternal.path, 'https://example.test/spec');
  assert.equal(viaExternal.runId, 'run_ext12345');

  assert.equal(byRaw.get('[artifact:missing.md]').valid, false);
  assert.match(byRaw.get('[artifact:missing.md]').reason, /没有这个产物来源/);
  assert.equal(byRaw.get('[external:missing]').valid, false);
  assert.match(byRaw.get('[external:missing]').reason, /没有登记这个外部来源/);

  const [stale] = resolveCitations(
    [{ type: 'artifact', id: 'out.md', raw: '[artifact:out.md]', sha256: artifact.sha256 }],
    [],
    {
      artifacts: [artifact],
      sourceChecks: {
        'artifact:out.md': {
          valid: false,
          status: 'stale',
          reason: '产物文件指纹已变化（sha256 不一致；哈希只能证明文件版本一致，不代表内容正确）',
          sha256: artifact.sha256,
          observedSha256: shaOf('改过的内容'),
        },
      },
    },
  );
  assert.equal(stale.valid, false);
  assert.equal(stale.status, 'stale');
  assert.equal(stale.raw, '[artifact:out.md]');
  assert.equal(stale.observedSha256, shaOf('改过的内容'));
  assert.match(stale.reason, /指纹已变化/);
});

test('B-01 ID 安全：长 ID 不截断、控制符/穿越/原型键/超长被拒绝', () => {
  assert.equal(normalizeCitationId('task', 't12345'), 't12345');
  assert.equal(normalizeCitationId('task', 'task-001'), 'task-001');
  assert.equal(normalizeCitationId('task', 't'.repeat(41)), '');
  assert.equal(normalizeCitationId('task', 'constructor'), '');
  assert.equal(normalizeCitationId('task', 'prototype'), '');
  assert.equal(normalizeCitationId('task', 't1\u0000'), '');
  assert.equal(normalizeCitationId('artifact', ART_ID), ART_ID);
  assert.equal(normalizeCitationId('artifact', '../../etc/passwd'), '');
  assert.equal(normalizeCitationId('external', 'doc-1'), 'doc-1');
  assert.equal(normalizeCitationId('external', 'a/../b'), '');

  const refs = parseCitations(
    ['[t12345]', '[constructor]', '[__proto__]', '[M1\u0000]', '[artifact:../../etc/passwd]'].join(' '),
    { taskIds: ['constructor', '__proto__'] },
  );
  assert.deepEqual(
    refs.map((item) => item.id),
    ['t12345'],
  );

  const sanitized = sanitizeCitations([
    { type: 'task', id: 't12345', valid: true },
    { type: 'artifact', id: ART_ID, valid: true },
    { type: 'task', id: 'constructor', valid: true },
    { type: 'task', id: '__proto__', valid: true },
    { type: 'task', id: `t1\n${SECRET}`, valid: true },
    { type: 'task', id: `t-${'x'.repeat(60)}`, valid: true },
  ]);
  assert.deepEqual(
    sanitized.map((item) => item.id),
    ['t12345', ART_ID],
    '合法长 ID 保留，非法/超长 ID 被拒绝而不是静默截成 4 字符',
  );
  assert.equal(sanitized[0].type, 'task');
  assert.equal(sanitized[1].type, 'artifact');
});

test('B-01 落库形状：脱敏限长、条数上限、无效引用保留', () => {
  const safe = sanitizeCitations([
    {
      type: 'material',
      id: 'M1',
      raw: `[M1] ${SECRET}`,
      from: 1,
      to: 2,
      valid: false,
      status: 'stale',
      reason: `原因 ${SECRET}`,
      excerpt: `摘录 ${SECRET}`,
      path: `path-${SECRET}`,
    },
  ]);
  assert.equal(safe.length, 1);
  assert.equal(safe[0].status, 'stale');
  assert.equal(JSON.stringify(safe).includes(SECRET), false);
  assert.match(safe[0].reason, /\[已隐藏/);
  assert.ok(safe[0].reason.length <= CITATION_LIMITS.reasonChars);
  assert.ok(safe[0].excerpt.length <= CITATION_LIMITS.excerptChars);
  assert.ok(safe[0].raw.length <= CITATION_LIMITS.rawChars);

  const many = sanitizeCitationList(
    Array.from({ length: 50 }, (_, index) => ({ type: 'task', id: `t${index + 1}`, valid: true })),
  );
  assert.equal(many.length, CITATION_LIMITS.maxRefs);
});

test('B-01 材料 sha256：保留上传值、缺失时补算、摘要不丢哈希也不落正文', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'note.txt');
  const content = '材料内容\n第二行';
  fs.writeFileSync(file, content);
  const expected = shaOf(content);

  const [provided] = assembleMaterials(
    [{ path: file, name: 'note.txt', textStatus: 'text', sha256: expected.toUpperCase() }],
    { cwd: dir },
  );
  assert.equal(provided.sha256, expected);
  const [computed] = assembleMaterials([{ path: file, name: 'note.txt', textStatus: 'text' }], {
    cwd: dir,
  });
  assert.equal(computed.sha256, expected);
  const summary = summarizeMaterials([provided]);
  assert.equal(summary[0].sha256, expected);
  assert.equal(JSON.stringify(summary).includes('材料内容'), false);

  const sanitized = sanitizeMaterials([
    { id: 'M1', sha256: expected, name: 'n' },
    { id: 'M2', sha256: 'bad' },
  ]);
  assert.equal(sanitized[0].sha256, expected);
  assert.equal(sanitized[1].sha256, '');
});

test('B-01/B-02 引用路径安全：绝对路径/失败产物引用不保留宿主路径，落库路径统一净化', () => {
  const absId = 'art_aaaaaaaaaaaaaaaa';
  const relId = 'art_bbbbbbbbbbbbbbbb';
  const failId = 'art_cccccccccccccccc';
  const resolved = resolveCitations(
    [
      { type: 'artifact', id: absId, raw: `[artifact:${absId}]` },
      { type: 'artifact', id: relId, raw: `[artifact:docs/out.md]` },
      { type: 'artifact', id: failId, raw: `[artifact:bad.md]` },
    ],
    [],
    {
      artifacts: [
        { artifactId: absId, path: 'C:\\Users\\Alice\\secret\\out.md' },
        { artifactId: relId, path: 'docs/out.md', sha256: shaOf('ok') },
        { artifactId: failId, path: 'bad.md' },
      ],
      sourceChecks: {
        [`artifact:${absId}`]: { valid: true, sha256: shaOf('abs') },
        [`artifact:${relId}`]: { valid: true, sha256: shaOf('ok') },
        [`artifact:${failId}`]: { valid: false, status: 'stale', reason: '产物文件指纹已变化' },
      },
    },
  );
  const abs = resolved.find((item) => item.id === absId);
  assert.equal(abs.valid, true, abs.reason);
  assert.equal(abs.path, '', '绝对产物路径不得进入引用记录');
  const rel = resolved.find((item) => item.id === relId);
  assert.equal(rel.valid, true, rel.reason);
  assert.equal(rel.path, 'docs/out.md');
  const failed = resolved.find((item) => item.id === failId);
  assert.equal(failed.valid, false);
  assert.equal(failed.status, 'stale');
  assert.equal(failed.path, '', '失败产物引用移除原始路径');
  assert.equal(failed.raw, '[artifact:bad.md]');

  const records = citationsForRecord([
    { type: 'artifact', id: 'x.md', via: 'record', path: 'C:\\Users\\Alice\\x.md', valid: true },
    { type: 'artifact', id: 'y.md', via: 'record', path: 'nested/y.md', valid: true },
    {
      type: 'external',
      id: 'doc-1',
      via: 'record',
      path: 'https://user:pass@example.test/a',
      valid: false,
      status: 'unverified',
    },
  ]);
  assert.equal(records[0].path, '');
  assert.equal(records[1].path, 'nested/y.md');
  assert.equal(records[2].path, 'https://example.test/a', '外链 only 保留无 userinfo 的 http/https');
});

test('B-01 来源/provenance/public/MCP/导出：新字段完整、旧数据可读、脱敏限长', async () => {
  const sources = sanitizeSourceList([
    {
      type: 'task',
      id: 't1',
      harnessId: 'a',
      name: `任务 ${SECRET}`,
      artifacts: ['out.md'],
      runId: 'run_ok12345',
      projectId: 'prj_abcdefgh',
      status: 'COMPLETED',
    },
    { type: 'external', id: 'doc-1', title: `规范 ${SECRET}`, url: 'https://x.test' },
    { id: 't2', name: '旧来源缺 type' },
    { id: '__proto__' },
  ]);
  assert.equal(sources.length, 3);
  assert.equal(sources[0].type, 'task');
  assert.equal(sources[0].runId, 'run_ok12345');
  assert.equal(sources[0].projectId, 'prj_abcdefgh');
  assert.equal(sources[1].type, 'external');
  assert.equal(sources[2].type, 'task', '旧来源缺 type 按 task 读');
  assert.equal(JSON.stringify(sources).includes(SECRET), false);

  const provenance = sanitizeProvenanceShape({
    runId: 'run_ok12345',
    projectId: 'prj_abcdefgh',
    harnessId: `a`,
    artifacts: [{ path: 'out.md', by: 'a', at: 'now', sha256: shaOf('x'), extra: SECRET }],
  });
  assert.equal(provenance.runId, 'run_ok12345');
  assert.equal(provenance.projectId, 'prj_abcdefgh');
  assert.equal(provenance.artifacts[0].sha256, shaOf('x'));
  assert.equal(JSON.stringify(provenance).includes(SECRET), false);

  const run = {
    id: 'run_export0001',
    state: 'COMPLETED',
    mode: 'lead',
    prompt: `提示 ${SECRET}`,
    cwd: 'C:\\tmp\\work',
    harnessIds: ['a'],
    sources,
    citations: [
      {
        type: 'task',
        id: 't12345',
        raw: `[t12345] ${SECRET}`,
        valid: false,
        status: 'stale',
        reason: `原因 ${SECRET}`,
        excerpt: '',
        runId: 'run_ok12345',
        projectId: 'prj_abcdefgh',
      },
      { id: 'M1', from: 1, to: 1, valid: true, excerpt: '旧引用' },
    ],
    materials: [{ id: 'M1', name: 'note.txt', status: 'text', sha256: shaOf('x') }],
    graph: {
      tasks: [
        {
          id: 't1',
          status: 'COMPLETED',
          artifacts: ['out.md'],
          provenance: {
            runId: 'run_ok12345',
            projectId: 'prj_abcdefgh',
            harnessId: 'a',
            artifacts: [{ path: 'out.md', by: 'a', at: 'now' }],
          },
        },
      ],
    },
  };
  const pub = publicRun(run);
  assert.equal(pub.citations[0].type, 'task');
  assert.equal(pub.citations[0].id, 't12345');
  assert.equal(pub.citations[0].status, 'stale');
  assert.equal(pub.citations[0].runId, 'run_ok12345');
  assert.equal(pub.citations[1].type, 'material');
  assert.equal(pub.sources[0].runId, 'run_ok12345');
  assert.equal(pub.graph.tasks[0].provenance.runId, 'run_ok12345');
  assert.equal(JSON.stringify(pub).includes(SECRET), false);

  const mcp = formatRun(run);
  assert.match(mcp, /task:t12345/);
  assert.match(mcp, /已过期/);
  assert.match(mcp, /来源索引/);
  assert.equal(mcp.includes(SECRET), false);

  const bundle = await buildRunBundle({
    run,
    manager: { list: () => [], readArtifactBytes: async () => ({ buffer: Buffer.alloc(0) }) },
    include: ['json', 'records'],
    exportedAt: '2026-12-22T00:00:00.000Z',
  });
  const runJson = bundle.entries.find((entry) => entry.name === 'run.json').data.toString('utf8');
  const tasksJson = bundle.entries.find((entry) => entry.name === 'records/tasks.json').data.toString('utf8');
  const exported = JSON.parse(runJson);
  assert.equal(exported.citations[0].type, 'task');
  assert.equal(exported.citations[0].id, 't12345');
  assert.equal(exported.citations[0].runId, 'run_ok12345');
  assert.equal(exported.sources[0].type, 'task');
  assert.equal(tasksJson.includes('"runId": "run_ok12345"'), true);
  assert.equal(runJson.includes(SECRET), false);
  assert.equal(tasksJson.includes(SECRET), false);
});
