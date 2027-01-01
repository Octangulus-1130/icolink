import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PRESETS } from '../src/registry.js';
import { ADAPTER_METHODS, createHarnessAdapter, normalizeHarnessResult } from '../src/harness-adapter.js';
import {
  adapterFor,
  adapterForPreset,
  adapterFromHarness,
  listAdapters,
  listPresetAdapters,
} from '../src/harness-adapters.js';
import { buildInvocation, executeHarness } from '../src/runner.js';
import { buildProfile } from '../src/capabilities.js';
import { ConfigStore } from '../src/config.js';

const CUSTOM = {
  id: 'custom_demo01',
  name: 'Demo Custom',
  monogram: 'DE',
  command: 'demo-agent',
  args: ['{prompt}'],
  promptTransport: 'stdin',
  timeoutMs: 30_000,
  custom: true,
};

test('4B adapter：所有内置 preset 与自定义 Harness 都拿到完整九方法对象', () => {
  const presets = listPresetAdapters();
  assert.equal(presets.length, PRESETS.length);
  const custom = adapterFromHarness(CUSTOM);
  for (const adapter of [...presets, custom]) {
    assert.equal(Object.isFrozen(adapter), true);
    for (const method of ADAPTER_METHODS) {
      assert.equal(typeof adapter[method], 'function', `${adapter.id} 缺少 ${method}`);
    }
  }
  assert.equal(adapterFor('claude')?.id, 'claude');
  assert.equal(adapterFor('missing_adapter'), null);
  const all = listAdapters({ harnesses: [...PRESETS, CUSTOM] });
  assert.deepEqual(
    all.map((item) => item.id),
    [...PRESETS.map((item) => item.id), CUSTOM.id],
  );
  assert.equal(adapterForPreset(PRESETS[0]).id, PRESETS[0].id);
});

test('4B adapter：缺方法仍由契约工厂立即拒绝，非法 Harness 也拒绝', () => {
  const full = Object.fromEntries(ADAPTER_METHODS.map((key) => [key, () => {}]));
  assert.throws(() => createHarnessAdapter({ id: 'x', ...full, resume: null }), /缺少方法：resume/);
  assert.throws(() => adapterFromHarness(null), /需要/);
  assert.throws(() => adapterFromHarness({ id: '' }), /需要 id/);
});

test('4B adapter：九项方法逐一委托注入依赖，结果保留 raw/stderr/usage/limits', async () => {
  const preset = PRESETS.find((item) => item.id === 'claude');
  const calls = [];
  const token = { abort: () => {} };
  const adapter = adapterForPreset(preset, {
    detect: async (harness, context, options) => {
      calls.push(['detect', harness.id, context, options]);
      return { detected: true, version: '1.0.0' };
    },
    capability: async (harness, options) => {
      calls.push(['capability', harness.id, options]);
      return { harnessId: harness.id, source: 'probe', entries: {}, summary: {} };
    },
    auth: async (harness, secrets) => {
      calls.push(['auth', harness.id, secrets]);
      return { status: 'ready', source: 'config', mode: 'login' };
    },
    prepare: async (harness, prompt, options) => {
      calls.push(['prepare', harness.id, prompt, options]);
      return { command: 'mock', args: [prompt], stdioPrompt: false };
    },
    execute: async (harness, args) => {
      calls.push(['execute', harness.id, args]);
      return {
        state: 'COMPLETED',
        output: 'answer',
        raw: 'raw answer',
        stderr: 'warn',
        usage: { tokens: 3, costUsd: null, source: 'measured' },
        limits: { mode: 'off', reason: '未要求资源上限' },
        providerNote: 'kept',
      };
    },
    stream: (harness, handlers) => {
      calls.push(['stream', harness.id, handlers]);
      return { stub: true };
    },
    cancel: (harness, target) => {
      calls.push(['cancel', harness.id, target]);
      return true;
    },
    resume: async (harness, context) => {
      calls.push(['resume', harness.id, context]);
      return { resumed: false, status: 'stub', reason: 'test' };
    },
  });

  assert.deepEqual(await adapter.detect({ token: true }, { probe: false }), {
    detected: true,
    version: '1.0.0',
  });
  await adapter.capability({ probe: false });
  await adapter.auth({ ANTHROPIC_API_KEY: 'not-returned' });
  await adapter.prepare('hello', { cwd: 'x' });
  const handlers = { onDegrade: () => {} };
  assert.deepEqual(adapter.stream(handlers), { stub: true });
  assert.equal(adapter.cancel(token), true);
  await adapter.resume({ sessionId: 's1' });

  const result = await adapter.execute({ prompt: 'hello', cwd: 'work' });
  assert.equal(result.harnessId, 'claude');
  assert.equal(result.state, 'COMPLETED');
  assert.equal(result.completion, 'complete');
  assert.equal(result.output, 'answer');
  assert.equal(result.raw, 'raw answer');
  assert.equal(result.stderr, 'warn');
  assert.deepEqual(result.limits, { mode: 'off', reason: '未要求资源上限' });
  assert.equal(result.usage.tokens, 3);
  assert.equal(result.usage.costUsd, null);
  assert.equal(result.usage.source, 'measured');
  assert.equal(result.providerNote, 'kept');
  assert.deepEqual(
    calls.map((item) => item[0]),
    ['detect', 'capability', 'auth', 'prepare', 'stream', 'cancel', 'resume', 'execute'],
  );
  assert.equal(calls.find((item) => item[0] === 'prepare')[2], 'hello');
  assert.equal(calls.find((item) => item[0] === 'execute')[2].cwd, 'work');
});

