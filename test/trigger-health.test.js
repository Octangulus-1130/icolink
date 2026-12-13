import test from 'node:test';
import assert from 'node:assert/strict';

import { remainingUnit, triggerHealth } from '../public/trigger-health.js';

/**
 * UI-03：开关打开 ≠ 正在监听。
 *
 * 界面要说清三件事：现在有没有在监听、上次为什么没跑、下次大概什么时候跑。
 * 判定必须区分「停用」「调度没挂起」「被去重/限频」「模板或执行者没了」——
 * 这些原因的处理方式完全不同（开开关 / 启动应用 / 等窗口 / 修配置）。
 */

const NOW = Date.parse('2026-12-10T04:00:00.000Z');

const base = {
  id: 'trg_aaaaaaaa',
  name: '巡检',
  type: 'schedule',
  enabled: true,
  schedule: { everySec: 900 },
  status: { armed: true, templateMissing: false, missingHarness: [] },
  lastState: 'COMPLETED',
  lastError: '',
  lastRunAt: '2026-12-10T03:50:00.000Z',
};

test('UI-03 启用且已挂起：算「正在监听」，下次按上次 + 间隔给预计', () => {
  const health = triggerHealth(base, { now: NOW });
  assert.equal(health.state, 'listening');
  assert.equal(health.next.at, Date.parse('2026-12-10T04:05:00.000Z'));
  assert.equal(health.next.overdue, false);
  assert.equal(health.reasons.length, 0);
});

test('UI-03 停用优先于「未挂起」：说的是停用，不是服务没跑', () => {
  const health = triggerHealth(
    {
      ...base,
      enabled: false,
      status: { ...base.status, armed: false },
    },
    { now: NOW },
  );
  assert.equal(health.state, 'disabled');
  // 停用时不编造下次时间：用户不会按一个不会发生的时刻去等。
  assert.equal(health.next, null);
});

test('UI-03 启用但调度没挂起：明确是「服务/调度没在跑」，不是配置错', () => {
  const off = triggerHealth({ ...base, status: { ...base.status, armed: false } }, { now: NOW });
  assert.equal(off.state, 'not-armed');
  const exited = triggerHealth(base, { now: NOW, serviceRunning: false });
  assert.equal(exited.state, 'not-armed');
});

test('UI-03 模板没了 / 执行者卸载：标成「挂起了也跑不起来」', () => {
  const noTemplate = triggerHealth(
    {
      ...base,
      status: { ...base.status, templateMissing: true },
    },
    { now: NOW },
  );
  assert.equal(noTemplate.state, 'blocked');
  assert.equal(noTemplate.reasons[0].code, 'template-missing');

  const noHarness = triggerHealth(
    {
      ...base,
      status: { ...base.status, missingHarness: ['claude', 'codex'] },
    },
    { now: NOW },
  );
  assert.equal(noHarness.state, 'blocked');
  assert.equal(noHarness.reasons[0].code, 'harness-missing');
  assert.match(noHarness.reasons[0].detail, /claude/);
});

test('UI-03 上次被跳过：原因分类要能指导下一步', () => {
  const cases = [
    ['触发器已停用', 'disabled'],
    ['同一事件已在去抖窗口内触发过', 'deduped'],
    ['距离上次触发不足 60 秒，还要等 42 秒', 'rate-limited'],
    ['一小时内已触发 6 次，达到上限 6', 'rate-limited'],
    ['绑定的模板 wf_abc 已经不存在', 'template-missing'],
    ['执行者 codex 已卸载', 'harness-missing'],
    ['无法监听 /tmp/x：ENOENT', 'watcher-invalid'],
    ['目录过多或层级过深，只监听了前 512 个目录（上限 512 个 / 深度 8）', 'partial-watch'],
    ['别的原因', 'skipped'],
  ];
  for (const [text, code] of cases) {
    const health = triggerHealth({ ...base, lastState: 'SKIPPED', lastError: text }, { now: NOW });
    assert.equal(health.reasons[0].code, code, text);
    assert.equal(health.reasons[0].detail, text);
  }
});

test('UI-03 失败/成功不算「跳过」：原因面板另有展示，不重复塞进健康原因', () => {
  const failed = triggerHealth({ ...base, lastState: 'FAILED', lastError: '退出码 1' }, { now: NOW });
  assert.equal(failed.reasons.length, 0);
  assert.equal(failed.state, 'listening');
});

test('UI-03 没跑过的定时任务：给「现在 + 一个间隔」的预计，但仍是预计', () => {
  const health = triggerHealth({ ...base, lastRunAt: '' }, { now: NOW });
  assert.equal(health.next.at, NOW + 900_000);
  assert.equal(health.next.overdue, false);
});

test('UI-03 倒计时只给档位：秒 / 分 / 小时，不会出现负数', () => {
  assert.deepEqual(remainingUnit(30_000), { unit: 'second', n: 30 });
  assert.deepEqual(remainingUnit(15 * 60_000), { unit: 'minute', n: 15 });
  assert.deepEqual(remainingUnit(2 * 3600_000), { unit: 'hour', n: 2 });
  assert.deepEqual(remainingUnit(-5000), { unit: 'second', n: 0 });
});
