import test from 'node:test';
import assert from 'node:assert/strict';

import { CHECK_STATUS, SELF_CHECK_PROMPT, describeSelfCheck, runSelfCheck } from '../src/harness-check.js';

const harness = { id: 'a', name: '甲', detected: true, version: '1.2.3' };
const probedProfile = {
  entries: {
    stdin: { value: true, source: 'probe' },
    streaming: { value: true, source: 'probe' },
    mcp: { value: null, source: 'unknown' },
  },
};

test('O-204 三级都过才算已验证', async () => {
  const result = await runSelfCheck({
    harness,
    profile: probedProfile,
    execute: async () => ({ state: 'COMPLETED', output: 'OK', durationMs: 12 }),
  });
  assert.equal(result.status, CHECK_STATUS.VERIFIED);
  assert.equal(result.stages.args.ok, true);
  assert.equal(result.stages.start.ok, true);
  assert.equal(result.stages.functional.ok, true);
  assert.equal(result.stages.functional.matched, true);
  assert.match(describeSelfCheck(result), /三级都通过/);
});

test('O-204 自检把调用方给的密钥传给执行器（与正常运行同一份）', async () => {
  const seen = [];
  const result = await runSelfCheck({
    harness,
    profile: probedProfile,
    secrets: { OPENAI_API_KEY: 'sk-self-check' },
    execute: async (args) => {
      seen.push(args.secrets);
      return { state: 'COMPLETED', output: 'OK', durationMs: 5 };
    },
  });
  assert.equal(result.stages.functional.ok, true);
  assert.deepEqual(seen[0], { OPENAI_API_KEY: 'sk-self-check' });
  // 没传 secrets 时保持空对象，不凭空注入。
  const plain = [];
  await runSelfCheck({
    harness,
    profile: probedProfile,
    execute: async (args) => {
      plain.push(args.secrets);
      return { state: 'COMPLETED', output: 'OK', durationMs: 5 };
    },
  });
  assert.deepEqual(plain[0], {});
});

test('O-204 能启动但跑不出结果时只算部分验证，不能冒充已验证', async () => {
  const result = await runSelfCheck({
    harness,
    profile: probedProfile,
    execute: async () => ({ state: 'FAILED', output: '', error: '未登录', durationMs: 30 }),
  });
  assert.equal(result.status, CHECK_STATUS.PARTIAL);
  assert.equal(result.stages.functional.ok, false);
  assert.match(result.stages.functional.detail, /未登录/);
  assert.match(describeSelfCheck(result), /部分验证/);
});

test('O-204 帮助里没有确认任何能力时，即使跑通也只是部分验证', async () => {
  const result = await runSelfCheck({
    harness,
    profile: { entries: { stdin: { value: null, source: 'unknown' } } },
    execute: async () => ({ state: 'COMPLETED', output: 'OK' }),
  });
  assert.equal(result.status, CHECK_STATUS.PARTIAL);
  assert.equal(result.stages.args.ok, false);
});

test('O-204 没装或启动不了直接判失败，且不再花一次调用', async () => {
  let called = 0;
  const result = await runSelfCheck({
    harness: { id: 'b', detected: false, version: '' },
    profile: probedProfile,
    execute: async () => {
      called += 1;
      return { state: 'COMPLETED', output: 'OK' };
    },
  });
  assert.equal(result.status, CHECK_STATUS.FAILED);
  assert.equal(called, 0, '启动都不成功就不该再调模型');
  assert.match(describeSelfCheck(result), /无法启动/);
});

test('O-204 没有执行器时是未知，不是通过', async () => {
  const result = await runSelfCheck({ harness, profile: probedProfile });
  assert.equal(result.status, CHECK_STATUS.UNKNOWN);
  assert.equal(result.stages.functional.skipped, true);
  assert.match(describeSelfCheck(result), /未做运行时验证/);
});

test('O-204 执行器抛错也要收成一条失败原因，不让异常冒出去', async () => {
  const result = await runSelfCheck({
    harness,
    profile: probedProfile,
    execute: async () => {
      throw new Error('spawn EACCES');
    },
  });
  assert.equal(result.status, CHECK_STATUS.PARTIAL);
  assert.match(result.stages.functional.detail, /EACCES/);
});

test('O-204 自检指令要求固定回答，且不碰文件', () => {
  assert.match(SELF_CHECK_PROMPT, /OK/);
  assert.match(SELF_CHECK_PROMPT, /不要读写文件/);
});

/* ── 单项能力（计划里原来七项都没有独立结论） ───────────── */

test('O-204 单项能力：stdin 与流式从真实调用取证，其余显式 unknown', async () => {
  let calls = 0;
  const result = await runSelfCheck({
    harness,
    profile: probedProfile,
    execute: async ({ onChunk }) => {
      calls += 1;
      onChunk?.('O');
      onChunk?.('K');
      return { state: 'COMPLETED', output: 'OK', stdinMode: true };
    },
  });

  assert.equal(calls, 1, 'depth 未开启时只该有一次调用');
  assert.equal(result.abilities.stdin.status, 'verified');
  assert.match(result.abilities.stdin.detail, /stdin/);
  assert.equal(result.abilities.streaming.status, 'verified');
  assert.match(result.abilities.streaming.detail, /2 块/);

  // 这三项需要受控长任务 / 文件授权 / 外部网络，自检不发起：
  // 必须留 unknown 并写明原因，不能假装验过。
  for (const key of ['cancellation', 'tempdir', 'network']) {
    assert.equal(result.abilities[key].status, 'unknown', `${key} 不能凭空 verified`);
    assert.ok(result.abilities[key].detail.length > 10, `${key} 要说清为什么没验`);
  }
  assert.equal(result.abilities.structured.status, 'unknown', 'deep 未开时不做结构化');
});

test('O-204 一次性输出不算流式：既不说支持，也不说不支持', async () => {
  const result = await runSelfCheck({
    harness,
    profile: probedProfile,
    execute: async ({ onChunk }) => {
      onChunk?.('OK');
      return { state: 'COMPLETED', output: 'OK', stdinMode: false };
    },
  });
  assert.equal(result.abilities.streaming.status, 'unknown');
  assert.match(result.abilities.streaming.detail, /一次性到达/);
  assert.equal(result.abilities.stdin.status, 'unknown');
  assert.match(result.abilities.stdin.detail, /没有走 stdin/);
});

test('O-204 深度自检：真发第二次调用验结构化输出（成功与失败两条路）', async () => {
  let calls = 0;
  const ok = await runSelfCheck({
    harness,
    profile: probedProfile,
    deep: true,
    execute: async ({ prompt }) => {
      calls += 1;
      if (prompt.includes('结构化输出自检')) return { state: 'COMPLETED', output: '{"ok":true}' };
      return { state: 'COMPLETED', output: 'OK', stdinMode: true };
    },
  });
  assert.equal(calls, 2, '深度自检要多发一次调用');
  assert.equal(ok.abilities.structured.status, 'verified');

  const bad = await runSelfCheck({
    harness,
    profile: probedProfile,
    deep: true,
    execute: async ({ prompt }) => {
      if (prompt.includes('结构化输出自检')) return { state: 'COMPLETED', output: '抱歉，我不能只回 JSON' };
      return { state: 'COMPLETED', output: 'OK' };
    },
  });
  assert.equal(bad.abilities.structured.status, 'failed');
  assert.match(bad.abilities.structured.detail, /JSON/);
});
