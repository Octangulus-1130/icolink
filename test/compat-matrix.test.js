import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildProfile } from '../src/capabilities.js';
import { CAPABILITY_KEYS } from '../src/capabilities.js';
import {
  COMPAT_MATRIX_LIMITS,
  COMPAT_MATRIX_VERSION,
  buildCompatMatrix,
  capabilityEvidenceCounts,
} from '../src/compat-matrix.js';
import { ConfigStore } from '../src/config.js';
import { startServer } from '../src/server.js';
import { commandCompat } from '../bin/commands/compat.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'icolink.js');

const PROFILES = {
  claude: buildProfile({
    harnessId: 'claude',
    declared: { tools: true, mcp: false },
    helpText: 'Usage: claude\n  --tools <list>  tools\n  --resume <id>  resume\n',
    version: '1.2.3',
  }),
  workbuddy: buildProfile({
    harnessId: 'workbuddy',
    declared: { streaming: true, mcp: false },
    helpText: 'Usage: codebuddy\n  --output-format stream-json\n',
    version: '1.9.0',
  }),
  dsh: buildProfile({
    harnessId: 'dsh',
    declared: { tools: true },
    version: '0.2.2',
  }),
  codex: buildProfile({
    harnessId: 'codex',
    declared: { streaming: true },
    version: '0.1.0',
  }),
  aider: buildProfile({
    harnessId: 'aider',
    declared: { streaming: true, mcp: false },
    version: '0.80.0',
  }),
};

const HARNESSES = [
  {
    id: 'claude',
    name: 'Claude Code',
    detected: true,
    probeOk: true,
    enabled: true,
    version: '1.2.3',
    streamFormat: 'plain',
    experimental: false,
    authStatus: 'ready',
    installRoot: 'R:\\private\\claude-root',
    resolvedCommand: 'R:\\private\\bin\\claude.exe',
    compatibility: {
      code: 'verified',
      stale: false,
      currentVersion: '1.2.3',
      profileVersion: '1.2.3',
      runtimeStatus: 'verified',
    },
  },
  {
    id: 'workbuddy',
    name: 'WorkBuddy',
    detected: true,
    probeOk: true,
    enabled: true,
    version: '2.0.0',
    streamFormat: 'claude-json',
    experimental: false,
    authStatus: 'missing',
    compatibility: {
      code: 'changed',
      stale: true,
      currentVersion: '2.0.0',
      profileVersion: '1.9.0',
      runtimeStatus: 'verified',
    },
  },
  {
    id: 'dsh',
    name: 'DeepSeek Harness',
    detected: true,
    probeOk: false,
    enabled: false,
    version: '',
    streamFormat: 'dsh-json',
    experimental: false,
    authStatus: 'unknown',
    compatibility: {
      code: 'unknown',
      stale: false,
      currentVersion: '',
      profileVersion: 'C:\\Users\\alice\\secret-profile',
      runtimeStatus: '',
    },
  },
  {
    id: 'codex',
    name: 'Codex C:\\Users\\alice\\project sk-matrix-secret-1234567890abcdef',
    detected: false,
    probeOk: false,
    enabled: false,
    version: '',
    streamFormat: 'plain',
    experimental: false,
    authStatus: 'none',
    missingCode: 'harness_install_missing',
    compatibility: {
      code: 'unknown',
      stale: false,
      currentVersion: '',
      profileVersion: '',
      runtimeStatus: '',
    },
  },
  {
    id: 'aider',
    name: 'Aider',
    detected: true,
    probeOk: true,
    enabled: true,
    version: '0.80.0',
    streamFormat: 'plain',
    experimental: true,
    authStatus: 'none',
    compatibility: {
      code: 'local',
      stale: false,
      currentVersion: '0.80.0',
      profileVersion: '',
      runtimeStatus: '',
    },
  },
];

test('4B 矩阵：证据计数严格区分 proven/declared/absent/unknown 且总和为词表长度', () => {
  const counts = capabilityEvidenceCounts(PROFILES.claude);
  assert.equal(counts.proven, 2);
  assert.equal(counts.declared, 0);
  assert.equal(counts.absent, 1);
  assert.equal(counts.unknown, CAPABILITY_KEYS.length - 3);
  assert.equal(counts.total, CAPABILITY_KEYS.length);
  assert.equal(counts.proven + counts.declared + counts.absent + counts.unknown, counts.total);

  const declaredOnly = capabilityEvidenceCounts(PROFILES.dsh);
  assert.equal(declaredOnly.proven, 0);
  assert.equal(declaredOnly.declared, 1);
  assert.equal(declaredOnly.absent, 0);
  assert.equal(declaredOnly.unknown, CAPABILITY_KEYS.length - 1);

  const empty = capabilityEvidenceCounts(null);
  assert.equal(empty.unknown, CAPABILITY_KEYS.length);
});

