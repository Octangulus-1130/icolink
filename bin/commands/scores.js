/**
 * 只读 Harness 评分 CLI：
 *   icolink scores [--harness id] [--bucket key] [--role maker] [--mode lead] [--days N]
 *                  [--from ISO] [--to ISO] [--project prj_x] [--source auto|derived|aggregate]
 *                  [--includeTrials 0|1] [--json]
 *   icolink scores explain <harness> [同上筛选] [--json]
 *   icolink scores calibration|calibrate [同上筛选] [--json]   （只读校准/评估报告）
 *
 * 与服务层共用 validateScoreQuery / scorecardForCore / explainForCore；
 * --json 时 stdout 只有纯 JSON，提示与错误一律走 stderr。
 */

import process from 'node:process';
import { createCore } from '../../src/core.js';
import {
  calibrationForCore,
  explainForCore,
  scorecardForCore,
  validateScoreQuery,
} from '../../src/harness-score/service.js';

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

function flagText(flags, name) {
  const value = flags[name];
  return typeof value === 'string' ? value : '';
}

function queryFromFlags(flags, overrides = {}) {
  return {
    projectId: flagText(flags, 'projectId') || flagText(flags, 'project'),
    days: flagText(flags, 'days'),
    from: flagText(flags, 'from'),
    to: flagText(flags, 'to'),
    bucket: flagText(flags, 'bucket'),
    role: flagText(flags, 'role'),
    mode: flagText(flags, 'mode'),
    source: flagText(flags, 'source'),
    includeTrials: flagText(flags, 'includeTrials'),
    harnessId: flagText(flags, 'harness') || flagText(flags, 'harnessId'),
    ...overrides,
  };
}

function pct(value) {
  if (value == null) return '未知';
  return `${(Number(value) * 100).toFixed(1)}%`;
}

function scoreText(value) {
  return value == null ? '暂无数据' : Number(value).toFixed(1);
}

function confidenceText(value) {
  if (value === 'stable') return '较稳定';
  if (value === 'preliminary') return '初步';
  return '样本不足';
}

function dimLine(key, dim) {
  const label = key;
  if (!dim || dim.score == null) return `  ${label}: 未知 (${dim?.reason || 'no_samples'})`;
  const ci = Array.isArray(dim.ci) ? `[${pct(dim.ci[0])}, ${pct(dim.ci[1])}]` : '';
  return `  ${label}: ${pct(dim.score)} ${ci} n=${dim.n ?? 0} nEff=${dim.nEff ?? 0}`;
}

function printScorecard(scores) {
  const src = scores.source || {};
  console.log(
    `icolink scores · 最近 ${scores.scope?.days ?? 30} 天 · 来源 ${src.aggregate || 'derived'} · 策略 ${scores.policyVersion}`,
  );
  if (scores.disabled) {
    console.log('评分展示已关闭（设置 empiricalScoring.enabled=false）。');
    return;
  }
  if (!scores.harnesses?.length) {
    console.log('暂无数据（样本不足）。');
  }
  for (const card of scores.harnesses || []) {
    const fallback = card.fallbackFrom ? ` · 回退自 ${card.fallbackFrom}` : '';
    console.log(
      `${card.harnessId} · 综合 ${scoreText(card.score)}（下界 ${scoreText(card.scoreLower)}）· ${confidenceText(card.confidence)} · 样本 ${card.nTotal}（有效 ${card.nEff}）· 覆盖率 ${pct(card.coverage)}${fallback}`,
    );
    for (const [key, dim] of Object.entries(card.dims || {})) console.log(dimLine(key, dim));
    if (card.coverageNotes?.length) console.log(`  说明: ${card.coverageNotes.join('；')}`);
  }
  for (const note of scores.notes || []) console.log(`· ${note}`);
}

