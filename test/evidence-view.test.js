/**
 * B-03 前端证据视图的纯数据测试。
 *
 * 不依赖 DOM：token 识别、引用状态判定、旧记录降级与分组计数都在这里固定，
 * 确保界面上的「有效 / 无效 / 已过期 / 未验证 / UNREVIEWED」不是靠猜的。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  citationRange,
  citationRecordKey,
  citationStatusOf,
  collectEvidence,
  findCitationRecord,
  parseCitationTokens,
  safeExternalLink,
  taskStatusTone,
} from '../public/evidence-view.js';
import { parseCitations } from '../src/citations.js';

test('B-03 token 解析：四类引用与旧 [M] 写法都能识别，普通方括号忽略', () => {
  const text =
    '结论 [M1:12-18] 与 [M2] 见 [t1] [task:t2] [artifact:docs/a.md:3-4] [art_0123456789abcdef] [external:doc-1] 以及 [结论]';
  const tokens = parseCitationTokens(text, { sources: [{ type: 'task', id: 't2' }] });
  assert.deepEqual(
    tokens.map((item) => `${item.type}:${item.id}:${item.from}-${item.to}`),
    [
      'material:M1:12-18',
      'material:M2:0-0',
      'task:t1:0-0',
      'task:t2:0-0',
      'artifact:docs/a.md:3-4',
      'artifact:art_0123456789abcdef:0-0',
      'external:doc-1:0-0',
    ],
  );
  for (const token of tokens) {
    assert.equal(text.slice(token.start, token.end), token.raw);
  }
  assert.equal(parseCitationTokens('[../secret] [M01x] [javascript:alert(1)]').length, 0);
});

test('B-03 引用状态与记录匹配：valid/invalid/stale/unverified 和缺失记录', () => {
  const run = {
    citations: [
      {
        type: 'material',
        id: 'M1',
        raw: '[M1:1]',
        from: 1,
        to: 1,
        valid: true,
        status: 'valid',
        excerpt: '正文',
      },
      {
        type: 'material',
        id: 'M2',
        raw: '[M2:1]',
        from: 1,
        to: 1,
        valid: false,
        status: 'stale',
        reason: '文件指纹变化',
      },
      {
        type: 'material',
        id: 'M3',
        raw: '[M3]',
        from: 0,
        to: 0,
        valid: false,
        status: 'invalid',
        reason: '没有这个材料编号',
      },
      {
        type: 'external',
        id: 'doc-1',
        raw: '[external:doc-1]',
        from: 0,
        to: 0,
        valid: false,
        status: 'unverified',
        reason: '外部来源尚无可验证闭环',
        path: 'https://example.test/spec',
      },
    ],
  };
  const [m1, m2, m3, ext] = run.citations;
  assert.equal(citationStatusOf(m1), 'valid');
  assert.equal(citationStatusOf(m2), 'stale');
  assert.equal(citationStatusOf(m3), 'invalid');
  assert.equal(citationStatusOf(ext), 'unverified');
  assert.equal(citationStatusOf(null, { type: 'material', id: 'M9' }), 'unverified');
  assert.equal(citationStatusOf({ type: 'external', status: 'unverified' }), 'unverified');

  const token = { type: 'material', id: 'M1', from: 1, to: 1, raw: '[M1:1]' };
  assert.equal(findCitationRecord(run, token), m1);
  assert.equal(findCitationRecord(run, { type: 'material', id: 'M9', from: 1, to: 1 }), null);
  assert.equal(citationRecordKey(m1), 'material:M1:1-1');
  assert.equal(citationRange(m1), '1');
  assert.equal(citationRange({ from: 12, to: 18 }), '12-18');
  assert.equal(citationRange({ from: 0, to: 0 }), '');
});

test('B-03 collectEvidence 聚合引用/来源/任务复核/材料/产物/外部与旧记录降级', () => {
  const empty = collectEvidence({ id: 'run_old0001', state: 'COMPLETED' });
  assert.equal(empty.hasAny, false);
  assert.deepEqual(empty.citations, []);
  assert.deepEqual(empty.tasks, []);
  assert.deepEqual(empty.materials, []);
  assert.deepEqual(empty.artifacts, []);
  assert.deepEqual(empty.external, []);
  assert.equal(empty.reviewSummary.unreviewed, 0);

  const run = {
    id: 'run_ev00001',
    citations: [
      { type: 'material', id: 'M1', raw: '[M1:1]', from: 1, to: 1, valid: true, status: 'valid' },
      {
        type: 'task',
        id: 't1',
        raw: '[t1]',
        from: 0,
        to: 0,
        valid: false,
        status: 'invalid',
        reason: '没有来源',
      },
      {
        type: 'external',
        id: 'doc-1',
        raw: '[external:doc-1]',
        valid: false,
        status: 'unverified',
        path: 'https://example.test/spec',
      },
    ],
    sources: [
      { type: 'task', id: 't1', harnessId: 'a', artifacts: ['out.md'], artifactCount: 1 },
      { type: 'external', id: 'doc-1', name: '规范', url: 'https://example.test/spec' },
    ],
    graph: {
      tasks: [
        {
          id: 't1',
          title: '写报告',
          status: 'COMPLETED',
          assignedHarness: 'a',
          artifacts: ['out.md'],
          provenance: {
            runId: 'run_ev00001',
            harnessId: 'a',
            tracked: true,
            artifactCount: 1,
            artifacts: [{ path: 'out.md' }],
          },
          reviews: [
            {
              revision: 1,
              status: 'PASS',
              reviewerId: 'b',
              policy: 'different-harness',
              independenceOk: true,
              criteria: [{ name: '正确性', status: 'PASS' }],
            },
          ],
        },
        { id: 't2', title: '旧任务', status: 'FAILED' },
      ],
    },
    materials: [
      {
        id: 'M1',
        name: '需求.txt',
        status: 'text',
        reasonCode: 'material_text',
        textChars: 20,
        sha256: 'a'.repeat(64),
        truncated: false,
      },
    ],
    artifacts: [{ path: 'out.md', taskId: 't1', harnessId: 'a', shared: false, claimedBy: '' }],
    quality: { verdict: 'attention', summary: '需要留意' },
  };
  const data = collectEvidence(run);
  assert.equal(data.hasAny, true);
  assert.equal(data.citations.length, 3);
  assert.equal(data.counts.valid, 1);
  assert.equal(data.counts.invalid, 1);
  assert.equal(data.counts.unverified, 1);
  assert.equal(data.counts.invalidTotal, 2);
  assert.equal(data.counts.tasks, 2);
  assert.equal(data.counts.materials, 1);
  assert.equal(data.counts.artifacts, 1);
  assert.equal(data.counts.external, 1);
  assert.equal(data.tasks[0].provenance.runId, 'run_ev00001');
  assert.equal(data.tasks[0].review.status, 'PASS');
  assert.equal(data.tasks[0].review.independenceOk, true);
  assert.equal(data.tasks[0].review.revisions[0], 1);
  assert.equal(data.tasks[1].provenance, null);
  assert.equal(data.tasks[1].review.status, 'UNREVIEWED');
  assert.equal(data.tasks[1].review.hasReview, false);
  assert.equal(data.reviewSummary.total, 2);
  assert.equal(data.reviewSummary.reviewed, 1);
  assert.equal(data.reviewSummary.unreviewed, 1);
  assert.equal(data.external[0].title, '规范');
  assert.equal(data.external[0].statusKey, 'unverified');
  assert.equal(data.materials[0].reasonCode, 'material_text');
  assert.equal(data.quality.verdict, 'attention');
});

test('B-03 客户端/服务端引用解析边界对齐（控制符、known 集合、最大条数）', () => {
  const text = [
    '[M1:1-2]',
    '[t1]',
    '[task:t2]',
    '[artifact:docs/out.md:3-4]',
    '[art_0123456789abcdef]',
    '[external:doc-1]',
    '[ext:doc-2]',
    '[material:M3:5]',
    '[M1:0]',
    '[artifact:../x]',
    '[external:../bad]',
    '[material:M2\t:1]',
    '[结论]',
    '[KNOWN-T]',
    '[KNOWN-A]',
    '[KNOWN-E]',
    '[M-extra]',
  ].join(' ');
  const options = {
    sources: [
      { type: 'task', id: 't2' },
      { type: 'material', id: 'SHOULD_IGNORE' },
      { type: 'artifact', id: 'known/a.md' },
    ],
    taskIds: ['KNOWN-T'],
    artifactIds: new Set(['KNOWN-A']),
    externalIds: ['KNOWN-E'],
  };
  const server = parseCitations(text, options);
  const client = parseCitationTokens(text, options);
  const clientUnique = [];
  const seen = new Set();
  for (const token of client) {
    const key = `${token.type}:${token.id}:${token.from}-${token.to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    clientUnique.push({
      type: token.type,
      id: token.id,
      from: token.from,
      to: token.to,
    });
  }
  assert.deepEqual(
    clientUnique,
    server.map(({ type, id, from, to }) => ({ type, id, from, to })),
  );
  assert.equal(
    clientUnique.some((item) => item.id === 'SHOULD_IGNORE'),
    false,
  );
  assert.equal(
    clientUnique.some((item) => item.id === 'M2'),
    false,
    '控制符 token 应被拒绝',
  );

  // 服务端最多保留 32 条；客户端同样只装饰前 32 条。
  const many = Array.from({ length: 40 }, (_, index) => `[M${index + 1}]`).join(' ');
  assert.equal(parseCitations(many).length, 32);
  assert.equal(parseCitationTokens(many).length, 32);
});

test('B-03 外链剥离 userinfo、拒绝不安全协议；任务状态配色不把失败冒充成功', () => {
  assert.equal(safeExternalLink('https://example.test/spec'), 'https://example.test/spec');
  assert.equal(safeExternalLink('https://user:pass@example.test/spec?q=1'), 'https://example.test/spec?q=1');
  assert.equal(safeExternalLink('http://user@example.test/'), 'http://example.test/');
  assert.equal(safeExternalLink('javascript:alert(1)'), '');
  assert.equal(safeExternalLink('file:///etc/passwd'), '');
  assert.equal(safeExternalLink('data:text/plain,abc'), '');
  assert.equal(safeExternalLink('https://example.test/a b'), '');
  assert.equal(safeExternalLink('https://example.test/\u0000x'), '');

  assert.equal(taskStatusTone('COMPLETED'), 'valid');
  assert.equal(taskStatusTone('FAILED'), 'invalid');
  assert.equal(taskStatusTone('TIMED_OUT'), 'invalid');
  assert.equal(taskStatusTone('BLOCKED'), 'invalid');
  assert.equal(taskStatusTone('CANCELLED'), 'stale');
  assert.equal(taskStatusTone('SKIPPED'), 'stale');
  assert.equal(taskStatusTone('RUNNING'), 'pending');
  assert.equal(taskStatusTone(''), 'pending');

  const css = fs.readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
  const blockAt = (needle) => {
    const at = css.indexOf(needle);
    if (at < 0) return '';
    const end = css.indexOf('}', at);
    return end < 0 ? '' : css.slice(at, end + 1);
  };
  const invalid = blockAt('.ev-status.is-invalid');
  assert.match(invalid, /var\(--err\)/);
  assert.doesNotMatch(invalid, /var\(--ok\)/);
  const warn = blockAt('.ev-status.is-stale,');
  assert.match(warn, /\.ev-status\.is-unverified/);
  assert.match(warn, /var\(--warn\)/);
  assert.doesNotMatch(warn, /var\(--ok\)/);
  assert.doesNotMatch(blockAt('.ev-status.is-pending'), /var\(--ok\)/);
});
