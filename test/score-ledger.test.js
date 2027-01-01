import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ScoreLedger,
  MAX_PROCESSED_RUNS,
  MAX_LEDGER_BUCKETS,
  AGGREGATION_VERSION,
} from '../src/harness-score/ledger.js';
import { buildScorecard } from '../src/harness-score/build.js';

const NOW = Date.parse('2026-12-27T12:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();

function tmpDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-ledger-')));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      /* Windows 偶发 EBUSY：临时目录清理失败不掩盖测试断言结果 */
    }
  });
  return dir;
}

function task(overrides = {}) {
  return {
    id: 't1',
    title: '秘密标题不该进账本',
    description: '秘密描述不该进账本',
    status: 'COMPLETED',
    assignedHarness: 'alpha',
    requires: ['coding'],
    reviews: [{ status: 'PASS', independenceOk: true }],
    artifacts: [],
    history: [],
    ...overrides,
  };
}

function step(overrides = {}) {
  return {
    id: 'stp_1',
    harnessId: 'alpha',
    taskId: 't1',
    role: 'maker',
    deliverable: true,
    state: 'COMPLETED',
    output: '秘密输出正文不该进账本',
    durationMs: 120,
    usage: { tokens: 10, costUsd: 0.02, tokensSource: 'measured', costSource: 'measured' },
    ...overrides,
  };
}

function run(overrides = {}) {
  return {
    id: 'run_ledger0001',
    kind: 'run',
    mode: 'lead',
    state: 'COMPLETED',
    outcome: 'ok',
    projectId: 'prj_ab12cd34',
    prompt: '秘密指令不该进账本 / D:/AI-works/secret.txt',
    createdAt: iso(NOW - 3600_000),
    endedAt: iso(NOW - 3600_000),
    graph: { tasks: [task()] },
    steps: [step()],
    quality: { verdict: 'ok' },
    citations: [{ valid: true }],
    userDecision: { decision: 'accepted' },
    ...overrides,
  };
}

test('聚合账本：写入幂等、trial 跳过、无正文/路径，读取保留统计', (t) => {
  const dir = tmpDir(t);
  const ledger = new ScoreLedger({ dataDir: dir, now: () => NOW });
  assert.equal(ledger.file, path.join(dir, 'scores', 'aggregate.json'));
  const first = ledger.recordRun(run(), { versions: { alpha: '1.0' } });
  assert.equal(first.recorded, true);
  const again = ledger.recordRun(run(), { versions: { alpha: '1.0' } });
  assert.deepEqual(again, { recorded: false, reason: 'duplicate' });
  const trial = ledger.recordRun(run({ id: 'run_trial0009', kind: 'trial' }), {});
  assert.deepEqual(trial, { recorded: false, reason: 'trial' });

  const raw = fs.readFileSync(ledger.file, 'utf8');
  for (const secret of ['秘密标题', '秘密描述', '秘密输出正文', '秘密指令', 'D:/AI-works', '/secret.txt']) {
    assert.equal(raw.includes(secret), false, `账本不应包含 ${secret}`);
  }
  const parsed = JSON.parse(raw);
  assert.equal(parsed.schema, 1);
  assert.equal(parsed.aggregationVersion, AGGREGATION_VERSION);
  assert.equal(parsed.policyVersion, '1.0-batch1');
  assert.deepEqual(parsed.lastProcessedRunIds, ['run_ledger0001']);
  assert.ok(parsed.harnesses.alpha.versions['1.0'].buckets['coding|lead|maker']);

  const read = ledger.read({ currentVersions: { alpha: '1.0' } });
  assert.equal(read.ok, true);
  assert.equal(read.meta.processedRuns, 1);
  assert.equal(read.meta.versionDiscounted, 0);
  assert.equal(read.stats.get('alpha').has('coding|lead|maker'), true);
});