function printExplain(explain) {
  console.log(`icolink scores explain · ${explain.harnessId} · 策略 ${explain.policyVersion}`);
  if (explain.disabled) {
    console.log('评分展示已关闭。');
    return;
  }
  console.log(
    `综合 ${scoreText(explain.score)}（CI ${scoreText(explain.scoreLower)}–${scoreText(explain.scoreUpper)}）· ${confidenceText(explain.confidence)} · 桶 ${explain.bucketUsed || '*'}${
      explain.fallbackFrom ? `（回退自 ${explain.fallbackFrom}）` : ''
    }`,
  );
  for (const dim of explain.dimensions || []) {
    if (dim.score == null) {
      console.log(`  ${dim.label}(${dim.key}) 权重 ${dim.weight}: 未知 (${dim.reason || 'no_samples'})`);
      continue;
    }
    console.log(
      `  ${dim.label}(${dim.key}) 权重 ${dim.weight}: ${pct(dim.score)} CI ${pct(dim.ci?.[0])}–${pct(dim.ci?.[1])} 先验 ${dim.prior} 先验权重 ${pct(dim.priorWeight)} 实证权重 ${pct(dim.empiricalWeight)} n=${dim.n} nEff=${dim.nEff}`,
    );
    console.log(`    公式: ${dim.formula}`);
    if (dim.parts) {
      for (const [key, part] of Object.entries(dim.parts)) {
        console.log(`      子项 ${key}(${part.weight}): ${pct(part.score)} n=${part.n}`);
      }
    }
  }
  if (explain.missing?.length)
    console.log(`缺失维度: ${explain.missing.map((item) => `${item.label}(${item.reason})`).join('、')}`);
  if (explain.trend?.length) {
    console.log(
      `近期趋势: ${explain.trend.map((item) => `${item.week}=${scoreText(item.score)}`).join(' ')}`,
    );
  }
  if (explain.samples?.length) {
    console.log(`样本摘要（${explain.samples.length} 条，仅 id/结果/时间）:`);
    for (const sample of explain.samples.slice(0, 10)) {
      console.log(`  ${sample.runId} ${sample.taskId || '-'} ${sample.role} ${sample.result} ${sample.at}`);
    }
  } else {
    console.log('样本摘要: 暂无数据（样本不足）');
  }
  if (!explain.rejectedReasons?.length) console.log('被拒/淘汰原因: 暂无（当前批次未采集派活审计）');
  for (const note of explain.notes || []) console.log(`· ${note}`);
}

function printCalibration(cal) {
  console.log(
    `icolink scores calibration · 最近 ${cal.scope?.days ?? 30} 天 · 策略 ${cal.policyVersion} · 只读观察（不会自动改权重/先验）`,
  );
  if (cal.disabled) console.log('评分展示已关闭；仅汇总历史观测。');
  const ov = cal.samples?.overall || {};
  if (ov.unknown) {
    console.log('样本充足度: 暂无样本（无样本或旧记录缺字段，按未知处理，不估算）');
  } else {
    console.log(
      `样本充足度: ${ov.harnessesWithSamples}/${ov.harnesses} 个 Harness 有样本 · 有效样本合计 ${ov.nEff} · 置信档 较稳定 ${ov.confidenceCounts.stable} / 初步 ${ov.confidenceCounts.preliminary} / 样本不足 ${ov.confidenceCounts.insufficient} · 质量覆盖 ${pct(ov.qualityCoverage)} · 独立复核覆盖 ${pct(ov.reviewCoverage)}`,
    );
  }
  for (const item of (cal.samples?.byHarness || []).slice(0, 8)) {
    const missing = (item.dimensionsMissing || []).map((dim) => `${dim.label}(${dim.reason})`).join('、');
    console.log(
      `  ${item.harnessId}: 综合 ${scoreText(item.score)}（${scoreText(item.scoreLower)}–${scoreText(item.scoreUpper)}）· ${confidenceText(item.confidence)} · 有效 ${item.nEff ?? '未知'} · 覆盖维度 ${item.dimensionsObserved}/${ov.dimensionsTotal || 6}${missing ? ` · 缺失 ${missing}` : ''}`,
    );
  }
  console.log('先验 vs 实证（只读观察，不自动改权重）:');
  for (const item of (cal.priorVsEmpirical?.harnesses || []).slice(0, 8)) {
    const dims = (item.dims || [])
      .filter((dim) => dim.known)
      .map((dim) => `${dim.label} 先验${pct(dim.priorWeight)}/实证${pct(dim.empiricalWeight)}`)
      .join(' ');
    console.log(
      `  ${item.harnessId}: 综合 ${scoreText(item.score)}（${scoreText(item.scoreLower)}–${scoreText(item.scoreUpper)}）· ${confidenceText(item.confidence)} · ${dims || '无已知维度'} · ${item.smallSample?.note || ''}`,
    );
  }
  if (cal.priorVsEmpirical?.policyVersions?.length) {
    console.log(
      `  策略版本分组: ${cal.priorVsEmpirical.policyVersions
        .map((item) => `${item.policyVersion}×${item.count}`)
        .join('、')}`,
    );
  }
  console.log(`探索采样: ${cal.exploration?.note || ''}`);
  if (cal.exploration?.available) {
    const o = cal.exploration.outcomes || {};
    console.log(
      `  派活 ${cal.exploration.totalAssignments} · 探索 ${cal.exploration.explorationCount}（${pct(cal.exploration.explorationRatio)}）· 结果 成功 ${o.success} / 失败 ${o.failed} / 被复核拒绝 ${o.rejected} / 待验证 ${o.pendingVerification}`,
    );
    console.log(`  对照: ${cal.exploration.comparison?.note || ''}`);
    for (const bucket of (cal.exploration.comparison?.buckets || []).slice(0, 6)) {
      console.log(
        `    ${bucket.bucket}: 探索 n=${bucket.exploratory.n} 成功率 ${pct(bucket.exploratory.successRate)} vs 非探索 n=${bucket.nonExploratory.n} 成功率 ${pct(bucket.nonExploratory.successRate)}（Δ ${pct(bucket.delta)}）`,
      );
    }
  }
  console.log(`留出对照: ${cal.holdout?.note || ''}`);
  if (cal.holdout?.available) {
    console.log(
      `  正式 ${cal.holdout.formalCount} 次（成功率 ${pct(cal.holdout.formal?.successRate)}）· trial ${cal.holdout.trialCount} 次（成功率 ${pct(cal.holdout.trial?.successRate)}）；trial 不进入正式评分`,
    );
  }
  console.log(`费用未知覆盖: ${cal.costCoverage?.note || ''}`);
  if (cal.costCoverage?.available) {
    console.log(
      `  观测 ${cal.costCoverage.observations} · 实测 ${cal.costCoverage.measured} · 估算 ${cal.costCoverage.estimated} · 未知 ${cal.costCoverage.unknown}（${pct(cal.costCoverage.unknownRate)}）· 效率仅耗时 Harness ${cal.costCoverage.durationOnlyHarnesses}/${cal.costCoverage.efficiencyHarnesses}`,
    );
  }
  console.log('建议/注意:');
  for (const item of cal.bias || []) console.log(`  [${item.level || 'info'}] ${item.text}`);
  for (const item of cal.advice || []) console.log(`  [建议] ${item.text}`);
  for (const note of (cal.notes || []).slice(0, 8)) console.log(`· ${note}`);
}

