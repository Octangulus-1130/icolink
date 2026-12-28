/* eslint-disable complexity -- MCP 工具权限集中检查动作/范围/确认门。 */
import {
  appendFileSync,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { clampInt } from './util.js';

/**
 * MCP 客户端的权限模型（A-402）。
 *
 * 为什么身份不能来自协议本身：MCP 的 initialize 里带的 `clientInfo.name`
 * 是客户端**自称**的，任何一个进程都能写成 "claude"。真正可信的边界是
 * 「用户在自己的 MCP 客户端里怎么配置启动命令」——所以身份由启动参数
 * `--client <id>`（或环境变量）决定，配置文件里为每个 id 写一份权限。
 *
 * 默认给 `default`：与升级前完全等价（读写都允许、不要求确认）。收紧是
 * 可选项而不是默认值，否则所有既有接入在升级当天一起失效。要最小权限，
 * 就为每个接入方建一个 profile 并打开 requireConfirm。
 */

/** 动作是权限的最小单位：只读、建任务、取消、动预算。 */
export const MCP_ACTIONS = Object.freeze(['read', 'dispatch', 'cancel', 'budget']);

/** 工作流权限与原有动作分开存放，旧权限配置不需要迁移即可继续保持原有行为。 */
export const MCP_WORKFLOW_ACTIONS = Object.freeze(['workflow:read', 'workflow:run']);

/** 工具 → 动作。未知工具一律拒绝（fail-closed）。 */
export const MCP_TOOL_ACTIONS = Object.freeze({
  icolink_list_harnesses: 'read',
  icolink_get_run: 'read',
  icolink_get_events: 'read',
  icolink_board_read: 'read',
  icolink_workspace_read: 'read',
  icolink_dispatch: 'dispatch',
  icolink_cancel: 'cancel',
  icolink_decide_budget: 'budget',
  icolink_workflows_list: 'workflow:read',
  icolink_workflow_preview: 'workflow:read',
  icolink_workflow_run: 'workflow:run',
  icolink_threads_create: 'dispatch',
  icolink_draft_get: 'read',
  icolink_draft_apply_patch: 'dispatch',
  icolink_draft_patch: 'dispatch',
  icolink_draft_undo: 'dispatch',
  icolink_draft_versions: 'read',
  icolink_modules_list: 'read',
  icolink_draft_confirm_run: 'dispatch',
  icolink_draft_run: 'dispatch',
  icolink_draft_update: 'dispatch',
  icolink_threads_list: 'read',
  icolink_thread_get: 'read',
  icolink_automations_list: 'read',
  icolink_automations_fire: 'dispatch',
  icolink_inbox_list: 'read',
  icolink_inbox_resolve: 'dispatch',
  icolink_nodes_decide: 'dispatch',
  icolink_nodes_rerun: 'dispatch',
  icolink_nodes_reassign: 'dispatch',
  icolink_nodes_steer: 'dispatch',
});

const WORKFLOW_ID_RE = /^wf_[a-z0-9]{8,16}$/;
const MAX_WORKFLOW_IDS = 64;

export const MCP_MODES = Object.freeze(['broadcast', 'roundtable', 'relay', 'lead']);
export const MCP_WILDCARD = '*';
export const MAX_MCP_CLIENTS = 24;
const MAX_CALLS = 500;
const MAX_CHANGES = 200;
const CLIENT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;

/**
 * 用户的默认身份：没有 `--client` 时使用。
 *
 * `implicit: true` 会被记进审计，用来区分「用户显式配了权限」与
 * 「还按老方式在用」。这条记录是后续收紧权限时唯一的依据。
 *
 * @returns {import('./types.js').McpClientProfile}
 */
export function defaultMcpClient() {
  return {
    id: 'default',
    name: '默认（未指定客户端，只读）',
    implicit: true,
    allow: {
      harnesses: MCP_WILDCARD,
      projects: MCP_WILDCARD,
      workspaceRoots: [],
      modes: MCP_WILDCARD,
    },
    // 没有显式身份时只读：`icolink mcp` 面对的是可能被提示注入的模型，
    // 「默认什么都能干」等于把派发、取消、预算调整的决定权交给它。
    // 要跑任务就建一个具名客户端，按需开放 dispatch / cancel / budget。
    actions: {
      read: true,
      dispatch: false,
      cancel: false,
      budget: false,
    },
    // 工作流权限是新增能力：默认身份不自动获得，必须显式声明。
    workflows: {
      read: false,
      run: false,
      allowedIds: [],
      projects: null,
      requireConfirm: true,
    },
    // 内置身份也要有配额：它是「升级前等价」的默认，不是「无限」。
    limits: { maxActiveRuns: 12, maxDispatchesPerMinute: 60 },
    requireConfirm: true,
  };
}

const isWildcard = (value) => value === MCP_WILDCARD;

/** 字符串数组或 `*`；非法项丢弃，不是整条拒绝。 */
function sanitizeScope(value, { maxItems, maxLength, pattern = null, allowed = null }) {
  if (isWildcard(value)) return MCP_WILDCARD;
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const text = item.trim();
    if (!text || text.length > maxLength) continue;
    if (pattern && !pattern.test(text)) continue;
    if (allowed && !allowed.includes(text)) continue;
    seen.add(text);
    if (seen.size >= maxItems) break;
  }
  return [...seen];
}

