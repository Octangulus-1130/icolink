/**
 * 工作流模板路由（Batch 2 第四组）。
 *
 * 列表/创建/导入/预演/详情/更新/删除/复制/导出/运行都在这里。校验用的
 * Harness 清单取「本机真实可用的合并结果」；预演不落盘、不产生运行，
 * 运行走与触发器相同的 launchWorkflow 入口。
 *
 * 入口只做匹配与调用：每个端点一个函数，方便单独修改与测试。
 */

import { HttpError, SECURITY_HEADERS } from '../security.js';
import { readJsonBody } from '../http/body.js';
import { sendJson } from '../http/response.js';
import {
  knownHarnessIds,
  launchWorkflow,
  previewWorkflowRun,
  simulateWorkflowRun,
} from '../workflows/launch.js';
import { normalizeTemplate } from '../workflows/schema.js';
import { WORKFLOW_IMPORT_MAX_BODY_BYTES } from '../workflows/store.js';
import { compareWorkflowVersions } from '../workflows/versioning.js';
import { compareRunDeliverables } from '../workflows/deliverables.js';
import { readSanitizedRun } from '../store/sanitizers.js';
import { publicRun } from '../store/public-shape.js';

const WORKFLOW_PATH =
  /^\/api\/workflows\/(wf_[a-z0-9]{8,16})(\/copy|\/export|\/run|\/trial|\/test|\/simulate|\/history|\/versions|\/compare|\/diff)?$/;
const TRIAL_RESULT_PATH = /^\/api\/workflows\/(wf_[a-z0-9]{8,16})\/trial\/(run_[A-Za-z0-9_-]{4,40})$/;

export function createWorkflowRoutes({ core }) {
  return async function handleWorkflows(req, res, { url, pathname, method }) {
    if (pathname === '/api/workflows') {
      if (method === 'GET') return listWorkflows(core, res);
      if (method === 'POST') return createWorkflow(core, req, res);
      return false;
    }
    if (pathname === '/api/workflows/import' && method === 'POST') {
      return importWorkflow(core, req, res);
    }
    if (pathname === '/api/workflows/preview' && method === 'POST') {
      return previewWorkflow(core, req, res);
    }
    const trialResult = TRIAL_RESULT_PATH.exec(pathname);
    if (trialResult && method === 'GET') {
      return getTrialResult(core, res, { workflowId: trialResult[1], runId: trialResult[2] });
    }

    const match = WORKFLOW_PATH.exec(pathname);
    if (!match) return false;
    const workflowId = match[1];
    const action = match[2] || '';
    const template = core.workflows.get(workflowId);
    if (!template) throw new HttpError(404, '找不到这个工作流模板', 'workflow_missing');

    return dispatchWorkflowAction(req, res, { core, url, method, action, workflowId, template });
  };
}

function dispatchWorkflowAction(req, res, { core, url, method, action, workflowId, template }) {
  if (!action) {
    if (method === 'GET') return getWorkflow(res, template);
    if (method === 'PATCH') return patchWorkflow(core, req, res, workflowId);
    if (method === 'DELETE') return deleteWorkflow(core, res, workflowId);
    throw new HttpError(405, '这个模板不支持该操作', 'method_not_allowed');
  }
  if (action === '/copy' && method === 'POST') return copyWorkflow(core, res, workflowId);
  if (action === '/export' && method === 'GET') {
    return exportWorkflow(core, res, { workflowId, template });
  }
  if ((action === '/history' || action === '/versions') && method === 'GET') {
    return historyWorkflow(core, res, { workflowId, template });
  }
  if ((action === '/compare' || action === '/diff') && method === 'GET') {
    return compareWorkflow(core, res, { url, workflowId, template });
  }
  if ((action === '/test' || action === '/simulate') && method === 'POST') {
    return testWorkflow(core, req, res, template);
  }
  if (action === '/trial' && method === 'POST') {
    return trialWorkflow(core, req, res, template);
  }
  if (action === '/run' && method === 'POST') {
    return runWorkflow(core, req, res, template);
  }
  throw new HttpError(405, '这个模板不支持该操作', 'method_not_allowed');
}

