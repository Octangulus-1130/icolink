/**
 * 自然语言 → 结构化 GraphPatch（确定性规则优先，零模型调用）。
 * 只信任 instruction 字段（用户输入）；节点输出/文件/黑板内容永不进入此模块。
 */
import {
  normalizeText,
  INJECTION_RE,
  classifyEditIntent,
  harnessCatalog,
  harnessTokensInText,
  fail,
  buildParticipantsFromText,
  parseNumberToken,
  resolveNodeRef,
} from './nl-helpers.js';
import {
  compileBudgetClause,
  compileTimeoutClause,
  compileTriggerClause,
  compileReviewClause,
  compileRoundsClause,
  compileDiscussionClause,
} from './nl-rules-a.js';
import {
  compileParallelClause,
  compileIterationClause,
  compileConditionClause,
  compileEdgeClause,
  compileParticipantClause,
  compileReviewRoleClause,
  compilePromptTitleClause,
  compileRemoveNodeClause,
  compileAddNodeClause,
  compileChangeClause,
} from './nl-rules-b.js';
import {
  compileApprovalClause,
  compileAskUserClause,
  compileTransformClause,
  compileModuleCallClause,
  compileSwitchClause,
  compileFanOutClause,
} from './nl-rules-c.js';

function compileClause(rawClause, draft, ctx) {
  const text = normalizeText(rawClause)
    .replace(/[。！!?？]+$/g, '')
    .trim();
  if (!text) return null;
  if (INJECTION_RE.test(text)) {
    return fail('patch_rejected', '这句话包含无法作为改图指令的内容，已拒绝', {
      reason: 'instruction_rejected',
    });
  }
  const sequence = [
    () => compileEdgeClause(text, draft, ctx),
    () => compileTriggerClause(text, draft),
    () => compileAskUserClause(text, draft, ctx),
    () => compileApprovalClause(text, draft, ctx),
    () => compileTransformClause(text, draft, ctx),
    () => compileModuleCallClause(text, draft, ctx),
    () => compileSwitchClause(text, draft, ctx),
    () => compileFanOutClause(text, draft, ctx),
    () => compileBudgetClause(text, draft),
    () => compileTimeoutClause(text, draft),
    () => compileParticipantClause(text, draft, ctx),
    () => compileReviewRoleClause(text, draft, ctx),
    () => compileReviewClause(text, draft, ctx),
    () => compileRoundsClause(text, draft, ctx),
    () => compileDiscussionClause(text, draft, ctx),
    () => compileParallelClause(text, draft, ctx),
    () => compileIterationClause(text, draft, ctx),
    () => compileConditionClause(text, draft, ctx),
    () => compilePromptTitleClause(text, draft, ctx),
    () => compileRemoveNodeClause(text, draft, ctx),
    () => compileAddNodeClause(text, draft, ctx),
    () => compileChangeClause(text, draft, ctx),
  ];
  for (const run of sequence) {
    const result = run();
    if (result) return result;
  }
  return fail(
    'patch_unsupported',
    '这个改动暂不支持，请尝试更明确的说法（如“把复核换成 Codex”“加一步独立复核”“预算减半”）',
    {
      suggestions: ['把复核换成 Codex', '加一步独立复核', '预算减半', '加个讨论/圆桌'],
    },
  );
}

export function compileNaturalPatch({
  instruction,
  draft,
  selectedNodeId = '',
  roster = [],
  harnessIds = [],
  prompt = '',
} = {}) {
  const rawInstruction = typeof instruction === 'string' ? instruction : '';
  if (!rawInstruction.trim()) return fail('patch_invalid', 'instruction 不能为空');
  const intent = classifyEditIntent(rawInstruction, draft);
  if (!intent.isEdit) {
    return fail('patch_unsupported', '这不是改图指令；普通消息请通过新回合发送', {
      reason: 'not_edit_instruction',
      suggestions: ['/改图 加一步独立复核', '加个讨论/圆桌'],
    });
  }
  if (intent.kind === 'replan') {
    return { ok: true, kind: 'replan', instruction: intent.text || rawInstruction.trim() };
  }
  const text = intent.text;
  if (INJECTION_RE.test(text)) {
    return fail('patch_rejected', '这句话包含无法作为改图指令的内容，已拒绝', {
      reason: 'instruction_rejected',
    });
  }
  if (intent.forced && !text) return fail('patch_invalid', '改图指令不能为空');
  const clauses = text
    .split(
      /[；;。\n]+|，(?=\s*(?:再|并|然后|接着|把|将|让|加|添加|新增|删除|删掉|去掉|移除|修改|改|换|设|调|在|从|预算|超时|复核|讨论|参与者|轮数|执行者|标题|提示词|触发器|条件|并行|循环|迭代))|\s*(?:然后|接着|随后)\s*/u,
    )
    .map((x) => x.trim())
    .filter(Boolean);
  if (!clauses.length) return fail('patch_invalid', '改图指令不能为空');
  const ctx = {
    selectedNodeId: typeof selectedNodeId === 'string' ? selectedNodeId : '',
    roster,
    harnessIds,
    prompt: prompt || draft?.prompt || '',
  };
  const results = [];
  for (const clause of clauses) {
    const result = compileClause(clause, draft, ctx);
    if (!result) continue;
    results.push(result);
    if (!result.ok) return result;
  }
  if (!results.length) {
    return fail('patch_unsupported', '这句话没有可执行的改图动作', {
      suggestions: ['把复核换成 Codex', '加一步独立复核', '预算减半'],
    });
  }
  const ops = results.flatMap((r) => r.ops || []);
  if (!ops.length) {
    return fail('patch_unsupported', '这句话没有产生可执行的改图动作');
  }
  const warnings = results.flatMap((r) => r.warnings || []);
  const summary = results
    .map((r) => r.summary)
    .filter(Boolean)
    .join('；')
    .slice(0, 200);
  return {
    ok: true,
    kind: 'patch',
    ops,
    summary,
    matchedRules: results.map((r) => r.matchedRule).filter(Boolean),
    warnings,
  };
}

export {
  parseNumberToken,
  classifyEditIntent,
  resolveNodeRef,
  harnessTokensInText,
  buildParticipantsFromText,
  harnessCatalog,
};