function sanitizeActions(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const actions = {};
  // 只认真正的 true：字符串 "yes"、1 都不该把一道闸打开。
  for (const action of MCP_ACTIONS) actions[action] = source[action] === true;
  return actions;
}

function sanitizeWorkflowIds(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    // 只接受确切的模板 id；'*'、前缀或原型键名不会变成通配授权。
    if (!WORKFLOW_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_WORKFLOW_IDS) break;
  }
  return out;
}

function sanitizeWorkflows(raw) {
  const rawWorkflows = raw?.workflows;
  const source =
    rawWorkflows && typeof rawWorkflows === 'object' && !Array.isArray(rawWorkflows) ? rawWorkflows : {};
  // 兼容把新动作写在 actions 里的配置（actions["workflow:read"]）。
  const legacyActions =
    raw?.actions && typeof raw.actions === 'object' && !Array.isArray(raw.actions) ? raw.actions : {};
  const flag = (key) => source[key] === true || legacyActions[`workflow:${key}`] === true;
  const rawProjects = source.projects ?? raw?.allow?.workflowProjects;
  const projects =
    rawProjects === undefined || rawProjects === null
      ? null
      : sanitizeScope(rawProjects, {
          maxItems: 24,
          maxLength: 30,
          pattern: /^prj_[a-z0-9]{8,20}$/,
        });
  const rawIds =
    source.allowedIds ??
    (Array.isArray(rawWorkflows) ? rawWorkflows : null) ??
    raw?.allow?.workflows ??
    raw?.workflowIds;
  return {
    read: flag('read'),
    run: flag('run'),
    allowedIds: sanitizeWorkflowIds(rawIds),
    projects,
    requireConfirm: source.requireConfirm === true || raw?.workflowRequireConfirm === true,
  };
}

/**
 * 单条客户端配置。
 *
 * id 只允许小写：Windows 的文件系统与 URL 都不区分大小写，允许大写会让
 * 「Work / work」变成两个看起来一样、权限却不同的身份。
 */
/**
 * 把一份不可信的配置收敛成权限画像；id 不合法时返回 null（整条拒绝）。
 *
 * @param {object} raw
 * @returns {import('./types.js').McpClientProfile|null}
 */
