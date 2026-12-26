import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('D2 团队协作边界文档：明确本地单用户定位、未实现项与未来条件，README/CHANGELOG 同步', () => {
  const docPath = path.join(ROOT, 'docs', 'team-collaboration-boundaries.md');
  assert.equal(fs.existsSync(docPath), true, '缺少 docs/team-collaboration-boundaries.md');
  const doc = fs.readFileSync(docPath, 'utf8');
  for (const keyword of [
    '单机',
    '单用户',
    'userDecision',
    'decisionGate',
    '多用户',
    '账号',
    '权限',
    '威胁模型',
  ]) {
    assert.match(doc, new RegExp(keyword), `边界文档缺少 ${keyword}`);
  }
  assert.match(doc, /评论/);
  assert.match(doc, /托管/);
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.match(readme, /team-collaboration-boundaries\.md/);
  assert.match(readme, /本地单用户/);
  const changelog = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8');
  assert.match(changelog, /阶段 D|批次 10/);
});