test('4B adapter：normalize/execute 对取消/超时/空输出/截断/未知用量口径一致', async () => {
  const preset = PRESETS.find((item) => item.id === 'codex');
  const cases = [
    { state: 'CANCELLED', output: '', exitCode: null },
    { state: 'TIMED_OUT', output: 'partial text', exitCode: null },
    { state: 'COMPLETED', output: '   ' },
    { state: 'COMPLETED', output: 'x', truncated: true },
    { state: 'COMPLETED', output: 'x', outputLimit: { spillTruncated: true } },
    {
      state: 'COMPLETED',
      output: 'ok',
      usage: { tokens: '', costUsd: '  ', source: '' },
      warnings: ['limit'],
    },
    { state: 'FAILED', output: '', error: 'boom', raw: 'raw failure', stderr: 'stderr text' },
  ];
  for (const raw of cases) {
    const expected = normalizeHarnessResult(raw, { harnessId: preset.id });
    const adapter = adapterForPreset(preset, { execute: async () => raw });
    assert.deepEqual(adapter.normalizeResult(raw), expected);
    assert.deepEqual(await adapter.execute(), expected);
  }
  const empty = normalizeHarnessResult({ state: 'COMPLETED', output: ' ' }, { harnessId: preset.id });
  assert.equal(empty.completion, 'empty');
  assert.equal(empty.outputEmpty, true);
  assert.equal(empty.partial, false);
  const timedOut = normalizeHarnessResult(
    { state: 'TIMED_OUT', output: '仍有一段' },
    { harnessId: preset.id },
  );
  assert.equal(timedOut.completion, 'timed_out');
  assert.equal(timedOut.state, 'TIMED_OUT');
  const unknownUsage = normalizeHarnessResult(
    { state: 'COMPLETED', output: 'ok', usage: { tokens: '', costUsd: ' ', source: '' } },
    { harnessId: preset.id },
  );
  assert.equal(unknownUsage.usage.tokens, null);
  assert.equal(unknownUsage.usage.costUsd, null);
  assert.equal(unknownUsage.usage.source, 'unknown');
});

