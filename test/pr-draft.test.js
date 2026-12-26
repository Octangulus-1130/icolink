import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildPrDraft } from '../src/pr-draft.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function sampleRun(overrides = {}) {
  return {
    id: 'run_prdraft01',
    title: '修复登录并加测试',
    prompt: '修复登录问题 token=sk-live-secret-1234567890abcdef 不要泄露',
    mode: 'lead',
    state: 'COMPLETED',
    outcome: 'ok',
    cwd: 'C:\\Users\\alice\\project',
    workspace: 'C:\\Users\\alice\\project',
    harnessIds: ['codex'],
    createdAt: '2026-12-26T01:00:00.000Z',
    endedAt: '2026-12-26T01:02:00.000Z',
    synthesis: {
      output:
        '登录问题已修复。文件位于 C:\\Users\\alice\\project\\out\\result.md，注意 authorization: Bearer abcdefghijklmnop 与 /Users/bob/private.txt',
    },
    steps: [
      {
        id: 'stp_1',
        name: '实现',
        harnessId: 'codex',
        state: 'COMPLETED',
        output: '改好了，见 out/result.md（绝对路径 D:\\secret\\x.md 不应出现）',
      },
    ],
    userDecision: {
      decision: 'accepted',
      note: '可以合并，别带 sk-live-secret-1234567890abcdef',
      at: '2026-12-26T01:03:00.000Z',
    },
    graph: {
      tasks: [
        {
          id: 't1',
          title: '实现',
          reviews: [
            {
              status: 'PASSED',
              reviewerId: 'verify',
              summary: '复核通过，路径 \\\\server\\share\\a 和 /home/bob/y 已忽略',
              unverified: ['没有跑真实浏览器测试'],
            },
          ],
        },
      ],
    },
    quality: { verdict: 'ok', summary: '整体通过', ruleChecks: { checks: [] } },
    artifacts: [{ path: 'C:\\Users\\alice\\project\\out\\result.md', name: 'result.md' }],
    ...overrides,
  };
}

test('D1 PR 草稿：包含结论/步骤/复核/产物/决定/未验证项/风险并明确仅草稿', () => {
  const draft = buildPrDraft({
    run: sampleRun(),
    artifacts: [{ path: 'C:\\Users\\alice\\project\\out\\result.md', size: 12, mediaType: 'text/markdown' }],
    git: {
      available: true,
      branch: 'feature/login',
      head: 'a'.repeat(40),
      shortHead: 'aaaaaaa',
      dirty: true,
      changes: { total: 2, untracked: 1, modified: 1 },
    },
    generatedAt: '2026-12-26T02:00:00.000Z',
  });
  assert.equal(draft.draftOnly, true);
  assert.equal(draft.autoSubmit, false);
  assert.equal(draft.autoGitWrite, false);
  const md = draft.markdown;
  assert.match(md, /草稿/);
  assert.match(md, /不会自动\s*commit|不能自动提交|不会自动 commit/i);
  assert.match(md, /feature\/login/);
  assert.match(md, /aaaaaaa/);
  assert.match(md, /未提交|未验证|风险/);
  assert.match(md, /登录问题已修复/);
  assert.match(md, /out\/result\.md/);
  assert.match(md, /没有跑真实浏览器测试/);
  assert.match(md, /已接受/);
  assert.equal(md.includes('sk-live-secret'), false);
  assert.equal(md.includes('C:\\Users\\alice'), false);
  assert.equal(md.includes('/Users/bob'), false);
  assert.equal(md.includes('D:\\secret'), false);
  assert.equal(md.includes('\\\\server\\share'), false);
  assert.equal(md.includes('/home/bob'), false);
  assert.equal(md.includes('abcdefghijklmnop'), false);
  assert.equal(md.includes('alice'), false);
  assert.ok(md.length < 40_000);
});

test('D1 PR 草稿：非 git / 旧运行降级时仍生成草稿并明确原因', () => {
  const draft = buildPrDraft({
    run: sampleRun({ cwd: '', workspace: '' }),
    artifacts: [],
    git: { available: false, reason: 'not_git' },
  });
  assert.equal(draft.draftOnly, true);
  assert.match(draft.markdown, /not_git|未检测到 Git|非 Git/i);
  assert.match(draft.markdown, /草稿/);
});

test('D1 PR 草稿：模块本身不引用子进程/网络调用，不能自动写入 git', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src', 'pr-draft.js'), 'utf8');
  assert.equal(/child_process|spawnSync|execSync|\bspawn\(|\bexec\(|\bfetch\(/.test(source), false);
});