export async function commandScores(argv, { parseArgs }) {
  const { flags, rest } = parseArgs(argv);
  const explainMode = rest[0] === 'explain';
  const calibrationMode = rest[0] === 'calibration' || rest[0] === 'calibrate';
  if (rest.length && !explainMode && !calibrationMode) {
    fail(
      '用法：icolink scores [--harness id] ... 或 icolink scores explain <harness> 或 icolink scores calibration',
    );
    return;
  }
  if (calibrationMode && rest.length > 1) {
    fail('icolink scores calibration 不接受额外位置参数');
    return;
  }
  const harnessId = explainMode ? rest[1] || flagText(flags, 'harness') : '';
  if (explainMode && !harnessId) {
    fail('icolink scores explain 需要一个 harness id');
    return;
  }
  if (explainMode && rest.length > 2) {
    fail('icolink scores explain 只接受一个 harness id');
    return;
  }
  const rawQuery = queryFromFlags(flags, explainMode ? { harnessId } : {});
  if (explainMode) rawQuery.harnessId = harnessId;
  const validated = validateScoreQuery(rawQuery);
  if (!validated.ok) {
    fail(validated.message);
    return;
  }
  let core;
  try {
    core = createCore({ autoPruneAudit: false });
  } catch (error) {
    fail(`无法打开本机数据目录：${String(error?.message || error)}`);
    return;
  }
  try {
    if (calibrationMode) {
      const calibration = calibrationForCore(core, validated.query);
      if (flags.json) console.log(JSON.stringify({ calibration }, null, 2));
      else printCalibration(calibration);
      return;
    }
    if (explainMode) {
      const explain = explainForCore(core, harnessId, validated.query);
      if (flags.json) console.log(JSON.stringify({ explain }, null, 2));
      else printExplain(explain);
      return;
    }
    const scores = scorecardForCore(core, validated.query);
    if (flags.json) console.log(JSON.stringify({ scores }, null, 2));
    else printScorecard(scores);
  } catch (error) {
    fail(String(error?.message || error));
  }
}
