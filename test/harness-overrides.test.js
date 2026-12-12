/**
 * Harness 启动参数重算（Batch 5）。
 *
 * 两条规则都必须是「临时」的：完全访问要动 CLI 的权限参数，转译要换端点。
 * 以前这两条只在整次运行里能观察到，现在可以直接对着函数断言。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { effectiveHarness } from '../src/orchestrator/harness-overrides.js';

const harness = (extra = {}) => ({
  id: 'a',
  args: ['run'],
  // 与 registry 里真实的 spec 同形：有 flag 才有可改的位置。
  permission: { mode: 'default', flag: '--permission', safe: 'default', full: 'bypassPermissions' },
  ...extra,
});

test('默认权限：原样返回，不复制也不改参数', () => {
  const h = harness();
  const out = effectiveHarness(h, { permission: { mode: 'workspace' } });
  assert.equal(out, h, '没有改动时应返回同一个对象');
});

test('完全访问：临时换上 full 模式的参数，且不改原对象', () => {
  const h = harness();
  const out = effectiveHarness(h, { permission: { mode: 'full' } });
  assert.notEqual(out, h);
  assert.deepEqual(h.args, ['run'], '原对象必须保持不变');
  assert.ok(out.args.length > 0);
  assert.equal(out.id, 'a');
});

test('开了转译：端点换成转译层，其余字段不动', () => {
  const h = harness({ bridge: true, baseUrlEnv: 'ANTHROPIC_BASE_URL' });
  const out = effectiveHarness(h, null, (id) => (id === 'a' ? 'http://127.0.0.1:9/proxy' : null));
  assert.equal(out.baseUrlForCli, 'http://127.0.0.1:9/proxy');
  assert.deepEqual(out.args, h.args);
});

test('开了转译但端点没起来：不改地址（由 start 报 bridge_unavailable）', () => {
  const h = harness({ bridge: true, baseUrlEnv: 'ANTHROPIC_BASE_URL' });
  const out = effectiveHarness(h, null, () => null);
  assert.equal(out.baseUrlForCli, undefined);
});

test('没开转译：即便有端点也不注入', () => {
  const h = harness({ bridge: false, baseUrlEnv: 'X' });
  const out = effectiveHarness(h, null, () => 'http://endpoint');
  assert.equal(out.baseUrlForCli, undefined);
});
