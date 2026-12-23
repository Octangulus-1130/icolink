/**
 * `commandWorkflows` 子命令（Batch 3e）。
 *
 * 八个动作各一个函数；顶层只做分发。公共的「失败就 exitCode=1」与
 * 「当前可用的 Harness 名单」各抽一次，避免每个动作抄一遍。
 */

import fs from 'node:fs';
import process from 'node:process';
import { createCore } from '../../src/core.js';
import { launchWorkflow, simulateWorkflowRun } from '../../src/workflows/launch.js';
import { compareRunDeliverables } from '../../src/workflows/deliverables.js';
import { waitForRun } from '../wait-run.js';
import { withWrite } from './lease.js';

/** 会写模板库或运行记录的动作；其余（list / show / export / test）只读。 */
const WRITE_ACTIONS = new Set(['save', 'import', 'copy', 'rm', 'run', 'trial']);

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

function harnessIdsOf(core) {
  return core.config.mergeHarnesses().map(({ merged }) => merged.id);
}

function listAction(core) {
  const list = core.workflows.list();
  if (!list.length) {
    console.log('还没有工作流模板。可以先用一次运行跑通流程，再在界面里「保存为模板」。');
    return;
  }
  for (const item of list) {
    console.log(`${item.id}  ${item.name}  · v${item.version} · ${item.tasks} 个节点 · ${item.mode}`);
  }
}

function showAction(core, rest) {
  const template = core.workflows.get(rest[1]);
  if (!template) {
    fail(`找不到模板 ${rest[1] || '(未指定 id)'}。`);
    return;
  }
  console.log(JSON.stringify(template, null, 2));
}

// 与界面/HTTP 的同一条路径：读原始记录，任务描述不被 publicGraph 截断。
function saveAction(core, flags, rest) {
  const runId = rest[1];
  const run = core.store.get(runId);
  if (!run) {
    fail(`找不到这次运行：${runId || '(未指定)'}`);
    return;
  }
  const raw = core.store.storage?.readRun?.(runId) || run;
  // 与 HTTP 同一条路径：模板跑出来的运行带着设计图，优先用它，
  // 否则验证/条件/文件节点会被抹成普通任务。
  const design = raw?.design;
  const graph = design && Array.isArray(design.tasks) && design.tasks.length ? design : raw?.graph;
  if (!graph || !Array.isArray(graph.tasks) || !graph.tasks.length) {
    fail('这次运行没有任务图，无法保存为模板（广播/接力模式没有图）。');
    return;
  }
  const result = core.workflows.create(
    {
      name: typeof flags.name === 'string' && flags.name.trim() ? flags.name : `运行 ${runId} 的流程`,
      description: String(run.prompt || '').slice(0, 200),
      defaults: {
        harnesses: run.harnessIds,
        mode: run.mode === 'resume' ? 'lead' : run.mode,
        rounds: run.rounds,
        synthesize: run.synthesize,
        timeoutSec: run.timeoutMs ? Math.round(run.timeoutMs / 1000) : 0,
        budget: run.budget ? { policy: run.budget.policy, limits: run.budget.limits } : null,
      },
      promptTemplate: String(run.prompt || ''),
      graph: { tasks: graph.tasks },
    },
    { harnessIds: harnessIdsOf(core) },
  );
  if (!result.ok) {
    fail(result.error);
    return;
  }
  console.log(`已保存为 ${result.workflow.id} · ${result.workflow.name}`);
  console.log(`用 icolink workflows run ${result.workflow.id} 重跑`);
}

function exportAction(core, flags, rest) {
  const result = core.workflows.exportOne(rest[1]);
  if (!result.ok) {
    fail(result.error);
    return;
  }
  const body = JSON.stringify(result.document, null, 2);
  if (typeof flags.out === 'string' && flags.out) {
    fs.writeFileSync(flags.out, body, 'utf8');
    console.log(`已导出到 ${flags.out}`);
    return;
  }
  console.log(body);
}

function importAction(core, rest) {
  const file = rest[1];
  if (!file) {
    fail('用法：icolink workflows import <文件>');
    return;
  }
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    fail(`读取失败：${error?.message || error}`);
    return;
  }
  const result = core.workflows.importOne(raw, { harnessIds: harnessIdsOf(core) });
  if (!result.ok) {
    fail(result.error);
    return;
  }
  console.log(
    `已导入 ${result.workflow.id} · ${result.workflow.name}${result.renamed ? '（id 冲突，已另起）' : ''}`,
  );
}

function copyOrRemoveAction(core, action, rest) {
  const id = rest[1];
  if (!id) {
    fail(`用法：icolink workflows ${action} <id>`);
    return;
  }
  const result =
    action === 'copy'
      ? core.workflows.copy(id, { harnessIds: harnessIdsOf(core) })
      : core.workflows.remove(id);
  if (!result.ok) {
    fail(result.error);
    return;
  }
  console.log(
    action === 'copy' ? `已复制为 ${result.workflow.id} · ${result.workflow.name}` : `已删除 ${id}`,
  );
}

/** `--params` 必须是 JSON；解析失败按参数错处理，不猜用户想传什么。 */
function paramsOf(flags) {
  if (flags.params === undefined) return {};
  try {
    return JSON.parse(String(flags.params));
  } catch {
    fail('--params 需要一段 JSON，例如 --params \'{"target":"登录模块"}\'');
    return null;
  }
}

