import path from 'node:path';
import { DEFAULT_ROUNDS, MAX_ROUNDS, clampInt } from './util.js';
import { authorizeCwd } from './security.js';
import { clampBudgetToCeiling } from './budget.js';
import { collectWorkspace, formatWorkspace } from './workspace.js';
import { isTerminal } from './status.js';
import {
  MCP_TOOL_ACTIONS,
  checkQuota,
  checkRunAccess,
  checkToolPermission,
  checkWorkspaceAccess,
  defaultMcpClient,
  scopeAllows,
} from './mcp-permissions.js';
import { fingerprintDispatch, idempotencyKeyValid } from './mcp-idempotency.js';

/**
 * MCP 工具的定义与执行（A-401 / A-402）。
 *
 * 从 `mcp.js` 抽出来的原因：原来 schema 与执行都硬编码在 stdio 循环里，
 * `callTool` 直接往 stdout 写，任何一条工具逻辑都没法在测试里跑。现在执行
 * 是纯函数（`runTool`），传输层只负责 JSON-RPC。
 *
 * 这里不做权限判断之外的信任假设：所有参数都当作不可信输入处理，项目、
 * 工作区、Harness 三类范围都要过 profile 的检查。
 */

const MAX_EVENT_PAGE = 200;

export const TOOLS = [
  {
    name: 'icolink_list_harnesses',
    description: '列出本机可用的 Agent harness，包含是否已安装、版本、凭据状态与用途说明。结果会按当前客户端的权限过滤。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'icolink_dispatch',
    description: '提交一条任务并立即返回 runId（默认异步）。之后用 icolink_get_run 查状态、icolink_get_events 读增量事件、icolink_cancel 取消。传 wait:true 可保持旧的阻塞行为。这是高权限入口：会在本机启动 CLI 并访问工作目录。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '要下发的任务指令' },
        harnesses: {
          type: 'array',
          items: { type: 'string' },
          description: 'harness id 列表；接力模式下顺序即执行顺序',
        },
        mode: {
          type: 'string',
          enum: ['broadcast', 'roundtable', 'relay', 'lead'],
          description: '协作模式，默认 broadcast。roundtable 是多轮互相回应的讨论，旧的 discuss 会归一到这里',
        },
        cwd: { type: 'string', description: '工作目录，必须位于允许的根目录内' },
        projectId: { type: 'string', description: '项目 id（P-309）；给了就只在该项目的文件范围内运行' },
        rounds: { type: 'integer', minimum: 1, maximum: MAX_ROUNDS, description: `圆桌的轮数，默认 ${DEFAULT_ROUNDS}` },
        synthesize: { type: 'boolean', description: '结束后是否让主管汇总，默认 true' },
        timeoutSec: { type: 'integer', minimum: 10, maximum: 3600, description: '单步超时秒数' },
        budget: {
          type: 'object',
          description: '这次运行的预算，例如 {"policy":"stop","limits":{"maxDurationMs":600000,"maxOutputChars":50000}}',
        },
        idempotencyKey: {
          type: 'string',
          description: '幂等键：同一个键重复提交只会创建一次运行，返回原来的 runId。8–128 个字符，允许字母数字与 _ : . -',
        },
        wait: {
          type: 'boolean',
          description: 'true 时阻塞到运行结束再返回（旧行为，A-401 第 10 条）；默认 false，立即返回 runId',
        },
        confirm: {
          type: 'boolean',
          description: '权限配置打开 requireConfirm 时，必须显式传 true',
        },
      },
      required: ['prompt', 'harnesses'],
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_get_run',
    description: '按 id 查询一次运行的状态与各 harness 的产出。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        projectId: { type: 'string', description: '项目 id；运行属于项目时必须带上，否则拒绝' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_get_events',
    description: '按游标读取一次运行的增量事件（状态变化：任务/步骤的排队、开始、完成、失败、重试）。用 afterSeq 避免重复返回；返回里的 nextSeq 作为下一次的游标。流式正文不在事件里，用 get_run 或 board_read。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        projectId: { type: 'string', description: '项目 id；运行属于项目时必须带上' },
        afterSeq: { type: 'integer', minimum: 0, description: '只返回 seq 大于它的记录；省略或 0 表示从头读' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_EVENT_PAGE, description: `本次最多返回多少条，默认 50，最大 ${MAX_EVENT_PAGE}` },
      },
      required: ['runId'],
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_cancel',
    description: '取消一次正在运行或排队的任务。停止是协作式的：进程收到中止信号后会走收尾，可能还需要一点时间才变成终态。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        projectId: { type: 'string', description: '项目 id；运行属于项目时必须带上' },
        confirm: {
          type: 'boolean',
          description: '权限配置打开 requireConfirm 时，必须显式传 true',
        },
      },
      required: ['runId'],
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_decide_budget',
    description: '一次运行因预算用尽挂起（run.budget.paused）时，授权追加预算（grant）或直接停止（deny）。只能对正在等授权的运行使用。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: '运行 id' },
        projectId: { type: 'string', description: '项目 id；运行属于项目时必须带上，否则拒绝' },
        action: { type: 'string', enum: ['grant', 'deny'], description: 'grant 追加预算继续；deny 停止' },
        limits: {
          type: 'object',
          description: 'grant 时追加的量，例如 {"maxDurationMs":600000,"maxOutputChars":50000}；省略则各项放宽一倍',
        },
      },
      required: ['runId', 'action'],
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_board_read',
    description: '读取一次运行的共享黑板：所有参与者（含各自派发的 subagent）的实时输出。运行中可反复调用以获取别人的最新进展。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: '运行 id；省略时取最近一次运行' },
        projectId: { type: 'string', description: '项目 id；省略 runId 时用来限定范围' },
        limitPerEntry: {
          type: 'integer',
          minimum: 400,
          maximum: 12000,
          description: '每个参与者最多返回多少字符，默认 4000',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_workspace_read',
    description: '读取一次运行的共享工作空间：任务状态、产物文件元数据、各 Agent 成果、知识与黑板摘要。只返回元数据，不读取文件正文；范围受项目与工作区权限约束。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: '运行 id；省略时取最近一次运行' },
        projectId: { type: 'string', description: '项目 id；给了就只在该项目内查找' },
      },
      additionalProperties: false,
    },
  },
];

