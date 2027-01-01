/**
 * D4 `icolink stats`：只读统计（复用 /api/stats 同源 buildStats 与服务层校验）。
 */

import process from 'node:process';
import { createCore } from '../../src/core.js';
import { buildStats } from '../../src/stats.js';
import { nonNegativeNumberOrNull } from '../../src/measure.js';

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

function stringFlag(flags, ...names) {
  for (const name of names) if (typeof flags[name] === 'string') return flags[name];
  return '';
}

function percent(value) {
  return value == null ? '未知' : `${Math.round(Number(value) * 100)}%`;
}

function measureUsageText(summary, kind) {
  if (!summary?.known || summary.value == null) {
    return kind === 'cost' ? '未知（API 未返回计价）' : '未知';
  }
  const value = nonNegativeNumberOrNull(summary.value, kind === 'cost' ? 1e6 : 1e12);
  if (value === null) return kind === 'cost' ? '未知（API 未返回计价）' : '未知';
  const tag =
    summary.source === 'estimated' ? '（估算）' : summary.source === 'mixed' ? '（含估算）' : '（实测）';
  if (kind === 'cost') return `$${value.toFixed(4)}${tag}`;
  return `${Math.round(value).toLocaleString('en-US')} token${tag}`;
}

export async function commandStats(argv, { parseArgs }) {
  const { flags } = parseArgs(argv);
  const projectId = stringFlag(flags, 'projectId', 'project');
  if (projectId && !/^prj_[a-z0-9]{8,20}$/.test(projectId)) {
    fail('项目 id 不合法');
    return;
  }
  const daysRaw = stringFlag(flags, 'days');
  const days = daysRaw === '' ? 30 : Number(daysRaw);
  if (daysRaw !== '' && !Number.isFinite(days)) {
    fail('--days 需要是数字');
    return;
  }
  const core = createCore({ autoPruneAudit: false });
  const history = core.store.historyRuns();
  const runs = Array.isArray(history?.runs) ? history.runs : [];
  const stats = buildStats(runs, {
    from: stringFlag(flags, 'from'),
    to: stringFlag(flags, 'to'),
    days: Number.isFinite(days) ? days : 30,
    projectId,
    coverage: {
      retentionRuns: core.config.settings.historyRetentionRuns,
      scanned: runs.length,
      degraded: history?.degraded === true,
      reason: history?.reason || '',
      reasonCode: history?.reasonCode || '',
      reasonParams: history?.reasonParams || null,
    },
  });
  if (flags.json) {
    console.log(JSON.stringify({ stats }, null, 2));
    return;
  }
  const overall = stats.overall;
  console.log(
    `icolink stats · 最近 ${stats.range.days} 天 · 扫描 ${stats.source?.scanned ?? runs.length} 条`,
  );
  if (stats.insufficient) {
    console.log('运行：暂无数据');
  } else {
    console.log(
      `运行：${overall.runs.total} 次 · 完成 ${overall.runs.completed} · 失败 ${overall.runs.failed} · 超时 ${overall.runs.timedOut} · 取消 ${overall.runs.cancelled} · 成功率 ${percent(overall.runs.successRate)}`,
    );
    console.log(`任务：${overall.tasks.total} 个 · 成功率 ${percent(overall.tasks.successRate)}`);
    console.log(
      `用量：Token ${measureUsageText(overall.tokens, 'tokens')} · 费用 ${measureUsageText(overall.cost, 'cost')}`,
    );
  }
  if (stats.excludedTrials > 0) console.log(`试运行已排除：${stats.excludedTrials} 次`);
  if (stats.source?.degraded) console.log(`（统计覆盖降级：${stats.source.reason || '部分历史记录不可读'}）`);
}