async function testAction(core, flags, rest) {
  const template = core.workflows.get(rest[1]);
  if (!template) {
    fail(`找不到模板 ${rest[1] || '(未指定 id)'}。`);
    return;
  }
  const params = paramsOf(flags);
  if (params === null) return;
  const result = await simulateWorkflowRun(core, template, { params });
  if (!result.ok) {
    fail(`模拟测试失败：${(result.problems || []).join('；') || result.code || '未知原因'}`);
    return;
  }
  console.log(
    `模拟测试通过（只验证任务图，未启动真实 Harness）：${result.workflowName} v${result.workflowVersion}`,
  );
  for (const task of result.tasks) {
    const mark = task.skipped ? '跳过' : task.status;
    console.log(`  ${task.id} [${mark}] ${task.title}${task.error ? ` · ${task.error}` : ''}`);
  }
  const deliverables = result.deliverables || {};
  console.log(
    `  交付物：${deliverables.satisfiedCount || 0}/${deliverables.expectedCount || 0}` +
      (deliverables.missing?.length ? ` · 缺失：${deliverables.missing.join('、')}` : ''),
  );
}

async function trialAction(core, flags, rest) {
  const template = core.workflows.get(rest[1]);
  if (!template) {
    fail(`找不到模板 ${rest[1] || '(未指定 id)'}。`);
    return;
  }
  const params = paramsOf(flags);
  if (params === null) return;
  await core.config.listHarnessesAsync().catch(() => {});
  const body = { params };
  if (typeof flags.cwd === 'string' && flags.cwd) body.cwd = flags.cwd;
  if (typeof flags.with === 'string' && flags.with) {
    body.harnesses = String(flags.with)
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  let run;
  try {
    ({ run } = await launchWorkflow(core, template, body, { trial: true }));
  } catch (error) {
    fail(`试运行无法启动：${error?.message || error}`);
    return;
  }
  console.log(`  试运行 ${run.id} · trial · 模板 ${template.id} v${template.version}`);
  const final = await waitForRun(core, run.id);
  console.log(`  状态 ${final.state}（试运行，不计入正式统计）`);
  const raw = core.store.get(run.id) || final;
  const deliverables = compareRunDeliverables(raw);
  console.log(
    `  交付物：${deliverables.satisfiedCount}/${deliverables.expectedCount}` +
      (deliverables.missing.length ? ` · 缺失：${deliverables.missing.join('、')}` : ''),
  );
  core.store.persist();
}

async function runAction(core, flags, rest) {
  const template = core.workflows.get(rest[1]);
  if (!template) {
    fail(`找不到模板 ${rest[1] || '(未指定 id)'}。`);
    return;
  }
  const params = paramsOf(flags);
  if (params === null) return;
  await core.config.listHarnessesAsync().catch(() => {});
  // 与 HTTP/触发器共用 launchWorkflow：保留模板/参数/项目/cwd/Harness/预算
  // 校验，并写入 workflowId/名称/版本/指纹/模板快照等 C-03 溯源字段。
  const body = { params };
  if (typeof flags.cwd === 'string' && flags.cwd) body.cwd = flags.cwd;
  if (typeof flags.with === 'string' && flags.with) {
    body.harnesses = String(flags.with)
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  let run;
  try {
    ({ run } = await launchWorkflow(core, template, body));
  } catch (error) {
    fail(error?.message || String(error));
    return;
  }
  console.log(`  运行 ${run.id} · ${run.mode} · 模板 ${template.id} v${template.version}`);
  const final = await waitForRun(core, run.id);
  console.log('');
  console.log(
    `  状态 ${final.state}${final.outcome ? ` (${final.outcome})` : ''}${final.note ? ` · ${final.note}` : ''}`,
  );
  for (const step of final.steps) {
    console.log('');
    console.log(`--- ${step.name} · ${step.state}${step.error ? ` · ${step.error}` : ''} ---`);
    console.log(String(step.output || '（无输出）').slice(0, 20000));
  }
  core.store.persist();
}

export async function commandWorkflows(argv, { parseArgs }) {
  const { flags, rest } = parseArgs(argv);
  const action = rest[0] || 'list';
  const core = createCore();
  const run = () => dispatch(core, action, flags, rest);
  // 写动作统一持租约：删除/导入/复制模板与按模板起跑都会改数据目录。
  if (WRITE_ACTIONS.has(action)) return withWrite(core, 'CLI 工作流', run);
  return run();
}

function dispatch(core, action, flags, rest) {
  if (action === 'list') return listAction(core);
  if (action === 'show') return showAction(core, rest);
  if (action === 'save') return saveAction(core, flags, rest);
  if (action === 'export') return exportAction(core, flags, rest);
  if (action === 'import') return importAction(core, rest);
  if (action === 'copy' || action === 'rm') return copyOrRemoveAction(core, action, rest);
  if (action === 'test') return testAction(core, flags, rest);
  if (action === 'trial') return trialAction(core, flags, rest);
  if (action === 'run') return runAction(core, flags, rest);

  fail(
    `未知子命令：${action}（可用：list / show / save / run / trial / test / export / import / copy / rm）`,
  );
}
