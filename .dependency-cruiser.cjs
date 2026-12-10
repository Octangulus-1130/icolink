/**
 * Batch 0：先把模块循环依赖变成可见报告。
 *
 * 当前基线没有循环依赖，所以直接用 error：新增一个环就会让 deps:check
 * 失败。真有存量环时才需要临时降级，不能为了“好过”把门禁关掉。
 */
module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      comment: '模块之间不允许循环依赖；出现环说明边界反了。',
      severity: 'error',
      from: {},
      to: { circular: true },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: {
      path: '^(node_modules|e2e/shots|docs|zz|zz2|zz-etest)',
    },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default'],
    },
  },
};
