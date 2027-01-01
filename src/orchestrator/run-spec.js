/**
 * 运行前置：把一次 `start(input)` 的原始请求，归并成编排层可以直接消费的 spec。
 *
 * 这里只做**只读的归一与校验**：不落库、不建运行、不动调度器。所有会拒绝
 * 启动的判断（harness 未安装、bridge 没起、prompt 超长、材料超限、共享授权
 * 无效、依赖不存在、图片没有能看图的参与者）都在这一层收敛，错误码与拆分前
 * 逐字一致——路由和 CLI 都靠这些 code 给用户提示。
 *
 * 之所以单独成模块：这些规则可以脱离 Orchestrator 的实例状态单测，
 * `start()` 只剩「登记 + 起跑」。每一步一个函数，顺序即校验顺序：
 * 参与者 → 范围 → 共享 → 依赖 → 材料 → 运行参数 → 预算。
 */

import { MATERIAL_LIMITS, assembleMaterials, buildMaterialsPrompt, needsVision } from '../materials.js';
import { clampInt } from '../util.js';
import {
  THREAD_CONTEXT_CHARS,
  sanitizeForkMeta,
  sanitizeThreadBase,
  sanitizeThreadLocks,
  sanitizeThreadPins,
} from '../thread.js';
import { envPolicyFor, resolvePermissionPolicy } from './permissions.js';
import { sanitizeThreadRefs } from '../thread-refs.js';
import { resolveGraphAndMode, resolveProjectScope } from './admission.js';
import { HttpError, assertCwd, isIsolatedSimpleCwd, resolveExistingDir } from '../security.js';
import { buildCrossProjectPrompt } from './prompts.js';
import { sanitizeRelaySegments, sanitizeRoundtableRoles } from '../collab-inputs.js';
import { RunBudget } from '../budget.js';
import { pickBudgetProject, resolveEffectiveBudget } from '../budget-preflight.js';
import { normalizeWorkspaceIsolation } from '../workspace-isolation-policy.js';

/** 运行输入显式给的隔离模式非法时 400；未给时继承设置（默认 shared）。 */
function resolveWorkspaceIsolation(input, config) {
  const raw = input?.workspaceIsolation;
  if (raw === undefined || raw === null) {
    return normalizeWorkspaceIsolation(config.settings?.workspaceIsolation);
  }
  if (raw !== 'shared' && raw !== 'task') {
    throw new HttpError(
      400,
      'workspaceIsolation 只支持 shared（共享工作目录）或 task（每个写文件任务独立目录）',
      'workspace_isolation_invalid',
    );
  }
  return raw;
}

/**
 * 参与者：名单去重截断、转译端点检查、安装状态、本次模型覆盖。
 * @returns {{ harnesses: object[], effective: object[] }}
 */
