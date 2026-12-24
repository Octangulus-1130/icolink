/* P1-4 本地可完成部分：发布产物校验脚本与可复现构建/校验 workflow（不创建 Release、不改设置）。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { verifyReleaseDir } from '../scripts/verify-release.mjs';

function tempDir(t, prefix = 'icolink-release-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function setupRelease(dir, version = '2.4.0') {
  const assets = {
    [`icolink-${version}-update.zip`]: Buffer.from('PK fake update'),
    [`icolink-${version}-setup-x64.exe`]: Buffer.from('MZ fake installer'),
    [`icolink-${version}-portable-win-x64.zip`]: Buffer.from('PK fake portable'),
  };
  const lines = [];
  for (const [name, content] of Object.entries(assets)) {
    fs.writeFileSync(path.join(dir, name), content);
    lines.push(`${sha256(content)}  ${name}`);
  }
  const sums = `${lines.join('\n')}\n`;
  fs.writeFileSync(path.join(dir, 'SHA256SUMS.txt'), sums);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  fs.writeFileSync(
    path.join(dir, 'SHA256SUMS.txt.sig'),
    `${sign(null, Buffer.from(sums), privateKey).toString('base64')}\n`,
  );
  return { assets, sums, publicKey: publicKey.export({ type: 'spki', format: 'pem' }), privateKey };
}

test('发布产物校验：SHA256SUMS 与 Ed25519 签名一致通过，篡改/缺失/坏签名与非法版本失败', (t) => {
  const dir = tempDir(t);
  const { assets, publicKey } = setupRelease(dir, '2.4.0');
  const invalidVersion = verifyReleaseDir(dir, { version: '../../evil', publicKey });
  assert.equal(invalidVersion.ok, false);
  assert.ok(invalidVersion.errors.some((item) => /版本/.test(item)));
  const ok = verifyReleaseDir(dir, { version: '2.4.0', publicKey });
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.equal(ok.errors.length, 0);
  assert.equal(ok.files.length, Object.keys(assets).length);
  assert.ok(ok.files.every((file) => file.matches));

  const update = path.join(dir, 'icolink-2.4.0-update.zip');
  fs.writeFileSync(update, Buffer.from('tampered'));
  const tampered = verifyReleaseDir(dir, { version: '2.4.0', publicKey });
  assert.equal(tampered.ok, false);
  assert.ok(tampered.errors.some((item) => /SHA-256 不匹配/.test(item)));
  fs.writeFileSync(update, assets['icolink-2.4.0-update.zip']);

  fs.writeFileSync(path.join(dir, 'icolink-2.4.0-setup-x64.exe'), Buffer.from('other'));
  fs.writeFileSync(
    path.join(dir, 'SHA256SUMS.txt'),
    fs
      .readFileSync(path.join(dir, 'SHA256SUMS.txt'), 'utf8')
      .replace(
        /^([a-f0-9]{64})\s{2}icolink-2\.4\.0-setup-x64\.exe$/m,
        `${sha256(Buffer.from('other'))}  icolink-2.4.0-setup-x64.exe`,
      ),
  );
  // 清单被改写后签名不再匹配。
  const badSig = verifyReleaseDir(dir, { version: '2.4.0', publicKey });
  assert.equal(badSig.ok, false);
  assert.ok(badSig.errors.some((item) => /签名校验失败/.test(item)));

  // 缺失必需产物（用错误版本查找）失败。
  const missing = verifyReleaseDir(dir, { version: '9.9.9', publicKey });
  assert.equal(missing.ok, false);
  assert.ok(missing.errors.some((item) => /缺少/.test(item)));

  // 未签名清单：默认拒绝；显式 --skip-signature 可只校验哈希并给警告。
  fs.rmSync(path.join(dir, 'SHA256SUMS.txt.sig'));
  const unsigned = verifyReleaseDir(dir, { version: '2.4.0', publicKey });
  assert.equal(unsigned.ok, false);
  assert.ok(unsigned.errors.some((item) => /缺少 SHA256SUMS\.txt\.sig/.test(item)));
  const skipped = verifyReleaseDir(dir, { version: '2.4.0', publicKey, requireSignature: false });
  assert.equal(skipped.ok, true, JSON.stringify(skipped.errors));
  assert.ok(skipped.warnings.some((item) => /签名/.test(item)));

  // 清单里出现路径穿越条目（即使签名有效）也必须拒绝。
  const evilDir = tempDir(t, 'icolink-release-evil-');
  const setup2 = setupRelease(evilDir, '2.4.0');
  const evilSums = `${setup2.sums}${'a'.repeat(64)}  ../evil.txt\n`;
  fs.writeFileSync(path.join(evilDir, 'SHA256SUMS.txt'), evilSums);
  fs.writeFileSync(
    path.join(evilDir, 'SHA256SUMS.txt.sig'),
    `${sign(null, Buffer.from(evilSums), setup2.privateKey).toString('base64')}\n`,
  );
  const evil = verifyReleaseDir(evilDir, { version: '2.4.0', publicKey: setup2.publicKey });
  assert.equal(evil.ok, false);
  assert.ok(evil.errors.some((item) => /非法文件名/.test(item)));
});

test('发布 workflow：可复现构建/校验 Windows 安装器+update.zip+SHA256SUMS(.sig)，不发布 Release', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const file = path.join(root, '.github', 'workflows', 'release-verify.yml');
  assert.equal(fs.existsSync(file), true);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /workflow_dispatch/);
  assert.match(text, /permissions:\s*\n\s*contents: read/);
  // dispatch 输入不能直接插值进 shell 脚本（防脚本注入），应经 env 传参。
  assert.equal(text.includes('source_ref=${{'), false);
  assert.match(text, /SOURCE_REF: \$\{\{ inputs\.ref/);
  assert.match(text, /source_ref=\$SOURCE_REF/);
  assert.match(text, /npm run package:update/);
  assert.match(text, /npm run package:installer/);
  assert.match(text, /ICOLINK_SIGN_THUMBPRINT/);
  assert.match(text, /scripts\/sign-update\.mjs/);
  assert.match(text, /scripts\/verify-release\.mjs/);
  assert.equal(/gh release create|softprops\/action-gh-release|gh release upload/.test(text), false);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['verify:release'], 'node scripts/verify-release.mjs');
});
