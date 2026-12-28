/* eslint-disable complexity -- 工作流旧运行入口的确认门与草稿兼容分支集中处理。 */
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
import { knownHarnessIds, previewWorkflowRun, simulateWorkflowRun } from '../workflows/launch.js';
import { normalizeTemplate } from '../workflows/schema.js';
import { WORKFLOW_IMPORT_MAX_BODY_BYTES } from '../workflows/store.js';
import { compareWorkflowVersions } from '../workflows/versioning.js';
import { compareRunDeliverables } from '../workflows/deliverables.js';
import { parseWorkflowFilters } from '../workflows/search.js';
import { WORKFLOW_EXAMPLES, filterWorkflowExamples, workflowExampleSummary } from '../../public/examples.js';
import { readSanitizedRun } from '../store/sanitizers.js';
import { publicRun } from '../store/public-shape.js';
import { createThreadWithPlan, runDraft } from '../drafts/service.js';

const WORKFLOW_PATH =
  /^\/api\/workflows\/(wf_[a-z0-9]{8,16})(\/restore|\/copy|\/export|\/run|\/trial|\/test|\/simulate|\/history|\/versions|\/compare|\/diff)?$/;
const TRIAL_RESULT_PATH = /^\/api\/workflows\/(wf_[a-z0-9]{8,16})\/trial\/(run_[A-Za-z0-9_-]{4,40})$/;

function parseVersionValue(value, fallback) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new HttpError(400, '版本号必须是正整数', 'workflow_version_invalid');
  }
  return n;
}

/** D3：模板列表（可选 query/domain/risk/tag 过滤）；API 与 CLI 共用。 */
export function listWorkflowsPayload(core, params) {
  const parsed = parseWorkflowFilters(params, { allowCategory: false });
  if (!parsed.ok) throw new HttpError(400, parsed.error, parsed.code);
  return { workflows: core.workflows.list(parsed.filters) };
}

/** D3：只读内置示例列表（静态数据，不落盘、不预建模板）。 */
export function examplesPayload(params) {
  const parsed = parseWorkflowFilters(params, { allowCategory: true });
  if (!parsed.ok) throw new HttpError(400, parsed.error, parsed.code);
  const filtered = filterWorkflowExamples(WORKFLOW_EXAMPLES, parsed.filters);
  return {
    examples: filtered.map(workflowExampleSummary),
    total: WORKFLOW_EXAMPLES.length,
    filters: parsed.filters,
  };
}

/** D3：版本历史载荷（含 note/source 备注）。 */
export function workflowHistoryPayload(core, workflowId) {
  const template = core.workflows.get(workflowId);
  if (!template) throw new HttpError(404, '找不到这个工作流模板', 'workflow_missing');
  const versions =
    typeof core.workflows.historyOf === 'function'
      ? core.workflows.historyOf(workflowId)
      : typeof core.workflows.history === 'function'
        ? core.workflows.history(workflowId)
        : [];
  return {
    workflowId,
    currentVersion: template.version,
    versions,
    history: versions,
  };
}

/** D3：版本对比载荷（含各版本运行统计）；API 与 CLI 共用。 */
export function compareWorkflowPayload(core, workflowId, { from = null, to = null } = {}) {
  const template = core.workflows.get(workflowId);
  if (!template) throw new HttpError(404, '找不到这个工作流模板', 'workflow_missing');
  const versions = typeof core.workflows.historyOf === 'function' ? core.workflows.historyOf(workflowId) : [];
  if (!versions.length) {
    throw new HttpError(404, '找不到这个模板的版本历史', 'workflow_history_missing');
  }
  const latest = versions[versions.length - 1].version;
  const toVersion = parseVersionValue(to, template.version || latest);
  const fromVersion = parseVersionValue(from, Math.max(1, toVersion - 1));
  const before = versions.find((item) => item.version === fromVersion);
  const after = versions.find((item) => item.version === toVersion);
  if (!before || !after) {
    throw new HttpError(404, `找不到版本：${!before ? fromVersion : toVersion}`, 'workflow_version_missing');
  }
  let runs = [];
  try {
    if (typeof core.store?.historyRuns === 'function') runs = core.store.historyRuns()?.runs || [];
    else if (typeof core.store?.list === 'function') runs = core.store.list(500) || [];
  } catch {
    runs = [];
  }
  const combined = compareWorkflowVersions(before.snapshot, after.snapshot, { runs, workflowId });
  return {
    workflowId,
    from: before.version,
    to: after.version,
    fromVersion: before.version,
    toVersion: after.version,
    diff: combined,
    runs: combined.runs,
  };
}

