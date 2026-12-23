/**
 * 交付物对比（C-02）。
 *
 * 对比「模板声明的预期交付物（expectedDeliverables）+ 节点声明的产出
 * （expectedOutput）」与「这次模拟/试运行实际生成的产物」。只做纯数据比较，
 * 不读盘、不启动进程；缺失项明确列出，不用「看起来差不多」糊弄过去。
 */

export const DELIVERABLE_LIMITS = Object.freeze({
  maxExpected: 32,
  maxItemChars: 200,
});

const ARTIFACT_LIMITS = Object.freeze({
  maxArtifacts: 32,
  maxChars: 300,
});

/** 产物路径比较：统一斜杠与大小写；非路径的文本交付物也按同样方式逐字比较。 */
export function normalizeDeliverable(value) {
  return String(value ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .toLowerCase();
}

export function deliverableList(raw, { maxItems, maxChars } = {}) {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  const itemLimit = maxItems || DELIVERABLE_LIMITS.maxExpected;
  const charLimit = maxChars || DELIVERABLE_LIMITS.maxItemChars;
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const one = item.trim().slice(0, charLimit);
    if (!one) continue;
    const key = normalizeDeliverable(one);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(one);
    if (out.length >= itemLimit) break;
  }
  return out;
}

function includesDeliverable(list, wanted) {
  const key = normalizeDeliverable(wanted);
  return list.some((item) => normalizeDeliverable(item) === key);
}

function taskDeliverables(task, index) {
  const source = task && typeof task === 'object' ? task : {};
  const expected = deliverableList(source.expectedOutput);
  const actual = deliverableList(source.artifacts, {
    maxItems: ARTIFACT_LIMITS.maxArtifacts,
    maxChars: ARTIFACT_LIMITS.maxChars,
  });
  const satisfied = expected.filter((item) => includesDeliverable(actual, item));
  const missing = expected.filter((item) => !includesDeliverable(actual, item));
  return {
    taskId: String(source.id ?? `task-${index + 1}`).slice(0, 40),
    title: typeof source.title === 'string' ? source.title.slice(0, 80) : '',
    status: typeof source.status === 'string' ? source.status.slice(0, 20) : '',
    skipped: source.skipped === true,
    expected,
    actual,
    satisfied,
    missing,
    complete: missing.length === 0,
  };
}

/**
 * @param {object} input
 * @param {string[]} [input.expectedDeliverables] 模板级预期交付物
 * @param {object[]} [input.tasks] 任务列表（含 expectedOutput 与 artifacts/artifacts）
 */
export function compareDeliverables({ expectedDeliverables = [], tasks = [] } = {}) {
  const taskList = Array.isArray(tasks) ? tasks : [];
  const templateExpected = deliverableList(expectedDeliverables);
  const byTask = taskList.map((task, index) => taskDeliverables(task, index));
  const expectedAll = deliverableList([...templateExpected, ...byTask.flatMap((item) => item.expected)]);
  const actual = [];
  const seen = new Set();
  for (const task of taskList) {
    const list = deliverableList(task?.artifacts, {
      maxItems: ARTIFACT_LIMITS.maxArtifacts,
      maxChars: ARTIFACT_LIMITS.maxChars,
    });
    for (const item of list) {
      const key = normalizeDeliverable(item);
      if (seen.has(key)) continue;
      seen.add(key);
      actual.push(item);
      if (actual.length >= ARTIFACT_LIMITS.maxArtifacts * 2) break;
    }
  }
  const satisfied = expectedAll.filter((item) => includesDeliverable(actual, item));
  const missing = expectedAll.filter((item) => !includesDeliverable(actual, item));
  const extra = actual.filter((item) => !includesDeliverable(expectedAll, item));
  return {
    expected: expectedAll,
    templateExpected,
    actual,
    satisfied,
    missing,
    extra,
    expectedCount: expectedAll.length,
    satisfiedCount: satisfied.length,
    missingCount: missing.length,
    complete: missing.length === 0,
    allExpectedMet: missing.length === 0 && expectedAll.length > 0,
    byTask,
  };
}

/** 对一条已存在的运行记录（真实试运行）做交付物对比。 */
export function compareRunDeliverables(run) {
  const tasks = Array.isArray(run?.graph?.tasks) ? run.graph.tasks : [];
  const expectedDeliverables = Array.isArray(run?.workflowSnapshot?.expectedDeliverables)
    ? run.workflowSnapshot.expectedDeliverables
    : [];
  return compareDeliverables({ expectedDeliverables, tasks });
}
