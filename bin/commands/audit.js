/**
 * `commandAudit` 子命令（Batch 3e）。
 */

import fs from 'node:fs';
import process from 'node:process';
import { createCore } from '../../src/core.js';
import { readAudit } from '../../src/audit/query.js';
import { buildAuditExport } from '../../src/audit/export.js';

/** 人类可读的字节数。只用于 CLI 输出，不做精确换算。 */
function formatBytes(value) {
  const n = Number(value) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export async function commandAudit(argv, { parseArgs }) {
  const { flags, rest } = parseArgs(argv);
  const action = rest[0] || 'list';
  // 只读/半只读命令不自动清理：`audit list` 不该顺手删掉它正要列出的证据，
  // `audit prune` 的 dry-run 也必须是「删之前」的状态；真正的 prune 由下面的
  // 显式调用执行（带用户给的 --days / --yes）。
  const core = createCore({ autoPruneAudit: false });
  const dir = core.audit?.dir || '';

  if (action === 'status') {
    const status = core.audit?.status?.() || {
      dir,
      files: 0,
      bytes: 0,
      retentionDays: 0,
      lastError: '',
      oldestAt: '',
      newestAt: '',
    };
    console.log(`目录：${status.dir || '(没有配置)'}`);
    console.log(`文件：${status.files} 个 · ${formatBytes(status.bytes)}`);
    console.log(`保留：${status.retentionDays} 天（0 = 永久）`);
    if (status.oldestAt) {
      console.log(`覆盖：${status.oldestAt.slice(0, 10)} → ${(status.newestAt || '').slice(0, 10)}`);
    } else {
      console.log('覆盖：（还没有记录）');
    }
    if (status.lastError) console.log(`写入错误：${status.lastError}`);
    if (core.store?.observerError) console.log(`观察者错误：${core.store.observerError}`);
    return;
  }

  if (action === 'prune') {
    const days = flags.days === undefined ? undefined : Number(flags.days);
    const dryRun = flags.yes !== true;
    const result = core.audit.prune({ days, dryRun });
    if (!result.removed.length) {
      console.log('没有需要清理的文件。');
      return;
    }
    console.log(dryRun ? '将要删除：' : '已删除：');
    for (const name of result.removed) console.log(`  ${name}`);
    console.log(`剩余 ${formatBytes(result.bytes)}`);
    if (dryRun) console.log('加 --yes 才会真的删。');
    return;
  }

  if (action === 'export') {
    const format = flags.format === 'csv' ? 'csv' : 'jsonl';
    const result = buildAuditExport(dir, {
      format,
      from: typeof flags.from === 'string' ? flags.from : '',
      to: typeof flags.to === 'string' ? flags.to : '',
      type: typeof flags.type === 'string' ? flags.type : '',
      event: typeof flags.event === 'string' ? flags.event : '',
      // CLI 习惯写 --run/--harness，HTTP 用 runId/harnessId；两种都收，
      // 少一个别名就多一次「参数没生效但我不知道」。
      runId: typeof flags.runId === 'string' ? flags.runId : typeof flags.run === 'string' ? flags.run : '',
      harnessId:
        typeof flags.harnessId === 'string'
          ? flags.harnessId
          : typeof flags.harness === 'string'
            ? flags.harness
            : '',
      projectId:
        typeof flags.projectId === 'string'
          ? flags.projectId
          : typeof flags.project === 'string'
            ? flags.project
            : '',
      outcome: typeof flags.outcome === 'string' ? flags.outcome : '',
      q: typeof flags.q === 'string' ? flags.q : '',
      // 与 /api/audit 同一套掩码：CLI 导出同样是数据离开这台机器的出口。
      home: core.audit?.home || '',
      roots: core.audit?.roots || [],
    });
    if (typeof flags.out === 'string' && flags.out) {
      // 不覆盖已有文件：导出的是一段历史，覆盖掉就找不回来。
      let target = flags.out;
      let index = 2;
      while (fs.existsSync(target)) {
        target = `${flags.out.replace(/(\.[^.]+)$/, '')}-${index}$1`;
        index += 1;
      }
      fs.writeFileSync(target, result.text, 'utf8');
      console.log(`已导出 ${result.lines} 条到 ${target}`);
      if (result.truncated) console.log('注意：触到上限，这份导出不是全量。');
      return;
    }
    process.stdout.write(result.text);
    return;
  }

  // 默认 list
  const result = readAudit(dir, {
    type: typeof flags.type === 'string' ? flags.type : '',
    event: typeof flags.event === 'string' ? flags.event : '',
    runId: typeof flags.runId === 'string' ? flags.runId : typeof flags.run === 'string' ? flags.run : '',
    harnessId:
      typeof flags.harnessId === 'string'
        ? flags.harnessId
        : typeof flags.harness === 'string'
          ? flags.harness
          : '',
    projectId:
      typeof flags.projectId === 'string'
        ? flags.projectId
        : typeof flags.project === 'string'
          ? flags.project
          : '',
    outcome: typeof flags.outcome === 'string' ? flags.outcome : '',
    q: typeof flags.q === 'string' ? flags.q : '',
    from: typeof flags.from === 'string' ? flags.from : '',
    to: typeof flags.to === 'string' ? flags.to : '',
    limit: Number(flags.limit) || 50,
  });
  if (!result.records.length) {
    console.log('没有匹配的审计记录。');
    return;
  }
  if (flags.json) {
    for (const record of result.records) console.log(JSON.stringify(record));
    return;
  }
  for (const record of result.records) {
    const scope = record.scope || {};
    const who = [scope.runId, scope.harnessId].filter(Boolean).join(' · ');
    const outcome = record.outcome ? ` [${record.outcome}]` : '';
    console.log(`${record.at}  ${record.event}${outcome}`);
    if (who) console.log(`  ${who}`);
    if (record.reason) console.log(`  ${record.reason}`);
    const detail = record.detail ? JSON.stringify(record.detail) : '';
    if (detail) console.log(`  ${detail.slice(0, 140)}`);
  }
  if (result.truncated) console.log(`（扫描到上限 ${result.scanned} 行，用 --from/--to 收窄范围）`);
  if (result.skipped) console.log(`（跳过 ${result.skipped} 行无法解析的记录）`);
  // 整份文件读不了与「坏行」分开说：整月记录消失时不能只显示「跳过 1 行」。
  if (result.unreadable)
    console.log(`（${result.unreadable} 个审计文件整份读不了：超过读取上限、不是普通文件或没有权限）`);
}

/**
 * 工作流模板管理（A-403）。
 *
 * 与「从运行保存」互补：这里是「已有模板的查看/导入导出/运行」，
 * 保存模板走界面或 HTTP（POST /api/runs/:id/workflow）。
 */