export function sanitizeMcpClient(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim().toLowerCase() : '';
  if (!CLIENT_ID_RE.test(id)) return null;
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 60) : '';
  return {
    id,
    name: name || id,
    implicit: false,
    allow: {
      harnesses: sanitizeScope(raw.allow?.harnesses, {
        maxItems: 16,
        maxLength: 40,
        pattern: /^[A-Za-z0-9_-]{1,40}$/,
      }),
      projects: sanitizeScope(raw.allow?.projects, {
        maxItems: 24,
        maxLength: 30,
        pattern: /^prj_[a-z0-9]{8,20}$/,
      }),
      // 工作区根：只做形状检查（长度/数量）。它是否真的在全局根以内，
      // 要等实际请求时对真实路径比对——配置加载时 realpath 可能失败，
      // 一次磁盘抖动不该把整份权限表判死。
      workspaceRoots: sanitizeScope(raw.allow?.workspaceRoots, {
        maxItems: 8,
        maxLength: 400,
      }),
      modes: sanitizeScope(raw.allow?.modes, {
        maxItems: MCP_MODES.length,
        maxLength: 20,
        allowed: MCP_MODES,
      }),
    },
    actions: sanitizeActions(raw.actions),
    // 缺新字段时 read/run 都是 false、白名单为空：旧配置默认拒绝工作流调用。
    workflows: sanitizeWorkflows(raw),
    // 配额：0 表示不限。默认值不改变正常用法，只挡住「一个客户端狂发」。
    limits: {
      maxActiveRuns: clampInt(raw.limits?.maxActiveRuns, 0, 64, 8),
      maxDispatchesPerMinute: clampInt(raw.limits?.maxDispatchesPerMinute, 0, 600, 30),
    },
    requireConfirm: raw.requireConfirm === true,
  };
}

export function sanitizeMcpClients(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const client = sanitizeMcpClient(item);
    // default 是内置身份，配置里不能再造一个同名、权限却不同的 profile。
    if (!client || client.id === 'default' || seen.has(client.id)) continue;
    seen.add(client.id);
    out.push(client);
    if (out.length >= MAX_MCP_CLIENTS) break;
  }
  return out;
}

export function findMcpClient(clients, id) {
  if (!Array.isArray(clients) || typeof id !== 'string' || !id) return null;
  return clients.find((client) => client.id === id) || null;
}

/**
 * 解析这次进程用的身份。
 *
 * 指定了不存在的 id 时**不能**回落到 default：那等于把「我把这个客户端
 * 限制成只读」变成「它拥有全部权限」，而且用户看不到任何报错。
 *
 * @returns {{client: import('./types.js').McpClientProfile, implicit: boolean}|{error: string}}
 */
export function resolveMcpClient(clients, id) {
  const wanted = typeof id === 'string' ? id.trim().toLowerCase() : '';
  if (!wanted) return { client: defaultMcpClient(), implicit: true };
  if (wanted === 'default') return { client: defaultMcpClient(), implicit: false };
  if (!CLIENT_ID_RE.test(wanted)) {
    return { error: `客户端 id 不合法：${wanted}（只允许小写字母、数字、- 和 _，2–32 个字符）` };
  }
  const client = findMcpClient(clients, wanted);
  if (!client) {
    const known = (Array.isArray(clients) ? clients : []).map((item) => item.id);
    return {
      error:
        `没有名为 ${wanted} 的 MCP 客户端配置。` +
        (known.length ? `已有：${known.join('、')}。` : '先执行 icolink mcp-clients add 创建。'),
    };
  }
  return { client, implicit: false };
}

/** `*` 或数组：调用方据此判断「是否限定范围」。 */
export function scopeAllows(scope, value) {
  if (isWildcard(scope)) return true;
  if (!Array.isArray(scope)) return false;
  return scope.includes(value);
}

/**
 * 项目范围的判断比通用列表多一档：「无项目」。
 *
 * 语义必须固定，否则「配了 []」会被两种读法各自解释成完全相反的意思：
 * - `'*'`            任意项目 + 无项目
 * - `[]`             只允许无项目的运行
 * - `['prj_a']`      只允许 prj_a，不允许无项目（白名单就是白名单）
 *
 * 空数组不能直接交给 scopeAllows：它查的是 `includes('')`，永远为 false，
 * 结果就是「配了 [] 的客户端连无项目运行都跑不了」。
 */
export function projectAllowed(scope, projectId) {
  if (isWildcard(scope)) return true;
  if (!Array.isArray(scope)) return false;
  if (!projectId) return scope.length === 0;
  return scope.includes(projectId);
}

export function workflowIdValid(value) {
  return typeof value === 'string' && WORKFLOW_ID_RE.test(value.trim());
}

/** 工作流动作：新字段 workflows.read/run 或旧写法 actions['workflow:read']. */
export function workflowActionAllowed(profile, action) {
  if (action !== 'workflow:read' && action !== 'workflow:run') return false;
  const key = action === 'workflow:read' ? 'read' : 'run';
  if (profile?.workflows?.[key] === true) return true;
  if (profile?.actions && typeof profile.actions === 'object') {
    return profile.actions[action] === true;
  }
  return false;
}

