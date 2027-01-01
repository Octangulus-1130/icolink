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
import { parseRunListQuery, filterAndPageRuns } from '../../src/history-search.js';
import { compareRuns } from '../../src/run-compare.js';
import { projectOwnerForCwd } from '../../src/projects.js';
import { maskReportText } from '../../src/path-redact.js';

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

function compareAction(core, flags, rest) {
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