test('聚合账本：重建与派生一致（同一数据集合分数一致）', (t) => {
  const dir = tmpDir(t);
  const ledger = new ScoreLedger({ dataDir: dir, now: () => NOW });
  const runs = [
    run(),
    run({
      id: 'run_ledger0002',
      createdAt: iso(NOW - 10 * 86400_000),
      endedAt: iso(NOW - 10 * 86400_000),
      graph: { tasks: [task({ id: 't2', status: 'FAILED', requires: ['writing'], reviews: [] })] },
      steps: [step({ id: 's2', taskId: 't2', state: 'FAILED', output: '', durationMs: 90 })],
      quality: { verdict: 'attention' },
    }),
  ];
  const versions = { alpha: '1.0' };
  const rebuilt = ledger.rebuild(runs, { versions, now: NOW });
  assert.equal(rebuilt.rebuilt, true);
  assert.equal(rebuilt.processed, 2);
  const read = ledger.read({ currentVersions: versions });
  const profiles = { alpha: { version: '1.0', entries: { coding: { value: true, source: 'probe' } } } };
  const fromLedger = buildScorecard(runs, {
    now: NOW,
    days: 30,
    capabilityProfiles: profiles,
    source: 'aggregate',
    ledgerData: { stats: read.stats, stale: false },
  });
  const fromRuns = buildScorecard(runs, {
    now: NOW,
    days: 30,
    capabilityProfiles: profiles,
    source: 'derived',
  });
  const a = fromLedger.harnesses.find((item) => item.harnessId === 'alpha');
  const b = fromRuns.harnesses.find((item) => item.harnessId === 'alpha');
  assert.ok(a && b);
  assert.ok(Math.abs(a.score - b.score) < 1e-4, `${a.score} vs ${b.score}`);
  assert.ok(Math.abs(a.nEff - b.nEff) < 1e-4);
  assert.equal(a.nTotal, b.nTotal);
  for (const key of Object.keys(a.dims)) {
    assert.ok(
      Math.abs((a.dims[key].score ?? -1) - (b.dims[key].score ?? -1)) < 1e-4,
      `dim ${key}: ${a.dims[key].score} vs ${b.dims[key].score}`,
    );
  }
});

test('聚合账本：版本漂移折扣 0.3 并标注；旧 aggregationVersion 自动视为不可用', (t) => {
  const dir = tmpDir(t);
  const ledger = new ScoreLedger({ dataDir: dir, now: () => NOW });
  ledger.recordRun(run(), { versions: { alpha: '1.0' } });
  const same = ledger.read({ currentVersions: { alpha: '1.0' } });
  const stale = ledger.read({ currentVersions: { alpha: '2.0' } });
  assert.equal(stale.ok, true);
  assert.equal(stale.meta.versionDiscounted, 1);
  const cellSame = same.stats.get('alpha').get('coding|lead|maker').dims.get('reliability');
  const cellStale = stale.stats.get('alpha').get('coding|lead|maker').dims.get('reliability');
  const eff = (map) => [...map.values()][0];
  assert.ok(Math.abs(eff(cellStale).sw - eff(cellSame).sw * 0.3) < 1e-6);
  assert.equal(eff(cellStale).n, eff(cellSame).n);

  const file = ledger.file;
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.aggregationVersion = 999;
  fs.writeFileSync(file, JSON.stringify(raw), 'utf8');
  const old = ledger.read();
  assert.equal(old.ok, false);
  assert.equal(old.meta.stale, true);
  // 旧结构写入时会被备份并从空账本重建
  const recorded = ledger.recordRun(run({ id: 'run_ledger0009' }), { versions: { alpha: '1.0' } });
  assert.equal(recorded.recorded, true);
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after.aggregationVersion, AGGREGATION_VERSION);
  assert.ok(fs.readdirSync(path.join(dir, 'scores')).some((name) => name.includes('.corrupt-')));
});

test('聚合账本：有界裁剪（processedRunIds/harness/bucket）', (t) => {
  const dir = tmpDir(t);
  const fastWrite = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value), 'utf8');
  };
  const ledger = new ScoreLedger({ dataDir: dir, now: () => NOW, write: fastWrite });
  // 60 个不同任务类型的桶超过每 Harness 48 桶上限
  const types = Array.from({ length: 60 }, (_, i) => `type${i}`);
  const manyBuckets = run({
    id: 'run_bucketmany1',
    graph: { tasks: types.map((type, i) => task({ id: `t${i}`, requires: [type], reviews: [] })) },
    steps: types.map((_, i) => step({ id: `s${i}`, taskId: `t${i}`, output: 'ok', durationMs: 100 + i })),
  });
  ledger.recordRun(manyBuckets, { versions: { alpha: '1.0' } });
  let parsed = JSON.parse(fs.readFileSync(ledger.file, 'utf8'));
  assert.ok(
    Object.keys(parsed.harnesses.alpha.versions['1.0'].buckets).length <= MAX_LEDGER_BUCKETS,
    '每 Harness 桶数量必须被裁剪到 48 以内',
  );
  assert.ok(Buffer.byteLength(fs.readFileSync(ledger.file, 'utf8'), 'utf8') <= 512 * 1024);

  for (let i = 0; i < MAX_PROCESSED_RUNS + 4; i += 1) {
    ledger.recordRun(run({ id: `run_cap${String(i).padStart(5, '0')}`, graph: { tasks: [] }, steps: [] }), {
      versions: { alpha: '1.0' },
    });
  }
  parsed = JSON.parse(fs.readFileSync(ledger.file, 'utf8'));
  assert.equal(parsed.lastProcessedRunIds.length, MAX_PROCESSED_RUNS);
  assert.equal(parsed.lastProcessedRunIds.includes('run_cap00000'), false);
});