/**
 * 工作流白名单必须是精确 id 数组；'*'、字符串或非数组一律视为未授权，
 * 防止把通配或原型键名当成授权绕过。
 */
export function workflowAllowed(profile, workflowId) {
  if (!workflowIdValid(workflowId)) return false;
  const raw = profile?.workflows;
  const list =
    raw && Array.isArray(raw.allowedIds)
      ? raw.allowedIds
      : Array.isArray(raw)
        ? raw
        : (profile?.allow?.workflows ?? profile?.workflowIds);
  if (!Array.isArray(list)) return false;
  const wanted = workflowId.trim();
  return list.some((item) => typeof item === 'string' && item === wanted);
}

/**
 * 工作流项目范围 = allow.projects ∩ workflows.projects。
 *
 * workflows.projects 只能进一步收窄，不能扩大 allow.projects；未配置（null）
 * 表示沿用 allow.projects。格式异常的值 fail-closed。
 */
export function workflowProjectAllowed(profile, projectId) {
  if (!projectAllowed(profile?.allow?.projects, projectId)) return false;
  const scoped = profile?.workflows?.projects;
  if (scoped === null || scoped === undefined) return true;
  if (scoped === MCP_WILDCARD || Array.isArray(scoped)) return projectAllowed(scoped, projectId);
  return false;
}

function deny(code, message) {
  return { ok: false, code, message };
}

/**
 * 入口层检查：这个身份能不能调用这个工具、参数是否越出它的范围。
 *
 * 项目与工作区的**运行级**边界在 `checkRunAccess` / 调用方做，这里只看
 * 请求参数本身——参数检查必须发生在启动 CLI 之前，不能让越权的 dispatch
 * 先跑起来再拒绝。
 *
 * @param {object} profile 由 sanitizeMcpClient / defaultMcpClient 产出
 * @param {string} toolName
 * @param {object} args
 */
