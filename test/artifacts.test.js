/**
 * P-304 / P-306：产物索引与预览。
 *
 * 这一组测试盯的不是「能不能列出文件」（旧版就能，只是列的是路径字符串），
 * 而是四件以前做不到的事：
 *
 *   1. 元数据：类型来自内容而不是后缀，大小与哈希来自真实文件；
 *   2. 重复识别：两份内容相同的文件能互相指认，不是两条互不相干的记录；
 *   3. 授权：索引里写什么路径都不算数，读之前要重新 lstat + realpath；
 *   4. 分页：预览只读有限的一段，二进制不会被硬解成乱码。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';

import {
  ARTIFACT_LIMITS,
  artifactIdOf,
  sha256Buffer,
  sniffMedia,
  zipEntryNames,
} from '../src/artifacts/metadata.js';
import { ArtifactRegistry } from '../src/artifacts/registry.js';
import { ArtifactManager } from '../src/artifacts/manager.js';
import { assertArtifactFile, normalizeRoots, sanitizeRecord } from '../src/artifacts/validation.js';

function tempDir(t, prefix = 'icolink-artifact-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

/* ── 最小 ZIP：只需中央目录里有正确的条目名 ─────────────── */

function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.from(entry.data, 'utf8');
    const body = entry.deflate ? deflateRawSync(raw) : raw;
    const method = entry.deflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + body.length;
  }
  const centralSize = centrals.reduce((sum, item) => sum + item.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

function makeDocx(text = '产物的正文') {
  return makeZip([
    {
      name: 'word/document.xml',
      data: `<w:document><w:body><w:p>${text}</w:p></w:body></w:document>`,
      deflate: true,
    },
  ]);
}

function record(overrides = {}) {
  const now = new Date().toISOString();
  return {
    artifactId: `art_${'a'.repeat(16)}`,
    scope: 'output',
    name: 'out.txt',
    mediaType: 'text/plain',
    size: 3,
    sha256: '',
    path: '/tmp/out.txt',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

/* ── 元数据 ─────────────────────────────────────────────── */

test('P-304 类型识别看内容：改名的 docx 仍然是 docx，纯文本不会被当成 PDF', () => {
  const docx = makeDocx();
  assert.equal(sniffMedia(docx, 'actually-a-pdf.pdf').kind, 'docx', '内容优先于后缀');
  assert.equal(sniffMedia(docx, 'x.bin').category, 'ooxml', '改名成 .bin 也要认出来');
  assert.deepEqual(zipEntryNames(docx), ['word/document.xml'], '中央目录要能只读名字，不解压');

  const pdf = Buffer.from('%PDF-1.7\n假装是一份 PDF');
  assert.equal(sniffMedia(pdf, 'notes.txt').mediaType, 'application/pdf');

  const text = Buffer.from('# 标题\n\n正文');
  const media = sniffMedia(text, 'report.md');
  assert.equal(media.category, 'text');
  assert.equal(media.mediaType, 'text/markdown', '后缀只用来细分文本子类型');

  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  assert.equal(sniffMedia(png, 'x.txt').mediaType, 'image/png');
});

test('P-304 产物 id 由路径决定：同一个文件在两种归属下是同一个 id', () => {
  const file = path.join(os.tmpdir(), 'icolink-id.txt');
  assert.equal(artifactIdOf(file), artifactIdOf(file));
  assert.match(artifactIdOf(file), /^art_[a-f0-9]{16}$/);
  // 归属不参与 id：附件后来变成交付物，不能凭空多出一条记录。
  // 大小写只在 Windows 上等价：POSIX 的 a.txt 与 A.txt 是两个文件。
  if (process.platform === 'win32') {
    assert.equal(artifactIdOf(file), artifactIdOf(file.toUpperCase()));
  }
});

test('P-304 索引记录的形状不对就丢弃，不拿半截记录去拼路径', () => {
  assert.equal(sanitizeRecord({ artifactId: 'bad', path: '/tmp/a' }), null);
  assert.equal(sanitizeRecord({ artifactId: `art_${'a'.repeat(16)}`, path: 'relative.txt' }), null);
  const ok = sanitizeRecord(record({ path: path.join(os.tmpdir(), 'ok.txt') }));
  assert.equal(ok.scope, 'output');
  assert.equal(ok.sha256, '', '空哈希表示没算过，不是内容为空');
  assert.equal(ok.text, null);
});

/* ── 索引落盘 ───────────────────────────────────────────── */

test('P-304 索引落盘后能读回；损坏的文件改名备份，不静默覆盖', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'artifacts', 'index.json');
  const registry = new ArtifactRegistry(file);
  registry.upsertMany([
    record({
      artifactId: `art_${'b'.repeat(16)}`,
      path: path.join(dir, 'a.txt'),
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    }),
  ]);

  const again = new ArtifactRegistry(file);
  assert.equal(again.all().length, 1);
  assert.equal(again.get(`art_${'b'.repeat(16)}`).name, 'out.txt');

  fs.writeFileSync(file, '{ 这不是 JSON', 'utf8');
  const broken = new ArtifactRegistry(file);
  assert.deepEqual(broken.load().records, []);
  const backups = fs.readdirSync(path.dirname(file)).filter((name) => name.includes('.corrupt-'));
  assert.equal(backups.length, 1, '坏索引要留一份备份，不能直接覆盖');
});

test('P-304 同一条记录被两个进程各写一次时，later 的那次不会丢掉 earlier 的创建时间', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'index.json');
  const a = new ArtifactRegistry(file);
  a.upsertMany([
    record({
      artifactId: `art_${'c'.repeat(16)}`,
      path: path.join(dir, 'a.txt'),
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    }),
  ]);
  const b = new ArtifactRegistry(file);
  b.upsertMany([
    record({
      artifactId: `art_${'c'.repeat(16)}`,
      path: path.join(dir, 'a.txt'),
      name: 'renamed.txt',
      createdAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z',
    }),
  ]);
  assert.equal(b.get(`art_${'c'.repeat(16)}`).createdAt, '2026-12-01T00:00:00.000Z');
});

