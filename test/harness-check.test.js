import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CHECK_STATUS,
  SELF_CHECK_PROMPT,
  describeSelfCheck,
  runSelfCheck,
} from '../src/harness-check.js';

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
    execute: async () => { called += 1; return { state: 'COMPLETED', output: 'OK' }; },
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
    execute: async () => { throw new Error('spawn EACCES'); },
  });
  assert.equal(result.status, CHECK_STATUS.PARTIAL);
  assert.match(result.stages.functional.detail, /EACCES/);
});

test('O-204 自检指令要求固定回答，且不碰文件', () => {
  assert.match(SELF_CHECK_PROMPT, /OK/);
  assert.match(SELF_CHECK_PROMPT, /不要读写文件/);
});