export function checkToolPermission(profile, toolName, args = {}) {
  // 直接调用这个库函数时可能传 null：归一成空对象，别在 `args.harnesses` 上抛。
  args = args && typeof args === 'object' ? args : {};
  // 缺 profile 不能回落到「全权 default」：那是 fail-open，任何一个忘了传
  // 身份的调用点都会变成无限制入口。身份由传输层显式给出。
  if (!profile || typeof profile !== 'object') {
    return deny('client_missing', '没有客户端身份，拒绝调用。');
  }
  // 用 hasOwn 而不是直接取属性：`constructor`、`__proto__` 会命中原型链，
  // 拿到的不是动作名而是一个函数/对象。
  const action = Object.hasOwn(MCP_TOOL_ACTIONS, toolName) ? MCP_TOOL_ACTIONS[toolName] : '';
  if (!action) return deny('tool_unknown', `未知工具：${toolName}`);
  const client = profile;
  const isWorkflowAction = action === 'workflow:read' || action === 'workflow:run';
  if (isWorkflowAction) {
    if (!workflowActionAllowed(client, action)) {
      return deny('action_forbidden', `客户端 ${client.id} 没有「${action}」权限。`);
    }
  } else if (client.actions?.[action] !== true) {
    return deny('action_forbidden', `客户端 ${client.id} 没有「${action}」权限。`);
  }
  // 高风险操作要求显式确认：参数里没有 confirm:true 就不放行。默认关闭，
  // 打开它的 profile 自然会把「一次误调用」挡在启动 CLI 之前。
  //
  // 注意它的边界：confirm 与其它参数来自同一个调用方，能构造参数的人也能
  // 构造 confirm。它挡的是手滑与误触发，不挡被注入的模型——真正的隔离靠
  // 动作与范围白名单，以及不要把不可信模型直接接到这台 MCP 上。
  // grant 会追加预算（等于放开成本/时长闸），和 dispatch 同级；deny 是收紧，
  // 不需要确认。工作流运行同样属于高风险操作。
  const needsConfirm =
    action === 'dispatch' ||
    action === 'cancel' ||
    (action === 'budget' && args?.action === 'grant') ||
    action === 'workflow:run';
  if (client.requireConfirm && needsConfirm) {
    if (args?.confirm !== true) {
      return deny('confirm_required', `客户端 ${client.id} 要求高风险操作显式确认：请带上 confirm: true。`);
    }
  }
  if (action === 'workflow:run' && client.workflows?.requireConfirm === true) {
    if (args?.confirm !== true) {
      return deny('confirm_required', `客户端 ${client.id} 的工作流运行要求显式确认：请带上 confirm: true。`);
    }
  }

  if (action === 'dispatch') {
    // Harness/模式范围只约束真正携带这些参数的派发类工具；草稿改图/确认运行按 draftId 操作，
    // 没有 harnesses 字段，不能套用「至少选一个 Harness」的派发参数校验。
    const hasDispatchTarget = toolName === 'icolink_dispatch' || toolName === 'icolink_threads_create';
    if (hasDispatchTarget) {
      const raw = Array.isArray(args.harnesses) ? args.harnesses : [];
      // 先按原始长度挡：`new Set(raw.filter(...))` 会在 10 万重复项上白跑一遍。
      if (raw.length > 32) return deny('too_many_harnesses', '一次最多 8 个 Harness。');
      const wanted = [...new Set(raw.filter((item) => typeof item === 'string' && item.trim()))];
      if (toolName === 'icolink_dispatch' && !wanted.length)
        return deny('no_harness', '至少选择一个 Harness。');
      if (wanted.length > 8) return deny('too_many_harnesses', '一次最多 8 个 Harness。');
      for (const id of wanted) {
        if (!scopeAllows(client.allow?.harnesses, id)) {
          return deny('harness_forbidden', `客户端 ${client.id} 不允许调用 Harness：${id}`);
        }
      }
      // mode 不传时 orch 会按 broadcast 跑：权限检查必须用同一个默认值，
      // 否则「只允许 lead」的客户端只要省略 mode 就能用 broadcast。
      const rawMode = typeof args.mode === 'string' && args.mode.trim() ? args.mode.trim() : '';
      const mode = rawMode || (toolName === 'icolink_dispatch' ? 'broadcast' : '');
      if (mode && !scopeAllows(client.allow?.modes, mode)) {
        return deny('mode_forbidden', `客户端 ${client.id} 不允许使用协作模式：${mode}`);
      }
    }
    if (
      ![
        'icolink_draft_apply_patch',
        'icolink_draft_patch',
        'icolink_draft_update',
        'icolink_draft_undo',
        'icolink_draft_versions',
        'icolink_draft_confirm_run',
        'icolink_draft_run',
        'icolink_modules_list',
        'icolink_automations_fire',
        'icolink_inbox_resolve',
        'icolink_nodes_decide',
        'icolink_nodes_rerun',
        'icolink_nodes_reassign',
        'icolink_nodes_steer',
      ].includes(toolName)
    ) {
      const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
      if (!projectAllowed(client.allow?.projects, projectId)) {
        return deny(
          'project_forbidden',
          projectId
            ? `客户端 ${client.id} 不允许访问项目：${projectId}`
            : `客户端 ${client.id} 只能访问指定项目，不能发起不属于任何项目的运行。`,
        );
      }
    }
  }

  if (action === 'cancel' || action === 'budget') {
    const runId = typeof args.runId === 'string' ? args.runId.trim() : '';
    if (!runId) return deny('run_id_required', '必须指定 runId。');
  }

  if (action === 'workflow:read' || action === 'workflow:run') {
    if (args.projectId !== undefined && args.projectId !== null && typeof args.projectId !== 'string') {
      return deny('project_id_invalid', '项目 id 必须是字符串。');
    }
    const projectId = typeof args.projectId === 'string' ? args.projectId.trim() : '';
    if (action === 'workflow:run') {
      if (!workflowIdValid(args.workflowId)) {
        return deny('workflow_id_invalid', '必须提供合法的 workflowId（wf_ 开头）。');
      }
      const workflowId = args.workflowId.trim();
      if (!workflowAllowed(client, workflowId)) {
        return deny('workflow_forbidden', `客户端 ${client.id} 不允许运行工作流：${workflowId}`);
      }
      if (!workflowProjectAllowed(client, projectId)) {
        return deny(
          'project_forbidden',
          projectId
            ? `客户端 ${client.id} 不允许访问项目：${projectId}`
            : `客户端 ${client.id} 只能访问指定项目，不能运行不属于任何项目的工作流。`,
        );
      }
    } else {
      if (args.workflowId !== undefined && args.workflowId !== null) {
        if (!workflowIdValid(args.workflowId)) {
          return deny('workflow_id_invalid', 'workflowId 格式不正确（wf_ 开头）。');
        }
        const workflowId = args.workflowId.trim();
        if (!workflowAllowed(client, workflowId)) {
          return deny('workflow_forbidden', `客户端 ${client.id} 不允许访问工作流：${workflowId}`);
        }
      }
      if (projectId && !workflowProjectAllowed(client, projectId)) {
        return deny('project_forbidden', `客户端 ${client.id} 不允许访问项目：${projectId}`);
      }
    }
  }

  return { ok: true, action, clientId: client.id };
}