test('P-304 保留策略只清索引记录，不删用户的文件', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'real.txt');
  fs.writeFileSync(file, '成果');
  const registry = new ArtifactRegistry(path.join(dir, 'index.json'));
  registry.upsertMany([
    record({
      artifactId: artifactIdOf(file),
      path: file,
      size: 6,
      createdAt: '2020-01-01T00:00:00.000Z',
      updatedAt: '2020-01-01T00:00:00.000Z',
    }),
  ]);
  const manager = new ArtifactManager({ registry, resolveRoots: () => [dir], retentionDays: 30 });
  const removed = manager.prune();
  assert.deepEqual(removed, [artifactIdOf(file)]);
  assert.equal(manager.list().length, 0);
  assert.ok(fs.existsSync(file), '清理索引不等于删成果');
});

/* ── 路径授权 ───────────────────────────────────────────── */

test('P-304 路径校验：出界、非普通文件、不存在的文件各有明确错误码', async (t) => {
  const root = tempDir(t);
  const outside = tempDir(t, 'icolink-outside-');
  const inside = path.join(root, 'a.txt');
  const outsideFile = path.join(outside, 'secret.txt');
  fs.writeFileSync(inside, 'ok');
  fs.writeFileSync(outsideFile, 'secret');

  const ok = await assertArtifactFile(inside, { roots: [root] });
  assert.equal(ok.size, 2);

  await assert.rejects(
    assertArtifactFile(outsideFile, { roots: [root] }),
    (error) => error.code === 'artifact_forbidden',
  );
  await assert.rejects(
    assertArtifactFile(path.join(root, 'missing.txt'), { roots: [root] }),
    (error) => error.code === 'artifact_missing',
  );
  await assert.rejects(
    assertArtifactFile(root, { roots: [root] }),
    (error) => error.code === 'artifact_not_file',
  );
});

test('P-304 产物是符号链接时拒绝跟随', async (t) => {
  const dir = tempDir(t);
  const target = path.join(dir, 'real.txt');
  const link = path.join(dir, 'link.txt');
  fs.writeFileSync(target, '内容');
  try {
    fs.symlinkSync(target, link);
  } catch {
    t.skip('当前环境不允许创建文件符号链接');
    return;
  }
  await assert.rejects(
    assertArtifactFile(link, { roots: [dir] }),
    (error) => error.code === 'artifact_symlink',
  );
});

