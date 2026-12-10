/**
 * 运行路由（Batch 2 第十组）。
 *
 * 创建、事件分页与 SSE、取消、黑板、预算、知识、续跑预演、产物、存为模板，
 * 以及续跑/重试/重跑。创建前的项目范围校验与限频都在这里，顺序不能变：
 * 先按项目收窄目录，再算 cwd，最后交给编排层做第二道全局校验。
 *
 * SSE 连接的生命周期由本模块持有：首帧写注释、心跳、断开清理都不能因为
 * 路由搬家而改变。
 */

import { HttpError, SECURITY_HEADERS, authorizeCwd } from '../security.js';
import { readJsonBody } from '../http/body.js';
import { sendJson } from '../http/response.js';
import { MAX_EVENTS, publicEvent, publicRun } from '../store.js';
import { isTerminal } from '../status.js';
import { knownHarnessIds } from '../workflows/launch.js';

const RATE_WINDOW_MS = 60_000;
const RATE_MAX_RUNS = 20;

export function createRunRoutes({ core }) {
  // 限频按来源地址分桶；窗口与上限与拆分前一致。
  const rateBuckets = new Map();
  function checkRate(req) {
    const key = req.socket.remoteAddress || 'local';
    const now = Date.now();
    const bucket = (rateBuckets.get(key) || []).filter((time) => now - time < RATE_WINDOW_MS);
    if (bucket.length >= RATE_MAX_RUNS) {
      throw new HttpError(429, '请求过于频繁，请稍后再试', 'rate_limited');
    }
    bucket.push(now);
    rateBuckets.set(key, bucket);
  }

  /**
   * 项目范围守卫（P-309）：运行、分支、续跑、重试都必须过这一关。
   *
   * 只校验 cwd 在全局根里是不够的——项目 P 的运行不能跑在项目 Q 的目录里，
   * 否则「项目」只是一个标签。
   */
  function assertProjectScope(core, projectId, cwd) {
    if (!projectId) return;
    const project = core.projects.get(projectId);
    if (!project) throw new HttpError(404, '找不到这个项目', 'project_missing');
    if (project.archivedAt) {
      throw new HttpError(409, '这个项目已归档，先取消归档再运行', 'project_archived');
    }
    const roots = core.projects.rootsFor(project, core.config.settings.workspaceRoots);
    if (!roots.length) {
      throw new HttpError(409, '项目的文件范围已失效，请编辑项目后重试', 'project_roots_empty');
    }
    if (cwd) authorizeCwd(cwd, roots);
  }

  return async function handleRuns(req, res, { url, pathname, method }) {
    if (pathname === '/api/run' && method === 'POST') {
      checkRate(req);
      const body = await readJsonBody(req);
      // 项目（P-309）：先把「这次运行属于哪个项目、能用哪些目录」定下来。
      // 项目只能收窄全局范围，所以这里校验过一次，orchestrator 再按全局根
      // 校验第二次——两次都过，才说明 cwd 既在全局白名单里、也在项目范围内。
      // 非字符串不能被当成「没给」：123 会静默退化成一次全局根运行。
      const rawProjectId = body.projectId;
      if (rawProjectId !== undefined && rawProjectId !== null && typeof rawProjectId !== 'string') {
        throw new HttpError(400, '项目 id 必须是字符串', 'project_id_invalid');
      }
      const projectId = typeof rawProjectId === 'string' ? rawProjectId.trim() : '';
      let project = null;
      if (projectId) {
        if (!/^prj_[a-z0-9]{8,20}$/.test(projectId)) {
          throw new HttpError(400, '项目 id 不合法', 'project_id_invalid');
        }
        project = core.projects.get(projectId);
        if (!project) throw new HttpError(404, '找不到这个项目', 'project_missing');
        if (project.archivedAt) {
          throw new HttpError(409, '这个项目已归档，先取消归档再运行', 'project_archived');
        }
      }
      const globalRoots = core.config.settings.workspaceRoots;
      const roots = project ? core.projects.rootsFor(project, globalRoots) : globalRoots;
      if (!roots.length) {
        throw new HttpError(
          409,
          project
            ? '项目的文件范围已失效（全局工作区里已没有这些目录），请编辑项目后重试'
            : '没有可用的工作目录：请先在设置里添加一个具体目录',
          project ? 'project_roots_empty' : 'roots_empty',
        );
      }
      const runCwd = authorizeCwd(body.cwd || project?.cwd || roots[0], roots).real;
      // imports / dependsOnRuns 传了但不是数组时不能当成「没给」：用户以为
      // 共享已生效，实际运行一条都没引用。这里与编排层各校验一次。
      if (body.imports !== undefined && body.imports !== null && !Array.isArray(body.imports)) {
        throw new HttpError(400, 'imports 必须是共享授权编号的数组', 'share_imports_invalid');
      }
      if (
        body.dependsOnRuns !== undefined &&
        body.dependsOnRuns !== null &&
        !Array.isArray(body.dependsOnRuns)
      ) {
        throw new HttpError(400, 'dependsOnRuns 必须是运行 id 的数组', 'dependency_invalid');
      }
      const run = await core.orchestrator.start({
        prompt: body.prompt,
        harnessIds: body.harnessIds,
        mode: body.mode,
        cwd: runCwd,
        projectId: project?.id || '',
        rounds: body.rounds,
        synthesize: body.synthesize,
        synthesizerId: body.synthesizerId,
        timeoutMs: body.timeoutMs,
        // 主管两次规划失败后的处置：默认 stop，只有显式传 broadcast 才退回旧行为。
        // 不转发它，`orchestrator` 里那条广播分支就成了没有入口的死代码。
        planFallback: body.planFallback,
        // 本次协作用哪几个模型：{ harnessId: modelId }。优先级高于配置里的
        // override.model，只影响这一次运行，不改用户已保存的设置。
        models: body.models,
        // 完全访问是「单次运行」的申请：设置里允许 + 本次显式确认，两件缺一不可。
        // 授权结果会写进 run.permission，跑完就结束，不留任何全局状态。
        fullAccess: body.fullAccess === true,
        acknowledgeFullAccess: body.acknowledgeFullAccess === true,
        // 本次是否额外跑一次模型评审（O-208）。设置里打开过就默认带上，
        // 单次请求也可以显式关掉——它是额外一次 CLI 调用，要让人有得选。
        qualityModelReview: body.qualityModelReview === true,
        // 跨项目共享（A-409）：只接受共享授权编号。解析、归属校验与只读挂载
        // 都在编排层做；这里原样转发，越权不会因为路由没看懂而被放行。
        imports: Array.isArray(body.imports) ? body.imports : undefined,
        // 跨项目任务依赖（A-409）：等这些运行结束再开始。
        dependsOnRuns: Array.isArray(body.dependsOnRuns) ? body.dependsOnRuns : undefined,
        // 输入材料（A-408）：这里只收敛形状，路径是否在工作目录内由编排层
        // 用 realpath 校验——越界的材料会被拒绝，不会靠前端自觉。
        // 超过上限**直接拒绝**，不静默切片：切掉的第 13 份既不在清单里、
        // 也没有任何提示，正好违反「不允许静默忽略输入材料」。
        materials: Array.isArray(body.materials)
          ? (() => {
              if (body.materials.length > 12) {
                throw new HttpError(
                  400,
                  `一次最多带 12 份材料，本次 ${body.materials.length} 份；请分批或把长文档放进工作区`,
                  'materials_too_many',
                );
              }
              return body.materials.map((item) => ({
                path: typeof item?.path === 'string' ? item.path : '',
                name: typeof item?.name === 'string' ? item.name : '',
                textPath: typeof item?.textPath === 'string' ? item.textPath : '',
                textStatus: typeof item?.textStatus === 'string' ? item.textStatus : '',
                kind: typeof item?.kind === 'string' ? item.kind : '',
                mediaCategory: typeof item?.mediaCategory === 'string' ? item.mediaCategory : '',
                mediaType: typeof item?.mediaType === 'string' ? item.mediaType : '',
              }));
            })()
          : undefined,
      });
      console.log(
        `[icolink] 新运行 ${run.id} · ${run.mode} · ${Array.isArray(body.harnessIds) ? body.harnessIds.length : 0} 个 Harness · 指令 ${String(run.prompt || '').length} 字`,
      );
      sendJson(res, 201, { run: publicRun(run) });
      return true;
    }

    // 分支（P-303）：改指令 / 执行者 / 模式 / 轮数，另起一支；原运行只读。
    const branchMatch = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/branch$/.exec(pathname);
    if (branchMatch && method === 'POST') {
      const body = await readJsonBody(req);
      // 分支可以换 cwd，但不能换到项目范围之外；归档项目也不能借分支继续跑。
      const parent = core.store.get(branchMatch[1]);
      if (parent) assertProjectScope(core, parent.projectId, body.cwd || parent.cwd);
      const run = await core.orchestrator.branchRun(branchMatch[1], {
        prompt: typeof body?.prompt === 'string' ? body.prompt : '',
        harnessIds: Array.isArray(body?.harnessIds)
          ? body.harnessIds.filter((id) => typeof id === 'string').slice(0, 8)
          : [],
        mode: typeof body?.mode === 'string' ? body.mode : '',
        rounds: body?.rounds,
        cwd: typeof body?.cwd === 'string' ? body.cwd : '',
        note: typeof body?.note === 'string' ? body.note : '',
      });
      sendJson(res, 201, { run: publicRun(run) });
      return true;
    }

    // 续跑（P-302）：只重跑没完成的任务，已完成成果以材料引用注入。
    // 单独一条路由：它的语义是「从历史继续」，不是「再发一次指令」。
    const resumeMatch = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/resume$/.exec(pathname);
    if (resumeMatch && method === 'POST') {
      const body = await readJsonBody(req);
      // 续跑沿用父运行的 cwd：项目范围后来被收窄时，旧目录可能已经不在范围内。
      const parent = core.store.get(resumeMatch[1]);
      if (parent) assertProjectScope(core, parent.projectId, parent.cwd);
      const run = await core.orchestrator.resumeRun(resumeMatch[1], {
        harnessIds: Array.isArray(body?.harnessIds)
          ? body.harnessIds.filter((id) => typeof id === 'string').slice(0, 8)
          : [],
        note: typeof body?.note === 'string' ? body.note : '',
      });
      sendJson(res, 201, { run: publicRun(run) });
      return true;
    }

    // 人工接管（O-206）：对失败任务另起一次单任务运行。
    // 放在 runMatch 之前：它的路径多一段，用同一个正则硬套会把 taskId 吞掉。
    const retryMatch = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/tasks\/([A-Za-z0-9_-]{1,40})\/retry$/.exec(
      pathname,
    );
    if (retryMatch && method === 'POST') {
      const body = await readJsonBody(req);
      const original = core.store.get(retryMatch[1]);
      if (original) assertProjectScope(core, original.projectId, original.cwd);
      const run = await core.orchestrator.retryTask(retryMatch[1], retryMatch[2], {
        note: typeof body?.note === 'string' ? body.note : '',
        harnessId: typeof body?.harnessId === 'string' ? body.harnessId : '',
      });
      sendJson(res, 201, { run: publicRun(run) });
      return true;
    }

    // 重跑指定节点（A-404 第 13 条）：节点与它的下游一起重跑，上游成果复用。
    // 放在 runMatch 之前，理由同 retry：路径多一段。
    const rerunMatch = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/tasks\/([A-Za-z0-9_-]{1,40})\/rerun$/.exec(
      pathname,
    );
    if (rerunMatch && method === 'POST') {
      const body = await readJsonBody(req);
      const original = core.store.get(rerunMatch[1]);
      if (original) assertProjectScope(core, original.projectId, original.cwd);
      const run = await core.orchestrator.rerunTask(rerunMatch[1], rerunMatch[2], {
        note: typeof body?.note === 'string' ? body.note : '',
        harnessIds: Array.isArray(body?.harnessIds)
          ? body.harnessIds.filter((id) => typeof id === 'string').slice(0, 8)
          : [],
      });
      sendJson(res, 201, { run: publicRun(run) });
      return true;
    }

    const runMatch =
      /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})(\/stream|\/cancel|\/board|\/budget|\/knowledge|\/resume-plan|\/artifacts|\/workflow|\/events)?$/.exec(
        pathname,
      );
    if (runMatch) {
      const runId = runMatch[1];
      const action = runMatch[2] || '';

      // 时间线向前翻页（U02）：快照只带最近 24 条，更早的按 seq 游标取。
      // 内存里最多留 MAX_EVENTS 条；更早的完整历史在审计里，这里如实说明。
      if (action === '/events' && method === 'GET') {
        const run = core.store.get(runId) || core.store.storage?.readRun?.(runId) || null;
        if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
        const rawLimit = Number(url.searchParams.get('limit') ?? 50);
        const limit = Number.isFinite(rawLimit)
          ? Math.min(MAX_EVENTS, Math.max(1, Math.floor(rawLimit)))
          : 50;
        const beforeRaw = url.searchParams.get('before');
        const before = beforeRaw == null ? null : Number(beforeRaw);
        if (beforeRaw != null && !Number.isFinite(before)) {
          throw new HttpError(400, 'before 必须是事件序号', 'bad_cursor');
        }
        const all = (Array.isArray(run.events) ? run.events : []).map(publicEvent).filter(Boolean);
        const older = before == null ? all : all.filter((item) => item.seq < before);
        const page = older.slice(-limit);
        const hasMore = older.length > page.length;
        sendJson(res, 200, {
          events: page,
          nextBefore: hasMore && page.length ? page[0].seq : null,
          kept: all.length,
          capped: all.length >= MAX_EVENTS,
        });
        return true;
      }

      if (action === '/stream' && method === 'GET') {
        const run = core.store.get(runId);
        if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'X-Accel-Buffering': 'no',
        });
        res.flushHeaders?.();

        let closed = false;
        const send = (event) => {
          if (closed) return;
          try {
            res.write(`${JSON.stringify(event)}\n`);
          } catch {
            closed = true;
          }
        };

        send({ t: 'run', run: publicRun(run) });
        if (isTerminal(run.state)) {
          send({ t: 'end', run: publicRun(run) });
          res.end();
          return true;
        }

        const unsubscribe = core.store.subscribe(runId, send);
        const ping = setInterval(() => send({ t: 'ping' }), 15_000);
        const cleanup = () => {
          if (closed) return;
          closed = true;
          clearInterval(ping);
          unsubscribe();
        };
        req.on('close', cleanup);
        res.on('close', cleanup);
        return true;
      }

      if (action === '/cancel' && method === 'POST') {
        const run = core.orchestrator.cancel(runId);
        sendJson(res, 200, { run: publicRun(run) });
        return true;
      }

      if (action === '/budget' && method === 'POST') {
        // 预算用尽且策略是 ask 时，运行会挂起等这一个请求（O-210 第 8 条）。
        // 只接受两种动作：给钱继续，或者承认停下。别的写法一律当参数错，
        // 不能猜用户想干什么。
        const body = await readJsonBody(req);
        const decision = typeof body?.action === 'string' ? body.action.trim().toLowerCase() : '';
        if (decision === 'grant') {
          const result = core.orchestrator.grantBudget(runId, body?.limits || {});
          sendJson(res, 200, { run: publicRun(result.run), applied: result.applied });
          return true;
        }
        if (decision === 'deny' || decision === 'stop') {
          const result = core.orchestrator.denyBudget(
            runId,
            typeof body?.reason === 'string' ? body.reason : '',
          );
          sendJson(res, 200, { run: publicRun(result.run) });
          return true;
        }
        throw new HttpError(400, 'action 只能是 grant 或 deny', 'budget_action_invalid');
      }

      if (action === '/knowledge' && method === 'POST') {
        // 人工核验（O-209 第 11 条）：把 Agent 提交的「待验证 / 草稿」变成
        // 可信结论，或者反过来标记争议。Agent 自己说了不算。
        const body = await readJsonBody(req);
        const entry = core.orchestrator.reviewKnowledge(runId, {
          id: typeof body?.id === 'string' ? body.id : '',
          action: typeof body?.action === 'string' ? body.action : '',
          content: typeof body?.content === 'string' ? body.content : '',
        });
        sendJson(res, 200, { entry, knowledge: core.orchestrator.knowledgeOf(runId) });
        return true;
      }

      if (action === '/workflow' && method === 'POST') {
        // 把一次运行的任务图保存成模板（A-403 第 1 条）。
        // 读原始记录而不是 publicRun：publicRun 会把任务描述截到 200 字，
        // 保存下来的模板会丢掉真正的指令内容。
        const body = await readJsonBody(req);
        const run = core.store.get(runId);
        if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
        const raw = core.store.storage?.readRun?.(runId) || run;
        // 有设计图就用设计图：运行图是编译产物，验证/条件/文件节点在那里
        // 已经变成了普通任务的字段，存回去会丢掉整张画布的结构。
        const design = raw?.design;
        const graph = design && Array.isArray(design.tasks) && design.tasks.length ? design : raw?.graph;
        if (!graph || !Array.isArray(graph.tasks) || !graph.tasks.length) {
          throw new HttpError(400, '这次运行没有任务图，无法保存为模板', 'run_without_graph');
        }
        const result = core.workflows.create(
          {
            name: typeof body?.name === 'string' && body.name.trim() ? body.name : `运行 ${runId} 的流程`,
            description:
              typeof body?.description === 'string'
                ? body.description
                : String(run.prompt || '').slice(0, 200),
            params: body?.params,
            defaults: {
              harnesses: run.harnessIds,
              // 续跑的运行标的是 resume，模板里没有这个模式，按 lead 记录。
              mode: run.mode === 'resume' ? 'lead' : run.mode,
              rounds: run.rounds,
              synthesize: run.synthesize,
              timeoutSec: run.timeoutMs ? Math.round(run.timeoutMs / 1000) : 0,
              budget: run.budget ? { policy: run.budget.policy, limits: run.budget.limits } : null,
            },
            promptTemplate:
              typeof body?.promptTemplate === 'string' ? body.promptTemplate : String(run.prompt || ''),
            graph: { tasks: graph.tasks },
          },
          { harnessIds: knownHarnessIds(core) },
        );
        if (!result.ok) throw new HttpError(400, result.error, result.code);
        sendJson(res, 201, { workflow: result.workflow });
        return true;
      }

      if (action === '/resume-plan' && method === 'GET') {
        // 续跑预演：只算不跑。用户先看到「复用几个、重跑几个」再决定。
        sendJson(res, 200, { plan: await core.orchestrator.resumePlanOf(runId) });
        return true;
      }

      if (action === '/artifacts' && method === 'GET') {
        const run = core.store.get(runId);
        if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
        // 按需登记：运行记录只保存路径，产物的大小/类型/哈希在打开面板时
        // 才算并写进索引。大小与 mtime 没变过的文件不会重复哈希。
        // skipped 要一起返回：面板必须能分清「没有产出」与「产出被移走了」。
        const indexed = await core.artifacts.indexRun(run);
        sendJson(res, 200, {
          artifacts: core.artifacts.list({ runId }),
          skipped: indexed.skipped,
        });
        return true;
      }

      if (action === '/knowledge' && method === 'GET') {
        // 结构化知识（O-209）。只对「还在内存里的最近 20 次」可查：
        // 更早的运行没有这一项，返回 404 比返回一个空数组诚实——
        // 空数组会被读成「这次什么都没沉淀」。
        const knowledge = core.orchestrator.knowledgeOf(runId);
        if (!knowledge) throw new HttpError(404, '这次运行没有知识记录', 'knowledge_missing');
        sendJson(res, 200, { knowledge });
        return true;
      }

      if (action === '/board' && method === 'GET') {
        const snapshot = core.board ? core.board.snapshot(runId) : null;
        if (!snapshot) throw new HttpError(404, '这次运行没有黑板记录', 'board_missing');
        sendJson(res, 200, { board: snapshot });
        return true;
      }

      if (!action && method === 'GET') {
        const run = core.store.get(runId);
        if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
        const outputs = {};
        for (const step of run.steps) outputs[step.id] = String(step.output || '').slice(0, 6000);
        sendJson(res, 200, {
          run: publicRun(run),
          outputs,
          synthesisOutput: run.synthesis ? String(run.synthesis.output || '').slice(0, 6000) : '',
          // 排队实况是全局的，不属于某一次 run，所以单独挂一层而不是塞进 run。
          // 前端的「等待中 N」只数得到自己这次任务，看不到全局队伍有多长。
          queue: core.orchestrator.queueStats(),
        });
        return true;
      }
    }

    return false;
  };
}