/**
 * 运行级检查：这个身份允许看的项目吗。
 *
 * 与 `checkWorkspaceScope` 是两层：那一层保证「调用方声明了正确的项目」，
 * 这一层保证「服务端给这个客户端授权的项目里确实有它」。少任何一层，
 * 一个只该看项目 A 的客户端都能靠传 projectId=B 读到 B 的数据。
 */
export function checkRunAccess(profile, run) {
  if (!profile || typeof profile !== 'object') {
    return deny('client_missing', '没有客户端身份，拒绝访问。');
  }
  const client = profile;
  if (!run) return deny('run_missing', '找不到这次运行。');
  const runProject = typeof run.projectId === 'string' ? run.projectId : '';
  if (!workflowProjectAllowed(client, runProject)) {
    return deny(
      'project_forbidden',
      runProject
        ? `客户端 ${client.id} 不允许访问项目：${runProject}`
        : `客户端 ${client.id} 只能访问指定项目，这是一次不属于任何项目的运行。`,
    );
  }
  return { ok: true };
}

/**
 * 配额：活跃运行数与每分钟提交数（A-401 第 9 条的补充）。
 *
 * 只在进程内计数。跨进程的全局配额需要一个共享计数器，成本远高于收益：
 * 这里挡的是「一个客户端狂发」，进程内足够；真正的资源闸是全局并发与预算。
 *
 * @param {{active: number, recent: number}} usage
 */
export function checkQuota(profile, usage = {}) {
  if (!profile || typeof profile !== 'object') {
    return deny('client_missing', '没有客户端身份，拒绝调用。');
  }
  const limits = profile.limits || {};
  const maxActive = Number(limits.maxActiveRuns) || 0;
  if (maxActive > 0 && Number(usage.active) >= maxActive) {
    return deny(
      'quota_active',
      `客户端 ${profile.id} 同时进行的运行已达上限 ${maxActive}。等已有任务结束后再提交。`,
    );
  }
  const maxRate = Number(limits.maxDispatchesPerMinute) || 0;
  if (maxRate > 0 && Number(usage.recent) >= maxRate) {
    return deny('quota_rate', `客户端 ${profile.id} 最近一分钟提交次数已达上限 ${maxRate}。稍后再试。`);
  }
  return { ok: true };
}

/**
 * 工作区检查：profile 额外收窄的目录范围。
 *
 * `workspaceRoots` 为空表示「跟随全局」，不是「什么都不允许」——否则
 * 每个默认配置都要把全局根抄一遍，抄漏一个就变成莫名其妙的 403。
 * 已通过全局校验的真实路径才是这里的输入。
 */
export function checkWorkspaceAccess(profile, realCwd, realRootOf) {
  if (!profile || typeof profile !== 'object') {
    return deny('client_missing', '没有客户端身份，拒绝访问。');
  }
  const client = profile;
  const roots = Array.isArray(client.allow?.workspaceRoots) ? client.allow.workspaceRoots : [];
  if (!roots.length) return { ok: true };
  const matched = typeof realRootOf === 'function' ? realRootOf(realCwd, roots) : null;
  if (!matched) {
    return deny('cwd_forbidden', `客户端 ${client.id} 不允许在工作目录 ${realCwd} 下运行。`);
  }
  return { ok: true };
}