/* ── 登记与重复识别 ─────────────────────────────────────── */

test('P-304 同一份内容上传两次：第二条带 duplicateOf，指向第一条', async (t) => {
  const dir = tempDir(t);
  const a = path.join(dir, 'a.txt');
  const b = path.join(dir, 'b.txt');
  fs.writeFileSync(a, '同一份内容');
  fs.writeFileSync(b, '同一份内容');
  const manager = new ArtifactManager({
    file: path.join(dir, 'index.json'),
    resolveRoots: () => [dir],
  });
  const files = await manager.registerUploads([
    { name: 'a.txt', path: a },
    { name: 'b.txt', path: b },
  ]);
  assert.equal(files.length, 2);
  assert.ok(files[0].artifactId);
  assert.equal(files[1].duplicateOf, files[0].artifactId);
  assert.equal(files[0].sha256, sha256Buffer(Buffer.from('同一份内容')));
  assert.equal(files[0].mediaType, 'text/plain');
});

test('P-304 运行产出按相对路径登记，../ 出界的那条被跳过', async (t) => {
  const dir = tempDir(t);
  const outside = tempDir(t, 'icolink-outside-');
  fs.writeFileSync(path.join(dir, 'out.md'), '# 结果');
  fs.writeFileSync(path.join(outside, 'evil.txt'), '不该被登记');

  const run = {
    id: 'run_demo0001',
    cwd: dir,
    permission: {},
    graph: {
      tasks: [{ id: 'task-001', assignedHarness: 'h1', artifacts: ['out.md', '../evil.txt'] }],
    },
    steps: [{ id: 'stp_01', taskId: 'task-001', harnessId: 'h1', artifacts: [] }],
  };
  const manager = new ArtifactManager({
    file: path.join(dir, 'index.json'),
    resolveRoots: () => [dir],
  });
  const result = await manager.indexRun(run);
  assert.equal(result.artifacts.length, 1, '只登记运行目录里的那一个');
  assert.equal(result.artifacts[0].scope, 'output');
  assert.equal(result.artifacts[0].taskId, 'task-001');
  assert.equal(result.artifacts[0].sourceHarness, 'h1');
  assert.equal(result.artifacts[0].sha256, sha256Buffer(Buffer.from('# 结果')));
  assert.deepEqual(
    result.skipped.map((item) => item.reason),
    ['outside_run'],
  );
});

/* ── 预览 ───────────────────────────────────────────────── */

test('P-306 预览按字符分页，最后一页的 nextOffset 为空', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'log.txt');
  fs.writeFileSync(file, 'A'.repeat(500));
  const manager = new ArtifactManager({
    file: path.join(dir, 'index.json'),
    resolveRoots: () => [dir],
  });
  const [entry] = await manager.registerUploads([{ name: 'log.txt', path: file }]);

  const first = await manager.preview(entry.artifactId, { offset: 0, limit: 200 });
  assert.equal(first.kind, 'text');
  assert.equal(first.text.length, 200);
  assert.equal(first.total, 500);
  assert.equal(first.nextOffset, 200);

  const last = await manager.preview(entry.artifactId, { offset: 400, limit: 200 });
  assert.equal(last.text.length, 100);
  assert.equal(last.nextOffset, null);
});

test('P-306 有抽取副本时读副本；副本没了退回原件，原件不可读时明确报二进制', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'a.docx');
  const copied = `${file}.extracted.txt`;
  fs.writeFileSync(file, makeDocx());
  fs.writeFileSync(copied, '抽出来的正文');
  const manager = new ArtifactManager({
    file: path.join(dir, 'index.json'),
    resolveRoots: () => [dir],
  });
  const [entry] = await manager.registerUploads([
    {
      name: 'a.docx',
      path: file,
      textPath: copied,
      textKind: 'docx',
      textStatus: 'extracted',
      textChars: 6,
    },
  ]);
  const page = await manager.preview(entry.artifactId);
  assert.equal(page.kind, 'extracted');
  assert.equal(page.text, '抽出来的正文');

  fs.unlinkSync(copied);
  const fallback = await manager.preview(entry.artifactId);
  assert.equal(fallback.kind, 'binary');
  assert.equal(fallback.text, null);
  assert.equal(fallback.reason, 'extracted', '状态要说清是抽取过、但副本不在了');
});