export function formatRun(run, outputs = {}) {
  if (!run) return '找不到这次运行。';
  const lines = [
    `运行 ${run.id} · 状态 ${run.state}${run.outcome ? ` (${run.outcome})` : ''} · 模式 ${run.mode}`,
    `指令：${String(run.prompt || '').slice(0, 300)}`,
    `目录：${run.cwd}`,
  ];
  if (run.note) lines.push(`说明：${run.note}`);
  for (const step of run.steps) {
    lines.push('', `--- ${step.name} · ${step.state}${step.error ? ` · ${step.error}` : ''} ---`);
    lines.push(String(outputs[step.id] || step.output || '（无输出）').slice(0, 8000));
  }
  if (run.synthesis) {
    lines.push('', `=== 汇总 · ${run.synthesis.name} · ${run.synthesis.state} ===`);
    lines.push(String(outputs[run.synthesis.id] || run.synthesis.output || '（无汇总）').slice(0, 8000));
  }
  return lines.join('\n').slice(0, 24000);
}

function formatBoard(board) {
  if (!board) return '还没有黑板记录：这次运行可能刚创建，或已被清理。';
  const lines = [
    `协作黑板 ${board.runId}`,
    `目录：${board.dir}`,
    board.prompt ? `任务：${String(board.prompt).slice(0, 400)}` : '',
    '',
  ].filter(Boolean);
  for (const entry of board.entries || []) {
    const status = entry.status || 'waiting';
    lines.push(`--- ${entry.name}${entry.label ? ` · ${entry.label}` : ''} · ${status} · ${entry.chars || 0} 字 ---`);
    lines.push(String(entry.excerpt || '（暂无输出）').trim());
    lines.push('');
  }
  return lines.join('\n').slice(0, 30000);
}

/**
 * 判断一次工作空间读取是否越过项目边界（P-308）。
 *
 * 三条规则，缺一条都能被绕：
 * 1. 给了 projectId 就必须是合法形状（否则拼错的 id 会落到「不匹配」分支，
 *    报错文本看不出是拼错了还是没权限）；
 * 2. 给了 projectId 就必须与运行的归属一致；
 * 3. **没给 projectId 而运行属于某个项目 → 拒绝**。这条是之前缺的：
 *    只要知道 runId 就能读到别的项目的文件路径与知识条目。
 *
 * 单用户本地模式下这不算跨用户泄露，但「按项目隔离」是 P-309 的承诺，
 * 不能因为「反正都是同一个用户」就留一条静默的旁路。
 *
 * @returns {{ok: true} | {ok: false, code: string, message: string}}
 */