/**
 * 审计：调用来源与权限变更。
 *
 * 调用记录只留「谁、用什么工具、哪个 run、成不成」，不留 prompt 与产出——
 * 审计日志本身不能变成一份新的敏感数据副本。
 *
 * 为什么是追加日志而不是整份 JSON：每个 MCP 客户端一个进程是正常用法，
 * 「读整份 → 改 → 写回」会让两个进程互相抹掉对方的条目。追加一行是原子的，
 * 读取时按行合并；超过上限的 4 倍再压缩一次。
 */
export class McpAuditLog {
  constructor(file, { maxCalls = MAX_CALLS, maxChanges = MAX_CHANGES } = {}) {
    this.file = file;
    this.maxCalls = clampInt(maxCalls, 20, 5000, MAX_CALLS);
    this.maxChanges = clampInt(maxChanges, 20, 2000, MAX_CHANGES);
    this.lastError = '';
    this.calls = [];
    this.changes = [];
    this.lineCount = 0;
    this.#load();
  }

  #load() {
    if (!this.file || !existsSync(this.file)) return;
    let text = '';
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (error) {
      this.lastError = String(error?.message || error);
      return;
    }
    const trimmed = text.trim();
    if (!trimmed) return;

    // 旧格式（单份 JSON 对象）兼容：升级后第一次读走这里，下一次写转成追加日志。
    try {
      const whole = JSON.parse(trimmed);
      if (whole && (Array.isArray(whole.calls) || Array.isArray(whole.changes))) {
        this.calls = (Array.isArray(whole.calls) ? whole.calls.filter(Boolean) : []).map((item) => ({
          type: 'call',
          ...item,
        }));
        this.changes = (Array.isArray(whole.changes) ? whole.changes.filter(Boolean) : []).map((item) => ({
          type: 'change',
          ...item,
        }));
        this.#trim();
        // 旧文件末尾没有换行，直接 append 会拼到最后一行 `}` 上，整份文件
        // 从此读不出来。读进来就立刻改成一行一条。
        this.#compact();
        return;
      }
    } catch {
      // 不是整份 JSON：按行读。
    }

