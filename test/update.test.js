/* 更新逻辑的回归测试。
 *
 * 这里只有两件容易错的事，但都错得很昂贵：版本比较（比错了要么永远不更新，
 * 要么被降级覆盖）与预发布过滤（比错了等于让 beta 的 bug 顺着自动更新扩散）。
 * 真正的下载/覆盖不在这里测——那需要造一个 GitHub 与一个安装目录，
 * 相关路径靠 review 与 `npm run doctor` 兜。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';

import { compareVersions, checkForUpdate, parseSums, verifyUpdateSignature } from '../src/update.js';

function release(tag, extra = {}) {
  return {
    tag_name: tag,
    name: tag,
    html_url: `https://github.com/Octangulus-1130/icolink/releases/tag/${tag}`,
    body: '',
    published_at: '2026-12-06T00:00:00Z',
    prerelease: tag.includes('-'),
    draft: false,
    zipball_url: '',
    ...extra,
  };
}

function fakeFetch(list) {
  return async () => ({ ok: true, json: async () => list });
}

test('版本比较：预发布低于同号正式版，序号按数字比', () => {
  assert.equal(compareVersions('1.0.0-beta.2', '1.0.0-beta'), 1);
  assert.equal(compareVersions('1.0.0-beta', '1.0.0'), -1);
  assert.equal(compareVersions('1.0.0', '1.0.0-beta.2'), 1);
  assert.equal(compareVersions('1.0.0-beta.11', '1.0.0-beta.2'), 1, 'beta.11 比 beta.2 新，别按字符串比');
  assert.equal(compareVersions('1.0.0-rc.1', '1.0.0-beta.11'), 1);
  assert.equal(compareVersions('v1.0.1', '1.0.0'), 1, 'tag 前缀 v 要被忽略');
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
});

test('版本比较：认不出的写法一律当成相等，不要乱判升级', () => {
  assert.equal(compareVersions('not-a-version', '1.0.0'), 0);
  assert.equal(compareVersions('', '1.0.0'), 0);
});

test('B07 更新清单：Ed25519 签名通过，篡改/坏签名拒绝', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const sums = [
    'a'.repeat(64) + '  icolink-2.0.0-update.zip',
    'b'.repeat(64) + '  icolink-2.0.0-setup.exe',
  ].join('\n');
  const signature = sign(null, Buffer.from(sums), privateKey).toString('base64');

  assert.equal(verifyUpdateSignature(sums, signature, publicKey), true);
  assert.deepEqual([...parseSums(sums).keys()], ['icolink-2.0.0-update.zip', 'icolink-2.0.0-setup.exe']);
  assert.equal(
    verifyUpdateSignature(`${sums}\n${'c'.repeat(64)}  evil.zip`, signature, publicKey),
    false,
    '清单被追加内容后签名必须失效',
  );
  assert.equal(verifyUpdateSignature(sums, 'not-base64', publicKey), false);
});

test('正式版用户不会被推到预发布版', async () => {
  const info = await checkForUpdate('1.0.0', {
    fetchImpl: fakeFetch([release('v1.0.1-beta.1'), release('v1.0.0')]),
  });
  assert.equal(info.hasUpdate, false, '没有更高的正式版就不该提示更新');
  // latest 仍然会带回来（界面要显示「已是最新」里的版本号），只是不该触发更新。
  assert.equal(info.latest.version, '1.0.0');
  assert.equal(info.latest.prerelease, false);
});

test('beta 用户可以继续收到 beta', async () => {
  const info = await checkForUpdate('1.0.0-beta.2', {
    fetchImpl: fakeFetch([release('v1.0.1-beta.1'), release('v1.0.0-beta.3')]),
  });
  assert.equal(info.hasUpdate, true);
  // 1.0.1-beta.1 比 1.0.0-beta.3 新：beta 之间也按语义比，不按「谁的 beta 号大」。
  assert.equal(info.latest.version, '1.0.1-beta.1');
  assert.equal(info.latest.prerelease, true);
});

test('正式版出现时 beta 用户应该升上去', async () => {
  const info = await checkForUpdate('1.0.0-beta.2', {
    fetchImpl: fakeFetch([release('v1.0.0')]),
  });
  assert.equal(info.hasUpdate, true);
  assert.equal(info.latest.version, '1.0.0');
});

test('已是最新时不报更新，draft 不参与比较', async () => {
  const info = await checkForUpdate('1.0.0', {
    fetchImpl: fakeFetch([release('v1.0.0'), release('v9.9.9', { draft: true })]),
  });
  assert.equal(info.hasUpdate, false);
  assert.equal(info.latest.version, '1.0.0');
});

test('被 GitHub 限流时要说清配额与恢复时间，别只丢一个 403', async () => {
  const headers = new Map([
    ['x-ratelimit-remaining', '0'],
    ['x-ratelimit-reset', String(Math.floor(Date.now() / 1000) + 600)],
  ]);
  const fetchImpl = async () => ({
    ok: false,
    status: 403,
    headers: { get: (key) => headers.get(key) ?? null },
    json: async () => ({ message: 'API rate limit exceeded' }),
  });
  await assert.rejects(
    () => checkForUpdate('1.0.0', { fetchImpl }),
    (error) => /限流/.test(error.message) && /分钟/.test(error.message),
  );
});
