/**
 * C7：HTML 报告对路径字段与自由文本统一脱敏（Windows/UNC/POSIX/MSYS/\\?\ 绝对路径），
 * 保留相对路径、引用标记与 http(s) URL，不误伤中英文正文里的普通斜杠。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

import { renderRunHtmlReport } from '../src/report-html.js';

function runWith(overrides = {}) {
  return {
    id: 'run_paths00001',
    kind: 'run',
    prompt: '检查路径脱敏',
    title: '路径报告',
    mode: 'lead',
    state: 'COMPLETED',
    outcome: 'ok',
    projectId: 'prj_aaaaaaaa11111111',
    cwd: 'D:\\work\\demo',
    harnessIds: ['a'],
    createdAt: '2026-12-25T00:00:00.000Z',
    endedAt: '2026-12-25T00:01:00.000Z',
    steps: [],
    graph: { tasks: [] },
    ...overrides,
  };
}

test('C7 HTML 报告：正文/字段里的各类绝对路径统一脱敏，相对路径/引用/URL 保留', () => {
  const absolutePaths = [
    'C:\\Users\\someone\\secret\\a.md',
    'D:\\secret\\x.md',
    '\\\\server\\share\\a',
    '\\\\?\\C:\\extended\\b.txt',
    '/Users/alice/x',
    '/home/bob/y',
    '/c/Users/carol/z',
    '/tmp/private',
  ];
  const joined = absolutePaths.join(' ');
  const run = runWith({
    prompt: `路径 ${joined} 正常相对 docs/ok.md 与 [M1:1-2] 以及 https://example.test/a?q=1`,
    synthesis: { output: `汇总 ${joined} 相对 out/result.md` },
    steps: [
      {
        id: 'stp_1',
        harnessId: 'a',
        name: '步骤',
        state: 'FAILED',
        output: `正文 ${joined} 保留 docs/ok.md https://example.test/a?q=1`,
        failure: { kind: 'error', reason: `失败 /home/bob/y` },
        error: `错误 C:\\Users\\someone\\secret\\a.md`,
      },
    ],
    quality: {
      verdict: 'attention',
      summary: `质量 /Users/alice/x`,
      ruleChecks: { checks: [{ id: 'c1', level: 'warn', taskId: 't1', detail: '明细 /tmp/private' }] },
      modelReview: {
        verdict: 'needs_revision',
        notes: `备注 C:\\Users\\someone\\x`,
        actionable: '建议 D:\\secret\\y',
      },
    },
    graph: {
      tasks: [
        {
          id: 't1',
          title: '任务',
          error: '\\\\server\\share\\a',
          reviews: [
            {
              status: 'needs_revision',
              reviewerId: 'b',
              summary: '摘要 /home/bob/y',
              issues: ['问题 C:\\Users\\someone\\secret'],
              unverified: ['未验 /c/Users/carol/z'],
            },
          ],
        },
      ],
    },
    citations: {
      items: [
        {
          marker: '[M1]',
          source: 'https://example.test/a?q=1',
          path: 'D:\\secret\\x.md',
          note: '备注 /Users/alice/x',
          excerpt: '摘录 \\\\?\\C:\\extended\\b.txt',
        },
      ],
    },
    materials: [{ id: 'M1', name: '材料 D:\\secret\\x.md', path: '/tmp/private' }],
    sources: [
      { type: 'task', id: 't1', path: '\\\\?\\C:\\extended\\b.txt', url: 'https://example.test/a?q=1' },
    ],
    userDecision: { decision: 'modified', note: '备注 /home/bob/y', at: '2026-12-25T00:02:00.000Z' },
  });
  const html = renderRunHtmlReport({
    run,
    artifacts: [
      {
        artifactId: 'art_1',
        name: 'a.md',
        path: 'D:\\secret\\x.md',
        size: 10,
        mediaType: 'text/markdown',
      },
    ],
    exportedAt: '2026-12-25T00:03:00.000Z',
  });
  for (const needle of [
    'C:\\Users\\someone',
    'someone\\secret',
    'D:\\secret',
    'server\\share',
    '\\\\?\\C:',
    'extended\\b.txt',
    '/Users/alice',
    '/home/bob',
    '/c/Users/carol',
    'carol',
    '/tmp/private',
  ]) {
    const at = html.indexOf(needle);
    assert.equal(
      at,
      -1,
      `报告不应包含绝对路径片段：${needle}；片段：${at < 0 ? '' : html.slice(Math.max(0, at - 100), at + 100)}`,
    );
  }
  assert.ok(html.includes('[已隐藏:路径]'), '绝对路径应替换为占位符');
  assert.ok(html.includes('docs/ok.md'), '相对路径应保留');
  assert.ok(html.includes('out/result.md'), '相对产物路径应保留');
  assert.ok(html.includes('[M1:1-2]'), '引用标记应保留');
  assert.ok(html.includes('https://example.test/a?q=1'), 'http(s) URL 应保留');
  assert.match(html, /凭据、令牌与绝对路径/);
});

test('C7 HTML 报告：主目录与运行目录折叠、普通正文斜杠不误伤、XSS 仍转义', () => {
  const home = os.homedir();
  const cwd = path.join(home, 'workspace', 'demo');
  const run = runWith({
    cwd,
    prompt: '结论/建议 与 foo / bar 以及 const x = a / b; 保持原样 <script>alert(1)</script>',
    steps: [
      {
        id: 'stp_1',
        harnessId: 'a',
        name: '步骤',
        state: 'COMPLETED',
        output: '常量 a/b、JSON/XML、src/foo.js、1/2 都保留',
      },
    ],
  });
  const html = renderRunHtmlReport({
    run,
    artifacts: [
      {
        artifactId: 'art_rel',
        name: 'a.md',
        path: path.join(cwd, 'out', 'a.md'),
        size: 10,
        mediaType: 'text/markdown',
      },
    ],
    exportedAt: '2026-12-25T00:03:00.000Z',
  });
  assert.equal(html.includes(home), false, '不应暴露主目录绝对前缀');
  assert.ok(html.includes('~'), '主目录应折叠为 ~');
  assert.match(html, /out[\\/]+a\.md/);
  assert.ok(html.includes('结论/建议'));
  assert.ok(html.includes('foo / bar'));
  assert.ok(html.includes('const x = a / b;'));
  assert.ok(html.includes('a/b'));
  assert.ok(html.includes('src/foo.js'));
  assert.equal(html.includes('<script>alert(1)</script>'), false);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});
