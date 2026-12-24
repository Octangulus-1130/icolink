/* P2-4 打包版可观测日志与诊断包：默认脱敏、限额轮转、一键清空、诊断导出与安全边界。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createAppLogger, clearAppLogs, APP_LOG_LIMITS } from '../src/app-log.js';
import { buildDiagnosticsBundle } from '../src/diagnostics.js';
import { startServer } from '../src/server.js';

function tempDir(t, prefix = 'icolink-log-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

test('应用日志：脱敏写入、单行限额、按大小轮转、读取尾部有界并可一键清空', (t) => {
  const dataDir = tempDir(t);
  const logger = createAppLogger({ dataDir, maxBytes: 600, maxFiles: 3, enabled: true });
  assert.equal(logger.enabled, true);
  logger.log('info', 'test', `密钥 sk-thisisasecretkey1234567890 和 Bearer abcdefghijklmnopqrstuvwxyz`);
  const dir = path.join(dataDir, 'logs');
  const firstText = fs.readFileSync(path.join(dir, 'app.log'), 'utf8');
  assert.equal(firstText.includes('thisisasecretkey'), false, '日志不得写入明文密钥');
  assert.equal(firstText.includes('abcdefghijklmnopqrstuvwxyz'), false, '日志不得写入明文 Bearer');
  assert.match(firstText, /已隐藏|redacted/i);
  assert.ok(firstText.length <= APP_LOG_LIMITS.maxLineChars * 3);
  logger.log('error', 'test', `长行 ${'x'.repeat(5000)}`);
  for (let i = 0; i < 12; i += 1) logger.log('info', 'test', `rotation-${i}-${'y'.repeat(120)}`);
  const names = fs.readdirSync(dir).sort();
  assert.ok(names.includes('app.log'));
  assert.ok(names.length <= 3, `轮转文件数应有上限，实际 ${names.join(',')}`);
  const all = names.map((name) => fs.readFileSync(path.join(dir, name), 'utf8')).join('\n');
  assert.equal(all.includes('thisisasecretkey'), false, '轮转文件同样不得写入明文密钥');
  assert.equal(all.includes('abcdefghijklmnopqrstuvwxyz'), false, '轮转文件同样不得写入明文 Bearer');
  const tail = logger.readTail(2_000);
  assert.ok(tail.text.length <= 2_000);
  assert.ok(tail.files.length <= 3);
  assert.equal(tail.text.includes('thisisasecretkey'), false);
  assert.equal(tail.text.includes('长行'), false, '轮转后最早的日志不应再出现');
  const cleared = logger.clear();
  assert.ok(cleared.removed >= 1);
  assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], []);
  // 禁用（开发模式）时不写文件；日志路径是目录/链接时 fail-closed 不写也不崩。
  const devDir = tempDir(t, 'icolink-log-dev-');
  const disabled = createAppLogger({ dataDir: devDir, enabled: false });
  disabled.log('info', 'test', '不应落盘');
  assert.equal(fs.existsSync(path.join(devDir, 'logs', 'app.log')), false);
  assert.ok(APP_LOG_LIMITS.maxLineChars >= 1000);
  // 目标文件被换成目录/链接：拒绝写入，而不是 follow 到外面。
  const unsafeDir = tempDir(t, 'icolink-log-unsafe-');
  fs.mkdirSync(path.join(unsafeDir, 'logs', 'app.log'), { recursive: true });
  const blocked = createAppLogger({ dataDir: unsafeDir, enabled: true });
  assert.equal(blocked.log('info', 'test', '不该写进目录'), false);
  assert.equal(blocked.status().writable, false);
  assert.equal(blocked.readTail().text, '');
});

test('诊断包：日志尾部、配置摘要（仅键名/非敏感值）、环境与最近失败摘要脱敏有界且可本地生成', (t) => {
  const dataDir = tempDir(t);
  const logger = createAppLogger({ dataDir, enabled: true });
  logger.log('error', 'run', '安装失败，密钥 sk-loglivesecret1234567890 路径 C:/Other/Place/tool.exe');
  const auditDir = path.join(dataDir, 'audit');
  fs.mkdirSync(auditDir, { recursive: true });
  const failed = {
    id: 'run_diagfail01',
    state: 'FAILED',
    outcome: null,
    mode: 'broadcast',
    kind: 'run',
    createdAt: '2026-12-24T01:00:00.000Z',
    endedAt: '2026-12-24T01:00:05.000Z',
    prompt: '请处理合同 sk-promptsecret1234567890',
    note: '失败原因 sk-notes... 分支工作区 C:/Users/SecretUser/.icolink/ws',
    steps: [
      {
        id: 'stp_1',
        harnessId: 'codex',
        name: 'Codex',
        state: 'FAILED',
        reason: 'exit_code',
        error: '进程退出码 1，密钥 Bearer supersecrettoken12345 找不到命令：C:/Users/SecretUser/bin/codex',
        output: '完整输出不应进诊断包 sk-outputsecret1234567890',
        truncated: false,
      },
    ],
    failures: [{ stepId: 'stp_1', reason: 'exit_code', error: 'boom' }],
  };
  const config = {
    settings: {
      locale: 'zh',
      theme: 'system',
      maxConcurrent: 6,
      workspaceRoots: ['C:/Users/SecretUser/Project'],
      sandbox: { mode: 'off', allowNetwork: true },
      resourceLimits: { memoryMb: 0, tasks: 0, cpuPercent: 0 },
      budget: { policy: 'stop', limits: { maxDurationMs: 600000 } },
      secretSettingLike: 'should-not-appear',
    },
    data: {
      version: 1,
      settings: {},
      secrets: { OPENAI_API_KEY: 'sk-configsecret1234567890' },
      overrides: {
        codex: { command: 'C:/Users/SecretUser/bin/codex', baseUrl: 'https://secret.example/v1' },
      },
      custom: [],
    },
    secretsSummary: () => ({ OPENAI_API_KEY: true, DEEPSEEK_API_KEY: false }),
  };
  const core = {
    config,
    store: {
      file: path.join(dataDir, 'sessions.json'),
      get: (id) => (id === failed.id ? failed : null),
      list: () => [failed],
      historyRuns: () => ({ runs: [failed], degraded: false }),
    },
    audit: { dir: auditDir, home: 'C:/Users/SecretUser', roots: ['C:/Users/SecretUser/Project'] },
  };
  fs.writeFileSync(
    path.join(auditDir, 'audit-2026-12.jsonl'),
    `${JSON.stringify({
      schema: 1,
      at: '2026-12-24T01:00:05.000Z',
      type: 'run',
      event: 'run.fail',
      reason: '执行失败',
      scope: { runId: failed.id },
      detail: { error: 'sk-auditsecret1234567890', output: '不应出现' },
    })}\n`,
  );
  const bundle = buildDiagnosticsBundle({
    core,
    appRuntime: { packaged: true, version: '9.9.9' },
    logger,
    dataDir,
    now: new Date('2026-12-24T02:00:00.000Z'),
    platform: 'win32',
    nodeVersion: '22.0.0',
  });
  assert.equal(bundle.localOnly, true);
  assert.equal(bundle.app.version, '9.9.9');
  assert.equal(bundle.app.packaged, true);
  assert.match(bundle.logs.text, /安装失败/);
  assert.ok(bundle.logs.text.length <= 80_000);
  assert.equal(bundle.config.secrets.OPENAI_API_KEY, true);
  assert.equal(bundle.config.secrets.DEEPSEEK_API_KEY, false);
  assert.equal(bundle.config.secretKeys.includes('OPENAI_API_KEY'), true);
  assert.equal(bundle.config.settings.sandbox.mode, 'off');
  assert.equal(Number.isInteger(bundle.config.settings.workspaceRoots), true);
  assert.equal(bundle.recentFailure.id, failed.id);
  assert.equal(bundle.recentFailure.steps.length, 1);
  assert.equal(bundle.recentFailure.steps[0].output, undefined, '诊断包不携带完整运行正文');
  assert.ok(Array.isArray(bundle.audit.records));
  const text = JSON.stringify(bundle);
  for (const secret of [
    'sk-loglivesecret1234567890',
    'sk-promptsecret1234567890',
    'supersecrettoken12345',
    'sk-outputsecret1234567890',
    'sk-configsecret1234567890',
    'SecretUser',
    'C:/Other/Place',
    'secret.example',
    'sk-auditsecret1234567890',
  ]) {
    assert.equal(text.includes(secret), false, `诊断包不应包含敏感内容：${secret}`);
  }
});

test('HTTP：打包版写滚动日志；诊断包导出需令牌并带下载头；清空日志可用；开发模式不额外写日志', async (t) => {
  const dataDir = tempDir(t);
  const sessionsFile = path.join(dataDir, 'sessions.json');
  fs.writeFileSync(sessionsFile, '{}');
  const makeCore = () => ({
    store: { file: sessionsFile, get: () => null, list: () => [], historyRuns: () => ({ runs: [] }) },
    config: {
      file: path.join(dataDir, 'config.json'),
      data: { settings: {}, secrets: { DEEPSEEK_API_KEY: 'sk-httpsecret1234567890' } },
      settings: { workspaceRoots: [dataDir], maxConcurrent: 6 },
      secretsSummary: () => ({ DEEPSEEK_API_KEY: true }),
      listHarnessesAsync: async () => [],
    },
    audit: { dir: path.join(dataDir, 'audit'), home: '', roots: [] },
  });
  const token = 'diag-token-0123456789';
  // 开发模式：runtime 未声明 packaged 且未显式启用日志文件，不写 logs/app.log。
  const devCore = makeCore();
  const devServer = await startServer({ core: devCore, token, port: 0 });
  await fetch(`http://127.0.0.1:${devServer.port}/api/health`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  await devServer.close();
  assert.equal(fs.existsSync(path.join(dataDir, 'logs', 'app.log')), false);

  const core = makeCore();
  const server = await startServer({
    core,
    token,
    port: 0,
    runtime: { packaged: true, appRoot: process.cwd(), appDir: '', canUpdate: false },
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const auth = { Authorization: `Bearer ${token}` };
  await fetch(`${base}/api/health`, { headers: auth });
  assert.equal(fs.existsSync(path.join(dataDir, 'logs', 'app.log')), true);
  const logText = fs.readFileSync(path.join(dataDir, 'logs', 'app.log'), 'utf8');
  assert.ok(logText.length > 0);
  assert.equal(logText.includes(token), false, '启动令牌不得写入日志');

  const anon = await fetch(`${base}/api/diagnostics`);
  assert.equal(anon.status, 401);
  const diag = await fetch(`${base}/api/diagnostics`, { headers: auth });
  assert.equal(diag.status, 200);
  const bundle = await diag.json();
  assert.equal(bundle.app.packaged, true);
  assert.equal(JSON.stringify(bundle).includes('sk-httpsecret1234567890'), false);
  assert.equal(bundle.config.secrets.DEEPSEEK_API_KEY, true);

  const download = await fetch(`${base}/api/diagnostics?download=1`, { headers: auth });
  assert.equal(download.status, 200);
  assert.match(
    download.headers.get('content-disposition') || '',
    /^attachment; filename="icolink-diagnostics-/,
  );

  const cleared = await fetch(`${base}/api/logs/clear`, { method: 'POST', headers: auth });
  assert.equal(cleared.status, 200);
  const clearedBody = await cleared.json();
  assert.equal(clearedBody.cleared, true);
  assert.ok(clearedBody.removed >= 1);
  assert.equal(fs.existsSync(path.join(dataDir, 'logs', 'app.log')), false);
  // 显式清空函数也不受 logger 是否存在限制。
  fs.writeFileSync(path.join(dataDir, 'logs', 'app.log'), 'old');
  const removed = clearAppLogs(dataDir);
  assert.equal(removed, 1);
  assert.equal(fs.existsSync(path.join(dataDir, 'logs', 'app.log')), false);
});
