/**
 * 阶段 4C：本地评测实验室（纯函数 + 离线数据，不调用模型/真实 Harness）。
 */

export {
  EVAL_CATEGORIES,
  EVAL_LIMITS,
  EVAL_POLICY_VERSION,
  EVAL_TASK_SET_VERSION,
  REVIEW_EXPECTATIONS,
  getEvalTaskSet,
  listEvalTasks,
} from './tasks.js';
export { normalizeTaskSet, normalizeDataset, EVAL_MODES } from './validate.js';
export { summarizeRecords } from './metrics.js';
export { buildComparison, buildRecommendations } from './compare.js';
export { EVAL_REPORT_SCHEMA, buildEvalReport } from './report.js';
export { renderEvalReportText } from './summary.js';
export { canonicalStringify, sha256Hex } from './hash.js';