function selectHarnesses(input, config) {
  const ids = Array.isArray(input.harnessIds)
    ? [...new Set(input.harnessIds.filter((id) => typeof id === 'string'))].slice(0, 8)
    : [];
  if (!ids.length) throw new HttpError(400, '至少选择一个 Harness', 'no_harness');

  // 转译已开启但本机端点没起来时，绝不能让运行「回落直连上游」：协议不匹配
  // 的那一侧会直接 404/400，而界面还写着自动转译已开——这比报错更难查。
  for (const id of ids) {
    const harness = config.findHarness(id);
    if (harness?.bridge && !config.bridgeEndpoint(id)) {
      throw new HttpError(
        503,
        '协议转译已开启，但转译层没有启动；重启 icolink 或先关闭转译再试',
        'bridge_unavailable',
      );
    }
  }

  const harnesses = ids.map((id) => config.findHarness(id)).filter(Boolean);
  if (harnesses.length !== ids.length) {
    throw new HttpError(400, '存在无法识别的 Harness', 'harness_unknown');
  }
  const missing = harnesses.filter((item) => !item.detected);
  if (missing.length) {
    throw new HttpError(
      400,
      `这些 Harness 没有安装：${missing.map((item) => item.name).join('、')}`,
      'harness_missing',
    );
  }

  // 本次任务临时指定的模型只作用于这一次：克隆一份，不回写配置。
  // 用户「这一次想用 A、下一次想用 B」是常态，为此改一次全局设置再改回来
  // 既费事又容易忘了还原。
  const picked = input.models && typeof input.models === 'object' ? input.models : {};
  const effective = harnesses.map((item) => {
    const want = picked[item.id];
    if (typeof want !== 'string') return item;
    const model = want.trim().slice(0, 80);
    // 与 config.sanitizeModel 同口径：这个值可能被替换进命令行参数。
    if (!model || /[\u0000\r\n"%]/.test(model)) return item;
    // 没有落地方式的 Harness 收下这个值只会造成「界面写着在用、请求没带」。
    if (!item.modelApplies) return item;
    return { ...item, model };
  });
  return { harnesses, effective };
}

/**
 * 指令、任务图、项目范围、权限与 cwd。四项都走 admission/security 里
 * 已有的实现，这里只决定调用顺序——顺序本身就是校验顺序。
 */
function resolveScope(input, { config, projects }) {
  const rawPrompt = String(input.prompt || '').trim();
  if (!rawPrompt) throw new HttpError(400, '指令不能为空', 'prompt_required');
  if (rawPrompt.length > 20000) throw new HttpError(400, '指令过长，上限 20000 字', 'prompt_too_long');
  // G4.2：简单只读直跑只在真正交给 CLI 的执行提示前加只读约束；run.prompt 保留用户原话。
  const readonlyPrefix =
    input.simpleReadonly === true && typeof input.readonlyPrefix === 'string' ? input.readonlyPrefix : '';
  const prompt = readonlyPrefix ? `${readonlyPrefix}${rawPrompt}` : rawPrompt;

  // 图与模式的解析在 orchestrator/admission.js：有图一律 lead，图必须先校验。
  const { graph, mode } = resolveGraphAndMode(input);
  // 项目范围（P-309）：三个入口（HTTP / CLI / 人工接管）共用同一份校验。
  const { project, projectId, projectRoots } = resolveProjectScope(input, {
    projects,
    workspaceRoots: config.settings.workspaceRoots,
  });
  // 权限是「这一次」的：每次 start() 都重新解析，不缓存上一次的结论。
  // 旧版把 fullAccess 放在 settings 里，打开一次之后每一轮都自动带上，
  // 用户以为自己只是给某个任务放行——那正是「默默保留临时授权」。
  const permission = resolvePermissionPolicy(input, config.settings);
  // G4.2：简单任务只读直跑只允许在隔离的空临时目录里执行，绝不接触用户项目目录，也不允许完全访问。
  if (input.simpleReadonly === true) {
    if (permission.mode === 'full') {
      throw new HttpError(403, '简单任务只读运行不能使用完全访问', 'simple_full_access_forbidden');
    }
    if (!isIsolatedSimpleCwd(input.cwd)) {
      throw new HttpError(403, '简单任务只读运行目录不合法', 'simple_cwd_invalid');
    }
  }
  const cwd =
    input.simpleReadonly === true
      ? resolveExistingDir(input.cwd)
      : assertCwd(input.cwd || project?.cwd || projectRoots[0] || process.cwd(), projectRoots, {
          fullAccess: permission.mode === 'full',
        });
  // 工作空间归属：调用方显式传 workspace（空串 = 用户没指定，归「无归属会话」）
  // 时按它的「有没有指定」决定；没传（CLI / 工作流 / 旧客户端）默认归到实际 cwd。
  // cwd 本身仍必须是合法执行目录——无归属会话也需要一个启动位置。
  const explicitWorkspace = input.workspace !== undefined;
  const wanted = typeof input.workspace === 'string' && explicitWorkspace ? input.workspace.trim() : '';
  const workspace = explicitWorkspace ? (wanted ? cwd : '') : cwd;
  return {
    prompt,
    displayPrompt: rawPrompt,
    graph,
    mode,
    project,
    projectId,
    projectRoots,
    permission,
    cwd,
    workspace,
  };
}

/**
 * 跨项目共享（A-409，只读）。
 *
 * 只接受**显式授权编号**：没有默认共享，也不按路径猜测。解析时会重新确认
 * 「授权仍然指向目标项目」「路径还在源项目范围内」——授权建好之后源项目
 * 的文件可能被移动或换成链接。
 * 传了字符串/对象却在路由层被当成「没给」，用户会以为共享生效了。
 */
function resolveShared(input, { projectShares, projects, project }) {
  if (input.imports !== undefined && input.imports !== null && !Array.isArray(input.imports)) {
    throw new HttpError(400, 'imports 必须是共享授权编号的数组', 'share_imports_invalid');
  }
  const asked = Array.isArray(input.imports) ? input.imports : [];
  if (!asked.length) return { crossProject: [], crossSection: '' };
  if (!projectShares) {
    throw new HttpError(409, '跨项目共享没有初始化（需要项目存储）', 'cross_project_unavailable');
  }
  const crossProject = projectShares.resolveImports(asked, { projectId: project?.id || '' });
  const crossSection = buildCrossProjectPrompt(crossProject, (id) => projects?.get?.(id)?.name || '');
  return { crossProject, crossSection };
}

/**
 * 跨项目任务依赖（A-409）。
 *
 * 运行可以显式声明「等另一条运行结束再开始」。只记录 id 与它开始时的状态；
 * 等待发生在 #execute 里（不阻塞 start 的返回），失败/超时都会让本次运行
 * 以依赖失败收尾，而不是悄悄照跑。
 */
function resolveDependencies(input, store) {
  if (
    input.dependsOnRuns !== undefined &&
    input.dependsOnRuns !== null &&
    !Array.isArray(input.dependsOnRuns)
  ) {
    throw new HttpError(400, 'dependsOnRuns 必须是运行 id 的数组', 'dependency_invalid');
  }
  const asked = Array.isArray(input.dependsOnRuns) ? input.dependsOnRuns : [];
  if (asked.length > 8) throw new HttpError(400, '最多依赖 8 条运行', 'dependency_too_many');

  const dependsOn = [];
  for (const rawId of [...new Set(asked.map((item) => String(item || '').trim()).filter(Boolean))]) {
    if (!/^run_[A-Za-z0-9_-]{4,40}$/.test(rawId)) {
      throw new HttpError(400, `依赖的运行 id 不合法：${rawId}`, 'dependency_invalid');
    }
    const dep = store.get(rawId) || store.ensureRun?.(rawId) || null;
    if (!dep) throw new HttpError(400, `依赖的运行 ${rawId} 不存在`, 'dependency_missing');
    dependsOn.push({ runId: dep.id, projectId: dep.projectId || '', stateAtStart: dep.state });
  }
  if (asked.length && !dependsOn.length) {
    throw new HttpError(400, 'dependsOnRuns 里没有合法的运行 id', 'dependency_invalid');
  }
  return dependsOn;
}

/**
 * 输入材料（A-408）。
 *
 * 材料在这里统一登记（路径校验、状态、抽取正文），而不是让前端把路径
 * 直接拼进指令。理由见 src/materials.js：没有登记就没有审计，没有能力
 * 筛选就会把图片发给只会读文本的 CLI。
 *
 * 超过上限就拒绝，不静默切片：第 13 份被丢掉时，用户看到的清单里根本
 * 没有它，也不知道自己少了什么。路由层也拦一次，这里是第二个入口
 * （分支 / 续跑 / 测试都直接调 start）。
 */
function resolveMaterials(input, { config, cwd, effective, crossSection, prompt = '' }) {
  const asked = Array.isArray(input.materials) ? input.materials : [];
  if (asked.length > MATERIAL_LIMITS.maxFiles) {
    throw new HttpError(
      400,
      `一次最多带 ${MATERIAL_LIMITS.maxFiles} 份材料，这次给了 ${asked.length} 份`,
      'materials_too_many',
    );
  }
  const materials = asked.length ? assembleMaterials(asked, { cwd }) : [];
  let picked = effective;
  if (materials.length && needsVision(materials)) {
    // 图片只能交给声明过图片输入能力的参与者：能力画像里 imageInput === true。
    // unknown / false 都不算——把图发给读不了的 CLI，等于静默丢掉一张图。
    const profiles = typeof config.capabilityProfiles === 'function' ? config.capabilityProfiles() : {};
    picked = effective.filter((harness) => profiles?.[harness.id]?.entries?.imageInput?.value === true);
    if (!picked.length) {
      const images = materials.filter((item) => item.mediaCategory === 'image').length;
      throw new HttpError(
        409,
        `这次任务带了 ${images} 张图片，但没有任何参与者声明了图片输入能力（能力画像里 imageInput 未确认）；` +
          '请换一个支持多模态的 Harness，或移除图片后重试',
        'materials_need_vision',
      );
    }
  }
  // 两个版本：规划阶段连正文一起给（主管要先知道材料里有什么），
  // 子任务只给清单与路径（同一份正文注入 N 次纯属浪费）。
  // P2-3：大材料按本轮指令相关性分块注入；小材料保持全文内联。
  let materialPrompts = null;
  if (materials.length) {
    const report = { materials: [] };
    const full = buildMaterialsPrompt(materials, { inlineText: true, query: prompt, report });
    for (const entry of Array.isArray(report.materials) ? report.materials : []) {
      const target = materials.find((item) => item.id === entry.id);
      if (!target) continue;
      if (entry.mode === 'chunks' && Number(entry.chunkCount) > 1) {
        target.chunkCount = entry.chunkCount;
        target.chunkInjected = Array.isArray(entry.injected) ? entry.injected : [];
        target.chunkOmitted = Number(entry.omitted) || 0;
      }
    }
    materialPrompts = { full, manifest: buildMaterialsPrompt(materials) };
  }
  // 跨项目段与材料段合并成一份：两者都进规划、都以 manifest 形式进子任务。
  const promptSections =
    crossSection || materialPrompts
      ? {
          full: [crossSection, materialPrompts?.full].filter(Boolean).join('\n\n'),
          manifest: [crossSection, materialPrompts?.manifest].filter(Boolean).join('\n\n'),
        }
      : null;
  return { effective: picked, materials, promptSections };
}

/** 环境变量名单、是否汇总、由谁汇总。 */
function resolveRuntime(input, effective) {
  // 记「名单」不记值：变量值可能就是密钥，不能因为要审计就落进会话文件。
  const envPolicy = {};
  for (const harness of effective) envPolicy[harness.id] = envPolicyFor(harness);
  // 用筛选后的名单判定：视觉筛选把参与者收到 1 人时，再跑一次「汇总自己」
  // 只是一次白付的模型调用，而且那一份 prompt 里只有一个人说过的话。
  const synthesize = input.synthesize !== false && effective.length > 1;
  // 汇总也要用本次选定的模型：用原始 harnesses 会让汇总那一步退回已保存的
  // 模型，同一轮里前后换了模型，对比就失去意义。
  const synthesizer = effective.find((item) => item.id === input.synthesizerId) || effective[0];
  return { envPolicy, synthesize, synthesizer };
}

/**
 * 只有显式给了超时才算「用户指定的上限」；没给就留 0，交给每个 Harness
 * 自己的配置（见 stepTimeoutMs）。老写法把全局默认也塞进 run.timeoutMs，
 * 于是「没指定」和「指定成全局默认」变成同一个值，谁也没法再区分。
 */
function resolveTimeout(input) {
  if (input.timeoutMs == null || String(input.timeoutMs).trim() === '') return null;
  return clampInt(input.timeoutMs, 10_000, 3_600_000, 0);
}

/**
 * 同一话题的多轮对话（多轮协作）：只认内部调用方（`continueThread`）传入的
 * `input.thread`。HTTP / CLI 入口不会转发这个字段——话题归属由服务端根据
 * 上一轮记录决定，不能由客户端随口指定。
 */
function resolveThread(input) {
  const raw = input.thread && typeof input.thread === 'object' ? input.thread : null;
  if (!raw) return null;
  const turn = Number.isInteger(raw.turn) && raw.turn > 0 ? Math.min(raw.turn, 9999) : 1;
  const previousRunId =
    typeof raw.previousRunId === 'string' && /^run_[A-Za-z0-9_-]{4,40}$/.test(raw.previousRunId)
      ? raw.previousRunId
      : '';
  const history = typeof raw.history === 'string' ? raw.history.slice(0, THREAD_CONTEXT_CHARS + 200) : '';
  const forkedFrom = sanitizeForkMeta(raw.forkedFrom);
  // 只有内部分叉入口（forkThread）带 fork:true 与脱敏后的 forkedFrom：
  // 它开一条新话题（threadId 由 createRun 落成自己的 id），并冻结此前历史。
  if (raw.fork === true && forkedFrom) {
    return {
      id: '',
      fork: true,
      turn,
      previousRunId,
      history,
      base: sanitizeThreadBase(raw.base),
      locks: sanitizeThreadLocks(raw.locks),
      pins: sanitizeThreadPins(raw.pins),
      refs: sanitizeThreadRefs(raw.refs),
      forkedFrom,
    };
  }
  if (typeof raw.id !== 'string' || !/^(?:thr_[a-z0-9]{8,16}|run_[A-Za-z0-9_-]{4,40})$/.test(raw.id))
    return null;
  return { id: raw.id, turn, previousRunId, history, refs: sanitizeThreadRefs(raw.refs) };
}

/**
 * 预算（O-210 + P1-3 阶段 A1）：
 * 全局设置 → 项目/工作区默认预算 → 本次请求覆盖。
 *
 * 没有项目预算时与旧逻辑完全一致（设置 + 请求）；项目默认只在它确实设了
 * 上限时参与，空预算不能把全局策略或上限悄悄改掉。
 */
function resolveBudget(input, config, harnesses, { project = null, cwd = '', projects = null } = {}) {
  const budgetProject =
    project ||
    pickBudgetProject(projects, {
      projectId: input.projectId || '',
      cwd,
    });
  const effective = resolveEffectiveBudget({
    settings: config.settings,
    project: budgetProject,
    request: input.budget && typeof input.budget === 'object' ? input.budget : null,
  });
  const budget = new RunBudget({
    limits: effective.limits,
    policy: effective.policy,
    projectId: budgetProject?.id || '',
  });
  // 参与者人数在建账时就已知，不等第一个任务开跑。上限写 3 而名单有 5 个人时，
  // 用户应该立刻看到「超了」，而不是跑到第三个人才停。
  budget.noteAgents(harnesses.map((item) => item.id));
  return budget;
}

/**
 * @param {object} input 运行请求（HTTP body / CLI 参数归一后的对象）
 * @param {{ config: object, projects: object, projectShares: object, store: object }} deps
 * @returns {object} spec：execution-ready 的参与者、范围、材料、权限与预算
 */
export function buildRunSpec(input, deps) {
  const { config } = deps;
  const { harnesses, effective } = selectHarnesses(input, config);
  const scope = resolveScope(input, deps);
  const { crossProject, crossSection } = resolveShared(input, {
    projectShares: deps.projectShares,
    projects: deps.projects,
    project: scope.project,
  });
  const dependsOn = resolveDependencies(input, deps.store);
  const prepared = resolveMaterials(input, {
    config,
    cwd: scope.cwd,
    effective,
    crossSection,
    prompt: scope.prompt,
  });
  const runtime = resolveRuntime(input, prepared.effective);
  const participantIds = prepared.effective.map((item) => item.id);
  const relaySegments = sanitizeRelaySegments(input.relaySegments, participantIds);
  if (relaySegments.length && scope.mode !== 'relay') {
    throw new HttpError(400, 'relaySegments 只能用于接力（relay）模式', 'relay_segments_mode_invalid');
  }
  const roundtableRoles = sanitizeRoundtableRoles(input.roundtableRoles, participantIds);
  if (roundtableRoles.length && scope.mode !== 'roundtable') {
    throw new HttpError(
      400,
      'roundtableRoles 只能用于圆桌（roundtable）模式',
      'roundtable_roles_mode_invalid',
    );
  }
  return {
    harnesses,
    ...scope,
    ...prepared,
    ...runtime,
    relaySegments,
    roundtableRoles,
    workspaceIsolation: resolveWorkspaceIsolation(input, config),
    crossProject,
    dependsOn,
    thread: resolveThread(input),
    askedTimeout: resolveTimeout(input),
    budget: resolveBudget(input, config, harnesses, {
      project: scope.project,
      cwd: scope.cwd,
      projects: deps.projects,
    }),
  };
}
