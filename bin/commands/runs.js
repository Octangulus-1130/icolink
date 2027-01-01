/**
 * D4 `icolink runs` 只读子命令：list / show / compare。
 *
 * 复用历史检索与运行对比服务层（parseRunListQuery / filterAndPageRuns /
 * compareRuns / publicRun），不显式写模板/运行数据、不获取写租约；人类可读
 * 输出再走共享脱敏 helper，JSON 输出与 HTTP 服务层投影一致。与其他只读 CLI
 * 一样，createCore 会执行既有的共享装配（配置/项目初始化等）。
 */

import process from 'node:process';
import { createCore } from '../../src/core.js';
import { readSanitizedRun } from '../../src/store/sanitizers.js';
import { publicRun } from '../../src/store/public-shape.js';
import { projectRunFindings } from '../../src/task-graph/findings.js';
import { parseCompareIds, artifactHashesForCore, buildCompareMatrix } from '../../src/run-compare-matrix.js';
import { parseRunListQuery, filterAndPageRuns } from '../../src/history-search.js';
import { compareRuns } from '../../src/run-compare.js';
import { projectOwnerForCwd } from '../../src/projects.js';
import { maskReportText } from '../../src/path-redact.js';
import { normalizeCostMeasure, normalizeMeasure } from '../../src/budget.js';
import { nonNegativeNumberOrNull } from '../../src/measure.js';

const RUN_ID_RE = /^run_[A-Za-z0-9_-]{4,40}$/;

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

function stringFlag(flags, ...names) {
  for (const name of names) if (typeof flags[name] === 'string') return flags[name];
  return '';
}

function historyOf(core) {
  try {
    if (typeof core.store?.historyRuns === 'function') return core.store.historyRuns();
    if (typeof core.store?.list === 'function') return { runs: core.store.list(500) || [], degraded: false };
  } catch (error) {
    return { runs: [], degraded: true, reason: '历史记录读取失败', reasonCode: 'history_read_failed' };
  }
  return { runs: [], degraded: false };
}

function knowledgeTextFor(core) {
  const budget = { bytes: 0, exhausted: false };
  return (runId) => {
    try {
      if (typeof core.knowledge?.textForRun === 'function') return core.knowledge.textForRun(runId, budget);
      const record = core.knowledge?.getRun?.(runId);
      if (record?.entries?.length) return record.entries.map((entry) => entry.content || '').join('\n');
      const knowledge = core.orchestrator?.knowledgeOf?.(runId);
      if (knowledge?.entries?.length) return knowledge.entries.map((entry) => entry.content || '').join('\n');
    } catch {
      /* 知识读不到不影响检索 */
    }
    return '';
  };
}

function listQueryOf(flags) {
  const params = new URLSearchParams();
  const query = stringFlag(flags, 'query', 'q');
  if (query) params.set('query', query);
  const projectId = stringFlag(flags, 'projectId', 'project');
  if (projectId) params.set('projectId', projectId);
  const mode = stringFlag(flags, 'mode');
  if (mode) params.set('mode', mode);
  const from = stringFlag(flags, 'from');
  if (from) params.set('from', from);
  const to = stringFlag(flags, 'to');
  if (to) params.set('to', to);
  const limit = stringFlag(flags, 'limit');
  if (limit) params.set('limit', limit);
  const cursor = stringFlag(flags, 'cursor');
  if (cursor) params.set('cursor', cursor);
  if (flags.includeTrials === true || flags.includeTrials === 'true' || flags.includeTrials === '1') {
    params.set('includeTrials', '1');
  }
  return params;
}

function listAction(core, flags) {
  const parsed = parseRunListQuery(new URL(`http://local/api/runs?${listQueryOf(flags)}`));
  if (!parsed.ok) {
    fail(parsed.error.message);
    return;
  }
  const filters = parsed.filters;
  const history = historyOf(core) || {};
  const projectOwnerOf =
    filters.projectId && typeof core.projects?.list === 'function'
      ? (cwd) => projectOwnerForCwd(core.projects, cwd, core.config?.settings?.workspaceRoots || [])?.id || ''
      : null;
  const result = filterAndPageRuns(Array.isArray(history.runs) ? history.runs : [], filters, {
    knowledgeTextOf: filters.query ? knowledgeTextFor(core) : null,
    projectOwnerOf,
  });
  const runs = result.items.map((item) => {
    const pub = publicRun(item.run) || { id: item.run?.id || '' };
    return item.matches?.length ? { ...pub, matches: item.matches } : pub;
  });
  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          runs,
          nextCursor: result.nextCursor,
          total: result.total,
          scanned: result.scanned,
          retention: {
            retentionRuns: Number(core.config?.settings?.historyRetentionRuns) || 0,
            scanned: result.scanned,
            degraded: history.degraded === true,
            reason: history.reason || '',
            reasonCode: history.reasonCode || '',
            reasonParams: history.reasonParams || null,
          },
          filters: {
            query: filters.query,
            projectId: filters.projectId,
            mode: filters.mode,
            from: filters.from,
            to: filters.to,
            limit: filters.limit,
          },
        },
        null,
        2,
      ),
    );
    return;
  }
  if (!runs.length) {
    console.log('没有匹配的运行记录。');
    return;
  }
  for (const run of runs) {
    const title = maskReportText(run.title || '', { max: 80 });
    console.log(
      `${run.id}  ${run.state || '?'}${run.outcome ? ` (${run.outcome})` : ''}  ${run.mode || ''}  ${run.createdAt || ''}  ${title}`,
    );
  }
  if (result.nextCursor) console.log(`下一批：--cursor ${result.nextCursor}`);
  if (history.degraded) console.log(`（历史读取降级：${history.reason || '部分记录缺失'}）`);
}