export function checkWorkspaceScope({ run, projectId = '' } = {}) {
  // 非字符串不能被当成「没给」：数字/对象 123 会被静默忽略，然后按无项目放行。
  if (projectId !== undefined && projectId !== null && typeof projectId !== 'string') {
    return { ok: false, code: 'project_id_invalid', message: '项目 id 必须是字符串。' };
  }
  const asked = typeof projectId === 'string' ? projectId.trim() : '';
  if (asked && !/^prj_[a-z0-9]{8,20}$/.test(asked)) {
    return { ok: false, code: 'project_id_invalid', message: '项目 id 格式不正确。' };
  }
  // 记录里的 projectId 只可能是字符串（写入路径都 sanitize 过）；万一不是，
  // 必须 fail-closed，不能把它当成「无项目」放行。
  if (run?.projectId !== undefined && run?.projectId !== null && typeof run.projectId !== 'string') {
    return { ok: false, code: 'project_mismatch', message: '这次运行的项目归属不可识别。' };
  }
  const runProject = typeof run?.projectId === 'string' ? run.projectId : '';
  if (asked && runProject !== asked) {
    return { ok: false, code: 'project_mismatch', message: '这次运行不属于该项目。' };
  }
  if (!asked && runProject) {
    return {
      ok: false,
      code: 'project_scope_required',
      message: '这次运行属于一个项目，请带上 projectId 再访问——只用 runId 会绕过项目边界。',
    };
  }
  return { ok: true };
}

/**
 * 按 runId / projectId 取一次运行，并统一做项目边界检查。
 *
 * 只修 `icolink_workspace_read` 是不够的：`get_run` 会回各 Agent 的正文、
 * `board_read` 会回黑板、`decide_budget` 甚至能对别的项目的运行追加预算。
 * 只要有一个入口只认 runId，项目边界就形同虚设。
 *
 * `latest` 用于「省略 runId 时取最近一次」：没声明项目时只能落到**不属于
 * 任何项目**的运行，否则就是拿默认行为绕过了边界。
 *
 * @returns {{run: object} | {error: string}}
 */
export function resolveScopedRun(core, { runId = '', projectId = '', latest = false } = {}) {
  if (projectId !== undefined && projectId !== null && typeof projectId !== 'string') {
    return { error: '项目 id 必须是字符串。' };
  }
  // runId 同理：0/false/[] 不能被当成「省略」去落到 latest。
  if (runId !== undefined && runId !== null && typeof runId !== 'string') {
    return { error: '运行 id 必须是字符串。' };
  }
  const asked = typeof projectId === 'string' ? projectId.trim() : '';
  const want = typeof runId === 'string' ? runId.trim() : '';
  let run = want ? core.store.get(want) : null;
  if (!run && !want && latest) {
    // 窗口要跟着保留上限走：上限调到 500 时只看最新 40 条，会让「省略 runId」
    // 在项目运行排在 40 条之外时错误地报「没有记录」。
    const window = Math.max(40, Number(core?.store?.storage?.maxRuns) || 40);
    const candidates = core.store.list(window);
    const hit = asked
      ? candidates.find((item) => item.projectId === asked)
      : candidates.find((item) => !item.projectId);
    run = hit ? core.store.get(hit.id) : null;
  }
  if (!run) {
    if (want) return { error: '找不到这次运行。' };
    return {
      error: asked
        ? '这个项目下还没有可读的运行记录。'
        : '还没有任何运行记录（不属于任何项目的运行才会在这里被默认选中；项目内的运行请带上 projectId）。',
    };
  }
  const scope = checkWorkspaceScope({ run, projectId: asked });
  if (!scope.ok) return { error: scope.message };
  return { run };
}

async function waitForRun(core, runId, timeoutMs, isCancelled) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // 客户端发了 notifications/cancelled：放弃等待，但**不**停任务。
    // 把「我不想等了」和「把任务停掉」分开，是两件事。
    if (isCancelled?.()) return null;
    const run = core.store.get(runId);
    if (!run) return null;
    if (isTerminal(run.state)) return run;
    // 预算挂起时永远等不到终态：继续轮询只会把一个「等待授权」的任务
    // 拖到超时，调用方还以为是卡死了。
    if (run.budget?.paused) return run;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return core.store.get(runId);
}

