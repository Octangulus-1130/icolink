/**
 * `commandWorkflows` 子命令（Batch 3e）。
 *
 * 八个动作各一个函数；顶层只做分发。公共的「失败就 exitCode=1」与
 * 「当前可用的 Harness 名单」各抽一次，避免每个动作抄一遍。
 */

import fs from 'node:fs';
import process from 'node:process';
import { createCore } from '../../src/core.js';
import { simulateWorkflowRun, previewWorkflowRun } from '../../src/workflows/launch.js';
import { compareRunDeliverables } from '../../src/workflows/deliverables.js';
import { createThreadWithPlan, runDraft } from '../../src/drafts/service.js';
import { normalizeTemplate } from '../../src/workflows/schema.js';
import { maskReportPath } from '../../src/path-redact.js';
import {
  compareWorkflowPayload,
  examplesPayload,
  listWorkflowsPayload,
  restoreWorkflowForCore,
  workflowHistoryPayload,
} from '../../src/routes/workflows.js';
import { waitForRun } from '../wait-run.js';
import { withWrite } from './lease.js';

/** 会写模板库或运行记录的动作；其余（list / show / export / test）只读。 */
const WRITE_ACTIONS = new Set(['save', 'import', 'copy', 'rm', 'run', 'trial', 'restore']);

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

function harnessIdsOf(core) {
  return core.config.mergeHarnesses().map(({ merged }) => merged.id);
}

function filterParams(flags) {
  const params = {};
  for (const name of ['query', 'q', 'domain', 'risk', 'tag', 'category']) {
    if (typeof flags[name] === 'string') params[name] = flags[name];
  }
  return params;
}

function listAction(core, flags) {
  let list;
  try {
    list = listWorkflowsPayload(core, filterParams(flags)).workflows;
  } catch (error) {
    fail(error?.message || String(error));
    return;
  }
  if (flags.json) {
    console.log(JSON.stringify({ workflows: list }, null, 2));
    return;
  }
  if (!list.length) {
    console.log('还没有匹配的工作流模板。可以先用一次运行跑通流程，再在界面里「保存为模板」。');
    return;
  }
  for (const item of list) {
    const tags = Array.isArray(item.tags) && item.tags.length ? ` · #${item.tags.join(' #')}` : '';
    console.log(`${item.id}  ${item.name}  · v${item.version} · ${item.tasks} 个节点 · ${item.mode}${tags}`);
  }
}