function parseWorkflowNote(body) {
  const source = body && typeof body === 'object' ? body : {};
  for (const key of ['versionNote', 'note']) {
    if (source[key] === undefined) continue;
    if (typeof source[key] !== 'string') {
      throw new HttpError(400, '版本备注必须是字符串', 'workflow_note_invalid');
    }
    if (source[key].length > 300) {
      throw new HttpError(400, '版本备注最多 300 个字符', 'workflow_note_invalid');
    }
    return source[key];
  }
  return '';
}

/** D3：从旧版恢复为新版本；API 与 CLI 共用同一套校验。 */
export function restoreWorkflowForCore(core, workflowId, body = {}) {
  const source = body && typeof body === 'object' ? body : {};
  const version = Number(source.version);
  if (!Number.isInteger(version) || version < 1 || version > 9999) {
    throw new HttpError(400, '版本号必须是 1 到 9999 的整数', 'workflow_version_invalid');
  }
  const note = parseWorkflowNote(source);
  const result = core.workflows.restore(workflowId, version, {
    note,
    harnessIds: knownHarnessIds(core),
  });
  if (!result.ok) {
    const status = result.code === 'workflow_version_missing' ? 404 : 400;
    throw new HttpError(status, result.error, result.code);
  }
  return result;
}

export function createWorkflowRoutes({ core }) {
  return async function handleWorkflows(req, res, { url, pathname, method }) {
    if (pathname === '/api/workflows') {
      if (method === 'GET') return listWorkflows(core, res, url);
      if (method === 'POST') return createWorkflow(core, req, res);
      return false;
    }
    if (pathname === '/api/workflows/examples' && method === 'GET') {
      sendJson(res, 200, examplesPayload(url.searchParams));
      return true;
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
  if (action === '/restore' && method === 'POST') {
    return restoreWorkflow(core, req, res, workflowId);
  }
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

function listWorkflows(core, res, url) {
  sendJson(res, 200, listWorkflowsPayload(core, url.searchParams));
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

function historyWorkflow(core, res, { workflowId }) {
  sendJson(res, 200, workflowHistoryPayload(core, workflowId));
  return true;
}

function compareWorkflow(core, res, { url, workflowId }) {
  const payload = compareWorkflowPayload(core, workflowId, {
    from: url.searchParams.get('from'),
    to: url.searchParams.get('to'),
  });
  sendJson(res, 200, payload);
  return true;
}

async function restoreWorkflow(core, req, res, workflowId) {
  const body = await readJsonBody(req);
  const result = restoreWorkflowForCore(core, workflowId, body);
  sendJson(res, 200, {
    workflow: result.workflow,
    restoredFrom: result.restoredFrom,
    note: result.note,
  });
  return true;
}

function getWorkflow(res, template) {
  sendJson(res, 200, { workflow: template });
  return true;
}

async function patchWorkflow(core, req, res, workflowId) {
  const body = await readJsonBody(req);
  const note = parseWorkflowNote(body);
  const result = core.workflows.update(workflowId, body, {
    harnessIds: knownHarnessIds(core),
    note,
  });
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

const LEGACY_WORKFLOW_HEADERS = { 'X-Icolink-Deprecated': 'legacy-workflow-run' };
const LEGACY_WORKFLOW_BODY = { use: 'POST /api/drafts/:id/run' };

function legacyWorkflowPlanBody(template, body = {}) {
  const prompt =
    (typeof body.prompt === 'string' && body.prompt.trim()) ||
    template.promptTemplate ||
    `按工作流模板「${template.name || template.id}」执行`;
  return {
    prompt,
    templateId: template.id,
    templateVersion: template.version,
    ...(Array.isArray(body.harnesses)
      ? { harnessIds: body.harnesses.filter((id) => typeof id === 'string') }
      : {}),
    ...(typeof body.cwd === 'string' ? { cwd: body.cwd } : {}),
    ...(typeof body.projectId === 'string' ? { projectId: body.projectId } : {}),
    ...(body.budget && typeof body.budget === 'object' ? { budget: body.budget } : {}),
    ...(Array.isArray(body.imports) ? { imports: body.imports } : {}),
    ...(Array.isArray(body.dependsOnRuns) ? { dependsOnRuns: body.dependsOnRuns } : {}),
  };
}

async function launchWorkflowViaGate(core, req, res, template, { trial, body: parsedBody = null } = {}) {
  const body = parsedBody || (await readJsonBody(req));
  const planBody = legacyWorkflowPlanBody(template, body);
  const created = await createThreadWithPlan(core, planBody);
  // Phase 1 确认门：模板视为已保存的设计，但仍要求显式 confirm:true 才运行。
  if (body.confirm !== true) {
    try {
      core.audit?.append?.({
        type: 'draft',
        event: 'legacy.workflow_run',
        actor: { kind: 'user' },
        outcome: 'skipped',
        detail: { workflowId: template.id, draftId: created.draft.id, planned: true },
      });
    } catch {
      /* ignore */
    }
    sendJson(
      res,
      202,
      {
        planned: true,
        confirmRequired: true,
        thread: created.thread,
        turn: created.turn,
        draft: created.draft,
        graphView: created.graphView,
        run: null,
        deprecated: LEGACY_WORKFLOW_BODY,
      },
      LEGACY_WORKFLOW_HEADERS,
    );
    return true;
  }
  const draft = core.drafts.get(created.draft.id);
  const params = body.params && typeof body.params === 'object' ? body.params : {};
  try {
    const result = await runDraft(
      core,
      draft.id,
      {
        confirmedRevision: draft.revision,
        confirm: true,
        ...(params && Object.keys(params).length ? { params } : {}),
        ...(body.budget ? { budget: body.budget } : {}),
        ...(Array.isArray(body.imports) ? { imports: body.imports } : {}),
        ...(Array.isArray(body.dependsOnRuns) ? { dependsOnRuns: body.dependsOnRuns } : {}),
        ...(body.fullAccess === true
          ? { fullAccess: true, acknowledgeFullAccess: body.acknowledgeFullAccess === true }
          : {}),
        trial: trial === true,
      },
      { trial: trial === true },
    );
    const raw = core.store?.get?.(result.run.id) || result.run;
    if (trial) {
      sendJson(
        res,
        201,
        {
          run: publicRun(result.run),
          trial: true,
          deliverables: compareRunDeliverables(raw),
          note: '真实 Harness 试运行：结果标记为 trial，不进入正式运行列表与统计。',
          thread: result.thread,
          turn: result.turn,
          draft: result.draft,
          confirmation: result.confirmation,
          deprecated: LEGACY_WORKFLOW_BODY,
        },
        LEGACY_WORKFLOW_HEADERS,
      );
      return true;
    }
    sendJson(
      res,
      201,
      {
        run: publicRun(result.run),
        thread: result.thread,
        turn: result.turn,
        draft: result.draft,
        confirmation: result.confirmation,
        deprecated: LEGACY_WORKFLOW_BODY,
      },
      LEGACY_WORKFLOW_HEADERS,
    );
    return true;
  } catch (error) {
    // 确认前失败时草稿已建好，便于前端直接改计划；错误映射保留旧入口兼容错误码。
    if (error?.name === 'HttpError') {
      if (error.code === 'draft_param_invalid') {
        throw new HttpError(400, error.message, 'workflow_param_invalid', error.extra);
      }
      if (error.code === 'draft_invalid' || error.code === 'draft_graph_invalid') {
        throw new HttpError(400, error.message, 'workflow_invalid', error.extra);
      }
    }
    throw error;
  }
}

async function trialWorkflow(core, req, res, template) {
  return launchWorkflowViaGate(core, req, res, template, { trial: true });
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
  // Phase 1：模板运行也必须经确认门；无 confirm:true 只建草稿返回 202。
  return launchWorkflowViaGate(core, req, res, template, { trial, body });
}