/**
 * 每个客户端的进程内配额计数。
 *
 * 只统计本进程发起的运行：跨进程共享计数需要额外的协调，而这里的目的是
 * 挡住「一个客户端狂发」，进程内的视角已经够用。
 */
export function createQuota(core) {
  const byClient = new Map();
  const stateOf = (id) => {
    if (!byClient.has(id)) byClient.set(id, { active: new Set(), times: [] });
    return byClient.get(id);
  };
  return {
    usage(clientId) {
      const state = stateOf(clientId);
      for (const runId of [...state.active]) {
        const run = core.store.get(runId);
        if (!run || isTerminal(run.state)) state.active.delete(runId);
      }
      const now = Date.now();
      state.times = state.times.filter((at) => now - at < 60_000);
      return { active: state.active.size, recent: state.times.length };
    },
    track(clientId, runId) {
      const state = stateOf(clientId);
      state.active.add(runId);
      state.times.push(Date.now());
    },
  };
}

/**
 * MCP 来源的预算不能比全局设置更宽（A-402 第 9 条的反面）。
 *
 * `resolveLimits` 的语义是「请求覆盖设置」，对界面上的用户是合理的；但
 * 一个有 dispatch 权限的客户端可以把 maxDurationMs 抬到 24 小时、把 policy
 * 从 stop 改成 continue，用户设置的保守预算当场失效。对 MCP 一律取更严格
 * 的那一个：数值取小，策略只能更保守。
 */
// 预算夹紧放在 budget.js：触发器（A-405）也要用同一套「只能更严」的规则。
const clampBudgetToSettings = (settings, requested) => (
  clampBudgetToCeiling(settings?.budget || {}, requested)
);
const clampLimits = (ceilingRaw, askedRaw) => (
  clampBudgetToCeiling({ limits: ceilingRaw || {} }, { limits: askedRaw || {} })?.limits || {}
);

/**
 * 判断一个真实目录是否落在给定根里。
 *
 * 历史运行的 cwd 可能已经被删掉，`authorizeCwd` 会失败；这时按字面路径比，
 * 不能因为「目录不在了」就让整条历史记录读不了。
 */
function rootOf(real, list) {
  // 空串/相对路径解析出来是「进程当前目录」，恰好落在某个 root 下就会
  // 把一条来源不明的运行放行。宁可直接拒绝。
  if (typeof real !== 'string' || !path.isAbsolute(real)) return null;
  try {
    return authorizeCwd(real, list).root;
  } catch {
    const target = path.resolve(real);
    return list
      .map((root) => path.resolve(root))
      .find((root) => target === root || target.startsWith(root + path.sep)) || null;
  }
}

function formatAccepted(run, { replayed = false } = {}) {
  if (!run) return '找不到这次运行：它可能在等待期间被清理了。';
  const projectHint = run.projectId ? `, projectId: "${run.projectId}"` : '';
  const lines = [
    replayed
      ? `同一个幂等键：返回已提交的运行 ${run.id}（没有重复启动）。`
      : `已提交运行 ${run.id}。任务在后台继续执行，不必等这次调用返回。`,
    `状态 ${run.state} · 模式 ${run.mode} · 目录 ${run.cwd}`,
    `指令：${String(run.prompt || '').slice(0, 200)}`,
    '',
    '接下来：',
    `- 状态与产出：icolink_get_run({ runId: "${run.id}"${projectHint} })`,
    `- 增量事件：icolink_get_events({ runId: "${run.id}"${projectHint}, afterSeq: 0 })`,
    `- 取消：icolink_cancel({ runId: "${run.id}"${projectHint} })`,
  ];
  return lines.join('\n');
}

/**
 * 执行一个 MCP 工具。
 *
 * @param {object} core createCore() 的产物
 * @param {string} name 工具名
 * @param {object} args 调用参数（不可信）
 * @param {{profile?: object, idempotency?: object, audit?: object}} ctx
 * @returns {Promise<{content: Array<{type: string, text: string}>, isError?: true}>}
 */
