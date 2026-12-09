/**
 * 运行前预演（C04-1）。
 *
 * 「画了什么」与「跑起来会怎样」是两件事：条件节点不执行、复核节点由另一个
 * Harness 跑、某个执行者可能已经在设置里卸载。这里只做静态推导，不发请求，
 * 也不改变模板——它回答的是「如果现在点运行，会发生什么」。
 */

const EXECUTABLE_KINDS = new Set(['agent', 'verify', 'input', 'output']);

export function buildPreview({
  nodes = [], defaults = {}, harnesses = [], sandbox = null, maxConcurrent = 6,
} = {}) {
  const byId = new Map((Array.isArray(harnesses) ? harnesses : []).map((item) => [item.id, item]));
  const defaultHarness = Array.isArray(defaults.harnesses) && defaults.harnesses.length
    ? defaults.harnesses[0]
    : '';

  const tasks = (Array.isArray(nodes) ? nodes : []).map((node) => {
    const kind = node.kind || 'agent';
    const harness = node.assignedHarness || defaultHarness || '';
    const known = byId.get(harness);
    return {
      id: node.id || '',
      title: node.title || node.id || '',
      kind,
      executable: EXECUTABLE_KINDS.has(kind),
      conditional: kind === 'condition',
      reviewer: kind === 'verify',
      harness,
      // 没配置执行者时不算「缺失」：它会回落到默认值或由编排层选人。
      harnessAvailable: harness ? Boolean(known) && known.detected !== false : true,
      dependencies: Array.isArray(node.dependencies) ? [...node.dependencies] : [],
      // 子工作流在启动前展开，预演里只能标出「它引用了谁」。
      templateId: kind === 'subflow' ? String(node.templateId || '') : '',
      // 汇合策略：预演要能回答「下游到底在等几条分支」。
      join: kind === 'join'
        ? { mode: node.joinMode || 'all', count: Number(node.joinCount) || 0 }
        : null,
      when: node.condition || node.when || null,
      files: Array.isArray(node.files) ? node.files.length : 0,
    };
  });

  const executable = tasks.filter((task) => task.executable);
  const missing = [...new Set(
    executable.filter((task) => !task.harnessAvailable && task.harness).map((task) => task.harness),
  )];
  const limit = Math.max(1, Number(maxConcurrent) || 6);

  return {
    tasks,
    summary: {
      total: tasks.length,
      executable: executable.length,
      conditional: tasks.filter((task) => task.conditional).length,
      reviewers: tasks.filter((task) => task.reviewer).length,
      // 汇合节点不执行，但它改了「下游什么时候开始」；预演不写出来，
      // 用户会以为下游仍然等所有分支。
      joins: tasks.filter((task) => task.kind === 'join').length,
      missingHarness: missing,
      concurrency: Math.max(1, Math.min(limit, executable.length || 1)),
      sandbox: sandbox && sandbox.available
        ? {
          available: true,
          mode: sandbox.mode || '',
          mechanism: sandbox.mechanism || '',
          readScope: sandbox.readScope || 'restricted',
        }
        : {
          available: false, mode: sandbox?.mode || 'off', mechanism: '', readScope: '',
        },
      budget: defaults.budget || null,
      rounds: Number(defaults.rounds) || 0,
      mode: defaults.mode || '',
    },
  };
}
