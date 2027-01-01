/**
 * 阶段 4C：评测报告的人类可读摘要（有界、中文、只读）。
 * 只读取报告中的计数/比例/状态码，不拼入任何运行正文或路径。
 */

function pct(value) {
  if (value == null || !Number.isFinite(Number(value))) return '未知';
  return `${(Number(value) * 100).toFixed(1)}%`;
}

function ms(value) {
  if (value == null || !Number.isFinite(Number(value))) return '未知';
  return `${Math.round(Number(value))} ms`;
}

function money(summary) {
  if (!summary.cost?.known) return '未知（API 未返回计价）';
  const value = summary.cost.value == null ? '未知' : `$${Number(summary.cost.value).toFixed(4)}`;
  return `${value}（${summary.cost.source}）`;
}

function resourceLine(summary) {
  const tokens = summary.tokens?.known ? `${summary.tokens.value}（${summary.tokens.source}）` : '未知';
  const costText = money(summary);
  const efficiency = summary.efficiency?.costIncluded
    ? `耗时+费用（均值 ${ms(summary.efficiency.avgDurationMs)} / ${
        summary.efficiency.avgCostUsd == null ? '未知' : `$${summary.efficiency.avgCostUsd.toFixed(4)}`
      }）`
    : '仅耗时（费用未知不按 0 计）';
  return `Token：${tokens} · 费用：${costText} · 效率口径：${efficiency}`;
}

function summaryLine(summary) {
  return [
    `成功率 ${pct(summary.successRate)}（${summary.successCount}/${summary.results}）`,
    `耗时均值 ${ms(summary.durationMs?.avg)}`,
    `质量 ok ${pct(summary.quality?.okRate)}`,
    `独立复核通过率 ${pct(summary.reviews?.passRate)}`,
    `finding 修复率 ${pct(summary.findings?.fixedRate)}（修复 ${summary.findings?.fixed} / 漏检 ${summary.findings?.missed}）`,
    `证据覆盖 ${pct(summary.citations?.evidenceCoverage)}`,
  ].join(' · ');
}

function groupLines(title, rows, maxRows = 16) {
  const lines = [];
  for (const row of rows.slice(0, maxRows)) {
    lines.push(`  - ${row.id}: ${summaryLine(row.summary)}${row.summary.results === 0 ? '（无结果）' : ''}`);
  }
  if (rows.length > maxRows) lines.push(`  …其余 ${rows.length - maxRows} 项省略`);
  return [`${title}：`, ...lines];
}

function comparisonLine(label, comparison) {
  if (!comparison) return `  ${label}: 未知`;
  const base = comparison.arms?.baseline?.records ?? 0;
  const treat = comparison.arms?.treatment?.records ?? 0;
  if (comparison.status !== 'sufficient') {
    return `  ${label}: ${comparison.status}（${comparison.reason || 'insufficient_data'} · 基线 ${base} 条 / 对照 ${treat} 条，样本不足不给结论）`;
  }
  const d = comparison.deltas || {};
  return `  ${label}: sufficient（基线 ${base} 条 / 对照 ${treat} 条）· 成功率Δ ${d.successRate == null ? '未知' : d.successRate} · 质量okΔ ${d.qualityOkRate == null ? '未知' : d.qualityOkRate} · 耗时Δ ${d.avgDurationMs == null ? '未知' : `${d.avgDurationMs} ms`} · 费用Δ ${d.avgCostUsd == null ? '未知' : `$${d.avgCostUsd}`}`;
}

/** 生成有界中文人读摘要（最多约 20k 字符）。 */
// eslint-disable-next-line complexity -- 人读摘要按段落拼装有界行，集中一处便于核对不泄露正文。
export function renderEvalReportText(report) {
  if (!report || typeof report !== 'object') return '没有可展示的评测报告。';
  const lines = [
    'icolink eval report · 本地评测实验室（只读离线，不调用模型）',
    `任务集 ${report.taskSetVersion} · 策略 ${report.policyVersion} · ${
      report.synthetic ? 'synthetic=true（合成数据，不代表真实表现）' : 'synthetic=false（非合成数据）'
    }`,
    `生成时间 ${report.generatedAt} · 输入摘要 ${String(report.inputDigest || '').slice(0, 16)} · 内容哈希 ${String(report.contentHash || '').slice(0, 16)}`,
    `数据：接收 ${report.validation?.recordsAccepted ?? 0} · 跳过 ${report.validation?.recordsSkipped ?? 0} · 问题 ${report.validation?.issues?.length ?? 0} 类${report.validation?.truncated ? ' · 已截断' : ''}`,
    `总体（${report.summary?.results ?? 0} 条）：${summaryLine(report.summary || {})}`,
    resourceLine(report.summary || {}),
    `预算控制：未超限 ${pct(report.summary?.budget?.withinRate)} · 超限率 ${pct(report.summary?.budget?.exceededRate)}（已知 ${report.summary?.budget?.known ?? 0} 条，未知 ${report.summary?.budget?.unknown ?? 0} 条）`,
  ];
  lines.push(...groupLines('按任务', report.byTask || []));
  lines.push(...groupLines('按 Harness', report.byHarness || []));
  lines.push(...groupLines('按模式', report.byMode || []));
  lines.push('对比：');
  lines.push(comparisonLine('共识 vs 单模型', report.comparisons?.consensusVsSingle));
  lines.push(comparisonLine('评分路由 vs 基线', report.comparisons?.scoringRoutingVsBaseline));
  lines.push('建议（仅只读观察，不自动改权重/模板/设置）：');
  for (const item of (report.recommendations || []).slice(0, 8)) {
    lines.push(`  - [${item.direction}] ${item.code}: ${item.summary}`);
  }
  lines.push('说明：');
  for (const note of (report.notes || []).slice(0, 8)) lines.push(`  - ${note}`);
  return lines.join('\n');
}