function listWorkflows(core, res) {
  sendJson(res, 200, { workflows: core.workflows.list() });
  return true;
}

async function createWorkflow(core, req, res) {
  const body = await readJsonBody(req);
  const result = core.workflows.create(body, { harnessIds: knownHarnessIds(core) });
  if (!result.ok) throw new HttpError(400, result.error, result.code);
  sendJson(res, 201, { workflow: result.workflow });
  return true;
}

async function importWorkflow(core, req, res) {
  // 导入必须能装下正常导出的完整多版本历史；上限单独放宽但仍是有界的，
  // 其它路由继续使用默认 256KB，超出仍安全返回 413 且不修改现有库。
  const body = await readJsonBody(req, { maxBytes: WORKFLOW_IMPORT_MAX_BODY_BYTES });
  const result = core.workflows.importOne(body, { harnessIds: knownHarnessIds(core) });
  if (!result.ok) throw new HttpError(400, result.error, result.code);
  sendJson(res, 201, { workflow: result.workflow, renamed: result.renamed === true });
  return true;
}

async function previewWorkflow(core, req, res) {
  const body = await readJsonBody(req);
  const design = body.design && typeof body.design === 'object' ? body.design : null;
  if (!design || !design.graph || !Array.isArray(design.graph.tasks)) {
    throw new HttpError(400, '缺少可预演的设计图', 'design_required');
  }
  // 草稿可能还没保存：用同一套归一化构造临时模板，预演不落盘、不产生运行。
  const template = normalizeTemplate(
    {
      name: typeof design.name === 'string' && design.name ? design.name : '未命名模板',
      description: design.description,
      domain: design.domain,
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
    { id: typeof body.templateId === 'string' ? body.templateId : '' },
  );
  sendJson(
    res,
    200,
    previewWorkflowRun(core, template, {
      params: body.params && typeof body.params === 'object' ? body.params : {},
    }),
  );
  return true;
}

function historyWorkflow(core, res, { workflowId, template }) {
  const versions =
    typeof core.workflows.historyOf === 'function'
      ? core.workflows.historyOf(workflowId)
      : typeof core.workflows.history === 'function'
        ? core.workflows.history(workflowId)
        : [];
  sendJson(res, 200, {
    workflowId,
    currentVersion: template.version,
    versions,
    history: versions,
  });
  return true;
}

function compareWorkflow(core, res, { url, workflowId, template }) {
  const versions = typeof core.workflows.historyOf === 'function' ? core.workflows.historyOf(workflowId) : [];
  if (!versions.length) {
    throw new HttpError(404, '找不到这个模板的版本历史', 'workflow_history_missing');
  }
  const parseVersion = (value, fallback) => {
    if (value == null || value === '') return fallback;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1) {
      throw new HttpError(400, '版本号必须是正整数', 'workflow_version_invalid');
    }
    return n;
  };
  const latest = versions[versions.length - 1].version;
  const to = parseVersion(url.searchParams.get('to'), template.version || latest);
  const from = parseVersion(url.searchParams.get('from'), Math.max(1, to - 1));
  const before = versions.find((item) => item.version === from);
  const after = versions.find((item) => item.version === to);
  if (!before || !after) {
    throw new HttpError(404, `找不到版本：${!before ? from : to}`, 'workflow_version_missing');
  }
  let runs = [];
  try {
    if (typeof core.store?.historyRuns === 'function') runs = core.store.historyRuns()?.runs || [];
    else if (typeof core.store?.list === 'function') runs = core.store.list(500) || [];
  } catch {
    runs = [];
  }
  const combined = compareWorkflowVersions(before.snapshot, after.snapshot, { runs, workflowId });
  sendJson(res, 200, {
    workflowId,
    from: before.version,
    to: after.version,
    fromVersion: before.version,
    toVersion: after.version,
    diff: combined,
    runs: combined.runs,
  });
  return true;
}