// eslint-disable-next-line complexity -- 人类可读输出按运行字段逐项展示。
function showAction(core, flags, rest) {
  const runId = rest[1] || '';
  if (!RUN_ID_RE.test(runId)) {
    fail('用法：icolink runs show <runId> [--json]');
    return;
  }
  const raw = readSanitizedRun(core.store, runId);
  if (!raw) {
    fail(`找不到这次运行：${runId}`);
    return;
  }
  const pub = publicRun(raw);
  if (flags.json) {
    console.log(JSON.stringify(pub, null, 2));
    return;
  }
  const roots = [raw.cwd, raw.workspace].filter((item) => typeof item === 'string' && item);
  const text = (value, max = 300) => maskReportText(String(value ?? ''), { max, roots });
  console.log(`${pub.id} · ${pub.state}${pub.outcome ? ` (${pub.outcome})` : ''} · ${pub.mode}`);
  console.log(`标题：${text(pub.title || '', 160)}`);
  if (pub.createdAt) console.log(`时间：${pub.createdAt}`);
  if (pub.projectId) console.log(`项目：${pub.projectId}`);
  if (pub.workflowName || pub.workflowId)
    console.log(`工作流：${text(pub.workflowName || '', 80)} ${pub.workflowId || ''}`.trim());
  console.log(
    `用量：Token ${measureNoteText(normalizeMeasure(raw.budget?.tokens))} · 费用 ${costText(
      normalizeCostMeasure(raw.budget?.cost, raw.budget?.tokens),
    )}`,
  );
  const synthesis = typeof raw.synthesis?.output === 'string' ? raw.synthesis.output : '';
  if (synthesis.trim()) console.log(`\n结论：\n${text(synthesis, 1200)}`);
  const steps = Array.isArray(pub.steps) ? pub.steps : [];
  if (steps.length) {
    console.log('\n步骤：');
    for (const step of steps.slice(0, 30)) {
      console.log(
        `  ${step.id || ''} [${step.state || '?'}] ${text(step.name || step.harnessId || '', 60)}${step.error ? ` · ${text(step.error, 200)}` : ''}`,
      );
    }
  }
  if (pub.userDecision?.decision) {
    console.log(`\n用户决定：${pub.userDecision.decision}`);
    if (pub.userDecision.note) console.log(`备注：${text(pub.userDecision.note, 200)}`);
  }
  const findingProjection = projectRunFindings(raw);
  if (findingProjection.total > 0) {
    const parts = Object.entries(findingProjection.counts)
      .filter(([, count]) => count > 0)
      .map(([status, count]) => `${status} ${count}`);
    console.log(`\n复核问题：${findingProjection.total} 条${parts.length ? `（${parts.join(' · ')}）` : ''}`);
  }
}

function measureNoteText(measure) {
  if (!measure || measure.source === 'unknown' || measure.value == null) return '未知';
  const tag = measure.source === 'estimated' ? '估算' : '实测';
  return `${measure.value}（${tag}）`;
}

function costText(measure) {
  if (!measure || measure.source === 'unknown' || measure.value == null) return '未知（API 未返回计价）';
  const value = nonNegativeNumberOrNull(measure.value, 1e6);
  if (value === null) return '未知（API 未返回计价）';
  const tag = measure.source === 'estimated' ? '估算' : '实测';
  return `$${value.toFixed(4)}（${tag}）`;
}

function compareDeltaText(delta, deltaSource, kind) {
  if (delta == null || deltaSource === 'unknown') return '未知';
  const n = Number(delta);
  if (!Number.isFinite(n)) return '未知';
  const sign = n > 0 ? '+' : n < 0 ? '-' : '';
  if (kind === 'cost') {
    const value = nonNegativeNumberOrNull(Math.abs(n), 1e6);
    if (value === null) return '未知';
    return `${sign}$${value.toFixed(4)}${deltaSource === 'estimated' ? '（估算）' : ''}`;
  }
  return `${sign}${Math.round(Math.abs(n)).toLocaleString('en-US')}`;
}