test('聚合账本：写失败抛出且不破坏已有文件；reset 仅清聚合文件', (t) => {
  const dir = tmpDir(t);
  const good = new ScoreLedger({ dataDir: dir, now: () => NOW });
  good.recordRun(run(), { versions: { alpha: '1.0' } });
  const before = fs.readFileSync(good.file, 'utf8');

  const failing = new ScoreLedger({
    dataDir: dir,
    now: () => NOW,
    write: () => {
      throw new Error('disk full');
    },
  });
  assert.throws(
    () => failing.recordRun(run({ id: 'run_ledger0002' }), { versions: { alpha: '1.0' } }),
    /disk full/,
  );
  assert.equal(fs.readFileSync(good.file, 'utf8'), before);
  const read = good.read({ currentVersions: { alpha: '1.0' } });
  assert.equal(read.meta.processedRuns, 1);

  const reset = good.reset();
  assert.equal(reset.cleared, true);
  assert.equal(fs.existsSync(good.file), false);
});

test('聚合账本：版本串含空格/括号时同版本不折扣、换版本才折扣 0.3', (t) => {
  const dir = tmpDir(t);
  const ledger = new ScoreLedger({ dataDir: dir, now: () => NOW });
  const versions = { alpha: 'codex-cli 0.167.0-alpha.3.2' };
  ledger.recordRun(
    run({
      id: 'run_ver00009',
      mode: 'broadcast',
      graph: { tasks: [task({ requires: ['coding'] })] },
      steps: [],
    }),
    { versions },
  );
  const same = ledger.read({ currentVersions: versions });
  assert.equal(same.ok, true);
  assert.equal(same.meta.versionDiscounted, 0);
  const raw = JSON.parse(fs.readFileSync(ledger.file, 'utf8'));
  assert.ok(raw.harnesses.alpha.versions['codex-cli_0.167.0-alpha.3.2']);
  const cellSame = same.stats.get('alpha').get('coding|broadcast|maker').dims.get('reliability');
  assert.ok(Math.abs([...cellSame.values()][0].sw - 1) < 1e-6);
  const changed = ledger.read({ currentVersions: { alpha: 'codex-cli 0.168.0' } });
  assert.equal(changed.meta.versionDiscounted, 1);
  const cellChanged = changed.stats.get('alpha').get('coding|broadcast|maker').dims.get('reliability');
  assert.ok(Math.abs([...cellChanged.values()][0].sw - 0.3) < 1e-6);
});

test('聚合账本：超限文件先备份再重建，新文件不超过 512KB', (t) => {
  const dir = tmpDir(t);
  const scoresDir = path.join(dir, 'scores');
  fs.mkdirSync(scoresDir, { recursive: true });
  const file = path.join(scoresDir, 'aggregate.json');
  const huge = JSON.stringify({ schema: 1, aggregationVersion: 1, pads: 'x'.repeat(600 * 1024) });
  fs.writeFileSync(file, huge, 'utf8');
  const ledger = new ScoreLedger({ dataDir: dir, now: () => NOW });
  const read = ledger.read();
  assert.equal(read.ok, false);
  assert.equal(read.meta.reason, 'too_large');
  const result = ledger.recordRun(run({ id: 'run_ledger0008' }), { versions: { alpha: '1.0' } });
  assert.equal(result.recorded, true);
  const backups = fs.readdirSync(scoresDir).filter((name) => name.includes('.corrupt-'));
  assert.equal(backups.length, 1, '超限账本必须保留备份');
  assert.equal(fs.statSync(path.join(scoresDir, backups[0])).size > 512 * 1024, true);
  assert.ok(fs.statSync(file).size <= 512 * 1024);
  assert.equal(ledger.read().meta.processedRuns, 1);
});

test('聚合账本：拒绝符号链接目录/文件', (t) => {
  const dir = tmpDir(t);
  const target = tmpDir(t);
  const link = path.join(dir, 'scores');
  try {
    fs.symlinkSync(target, link, 'junction');
  } catch (error) {
    t.skip(`当前环境不能创建符号链接：${error.code || error.message}`);
    return;
  }
  const ledger = new ScoreLedger({ dataDir: dir, now: () => NOW });
  assert.throws(() => ledger.recordRun(run(), {}), /符号链接|不可信/);
  const read = ledger.read();
  assert.equal(read.ok, false);
  assert.equal(read.meta.reason, 'unsafe_dir');
  assert.equal(fs.existsSync(path.join(target, 'aggregate.json')), false);
});