test('P-306 二进制不会被硬解成乱码', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'pic.png');
  fs.writeFileSync(
    file,
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]),
  );
  const manager = new ArtifactManager({
    file: path.join(dir, 'index.json'),
    resolveRoots: () => [dir],
  });
  const [entry] = await manager.registerUploads([{ name: 'pic.png', path: file }]);
  const page = await manager.preview(entry.artifactId);
  assert.equal(page.kind, 'binary');
  assert.equal(page.text, null);
});

test('P-304 记录被移出授权范围后，预览明确拒绝而不是读到内容', async (t) => {
  const root = tempDir(t);
  const outside = tempDir(t, 'icolink-outside-');
  const file = path.join(outside, 'secret.txt');
  fs.writeFileSync(file, '不该被读到');
  const registry = new ArtifactRegistry(path.join(root, 'index.json'));
  registry.upsertMany([record({ artifactId: artifactIdOf(file), path: file, size: 15 })]);
  const manager = new ArtifactManager({ registry, resolveRoots: () => [root] });
  await assert.rejects(manager.preview(artifactIdOf(file)), (error) => error.code === 'artifact_forbidden');
});

test('P-304 完全访问的运行：只有它自己的权限快照能放行 cwd', async (t) => {
  const root = tempDir(t);
  const outside = tempDir(t, 'icolink-outside-');
  const file = path.join(outside, 'o.txt');
  fs.writeFileSync(file, '任务的产出');
  const run = {
    id: 'run_demo0002',
    cwd: outside,
    permission: { mode: 'full' },
    graph: { tasks: [{ id: 'task-001', assignedHarness: 'h1', artifacts: ['o.txt'] }] },
    steps: [],
  };
  const registry = new ArtifactRegistry(path.join(root, 'index.json'));
  const allowed = new ArtifactManager({
    registry,
    resolveRoots: () => [root],
    // 契约是「返回那次运行被授权的 cwd」，不是布尔值。
    isRunRootAllowed: (runId) => (runId === run.id ? outside : ''),
  });
  const result = await allowed.indexRun(run);
  assert.equal(result.artifacts.length, 1);
  const page = await allowed.preview(result.artifacts[0].artifactId);
  assert.equal(page.kind, 'text');

  const denied = new ArtifactManager({
    registry: new ArtifactRegistry(path.join(root, 'index.json')),
    resolveRoots: () => [root],
    isRunRootAllowed: () => '',
  });
  await assert.rejects(
    denied.preview(result.artifacts[0].artifactId),
    (error) => error.code === 'artifact_forbidden',
    '没有那次运行的授权，就不能靠索引里的 root 读文件',
  );
});

test('P-304 索引条数超过上限时裁掉最旧的，不让文件无限增长', (t) => {
  const dir = tempDir(t);
  const registry = new ArtifactRegistry(path.join(dir, 'index.json'), { maxEntries: 50 });
  const records = [];
  for (let i = 0; i < 60; i += 1) {
    records.push(
      record({
        artifactId: artifactIdOf(path.join(dir, `f${i}.txt`)),
        path: path.join(dir, `f${i}.txt`),
        createdAt: `2026-01-${String((i % 28) + 1).padStart(2, '0')}T00:00:00.000Z`,
        updatedAt: `2026-01-${String((i % 28) + 1).padStart(2, '0')}T00:00:00.000Z`,
      }),
    );
  }
  registry.upsertMany(records);
  assert.equal(registry.all().length, 50);
  assert.ok(ARTIFACT_LIMITS.maxEntries >= 50);
});