function durationText(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return '未知';
  const value = Number(ms);
  if (value < 1000) return `${Math.round(value)} ms`;
  const seconds = value / 1000;
  return seconds < 60
    ? `${Number(seconds.toFixed(1))} 秒`
    : `${Math.floor(seconds / 60)} 分 ${Math.round(seconds % 60)} 秒`;
}

function reviewText(reviews) {
  if (!reviews || !reviews.total) return '未知（无独立复核）';
  return `${reviews.passed}/${reviews.total}（${Math.round((reviews.rate || 0) * 100)}%）`;
}

const ARTIFACT_STATUS_TEXT = {
  same: '一致',
  different: '内容不同',
  partial: '仅部分运行有',
  unknown: '哈希未知',
};
const FAMILY_REASON_TEXT = {
  thread: '同话题',
  branch: '同分支族',
  prompt: '同提示词',
  workflow: '同模板版本',
};

// eslint-disable-next-line complexity -- 人类可读矩阵输出按运行/对齐/产物/结论/同题族逐项展开。
function printMatrixHuman(matrix) {
  console.log(`对比 ${matrix.ids.join(' ↔ ')}（最多 ${matrix.limits.maxRuns} 条）`);
  console.log('\n运行矩阵：');
  for (const run of matrix.runs) {
    const state = `${run.state || '?'}${run.outcome ? ` (${run.outcome})` : ''}`;
    const title = maskReportText(run.title || '', { max: 60 });
    console.log(`  ${run.id}  ${state}  ${run.mode || ''}  ${title}`);
    console.log(
      `    耗时 ${durationText(run.durationMs)} · 步骤 ${run.steps.total}（完成 ${run.steps.completed} / 失败 ${run.steps.failed + run.steps.timedOut}）· 任务 ${run.tasks.available ? `${run.tasks.completed}/${run.tasks.total}` : '未知'}`,
    );
    const failureParts = Object.entries(run.failures.counts)
      .filter(([, count]) => count > 0)
      .map(([code, count]) => `${code} ${count}`);
    console.log(
      `    失败 ${run.failures.total}${failureParts.length ? `（${failureParts.join(' · ')}）` : ''} · 质量 ${run.quality.verdict || '未知'} · 复核通过率 ${reviewText(run.reviews)}`,
    );
    console.log(
      `    Token ${measureNoteText(run.tokens)} · 费用 ${costText(run.cost)} · 复核问题 ${run.findings.total} 条`,
    );
  }

  console.log('\n按任务/步骤对齐：');
  if (!matrix.alignment.rows.length) console.log('  （没有任务/步骤记录）');
  for (const row of matrix.alignment.rows) {
    const cells = row.cells
      .map((cell) => {
        if (!cell.present) return `${cell.runId}: 缺失`;
        const review = cell.review
          ? ` / 复核 ${cell.review.status}${cell.review.independenceOk ? '' : '（非独立）'}`
          : '';
        return `${cell.runId}: ${cell.harness || '?'} · ${cell.state || '?'} · 第 ${cell.attempt} 次 · ${durationText(cell.durationMs)}${review}`;
      })
      .join(' | ');
    console.log(`  ${maskReportText(row.title || row.key, { max: 60 })}（${cells}）`);
  }
  if (matrix.alignment.truncated) console.log('  （任务行过多，已截断）');

  console.log('\n产物清单差异（只看路径与哈希，不读文件内容）：');
  if (!matrix.artifacts.items.length) console.log('  （没有产物记录）');
  for (const item of matrix.artifacts.items) {
    const missing = item.missingRunIds.length ? `，缺失：${item.missingRunIds.join(', ')}` : '';
    console.log(`  ${item.path}  [${ARTIFACT_STATUS_TEXT[item.status] || item.status}${missing}]`);
  }
  if (matrix.artifacts.truncated) console.log('  （产物条目过多，已截断）');

  console.log('\n结论差异：');
  for (const diff of matrix.conclusion.diffs) {
    console.log(
      `  ${diff.fromId} → ${diff.toId}：新增 ${diff.added} 行，删除 ${diff.removed} 行${diff.equal ? '（一致）' : ''}${diff.truncated ? '（已截断）' : ''}`,
    );
    const changed = diff.lines.filter((line) => line.op !== '=').slice(0, 20);
    for (const line of changed) console.log(`    ${line.op} ${maskReportText(line.text, { max: 120 })}`);
    if (changed.length < diff.lines.filter((line) => line.op !== '=').length) {
      console.log('    …（只显示前 20 条变更行）');
    }
  }
  if (matrix.conclusion.truncated) console.log('  （结论差异过长，已截断）');

  console.log('\n同题族推荐：');
  let anyFamily = false;
  for (const family of matrix.families) {
    for (const candidate of family.candidates) {
      anyFamily = true;
      const reasons = candidate.reasons.map((reason) => FAMILY_REASON_TEXT[reason] || reason).join('/');
      console.log(
        `  ${family.runId} → ${candidate.id}  ${maskReportText(candidate.title || '', { max: 60 })}  [${reasons}] · ${candidate.state || '?'}${candidate.outcome ? ` (${candidate.outcome})` : ''}`,
      );
    }
  }
  if (!anyFamily) console.log('  （没有发现同题族运行）');
  if (matrix.truncated) console.log('\n提示：响应内容有截断标记，完整结果可用 --json 查看。');
}

