/* icolink · 下游任务的上下文组装
   把上游任务的产出拼成下游任务的上下文（O-201 第 8 条「任务输出引用」）。

   只带**直接依赖**，不递归展开：一个任务的直接前置通常就是它需要的全部输入，
   递归展开会把同一份内容重复塞进多个下游的 prompt 里，既费 token 又容易让
   执行者误以为「这些也是我要产出的」。上游只写文件没写摘要时，把文件路径给出来
   ——执行者能自己去读。 */

import { buildTaskContext, resolveContextBudget } from '../context-budget.js';

/**
 * @param {object} params
 * @param {{get:(id:string)=>object|null}} params.graph  任务图
 * @param {object} params.task                            下游任务
 * @param {object|null} params.harness                    执行者（决定上下文预算）
 * @param {object} params.settings                        全局设置
 * @returns {{text: string, stats: object|null}}
 */
export function dependencyContext({ graph, task, harness = null, settings }) {
  const upstream = [];
  for (const depId of task.dependencies) {
    const up = graph.get(depId);
    if (!up || up.status !== 'COMPLETED') continue;
    upstream.push({
      id: up.id,
      title: up.title,
      output: up.output,
      artifacts: up.artifacts || [],
    });
  }
  if (!upstream.length) return { text: '', stats: null };

  // 每个 Harness 一份预算（第 10 条）：能声明就用它自己的，否则用全局，
  // 再否则用默认——并把这个「是默认不是实测」的事实一起带出去。
  const budget = resolveContextBudget({ harness, settings });
  const built = buildTaskContext({
    task,
    upstream,
    budgetChars: budget.chars,
    // 引用优先给第一个产物：一段上游产出通常就是一份文件，列四五个路径
    // 反而让执行者不知道该读哪个。
    refOf: (item) => (item.artifacts?.[0] ? item.artifacts[0] : ''),
  });
  if (!built.text) return { text: '', stats: { ...built.stats, budgetSource: budget.source } };
  const text = [
    '',
    '',
    `可用作输入的上游成果（按 ${budget.chars} 字预算整理；被压缩的部分请按标注路径读取原文）：`,
    built.text,
  ].join('\n');
  return { text, stats: { ...built.stats, budgetSource: budget.source } };
}
