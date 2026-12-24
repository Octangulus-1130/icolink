/**
 * B-04 溯源报告安全回归：
 * - Markdown 代码围栏动态加长、表格单元转义 `|`/换行、阻断原始 HTML 注入；
 * - prompt/error/note/最终结论/复核字段里的绝对路径与宿主 cwd 被安全占位；
 * - 环境样式凭据被脱敏，材料正文/密钥不进入报告；
 * - /provenance 路由鉴权、sanitized 读取与 run id 校验一致。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildProvenanceReport } from '../src/provenance-report.js';
import { renderProvenanceReport } from '../src/provenance-markdown.js';
import { sanitizeReportText, sanitizeReportValue, fileStateOf } from '../src/provenance-shape.js';
import { safeExternalUrl } from '../src/citations.js';
import { safeExternalLink } from '../public/evidence-view.js';
import { startServer } from '../src/server.js';

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-provsec-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function walkStrings(value, fn) {
  if (typeof value === 'string') {
    fn(value);
    return;
  }
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) walkStrings(item, fn);
    return;
  }
  for (const item of Object.values(value)) walkStrings(item, fn);
}

test('B-04 安全：Markdown 围栏动态加长、HTML 不原样输出、表格管道/换行被转义', (t) => {
  const dir = tempDir(t);
  const run = {
    id: 'run_fence001',
    prompt: '任务说明\n```\n<script>alert("x")</script>\n```\n结束 <img src=x onerror=alert(1)>',
    mode: 'lead',
    state: 'COMPLETED',
    outcome: 'ok',
    cwd: dir,
    harnessIds: ['h1'],
    createdAt: '2026-12-08T00:00:00.000Z',
    endedAt: '2026-12-08T00:10:00.000Z',
    synthesis: {
      id: 'syn_fence01',
      harnessId: 'h1',
      state: 'COMPLETED',
      output: '结论\n````\n<iframe src="https://evil.test"></iframe>\n````\n完',
    },
    graph: {
      tasks: [
        {
          id: 't1',
          status: 'COMPLETED',
          assignedHarness: 'gen|erator',
          artifacts: ['a|b.md'],
        },
      ],
    },
    artifacts: [{ path: 'a|b.md', taskId: 't1', harnessId: 'gen|erator' }],
  };
  const report = buildProvenanceReport({ run, exportedAt: '2026-12-08T03:00:00.000Z' });
  const markdown = renderProvenanceReport(report);

  // prompt 最长反引号串是 3 -> 4 个反引号；最终结论最长 4 -> 5 个反引号。
  assert.match(markdown, /^````text$/m);
  assert.match(markdown, /^`````text$/m);
  assert.equal(markdown.includes('<script>'), false, '原始 script 标签不得出现');
  assert.equal(markdown.includes('<img '), false, '原始 img 标签不得出现');
  assert.equal(markdown.includes('<iframe'), false, '围栏内容里的 HTML 也必须转义');
  assert.ok(markdown.includes('&lt;script&gt;'));
  assert.ok(markdown.includes('&lt;iframe'));

  // 表格单元里的 | 必须转义，换行必须压成空格，不能撑出额外列/行。
  const row = markdown.split('\n').find((line) => line.includes('a\\|b.md') && line.startsWith('| '));
  assert.ok(row, '找不到产物表格行');
  assert.ok(row.includes('`a\\|b.md`'), row);
  assert.ok(row.includes('gen\\|erator'), row);
  assert.equal(row.split(/(?<!\\)\|/).length, 7, '5 列表格行只能有 6 个有效分隔管道');

  const newlineReport = {
    overview: { title: '标题\n注入?', runId: 'run_newline1' },
    finalConclusion: { available: false },
    outputFiles: [
      {
        path: 'odd|name\nnext.md',
        generator: 'g|h',
        generatedAt: 'now',
        currentState: 'present',
      },
    ],
  };
  const nl = renderProvenanceReport(newlineReport);
  const nlRow = nl.split('\n').find((line) => line.includes('odd\\|name'));
  assert.ok(nlRow, nl);
  assert.equal(nlRow.includes('next.md'), true);
  assert.equal(nlRow.split(/(?<!\\)\|/).length, 7);

  // 多行 HTML 标签同样不原样输出；revisions 进入 Markdown 前必须先转义。
  const multi = renderProvenanceReport({
    overview: {
      title: '多行 <img\nsrc=x\nonerror=alert(1)>',
      runId: 'run_multi0001',
      prompt: '<script\n>alert(1)</script>',
    },
    finalConclusion: { available: true, text: '<iframe\nsrc="x"></iframe>' },
    reviewRecords: [
      {
        taskId: 't1',
        title: '任务',
        executor: 'a',
        reviewer: 'b',
        policy: 'different-harness',
        independenceOk: true,
        revisions: ['1<script>alert(1)</script>', '2'],
        revisionCount: 2,
        finalReview: { status: 'PASS', criteria: [], issues: [], unverified: [] },
      },
    ],
  });
  assert.equal(multi.includes('<script'), false);
  assert.equal(multi.includes('<img'), false);
  assert.equal(multi.includes('<iframe'), false);
  assert.ok(multi.includes('&lt;script'));
  assert.ok(multi.includes('&lt;img'));
  assert.ok(multi.includes('&lt;iframe'));
  assert.ok(multi.includes('1&lt;script&gt;'));
  assert.ok(multi.includes('&lt;/script&gt;'));
});

test('B-04 安全：自由文本中的绝对路径（Windows/UNC/POSIX/cwd）与环境凭据被脱敏', (t) => {
  const dir = tempDir(t);
  const winPath = 'C:\\Users\\Alice\\proj\\secret.txt';
  const uncPath = '\\\\server\\share\\secret.txt';
  const posixPath = '/home/alice/.ssh/id_rsa';
  const envSecret = 'plain-secret-value-123';
  const awsSecret = 'aws-secret-value';
  const dbPassword = 'hunter2';
  const tokenValue = 'plain-token-value';
  const run = {
    id: 'run_redact01',
    projectId: 'prj_ab12cd34',
    prompt: `cwd=${dir} win=${winPath} unc=${uncPath} posix=${posixPath} OPENAI_API_KEY=${envSecret} AWS_SECRET_ACCESS_KEY="${awsSecret}" export DB_PASSWORD='${dbPassword}'`,
    mode: 'lead',
    state: 'COMPLETED',
    outcome: 'ok',
    cwd: dir,
    harnessIds: ['alpha'],
    note: `运行备注 ${dir}\\out 与 ${posixPath}`,
    materials: [
      {
        id: 'M1',
        name: 'req.txt',
        status: 'text',
        path: 'req.txt',
        text: 'FULL_MATERIAL_BODY_SHOULD_NOT_APPEAR',
        truncated: false,
        sha256: 'a'.repeat(64),
      },
    ],
    sources: [
      {
        type: 'external',
        id: 'doc-1',
        title: '外部规范',
        url: 'https://example.test/spec',
      },
    ],
    citations: [
      {
        type: 'material',
        id: 'M1',
        raw: '[M1:1]',
        from: 1,
        to: 1,
        valid: true,
        status: 'valid',
        reason: '',
        excerpt: `摘录 ${winPath} 与 ${posixPath}`,
        path: winPath,
        sha256: 'a'.repeat(64),
      },
    ],
    quality: {
      verdict: 'attention',
      summary: `检查 ${dir}\\build\\x`,
      reasons: [`/etc/passwd ${uncPath}`],
    },
    graph: {
      tasks: [
        {
          id: 't1',
          title: '实现',
          status: 'COMPLETED',
          assignedHarness: 'alpha',
          artifacts: ['notes.md'],
          error: `失败 ${dir}\\logs\\err.txt`,
          provenance: {
            runId: 'run_redact01',
            harnessId: 'alpha',
            tracked: true,
            artifacts: [{ path: 'notes.md', by: 'alpha', at: 'now' }],
          },
          reviews: [
            {
              revision: 1,
              status: 'PASS',
              reviewerId: 'beta',
              policy: 'different-harness',
              independenceOk: true,
              summary: `复核 ${winPath}`,
              reason: `查看 ${uncPath}`,
              approvedArtifacts: [winPath, 'docs/ok.md'],
              unverified: [`/var/lib/secret`],
              problems: [`${dir}\\checkpoint`],
              criteria: [{ name: '路径', status: 'PASS', reason: posixPath }],
              issues: [
                {
                  id: 'issue-1',
                  severity: 'low',
                  description: `环境 TOKEN=${tokenValue}`,
                  suggestion: `/opt/secret/fix`,
                },
              ],
            },
          ],
        },
      ],
    },
    synthesis: {
      id: 'syn_redact01',
      harnessId: 'alpha',
      state: 'COMPLETED',
      output: `结论 ${dir} /opt/secret/file.txt TOKEN=${tokenValue} [M1:1]`,
    },
    artifacts: [{ path: 'notes.md', taskId: 't1', harnessId: 'alpha' }],
  };
  const report = buildProvenanceReport({ run, exportedAt: '2026-12-08T03:00:00.000Z' });
  const markdown = renderProvenanceReport(report);
  const forbidden = [
    dir,
    'C:\\Users\\Alice',
    '\\\\server\\share',
    '/home/alice',
    '/opt/secret',
    '/var/lib/secret',
    '/etc/passwd',
    envSecret,
    awsSecret,
    dbPassword,
    tokenValue,
    'FULL_MATERIAL_BODY_SHOULD_NOT_APPEAR',
  ];
  const strings = [];
  walkStrings(report, (value) => strings.push(value));
  for (const value of forbidden) {
    assert.equal(
      strings.some((item) => item.includes(value)),
      false,
      `报告对象泄漏：${value}`,
    );
    assert.equal(markdown.includes(value), false, `Markdown 泄漏：${value}`);
  }
  assert.ok(markdown.includes('[已隐藏:路径]'), '绝对路径应替换为安全占位');
  assert.ok(markdown.includes('[已隐藏:凭据]'), '环境凭据应脱敏');
  const output = report.outputFiles.find((item) => item.path === 'notes.md');
  assert.ok(output, '产物相对路径必须保留');
  assert.equal(output.generator, 'alpha');
  const approved = report.reviewRecords[0].finalReview.approvedArtifacts;
  assert.ok(approved.includes('docs/ok.md'), '相对产物路径必须保留');
  assert.equal(
    approved.some((item) => item.includes('Alice')),
    false,
  );
  assert.equal(report.limits.unverifiedExternal[0].url, 'https://example.test/spec');
});

test('B-04 安全：凭据整值脱敏、URL query 脱敏且保留其余参数/显示，路径变体整段隐藏', () => {
  const authCases = [
    ['Authorization: Basic dXNlcjpwYXNz', ['dXNlcjpwYXNz', 'Basic']],
    ['Authorization: Token abc def ghi', ['abc', 'def', 'ghi']],
    ['Authorization: Bearer short', ['short']],
    ['Authorization: "Bearer short token"', ['short', 'token']],
    ['-H "Authorization: Basic dXNlcjpwYXNz" https://x.test/?q=1', ['dXNlcjpwYXNz']],
    ['{"apiKey": "secret with spaces"}', ['secret', 'spaces']],
    ['export OPENAI_API_KEY="abc def"', ['abc', 'def']],
  ];
  for (const [input, secrets] of authCases) {
    const out = sanitizeReportText(input, 300);
    for (const secret of secrets) {
      assert.equal(out.includes(secret), false, `${input} 泄漏 ${secret} -> ${out}`);
    }
    assert.match(out, /\[已隐藏:凭据\]/);
  }
  const curl = sanitizeReportText('-H "Authorization: Basic dXNlcjpwYXNz" https://x.test/?q=1', 300);
  assert.match(curl, /https:\/\/x\.test\/\?q=1/, '不能吞掉授权头之后的 URL');

  const urlCases = [
    'https://x.test/a?token=abc&q=1',
    'https://x.test/a?q=1&access_token=abc&state=ok',
    'https://x.test/a?api_key=abc&page=2#auth=abc&view=1',
  ];
  for (const url of urlCases) {
    const out = sanitizeReportText(url, 300);
    assert.equal(out.includes('abc'), false, out);
    assert.match(out, /\[已隐藏:凭据\]/);
    assert.match(out, /q=1|state=ok|page=2/, 'URL 其余参数不能丢');
  }
  const consistent = [
    'https://user:pass@example.test/spec?token=abc&q=1',
    'https://example.test/a?q=1&access_token=secret#view=1',
    'http://example.test/a?api_key=k&x=y',
  ];
  for (const url of consistent) {
    assert.equal(safeExternalUrl(url), safeExternalLink(url), url);
    assert.equal(safeExternalLink(url) === '' || safeExternalLink(url).includes('abc'), false);
    assert.equal(safeExternalUrl(url) === '' || safeExternalUrl(url).includes('secret'), false);
  }

  const pathCases = [
    'file:/etc/passwd',
    'file://host/share/secret.txt',
    'file:///C:/Program Files/My App/secret.txt',
    'C:\\Program Files (x86)\\My App\\secret file.txt',
    '\\\\server\\share\\My Folder\\secret file.txt',
    '/home/alice/My Documents/secret file.txt',
    'C:\\My Folder',
  ];
  for (const pathText of pathCases) {
    const out = sanitizeReportText(`before ${pathText} after`, 300);
    assert.match(out, /\[已隐藏:路径\]/, pathText);
    for (const piece of ['passwd', 'secret', 'Alice', 'My Folder', 'Program Files', 'host/share']) {
      if (pathText.includes(piece)) assert.equal(out.includes(piece), false, `${pathText} -> ${out}`);
    }
    assert.equal(out.startsWith('before '), true);
  }
  for (const relative of ['docs/ok.md', './local/file.txt', 'output/relative name.md']) {
    assert.equal(sanitizeReportText(relative, 300), relative, '相对路径必须保留');
  }
});

test('B-04 安全：reviewer/failure 等嵌套 JSON 字段递归脱敏，secret 与路径都不出现', (t) => {
  const dir = tempDir(t);
  const nestedSecret = 'nested-secret-value-123';
  const failure = {
    kind: 'auth',
    reason: JSON.stringify({
      reviewer: 'C:\\Users\\Alice\\reviewer.txt',
      token: nestedSecret,
      note: 'Authorization: Bearer short token',
    }),
    nested: {
      apiKey: `secret with spaces ${nestedSecret}`,
      path: '/home/alice/My Documents/private.txt',
      url: 'https://x.test/?access_token=abc&q=1',
    },
  };
  const run = {
    id: 'run_nested01',
    prompt: '嵌套字段测试',
    mode: 'lead',
    state: 'COMPLETED',
    outcome: 'ok',
    cwd: dir,
    harnessIds: ['a'],
    graph: {
      tasks: [
        {
          id: 't1',
          title: '任务',
          status: 'COMPLETED',
          assignedHarness: 'a',
          reviews: [
            {
              revision: 1,
              status: 'PASS',
              executorId: 'C:\\Users\\Alice\\executor.txt',
              reviewerId: '/home/alice/reviewer',
              policy: 'different-harness',
              independenceOk: true,
              summary: 'Authorization: Basic dXNlcjpwYXNz',
              approvedArtifacts: ['C:\\Users\\Alice\\secret.txt', 'docs/ok.md'],
              criteria: [],
              issues: [
                {
                  id: 'issue-1',
                  severity: 'high',
                  description: `token=${nestedSecret}`,
                  suggestion: 'file://host/share/x',
                },
              ],
              unverified: [],
              problems: [],
            },
          ],
        },
      ],
    },
    synthesis: {
      id: 'syn_nested01',
      harnessId: 'a',
      state: 'FAILED',
      error: 'failed C:\\Users\\Alice\\error.txt',
      failure,
    },
  };
  const report = buildProvenanceReport({ run, exportedAt: '2026-12-08T03:00:00.000Z' });
  const markdown = renderProvenanceReport(report);
  const strings = [];
  walkStrings(report, (value) => strings.push(value));
  for (const forbidden of [
    nestedSecret,
    'C:\\Users\\Alice',
    'dXNlcjpwYXNz',
    'short token',
    'My Documents',
    'access_token=abc',
    'secret.txt',
  ]) {
    assert.equal(
      strings.some((item) => item.includes(forbidden)),
      false,
      forbidden,
    );
    assert.equal(markdown.includes(forbidden), false, forbidden);
  }
  const cleaned = sanitizeReportValue({
    apiKey: `secret with spaces ${nestedSecret}`,
    nested: { path: 'C:\\Users\\Alice\\My Documents\\x.txt' },
    list: ['https://x.test/?token=abc&q=1'],
  });
  const serialized = JSON.stringify(cleaned);
  assert.equal(serialized.includes(nestedSecret), false);
  assert.equal(serialized.includes('Alice'), false);
  assert.equal(serialized.includes('token=abc'), false);
  assert.equal(serialized.includes('q=1'), true);
});

test('B-04 安全：输出文件状态探测不跟随符号链接，缺目录/越界降级', (t) => {
  const dir = tempDir(t);
  const outside = tempDir(t);
  fs.writeFileSync(path.join(dir, 'real.txt'), 'ok');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside');
  const run = { cwd: dir };
  assert.equal(fileStateOf(run, 'real.txt'), 'present');
  assert.equal(fileStateOf(run, 'missing.txt'), 'missing');
  assert.equal(fileStateOf(run, '../secret.txt'), 'unknown');
  assert.equal(fileStateOf({ cwd: '' }, 'real.txt'), 'unknown');
  let linkedFile = true;
  try {
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(dir, 'link.txt'), 'file');
  } catch {
    linkedFile = false;
  }
  if (linkedFile) assert.equal(fileStateOf(run, 'link.txt'), 'unverified');
  let linkedDir = true;
  try {
    fs.symlinkSync(outside, path.join(dir, 'linkdir'), 'junction');
  } catch {
    try {
      fs.symlinkSync(outside, path.join(dir, 'linkdir'), 'dir');
    } catch {
      linkedDir = false;
    }
  }
  if (linkedDir) {
    const state = fileStateOf(run, 'linkdir/secret.txt');
    assert.equal(state, 'unverified', '不能跟随中间目录符号链接探测外部文件');
    assert.notEqual(state, 'present');
  }
});

test('B-04 路由安全：/provenance 需要鉴权，只读不重建索引，sanitized 读取且 run id 边界一致', async (t) => {
  const root = tempDir(t);
  const longId = `run_${'a'.repeat(40)}`;
  const tooLongId = `run_${'a'.repeat(41)}`;
  let indexCalls = 0;
  const rawRun = {
    id: longId,
    prompt: '旧任务 C:\\Users\\Alice\\secret.txt',
    mode: 'lead',
    cwd: root,
    harnessIds: ['alpha'],
    state: 'COMPLETED',
    outcome: 'ok',
    createdAt: '2026-12-08T00:00:00.000Z',
    endedAt: '2026-12-08T00:05:00.000Z',
  };
  const core = {
    store: {
      file: path.join(root, 'sessions.json'),
      get: () => null,
      storage: { readRun: (id) => (id === longId ? rawRun : null) },
      list: () => [],
    },
    projects: { get: () => null, rootsFor: () => [root], list: () => [] },
    artifacts: {
      list: () => [],
      indexRun: async () => {
        indexCalls += 1;
        return { artifacts: [], skipped: [] };
      },
      stats: () => ({}),
    },
    orchestrator: { knowledgeOf: () => ({ entries: [] }), queueStats: () => ({}) },
    board: { snapshot: () => ({ entries: [] }) },
    config: {
      settings: { workspaceRoots: [root], allowFullAccess: false },
      listHarnessesAsync: async () => [],
      secretsSummary: () => ({ detected: [], missing: [] }),
    },
  };
  const token = 'provsec-token-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const auth = { Authorization: `Bearer ${token}` };

  for (const suffix of ['/provenance.md', '/provenance.json']) {
    const anonymous = await fetch(`${base}/api/runs/${longId}${suffix}`);
    assert.equal(anonymous.status, 401, `${suffix} 必须要求鉴权`);
  }
  const json = await fetch(`${base}/api/runs/${longId}/provenance.json`, { headers: auth });
  assert.equal(json.status, 200, 'readSanitizedRun 应从磁盘存储读取历史运行');
  const report = await json.json();
  assert.equal(report.overview.runId, longId);
  assert.equal(JSON.stringify(report).includes('C:\\\\Users\\\\Alice'), false);
  assert.equal(report.overview.prompt.includes('[已隐藏:路径]'), true);
  assert.equal(report.overview.prompt.includes('Alice'), false);

  const md = await fetch(`${base}/api/runs/${longId}/provenance.md`, { headers: auth });
  assert.equal(md.status, 200);
  const markdown = await md.text();
  assert.equal(markdown.includes('C:\\\\Users\\\\Alice'), false);
  assert.equal(markdown.includes('Alice'), false);
  assert.equal(markdown.includes('[已隐藏:路径]'), true);

  const bad = await fetch(`${base}/api/runs/${tooLongId}/provenance.json`, { headers: auth });
  assert.equal(bad.status, 404, '超出存储 ID 边界的 run id 不应命中路由');
  assert.equal(indexCalls, 0, 'GET /provenance 必须只读，不能触发 indexRun 写盘');
});
