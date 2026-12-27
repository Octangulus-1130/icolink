/**
 * 只读 Harness 评分 CLI：
 *   icolink scores [--harness id] [--bucket key] [--role maker] [--mode lead] [--days N]
 *                  [--from ISO] [--to ISO] [--project prj_x] [--source auto|derived|aggregate]
 *                  [--includeTrials 0|1] [--json]
 *   icolink scores explain <harness> [同上筛选] [--json]
 *
 * 与服务层共用 validateScoreQuery / scorecardForCore / explainForCore；
 * --json 时 stdout 只有纯 JSON，提示与错误一律走 stderr。
 */

import process from 'node:process';
import { createCore } from '../../src/core.js';
import { explainForCore, scorecardForCore, validateScoreQuery } from '../../src/harness-score/service.js';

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

export async function commandScores(argv, { parseArgs }) {
  const { flags, rest } = parseArgs(argv);
  const explainMode = rest[0] === 'explain';
  if (rest.length && !explainMode) {
    fail('用法：icolink scores [--harness id] ... 或 icolink scores explain <harness>');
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
