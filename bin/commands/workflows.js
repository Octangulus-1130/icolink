/**
 * `commandWorkflows` 子命令（Batch 3e）。
 */

import fs from 'node:fs';
import process from 'node:process';
import { createCore } from '../../src/core.js';
import { renderTemplate } from '../../src/workflows/schema.js';
import { reportRun } from '../report-run.js';
import { waitForRun } from '../wait-run.js';

export async function commandWorkflows(argv, { parseArgs }) {
  const { flags, rest } = parseArgs(argv);
  const action = rest[0] || 'list';
  const core = createCore();

  if (action === 'list') {
    const list = core.workflows.list();
    if (!list.length) {
      console.log('还没有工作流模板。可以先用一次运行跑通流程，再在界面里「保存为模板」。');
      return;
    }
    for (const item of list) {
      console.log(`${item.id}  ${item.name}  · v${item.version} · ${item.tasks} 个节点 · ${item.mode}`);
    }
    return;
  }

  if (action === 'show') {
    const template = core.workflows.get(rest[1]);
    if (!template) {
      console.error(`找不到模板 ${rest[1] || '(未指定 id)'}。`);
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify(template, null, 2));
    return;
  }

  if (action === 'save') {
    // 与界面/HTTP 的同一条路径：读原始记录，任务描述不被 publicGraph 截断。
    const runId = rest[1];
    const run = core.store.get(runId);
    if (!run) {
      console.error(`找不到这次运行：${runId || '(未指定)'}`);
      process.exitCode = 1;
      return;
    }
    const raw = core.store.storage?.readRun?.(runId) || run;
    // 与 HTTP 同一条路径：模板跑出来的运行带着设计图，优先用它，
    // 否则验证/条件/文件节点会被抹成普通任务。
    const design = raw?.design;
    const graph = design && Array.isArray(design.tasks) && design.tasks.length ? design : raw?.graph;
    if (!graph || !Array.isArray(graph.tasks) || !graph.tasks.length) {
      console.error('这次运行没有任务图，无法保存为模板（广播/接力模式没有图）。');
      process.exitCode = 1;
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
      { harnessIds: core.config.mergeHarnesses().map(({ merged }) => merged.id) },
    );
    if (!result.ok) {
      console.error(result.error);
      process.exitCode = 1;
      return;
    }
    console.log(`已保存为 ${result.workflow.id} · ${result.workflow.name}`);
    console.log(`用 icolink workflows run ${result.workflow.id} 重跑`);
    return;
  }

  if (action === 'export') {
    const result = core.workflows.exportOne(rest[1]);
    if (!result.ok) {
      console.error(result.error);
      process.exitCode = 1;
      return;
    }
    const body = JSON.stringify(result.document, null, 2);
    if (typeof flags.out === 'string' && flags.out) {
      fs.writeFileSync(flags.out, body, 'utf8');
      console.log(`已导出到 ${flags.out}`);
      return;
    }
    console.log(body);
    return;
  }

  if (action === 'import') {
    const file = rest[1];
    if (!file) {
      console.error('用法：icolink workflows import <文件>');
      process.exitCode = 1;
      return;
    }
    let raw = null;
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      console.error(`读取失败：${error?.message || error}`);
      process.exitCode = 1;
      return;
    }
    const result = core.workflows.importOne(raw, {
      harnessIds: core.config.mergeHarnesses().map(({ merged }) => merged.id),
    });
    if (!result.ok) {
      console.error(result.error);
      process.exitCode = 1;
      return;
    }
    console.log(
      `已导入 ${result.workflow.id} · ${result.workflow.name}${result.renamed ? '（id 冲突，已另起）' : ''}`,
    );
    return;
  }

  if (action === 'copy' || action === 'rm') {
    const id = rest[1];
    if (!id) {
      console.error(`用法：icolink workflows ${action} <id>`);
      process.exitCode = 1;
      return;
    }
    const result =
      action === 'copy'
        ? core.workflows.copy(id, { harnessIds: core.config.mergeHarnesses().map(({ merged }) => merged.id) })
        : core.workflows.remove(id);
    if (!result.ok) {
      console.error(result.error);
      process.exitCode = 1;
      return;
    }
    console.log(
      action === 'copy' ? `已复制为 ${result.workflow.id} · ${result.workflow.name}` : `已删除 ${id}`,
    );
    return;
  }

  if (action === 'run') {
    const template = core.workflows.get(rest[1]);
    if (!template) {
      console.error(`找不到模板 ${rest[1] || '(未指定 id)'}。`);
      process.exitCode = 1;
      return;
    }
    let params = {};
    if (flags.params !== undefined) {
      try {
        params = JSON.parse(String(flags.params));
      } catch {
        console.error('--params 需要一段 JSON，例如 --params \'{"target":"登录模块"}\'');
        process.exitCode = 1;
        return;
      }
    }
    const rendered = renderTemplate(template, params, {
      // 子工作流在渲染阶段展开，模板库是唯一事实来源：CLI 也得给 resolve，
      // 否则「引用了存在的模板」会被当成「模板已删除」，命令直接失败。
      resolve: (id) => core.workflows.get(id),
    });
    if (!rendered.ok) {
      console.error(
        rendered.stage === 'expand'
          ? `子工作流无法展开：${rendered.problems.join('；')}`
          : `参数不合法：${rendered.problems.join('；')}`,
      );
      process.exitCode = 1;
      return;
    }
    const harnessIds =
      typeof flags.with === 'string' && flags.with
        ? String(flags.with)
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean)
        : rendered.harnessIds;
    if (!harnessIds.length) {
      console.error('这个模板没有默认 Harness，请用 --with 指定');
      process.exitCode = 1;
      return;
    }
    const run = await core.orchestrator.start({
      prompt: rendered.prompt,
      harnessIds,
      mode: rendered.mode,
      cwd: typeof flags.cwd === 'string' ? flags.cwd : undefined,
      rounds: rendered.rounds,
      synthesize: rendered.synthesize,
      timeoutMs: rendered.timeoutMs,
      budget: rendered.budget,
      graph: rendered.graph,
    });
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
    return;
  }

  console.error(`未知子命令：${action}（可用：list / show / save / run / export / import / copy / rm）`);
  process.exitCode = 1;
}

/**
 * 等到运行结束（或预算挂起）再返回。
 *
 * 提交完就退出会把「进程还活着」当成「任务还在跑」：预算等授权时等的是一个
 * 没有句柄的 Promise，进程会直接结束，运行留在 RUNNING，下次启动被当孤儿收掉。
 */
