import test from 'node:test';
import assert from 'node:assert/strict';

import { compatibilityStatus } from '../src/compatibility.js';

test('P1-5 兼容状态：能力画像版本与当前版本一致且有运行时自检通过 → 已验证', () => {
  const status = compatibilityStatus({
    version: '1.2.3',
    profile: { version: '1.2.3', runtime: { status: 'verified' } },
  });
  assert.equal(status.code, 'verified');
  assert.equal(status.currentVersion, '1.2.3');
  assert.equal(status.profileVersion, '1.2.3');
  assert.equal(status.stale, false);
});

test('P1-5 兼容状态：画像版本与当前版本不一致 → 版本已变化', () => {
  const status = compatibilityStatus({
    version: '1.3.0',
    profile: { version: '1.2.3', runtime: { status: 'verified' } },
  });
  assert.equal(status.code, 'changed');
  assert.equal(status.stale, true);
  assert.equal(status.currentVersion, '1.3.0');
  assert.equal(status.profileVersion, '1.2.3');
});

test('P1-5 兼容状态：只有本地探测版本（画像一致或未自检）→ 本地探测版本，不冒充已验证', () => {
  const matched = compatibilityStatus({
    version: '1.2.3',
    profile: { version: '1.2.3', source: 'probe', runtime: null },
  });
  assert.equal(matched.code, 'local');
  assert.equal(matched.currentVersion, '1.2.3');
  assert.equal(matched.profileVersion, '1.2.3');

  const noProfile = compatibilityStatus({ version: '2.0.0', profile: null });
  assert.equal(noProfile.code, 'local');
  assert.equal(noProfile.currentVersion, '2.0.0');
  assert.equal(noProfile.profileVersion, '');
});

test('P1-5 兼容状态：没有版本号也没有画像 → 未知版本', () => {
  assert.equal(compatibilityStatus({ version: '', profile: null }).code, 'unknown');
  assert.equal(compatibilityStatus({}).code, 'unknown');
  // 画像版本存在但当前探测不到版本：无法判断是否变化，仍如实显示未知。
  const noCurrent = compatibilityStatus({ version: '', profile: { version: '1.0.0' } });
  assert.equal(noCurrent.code, 'unknown');
  assert.equal(noCurrent.profileVersion, '1.0.0');
});
