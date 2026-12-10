/** 运行记录与事件的上限：Store 与清洗层共用，避免两套数字漂移。 */
export const MAX_EVENTS = 200;

/**
 * 单步输出上限，内存与落盘共用同一个数。
 *
 * 以前是内存 2 MB、落盘 6000 字符，读盘得到的记录会被静默截断；现在两边
 * 对齐，总量仍由 MAX_STORE_BYTES 与保留策略约束。
 */
export const MAX_STEP_OUTPUT = 2_000_000;
