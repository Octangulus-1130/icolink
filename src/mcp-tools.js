import path from 'node:path';
import { DEFAULT_ROUNDS, MAX_ROUNDS } from './util.js';
import { redactBoundedText } from './redact-value.js';
import { authorizeCwd } from './security.js';
import { clampBudgetToCeiling, normalizeCostMeasure, normalizeMeasure } from './budget.js';
import { isTerminal } from './status.js';
import {
  MCP_TOOL_ACTIONS,
  checkQuota,
  checkRunAccess,
  checkToolPermission,
  checkWorkspaceAccess,
  scopeAllows,
} from './mcp-permissions.js';
import { fingerprintDispatch, idempotencyKeyValid } from './mcp-idempotency.js';
import { MAX_EVENT_PAGE, QUERY_TOOLS } from './mcp-tools/queries.js';
import { dispatchTool } from './mcp-tools/dispatch.js';
import { WORKFLOW_TOOLS, recordWorkflowAudit } from './mcp-tools/workflows.js';
import { DRAFT_TOOLS } from './mcp-tools/drafts.js';
import { PHASE4_TOOLS } from './mcp-tools/phase4.js';
import { formatWorkspace } from './workspace.js';

/* eslint-disable max-lines -- MCP 工具 schema 与分发集中一处便于权限/确认门审计。 */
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

