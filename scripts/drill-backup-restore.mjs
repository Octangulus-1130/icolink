#!/usr/bin/env node
/**
 * C6-A 非破坏备份/恢复演练脚本（只在临时目录运行）。
 *
 * 安全边界：
 * - 根目录由 mkdtemp 建在系统临时目录下，开头与每一步都断言它不在真实
 *   ~/.icolink、~/icolink-backups 或 D:/Apps/icolink 之下；
 * - 只在临时 ICOLINK_HOME 中调用仓库的 backup/restore CLI 与 backup/transaction 模块；
 * - 不读取也不修改真实用户数据；演练配置里的假密钥只在内存中拼出并随合成
 *   config.json 落盘，报告不输出任何配置/密钥内容；
 * - 结束默认用 node 自己的 fs.rmSync 清理临时根（--keep 保留现场供排查）。
 *
 * 覆盖步骤：
 * 1. 假 Harness + CLI 生成真实形状临时数据（运行记录/分片 run 文件/项目），补齐工作流
 *    版本、触发器、知识、审计、产物索引、输出溢出、日志、检查点、项目累计账本；
 * 2. `icolink backup --out <tmp>/backup --json` + verifyBackup + 备份目录权限核对；
 * 3. 破坏临时数据：删运行文件、截断 workflows.json、塞入多余文件/空目录/目录链接；
 * 4. `icolink restore <backup> --yes --json`：校验 restored 数、安全备份、逐文件
 *    SHA-256 与文件集合完全一致、事务日志/暂存/旧目录/多余链接均不残留；
 * 5. 临时环境只读验证：`list --json`、`doctor --json`、createCore 加载 store/workflows/
 *    知识/产物索引，以及历史搜索能搜到恢复的记录；
 * 6. 事务中断现场：构造 OLD_MOVED 与 NEW_INSTALLED 日志后由 recoverTransaction 自动
 *    收尾（committed，数据不丢、无残留）；损坏 txn.json 时恢复被拒绝且当前数据不动。
 */