test('P-304 配置根被换成链接 / Junction 时不再算授权根', async (t) => {
  const base = tempDir(t);
  const realRoot = path.join(base, 'real');
  fs.mkdirSync(realRoot);
  const link = path.join(base, 'link');
  try {
    // Windows 上 junction 不需要管理员权限，lstat 同样报成符号链接。
    fs.symlinkSync(realRoot, link, 'junction');
  } catch {
    t.skip('当前环境不允许创建目录链接');
    return;
  }
  const roots = await normalizeRoots([link]);
  assert.deepEqual(roots, [], '根被替换成链接后，不能跟随它去授权目标目录');
});

test('P-304 一次索引的哈希总量有预算，超出只记 hashSkipped', async (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x'.repeat(20));
  fs.writeFileSync(path.join(dir, 'b.txt'), 'y'.repeat(20));
  const run = {
    id: 'run_demo0003',
    cwd: dir,
    permission: {},
    graph: { tasks: [{ id: 'task-001', assignedHarness: 'h1', artifacts: ['a.txt', 'b.txt'] }] },
    steps: [],
  };
  const manager = new ArtifactManager({
    file: path.join(dir, 'index.json'),
    resolveRoots: () => [dir],
    hashBudgetBytes: 10,
  });
  const result = await manager.indexRun(run);
  assert.equal(result.artifacts.length, 2);
  for (const artifact of result.artifacts) {
    assert.equal(artifact.sha256, '');
    assert.equal(artifact.hashSkipped, true, '预算用尽要如实标记，不能算半截哈希');
  }
});

test('P-304 另一个进程裁掉的记录不会被本进程的写入复活', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'index.json');
  const oldId = `art_${'d'.repeat(16)}`;
  const a = new ArtifactRegistry(file);
  a.upsertMany([
    record({
      artifactId: oldId,
      path: path.join(dir, 'old.txt'),
      createdAt: '2020-01-01T00:00:00.000Z',
      updatedAt: '2020-01-01T00:00:00.000Z',
    }),
  ]);
  // B 在 A 裁剪之前读到了这条记录。
  const b = new ArtifactRegistry(file);
  b.load();
  a.prune({ retentionDays: 30 });
  assert.equal(a.get(oldId), null);

  b.upsertMany([
    record({
      artifactId: `art_${'e'.repeat(16)}`,
      path: path.join(dir, 'new.txt'),
      createdAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z',
    }),
  ]);

  const disk = new ArtifactRegistry(file);
  disk.load();
  assert.equal(disk.get(oldId), null, '内存里的旧记录不能被当成本进程的改动写回磁盘');
  assert.ok(disk.get(`art_${'e'.repeat(16)}`));
});

test('P-304 检查之后路径被换成另一个文件时，预览拒绝读取', async (t) => {
  const dir = tempDir(t);
  const first = path.join(dir, 'first.txt');
  const second = path.join(dir, 'second.txt');
  fs.writeFileSync(first, 'AAAA');
  fs.writeFileSync(second, 'BBBBBB');
  const manager = new ArtifactManager({
    file: path.join(dir, 'index.json'),
    resolveRoots: () => [dir],
  });
  const [entry] = await manager.registerUploads([{ name: 'first.txt', path: first }]);
  // 模拟「检查通过之后、open 之前」被换掉：记录仍指向 first，但实际读的是
  // 另一个 inode。这里直接调用 storage 层，把 expected 换成 second 的 stat。
  const { readPreviewSlice } = await import('../src/artifacts/storage.js');
  const expected = await assertArtifactFile(first, { roots: [dir] });
  // 先把 first 改名、再用 second 的内容占位，inode 必然不同。
  fs.renameSync(first, path.join(dir, 'first.bak'));
  fs.copyFileSync(second, first);
  await assert.rejects(
    readPreviewSlice(first, { expected, kind: 'text' }),
    (error) => error.code === 'artifact_replaced',
  );
  assert.ok(entry.artifactId);
});

