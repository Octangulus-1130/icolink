/**
 * P2-1（批次 3）：环境体检增强。
 * 覆盖：
 * - doctor 补充 Harness 凭据/登录来源、版本兼容状态、模型可用性说明、最近失败摘要、安全基线；
 * - 只报本地事实，不打印任何秘密，不发起模型调用；
 * - GUI 用的只读接口 /api/doctor 需要令牌并返回完整检查项与下一步动作。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { collectDoctor, collectRecentFailures } from '../src/doctor.js';
import { startServer } from '../src/server.js';

function tempDir(t, prefix = 'icolink-doctor-env-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

const bigDisk = async () => ({ bavail: 200, bsize: 10 * 1024 * 1024 });

async function seed(dataDir) {
  await fsp.writeFile(path.join(dataDir, 'config.json'), '{"harnesses":[]}\n');
  await fsp.writeFile(path.join(dataDir, 'sessions.json'), '{"runs":[]}\n');
  await fsp.writeFile(path.join(dataDir, 'workflows.json'), '{"items":[]}\n');
  await fsp.writeFile(path.join(dataDir, 'projects.json'), '{"items":[]}\n');
  await fsp.writeFile(path.join(dataDir, 'triggers.json'), '{"items":[]}\n');
}

function byId(report, id) {
  return report.checks.find((item) => item.id === id);
}

test('P2-1 doctor：补充凭据来源/登录状态、版兼容、模型说明与安全基线', async (t) => {
  const dataDir = tempDir(t);
  await seed(dataDir);
  const secret = 'sk-doctor-1234567890abcdefghijklmn';
  const report = await collectDoctor({
    dataDir,
    version: '2.2.1',
    harnesses: [
      {
        id: 'codex',
        name: 'Codex',
        detected: true,
        version: '0.167.0',
        authMode: 'login',
        authStatus: 'ready',
        authSource: 'config',
        authHint: `要不要来点 ${secret}`,
        model: '',
        compatibility: { code: 'local', currentVersion: '0.167.0', profileVersion: '0.167.0' },
        capabilitySummary: { runtime: null },
      },
      {
        id: 'opencode',
        name: 'OpenCode',
        detected: true,
        version: '2.6.4',
        authMode: 'login',
        authStatus: 'none',
        authSource: '',
        model: 'gpt-5',
        compatibility: { code: 'changed', stale: true, currentVersion: '2.6.4', profileVersion: '2.5.0' },
        capabilitySummary: { runtime: { status: 'verified' } },
      },
    ],
    audit: { writable: true },
    backupRoot: path.join(dataDir, 'no-backups'),
    statfs: bigDisk,
    settings: {
      sandbox: { mode: 'off', allowNetwork: true },
      resourceLimits: { memoryMb: 0, tasks: 0, cpuPercent: 0 },
      budget: { policy: 'stop', limits: {} },
      allowFullAccess: false,
      autoResume: false,
      historyLimit: 12,
      historyRetentionRuns: 40,
    },
    recentFailures: [
      { id: 'run_fail00001', title: 'Failed task', state: 'FAILED', reason: 'auth', error: `密钥 ${secret}` },
    ],
  });

  const text = JSON.stringify(report);
  assert.equal(text.includes(secret), false, '体检结果不能带出任何秘密或凭据提示原文');

  const auth = byId(report, 'harness-auth');
  assert.equal(auth.level, 'warn', '有 Harness 未就绪时要提醒');
  assert.match(auth.detail, /Codex/);
  assert.match(auth.detail, /ready/);
  assert.match(auth.detail, /config/);
  assert.match(auth.detail, /OpenCode/);
  assert.match(auth.hint, /不代表登录仍有效/);
  assert.ok(
    auth.items.some((item) => item.harnessId === 'codex' && item.authStatus === 'ready'),
    '应为每个 Harness 提供结构化凭据状态',
  );
  assert.ok(auth.items.some((item) => item.harnessId === 'opencode' && item.authStatus === 'none'));

  const compat = byId(report, 'harness-compat');
  assert.equal(compat.level, 'warn');
  assert.match(compat.detail, /OpenCode/);
  assert.match(compat.detail, /版本/);
  assert.match(compat.hint, /自检/);

  const models = byId(report, 'harness-models');
  assert.ok(models, '应有模型可用性说明');
  assert.match(models.hint, /自检/);
  assert.match(models.hint, /真实调用/);
  assert.match(models.detail, /gpt-5|由 Harness/);

  const baseline = byId(report, 'security-baseline');
  assert.equal(baseline.level, 'warn', '沙箱/资源上限/预算未启用时提醒');
  assert.match(baseline.detail, /沙箱/);
  assert.match(baseline.detail, /资源上限|预算/);
  assert.ok(
    (baseline.actions || []).some((action) => action.type === 'apply-baseline'),
    '体检项应给出可执行的下一步（启用推荐安全基线）',
  );

  const failures = byId(report, 'recent-failures');
  assert.equal(failures.level, 'warn');
  assert.match(failures.detail, /run_fail00001/);
  assert.ok((failures.actions || []).some((action) => action.type === 'open-run'));

  // 英文界面用的静态文本与结构化项也要齐全，不能把中文模板直接丢给英文用户。
  const CJK = /[\u4e00-\u9fff]/;
  for (const item of report.checks) {
    assert.ok(item.en && typeof item.en.title === 'string', `${item.id} 缺少英文标题`);
    for (const key of ['title', 'detail', 'hint']) {
      assert.equal(CJK.test(String(item.en[key] || '')), false, `${item.id}.en.${key} 混入中文`);
    }
    for (const sub of Array.isArray(item.items) ? item.items : []) {
      assert.equal(CJK.test(String(sub.detailEn || '')), false, `${item.id} 子项缺少英文说明`);
    }
  }
});

test('P2-1 doctor：全部就绪、基线齐全、无失败时各项通过', async (t) => {
  const dataDir = tempDir(t);
  await seed(dataDir);
  const report = await collectDoctor({
    dataDir,
    harnesses: [
      {
        id: 'codex',
        name: 'Codex',
        detected: true,
        version: '0.167.0',
        authMode: 'login',
        authStatus: 'ready',
        authSource: 'secret',
        compatibility: { code: 'verified', currentVersion: '0.167.0', profileVersion: '0.167.0' },
        capabilitySummary: { runtime: { status: 'verified' } },
      },
    ],
    backupRoot: path.join(dataDir, 'no-backups'),
    statfs: bigDisk,
    settings: {
      sandbox: { mode: 'prefer', allowNetwork: true },
      resourceLimits: { memoryMb: 2048, tasks: 0, cpuPercent: 0 },
      budget: {
        policy: 'stop',
        limits: {
          maxDurationMs: 1800000,
          maxRounds: 6,
          maxAgents: 8,
          maxOutputChars: 500000,
          maxConcurrent: 4,
        },
      },
      allowFullAccess: false,
      autoResume: false,
      historyLimit: 12,
      historyRetentionRuns: 40,
    },
    recentFailures: [],
  });
  assert.equal(byId(report, 'harness-auth').level, 'ok');
  assert.equal(byId(report, 'harness-compat').level, 'ok');
  assert.equal(byId(report, 'harness-models').level, 'ok');
  assert.equal(byId(report, 'security-baseline').level, 'ok');
  assert.equal(byId(report, 'recent-failures').level, 'ok');
  assert.equal(report.ok, true);
});

test('P2-1 最近失败摘要：只取最近失败/超时运行，脱敏并有界', () => {
  const secret = 'sk-recent-1234567890abcdefghijklmn';
  const failures = collectRecentFailures([
    {
      id: 'run_new00001',
      state: 'FAILED',
      // 密钥跨过 80 字标题截断边界：必须先脱敏再有界截断，不能漏出 sk- 前缀。
      title: `${'x'.repeat(70)}${secret}`,
      note: `原因 ${secret}`,
      failures: [{ harnessId: 'a', kind: 'auth', reason: `登录失效 ${secret}` }],
      createdAt: '2026-12-24T03:00:00.000Z',
    },
    { id: 'run_ok000001', state: 'COMPLETED', title: '成功', createdAt: '2026-12-24T04:00:00.000Z' },
    {
      id: 'run_old00001',
      state: 'TIMED_OUT',
      title: '超时',
      note: '超时',
      failures: [],
      createdAt: '2026-12-24T01:00:00.000Z',
    },
  ]);
  assert.equal(failures.length, 2);
  assert.equal(failures[0].id, 'run_new00001');
  const text = JSON.stringify(failures);
  assert.equal(text.includes(secret), false);
  assert.equal(text.includes('sk-recent'), false, '截断边界不能漏出密钥前缀');
  assert.ok(text.length < 4000);
});

test('P2-1 GET /api/doctor：需要令牌，返回医生检查与结构化动作，不发秘密', async (t) => {
  const root = tempDir(t);
  const dataDir = path.join(root, '.icolink');
  await fsp.mkdir(dataDir, { recursive: true });
  await seed(dataDir);
  const secret = 'sk-api-doctor-1234567890abcdefghij';
  const settings = {
    workspaceRoots: [root],
    sandbox: { mode: 'off', allowNetwork: true },
    resourceLimits: { memoryMb: 0, tasks: 0, cpuPercent: 0 },
    budget: { policy: 'stop', limits: {} },
    allowFullAccess: false,
    autoResume: false,
    historyLimit: 12,
    historyRetentionRuns: 40,
  };
  const harnesses = [
    {
      id: 'codex',
      name: 'Codex',
      detected: true,
      version: '0.167.0',
      authMode: 'login',
      authStatus: 'ready',
      authSource: 'config',
      authHint: secret,
      auth: { hint: secret },
      compatibility: { code: 'local', currentVersion: '0.167.0', profileVersion: '0.167.0' },
      capabilitySummary: { runtime: null },
    },
  ];
  const core = {
    store: {
      file: path.join(dataDir, 'sessions.json'),
      get: () => null,
      list: () => [],
      historyRuns: () => ({
        runs: [
          {
            id: 'run_doctor0001',
            state: 'FAILED',
            prompt: '失败任务',
            note: '登录失效',
            failures: [],
            createdAt: '2026-12-24T00:00:00.000Z',
          },
        ],
        degraded: false,
      }),
    },
    config: {
      settings,
      listHarnessesAsync: async () => harnesses,
      secretsSummary: () => ({}),
      mergeHarnesses: () => [],
    },
    projects: { list: () => [] },
    audit: { status: () => ({ writable: true, lastError: '' }), prune: () => {} },
    bridge: { running: false },
  };
  const server = await startServer({ core, token: 'doctor-token', port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;

  const denied = await fetch(`${base}/api/doctor`);
  assert.equal(denied.status, 401);
  await denied.text();

  const response = await fetch(`${base}/api/doctor`, {
    headers: { Authorization: 'Bearer doctor-token' },
  });
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.equal(text.includes(secret), false, '接口不能泄露凭据提示中的秘密');
  const data = JSON.parse(text);
  assert.equal(typeof data.generatedAt, 'string');
  const ids = data.checks.map((item) => item.id);
  for (const id of [
    'harness-auth',
    'harness-compat',
    'harness-models',
    'security-baseline',
    'recent-failures',
  ]) {
    assert.ok(ids.includes(id), `缺少检查项 ${id}`);
  }
  assert.equal(data.checks.find((item) => item.id === 'recent-failures').level, 'warn');
});