test('4B adapter：默认委托与现有 registry/runner/parsers 行为一致且不触发真实探测', async () => {
  const codex = PRESETS.find((item) => item.id === 'codex');
  const adapter = adapterForPreset(codex);
  // prepare 直接委托 buildInvocation
  assert.deepEqual(await adapter.prepare('hello'), buildInvocation(codex, 'hello'));
  // capability 默认只回放声明，不起子进程
  const profile = await adapter.capability();
  assert.equal(profile.harnessId, 'codex');
  assert.equal(profile.source, 'declared');
  assert.ok(profile.summary.total > 0);
  // auth 只返回状态与来源，不返回密钥值
  const auth = await adapter.auth({ OPENAI_API_KEY: 'sk-should-not-leak' });
  assert.equal(typeof auth.status, 'string');
  assert.equal(
    Object.keys(auth).some((key) => key.toLowerCase().includes('secret')),
    false,
  );
  assert.equal(JSON.stringify(auth).includes('sk-should-not-leak'), false);
  // stream 委托 createStreamParser
  const parser = adapter.stream();
  assert.equal(typeof parser.push, 'function');
  assert.equal(typeof parser.flush, 'function');
  const workbuddy = PRESETS.find((item) => item.id === 'workbuddy');
  const degrade = [];
  const structured = adapterForPreset(workbuddy).stream({ onDegrade: (info) => degrade.push(info) });
  structured.push('{"type":"future_event","x":1}\n');
  assert.equal(degrade.length, 1);
  assert.equal(degrade[0].kind, 'unknown_json');
  // cancel 默认只触发 AbortController，不伪造进程已退出
  const controller = new AbortController();
  assert.equal(adapter.cancel(controller), true);
  assert.equal(controller.signal.aborted, true);
  assert.equal(adapter.cancel(controller), false);
  assert.equal(adapter.cancel(null), false);
  // resume 默认不做假恢复，只如实报告能力证据
  const unknownResume = await adapter.resume();
  assert.equal(unknownResume.resumed, false);
  assert.equal(unknownResume.supported, null);
  assert.equal(unknownResume.status, 'not_implemented');
  const probed = buildProfile({
    harnessId: 'codex',
    helpText: 'Usage: codex\n  --resume <id>  resume session\n',
    version: '1.0.0',
  });
  const supportedResume = await adapter.resume({ profile: probed });
  assert.equal(supportedResume.supported, true);
  assert.equal(supportedResume.resumed, false);
  const absent = buildProfile({
    harnessId: 'codex',
    declared: { resume: false },
    helpText: 'Usage: codex\n  --version  show version\n',
  });
  const unsupported = await adapter.resume({ profile: absent });
  assert.equal(unsupported.supported, false);
  assert.equal(unsupported.resumed, false);
});

test('4B adapter：默认 execute 委托 executeHarness 且字段与直接调用等价', async () => {
  const local = {
    id: 'local-fake',
    name: 'Local Fake',
    command: process.execPath,
    args: ['-e', 'process.stdout.write("adapter-ok")'],
    promptTransport: 'stdin',
    timeoutMs: 10_000,
  };
  const direct = await executeHarness({ harness: local, prompt: 'hi', cwd: process.cwd() });
  const viaAdapter = await adapterFromHarness(local).execute({ prompt: 'hi', cwd: process.cwd() });
  for (const key of ['state', 'exitCode', 'output', 'completion', 'outputEmpty', 'error', 'reason']) {
    assert.deepEqual(viaAdapter[key], direct[key], `${key} 应与直接调用一致`);
  }
  assert.equal(viaAdapter.harnessId, 'local-fake');
  assert.equal(viaAdapter.output, 'adapter-ok');
  assert.equal(viaAdapter.completion, 'complete');
});

test('4B adapter：ConfigStore 提供 adapterFor/listAdapters 且包含自定义 Harness', (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-adapters-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 }));
  const store = new ConfigStore(path.join(dir, 'config.json'), path.join(dir, 'capabilities.json'));
  const added = store.addCustom({ name: 'My Custom', command: 'my-agent', args: ['{prompt}'] });
  assert.ok(added?.id);
  const all = store.listAdapters();
  assert.equal(all.length, PRESETS.length + 1);
  assert.ok(all.some((item) => item.id === added.id));
  const customAdapter = store.adapterFor(added.id);
  assert.ok(customAdapter);
  for (const method of ADAPTER_METHODS) assert.equal(typeof customAdapter[method], 'function');
  assert.equal(store.adapterFor('missing_adapter'), null);
  assert.equal(store.adapterFor('claude')?.id, 'claude');
});
