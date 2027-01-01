/**
 * 阶段 4C：可复现基准报告引擎（纯函数，不读盘、不联网、不调用模型）。
 *
 * 输入：评测任务集（默认内置固化任务集）+ 离线结果数据集（fixture 或结果数组）。
 * 输出：有界脱敏 JSON 报告；包含 taskSetVersion / policyVersion / inputDigest /
 * generatedAt / contentHash / synthetic 标记；只读且不修改任何权重/模板/设置。
 */

import { EVAL_CATEGORIES, EVAL_LIMITS, EVAL_POLICY_VERSION, getEvalTaskSet } from './tasks.js';
import { normalizeDataset, normalizeTaskSet } from './validate.js';
import { summarizeRecords } from './metrics.js';
import { buildComparison, buildRecommendations } from './compare.js';
import { canonicalStringify, sha256Hex } from './hash.js';

export const EVAL_REPORT_SCHEMA = 1;

function normalizeNow(value) {
  let ms = NaN;
  if (typeof value === 'number') ms = value;
  else if (typeof value === 'string') ms = Date.parse(value);
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) ms = Date.now();
  return ms;
}

function groupBy(records, keyOf) {
  const groups = new Map();
  for (const record of records) {
    const key = keyOf(record);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  }
  return [...groups.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([id, list]) => ({ id, summary: summarizeRecords(list) }));
}

function taskMetadata(task) {
  return {
    id: task.id,
    title: task.title,
    category: task.category,
    deliverable: task.deliverable,
    rubricCount: task.rubric.length,
    requiredCapabilities: [...task.requiredCapabilities],
    reviewExpectation: task.reviewExpectation,
  };
}

function buildNotes({ normalizedSet, normalizedData, summary, validation }) {
  const notes = [];
  const add = (text) => {
    if (notes.length < EVAL_LIMITS.maxNotes && !notes.includes(text)) notes.push(text);
  };
  add('只读离线报告：不调用模型、不访问网络、不写运行数据、不自动修改评分权重/模板/设置。');
  add(
    normalizedData.synthetic
      ? 'synthetic=true：本报告基于合成示例数据，不代表真实 Harness 或模型表现。'
      : 'synthetic=false：输入数据集声明为非合成数据。',
  );
  add('费用未知按未知展示，不编 0；费用未知时效率仅使用耗时。');
  add(
    `样本不足口径：任一对比臂少于 ${EVAL_LIMITS.minArmSamples} 条结果时保持 insufficient_data，不给增益/收缩结论。`,
  );
  add('运行正文、绝对路径、密钥与 raw 字段不会被读取或输出；所有条目与文本有界。');
  if (validation.recordsSkipped > 0 || validation.issues.length > 0 || normalizedSet.skipped > 0) {
    add(
      `输入校验：跳过 ${validation.recordsSkipped + normalizedSet.skipped} 条任务/结果，记录 ${validation.issues.length} 类问题，均按跳过或未知统计。`,
    );
  }
  if (summary.cost.legacyZeroCostRuns > 0) {
    add(
      `旧记录仅回报 Token 的 measured $0 费用 ${summary.cost.legacyZeroCostRuns} 条已按未知处理，不按 0 计。`,
    );
  }
  if (
    normalizedData.declaredTaskSetVersion &&
    normalizedData.declaredTaskSetVersion !== normalizedSet.taskSetVersion
  ) {
    add(
      `输入声明的任务集版本（${normalizedData.declaredTaskSetVersion}）与当前任务集版本（${normalizedSet.taskSetVersion}）不一致，已按 taskId 匹配并保留提示。`,
    );
  }
  return notes.slice(0, EVAL_LIMITS.maxNotes);
}