function getWorkflow(res, template) {
  sendJson(res, 200, { workflow: template });
  return true;
}

async function patchWorkflow(core, req, res, workflowId) {
  const body = await readJsonBody(req);
  const result = core.workflows.update(workflowId, body, { harnessIds: knownHarnessIds(core) });
  if (!result.ok) throw new HttpError(400, result.error, result.code);
  sendJson(res, 200, { workflow: result.workflow });
  return true;
}

function deleteWorkflow(core, res, workflowId) {
  const result = core.workflows.remove(workflowId);
  if (!result.ok) throw new HttpError(404, result.error, result.code);
  sendJson(res, 200, { ok: true });
  return true;
}

function copyWorkflow(core, res, workflowId) {
  const result = core.workflows.copy(workflowId, { harnessIds: knownHarnessIds(core) });
  if (!result.ok) throw new HttpError(400, result.error, result.code);
  sendJson(res, 201, { workflow: result.workflow });
  return true;
}

function exportWorkflow(core, res, { workflowId, template }) {
  const result = core.workflows.exportOne(workflowId);
  if (!result.ok) throw new HttpError(404, result.error, result.code);
  // 作为附件下载，文件名带模板名：导出的东西要能被人认出来。
  // 文件名只能放 ASCII——HTTP 头里出现中文，Node 会直接抛
  // ERR_INVALID_CHAR，整个导出变成 500。中文名退化成 id。
  const safeName = String(template.name || '')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Disposition': `attachment; filename="workflow-${safeName || workflowId}.json"`,
  });
  res.end(JSON.stringify(result.document, null, 2));
  return true;
}

async function testWorkflow(core, req, res, template) {
  const body = await readJsonBody(req);
  const result = await simulateWorkflowRun(core, template, body);
  sendJson(res, 200, result);
  return true;
}

async function trialWorkflow(core, req, res, template) {
  const body = await readJsonBody(req);
  // 试运行复用正式启动的完整校验与安全边界（模板/项目/cwd/权限/预算/并发），
  // 只额外标记 kind='trial'；不绕过任何既有闸门。
  const { run } = await launchWorkflow(core, template, body, { trial: true });
  const raw = core.store?.get?.(run.id) || run;
  sendJson(res, 201, {
    run: publicRun(run),
    trial: true,
    deliverables: compareRunDeliverables(raw),
    note: '真实 Harness 试运行：结果标记为 trial，不进入正式运行列表与统计。',
  });
  return true;
}

function getTrialResult(core, res, { workflowId, runId }) {
  const raw = readSanitizedRun(core.store, runId);
  if (!raw || raw.workflowId !== workflowId) {
    throw new HttpError(404, '找不到这条试运行记录', 'trial_missing');
  }
  if (raw.kind !== 'trial') {
    throw new HttpError(400, '指定的运行不是试运行', 'run_not_trial');
  }
  sendJson(res, 200, {
    run: publicRun(raw),
    trial: true,
    deliverables: compareRunDeliverables(raw),
  });
  return true;
}

async function runWorkflow(core, req, res, template) {
  const body = await readJsonBody(req);
  // `/run` 也接受显式的 `trial: true`，等价于 `/trial` 但仍在同一入口校验。
  const trial = body?.trial === true;
  // 校验与启动走 launchWorkflow：触发器用的是同一个入口，两边不会分叉。
  const { run } = await launchWorkflow(core, template, body, { trial });
  if (!trial) {
    sendJson(res, 201, { run: publicRun(run) });
    return true;
  }
  const raw = core.store?.get?.(run.id) || run;
  sendJson(res, 201, {
    run: publicRun(run),
    trial: true,
    deliverables: compareRunDeliverables(raw),
  });
  return true;
}