export async function runTool(core, name, args, ctx = {}) {
  // 缺身份必须拒绝。回落到 default（全权）是 fail-open：任何一个忘了传
  // profile 的调用点都会变成无限制入口。
  if (!ctx.profile || typeof ctx.profile !== 'object') {
    return { content: [{ type: 'text', text: '没有客户端身份，拒绝调用。' }], isError: true };
  }
  const profile = ctx.profile;
  // 工具名会被写进错误文本与审计；先截断，避免一个超长名字把日志撑大。
  const toolName = typeof name === 'string' ? name.slice(0, 80) : '';
  const action = Object.hasOwn(MCP_TOOL_ACTIONS, toolName) ? MCP_TOOL_ACTIONS[toolName] : '';
  let runId = '';
  let projectId = typeof args?.projectId === 'string' ? args.projectId.trim() : '';

  const done = (text, isError = false, code = '') => {
    ctx.audit?.recordCall?.({
      clientId: profile.id,
      tool: toolName,
      action,
      runId,
      projectId,
      ok: !isError,
      code: isError ? (code || 'error') : (code || 'ok'),
    });
    return isError
      ? { content: [{ type: 'text', text: String(text) }], isError: true }
      : { content: [{ type: 'text', text: String(text) }] };
  };

  if (!action) return done(`未知工具：${toolName}`, true, 'tool_unknown');
  // 入口层：动作权限、参数范围、高风险确认。必须在启动任何进程之前。
  const gate = checkToolPermission(profile, toolName, args);
  if (!gate.ok) return done(gate.message, true, gate.code);

  // 运行级边界：项目白名单。与 checkWorkspaceScope 是两层，谁都不能省。
  const scoped = (options = {}) => {
    const resolved = resolveScopedRun(core, options);
    if (resolved.error) return { error: resolved.error };
    const access = checkRunAccess(profile, resolved.run);
    if (!access.ok) return { error: access.message };
    // 工作区限制对「读」同样生效：只约束 dispatch 的话，一个被限制在 A 目录
    // 的客户端仍能读到 B 目录运行的 prompt 与产出，收窄形同虚设。
    const ws = checkWorkspaceAccess(profile, resolved.run.cwd, rootOf);
    if (!ws.ok) return { error: ws.message };
    return { run: resolved.run };
  };

  if (name === 'icolink_list_harnesses') {
    // probe:false：只读客户端不该因为「看一眼列表」就在本机起进程。
    const list = core.config.listHarnesses({ probe: false })
      .filter((item) => scopeAllows(profile.allow?.harnesses, item.id))
      .map((item) => ({
        id: item.id,
        name: item.name,
        detected: item.detected,
        version: item.version,
        authStatus: item.authStatus || 'none',
        note: item.note,
      }));
    return done(JSON.stringify({
      clientId: profile.id,
      filtered: profile.allow?.harnesses !== '*',
      harnesses: list,
    }, null, 2));
  }

  if (name === 'icolink_dispatch') {
    // 幂等：同一个键 + 同一份内容 → 直接返回原 runId，不重复启动 CLI。
    const key = typeof args.idempotencyKey === 'string' ? args.idempotencyKey.trim() : '';
    // 跨进程 replay：记录可能来自另一个 MCP 进程，本进程内存里没有这次运行。
    // 只查内存会把「已经提交过」误判成「记录被清理」，进而放行第二次启动。
    const findRun = (id) => (id
      ? (core.store.get(id) || core.store.storage?.readRun?.(id) || null)
      : null);
    let hash = '';
    if (key) {
      if (!idempotencyKeyValid(key)) {
        return done('幂等键格式不正确：8–128 个字符，只允许字母数字与 _ : . -', true, 'idempotency_key_invalid');
      }
      hash = fingerprintDispatch(args);
      // 先只读查一次：已提交过的直接返回，不必再做参数校验。真正的占位
      // 放在所有同步校验之后（见下面），否则参数写错一次就会把键锁住。
      const hit = ctx.idempotency?.lookup?.(key, hash);
      if (hit?.conflict) {
        return done(
          `幂等键 ${key} 已经用于另一次内容不同的提交。换一个键，或先确认原任务是否已完成。`,
          true,
          'idempotency_conflict',
        );
      }
      if (hit?.replayed) {
        const existing = findRun(hit.runId);
        if (existing) {
          runId = existing.id;
          projectId = existing.projectId || projectId;
          return done(formatAccepted(existing, { replayed: true }), false, 'idempotent_replay');
        }
        return done(
          `幂等键 ${key} 对应的运行 ${hit.runId} 已被清理。确认要重跑请换一个键。`,
          true,
          'idempotency_stale',
        );
      }
    }

    // 项目（P-309）：MCP 也必须走同一套范围校验。只在 HTTP 层限制，
    // MCP 就成了一条绕过项目文件范围的侧门。
    const rawProjectId = args.projectId;
    if (rawProjectId !== undefined && rawProjectId !== null && typeof rawProjectId !== 'string') {
      return done('项目 id 必须是字符串。', true, 'project_id_invalid');
    }
    const wantedProject = typeof rawProjectId === 'string' ? rawProjectId.trim() : '';
    projectId = wantedProject;
    let project = null;
    if (wantedProject) {
      if (!/^prj_[a-z0-9]{8,20}$/.test(wantedProject)) {
        return done('项目 id 不合法。', true, 'project_id_invalid');
      }
      project = core.projects?.get(wantedProject);
      if (!project) return done('找不到这个项目。', true, 'project_missing');
      if (project.archivedAt) return done('这个项目已归档，先取消归档再运行。', true, 'project_archived');
    }
    const roots = project
      ? core.projects.rootsFor(project, core.config.settings.workspaceRoots)
      : core.config.settings.workspaceRoots;
    if (!roots.length) {
      return done('项目的文件范围已失效，或全局没有可用的工作目录。', true, 'roots_empty');
    }

    let runCwd;
    try {
      runCwd = authorizeCwd(args.cwd || project?.cwd || roots[0], roots).real;
    } catch (error) {
      return done(String(error?.message || error), true, error?.code || 'cwd_forbidden');
    }
    // profile 额外收窄的工作区：必须在全局 roots 之内、且在这个客户端允许的范围内。
    const wsGate = checkWorkspaceAccess(profile, runCwd, (real, list) => {
      try {
        return authorizeCwd(real, list).root;
      } catch {
        return null;
      }
    });
    if (!wsGate.ok) return done(wsGate.message, true, wsGate.code);

    // 到这里参数已经全部校验完，可以占位了：第一个请求在 await start 挂起时，
    // 第二个同键请求如果只看落盘记录会以为「没提交过」，同一轮 CLI 会被启动两次。
    // 占位放在校验之后，参数错误就不会把一个键锁死。
    if (key) {
      const claim = ctx.idempotency?.claim?.(key, hash);
      if (claim?.error) {
        // 占位写不进磁盘：宁可拒绝提交，也不能启动一轮「记不住」的运行。
        return done(`无法记录幂等状态，已拒绝提交：${claim.error}`, true, 'idempotency_storage');
      }
      if (claim?.conflict) {
        return done(
          `幂等键 ${key} 已经用于另一次内容不同的提交。换一个键，或先确认原任务是否已完成。`,
          true,
          'idempotency_conflict',
        );
      }
      if (claim?.pending) {
        return done(
          `幂等键 ${key} 的上一次提交还在处理中。稍后用同一个键重试，或先查原运行的状态。`,
          true,
          'idempotency_in_flight',
        );
      }
      if (claim?.replayed) {
        const existing = findRun(claim.runId);
        if (existing) {
          runId = existing.id;
          projectId = existing.projectId || projectId;
          return done(formatAccepted(existing, { replayed: true }), false, 'idempotent_replay');
        }
        // 记录说「已经提交过」，运行却找不到（被清理 / 另一个进程的记录）。
        // 这里**不能**当作没提交过继续往下走：那正好会在 replay 无法解析时
        // 启动第二条运行。明确要求换一个键，比悄悄重跑安全。
        return done(
          `幂等键 ${key} 对应的运行 ${claim.runId} 已被清理。确认要重跑请换一个键。`,
          true,
          'idempotency_stale',
        );
      }
    }

    // 配额：同时进行的运行数与每分钟提交数。放在启动之前，不能先跑起来再拒。
    const quota = checkQuota(profile, ctx.quota?.usage(profile.id) || { active: 0, recent: 0 });
    if (!quota.ok) {
      // claim 已经写了占位（内存 pending + 磁盘 pending 行）。配额拒绝说明
      // 这一趟根本没启动，必须撤销——否则同一个键会被判成「上一次还在处理中」
      // 锁死五分钟，名额空出来也提交不了。
      if (key) ctx.idempotency?.abort?.(key);
      return done(quota.message, true, quota.code);
    }

    // 超时先夹到与 schema 一致的区间：`timeoutSec: 1e400` 经 JSON 解析是
    // Infinity，不夹的话 wait 的 deadline 也变成 Infinity。
    const timeoutSec = clampInt(args.timeoutSec, 10, 3600, 300);
    let run;
    try {
      run = await core.orchestrator.start({
        prompt: args.prompt,
        harnessIds: args.harnesses,
        mode: args.mode,
        cwd: runCwd,
        projectId: project?.id || '',
        rounds: args.rounds,
        synthesize: args.synthesize,
        timeoutMs: args.timeoutSec ? timeoutSec * 1000 : undefined,
        // MCP 来源的预算只能比全局更严，不能靠参数把用户的预算闸抬掉。
        budget: clampBudgetToSettings(core.config.settings, args.budget),
      });
    } catch (error) {
      // 启动失败要把占位撤掉，否则同一个键在 TTL 内再也不能重试。
      if (key) ctx.idempotency?.abort?.(key);
      throw error;
    }
    runId = run.id;
    projectId = run.projectId || projectId;
    ctx.quota?.track(profile.id, run.id);
    const committed = key ? ctx.idempotency?.commit?.(key, run.id, hash) : null;
    // 运行已经起来了，不能因为「记录没写进去」谎报提交失败（客户端会重试，
    // 反而真的跑两轮）；但必须把降级说清楚，不能让它以为幂等保护生效了。
    const storageNote = committed && committed.ok === false
      ? `\n\n注意：运行已启动，但幂等记录写入失败（${committed.error}）。本进程内同键仍会复用；`
        + '重启或换进程后，同一个键可能重复提交。'
      : '';

    // 第 10 条：旧的阻塞调用仍要能用。默认立即返回 runId。
    if (args.wait === true) {
      const idleMs = timeoutSec * 1000;
      const final = await waitForRun(
        core,
        run.id,
        // 与 runner 的硬上限对齐：允许一步合法地跑到 max(3 × 空闲, 30 分钟)。
        Math.max(idleMs * 3, 30 * 60_000) + 60_000,
        ctx.isCancelled,
      );
      if (!final) {
        return done(
          `客户端取消了等待；运行 ${run.id} 仍在后台继续。用 get_run 查询，或 cancel 停止它。`,
          false,
          'wait_cancelled',
        );
      }
      // 没有 read 权限时只回状态：产出正文是 read 闸管的事，wait 不能变成旁路。
      if (profile.actions?.read !== true) return done(formatAccepted(final), false, 'ok');
      return done(formatRun(final), false, 'ok');
    }
    return done(
      `${formatAccepted(run)}${storageNote}`,
      false,
      committed?.ok === false ? 'accepted_degraded' : 'accepted',
    );
  }

  if (name === 'icolink_get_run') {
    const resolved = scoped({ runId: args.runId, projectId: args.projectId });
    if (resolved.error) return done(resolved.error, true, 'scope');
    const run = resolved.run;
    runId = run.id;
    projectId = run.projectId || projectId;
    const outputs = {};
    for (const step of run.steps) outputs[step.id] = step.output;
    if (run.synthesis) outputs[run.synthesis.id] = run.synthesis.output;
    return done(formatRun(run, outputs));
  }

  if (name === 'icolink_get_events') {
    const resolved = scoped({ runId: args.runId, projectId: args.projectId });
    if (resolved.error) return done(resolved.error, true, 'scope');
    const run = resolved.run;
    runId = run.id;
    projectId = run.projectId || projectId;

    const asked = Number(args.afterSeq);
    const after = Number.isFinite(asked) && asked > 0 ? Math.trunc(asked) : 0;
    const limit = clampInt(args.limit, 1, MAX_EVENT_PAGE, 50);
    const all = Array.isArray(run.events) ? run.events : [];
    const firstSeq = Number(all[0]?.seq) || 0;
    // 事件只保留最近 200 条：游标比第一条还小，说明中间有事件已经被裁掉。
    // 必须显式告诉调用方，不能让它以为「没有新事件」。
    //
    // 初读（after=0）同样要判：现存事件从 seq=101 开始时，返回 trimmed:false
    // 会让调用方以为「从头看过了」，而 1..100 早就没了。
    const trimmed = all.length > 0 && firstSeq > after + 1;
    const cursorAhead = after > (Number(run.seq) || 0);
    const matched = all.filter((event) => (Number(event.seq) || 0) > after);
    const page = matched.slice(0, limit);
    const nextSeq = page.length ? (Number(page[page.length - 1].seq) || after) : after;
    return done(JSON.stringify({
      runId: run.id,
      state: run.state,
      seq: Number(run.seq) || 0,
      afterSeq: after,
      nextSeq,
      hasMore: matched.length > page.length,
      trimmed,
      cursorAhead,
      events: page,
    }, null, 2), false, trimmed ? 'trimmed' : 'ok');
  }

  if (name === 'icolink_cancel') {
    const resolved = scoped({ runId: args.runId, projectId: args.projectId });
    if (resolved.error) return done(resolved.error, true, 'scope');
    const run = resolved.run;
    runId = run.id;
    projectId = run.projectId || projectId;
    try {
      const result = core.orchestrator.cancel(run.id);
      return done([
        `已请求停止运行 ${result.id} · 状态 ${result.state}`,
        result.note ? `说明：${result.note}` : '',
        '停止是协作式的：进程收到中止信号后会走收尾，稍后再查一次状态。',
      ].filter(Boolean).join('\n'));
    } catch (error) {
      return done(String(error?.message || error), true, error?.code || 'cancel_failed');
    }
  }

  if (name === 'icolink_decide_budget') {
    const resolved = scoped({ runId: args.runId, projectId: args.projectId });
    if (resolved.error) return done(resolved.error, true, 'scope');
    runId = resolved.run.id;
    projectId = resolved.run.projectId || projectId;
    if (args.action !== 'grant' && args.action !== 'deny') {
      return done('action 只能是 grant 或 deny。', true, 'action_invalid');
    }
    try {
      const result = args.action === 'grant'
        ? core.orchestrator.grantBudget(
          runId,
          // 追加预算同样不能超过全局设置：否则有 budget 权限的客户端可以
          // 一次一次把上限抬到 spec 的最大值。
          clampLimits(
            core.config.settings?.budget?.limits || {},
            args.limits && typeof args.limits === 'object' ? args.limits : {},
          ),
        )
        : core.orchestrator.denyBudget(runId, 'MCP 客户端选择停止');
      // 只回状态与预算：这个动作不需要 read 权限，返回正文就成了 read 的旁路。
      const final = result.run;
      return done([
        `运行 ${final.id} · 状态 ${final.state}`,
        final.budget?.limits ? `预算上限：${JSON.stringify(final.budget.limits)}` : '',
        args.action === 'grant' ? '已追加预算，任务会继续。' : '已停止。',
      ].filter(Boolean).join('\n'));
    } catch (error) {
      return done(String(error?.message || error), true, error?.code || 'budget_failed');
    }
  }

  if (name === 'icolink_board_read') {
    if (!core.board) return done('共享黑板未启用。', true, 'board_disabled');
    const resolved = scoped({ runId: args.runId, projectId: args.projectId, latest: true });
    if (resolved.error) return done(resolved.error, true, 'scope');
    runId = resolved.run.id;
    projectId = resolved.run.projectId || projectId;
    const limit = Number.isFinite(Number(args.limitPerEntry))
      ? Math.max(400, Math.min(12000, Number(args.limitPerEntry)))
      : 4000;
    const board = core.board.snapshot(runId, { limitPerEntry: limit });
    return done(formatBoard(board), !board, board ? 'ok' : 'board_missing');
  }

  if (name === 'icolink_workspace_read') {
    const resolved = scoped({ runId: args.runId, projectId: args.projectId, latest: true });
    if (resolved.error) return done(resolved.error, true, 'scope');
    const run = resolved.run;
    runId = run.id;
    projectId = run.projectId || projectId;
    try {
      // MCP 读不冻结：冻结是「把这一刻写进磁盘」，应该由用户打开工作空间时触发，
      // 一个只读调用不该产生写入。
      const result = await collectWorkspace(core, run, { freeze: false });
      return done(formatWorkspace(result.workspace));
    } catch (error) {
      return done(String(error?.message || error), true, error?.code || 'workspace_failed');
    }
  }

  return done(`未知工具：${name}`, true, 'tool_unknown');
}
