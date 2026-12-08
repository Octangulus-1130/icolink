import { createInterface } from 'node:readline';
import { DEFAULT_ROUNDS, MAX_ROUNDS } from './util.js';
import { APP_VERSION } from './appinfo.js';
import { authorizeCwd } from './security.js';
import { collectWorkspace, formatWorkspace } from './workspace.js';
import { isTerminal } from './status.js';

const PROTOCOL_VERSION = '2024-11-05';

const TOOLS = [
  {
    name: 'icolink_list_harnesses',
    description: '列出本机可用的 Agent harness，包含是否已安装、版本、凭据状态与用途说明。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'icolink_dispatch',
    description: '把一条任务指令下发给多个本地 harness，按指定协作模式执行，等结束后返回各自产出与汇总结果。这是高权限入口：会在本机启动 CLI 并访问工作目录，只应接入可信的 MCP 客户端。',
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
      properties: { runId: { type: 'string' } },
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

function formatRun(run, outputs = {}) {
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

async function waitForRun(core, runId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = core.store.get(runId);
    if (!run) return null;
    if (isTerminal(run.state)) return run;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return core.store.get(runId);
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

/** 最小可用的 MCP stdio 服务：换行分隔 JSON-RPC，只实现工具相关方法。 */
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
  const asked = typeof projectId === 'string' ? projectId.trim() : '';
  if (asked && !/^prj_[a-z0-9]{8,20}$/.test(asked)) {
    return { ok: false, code: 'project_id_invalid', message: '项目 id 格式不正确。' };
  }
  const runProject = typeof run?.projectId === 'string' ? run.projectId : '';
  if (asked && runProject !== asked) {
    return { ok: false, code: 'project_mismatch', message: '这次运行不属于该项目。' };
  }
  if (!asked && runProject) {
    return {
      ok: false,
      code: 'project_scope_required',
      message: '这次运行属于一个项目，请带上 projectId 再读——只用 runId 会绕过项目边界。',
    };
  }
  return { ok: true };
}

export function startMcpServer({ core }) {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

  async function callTool(id, params) {
    const name = params?.name;
    const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};

    if (name === 'icolink_list_harnesses') {
      const list = core.config.listHarnesses().map((item) => ({
        id: item.id,
        name: item.name,
        detected: item.detected,
        version: item.version,
        authStatus: item.authStatus || 'none',
        note: item.note,
      }));
      reply(id, { content: [{ type: 'text', text: JSON.stringify(list, null, 2) }] });
      return;
    }

    if (name === 'icolink_dispatch') {
      // 项目（P-309）：MCP 也必须走同一套范围校验。只在 HTTP 层限制，
      // MCP 就成了一条绕过项目文件范围的侧门。
      const projectId = typeof args.projectId === 'string' ? args.projectId : '';
      let project = null;
      if (projectId) {
        if (!/^prj_[a-z0-9]{8,20}$/.test(projectId)) {
          reply(id, { content: [{ type: 'text', text: '项目 id 不合法。' }], isError: true });
          return;
        }
        project = core.projects?.get(projectId);
        if (!project) {
          reply(id, { content: [{ type: 'text', text: '找不到这个项目。' }], isError: true });
          return;
        }
        if (project.archivedAt) {
          reply(id, { content: [{ type: 'text', text: '这个项目已归档，先取消归档再运行。' }], isError: true });
          return;
        }
      }
      const roots = project
        ? core.projects.rootsFor(project, core.config.settings.workspaceRoots)
        : core.config.settings.workspaceRoots;
      if (!roots.length) {
        reply(id, {
          content: [{ type: 'text', text: '项目的文件范围已失效，或全局没有可用的工作目录。' }],
          isError: true,
        });
        return;
      }
      const runCwd = authorizeCwd(args.cwd || project?.cwd || roots[0], roots).real;
      const run = await core.orchestrator.start({
        prompt: args.prompt,
        harnessIds: args.harnesses,
        mode: args.mode,
        cwd: runCwd,
        projectId: project?.id || '',
        rounds: args.rounds,
        synthesize: args.synthesize,
        timeoutMs: args.timeoutSec ? args.timeoutSec * 1000 : undefined,
      });
      const idleMs = (args.timeoutSec || 300) * 1000;
      const final = await waitForRun(
        core,
        run.id,
        // 必须跟 runner 的硬上限对齐。runner 允许一步合法地跑到
        // max(3 × 空闲, 30 分钟)；等待这边若只按「空闲 + 1 分钟」算，
        // 一个真的要跑 30 分钟的任务在 MCP 侧 6 分钟就返回「还在跑」，
        // 客户端拿到的是半截结果，还会以为是这边卡死了。
        Math.max(idleMs * 3, 30 * 60_000) + 60_000,
      );
      reply(id, { content: [{ type: 'text', text: formatRun(final) }] });
      return;
    }

    if (name === 'icolink_get_run') {
      const run = core.store.get(String(args.runId || ''));
      if (!run) {
        reply(id, { content: [{ type: 'text', text: '找不到这次运行。' }], isError: true });
        return;
      }
      const outputs = {};
      for (const step of run.steps) outputs[step.id] = step.output;
      if (run.synthesis) outputs[run.synthesis.id] = run.synthesis.output;
      reply(id, { content: [{ type: 'text', text: formatRun(run, outputs) }] });
      return;
    }

    if (name === 'icolink_decide_budget') {
      const runId = String(args.runId || '');
      try {
        const result = args.action === 'grant'
          ? core.orchestrator.grantBudget(runId, args.limits && typeof args.limits === 'object' ? args.limits : {})
          : core.orchestrator.denyBudget(runId, 'MCP 客户端选择停止');
        const run = result.run;
        reply(id, { content: [{ type: 'text', text: `${formatRun(run)}` }] });
      } catch (error) {
        reply(id, { content: [{ type: 'text', text: String(error?.message || error) }], isError: true });
      }
      return;
    }

    if (name === 'icolink_board_read') {
      if (!core.board) {
        reply(id, { content: [{ type: 'text', text: '共享黑板未启用。' }], isError: true });
        return;
      }
      let runId = typeof args.runId === 'string' ? args.runId : '';
      if (!runId) {
        const latest = core.store.list(1)[0];
        runId = latest?.id || '';
      }
      if (!runId) {
        reply(id, { content: [{ type: 'text', text: '还没有任何运行记录。' }], isError: true });
        return;
      }
      const limit = Number.isFinite(Number(args.limitPerEntry))
        ? Math.max(400, Math.min(12000, Number(args.limitPerEntry)))
        : 4000;
      const board = core.board.snapshot(runId, { limitPerEntry: limit });
      reply(id, { content: [{ type: 'text', text: formatBoard(board) }], isError: !board });
      return;
    }

    if (name === 'icolink_workspace_read') {
      const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
      let runId = typeof args.runId === 'string' ? args.runId : '';
      if (!runId) {
        const candidates = core.store.list(40);
        // 没给 runId 时的兜底也要守边界：不声明项目就只能读「不属于任何项目」的运行。
        const latest = projectId
          ? candidates.find((run) => run.projectId === projectId)
          : candidates.find((run) => !run.projectId);
        runId = latest?.id || '';
      }
      if (!runId) {
        reply(id, {
          content: [{
            type: 'text',
            text: projectId
              ? '这个项目下还没有可读的运行记录。'
              : '还没有任何运行记录（不属于任何项目的运行才会在这里被默认选中；项目内的运行请带上 projectId）。',
          }],
          isError: true,
        });
        return;
      }
      const run = core.store.get(runId);
      if (!run) {
        reply(id, { content: [{ type: 'text', text: '找不到这次运行。' }], isError: true });
        return;
      }
      // 项目边界（P-308）：以前只在「给了 projectId 且不匹配」时拒绝，
      // 于是只给 runId 就能跨项目读。现在三项都校验。
      const scope = checkWorkspaceScope({ run, projectId });
      if (!scope.ok) {
        reply(id, { content: [{ type: 'text', text: scope.message }], isError: true });
        return;
      }
      try {
        const result = await collectWorkspace(core, run, { freeze: isTerminal(run.state) });
        reply(id, { content: [{ type: 'text', text: formatWorkspace(result.workspace) }] });
      } catch (error) {
        reply(id, { content: [{ type: 'text', text: String(error?.message || error) }], isError: true });
      }
      return;
    }

    reply(id, { content: [{ type: 'text', text: `未知工具：${name}` }], isError: true });
  }

  async function handle(message) {
    const { id, method, params } = message;
    try {
      if (method === 'initialize') {
        reply(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'icolink', version: APP_VERSION },
        });
        return;
      }
      if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
      if (method === 'ping') {
        reply(id, {});
        return;
      }
      if (method === 'tools/list') {
        reply(id, { tools: TOOLS });
        return;
      }
      if (method === 'tools/call') {
        await callTool(id, params);
        return;
      }
      if (id !== undefined) fail(id, -32601, `未知方法：${method}`);
    } catch (error) {
      const text = error?.message || '执行失败';
      if (id !== undefined) {
        reply(id, { content: [{ type: 'text', text: `失败：${text}` }], isError: true });
      }
    }
  }

  rl.on('line', (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object' || typeof message.method !== 'string') return;
    handle(message);
  });
}
