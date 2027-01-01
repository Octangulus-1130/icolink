/**
 * C3 findings API：只读投影、人工 waive/accept-risk、审计与稳定错误码。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { Store } from '../src/store.js';
import { startServer } from '../src/server.js';
import { translateErrorCode } from '../public/error-i18n.js';

function tmpDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-findapi-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }));
  return dir;
}

function tempStore(t) {
  const file = path.join(os.tmpdir(), `icolink-findapi-${randomUUID()}.json`);
  t.after(() => {
    try {
      fs.unlinkSync(file);
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(`${file}.runs`, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });
  return new Store(file);
}

async function boot(t, core) {
  const server = await startServer({ core, token: 'findings-token', port: 0 });
  t.after(() => server.close());
  return {
    base: `http://127.0.0.1:${server.port}`,
    auth: { Authorization: 'Bearer findings-token' },
    json: { Authorization: 'Bearer findings-token', 'content-type': 'application/json' },
  };
}

test('C3 HTTP findings：GET 只读有界投影；POST waive/accept-risk 写审计不改原 review；错误码明确', async (t) => {
  const dir = tmpDir(t);
  const store = tempStore(t);
  const run = store.createRun({
    prompt: 'finding 接口测试',
    mode: 'lead',
    harnessIds: ['a', 'b'],
    cwd: dir,
  });
  const secret = 'sk-api-finding-secret-1234567890abcdef';
  store.updateRun(run.id, {
    state: 'FAILED',
    graph: {
      tasks: [
        {
          id: 't1',
          title: '写报告',
          status: 'FAILED',
          needsHuman: true,
          assignedHarness: 'a',
          reviews: [
            {
              revision: 0,
              status: 'REQUEST_CHANGES',
              checkerRole: 'checker',
              reviewerId: 'b',
              reviewerHarnessId: 'b',
              independenceOk: true,
              issues: [
                {
                  id: 'issue-001',
                  severity: 'high',
                  description: `缺少来源 ${secret}`,
                  suggestion: '补引用',
                },
              ],
              findings: [
                {
                  id: 'issue-001',
                  severity: 'high',
                  category: 'review',
                  status: 'needsHuman',
                  description: `缺少来源 ${secret}`,
                  evidence: ['src/a.js:10'],
                  suggestion: '补引用',
                  explicitId: true,
                  firstRevision: 0,
                  lastRevision: 0,
                  occurrences: 1,
                  raisedByHarnessId: 'b',
                },
              ],
              criteria: [{ name: '检查项', status: 'FAIL', reason: '缺少来源' }],
              summary: '需要补引用',
              raw: 'RAW_SECRET_SHOULD_NOT_LEAK',
              outputDigest: 'DIGEST_SHOULD_NOT_LEAK',
            },
          ],
        },
      ],
    },
  });
  const auditRecords = [];
  const core = {
    config: {
      settings: { workspaceRoots: [dir], autoResume: false, historyRetentionRuns: 40 },
      listHarnessesAsync: async () => [],
      secretsSummary: () => ({}),
      mergeHarnesses: () => [],
    },
    projects: { get: () => null, rootsFor: () => [dir], list: () => [] },
    workflows: { get: () => null },
    orchestrator: { queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }) },
    store,
    audit: {
      status: () => ({ writable: true, lastError: '' }),
      prune: () => {},
      append: (record) => auditRecords.push(record),
    },
  };
  const { base, auth, json } = await boot(t, core);

  const anon = await fetch(`${base}/api/runs/${run.id}/findings`);
  assert.equal(anon.status, 401);

  const got = await fetch(`${base}/api/runs/${run.id}/findings`, { headers: auth });
  assert.equal(got.status, 200);
  const body = await got.json();
  assert.equal(body.findings.length, 1);
  assert.equal(body.findings[0].taskId, 't1');
  assert.equal(body.findings[0].id, 'issue-001');
  assert.equal(body.findings[0].status, 'needsHuman');
  assert.equal(body.counts.needsHuman, 1);
  assert.equal(JSON.stringify(body).includes(secret), false, '敏感串必须脱敏');
  assert.equal(JSON.stringify(body).includes('RAW_SECRET_SHOULD_NOT_LEAK'), false);
  assert.equal(JSON.stringify(body).includes('DIGEST_SHOULD_NOT_LEAK'), false);

  const missingRun = await fetch(`${base}/api/runs/run_missing999/findings`, { headers: auth });
  assert.equal(missingRun.status, 404);
  assert.equal((await missingRun.json()).code, 'run_missing');

  const badAction = await fetch(`${base}/api/runs/${run.id}/findings`, {
    method: 'POST',
    headers: json,
    body: JSON.stringify({ taskId: 't1', findingId: 'issue-001', action: 'hack' }),
  });
  assert.equal(badAction.status, 400);
  assert.equal((await badAction.json()).code, 'finding_action_invalid');

  const badRef = await fetch(`${base}/api/runs/${run.id}/findings`, {
    method: 'POST',
    headers: json,
    body: JSON.stringify({ taskId: 't1', findingId: '', action: 'waive' }),
  });
  assert.equal(badRef.status, 400);
  assert.equal((await badRef.json()).code, 'finding_ref_invalid');

  const unknownFinding = await fetch(`${base}/api/runs/${run.id}/findings`, {
    method: 'POST',
    headers: json,
    body: JSON.stringify({ taskId: 't1', findingId: 'missing-id', action: 'waive' }),
  });
  assert.equal(unknownFinding.status, 404);
  assert.equal((await unknownFinding.json()).code, 'finding_missing');

  const waive = await fetch(`${base}/api/runs/${run.id}/findings`, {
    method: 'POST',
    headers: json,
    body: JSON.stringify({
      taskId: 't1',
      findingId: 'issue-001',
      action: 'waive',
      note: `人工豁免 ${secret}`,
    }),
  });
  assert.equal(waive.status, 200);
  const waived = await waive.json();
  assert.equal(waived.findingDecision.action, 'waived');
  assert.equal(waived.run.findingDecisions.length, 1);
  assert.equal(waived.run.graph.tasks[0].reviews[0].findings[0].status, 'needsHuman', '原 review 记录不改写');
  assert.equal(waived.findings.find((item) => item.id === 'issue-001').status, 'waived');
  assert.equal(JSON.stringify(waived).includes(secret), false);

  assert.equal(auditRecords.length >= 1, true);
  const audit = auditRecords.at(-1);
  assert.equal(audit.event, 'finding.decision');
  assert.equal(audit.type, 'run');
  assert.equal(audit.detail.taskId, 't1');
  assert.equal(audit.detail.findingId, 'issue-001');
  assert.equal(audit.detail.action, 'waived');
  assert.equal(audit.detail.hasNote, true);
  assert.equal(JSON.stringify(audit).includes(secret), false, '审计不写备注正文');

  const risk = await fetch(`${base}/api/runs/${run.id}/findings`, {
    method: 'POST',
    headers: json,
    body: JSON.stringify({ taskId: 't1', findingId: 'issue-001', action: 'accept-risk' }),
  });
  assert.equal(risk.status, 200);
  const riskBody = await risk.json();
  assert.equal(riskBody.findingDecision.action, 'accepted-risk');
  assert.equal(riskBody.findings.find((item) => item.id === 'issue-001').status, 'accepted-risk');

  // 已 verified/fixed 的 finding 不允许再 waive
  store.updateRun(run.id, {
    graph: {
      tasks: [
        {
          id: 't1',
          title: '写报告',
          status: 'COMPLETED',
          reviews: [
            {
              revision: 1,
              status: 'PASS',
              checkerRole: 'checker',
              reviewerHarnessId: 'b',
              findings: [
                {
                  id: 'issue-001',
                  severity: 'high',
                  category: 'review',
                  status: 'verified',
                  description: '已修复',
                },
              ],
            },
          ],
        },
      ],
    },
  });
  const closed = await fetch(`${base}/api/runs/${run.id}/findings`, {
    method: 'POST',
    headers: json,
    body: JSON.stringify({ taskId: 't1', findingId: 'issue-001', action: 'waive' }),
  });
  assert.equal(closed.status, 409);
  assert.equal((await closed.json()).code, 'finding_not_open');

  // error-i18n 英文映射
  for (const code of [
    'finding_action_invalid',
    'finding_ref_invalid',
    'finding_missing',
    'finding_not_open',
  ]) {
    const en = translateErrorCode(code, '中文', 'en');
    assert.ok(en && !en.includes('中文') && en !== `${code}.`, `${code} 需要英文文案`);
  }
});