function compareMatrixAction(core, flags, rest, idsFlag, matrixFlag) {
  let parsed;
  if (idsFlag) {
    parsed = parseCompareIds(idsFlag);
  } else {
    const positional = rest.slice(1);
    if (!positional.length) {
      fail(
        '用法：icolink runs compare --ids <runA,runB[,runC[,runD]]> [--json] | <runIdA> <runIdB> [--matrix] [--json]',
      );
      return;
    }
    parsed = parseCompareIds(positional.join(','));
  }
  if (!parsed.ok) {
    fail(parsed.error.message);
    return;
  }
  const runs = [];
  for (const id of parsed.ids) {
    const run = readSanitizedRun(core.store, id);
    if (!run) {
      fail(`找不到这次运行：${id}`);
      return;
    }
    runs.push(run);
  }
  const history = historyOf(core) || {};
  const candidates = Array.isArray(history.runs) && history.runs.length ? history.runs : runs;
  const artifactHashes = Object.fromEntries(runs.map((run) => [run.id, artifactHashesForCore(core, run)]));
  const matrix = buildCompareMatrix(runs, {
    candidates,
    artifactHashes,
    roots: core.config?.settings?.workspaceRoots || [],
  });
  if (flags.json) {
    console.log(JSON.stringify(matrix, null, 2));
    return;
  }
  void matrixFlag;
  printMatrixHuman(matrix);
}

function compareAction(core, flags, rest) {
  const idsFlag = stringFlag(flags, 'ids').trim();
  const matrixFlag = flags.matrix === true || flags.matrix === 'true' || flags.matrix === '1';
  if (idsFlag || matrixFlag) {
    compareMatrixAction(core, flags, rest, idsFlag, matrixFlag);
    return;
  }
  const leftId = rest[1] || '';
  const rightId = rest[2] || '';
  if (!RUN_ID_RE.test(leftId) || !RUN_ID_RE.test(rightId)) {
    fail('用法：icolink runs compare <runIdA> <runIdB> [--json]');
    return;
  }
  const left = readSanitizedRun(core.store, leftId);
  const right = readSanitizedRun(core.store, rightId);
  if (!left) {
    fail(`找不到这次运行：${leftId}`);
    return;
  }
  if (!right) {
    fail(`找不到要对比的运行：${rightId}`);
    return;
  }
  const result = compareRuns(left, right);
  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`对比 ${leftId} ↔ ${rightId}`);
  console.log(`状态：${result.status.left.state} / ${result.status.right.state}`);
  console.log(
    `结论差异：新增 ${result.conclusion.added} 行，删除 ${result.conclusion.removed} 行${result.conclusion.equal ? '（一致）' : ''}`,
  );
  console.log(`耗时差异：${result.duration.deltaMs == null ? '未知' : `${result.duration.deltaMs} ms`}`);
  console.log(
    `Token：${measureNoteText(result.tokens.left)} → ${measureNoteText(result.tokens.right)}（差值 ${compareDeltaText(
      result.tokens.delta,
      result.tokens.deltaSource,
      'tokens',
    )}）`,
  );
  console.log(
    `费用：${costText(result.cost.left)} → ${costText(result.cost.right)}（差值 ${compareDeltaText(
      result.cost.delta,
      result.cost.deltaSource,
      'cost',
    )}）`,
  );
}

export async function commandRuns(argv, { parseArgs }) {
  const { flags, rest } = parseArgs(argv);
  const action = rest[0] || 'list';
  const core = createCore({ autoPruneAudit: false });
  if (action === 'list') return listAction(core, flags);
  if (action === 'show') return showAction(core, flags, rest);
  if (action === 'compare') return compareAction(core, flags, rest);
  fail(`未知子命令：${action}（可用：list / show / compare）`);
}
