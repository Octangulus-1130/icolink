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
import { knownHarnessIds, launchWorkflow, previewWorkflowRun } from '../workflows/launch.js';
import { normalizeTemplate } from '../workflows/schema.js';
import { publicRun } from '../store/public-shape.js';

const WORKFLOW_PATH = /^\/api\/workflows\/(wf_[a-z0-9]{8,16})(\/copy|\/export|\/run)?$/;

export function createWorkflowRoutes({ core }) {
  return async function handleWorkflows(req, res, { pathname, method }) {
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

    const match = WORKFLOW_PATH.exec(pathname);
    if (!match) return false;
    const workflowId = match[1];
    const action = match[2] || '';
    const template = core.workflows.get(workflowId);
    if (!template) throw new HttpError(404, '找不到这个工作流模板', 'workflow_missing');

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
    if (action === '/run' && method === 'POST') {
      return runWorkflow(core, req, res, template);
    }
    throw new HttpError(405, '这个模板不支持该操作', 'method_not_allowed');
  };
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
  const body = await readJsonBody(req);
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

async function runWorkflow(core, req, res, template) {
  const body = await readJsonBody(req);
  // 校验与启动走 launchWorkflow：触发器用的是同一个入口，两边不会分叉。
  const { run } = await launchWorkflow(core, template, body);
  sendJson(res, 201, { run: publicRun(run) });
  return true;
}