test('P-304 大文件预览：窗口读完要明确标记，不能冒充全文', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'big.txt');
  // 10 KB 纯 ASCII：预览窗口 4 KB，窗口内正好 4096 个字符。
  fs.writeFileSync(file, 'a'.repeat(10_000));
  const { readPreviewSlice } = await import('../src/artifacts/storage.js');
  const first = await readPreviewSlice(file, { maxBytes: 4096, limit: 200 });
  assert.equal(first.partial, true, '文件比窗口大：total 只是窗口内的字数');
  assert.equal(first.windowExhausted, false);
  assert.equal(first.nextOffset, 200);

  // 翻到窗口末尾：下一页按钮会变灰，但界面靠 windowExhausted 说清「到此为止」，
  // 而不是让用户以为 10 KB 的文件只有 4096 字。
  const last = await readPreviewSlice(file, {
    maxBytes: 4096,
    offset: first.total - 100,
    limit: 200,
  });
  assert.equal(last.partial, true);
  assert.equal(last.windowExhausted, true);
  assert.equal(last.nextOffset, null);
  assert.ok(last.total < 10_000, `窗口内 total 不该报全文长度，实际 ${last.total}`);
});

test('P-304 setScope 可以把产出标成最终交付，id 不变', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'final.md');
  fs.writeFileSync(file, '# 交付');
  const manager = new ArtifactManager({
    file: path.join(dir, 'index.json'),
    resolveRoots: () => [dir],
  });
  const [entry] = await manager.registerUploads([{ name: 'final.md', path: file }]);
  const updated = manager.setScope(entry.artifactId, 'final');
  assert.equal(updated.artifactId, entry.artifactId);
  assert.equal(updated.scope, 'final');
});

/* ── 路径别名（P-304 回归）──────────────────────────────── */

/**
 * 造一个「父目录别名」：别名指向 parent，真实文件在 parent/sub 下。
 *
 * 这正是 CI 上出问题的形状：macOS 的 /var → /private/var、Windows 的 8.3
 * 短名、中间某一级是 junction。最终目录本身不是链接，所以授权根不该被拒；
 * 但同一个目录会有两个字符串，纯字符串比较会把它们当成两个地方。
 */
function aliasParent(t, parent) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-alias-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const link = path.join(base, 'link');
  try {
    fs.symlinkSync(parent, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    return '';
  }
  return link;
}

test('P-304 授权根是别名的子目录时按真实路径判定，而不是看字符串', async (t) => {
  const base = tempDir(t);
  const parent = path.join(base, 'parent');
  const real = path.join(parent, 'sub');
  fs.mkdirSync(real, { recursive: true });
  const file = path.join(real, 'note.txt');
  fs.writeFileSync(file, '别名下的文件');
  const alias = aliasParent(t, parent);
  if (!alias) {
    t.skip('当前环境不允许创建目录链接');
    return;
  }

  const info = await assertArtifactFile(file, { roots: [path.join(alias, 'sub')] });
  assert.equal(info.real, fs.realpathSync.native(file));
  assert.equal(info.root, fs.realpathSync.native(real), '返回的归属根必须是真实路径');
});

test('P-304 用别名路径登记附件：必须拿得到 artifactId，记录落在真实路径', async (t) => {
  const base = tempDir(t);
  const parent = path.join(base, 'parent');
  const real = path.join(parent, 'sub');
  fs.mkdirSync(real, { recursive: true });
  const file = path.join(real, 'note.txt');
  fs.writeFileSync(file, '内容');
  const alias = aliasParent(t, parent);
  if (!alias) {
    t.skip('当前环境不允许创建目录链接');
    return;
  }

  const manager = new ArtifactManager({
    file: path.join(base, 'index.json'),
    resolveRoots: () => [real],
  });
  const [entry] = await manager.registerUploads([
    {
      name: 'note.txt',
      path: path.join(alias, 'sub', 'note.txt'),
    },
  ]);
  assert.equal(entry.registered, true, `登记失败：${entry.registerReason || ''}`);
  assert.match(entry.artifactId, /^art_[a-f0-9]{16}$/);

  // publicArtifact 会隐藏 root；落盘索引才是「记录里到底写了什么」的事实。
  const index = JSON.parse(fs.readFileSync(path.join(base, 'index.json'), 'utf8'));
  const record = (index.artifacts || []).find((item) => item.artifactId === entry.artifactId);
  assert.ok(record, '索引里应当有这条记录');
  assert.equal(record.path, fs.realpathSync.native(file), '索引里存的是真实路径');
  assert.equal(record.root, fs.realpathSync.native(real));
});