    let bad = 0;
    for (const line of trimmed.split('\n')) {
      if (!line.trim()) continue;
      try {
        const item = JSON.parse(line);
        if (item?.type === 'change') this.changes.push(item);
        else if (item?.type === 'call') this.calls.push(item);
        this.lineCount += 1;
      } catch {
        bad += 1;
      }
    }
    if (bad) this.lastError = `审计文件有 ${bad} 行无法解析（已跳过，后续写入会压缩掉它们）`;
    this.#trim();
  }

  #trim() {
    if (this.calls.length > this.maxCalls) {
      this.calls.splice(0, this.calls.length - this.maxCalls);
    }
    if (this.changes.length > this.maxChanges) {
      this.changes.splice(0, this.changes.length - this.maxChanges);
    }
  }

  #append(item) {
    if (!this.file) return { ok: true };
    try {
      appendFileSync(this.file, `${JSON.stringify(item)}\n`, { mode: 0o600 });
      this.lineCount += 1;
      this.lastError = '';
      this.#trim();
      if (this.lineCount > (this.maxCalls + this.maxChanges) * 4) this.#compact();
      return { ok: true };
    } catch (error) {
      // 普通工具仍按既有策略降级；调用方可以检查返回值，对工作流运行这类
      // 高风险入口在启动前 fail-closed，不静默放行。
      this.lastError = String(error?.message || error);
      this.onError?.(this.lastError);
      return { ok: false, error: this.lastError };
    }
  }

  /**
   * 压缩前把磁盘上别的进程追加的条目并进来。
   *
   * 压缩是整份重写；只写本实例内存里的条目，会让另一个 MCP 进程刚写的审计
   * 消失——那正好是「谁在调用」最需要留下的部分。
   */
  #mergeFromDisk() {
    if (!this.file || !existsSync(this.file)) return;
    let text = '';
    try {
      text = readFileSync(this.file, 'utf8');
    } catch {
      return;
    }
    const callKey = (item) => `${item.at}|${item.clientId}|${item.tool}|${item.runId}|${item.code}`;
    const changeKey = (item) => `${item.at}|${item.clientId}|${item.change}`;
    const knownCalls = new Set(this.calls.map(callKey));
    const knownChanges = new Set(this.changes.map(changeKey));
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let item;
      try {
        item = JSON.parse(line);
      } catch {
        continue;
      }
      if (item?.type === 'call' && !knownCalls.has(callKey(item))) {
        this.calls.push(item);
        knownCalls.add(callKey(item));
      } else if (item?.type === 'change' && !knownChanges.has(changeKey(item))) {
        this.changes.push(item);
        knownChanges.add(changeKey(item));
      }
    }
    this.calls.sort((a, b) => String(a.at).localeCompare(String(b.at)));
    this.changes.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  }

  #compact() {
    if (!this.file) return;
    this.#mergeFromDisk();
    this.#trim();
    const tmp = `${this.file}.${process.pid}.tmp`;
    const lines = [
      ...this.calls.map((item) => JSON.stringify({ type: 'call', ...item })),
      ...this.changes.map((item) => JSON.stringify({ type: 'change', ...item })),
    ];
    try {
      writeFileSync(tmp, lines.length ? `${lines.join('\n')}\n` : '', { mode: 0o600 });
      renameSync(tmp, this.file);
      this.lineCount = lines.length;
    } catch (error) {
      this.lastError = String(error?.message || error);
    }
  }

  /** 启动前探测审计文件是否可写（不追加记录，避免重复写调用记录）。 */
  checkWritable() {
    if (!this.file) return { ok: true };
    let fd;
    try {
      fd = openSync(this.file, 'a', 0o600);
      closeSync(fd);
      fd = undefined;
      this.lastError = '';
      return { ok: true };
    } catch (error) {
      this.lastError = String(error?.message || error);
      this.onError?.(this.lastError);
      return { ok: false, error: this.lastError };
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          /* 已经失败，关闭异常不再覆盖原因 */
        }
      }
    }
  }

  recordCall(entry = {}) {
    const item = {
      type: 'call',
      at: new Date().toISOString(),
      clientId: String(entry.clientId || 'default').slice(0, 32),
      tool: String(entry.tool || '').slice(0, 40),
      action: String(entry.action || '').slice(0, 24),
      runId: String(entry.runId || '').slice(0, 40),
      projectId: String(entry.projectId || '').slice(0, 30),
      ok: entry.ok === true,
      code: String(entry.code || '').slice(0, 40),
      note: String(entry.note || '').slice(0, 160),
    };
    this.calls.push(item);
    return this.#append(item);
  }

  recordChange(entry = {}) {
    const item = {
      type: 'change',
      at: new Date().toISOString(),
      actor: String(entry.actor || 'cli').slice(0, 20),
      clientId: String(entry.clientId || '').slice(0, 32),
      change: String(entry.change || '').slice(0, 20),
      before: summarizeClient(entry.before),
      after: summarizeClient(entry.after),
    };
    this.changes.push(item);
    return this.#append(item);
  }

  recent({ calls = 20, changes = 20 } = {}) {
    return {
      calls: this.calls.slice(-clampInt(calls, 1, this.maxCalls, 20)),
      changes: this.changes.slice(-clampInt(changes, 1, this.maxChanges, 20)),
      lastError: this.lastError,
    };
  }
}

/** 变更历史只存摘要：完整对象里将来可能加字段，日志不该跟着膨胀。 */
function summarizeClient(client) {
  if (!client || typeof client !== 'object') return null;
  const scope = (value) => (isWildcard(value) ? MCP_WILDCARD : Array.isArray(value) ? [...value] : []);
  return {
    id: String(client.id || ''),
    name: String(client.name || '').slice(0, 60),
    harnesses: scope(client.allow?.harnesses),
    projects: scope(client.allow?.projects),
    workspaceRoots: scope(client.allow?.workspaceRoots),
    modes: scope(client.allow?.modes),
    actions: { ...(client.actions || {}) },
    workflows: {
      read: client.workflows?.read === true,
      run: client.workflows?.run === true,
      allowedIds: Array.isArray(client.workflows?.allowedIds) ? [...client.workflows.allowedIds] : [],
      projects: client.workflows?.projects == null ? null : scope(client.workflows.projects),
      requireConfirm: client.workflows?.requireConfirm === true,
    },
    limits: { ...(client.limits || {}) },
    requireConfirm: client.requireConfirm === true,
  };
}
