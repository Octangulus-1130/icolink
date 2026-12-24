/**
 * P2-6（批次 3）：安全/资源边界展示与「推荐安全基线」一键启用/恢复。
 * 覆盖：
 * - 默认设置不因本功能改变（decisionGate 默认关闭、资源/沙箱默认保持兼容）；
 * - 边界摘要列出 sandbox / allowNetwork / resourceLimits / budget / 历史保留等状态；
 * - 启用基线只在用户调用后生效，保存原设置、说明能力限制与平台兼容性；
 * - 可一键恢复原设置；不删除历史数据；接口校验动作并写审计。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  RECOMMENDED_BASELINE,
  applyBaseline,
  baselineSummary,
  restoreBaseline,
} from '../src/safety-baseline.js';
import { ConfigStore } from '../src/config.js';
import { startServer } from '../src/server.js';

function tempDir(t, prefix = 'icolink-baseline-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

const baseSettings = {
  sandbox: { mode: 'off', allowNetwork: true },
  resourceLimits: { memoryMb: 0, tasks: 0, cpuPercent: 0 },
  budget: { policy: 'stop', limits: {} },
  allowFullAccess: true,
  autoResume: true,
  citationPolicy: 'warn',
  historyLimit: 12,
  historyRetentionRuns: 40,
};

test('P2-6 边界摘要：明确列出未启用的安全/资源边界与历史保留状态', () => {
  const summary = baselineSummary(baseSettings);
  assert.ok(Array.isArray(summary.items));
  const keys = summary.items.map((item) => item.key);
  for (const key of [
    'sandbox',
    'sandboxNetwork',
    'resourceLimits',
    'budget',
    'history',
    'fullAccess',
    'autoResume',
  ]) {
    assert.ok(keys.includes(key), `边界摘要缺少 ${key}`);
  }
  assert.ok(summary.missing.includes('sandbox'));
  assert.ok(summary.missing.includes('resourceLimits'));
  assert.ok(summary.missing.includes('budget'));
  assert.ok(summary.missing.includes('allowFullAccess'));
  const sandbox = summary.items.find((item) => item.key === 'sandbox');
  assert.match(sandbox.text, /off|关闭/);
  const history = summary.items.find((item) => item.key === 'history');
  assert.match(history.text, /40/);
  assert.equal(summary.active, false);
});

test('P2-6 启用基线：沙箱优先+预算上限+关闭高风险开关，保留上次备份且可精确恢复', () => {
  const applied = applyBaseline(baseSettings, {
    limitsSupported: false,
    now: '2026-12-24T08:00:00.000Z',
  });
  assert.equal(applied.patch.sandbox.mode, 'prefer');
  assert.equal(applied.patch.sandbox.allowNetwork, true, '云端 Harness 需要联网，不能默认断网');
  assert.equal(applied.patch.budget.policy, RECOMMENDED_BASELINE.budget.policy);
  assert.equal(applied.patch.budget.limits.maxDurationMs, RECOMMENDED_BASELINE.budget.limits.maxDurationMs);
  assert.equal(applied.patch.budget.limits.maxRounds, RECOMMENDED_BASELINE.budget.limits.maxRounds);
  assert.equal(applied.patch.allowFullAccess, false);
  assert.equal(applied.patch.autoResume, false);
  assert.deepEqual(
    applied.patch.resourceLimits,
    baseSettings.resourceLimits,
    '平台不支持资源上限时不能擅自开启导致运行被拒',
  );
  assert.equal(applied.patch.safetyBaseline.active, true);
  assert.equal(applied.patch.safetyBaseline.backup.sandbox.mode, 'off');
  assert.equal(applied.patch.safetyBaseline.backup.allowFullAccess, true);
  const limitations = applied.limitations.join('\n');
  assert.match(limitations, /优先/);
  assert.match(limitations, /联网/);
  assert.match(limitations, /systemd-run/);
  assert.match(limitations, /不会删除现有/);
  assert.ok(Array.isArray(applied.limitationsEn));
  assert.match(applied.limitationsEn.join('\n'), /systemd-run/);
  assert.equal(/[\u4e00-\u9fff]/.test(applied.limitationsEn.join('\n')), false, '英文限制说明不能混入中文');
  const restored0 = restoreBaseline({ ...baseSettings, ...applied.patch });
  assert.equal(/[\u4e00-\u9fff]/.test(restored0.limitationsEn.join('\n')), false);

  const withLimits = applyBaseline(baseSettings, { limitsSupported: true });
  assert.ok(withLimits.patch.resourceLimits.memoryMb > 0);
  assert.ok(withLimits.patch.resourceLimits.cpuPercent > 0);
  assert.match(withLimits.limitations.join('\n'), /资源上限已启用/);

  // 再次启用不能把最初备份覆盖成「已基线化」的状态。
  const afterFirst = { ...baseSettings, ...applied.patch };
  const second = applyBaseline(afterFirst, { limitsSupported: false });
  assert.equal(second.patch.safetyBaseline.backup.sandbox.mode, 'off');
  assert.equal(second.patch.safetyBaseline.backup.allowFullAccess, true);

  const restored = restoreBaseline(afterFirst);
  assert.equal(restored.restored, true);
  assert.equal(restored.patch.sandbox.mode, 'off');
  assert.equal(restored.patch.allowFullAccess, true);
  assert.equal(restored.patch.autoResume, true);
  assert.deepEqual(restored.patch.budget, baseSettings.budget);
  assert.equal(restored.patch.safetyBaseline.active, false);
  assert.equal(restored.patch.safetyBaseline.backup, null);

  const idle = restoreBaseline(baseSettings);
  assert.equal(idle.restored, false);
  assert.equal(idle.patch, null);
});

test('P2-6 配置默认保持兼容：decisionGate 默认关闭，非法值回落，safetyBaseline 备份清洗', (t) => {
  const dir = tempDir(t);
  const config = new ConfigStore(path.join(dir, 'config.json'), path.join(dir, 'capabilities.json'));
  assert.equal(config.settings.decisionGate.enabled, false);
  assert.equal(config.settings.safetyBaseline.active, false);
  assert.equal(config.settings.safetyBaseline.backup, null);
  assert.equal(config.settings.sandbox.mode, 'off');
  assert.deepEqual(config.settings.resourceLimits, { memoryMb: 0, tasks: 0, cpuPercent: 0 });
  assert.equal(config.settings.budget.policy, 'stop');

  config.updateSettings({ decisionGate: { enabled: true } });
  assert.equal(config.settings.decisionGate.enabled, true);
  config.updateSettings({ decisionGate: { enabled: 'yes' } });
  assert.equal(config.settings.decisionGate.enabled, false, '只认严格 true');

  const applied = applyBaseline(config.settings, { limitsSupported: false });
  config.updateSettings(applied.patch);
  assert.equal(config.settings.safetyBaseline.active, true);
  assert.equal(config.settings.safetyBaseline.backup.sandbox.mode, 'off');
  assert.equal(config.settings.sandbox.mode, 'prefer');

  // 损坏的备份不应被当成可恢复：active 保留但 backup 归一/null。
  config.updateSettings({ safetyBaseline: { active: true, backup: 'broken' } });
  assert.equal(config.settings.safetyBaseline.active, false);
  assert.equal(config.settings.safetyBaseline.backup, null);
});

test('P2-6 HTTP：一键启用/恢复只在请求时改设置、写审计并返回限制说明', async (t) => {
  const dir = tempDir(t);
  const config = new ConfigStore(path.join(dir, 'config.json'), path.join(dir, 'capabilities.json'));
  config.updateSettings({
    allowFullAccess: true,
    autoResume: true,
    sandbox: { mode: 'off', allowNetwork: true },
    budget: { policy: 'stop', limits: {} },
  });
  const auditEvents = [];
  config.listHarnessesAsync = async () => [];
  config.secretsSummary = () => ({});
  config.mergeHarnesses = () => [];
  let retentionCalls = 0;
  const core = {
    config,
    store: {
      file: path.join(dir, 'sessions.json'),
      get: () => null,
      list: () => [],
      historyRuns: () => ({ runs: [], degraded: false }),
      updateRun: () => null,
      setRetention: () => {
        retentionCalls += 1;
        return { removed: [], failed: [] };
      },
    },
    projects: { list: () => [], get: () => null, rootsFor: () => [] },
    orchestrator: { queueStats: () => ({ global: { active: 0, waiting: 0, limit: 6 }, lanes: [] }) },
    audit: {
      status: () => ({ writable: true, lastError: '' }),
      prune: () => {},
      append: (event) => auditEvents.push(event),
    },
    bridge: { running: false },
  };
  const server = await startServer({ core, token: 'baseline-token', port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const headers = { Authorization: 'Bearer baseline-token', 'content-type': 'application/json' };

  // 查看状态不会改任何设置。
  const before = await fetch(`${base}/api/state`, { headers });
  assert.equal(before.status, 200);
  const beforeBody = await before.json();
  assert.equal(beforeBody.settings.sandbox.mode, 'off');

  const invalid = await fetch(`${base}/api/settings/safety-baseline`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'bogus' }),
  });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).code, 'baseline_action_invalid');
  assert.equal(config.settings.sandbox.mode, 'off');

  const apply = await fetch(`${base}/api/settings/safety-baseline`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'apply' }),
  });
  assert.equal(apply.status, 200);
  const applied = await apply.json();
  assert.equal(applied.applied, true);
  assert.equal(applied.restored, false);
  assert.equal(applied.settings.sandbox.mode, 'prefer');
  assert.equal(applied.settings.budget.limits.maxRounds, RECOMMENDED_BASELINE.budget.limits.maxRounds);
  assert.equal(applied.settings.allowFullAccess, false);
  assert.equal(applied.settings.safetyBaseline.active, true);
  assert.ok(Array.isArray(applied.limitations) && applied.limitations.length >= 3);
  assert.equal(retentionCalls, 0, '基线不收缩历史，不触发删记录');
  assert.ok(auditEvents.some((event) => event.reason === 'safetyBaseline.apply'));

  const restore = await fetch(`${base}/api/settings/safety-baseline`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ action: 'restore' }),
  });
  assert.equal(restore.status, 200);
  const restored = await restore.json();
  assert.equal(restored.restored, true);
  assert.equal(restored.applied, false);
  assert.equal(restored.settings.sandbox.mode, 'off');
  assert.equal(restored.settings.allowFullAccess, true);
  assert.equal(restored.settings.safetyBaseline.active, false);
  assert.ok(auditEvents.some((event) => event.reason === 'safetyBaseline.restore'));
});