test('4B 矩阵：只读输出覆盖检测/版本/证据计数/解析提示/诊断指引且脱敏有界', () => {
  const matrix = buildCompatMatrix({
    harnesses: HARNESSES,
    profiles: PROFILES,
    now: Date.parse('2027-01-02T00:00:00.000Z'),
  });
  assert.equal(matrix.schemaVersion, COMPAT_MATRIX_VERSION);
  assert.equal(matrix.generatedAt, '2027-01-02T00:00:00.000Z');
  assert.equal(matrix.readOnly, true);
  assert.equal(matrix.modelCalls, false);
  assert.equal(matrix.harnesses.length, HARNESSES.length);
  assert.equal(matrix.counts.harnesses, HARNESSES.length);
  assert.equal(matrix.counts.detected, 4);
  assert.equal(matrix.counts.notDetected, 1);
  assert.equal(matrix.counts.probeFailed, 1);
  assert.equal(matrix.counts.compatibility.verified, 1);
  assert.equal(matrix.counts.compatibility.changed, 1);
  assert.equal(matrix.counts.compatibility.local, 1);
  assert.equal(matrix.counts.compatibility.unknown, 2);

  const byId = Object.fromEntries(matrix.harnesses.map((item) => [item.id, item]));
  assert.equal(byId.claude.detectionStatus, 'detected');
  assert.equal(byId.claude.compatibility.code, 'verified');
  assert.deepEqual(byId.claude.capabilities.counts, {
    proven: 2,
    declared: 0,
    absent: 1,
    unknown: CAPABILITY_KEYS.length - 3,
    total: CAPABILITY_KEYS.length,
  });
  assert.deepEqual(byId.claude.capabilities.declaredUnsupported, ['mcp']);
  assert.equal(byId.claude.parser.structured, false);
  assert.equal(byId.claude.parser.format, 'plain');
  assert.equal(byId.claude.parser.degradeTracking, 'not_structured');
  assert.equal('R:\\private' in byId.claude, false);
  assert.equal(JSON.stringify(matrix).includes('R:\\private'), false);
  assert.equal(JSON.stringify(matrix).includes('resolvedCommand'), false);

  assert.equal(byId.workbuddy.compatibility.code, 'changed');
  assert.equal(byId.workbuddy.compatibility.stale, true);
  assert.equal(byId.workbuddy.parser.structured, true);
  assert.equal(byId.workbuddy.parser.format, 'claude-json');
  assert.equal(byId.workbuddy.parser.degradeTracking, 'counted_and_raw_preserved');
  assert.ok(byId.workbuddy.limitations.includes('version_profile_changed'));
  assert.ok(byId.workbuddy.limitations.includes('auth_missing'));
  assert.ok(byId.workbuddy.diagnostics.some((item) => item.code === 'version_changed'));

  assert.equal(byId.dsh.detectionStatus, 'probe_failed');
  assert.equal(byId.dsh.compatibility.code, 'unknown');
  assert.ok(byId.dsh.limitations.includes('probe_failed'));
  assert.ok(byId.dsh.limitations.includes('version_unknown'));
  assert.ok(byId.dsh.limitations.includes('runtime_self_check_not_run'));
  assert.ok(byId.dsh.diagnostics.some((item) => item.code === 'probe_failed'));
  assert.equal(JSON.stringify(matrix).includes('alice'), false);
  assert.equal(byId.dsh.compatibility.profileVersion.includes('<path>'), true);

  assert.equal(byId.codex.detectionStatus, 'not_detected');
  assert.equal(byId.codex.missingCode, 'harness_install_missing');
  assert.ok(byId.codex.limitations.includes('not_detected'));
  assert.ok(byId.codex.diagnostics.some((item) => item.code === 'install_not_detected'));
  assert.equal(JSON.stringify(matrix).includes('sk-matrix-secret'), false);
  assert.equal(byId.codex.name.length <= COMPAT_MATRIX_LIMITS.text, true);

  assert.ok(byId.aider.limitations.includes('experimental'));
  assert.ok(byId.aider.limitations.includes('runtime_self_check_not_run'));
  assert.ok(byId.aider.diagnostics.some((item) => item.code === 'run_self_check_optional'));
  assert.equal(byId.aider.compatibility.code, 'local');
});