export const TOOLS = [
  {
    name: 'icolink_list_harnesses',
    description:
      '列出本机可用的 Agent harness，包含是否已安装、版本、凭据状态与用途说明。结果会按当前客户端的权限过滤。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'icolink_dispatch',
    description:
      '提交一条任务并立即返回 runId（默认异步）。之后用 icolink_get_run 查状态、icolink_get_events 读增量事件、icolink_cancel 取消。传 wait:true 可保持旧的阻塞行为。这是高权限入口：会在本机启动 CLI 并访问工作目录。',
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
        rounds: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_ROUNDS,
          description: `圆桌的轮数，默认 ${DEFAULT_ROUNDS}`,
        },
        synthesize: { type: 'boolean', description: '结束后是否让主管汇总，默认 true' },
        timeoutSec: { type: 'integer', minimum: 10, maximum: 3600, description: '单步超时秒数' },
        budget: {
          type: 'object',
          description:
            '这次运行的预算，例如 {"policy":"stop","limits":{"maxDurationMs":600000,"maxOutputChars":50000}}',
        },
        idempotencyKey: {
          type: 'string',
          description:
            '幂等键：同一个键重复提交只会创建一次运行，返回原来的 runId。8–128 个字符，允许字母数字与 _ : . -',
        },
        wait: {
          type: 'boolean',
          description: 'true 时阻塞到运行结束再返回（旧行为，A-401 第 10 条）；默认 false，立即返回 runId',
        },
        confirm: {
          type: 'boolean',
          description:
            '必填：必须显式传 true 才允许启动运行（Phase 1 确认门）；缺省返回 confirm_required 且不启动。',
        },
        createDraftOnly: {
          type: 'boolean',
          description: '设为 true 时不运行，只生成并返回草稿摘要（仍需后续 confirm）。',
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
    description:
      '按游标读取一次运行的增量事件（状态变化：任务/步骤的排队、开始、完成、失败、重试）。用 afterSeq 避免重复返回；返回里的 nextSeq 作为下一次的游标。流式正文不在事件里，用 get_run 或 board_read。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        projectId: { type: 'string', description: '项目 id；运行属于项目时必须带上' },
        afterSeq: {
          type: 'integer',
          minimum: 0,
          description: '只返回 seq 大于它的记录；省略或 0 表示从头读',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_EVENT_PAGE,
          description: `本次最多返回多少条，默认 50，最大 ${MAX_EVENT_PAGE}`,
        },
      },
      required: ['runId'],
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_cancel',
    description:
      '取消一次正在运行或排队的任务。停止是协作式的：进程收到中止信号后会走收尾，可能还需要一点时间才变成终态。',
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
    description:
      '一次运行因预算用尽挂起（run.budget.paused）时，授权追加预算（grant）或直接停止（deny）。只能对正在等授权的运行使用。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: '运行 id' },
        projectId: { type: 'string', description: '项目 id；运行属于项目时必须带上，否则拒绝' },
        action: { type: 'string', enum: ['grant', 'deny'], description: 'grant 追加预算继续；deny 停止' },
        limits: {
          type: 'object',
          description:
            'grant 时追加的量，例如 {"maxDurationMs":600000,"maxOutputChars":50000}；省略则各项放宽一倍',
        },
      },
      required: ['runId', 'action'],
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_board_read',
    description:
      '读取一次运行的共享黑板：所有参与者（含各自派发的 subagent）的实时输出。运行中可反复调用以获取别人的最新进展。',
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
    description:
      '读取一次运行的共享工作空间：任务状态、产物文件元数据、各 Agent 成果、知识与黑板摘要。只返回元数据，不读取文件正文；范围受项目与工作区权限约束。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: '运行 id；省略时取最近一次运行' },
        projectId: { type: 'string', description: '项目 id；给了就只在该项目内查找' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_workflows_list',
    description:
      '列出当前 MCP 客户端被授权访问的工作流模板摘要（名称、参数数量、任务数、默认执行者）。只返回白名单与权限允许的模板，不会泄露未授权工作流的存在或内容；需要 workflow:read 权限。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '项目 id；给了就核对该客户端是否允许访问该项目' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_workflow_preview',
    description:
      '只读预演一个已保存且已授权的工作流：按参数展开子工作流，返回节点任务、执行者、模式、依赖、预算与校验错误。不会启动任何 Harness、不写盘、不产生运行；需要 workflow:read 权限且工作流在允许白名单内。',
    inputSchema: {
      type: 'object',
      properties: {
        workflowId: { type: 'string', description: '工作流模板 id（wf_ 开头）' },
        params: { type: 'object', description: '模板参数对象' },
        projectId: { type: 'string', description: '项目 id；给了就按该项目范围校验' },
        cwd: { type: 'string', description: '工作目录，必须在允许的根目录内' },
        budget: {
          type: 'object',
          description: '预演预算（只做上限夹紧，不会超过全局预算设置）',
        },
      },
      required: ['workflowId'],
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_workflow_run',
    description:
      '按已保存且授权的工作流与参数启动一次运行，复用正常工作流入口并立即返回 runId；之后用 icolink_get_run 查状态、icolink_get_events 读增量事件、icolink_cancel 取消。这是高权限入口：会在本机启动 CLI 并访问工作目录；需要 workflow:run 权限、工作流在允许白名单内，并受项目/工作区/Harness/预算/配额/幂等与审计约束。',
    inputSchema: {
      type: 'object',
      properties: {
        workflowId: { type: 'string', description: '工作流模板 id（wf_ 开头）' },
        params: { type: 'object', description: '模板参数对象' },
        projectId: { type: 'string', description: '项目 id；给了就只在该项目的文件范围内运行' },
        cwd: { type: 'string', description: '工作目录，必须位于允许的根目录内' },
        budget: {
          type: 'object',
          description: '本次运行的预算；外部 Agent 提供的预算只能更严格，不能提高全局预算上限',
        },
        idempotencyKey: {
          type: 'string',
          description:
            '幂等键：同一个键 + 同一工作流版本/参数只创建一个运行并返回原 runId；8–128 个字符，允许字母数字与 _ : . -',
        },
        confirm: {
          type: 'boolean',
          description: '必填：必须显式传 true 才允许启动工作流运行（Phase 1 确认门）。',
        },
        wait: {
          type: 'boolean',
          description: 'true 时阻塞到运行结束再返回；默认 false，立即返回 runId',
        },
        timeoutSec: {
          type: 'integer',
          minimum: 10,
          maximum: 3600,
          description: '等待超时秒数（仅 wait:true 时生效）',
        },
      },
      required: ['workflowId'],
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_threads_create',
    description: '创建新会话/轮次并生成草稿计划（绝不自动运行）。返回 thread/turn/draft/plan 摘要。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '需求原文' },
        harnesses: { type: 'array', items: { type: 'string' }, description: 'Harness id 列表' },
        cwd: { type: 'string', description: '工作目录' },
        projectId: { type: 'string', description: '项目 id' },
        mode: {
          type: 'string',
          enum: ['broadcast', 'roundtable', 'relay', 'lead', 'discuss'],
          description: '旧模式兼容映射',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_draft_get',
    description: '读取草稿公共投影、GraphView、校验状态；可选 preview 返回复合块展开预览。',
    inputSchema: {
      type: 'object',
      properties: {
        draftId: { type: 'string' },
        preview: { type: 'boolean' },
      },
      required: ['draftId'],
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_draft_apply_patch',
    description:
      '对草稿应用 GraphPatch：支持结构化 ops 或自然语言 instruction（默认 preview 不落盘；高风险 apply 需 riskAck）。需要 dispatch 权限。',
    inputSchema: {
      type: 'object',
      properties: {
        draftId: { type: 'string' },
        baseRevision: { type: 'integer' },
        ops: { type: 'array', items: { type: 'object' } },
        instruction: { type: 'string' },
        selectedNodeId: { type: 'string' },
        mode: { type: 'string', enum: ['preview', 'apply'] },
        target: { type: 'string', enum: ['draft', 'new-draft'] },
        riskAck: { type: 'boolean' },
        confirm: { type: 'boolean', description: '高权限客户端（requireConfirm）调用时需要显式传 true。' },
        requestId: { type: 'string' },
      },
      required: ['draftId'],
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_draft_patch',
    description:
      '结构化手工编辑草稿（PATCH）：graph 与 ops 二选一，可同时更新 title/prompt/defaults 等；同一校验/乐观锁/风险确认。需要 dispatch 权限。',
    inputSchema: {
      type: 'object',
      properties: {
        draftId: { type: 'string' },
        baseRevision: { type: 'integer' },
        graph: { type: 'object' },
        ops: { type: 'array', items: { type: 'object' } },
        title: { type: 'string' },
        prompt: { type: 'string' },
        promptTemplate: { type: 'string' },
        params: { type: 'array', items: { type: 'object' } },
        defaults: { type: 'object' },
        target: { type: 'object' },
        riskAck: { type: 'boolean' },
        strict: { type: 'boolean' },
        confirm: { type: 'boolean', description: '高权限客户端（requireConfirm）调用时需要显式传 true。' },
      },
      required: ['draftId', 'baseRevision'],
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_draft_undo',
    description:
      '撤销草稿到指定历史版本（默认上一版本），生成新 revision 并使旧确认失效。需要 dispatch 权限。',
    inputSchema: {
      type: 'object',
      properties: {
        draftId: { type: 'string' },
        baseRevision: { type: 'integer' },
        toRevision: { type: 'integer' },
        confirm: { type: 'boolean', description: '高权限客户端（requireConfirm）调用时需要显式传 true。' },
      },
      required: ['draftId', 'baseRevision'],
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_draft_versions',
    description: '读取草稿版本历史元数据；传 revision 时读取该版本快照（不含运行/确认内部字段）。',
    inputSchema: {
      type: 'object',
      properties: {
        draftId: { type: 'string' },
        revision: { type: 'integer' },
      },
      required: ['draftId'],
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_modules_list',
    description: '列出内置参数化模组（id/名称/分类/参数 schema/版本）；传 moduleId 查看单个模组。只读。',
    inputSchema: {
      type: 'object',
      properties: {
        moduleId: { type: 'string' },
        phase: { type: 'integer', minimum: 1, maximum: 3 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_draft_confirm_run',
    description:
      '确认并运行指定草稿（一步原子确认+运行）；confirm:true 与 confirmedRevision 必须匹配当前草稿。需要 dispatch 权限。',
    inputSchema: {
      type: 'object',
      properties: {
        draftId: { type: 'string' },
        confirmedRevision: { type: 'integer' },
        confirm: { type: 'boolean' },
        idempotencyKey: { type: 'string' },
      },
      required: ['draftId', 'confirm'],
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_draft_run',
    description:
      'icolink_draft_confirm_run 的别名：确认并运行草稿（必须 confirm:true + confirmedRevision）。',
    inputSchema: {
      type: 'object',
      properties: {
        draftId: { type: 'string' },
        confirmedRevision: { type: 'integer' },
        confirm: { type: 'boolean' },
        idempotencyKey: { type: 'string' },
      },
      required: ['draftId', 'confirm'],
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_draft_update',
    description: 'icolink_draft_patch 的别名：结构化编辑草稿（乐观并发 baseRevision）。需要 dispatch 权限。',
    inputSchema: {
      type: 'object',
      properties: {
        draftId: { type: 'string' },
        baseRevision: { type: 'integer' },
        graph: { type: 'object' },
        ops: { type: 'array', items: { type: 'object' } },
        title: { type: 'string' },
        prompt: { type: 'string' },
        promptTemplate: { type: 'string' },
        params: { type: 'array', items: { type: 'object' } },
        defaults: { type: 'object' },
        target: { type: 'object' },
        riskAck: { type: 'boolean' },
        strict: { type: 'boolean' },
        confirm: { type: 'boolean' },
      },
      required: ['draftId', 'baseRevision'],
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_threads_list',
    description: '只读列出会话线程摘要（可按项目/filter 过滤）；不返回正文与绝对路径。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        filter: { type: 'string', enum: ['all', 'active', 'automation', 'archived'] },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_thread_get',
    description: '只读查看一个会话线程摘要与关联草稿摘要（旧线程从运行派生兼容读取）。',
    inputSchema: {
      type: 'object',
      properties: { threadId: { type: 'string' } },
      required: ['threadId'],
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_automations_list',
    description: '只读列出自动化（带 trigger 的模板版本 + 权限/预算/收件箱策略）摘要与状态；不含密钥。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        enabled: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_automations_fire',
    description:
      '手动触发一个自动化（高权限，需 confirm:true 与 dispatch 权限）：生成普通线程/运行，受权限/预算/沙箱/限频/幂等约束。',
    inputSchema: {
      type: 'object',
      properties: {
        automationId: { type: 'string' },
        eventId: { type: 'string', description: '幂等事件 id（同一事件重复调用不重复触发）' },
        reason: { type: 'string' },
        manual: { type: 'boolean', description: '暂停的自动化也允许立即运行（显式手动）' },
        confirm: { type: 'boolean' },
      },
      required: ['automationId', 'confirm'],
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_inbox_list',
    description:
      '只读列出入站待处理项（decision/budget/approval/review_human/knowledge_conflict/automation_failure）与计数。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        kind: { type: 'string' },
        state: { type: 'string', enum: ['pending', 'all'] },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        cursor: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_inbox_resolve',
    description:
      '处置一个收件箱条目（高权限，需 confirm:true）：按条目类型校验动作并分发到决定/预算/审批/知识裁决服务；幂等，阻塞项不可忽略。',
    inputSchema: {
      type: 'object',
      properties: {
        itemId: { type: 'string' },
        action: { type: 'string' },
        note: { type: 'string' },
        limits: { type: 'object' },
        content: { type: 'string' },
        confirm: { type: 'boolean' },
      },
      required: ['itemId', 'action', 'confirm'],
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_nodes_decide',
    description:
      '批准或拒绝运行中等待审批的节点（需 confirm:true、dispatch 权限；跨进程/终态返回错误，绝不自动批准）。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        nodeId: { type: 'string' },
        decision: { type: 'string', enum: ['approve', 'reject'] },
        note: { type: 'string' },
        confirm: { type: 'boolean' },
      },
      required: ['runId', 'nodeId', 'decision', 'confirm'],
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_nodes_rerun',
    description: '重跑指定节点及其下游（高权限，需 confirm:true；终态运行才可重跑，互斥与配额沿用编排层）。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        nodeId: { type: 'string' },
        note: { type: 'string' },
        harnessIds: { type: 'array', items: { type: 'string' } },
        confirm: { type: 'boolean' },
      },
      required: ['runId', 'nodeId', 'confirm'],
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_nodes_reassign',
    description: '改派尚未启动的节点执行者（高权限，需 confirm:true；仅持有进程、仅 PENDING/QUEUED 节点）。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        nodeId: { type: 'string' },
        harnessId: { type: 'string' },
        note: { type: 'string' },
        confirm: { type: 'boolean' },
      },
      required: ['runId', 'nodeId', 'harnessId', 'confirm'],
      additionalProperties: false,
    },
  },
  {
    name: 'icolink_nodes_steer',
    description: '向运行中节点写入插话记录（高权限，需 confirm:true；终态拒绝，steerLog 有界）。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        nodeId: { type: 'string' },
        text: { type: 'string' },
        confirm: { type: 'boolean' },
      },
      required: ['runId', 'nodeId', 'text', 'confirm'],
      additionalProperties: false,
    },
  },
];

function mcpUsageLine(run) {
  const tokenView = normalizeMeasure(run.budget?.tokens);
  const costView = normalizeCostMeasure(run.budget?.cost, run.budget?.tokens);
  const tokenText =
    tokenView.source === 'unknown' || tokenView.value == null
      ? '未知'
      : `${Math.round(tokenView.value)}（${tokenView.source === 'estimated' ? '估算' : '实测'}）`;
  const costText =
    costView.source === 'unknown' || costView.value == null
      ? '未知（API 未返回计价）'
      : `$${Number(costView.value).toFixed(4)}（${costView.source === 'estimated' ? '估算' : '实测'}）`;
  return `用量：Token ${tokenText} · 费用 ${costText}`;
}

export function formatRun(run, outputs = {}) {
  if (!run) return '找不到这次运行。';
  const safe = (value, max) => redactBoundedText(value, max);
  const lines = [
    `运行 ${safe(run.id, 60)} · 状态 ${safe(run.state, 40)}${run.outcome ? ` (${safe(run.outcome, 20)})` : ''} · 模式 ${safe(run.mode, 40)}`,
    `指令：${safe(run.prompt, 300)}`,
    `目录：${safe(run.cwd, 400)}`,
    mcpUsageLine(run),
  ];
  if (run.note) lines.push(`说明：${safe(run.note, 4000)}`);
  for (const step of Array.isArray(run.steps) ? run.steps : []) {
    lines.push(
      '',
      `--- ${safe(step.name, 80)} · ${safe(step.state, 40)}${step.error ? ` · ${safe(step.error, 400)}` : ''} ---`,
    );
    lines.push(safe(outputs[step.id] || step.output || '（无输出）', 8000));
  }
  if (run.synthesis) {
    lines.push('', `=== 汇总 · ${safe(run.synthesis.name, 80)} · ${safe(run.synthesis.state, 40)} ===`);
    lines.push(safe(outputs[run.synthesis.id] || run.synthesis.output || '（无汇总）', 8000));
  }
  // B-01/B-02：MCP 读运行也要能看到引用校验状态与来源（脱敏限长，不含材料正文）。
  appendCitationLines(lines, run, safe);
  appendSourceLines(lines, run, safe);
  return lines.join('\n').slice(0, 24000);
}

function appendCitationLines(lines, run, safe) {
  if (!Array.isArray(run.citations) || !run.citations.length) return;
  lines.push('', '=== 来源引用 ===');
  for (const item of run.citations.slice(0, 32)) {
    if (!item || typeof item !== 'object') continue;
    const type = safe(item.type || 'material', 20);
    const id = safe(item.id || '?', 200);
    const range = citationRangeLabel(item);
    const state = citationStateLabel(item);
    const reason = item.reason ? ` · ${safe(item.reason, 200)}` : '';
    const hash = item.sha256 ? ` · sha256 ${safe(item.sha256, 16)}…` : '';
    const textHash = item.textSha256 ? ` · text-sha256 ${safe(item.textSha256, 16)}…` : '';
    const owner = [
      item.runId ? `run ${safe(item.runId, 60)}` : '',
      item.projectId ? `project ${safe(item.projectId, 40)}` : '',
    ]
      .filter(Boolean)
      .join(' · ');
    lines.push(`- [${type}:${id}${range}] ${state}${owner ? ` · ${owner}` : ''}${reason}${hash}${textHash}`);
  }
}

function citationRangeLabel(item) {
  if (!(item.from > 0)) return '';
  const to = item.to && item.to !== item.from ? `-${Number(item.to)}` : '';
  return `:${Number(item.from)}${to}`;
}

function citationStateLabel(item) {
  if (item.valid === true) return '有效';
  if (item.status === 'stale') return '已过期';
  return item.status === 'unverified' ? '未验证' : '无效';
}

function appendSourceLines(lines, run, safe) {
  if (!Array.isArray(run.sources) || !run.sources.length) return;
  lines.push('', '=== 来源索引 ===');
  for (const source of run.sources.slice(0, 16)) {
    if (!source || typeof source !== 'object') continue;
    const artifacts = Array.isArray(source.artifacts) ? source.artifacts : [];
    const artifactMeta =
      source.artifactCount || source.artifactsTruncated
        ? ` · artifacts ${safe(artifacts.length, 8)}/${safe(source.artifactCount ?? artifacts.length, 8)}${
            source.artifactsTruncated ? ' (truncated)' : ''
          }`
        : '';
    lines.push(
      `- ${safe(source.type || 'task', 20)}:${safe(source.id || '?', 200)}` +
        `${source.harnessId ? ` · ${safe(source.harnessId, 40)}` : ''}` +
        `${source.status ? ` · ${safe(source.status, 20)}` : ''}` +
        `${source.runId ? ` · run ${safe(source.runId, 60)}` : ''}` +
        `${source.projectId ? ` · project ${safe(source.projectId, 40)}` : ''}` +
        artifactMeta,
    );
  }
}

function formatBoard(board) {
  if (!board) return '还没有黑板记录：这次运行可能刚创建，或已被清理。';
  const safe = (value, max) => redactBoundedText(value, max);
  const lines = [
    `协作黑板 ${board.runId}`,
    `目录：${safe(board.dir, 400)}`,
    board.prompt ? `任务：${safe(board.prompt, 400)}` : '',
    '',
  ].filter(Boolean);
  for (const entry of board.entries || []) {
    const status = entry.status || 'waiting';
    lines.push(
      `--- ${safe(entry.name, 80)}${entry.label ? ` · ${safe(entry.label, 80)}` : ''} · ${status} · ${entry.chars || 0} 字 ---`,
    );
    lines.push(safe(entry.excerpt || '（暂无输出）', 4000).trim());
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
/** 两个 id 都只接受字符串：0/false/[] 不能被当成「省略」去落到 latest。 */
function invalidIdParams({ runId, projectId }) {
  if (projectId !== undefined && projectId !== null && typeof projectId !== 'string') {
    return { error: '项目 id 必须是字符串。' };
  }
  if (runId !== undefined && runId !== null && typeof runId !== 'string') {
    return { error: '运行 id 必须是字符串。' };
  }
  return null;
}

/** 省略 runId 时按项目（或不属于任何项目）取最新一条。 */
function latestScopedRun(core, asked) {
  // 窗口要跟着保留上限走：上限调到 500 时只看最新 40 条，会让「省略 runId」
  // 在项目运行排在 40 条之外时错误地报「没有记录」。
  const window = Math.max(40, Number(core?.store?.storage?.maxRuns) || 40);
  const candidates = core.store.list(window);
  const hit = asked
    ? candidates.find((item) => item.projectId === asked)
    : candidates.find((item) => !item.projectId);
  return hit ? core.store.get(hit.id) : null;
}

export function resolveScopedRun(core, { runId = '', projectId = '', latest = false } = {}) {
  const invalid = invalidIdParams({ runId, projectId });
  if (invalid) return invalid;

  const asked = typeof projectId === 'string' ? projectId.trim() : '';
  const want = typeof runId === 'string' ? runId.trim() : '';
  let run = want ? core.store.get(want) : null;
  if (!run && !want && latest) run = latestScopedRun(core, asked);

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
const clampBudgetToSettings = (settings, requested) =>
  clampBudgetToCeiling(settings?.budget || {}, requested);
const clampLimits = (ceilingRaw, askedRaw) =>
  clampBudgetToCeiling({ limits: ceilingRaw || {} }, { limits: askedRaw || {} })?.limits || {};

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
    return (
      list
        .map((root) => path.resolve(root))
        .find((root) => target === root || target.startsWith(root + path.sep)) || null
    );
  }
}

function formatAccepted(run, { replayed = false } = {}) {
  if (!run) return '找不到这次运行：它可能在等待期间被清理了。';
  const safe = (value, max) => redactBoundedText(value, max);
  const id = safe(run.id, 60);
  const projectId = safe(run.projectId, 40);
  const projectHint = projectId ? `, projectId: "${projectId}"` : '';
  const lines = [
    replayed
      ? `同一个幂等键：返回已提交的运行 ${id}（没有重复启动）。`
      : `已提交运行 ${id}。任务在后台继续执行，不必等这次调用返回。`,
    `状态 ${safe(run.state, 40)} · 模式 ${safe(run.mode, 40)} · 目录 ${safe(run.cwd, 400)}`,
    `指令：${safe(run.prompt, 200)}`,
    '',
    '接下来：',
    `- 状态与产出：icolink_get_run({ runId: "${id}"${projectHint} })`,
    `- 增量事件：icolink_get_events({ runId: "${id}"${projectHint}, afterSeq: 0 })`,
    `- 取消：icolink_cancel({ runId: "${id}"${projectHint} })`,
  ];
  return lines.join('\n');
}

/**
 * 执行一个 MCP 工具。
 *
 * @param {object} core createCore() 的产物
 * @param {string} name 工具名
 * @param {object} args 调用参数（不可信）
 * @param {{profile?: import('./types.js').McpClientProfile, idempotency?: object, audit?: object}} ctx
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
    const auditFailure = recordWorkflowAudit(ctx, {
      clientId: profile.id,
      tool: toolName,
      action,
      runId,
      projectId,
      ok: !isError,
      code: isError ? code || 'error' : code || 'ok',
      note:
        toolName === 'icolink_workflow_run' &&
        typeof args?.workflowId === 'string' &&
        /^wf_[a-z0-9]{8,16}$/.test(args.workflowId.trim())
          ? `workflow:${args.workflowId.trim()}`
          : '',
    });
    // 工作流数据读取/预演在审计写不进去时不静默返回：先保证记录落盘，
    // 运行入口则在启动前已经做过同样的 fail-closed 检查。
    if (
      auditFailure &&
      !isError &&
      toolName !== 'icolink_workflow_run' &&
      Object.hasOwn(WORKFLOW_TOOLS, toolName)
    ) {
      return {
        content: [
          {
            type: 'text',
            text: `审计记录失败，已拒绝返回工作流数据：${redactBoundedText(auditFailure, 200)}`,
          },
        ],
        isError: true,
      };
    }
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

  const queryTool = QUERY_TOOLS[name];
  if (queryTool) {
    return queryTool({
      args,
      core,
      done,
      scoped,
      formatRun,
      formatBoard,
      formatWorkspace,
      clampLimits,
      setRun: (run) => {
        runId = run.id;
        projectId = run.projectId || projectId;
      },
    });
  }

  if (name === 'icolink_dispatch') {
    return dispatchTool({
      ...ctx,
      args,
      core,
      profile,
      done,
      setRun: (run) => {
        runId = run.id;
        projectId = run.projectId || projectId;
      },
      setProject: (id) => {
        projectId = id;
      },
      formatAccepted,
      formatRun,
      clampBudgetToSettings,
      idempotencyKeyValid,
      fingerprintDispatch,
      checkQuota,
      waitForRun,
    });
  }

  const draftAlias = {
    icolink_draft_run: 'icolink_draft_confirm_run',
    icolink_draft_update: 'icolink_draft_patch',
  };
  const draftName = Object.hasOwn(draftAlias, name) ? draftAlias[name] : name;
  if (Object.hasOwn(DRAFT_TOOLS, draftName)) {
    return DRAFT_TOOLS[draftName]({
      ...ctx,
      args,
      core,
      profile,
      done,
      setRun: (run) => {
        runId = run.id;
        projectId = run.projectId || projectId;
      },
      setProject: (id) => {
        projectId = id;
      },
    });
  }

  if (Object.hasOwn(PHASE4_TOOLS, name)) {
    return PHASE4_TOOLS[name]({
      ...ctx,
      args,
      core,
      profile,
      done,
      setRun: (run) => {
        runId = run.id;
        projectId = run.projectId || projectId;
      },
      setProject: (id) => {
        projectId = id;
      },
    });
  }

  if (Object.hasOwn(WORKFLOW_TOOLS, name)) {
    return WORKFLOW_TOOLS[name]({
      ...ctx,
      args,
      core,
      profile,
      done,
      setRun: (run) => {
        runId = run.id;
        projectId = run.projectId || projectId;
      },
      setProject: (id) => {
        projectId = id;
      },
      formatRun,
      waitForRun,
      checkQuota,
    });
  }

  if (name === 'icolink_list_harnesses') {
    // probe:false：只读客户端不该因为「看一眼列表」就在本机起进程。
    const list = core.config
      .listHarnesses({ probe: false })
      .filter((item) => scopeAllows(profile.allow?.harnesses, item.id))
      .map((item) => ({
        id: item.id,
        name: item.name,
        detected: item.detected,
        version: item.version,
        authStatus: item.authStatus || 'none',
        note: item.note,
      }));
    return done(
      JSON.stringify(
        {
          clientId: profile.id,
          filtered: profile.allow?.harnesses !== '*',
          harnesses: list,
        },
        null,
        2,
      ),
    );
  }

  return done(`未知工具：${name}`, true, 'tool_unknown');
}
