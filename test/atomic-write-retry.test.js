import test from 'node:test';
import assert from 'node:assert/strict';

import { renameWithRetrySync } from '../src/util.js';

function codedError(code) {
  const error = new Error(`simulated ${code}`);
  error.code = code;
  return error;
}

test('renameWithRetrySync：Windows 瞬时 EPERM/EACCES/EBUSY 有界退避后成功', () => {
  const delays = [];
  let attempts = 0;
  const result = renameWithRetrySync('a.tmp', 'a.json', {
    platform: 'win32',
    sleep: (ms) => delays.push(ms),
    rename: () => {
      attempts += 1;
      if (attempts === 1) throw codedError('EBUSY');
      if (attempts === 2) throw codedError('EPERM');
      if (attempts === 3) throw codedError('EACCES');
      return 'ok';
    },
  });
  assert.equal(result, 'ok');
  assert.equal(attempts, 4);
  assert.equal(delays.length, 3);
  assert.ok(delays.every((ms) => ms > 0));
});

test('renameWithRetrySync：Windows 持久失败在有限重试后抛出原始错误', () => {
  const original = codedError('EACCES');
  const delays = [];
  let attempts = 0;
  assert.throws(
    () =>
      renameWithRetrySync('a.tmp', 'a.json', {
        platform: 'win32',
        sleep: (ms) => delays.push(ms),
        rename: () => {
          attempts += 1;
          throw original;
        },
      }),
    (error) => error === original && error.code === 'EACCES',
  );
  assert.equal(attempts, delays.length + 1);
  assert.ok(attempts <= 7, '重试次数必须固定有界');
  assert.ok(delays.reduce((sum, ms) => sum + ms, 0) <= 3000, '总等待必须固定有界');
});

test('renameWithRetrySync：非 Windows 平台与非瞬时错误码不重试', () => {
  for (const [platform, code] of [
    ['linux', 'EBUSY'],
    ['darwin', 'EPERM'],
    ['win32', 'ENOENT'],
  ]) {
    const original = codedError(code);
    let attempts = 0;
    let slept = 0;
    assert.throws(
      () =>
        renameWithRetrySync('a.tmp', 'a.json', {
          platform,
          sleep: () => {
            slept += 1;
          },
          rename: () => {
            attempts += 1;
            throw original;
          },
        }),
      (error) => error === original,
    );
    assert.equal(attempts, 1, `${platform}/${code} 不应重试`);
    assert.equal(slept, 0, `${platform}/${code} 不应等待`);
  }
});