/* eslint-disable max-lines-per-function, complexity -- 演练脚本按步骤顺序执行，线性结构便于核对安全边界与断言。 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BIN = path.join(ROOT, 'bin', 'icolink.js');
const KEEP = process.argv.includes('--keep');

function realOf(target) {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

function norm(target) {
  const value = realOf(target);
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

const tempRootReal = norm(os.tmpdir());
const home = process.env.USERPROFILE || process.env.HOME || '';
const FORBIDDEN = [
  home && path.join(home, '.icolink'),
  home && path.join(home, 'icolink-backups'),
  path.join(os.homedir(), '.icolink'),
  path.join(os.homedir(), 'icolink-backups'),
  'D:\\Apps\\icolink',
]
  .filter(Boolean)
  .map((item) => norm(item));

function assertTempSafe(candidate, label) {
  const value = norm(candidate);
  const insideTemp = value.startsWith(`${tempRootReal}${path.sep}`);
  if (!insideTemp) throw new Error(`${label} 不在临时目录的子目录内：${candidate}`);
  for (const forbidden of FORBIDDEN) {
    if (value === forbidden || value.startsWith(`${forbidden}${path.sep}`)) {
      throw new Error(`${label} 落在禁止的真实目录下：${candidate}`);
    }
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(`演练断言失败：${message}`);
}

function runCli(args, env) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
  });
}

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function walkFiles(root, rel = '', out = []) {
  for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const next = rel ? path.join(rel, entry.name) : entry.name;
    const full = path.join(root, next);
    const info = fs.lstatSync(full);
    if (info.isSymbolicLink()) {
      out.push({ path: next.split(path.sep).join('/'), symlink: true });
      continue;
    }
    if (info.isDirectory()) {
      walkFiles(root, next, out);
      continue;
    }
    if (info.isFile()) {
      out.push({
        path: next.split(path.sep).join('/'),
        size: info.size,
        sha256: sha256(full),
      });
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

function writePrivate(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, content, { encoding: 'utf8', mode: 0o600 });
}

function writeJson(file, value) {
  writePrivate(file, `${JSON.stringify(value, null, 2)}\n`);
}

function linkDir(target, link) {
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

async function main() {
  const startedAt = Date.now();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-restore-drill-'));
  const rootReal = realOf(root);
  assertTempSafe(rootReal, '演练根目录');
  const dataDir = path.join(rootReal, 'data');
  const workspace = path.join(rootReal, 'workspace');
  const outside = path.join(rootReal, 'outside-target');
  const backupOut = path.join(rootReal, 'backup');
  const env = {
    ...process.env,
    ICOLINK_HOME: dataDir,
    CONDUCTOR_HOME: dataDir,
    ICOLINK_APP_LOG: '1',
  };
  process.env.ICOLINK_HOME = dataDir;
  process.env.CONDUCTOR_HOME = dataDir;
  const report = {
    kind: 'icolink-backup-restore-drill',
    temporary: true,
    realUserDataTouched: false,
    startedAt: new Date(startedAt).toISOString(),
    platform: process.platform,
    node: process.version,
    steps: {},
  };
  let failed = null;
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
    fs.mkdirSync(outside, { recursive: true, mode: 0o700 });
    for (const target of [dataDir, workspace, outside, backupOut, rootReal]) {
      assertTempSafe(target, '演练路径');
    }
    writePrivate(path.join(outside, 'outside-secret.txt'), 'outside content must stay untouched\n');
    writePrivate(path.join(workspace, 'drill-artifact.txt'), 'drill artifact content\n');
    const artifactFile = path.join(workspace, 'drill-artifact.txt');

    // 1. 假 Harness + 配置：只用本地 Node 脚本，不调用任何真实模型。
    const fakeScript = path.join(rootReal, 'fake-harness.mjs');
    writePrivate(
      fakeScript,
      [
        "if (process.argv.includes('--version')) { console.log('drill-fake 1.0.0'); process.exit(0); }",
        "let input = '';",
        'for await (const chunk of process.stdin) input += chunk;',
        "console.log('DRY_RUN_OK ' + (input.includes('备份恢复') ? 'backup' : 'general'));",
        '',
      ].join('\n'),
    );
    const fakeSecret = ['sk', 'drill', 'synthetic', 'not', 'a', 'real', 'key', '000000'].join('-');
    writeJson(path.join(dataDir, 'config.json'), {
      version: 1,
      settings: {
        workspaceRoots: [workspace],
        locale: 'zh',
        theme: 'system',
        maxConcurrent: 2,
        defaultTimeoutMs: 20_000,
        events: { persist: 'off' },
      },
      secrets: { custom_fake: { DRILL_API_KEY: fakeSecret } },
      custom: [
        {
          id: 'custom_fake',
          name: 'Drill Fake',
          command: process.execPath,
          args: [fakeScript],
          versionArgs: [fakeScript, '--version'],
          promptTransport: 'stdin',
          timeoutMs: 20_000,
        },
      ],
      overrides: {},
    });

    // 用真实 CLI + 假 Harness 生成运行记录、分片 run 文件、项目与审计。
    const runPrompts = ['恢复演练合成运行一：备份恢复验证', '恢复演练合成运行二：备份恢复验证'];
    for (const prompt of runPrompts) {
      const ran = runCli(
        [
          'run',
          prompt,
          '--with',
          'custom_fake',
          '--cwd',
          workspace,
          '--no-synthesize',
          '--timeout',
          '30',
          '--confirm',
        ],
        env,
      );
      assert(ran.status === 0, `CLI run 退出码 ${ran.status}：${ran.stderr || ran.stdout}`);
      assert(/COMPLETED/.test(ran.stdout), `假 Harness 运行应完成：${ran.stdout.slice(0, 400)}`);
      assert(/DRY_RUN_OK/.test(ran.stdout), '假 Harness 固定输出应出现在结果里');
    }

    const { Store } = await import('../src/store.js');
    const { ArtifactRegistry } = await import('../src/artifacts/registry.js');
    const { ProjectUsageStore } = await import('../src/project-usage.js');
    const { WorkflowStore } = await import('../src/workflows/store.js');
    const { TriggerStore } = await import('../src/triggers/store.js');
    const store = new Store(path.join(dataDir, 'sessions.json'));
    const history = store.historyRuns();
    const runs = history.runs || [];
    assert(runs.length >= 2, `应生成至少 2 条运行记录，实际 ${runs.length}`);
    const runOne = runs[0];
    const runTwo = runs[1];
    const stepOne = (runOne.steps || [])[0] || { id: 'stp_drill0001' };

    // 分片 run 文件（raw sidecar）。
    writeJson(path.join(dataDir, 'runs', 'raw', runOne.id, `${stepOne.id}.json`), {
      schema: 1,
      runId: runOne.id,
      stepId: stepOne.id,
      text: '合成 raw sidecar',
    });
    // 输出溢出文件。
    writePrivate(
      path.join(dataDir, 'output-spills', `${runOne.id}-${stepOne.id}.txt`),
      `合成溢出输出 ${'x'.repeat(4096)}\n`,
    );
    // 知识持久化文件（形状符合 sanitizeKnowledgeRecord）。
    const nowIso = new Date().toISOString();
    writeJson(path.join(dataDir, 'knowledge', `${runOne.id}.json`), {
      schema: 1,
      runId: runOne.id,
      projectId: '',
      workspace: 'drill-workspace',
      threadId: runOne.id,
      title: '恢复演练知识',
      mode: 'broadcast',
      createdAt: nowIso,
      updatedAt: nowIso,
      entries: [
        {
          id: 'knowledge-1',
          type: 'fact',
          content: '恢复演练知识条目：合成知识恢复后可检索',
          sourceHarness: 'custom_fake',
          verification: 'pending',
          stage: 'draft',
          references: [],
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ],
    });
    // 检查点文件。
    writeJson(path.join(dataDir, 'checkpoints', `${runOne.id}.json`), {
      schema: 1,
      runId: runOne.id,
      createdAt: nowIso,
      updatedAt: nowIso,
      tasks: [],
    });
    // 日志文件。
    writePrivate(
      path.join(dataDir, 'logs', 'app.log'),
      '2026-12-26T00:00:00.000Z drill synthetic log line\n',
    );
    // 黑板文件。
    writePrivate(path.join(dataDir, 'board', 'run-board.md'), '- [ ] 恢复演练黑板条目\n');
    // 审计：CLI 运行应已产生审计文件；不存在时补一条合成记录。
    const auditDir = path.join(dataDir, 'audit');
    fs.mkdirSync(auditDir, { recursive: true, mode: 0o700 });
    if (!fs.readdirSync(auditDir).some((name) => name.endsWith('.jsonl'))) {
      writePrivate(
        path.join(auditDir, 'audit-2026-12.jsonl'),
        `${JSON.stringify({ at: nowIso, type: 'run', event: 'run.start', runId: runOne.id })}\n`,
      );
    }
    // 项目：CLI 已确保默认项目存在；补一个合成项目文件字段（保持可读形状）。
    const projectsPath = path.join(dataDir, 'projects.json');
    const projectsRaw = JSON.parse(fs.readFileSync(projectsPath, 'utf8'));
    if (!Array.isArray(projectsRaw.projects) || !projectsRaw.projects.length) {
      projectsRaw.projects = [
        {
          id: 'prj_drill0001',
          name: '演练项目',
          cwd: workspace,
          allowedRoots: [workspace],
          defaultHarnessIds: ['custom_fake'],
          defaultMode: 'broadcast',
          createdAt: nowIso,
          updatedAt: nowIso,
          archivedAt: null,
        },
      ];
      writeJson(projectsPath, projectsRaw);
    }
    // 工作流模板 + 版本历史。
    const workflowStore = new WorkflowStore(path.join(dataDir, 'workflows.json'));
    const createdWorkflow = workflowStore.create(
      {
        name: '演练模板',
        description: '恢复演练合成模板 v1',
        promptTemplate: '做点事',
        defaults: { harnesses: ['custom_fake'] },
        graph: { tasks: [{ id: 't1', kind: 'agent', title: 'T1', description: '做 A' }] },
      },
      { harnessIds: ['custom_fake'] },
    );
    assert(createdWorkflow.ok === true, `工作流模板创建失败：${createdWorkflow.error || ''}`);
    const updatedWorkflow = workflowStore.update(
      createdWorkflow.workflow.id,
      { description: '恢复演练合成模板 v2' },
      { harnessIds: ['custom_fake'] },
    );
    assert(updatedWorkflow.ok === true, `工作流模板更新失败：${updatedWorkflow.error || ''}`);
    // 触发器：伪造校验器只验证仓储写入形状。
    const triggerStore = new TriggerStore(path.join(dataDir, 'triggers.json'));
    const createdTrigger = triggerStore.create(
      {
        name: '演练触发器',
        workflowId: createdWorkflow.workflow.id,
        type: 'manual',
        enabled: false,
      },
      { validate: () => ({ ok: true, problems: [] }) },
    );
    assert(createdTrigger.ok === true, `触发器创建失败：${createdTrigger.error || ''}`);
    // 产物索引（记录指向工作区内的合成产物文件）。
    const registry = new ArtifactRegistry(path.join(dataDir, 'artifacts', 'index.json'));
    const artifactInfo = fs.statSync(artifactFile);
    registry.upsertMany([
      {
        artifactId: `art_${'a1b2c3d4e5f60718'}`,
        scope: 'output',
        name: 'drill-artifact.txt',
        size: artifactInfo.size,
        sha256: sha256(artifactFile),
        path: artifactFile,
        root: workspace,
        runId: runOne.id,
        stepId: stepOne.id,
        sourceHarness: 'custom_fake',
        mtimeMs: artifactInfo.mtimeMs,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ]);
    // 项目累计账本。
    const usage = new ProjectUsageStore(path.join(dataDir, 'project-usage.json'));
    usage.recordRun({
      runId: runTwo.id || runOne.id,
      projectId: '',
      at: Date.now(),
      tokens: { value: 1234, source: 'measured' },
      durationMs: 10,
      steps: 1,
    });
    // 一个工作区外文件，用于确认恢复过程不碰工作区。
    const workspaceBefore = sha256(path.join(workspace, 'drill-artifact.txt'));
    const expectedFiles = walkFiles(dataDir);
    assert(
      expectedFiles.every((item) => !item.symlink),
      '合成数据里不应有符号链接',
    );
    report.steps.seed = { files: expectedFiles.length, runs: runs.length };

    // 2. 备份：走仓库 CLI + verifyBackup；核对权限。
    const backupStart = Date.now();
    const backupRun = runCli(['backup', '--out', backupOut, '--json'], env);
    assert(backupRun.status === 0, `备份失败：${backupRun.stderr || backupRun.stdout}`);
    const backupJson = JSON.parse(backupRun.stdout);
    assert(backupJson.ok === true, 'backup --json 必须 ok');
    const { verifyBackup } = await import('../src/backup.js');
    const verified = await verifyBackup(backupOut);
    assert(
      verified.ok === true,
      `verifyBackup 失败：${verified.missing.join(',')} ${verified.tampered.join(',')}`,
    );
    assert(verified.manifest.totals.files === expectedFiles.length, 'manifest 文件数应与合成数据一致');
    assert(verified.manifest.totals.files === backupJson.files, 'CLI 摘要文件数应等于 manifest');
    const manifestPaths = verified.manifest.files.map((item) => item.path).sort();
    assert(
      JSON.stringify(manifestPaths) === JSON.stringify(expectedFiles.map((item) => item.path).sort()),
      `manifest 文件集合应等于合成数据文件集合：manifest=${manifestPaths.length} seed=${expectedFiles.length}`,
    );
    const backupAcl = { checked: 0, broad: [] };
    if (process.platform === 'win32') {
      const { readAclSddlMany, broadAclEntries } = await import('../src/acl.js');
      const sddls = readAclSddlMany([
        backupOut,
        ...manifestPaths.slice(0, 3).map((rel) => path.join(backupOut, ...rel.split('/'))),
      ]);
      if (sddls.some(Boolean)) {
        backupAcl.checked = sddls.length;
        backupAcl.broad = sddls.flatMap((sddl) => broadAclEntries(sddl));
        assert(backupAcl.broad.length === 0, `备份权限仍有宽主体：${backupAcl.broad.join(',')}`);
      } else {
        backupAcl.skipped = '无法读取 ACL（Get-Acl 返回空）';
      }
    } else {
      assert((fs.statSync(backupOut).mode & 0o077) === 0, '备份目录 POSIX 权限应为 0700');
    }
    report.steps.backup = {
      ms: Date.now() - backupStart,
      files: backupJson.files,
      bytes: backupJson.bytes,
      manifestSha256: sha256(path.join(backupOut, 'manifest.json')),
      verifyOk: verified.ok,
      acl: backupAcl,
    };

    // 3. 破坏临时数据。
    const removedRunFile = path.join(dataDir, 'runs', `${runTwo.id}.json`);
    if (fs.existsSync(removedRunFile)) fs.rmSync(removedRunFile, { force: true });
    else fs.rmSync(path.join(dataDir, 'runs', `${runOne.id}.json`), { force: true });
    fs.writeFileSync(path.join(dataDir, 'workflows.json'), '{"truncated":', 'utf8');
    writePrivate(path.join(dataDir, 'injected-extra.txt'), 'must be removed by restore\n');
    fs.mkdirSync(path.join(dataDir, 'empty-extra'), { recursive: true });
    linkDir(outside, path.join(dataDir, 'link-extra'));
    const damagedFiles = walkFiles(dataDir);
    assert(
      damagedFiles.some((item) => item.symlink),
      '破坏现场应包含目录链接',
    );

    // 4. 恢复：安全备份、逐文件哈希、无残留。
    const restoreStart = Date.now();
    const restoreRun = runCli(['restore', backupOut, '--yes', '--json'], env);
    assert(restoreRun.status === 0, `恢复失败：${restoreRun.stderr || restoreRun.stdout}`);
    const restoreJson = JSON.parse(restoreRun.stdout);
    assert(restoreJson.ok === true, 'restore --json 必须 ok');
    assert(restoreJson.restored === verified.manifest.files.length, 'restored 数应等于 manifest 文件数');
    assert(restoreJson.safetyBackup && fs.existsSync(restoreJson.safetyBackup), '应生成恢复前安全备份');
    const safety = await verifyBackup(restoreJson.safetyBackup);
    assert(safety.ok === true, '恢复前安全备份应能通过校验');
    assert(
      fs
        .readFileSync(path.join(restoreJson.safetyBackup, 'injected-extra.txt'), 'utf8')
        .includes('must be removed'),
      '安全备份应保留被覆盖前（损坏现场）的数据',
    );
    const restoredFiles = walkFiles(dataDir);
    assert(
      restoredFiles.every((item) => !item.symlink),
      '恢复后不应残留目录链接',
    );
    assert(
      JSON.stringify(restoredFiles) === JSON.stringify(expectedFiles),
      '恢复后文件集合/大小/SHA-256 必须与备份前完全一致（含不残留多余文件）',
    );
    assert(!fs.existsSync(path.join(dataDir, 'injected-extra.txt')), '清单外文件不应残留');
    assert(!fs.existsSync(path.join(dataDir, 'empty-extra')), '多余空目录不应残留');
    const txnFileOfData = (await import('../src/transaction.js')).transactionFileFor(dataDir);
    assert(!fs.existsSync(txnFileOfData), '恢复后不应残留事务日志');
    const siblings = fs
      .readdirSync(rootReal)
      .filter((name) => /^data\.(restore|old|failed|stage)/.test(name));
    assert(siblings.length === 0, `不应残留暂存/旧目录：${siblings.join(',')}`);
    assert(fs.readFileSync(path.join(outside, 'outside-secret.txt'), 'utf8').includes('untouched'));
    assert(
      sha256(path.join(workspace, 'drill-artifact.txt')) === workspaceBefore,
      '工作区文件不应被恢复改动',
    );
    report.steps.restore = {
      ms: Date.now() - restoreStart,
      restored: restoreJson.restored,
      safetyBackup: path.basename(restoreJson.safetyBackup),
      safetyVerifyOk: safety.ok,
      restoredFiles: restoredFiles.length,
    };

    // 5. 临时环境只读验证：list/doctor 与 createCore 加载 + 历史搜索。
    const listRun = runCli(['list', '--json'], env);
    assert(listRun.status === 0, `list --json 失败：${listRun.stderr || listRun.stdout}`);
    const doctorRun = runCli(['doctor', '--json'], env);
    assert(doctorRun.status === 0, `doctor --json 失败：${doctorRun.stderr || doctorRun.stdout}`);
    const doctorJson = JSON.parse(doctorRun.stdout);
    const failedChecks = (doctorJson.checks || []).filter((item) => item.level === 'fail');
    assert(failedChecks.length === 0, `doctor 存在失败项：${failedChecks.map((item) => item.id).join(',')}`);
    const { createCore } = await import('../src/core.js');
    const { filterAndPageRuns } = await import('../src/history-search.js');
    const core = createCore();
    const loadedRuns = core.store.historyRuns().runs || [];
    assert(
      loadedRuns.some((item) => item.id === runOne.id),
      '恢复后应能读回运行记录',
    );
    assert(
      core.workflows.list().some((item) => item.id === createdWorkflow.workflow.id),
      '恢复后应能读到工作流模板',
    );
    assert(core.workflows.versions(createdWorkflow.workflow.id).length >= 2, '工作流版本历史应恢复');
    assert(
      core.triggers.list().some((item) => item.id === createdTrigger.trigger.id),
      '触发器应恢复',
    );
    const knowledge = core.knowledge.getRun(runOne.id);
    assert(knowledge && knowledge.entries.length === 1, '知识条目应恢复');
    assert(
      filterAndPageRuns(loadedRuns, { query: '恢复演练合成运行', limit: 20 }).items.length >= 1,
      '历史搜索应能搜到恢复的运行记录',
    );
    assert(core.artifacts.stats().count >= 1, '产物索引应恢复');
    const usageStore = new ProjectUsageStore(path.join(dataDir, 'project-usage.json'));
    const usageSummary = usageStore.summary('');
    assert(
      usageStore.size() >= 1 && usageSummary.month.runs >= 1,
      '项目累计账本应恢复（scope 与本月运行数）',
    );
    report.steps.readOnly = {
      listOk: true,
      doctorOk: true,
      doctorChecks: (doctorJson.checks || []).length,
      doctorWarnings: (doctorJson.checks || []).filter((item) => item.level === 'warn').length,
      runsReadable: loadedRuns.length,
      workflowVersions: core.workflows.versions(createdWorkflow.workflow.id).length,
      knowledgeEntries: knowledge.entries.length,
      historySearchHits: filterAndPageRuns(loadedRuns, { query: '恢复演练合成运行', limit: 20 }).items.length,
    };

    // 6a. 事务中断现场：OLD_MOVED（正式目录已换成 old，新暂存目录可信）→ 自动提交。
    const { recoverTransaction, transactionFileFor } = await import('../src/transaction.js');
    const { createBackup } = await import('../src/backup.js');
    const txnResults = {};
    // 一份「更新后」的备份内容（new），用来模拟恢复换名中断。
    const backupSource = path.join(rootReal, 'txn-backup-source');
    fs.mkdirSync(backupSource, { recursive: true, mode: 0o700 });
    writePrivate(path.join(backupSource, 'marker.txt'), 'new-after-restore\n');
    writePrivate(path.join(backupSource, 'config.json'), '{"version":"new"}\n');
    const sourceBackup = path.join(rootReal, 'txn-backup');
    const made = await createBackup({ dataDir: backupSource, outDir: sourceBackup, version: 'drill' });
    const expectedNew = made.manifest.files
      .map((item) => ({ path: item.path, size: item.size, sha256: item.sha256 }))
      .sort((a, b) => a.path.localeCompare(b.path));
    const writeOldTree = (dir) => {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      writePrivate(path.join(dir, 'marker.txt'), 'old-before-crash\n');
      writePrivate(path.join(dir, 'config.json'), '{"version":"old"}\n');
    };
    const copyBackupInto = (dir) => {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      for (const item of made.manifest.files) {
        const dest = path.join(dir, ...item.path.split('/'));
        fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
        fs.copyFileSync(path.join(sourceBackup, ...item.path.split('/')), dest);
      }
    };
    for (const state of ['OLD_MOVED', 'NEW_INSTALLED']) {
      const scenarioRoot = path.join(rootReal, `txn-${state.toLowerCase()}`);
      const scenarioData = path.join(scenarioRoot, 'data');
      const stage = path.join(scenarioRoot, 'data.restore-drill');
      const old = path.join(scenarioRoot, 'data.old-drill');
      assertTempSafe(scenarioRoot, '事务演练目录');
      fs.mkdirSync(scenarioRoot, { recursive: true, mode: 0o700 });
      if (state === 'OLD_MOVED') {
        // 正式目录已改名成 old，新目录还在 stage（内容与 describe 一致）。
        writeOldTree(old);
        copyBackupInto(stage);
      } else {
        // 新目录已经换到正式位置，old 还留着待清理，stage 已被换走。
        copyBackupInto(scenarioData);
        writeOldTree(old);
      }
      writeJson(transactionFileFor(scenarioData), {
        version: 2,
        id: `drill-${state}`,
        kind: 'restore',
        target: scenarioData,
        stage,
        old,
        expect: { kind: 'restore', files: made.manifest.files },
        trash: [],
        state,
        startedAt: nowIso,
        updatedAt: nowIso,
      });
      const recovered = recoverTransaction(scenarioData);
      assert(recovered.state === 'committed', `${state} 现场应自动提交，实际 ${recovered.state}`);
      assert(
        JSON.stringify(walkFiles(scenarioData)) === JSON.stringify(expectedNew),
        `${state} 收尾后数据应与备份一致`,
      );
      assert(!fs.existsSync(old), `${state} 收尾后旧目录应清理`);
      assert(!fs.existsSync(stage), `${state} 收尾后暂存目录应清理`);
      assert(!fs.existsSync(transactionFileFor(scenarioData)), `${state} 收尾后日志应删除`);
      txnResults[state] = recovered.state;
    }
    // 6b. txn.json 损坏：拒绝恢复且当前临时数据不动。
    const corruptRoot = path.join(rootReal, 'txn-corrupt');
    const corruptData = path.join(corruptRoot, 'data');
    fs.mkdirSync(corruptData, { recursive: true, mode: 0o700 });
    writePrivate(path.join(corruptData, 'marker.txt'), 'keep-current\n');
    writePrivate(path.join(corruptData, 'config.json'), '{"version":"keep"}\n');
    const corruptBefore = walkFiles(corruptData);
    const txnFile = transactionFileFor(corruptData);
    writePrivate(txnFile, '{broken-json');
    const corruptEnv = { ...env, ICOLINK_HOME: corruptData, CONDUCTOR_HOME: corruptData };
    const corruptRestore = runCli(['restore', backupOut, '--yes', '--json'], corruptEnv);
    assert(corruptRestore.status !== 0, '损坏 txn.json 时 restore 必须失败');
    assert(
      JSON.stringify(walkFiles(corruptData)) === JSON.stringify(corruptBefore),
      '损坏 txn.json 时当前数据不能动',
    );
    assert(fs.readFileSync(txnFile, 'utf8') === '{broken-json', '损坏的事务日志不能被删改');
    txnResults.corruptTxn = 'rejected';
    report.steps.transactions = txnResults;

    report.durationMs = Date.now() - startedAt;
    report.ok = true;
  } catch (error) {
    failed = error;
    report.ok = false;
    report.error = String(error?.message || error);
  } finally {
    if (KEEP) {
      report.keptAt = rootReal;
    } else {
      try {
        assertTempSafe(rootReal, '清理根目录');
        fs.rmSync(rootReal, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {
        report.cleanupWarning = '临时目录未能完全清理，请按 keptAt 手工检查';
        report.keptAt = rootReal;
      }
    }
  }
  console.log(JSON.stringify(report, null, 2));
  if (failed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`演练脚本异常：${error?.message || error}`);
  process.exitCode = 1;
});
