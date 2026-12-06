/* `buildChildEnv` 是纯函数，但它是「子进程能看见什么」的唯一出口。
 *
 * 这里盯三件事：白名单之外不继承、点名透传才带、令牌删干净（含大小写变体）。
 * 每一条都是「漏了不会报错、只会在某天被发现」的类型。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildChildEnv } from '../src/runner.js';

function withEnv(patch, run) {
  const before = new Map();
  for (const key of Object.keys(patch)) {
    before.set(key, process.env[key]);
    process.env[key] = patch[key];
  }
  try {
    return run();
  } finally {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('白名单之外的环境变量不继承：随手 export 的东西不该流进每个 CLI', () => {
  withEnv({ ICOLINK_TEST_UNLISTED: 'leak' }, () => {
    const env = buildChildEnv({});
    assert.equal(env.ICOLINK_TEST_UNLISTED, undefined);
  });
});

test('点名透传才带过去', () => {
  withEnv({ ICOLINK_TEST_PASS: 'ok' }, () => {
    assert.equal(buildChildEnv({ passthrough: ['ICOLINK_TEST_PASS'] }).ICOLINK_TEST_PASS, 'ok');
    assert.equal(buildChildEnv({}).ICOLINK_TEST_PASS, undefined);
  });
});

test('NODE_OPTIONS / NODE_PATH 即使被点名也不透传', () => {
  withEnv({ NODE_OPTIONS: '--require ./evil.js', NODE_PATH: 'C:\\evil' }, () => {
    const env = buildChildEnv({ passthrough: ['NODE_OPTIONS', 'NODE_PATH'] });
    assert.equal(env.NODE_OPTIONS, undefined, '这句等于「每次 spawn 都执行一段代码」');
    assert.equal(env.NODE_PATH, undefined);
  });
});

test('令牌按大小写不敏感删除：Icolink_Token 这种写法也得消失', () => {
  withEnv({ Icolink_Token: 'secret-value' }, () => {
    const env = buildChildEnv({ passthrough: ['Icolink_Token'] });
    assert.equal(env.Icolink_Token, undefined);
  });
});

test('harness 预设 env 与本次注入覆盖同名系统变量', () => {
  withEnv({ ICOLINK_TEST_BASE: 'system' }, () => {
    const env = buildChildEnv({
      passthrough: ['ICOLINK_TEST_BASE'],
      harness: { env: { ICOLINK_TEST_BASE: 'preset' } },
      extraEnv: { ICOLINK_TEST_BASE: 'bridge' },
    });
    assert.equal(env.ICOLINK_TEST_BASE, 'bridge', '越靠后优先级越高');
  });
});

test('不传染 Electron 的 node 模式', () => {
  withEnv({ ELECTRON_RUN_AS_NODE: '1' }, () => {
    const env = buildChildEnv({ passthrough: ['ELECTRON_RUN_AS_NODE'] });
    assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
  });
});