test('4B 矩阵：列表与字段有界，超量输入截断', () => {
  const many = Array.from({ length: COMPAT_MATRIX_LIMITS.harnesses + 25 }, (_, index) => ({
    id: `h${index}`,
    name: `Harness ${index} ${'x'.repeat(400)}`,
    detected: index % 2 === 0,
    probeOk: index % 2 === 0,
    enabled: true,
    version: '9'.repeat(300),
    streamFormat: 'plain',
    authStatus: 'none',
    compatibility: { code: 'local', currentVersion: '1.0.0', profileVersion: '' },
  }));
  const matrix = buildCompatMatrix({ harnesses: many, profiles: {}, now: 0 });
  assert.equal(matrix.harnesses.length, COMPAT_MATRIX_LIMITS.harnesses);
  for (const item of matrix.harnesses) {
    assert.ok(item.name.length <= COMPAT_MATRIX_LIMITS.name);
    assert.ok(item.version.length <= COMPAT_MATRIX_LIMITS.version);
    assert.ok(item.limitations.length <= COMPAT_MATRIX_LIMITS.items);
    assert.ok(item.diagnostics.length <= COMPAT_MATRIX_LIMITS.items);
  }
});

test('4B 矩阵：ConfigStore 的 capabilitySummary 增加 proven/absent 计数，compatMatrix 不调用模型', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-matrix-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 }));
  const store = new ConfigStore(path.join(dir, 'config.json'), path.join(dir, 'capabilities.json'));
  store.capabilityCache.set('claude', PROFILES.claude);
  const merged = store.mergeHarnesses().find((item) => item.merged.id === 'claude');
  const decorated = store.decorateHarness(
    { id: 'claude', name: 'Claude Code', detected: true, probeOk: true, version: '1.2.3' },
    merged.merged,
    merged.override,
  );
  assert.equal(decorated.capabilitySummary.proven, 2);
  assert.equal(decorated.capabilitySummary.absent, 1);
  assert.equal(decorated.capabilitySummary.declaredSupported, 0);
  store.listHarnessesAsync = async () => [
    {
      id: 'claude',
      name: 'Claude Code',
      detected: true,
      probeOk: true,
      enabled: true,
      version: '1.2.3',
      streamFormat: 'plain',
      authStatus: 'ready',
      compatibility: { code: 'verified', currentVersion: '1.2.3', profileVersion: '1.2.3' },
    },
  ];
  let profileCalls = 0;
  store.capabilityProfiles = () => {
    profileCalls += 1;
    return { claude: PROFILES.claude };
  };
  const matrix = await store.compatMatrix({ now: 123 });
  assert.equal(profileCalls, 1);
  assert.equal(matrix.readOnly, true);
  assert.equal(matrix.modelCalls, false);
  assert.equal(matrix.harnesses[0].id, 'claude');
});

test('4B 矩阵：HTTP GET /api/compat/matrix 只读且需要令牌', async (t) => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-matrix-api-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 }));
  const token = 'matrix-api-token';
  const core = {
    store: { list: () => [], get: () => null, file: path.join(dir, 'sessions.json') },
    config: {
      settings: { workspaceRoots: [], autoResume: false },
      listHarnessesAsync: async () => HARNESSES,
      capabilityProfiles: () => PROFILES,
      secretsSummary: () => ({}),
    },
    projects: { list: () => [] },
    audit: { status: () => ({ writable: true, lastError: '' }), prune: () => {} },
    bridge: { running: false },
  };
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const denied = await fetch(`${base}/api/compat/matrix`);
  assert.equal(denied.status, 401);
  const response = await fetch(`${base}/api/compat/matrix`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 200);
  const text = await response.text();
  const matrix = JSON.parse(text);
  assert.equal(matrix.readOnly, true);
  assert.equal(matrix.modelCalls, false);
  assert.equal(matrix.harnesses.length, HARNESSES.length);
  assert.equal(text.includes('R:\\private'), false);
  assert.equal(text.includes('sk-matrix-secret'), false);
});

test('4B 矩阵：CLI compat matrix --json 输出机器可读矩阵且不触碰真实探测', async () => {
  const out = [];
  const err = [];
  let created = 0;
  const code = await commandCompat(['matrix', '--json'], {
    parseArgs: () => ({ flags: { json: true }, rest: ['matrix'] }),
    createCoreImpl: () => {
      created += 1;
      return {
        config: {
          listHarnessesAsync: async () => HARNESSES,
          capabilityProfiles: () => PROFILES,
        },
      };
    },
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
  });
  assert.equal(code, undefined);
  assert.equal(created, 1);
  assert.equal(err.length, 0);
  const matrix = JSON.parse(out.join('\n'));
  assert.equal(matrix.schemaVersion, COMPAT_MATRIX_VERSION);
  assert.equal(matrix.harnesses.length, HARNESSES.length);
  assert.equal(out.join('\n').includes('R:\\private'), false);
  assert.equal(out.join('\n').includes('sk-matrix-secret'), false);
});

test('4B 矩阵：CLI compat --help 可独立运行且不启动真实调用', () => {
  const result = spawnSync(process.execPath, [BIN, 'compat', '--help'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /compat matrix/);
  assert.match(result.stdout, /--json/);
});
