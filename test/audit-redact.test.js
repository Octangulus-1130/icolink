/* 审计脱敏与掩码（A-410 审计修复）。
 *
 * 两件事必须有测试钉住：
 * 1. 掩码按**路径边界**匹配——`/home/alice2` 不是 `/home/alice` 的子路径，
 *    直接剥前缀会产出 `~2/x` 这种误导性结果；
 * 2. `reason` 也过掩码——运行备注里的「分支工作区 D:\…」曾经原样落进长期流。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { maskPath, maskRecord } from '../src/audit/redact.js';
import { normalizeAuditRecord } from '../src/audit/schema.js';

test('A-410 掩码：前缀必须落在路径分隔符边界上', () => {
  const home = '/home/alice';
  assert.equal(maskPath('/home/alice/proj', { home }), '~/proj');
  assert.equal(maskPath('/home/alice', { home }), '~');
  // 兄弟目录不能被当成家目录：
  assert.equal(maskPath('/home/alice2/proj', { home }), '/home/alice2/proj');
  assert.equal(maskPath('/home/alice2/proj', { roots: ['/home/alice'] }), '/home/alice2/proj');
});

test('A-410 掩码：工作区根按长优先，且同样要边界匹配', () => {
  const options = { roots: ['/work', '/work/deep'] };
  assert.equal(maskPath('/work/deep/a', options), '<root:1>/a');
  assert.equal(maskPath('/work/other', options), '<root:2>/other');
  assert.equal(maskPath('/workspace/x', options), '/workspace/x');
});

test('A-410 掩码：reason 里的绝对路径也要被掩掉', () => {
  const masked = maskRecord(
    {
      at: '2026-12-09T00:00:00.000Z',
      type: 'run',
      event: 'run.end',
      reason: '分支工作区 /work/proj/branch-1（复制 3 个文件）',
      scope: { runId: 'run_abcd1234' },
    },
    { roots: ['/work'] },
  );
  assert.equal(masked.reason.includes('/work/proj'), false);
  assert.match(masked.reason, /<root:1>\/proj\/branch-1/);
});

test('B-07 审计记录：结构化原因 reasonParts 保留并脱敏', () => {
  const record = normalizeAuditRecord({
    type: 'run',
    event: 'run.end',
    at: '2026-12-16T00:00:00.000Z',
    reason: '预算用尽（Rounds 3 / 2），已按停止策略结束',
    reasonParts: [{ code: 'budget_stopped', params: { breach: { key: 'maxRounds', used: 3, limit: 2 } } }],
  });
  assert.ok(record && Array.isArray(record.reasonParts));
  assert.equal(record.reasonParts[0].code, 'budget_stopped');
  assert.equal(record.reasonParts[0].params.breach.used, 3);
  assert.ok(!JSON.stringify(record.reasonParts).includes('undefined'));
});