function examplesAction(core, flags) {
  let payload;
  try {
    payload = examplesPayload(filterParams(flags));
  } catch (error) {
    fail(error?.message || String(error));
    return;
  }
  if (flags.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  if (!payload.examples.length) {
    console.log('没有匹配的内置示例。');
    return;
  }
  for (const item of payload.examples) {
    console.log(
      `${item.id}  ${item.name}  · v${item.exampleVersion} · ${item.category || '未分类'} · ${item.domain || '—'} · 风险 ${item.riskLevel} · ${item.taskCount} 个节点${item.tags.length ? ` · #${item.tags.join(' #')}` : ''}`,
    );
  }
}

function historyAction(core, flags, rest) {
  const id = rest[1];
  if (!id) {
    fail('用法：icolink workflows history <id> [--json]');
    return;
  }
  let payload;
  try {
    payload = workflowHistoryPayload(core, id);
  } catch (error) {
    fail(error?.message || String(error));
    return;
  }
  if (flags.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  console.log(`${payload.workflowId} · 当前 v${payload.currentVersion}`);
  for (const entry of payload.versions) {
    const bits = [`v${entry.version}`, entry.updatedAt || entry.savedAt || entry.createdAt || ''];
    if (entry.source) bits.push(`来源 ${entry.source}`);
    if (entry.note) bits.push(`备注：${entry.note}`);
    console.log(`  ${bits.join(' · ')}`);
  }
}

// eslint-disable-next-line complexity -- 对比结果按差异字段逐项展示。
function compareAction(core, flags, rest) {
  const id = rest[1];
  if (!id) {
    fail('用法：icolink workflows compare <id> --from <版本> --to <版本> [--json]');
    return;
  }
  let payload;
  try {
    payload = compareWorkflowPayload(core, id, {
      from: typeof flags.from === 'string' ? flags.from : null,
      to: typeof flags.to === 'string' ? flags.to : null,
    });
  } catch (error) {
    fail(error?.message || String(error));
    return;
  }
  if (flags.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  const diff = payload.diff || {};
  console.log(`对比 ${payload.from} → ${payload.to}${diff.unchanged ? '（内容一致）' : ''}`);
  if (diff.nodes?.addedIds?.length) console.log(`  节点新增：${diff.nodes.addedIds.join('、')}`);
  if (diff.nodes?.removedIds?.length) console.log(`  节点删除：${diff.nodes.removedIds.join('、')}`);
  if (diff.nodes?.changedIds?.length) console.log(`  节点修改：${diff.nodes.changedIds.join('、')}`);
  if (diff.params?.addedNames?.length) console.log(`  参数新增：${diff.params.addedNames.join('、')}`);
  if (diff.params?.removedNames?.length) console.log(`  参数删除：${diff.params.removedNames.join('、')}`);
  if (diff.params?.changedNames?.length) console.log(`  参数修改：${diff.params.changedNames.join('、')}`);
  if (diff.metadata?.changed)
    console.log(`  元数据变化：${Object.keys(diff.metadata.changes || {}).join('、')}`);
}

// eslint-disable-next-line complexity -- 预演输入兼容模板 id 与设计图文件两种来源。
function previewAction(core, flags, rest) {
  const target = rest[1];
  if (!target) {
    fail('用法：icolink workflows preview <id|文件> [--params \'{"k":"v"}\'] [--json]');
    return;
  }
  const params = paramsOf(flags);
  if (params === null) return;
  let template = null;
  if (/^wf_[a-z0-9]{8,16}$/.test(target)) {
    template = core.workflows.get(target);
    if (!template) {
      fail(`找不到模板：${target}`);
      return;
    }
  } else {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(target, 'utf8'));
    } catch (error) {
      fail(`读取模板失败：${error?.message || error}`);
      return;
    }
    const design = raw?.workflow && typeof raw.workflow === 'object' ? raw.workflow : raw;
    if (!design || !design.graph || !Array.isArray(design.graph.tasks)) {
      fail('缺少可预演的设计图（graph.tasks）');
      return;
    }
    template = normalizeTemplate(
      {
        name: typeof design.name === 'string' && design.name ? design.name : '未命名模板',
        description: design.description,
        domain: design.domain,
        tags: design.tags,
        requiredCapabilities: design.requiredCapabilities,
        expectedDeliverables: design.expectedDeliverables,
        acceptanceCriteria: design.acceptanceCriteria,
        riskLevel: design.riskLevel,
        recommendedHarnesses: design.recommendedHarnesses,
        reviewPolicy: design.reviewPolicy,
        defaults: design.defaults,
        params: design.params,
        promptTemplate: design.promptTemplate,
        graph: design.graph,
      },
      { id: typeof design.id === 'string' ? design.id : '' },
    );
  }
  const result = previewWorkflowRun(core, template, { params });
  if (result?.plan && typeof result.plan.cwd === 'string' && result.plan.cwd) {
    // CLI 输出再收口一次：预演的 cwd 不把本机绝对路径带出去。
    result.plan.cwd = maskReportPath(result.plan.cwd, {
      roots: core.config?.settings?.workspaceRoots || [],
    });
  }
  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (!result.ok) {
    fail(`预演失败：${(result.problems || []).join('；') || result.code || '未知原因'}`);
    return;
  }
  const plan = result.plan || {};
  console.log(
    `预演通过（未落盘、未启动真实 Harness）：${plan.workflowName || template.name} v${plan.workflowVersion || template.version}`,
  );
  console.log(`  模式 ${plan.mode || '—'} · ${Array.isArray(plan.tasks) ? plan.tasks.length : 0} 个任务`);
  for (const task of Array.isArray(plan.tasks) ? plan.tasks : []) {
    console.log(`  ${task.id} ${task.title}`);
  }
}

function restoreAction(core, flags, rest) {
  const id = rest[1];
  if (!id) {
    fail('用法：icolink workflows restore <id> --version <旧版本> [--note "备注"] [--json]');
    return;
  }
  let result;
  try {
    result = restoreWorkflowForCore(core, id, {
      version: typeof flags.version === 'string' ? Number(flags.version) : Number.NaN,
      note: typeof flags.note === 'string' ? flags.note : '',
    });
  } catch (error) {
    fail(error?.message || String(error));
    return;
  }
  if (flags.json) {
    console.log(
      JSON.stringify(
        { workflow: result.workflow, restoredFrom: result.restoredFrom, note: result.note },
        null,
        2,
      ),
    );
    return;
  }
  console.log(
    `已从 v${result.restoredFrom} 恢复为新版本 v${result.workflow.version} · ${result.workflow.name}${result.note ? ` · 备注：${result.note}` : ''}`,
  );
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

async function gateWorkflowRun(core, flags, template, body, { trial = false } = {}) {
  const confirmed =
    flags.confirm === true || flags.confirm === 'true' || flags.yes === true || flags.yes === 'true';
  const planBody = {
    prompt: template.promptTemplate || `按工作流模板「${template.name || template.id}」执行`,
    templateId: template.id,
    templateVersion: template.version,
    ...(body.cwd ? { cwd: body.cwd } : {}),
    ...(body.harnesses ? { harnessIds: body.harnesses } : {}),
  };
  let created;
  try {
    created = await createThreadWithPlan(core, planBody);
  } catch (error) {
    fail(error?.message || String(error));
    return null;
  }
  if (!confirmed) {
    if (flags.json) {
      console.log(
        JSON.stringify(
          {
            planned: true,
            confirmRequired: true,
            thread: created.thread,
            turn: created.turn,
            draft: created.draft,
            graphView: created.graphView,
            plan: created.plan,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(
        `  草稿 ${created.draft.id} · 会话 ${created.thread?.id || ''} · 模板 ${template.id} v${template.version}`,
      );
      console.log(
        `  尚未运行。确认并运行：icolink drafts run ${created.draft.id} --revision ${created.draft.revision} --confirm`,
      );
    }
    process.exitCode = 2;
    return null;
  }
  const draft = core.drafts.get(created.draft.id);
  try {
    const result = await runDraft(
      core,
      draft.id,
      {
        confirmedRevision: draft.revision,
        confirm: true,
        ...(body.params && Object.keys(body.params).length ? { params: body.params } : {}),
        trial: trial === true,
      },
      { trial: trial === true },
    );
    return result.run;
  } catch (error) {
    fail(`${trial ? '试运行' : '运行'}无法启动：${error?.message || error}`);
    return null;
  }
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
  const run = await gateWorkflowRun(core, flags, template, body, { trial: true });
  if (!run) return;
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
  const body = { params };
  if (typeof flags.cwd === 'string' && flags.cwd) body.cwd = flags.cwd;
  if (typeof flags.with === 'string' && flags.with) {
    body.harnesses = String(flags.with)
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  const run = await gateWorkflowRun(core, flags, template, body);
  if (!run) return;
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
  if (action === 'list') return listAction(core, flags);
  if (action === 'show') return showAction(core, rest);
  if (action === 'examples') return examplesAction(core, flags);
  if (action === 'history') return historyAction(core, flags, rest);
  if (action === 'compare') return compareAction(core, flags, rest);
  if (action === 'preview') return previewAction(core, flags, rest);
  if (action === 'restore') return restoreAction(core, flags, rest);
  if (action === 'save') return saveAction(core, flags, rest);
  if (action === 'export') return exportAction(core, flags, rest);
  if (action === 'import') return importAction(core, rest);
  if (action === 'copy' || action === 'rm') return copyOrRemoveAction(core, action, rest);
  if (action === 'test') return testAction(core, flags, rest);
  if (action === 'trial') return trialAction(core, flags, rest);
  if (action === 'run') return runAction(core, flags, rest);

  fail(
    `未知子命令：${action}（可用：list / show / examples / history / compare / preview / restore / save / run / trial / test / export / import / copy / rm）`,
  );
}
