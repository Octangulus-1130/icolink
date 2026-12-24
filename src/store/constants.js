/** 运行记录与事件的上限：Store 与清洗层共用，避免两套数字漂移。 */
export const MAX_EVENTS = 200;

/**
 * 单步输出上限，内存与落盘共用同一个数。
 *
 * 以前是内存 2 MB、落盘 6000 字符，读盘得到的记录会被静默截断；现在两边
 * 对齐，总量仍由 MAX_STORE_BYTES 与保留策略约束。
 */
export const MAX_STEP_OUTPUT = 2_000_000;

/**
 * 脱敏后、展示过滤前原文（raw）与 stderr 的落盘上限。
 *
 * 原始输出单独写在 `runs/raw/<runId>/<stepId>.json`，不进入运行记录与公开快照；
 * 两个字段各自有界，整个 sidecar 再有读取硬上限，避免旧文件或损坏文件把内存打满。
 */
export const MAX_STEP_RAW = 500_000;
export const MAX_STEP_STDERR = 200_000;
export const MAX_RAW_SIDECAR_BYTES = 4 * 1024 * 1024;

export const STEP_RAW_META_KEYS = Object.freeze([
  'filteredLines',
  'filteredChars',
  'droppedAnswer',
  'dropReason',
  'diagnosticsTruncated',
  'parserUnknownEvents',
  'parserNonJsonLines',
  'rawSaved',
  'rawTruncated',
  'stderrSaved',
  'stderrTruncated',
  // P2-5：单步输出超过展示软上限后的截断与溢出落盘元数据。
  'outputLimitChars',
  'outputSpilledChars',
  'outputSpillSaved',
  'outputSpillTruncated',
]);