export function buildEvalReport(options = {}) {
  const taskSetInput = options.taskSet === undefined ? getEvalTaskSet() : options.taskSet;
  const nowMs = normalizeNow(options.now);
  const normalizedSet = normalizeTaskSet(taskSetInput);
  const normalizedData = normalizeDataset(options.dataset, normalizedSet);
  const results = normalizedData.results;

  const issueCounts = new Map();
  for (const item of [...normalizedSet.issues, ...normalizedData.issues]) {
    issueCounts.set(item.code, (issueCounts.get(item.code) || 0) + item.count);
  }
  const issues = [...issueCounts.entries()]
    .map(([code, count]) => ({ code, count }))
    .sort((a, b) => a.code.localeCompare(b.code));
  const validation = {
    ok:
      normalizedSet.skipped === 0 &&
      normalizedSet.issues.length === 0 &&
      normalizedData.skipped === 0 &&
      normalizedData.issues.length === 0 &&
      normalizedData.truncated === false,
    recordsTotal: normalizedData.rawCount,
    recordsAccepted: results.length,
    recordsSkipped: normalizedData.skipped,
    skippedCodes: normalizedData.skippedCodes,
    issues: issues.slice(0, EVAL_LIMITS.maxIssues),
    truncated: normalizedData.truncated,
    taskSetSkipped: normalizedSet.skipped,
    taskSetIssues: normalizedSet.issues,
    declaredTaskSetVersion: normalizedData.declaredTaskSetVersion,
  };

  const inputDigest = sha256Hex(
    canonicalStringify({
      taskSetVersion: normalizedSet.taskSetVersion,
      taskSet: normalizedSet.tasks,
      synthetic: normalizedData.synthetic,
      declaredTaskSetVersion: normalizedData.declaredTaskSetVersion,
      results,
      validation: {
        recordsTotal: normalizedData.rawCount,
        recordsSkipped: normalizedData.skipped,
        skippedCodes: normalizedData.skippedCodes,
        issues: validation.issues,
        taskSetIssues: normalizedSet.issues,
        taskSetSkipped: normalizedSet.skipped,
        truncated: normalizedData.truncated,
      },
    }),
  );

  const summary = summarizeRecords(results);
  const categoryCounts = new Map();
  for (const task of normalizedSet.tasks) {
    categoryCounts.set(task.category, (categoryCounts.get(task.category) || 0) + 1);
  }
  const taskSet = {
    version: normalizedSet.taskSetVersion,
    total: normalizedSet.tasks.length,
    categories: EVAL_CATEGORIES.map((category) => ({ category, count: categoryCounts.get(category) || 0 })),
    tasks: normalizedSet.tasks.map(taskMetadata),
  };

  const byTask = normalizedSet.tasks.map((task) => ({
    id: task.id,
    title: task.title,
    category: task.category,
    reviewExpectation: task.reviewExpectation,
    summary: summarizeRecords(results.filter((record) => record.taskId === task.id)),
  }));
  const taskIdsWithResults = new Set(results.map((record) => record.taskId));
  const coverage = {
    tasksTotal: normalizedSet.tasks.length,
    tasksWithResults: normalizedSet.tasks.filter((task) => taskIdsWithResults.has(task.id)).length,
    tasksWithoutResults: normalizedSet.tasks
      .filter((task) => !taskIdsWithResults.has(task.id))
      .map((task) => task.id)
      .slice(0, EVAL_LIMITS.maxTasks),
  };

  const byHarness = groupBy(results, (record) => record.harness);
  const byMode = groupBy(results, (record) => record.mode);

  const comparisons = {
    consensusVsSingle: buildComparison({
      name: 'consensusVsSingle',
      baselineLabel: 'single_model',
      treatmentLabel: 'consensus',
      tasks: normalizedSet.tasks,
      baselineRecords: results.filter((record) => record.mode === 'single_model'),
      treatmentRecords: results.filter((record) => record.mode === 'consensus'),
    }),
    scoringRoutingVsBaseline: buildComparison({
      name: 'scoringRoutingVsBaseline',
      baselineLabel: 'baseline',
      treatmentLabel: 'scored',
      tasks: normalizedSet.tasks,
      baselineRecords: results.filter((record) => record.routing === 'baseline'),
      treatmentRecords: results.filter((record) => record.routing === 'scored'),
    }),
  };

  const recommendations = buildRecommendations(comparisons);
  if (summary.cost.unknownRuns > 0 && recommendations.length < EVAL_LIMITS.maxRecommendations) {
    recommendations.push({
      code: 'cost_unknown_duration_only',
      comparison: 'cost',
      direction: 'unknown',
      reason: 'cost_unknown',
      quantified: null,
      summary: '存在费用未知记录（API 未返回计价）：费用不按 0 计，效率仅使用耗时。',
    });
  }

  const draft = {
    schema: EVAL_REPORT_SCHEMA,
    taskSetVersion: normalizedSet.taskSetVersion,
    policyVersion: EVAL_POLICY_VERSION,
    generatedAt: new Date(nowMs).toISOString(),
    synthetic: normalizedData.synthetic,
    readOnly: true,
    changesApplied: false,
    modelCalls: false,
    inputDigest,
    taskSet,
    summary,
    coverage,
    byTask,
    byHarness,
    byMode,
    comparisons,
    recommendations: recommendations.slice(0, EVAL_LIMITS.maxRecommendations),
    validation,
    notes: buildNotes({ normalizedSet, normalizedData, summary, validation }),
  };
  const { generatedAt: _generatedAt, ...hashable } = draft;
  const contentHash = sha256Hex(canonicalStringify(hashable));
  return { ...draft, contentHash };
}
