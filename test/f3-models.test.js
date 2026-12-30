import test from 'node:test';
import assert from 'node:assert/strict';

import {
  APPROVAL_RESULT_LABEL,
  APPROVAL_STATUS_LABEL,
  APPROVAL_TIMEOUT_LABEL,
  approvalActionFor,
  approvalButtonState,
  approvalCardModel,
  approvalEndpoint,
  approvalErrorInfo,
  approvalListModels,
  formatRemaining,
} from '../public/app/approval-model.js';
import { createApprovalService } from '../public/app/approval-service.js';
import fs from 'node:fs';
import {
  INBOX_ACTION_CONFIRM,
  INBOX_ACTION_LABEL,
  INBOX_KIND_LABEL,
  INBOX_KINDS,
  buildInboxResolveBody,
  filterInboxItems,
  inboxActionsFor,
  inboxItemView,
  inboxQuery,
  inboxNavigationTarget,
  safeInboxText,
} from '../public/app/inbox-model.js';
import {
  CONFLICT_LABEL,
  KIND_LABEL as BLACKBOARD_KIND_LABEL,
  STATUS_LABEL as BLACKBOARD_STATUS_LABEL,
  buildConflicts,
  buildFindingSummary,
  blackboardProblems,
  extractPanelStructured,
  filterBlackboardEntries,
  normalizeBlackboard,
  panelRoundInfo,
  sanitizeRef,
} from '../public/app/blackboard-model.js';
import {
  SANDBOX_LABEL,
  TRIGGER_TYPE_HINT,
  TRIGGER_TYPE_LABEL,
  addTriggerOp,
  buildTriggerOps,
  buildTriggerPatch,
  isSandboxAllowed,
  triggerFormFromNode,
  triggerNodeView,
  triggerTypeOptions,
} from '../public/app/trigger-model.js';
import {
  automationFormFromTrigger,
  automationRowModel,
  automationStatusLabel,
  buildDraftAutomationPayload,
  clampAutomationBudget,
  maskAutomationPath,
  reauthorizationNotice,
  validateAutomationForm,
} from '../public/app/automation-model.js';

const NOW = Date.parse('2026-12-29T12:00:00.000Z');

test('F3 approval：状态映射、过期按时间禁用且不伪造批准', () => {
  assert.equal(approvalActionFor('approve'), 'approve');
  assert.equal(approvalActionFor('reject'), 'reject');
  assert.equal(approvalActionFor('ignore'), '');
  assert.equal(approvalEndpoint('run_abcd', 'ap1', 'reject'), '/api/runs/run_abcd/nodes/ap1/reject');
  assert.equal(formatRemaining(65_000), '剩余 1 分 05 秒');
  const pending = approvalCardModel(
    {
      nodeId: 'ap1',
      prompt: '确认发布？',
      status: 'pending',
      requestedAt: '2026-12-29T11:59:00.000Z',
      expiresAt: '2026-12-29T12:10:00.000Z',
      timeoutMs: 600000,
      timeoutAction: 'cancel',
      when: 'before',
    },
    { runId: 'run_abc', node: { title: '发布审批', assignedHarness: 'workbuddy' }, now: NOW },
  );
  assert.equal(pending.phase, 'pending');
  assert.equal(pending.pending, true);
  assert.equal(pending.prompt, '确认发布？');
  assert.match(pending.scopeText, /执行前确认/);
  assert.equal(pending.remainingText, '剩余 10 分 00 秒');
  assert.equal(pending.timeoutLabel, '超时后取消');
  assert.deepEqual(pending.actions, ['approve', 'reject']);

  const clockExpired = approvalCardModel(
    {
      nodeId: 'ap1',
      prompt: '确认发布？',
      status: 'pending',
      expiresAt: '2026-12-29T11:00:00.000Z',
      timeoutAction: 'complete',
    },
    { runId: 'run_abc', now: NOW },
  );
  assert.equal(clockExpired.phase, 'expired-clock');
  assert.equal(clockExpired.pending, false);
  assert.deepEqual(clockExpired.actions, []);
  assert.match(clockExpired.resultLabel, /等待服务端/);

  const timeoutComplete = approvalCardModel(
    {
      nodeId: 'ap1',
      status: 'expired',
      decision: 'timeout_complete',
      timeoutAction: 'complete',
      expiresAt: '2026-12-29T11:00:00.000Z',
    },
    { runId: 'run_abc', now: NOW },
  );
  assert.equal(timeoutComplete.phase, 'expired');
  assert.match(timeoutComplete.resultLabel, /继续执行（未批准）|未批准/);
  assert.equal(timeoutComplete.canApprove, false);

  const approved = approvalCardModel(
    { nodeId: 'ap1', status: 'approved', decision: 'approved', decidedAt: '2026-12-29T11:59:10.000Z' },
    { runId: 'run_abc', now: NOW },
  );
  assert.equal(approved.phase, 'approved');
  assert.equal(approved.resultLabel, '已批准');
  assert.deepEqual(approved.actions, []);

  const list = approvalListModels(
    {
      id: 'run_abc',
      approvals: [
        { nodeId: 'ap1', status: 'pending', expiresAt: '2026-12-29T12:10:00.000Z' },
        { nodeId: 'ap2', status: 'pending', expiresAt: '2026-12-29T11:00:00.000Z' },
      ],
    },
    null,
    NOW,
  );
  assert.equal(list.length, 2);
  assert.equal(list[0].pending, true);
  assert.equal(list[1].pending, false);
});

test('F3 approval：按钮禁用与错误归类', () => {
  const model = { pending: true };
  assert.deepEqual(approvalButtonState(model, { busy: false, rejectArmed: false }), {
    approveDisabled: false,
    rejectDisabled: false,
    approveBusy: false,
    rejectLabel: '拒绝',
    showRejectConfirm: false,
  });
  const armed = approvalButtonState(model, { busy: false, rejectArmed: true });
  assert.equal(armed.rejectLabel, '确认拒绝');
  assert.equal(armed.showRejectConfirm, true);
  const busy = approvalButtonState(model, { busy: true });
  assert.equal(busy.approveDisabled, true);
  assert.equal(busy.rejectDisabled, true);
  assert.equal(approvalErrorInfo({ code: 'approval_expired' }).kind, 'expired');
  assert.equal(approvalErrorInfo({ code: 'approval_already_decided' }).kind, 'conflict');
  assert.equal(approvalErrorInfo({ code: 'approval_action_invalid' }).kind, 'error');
  assert.equal(approvalErrorInfo({ status: 0, code: 'approval_action_invalid' }).kind, 'error');
  assert.equal(approvalErrorInfo({ status: 0 }).kind, 'offline');
  assert.equal(approvalErrorInfo({ status: 403 }).kind, 'forbidden');
  assert.equal(approvalErrorInfo({ code: 'offline' }).kind, 'offline');
  assert.match(approvalErrorInfo({ code: 'approval_orphaned' }).message, /中断/);
});

test('F3 inbox：六类条目视图、动作映射、过滤与分页参数', () => {
  assert.deepEqual(INBOX_KINDS, [
    'decision',
    'approval',
    'ask_user',
    'budget',
    'review_human',
    'knowledge_conflict',
    'automation_failure',
  ]);
  const approval = inboxItemView({
    id: 'approval:run_abcd:ap1',
    kind: 'approval',
    state: 'pending',
    title: '运行 abcd',
    summary: '确认发布？路径 C:\\Users\\me\\secret\\a.txt',
    runId: 'run_abcd',
    threadId: 'run_abcd',
    nodeId: 'ap1',
    actions: ['approve', 'reject'],
    createdAt: '2026-12-29T11:00:00.000Z',
  });
  assert.equal(approval.kindLabel, '人工确认');
  assert.equal(approval.pending, true);
  assert.equal(approval.actions.length, 2);
  assert.equal(approval.actions[0].label, '批准');
  assert.equal(approval.actions[1].needsConfirm, true);
  assert.equal(approval.summary.includes('C:\\Users'), false, '摘要不暴露绝对路径');

  for (const kind of INBOX_KINDS) {
    const item = {
      id: `${kind}:x`,
      kind,
      state: 'pending',
      actions: ['ignore'].filter(() => kind !== 'decision'),
    };
    const view = inboxItemView(item);
    assert.equal(view.kind, kind);
    assert.ok(view.kindLabel);
  }
  assert.deepEqual(inboxActionsFor({ state: 'resolved', actions: ['approve'] }), []);
  const decision = inboxItemView({
    id: 'decision:run_abcd',
    kind: 'decision',
    state: 'pending',
    actions: ['accept', 'modify', 'reject'],
  });
  assert.deepEqual(
    decision.actions.map((a) => a.id),
    ['accept', 'modify', 'reject'],
  );
  assert.equal(decision.actions[1].needsNote, true);

  const budget = inboxItemView({
    id: 'budget:run_abcd',
    kind: 'budget',
    state: 'pending',
    actions: ['grant', 'deny'],
  });
  assert.equal(budget.actions[1].needsConfirm, true);
  const conflict = inboxItemView({
    id: 'knowledge_conflict:run_abcd:knowledge-1',
    kind: 'knowledge_conflict',
    state: 'pending',
    actions: ['resolve', 'close', 'supersede'],
  });
  assert.equal(conflict.actions[0].needsContent, true);
  assert.equal(conflict.actions[1].needsConfirm, true);
  const failure = inboxItemView({
    id: 'automation_failure:trg_12345678:skip:x',
    kind: 'automation_failure',
    state: 'pending',
    automationId: 'trg_12345678',
    actions: ['ignore'],
  });
  assert.equal(failure.isNotification, true);
  assert.equal(failure.canLocate, true);
  assert.deepEqual(inboxNavigationTarget(failure), { type: 'automation', automationId: 'trg_12345678' });
  assert.deepEqual(inboxNavigationTarget({ runId: 'run_abcd', threadId: 'run_abcd' }), {
    type: 'run',
    runId: 'run_abcd',
    threadId: 'run_abcd',
  });
  assert.equal(inboxNavigationTarget({}), null);
  assert.equal(safeInboxText('a\nb\tc'), 'a b c');
  assert.equal(
    safeInboxText('see https://example.com/docs/page'),
    'see https://example.com/docs/page',
    'URL 不能被误当成盘符路径脱敏',
  );
  assert.equal(safeInboxText('path /opt/app/secret.txt end'), 'path …/secret.txt end');
  assert.equal(safeInboxText('see /mnt/data/report.pdf'), 'see …/report.pdf');

  const query = inboxQuery({ tab: 'pending', kind: 'approval', limit: 10, cursor: '5' });
  assert.match(query, /state=pending/);
  assert.match(query, /kind=approval/);
  assert.match(query, /limit=10/);
  assert.match(query, /cursor=5/);
  assert.match(inboxQuery({ tab: 'ignored' }), /state=all/);

  const items = [
    { id: '1', kind: 'approval', state: 'pending', read: false },
    { id: '2', kind: 'automation_failure', state: 'pending', read: true },
    {
      id: '3',
      kind: 'automation_failure',
      state: 'resolved',
      read: true,
      resolvedAt: '2026-12-29T11:00:00.000Z',
      resolution: { action: 'ignore' },
    },
    { id: '4', kind: 'budget', state: 'expired' },
  ];
  assert.deepEqual(
    filterInboxItems(items, 'pending').map((item) => item.id),
    ['1', '2'],
  );
  assert.deepEqual(
    filterInboxItems(items, 'read').map((item) => item.id),
    ['2'],
  );
  assert.deepEqual(
    filterInboxItems(items, 'ignored').map((item) => item.id),
    ['3', '4'],
  );
  assert.equal(filterInboxItems(items, 'all', 'budget').length, 1);

  assert.deepEqual(buildInboxResolveBody('approve', {}), { action: 'approve' });
  assert.deepEqual(buildInboxResolveBody('modify', { note: ' 改一下 ' }), {
    action: 'modify',
    note: '改一下',
  });
  assert.deepEqual(buildInboxResolveBody('resolve', { content: '采纳 A', note: '' }), {
    action: 'resolve',
    content: '采纳 A',
  });
  assert.equal('userDecision' in buildInboxResolveBody('approve'), false);
});

test('F3 blackboard：归一/过滤/冲突/容量提示/绝对路径脱敏', () => {
  const knowledge = {
    entries: [
      {
        id: 'knowledge-001',
        kind: 'claim',
        content: '采用方案 B',
        status: 'open',
        sourceHarness: 'workbuddy',
        sourceTask: 't1',
        round: 1,
        evidence: [{ kind: 'file', ref: 'C:\\Users\\me\\secret\\plan.md', note: '设计' }],
        conflictsWith: ['knowledge-002'],
        conflictState: 'open',
      },
      {
        id: 'knowledge-002',
        kind: 'review_finding',
        content: '方案 B 的成本证据不足',
        status: 'pending',
        sourceHarness: 'dsh',
        sourceTask: 't2',
        round: 2,
        conflictsWith: ['knowledge-001'],
        conflictState: 'resolved',
      },
      { id: 'knowledge-003', kind: 'evidence', content: 'x'.repeat(600), evidence: [] },
      { id: 'knowledge-004', type: 'question', content: '是否需要回滚方案？' },
      { id: 'bad' },
      { id: 'empty', content: '' },
    ],
    problems: ['无法解析的条目：{bad', '第二行问题', '第三行问题', '第四行问题'],
  };
  const normalized = normalizeBlackboard(knowledge);
  assert.equal(normalized.entries.length, 4);
  assert.equal(normalized.entries[0].kindLabel, '主张');
  assert.equal(normalized.entries[0].evidence[0].ref, '…/plan.md');
  assert.equal(normalized.entries[0].long, false);
  assert.equal(normalized.entries[2].long, true);
  assert.equal(normalized.entries[3].kind, 'open_question');
  assert.equal(sanitizeRef('/home/user/.ssh/id_rsa'), '…/id_rsa');
  assert.equal(sanitizeRef('src/app.js'), 'src/app.js');
  assert.equal(sanitizeRef('see /home/user/.ssh/id_rsa'), 'see …/id_rsa');
  assert.equal(sanitizeRef('https://example.com/docs/page'), 'https://example.com/docs/page');

  assert.equal(filterBlackboardEntries(normalized.entries, { kind: 'claim' }).length, 1);
  assert.equal(filterBlackboardEntries(normalized.entries, { status: 'pending' }).length, 1);
  assert.equal(filterBlackboardEntries(normalized.entries, { conflict: 'open' }).length, 1);
  assert.equal(filterBlackboardEntries(normalized.entries, { query: '回滚' }).length, 1);
  assert.equal(filterBlackboardEntries(normalized.entries, { query: 'WORKBUDDY' }).length, 1);

  const conflicts = buildConflicts(normalized.entries);
  assert.equal(conflicts.length, 1, '双向冲突只展示一对');
  assert.equal(conflicts[0].state, 'open');
  assert.equal(conflicts[0].stateLabel, '冲突未决');
  assert.equal(conflicts[0].right.id, 'knowledge-002');

  const problems = blackboardProblems(knowledge, normalized);
  assert.equal(problems.items.length, 3);
  assert.equal(problems.truncated, true);
  assert.ok(problems.items.some((line) => line.includes('600 字')));

  const many = Array.from({ length: 200 }, (_, index) => ({ id: `k-${index}`, kind: 'todo', content: 't' }));
  const cap = blackboardProblems({ entries: many, problems: [] });
  assert.ok(cap.items.some((line) => line.includes('200 条')));
});

test('F3 blackboard：panel 结构/早停与 finding 摘要折叠', () => {
  const structured = extractPanelStructured({
    s1: '正文\n{"consensus":["方案 B"],"disagreements":["成本"],"unresolved":["回滚"],"continue":false}\nCONTINUE: false',
    s2: 'not json',
  });
  assert.deepEqual(structured, {
    consensus: ['方案 B'],
    disagreements: ['成本'],
    unresolved: ['回滚'],
    continue: false,
  });
  assert.equal(extractPanelStructured({ a: '无结构化输出' }), null);

  const run = {
    id: 'run_panel',
    design: { tasks: [{ id: 'discuss', kind: 'panel', params: { maxRounds: 3 } }] },
    graph: {
      tasks: [
        { id: 'discuss_r1_p1', status: 'COMPLETED' },
        { id: 'discuss_r1_h', status: 'COMPLETED' },
        { id: 'discuss_r2_p1', status: 'SKIPPED' },
        { id: 'discuss_r2_h', status: 'SKIPPED' },
      ],
    },
  };
  const panel = panelRoundInfo(run, {
    h1: '{"consensus":["方案 B"],"disagreements":[],"unresolved":[],"continue":false}',
  });
  assert.equal(panel.isPanel, true);
  assert.equal(panel.rounds, 1);
  assert.equal(panel.maxRounds, 3);
  assert.equal(panel.earlyStopped, true);
  assert.deepEqual(panel.consensus, ['方案 B']);
  assert.match(panel.earlyReason, /CONTINUE: false|早停/);

  const knowledge = {
    entries: [
      { id: 'k1', kind: 'review_finding', content: '缺少测试证据', sourceHarness: 'dsh', status: 'open' },
      { id: 'k2', kind: 'open_question', content: '是否兼容旧数据？', status: 'open' },
      { id: 'k3', kind: 'claim', content: '方案可行', conflictsWith: ['k4'], conflictState: 'open' },
      { id: 'k4', kind: 'claim', content: '方案不可行', conflictsWith: ['k3'], conflictState: 'open' },
    ],
  };
  const summary = buildFindingSummary({
    knowledge,
    outputs: { h1: '{"consensus":["可行"],"disagreements":["成本"],"unresolved":[],"continue":false}' },
    run,
    graphView: {
      nodes: [{ id: 'n1', title: '复核', findings: [{ kind: 'review_finding', text: '复核发现 1' }] }],
    },
  });
  assert.equal(summary.hasAny, true);
  assert.equal(summary.reviewCount, 2);
  assert.equal(summary.reviewFindings.length, 2);
  assert.equal(summary.openQuestionCount, 1);
  assert.equal(summary.openConflictCount, 1);
  assert.equal(summary.conflicts.length, 1);
  assert.equal(summary.panel.consensus[0], '可行');
  assert.equal(summary.panel.earlyStopped, true);

  const empty = buildFindingSummary({ knowledge: null, run: { id: 'run_x', graph: { tasks: [] } } });
  assert.equal(empty.hasAny, false);
});

test('F3 trigger：表单校验、GitHub 禁用、secret 不写入、沙箱更严、预算与摘要', () => {
  const options = triggerTypeOptions();
  assert.ok(options.find((item) => item.id === 'github')?.disabled);
  assert.equal(options.filter((item) => !item.disabled).length, 6);
  assert.equal(isSandboxAllowed('inherit', 'required'), true);
  assert.equal(isSandboxAllowed('off', 'required'), false);
  assert.equal(isSandboxAllowed('prefer', 'off'), true);
  assert.equal(isSandboxAllowed('off', 'prefer'), false);

  const node = {
    id: 'trg1',
    kind: 'trigger',
    title: '入口',
    trigger: {
      type: 'schedule',
      enabled: true,
      schedule: { everySec: 900 },
      params: { target: 'release' },
      permissions: { fullAccess: false, sandboxMode: 'inherit' },
      files: { paths: [] },
    },
  };
  const base = triggerFormFromNode(node);
  assert.equal(base.type, 'schedule');
  assert.equal(base.everySec, 900);
  assert.equal(base.params, 'target=release');
  assert.equal('secret' in base, false);

  const ok = buildTriggerPatch(
    node,
    { type: 'file', paths: 'src/\npackage.json', step: '' },
    { globalSandbox: 'off' },
  );
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.trigger.files.paths, ['src/', 'package.json']);
  assert.equal(ok.trigger.permissions.fullAccess, false);

  const ops = buildTriggerOps(node, { type: 'schedule', everySec: 30 });
  assert.equal(ops.ok, false);
  assert.ok(ops.problems.some((line) => line.includes('60')));
  const validOps = buildTriggerOps(node, { enabled: false });
  assert.equal(validOps.ok, true);
  assert.equal(validOps.ops[0].op, 'updateTrigger');
  assert.equal(validOps.ops[0].trigger.enabled, false);

  const github = buildTriggerPatch(node, { type: 'github' });
  assert.equal(github.ok, false);
  assert.ok(github.problems.some((line) => line.includes('GitHub')));
  const secret = buildTriggerPatch(node, { secret: 'abc' });
  assert.equal(secret.ok, false);
  const full = buildTriggerPatch(node, { fullAccess: true });
  assert.equal(full.ok, false);
  const weakSandbox = buildTriggerPatch(node, { sandboxMode: 'off' }, { globalSandbox: 'required' });
  assert.equal(weakSandbox.ok, false);
  const badPath = buildTriggerPatch(node, { type: 'file', paths: '../escape' });
  assert.equal(badPath.ok, false);
  const emptyFiles = buildTriggerPatch(node, { type: 'file', paths: '' });
  assert.equal(emptyFiles.ok, false);
  const badParams = buildTriggerPatch(node, { params: '1bad=x' });
  assert.equal(badParams.ok, false);

  assert.equal(addTriggerOp().op, 'updateTrigger');
  assert.equal(addTriggerOp().trigger.type, 'manual');
  assert.equal(addTriggerOp().trigger.enabled, false);

  const view = triggerNodeView(node);
  assert.equal(view.isTrigger, true);
  assert.equal(view.typeLabel, '定时');
  assert.match(view.summary, /已启用/);
  assert.equal(triggerNodeView({ kind: 'agent' }), null);
});

test('F3 automation：保存授权表单、预算夹紧、沙箱更严、重授权与脱敏', () => {
  const form = {
    name: '每日巡检',
    workflowId: 'wf_12345678',
    type: 'schedule',
    enabled: true,
    everySec: 1800,
    paths: '',
    debounceSec: 30,
    recursive: true,
    minIntervalSec: 60,
    maxRunsPerHour: 6,
    paramsText: 'target=release',
    sandboxMode: 'prefer',
    policy: 'stop',
    maxTokens: 5000,
    maxCostUsd: 10,
    maxDurationMs: '',
    inboxTimeout: 'cancel',
    notifyOnFailure: true,
    graphPin: 'pinned',
    secret: '',
  };
  const ok = validateAutomationForm(form, {
    globalBudget: { limits: { maxTokens: 1000, maxCostUsd: 5 } },
    globalSandbox: 'off',
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.payload.permissions.fullAccess, false);
  assert.equal(ok.payload.permissions.sandboxMode, 'prefer');
  assert.equal(ok.payload.confirm, true);
  assert.deepEqual(ok.payload.params, { target: 'release' });
  assert.deepEqual(ok.clamped.sort(), ['maxCostUsd', 'maxTokens']);
  assert.equal(ok.payload.budget.limits.maxTokens, 1000);
  assert.match(ok.clampNotice, /夹紧/);

  const badName = validateAutomationForm({ ...form, name: '' });
  assert.equal(badName.ok, false);
  const github = validateAutomationForm({ ...form, type: 'github' });
  assert.equal(github.ok, false);
  const weak = validateAutomationForm({ ...form, sandboxMode: 'off' }, { globalSandbox: 'required' });
  assert.equal(weak.ok, false);
  const full = validateAutomationForm({ ...form, fullAccess: true });
  assert.equal(full.ok, false);
  const badEvery = validateAutomationForm({ ...form, everySec: 10 });
  assert.equal(badEvery.ok, false);
  const fileEmpty = validateAutomationForm({ ...form, type: 'file', paths: '' });
  assert.equal(fileEmpty.ok, false);
  const secretWebhook = validateAutomationForm({ ...form, type: 'webhook', secret: 'topsecret' });
  assert.equal(secretWebhook.ok, true);
  assert.equal(secretWebhook.payload.secret, 'topsecret');
  assert.equal(JSON.stringify(secretWebhook.payload.permissions).includes('topsecret'), false);
  const cleared = validateAutomationForm({ ...form, type: 'webhook', clearSecret: true });
  assert.equal(cleared.payload.clearSecret, true);
  const clamped = clampAutomationBudget({ maxTokens: 99, maxDurationMs: 3000 }, { maxTokens: 10 });
  assert.deepEqual(clamped.limits, { maxTokens: 10, maxDurationMs: 3000 });
  assert.deepEqual(clamped.clamped, ['maxTokens']);

  const draftPayload = buildDraftAutomationPayload(
    { ...form, workflowId: '' },
    {
      baseRevision: 3,
      draftTrigger: { type: 'schedule', enabled: true, schedule: { everySec: 900 } },
    },
  );
  assert.equal(draftPayload.ok, true);
  assert.equal(draftPayload.payload.baseRevision, 3);
  assert.equal(draftPayload.payload.confirm, true);
  assert.equal(draftPayload.payload.trigger.type, 'schedule');
  assert.equal('workflowId' in draftPayload.payload, false);

  // 草稿 trigger 的预算 limits / 收件箱审批超时策略不能被表单默认值覆盖丢弃
  const preservedDraft = buildDraftAutomationPayload(
    { ...form, workflowId: '', policy: 'ask', maxTokens: 2000, maxCostUsd: '', maxDurationMs: '' },
    {
      baseRevision: 4,
      draftTrigger: {
        type: 'schedule',
        enabled: true,
        schedule: { everySec: 900 },
        budget: { policy: 'ask', limits: { maxDurationMs: 600000 } },
        inboxPolicy: { onApprovalTimeout: 'cancel', notifyOnFailure: true, approvalTimeoutMs: 120000 },
      },
    },
  );
  assert.equal(preservedDraft.ok, true);
  assert.equal(preservedDraft.payload.budget.policy, 'ask');
  assert.equal(preservedDraft.payload.budget.limits.maxDurationMs, 600000);
  assert.equal(preservedDraft.payload.budget.limits.maxTokens, 2000);
  assert.equal(preservedDraft.payload.trigger.budget.limits.maxDurationMs, 600000);
  assert.equal(preservedDraft.payload.trigger.budget.limits.maxTokens, 2000);
  assert.equal(preservedDraft.payload.inboxPolicy.approvalTimeoutMs, 120000);
  assert.equal(preservedDraft.payload.trigger.inboxPolicy.approvalTimeoutMs, 120000);

  const noBudget = buildDraftAutomationPayload(
    { ...form, workflowId: '', policy: 'stop', maxTokens: '', maxCostUsd: '', maxDurationMs: '' },
    { baseRevision: 1, draftTrigger: { type: 'manual', enabled: false } },
  );
  assert.equal(noBudget.ok, true);
  assert.equal('budget' in noBudget.payload, false);
  assert.equal('budget' in noBudget.payload.trigger, false);

  // 表单选择的 trigger 类型必须生效，不能被草稿节点旧类型覆盖
  const switchedType = buildDraftAutomationPayload(
    { ...form, workflowId: '', type: 'schedule', everySec: 300 },
    { baseRevision: 2, draftTrigger: { type: 'manual', enabled: false } },
  );
  assert.equal(switchedType.ok, true);
  assert.equal(switchedType.payload.type, 'schedule');
  assert.equal(switchedType.payload.trigger.type, 'schedule');
  assert.equal(switchedType.payload.trigger.schedule.everySec, 300);

  const row = automationRowModel(
    {
      id: 'trg_12345678',
      name: '巡检',
      workflowId: 'wf_1',
      workflowName: '模板 A',
      type: 'schedule',
      enabled: true,
      schedule: { everySec: 300 },
      workflowVersion: 2,
      nextRunAt: '2026-12-29T12:05:00.000Z',
      lastRunAt: '2026-12-29T11:55:00.000Z',
      lastState: 'COMPLETED',
      status: { templateVersionPinned: 2, templateVersionCurrent: 3, needsReauthorization: true },
    },
    NOW,
  );
  assert.equal(row.needsReauthorization, true);
  assert.equal(row.tone, 'warn');
  assert.match(row.statusLabel, /重新授权/);
  assert.match(row.versionText, /绑定 v2/);
  assert.match(row.versionText, /v3/);
  assert.match(reauthorizationNotice(row), /重新授权/);
  assert.equal(automationStatusLabel({ enabled: false, status: {} }), '已暂停');
  assert.equal(maskAutomationPath('C:\\Users\\me\\project\\src'), '…/src');
  assert.equal(maskAutomationPath('src/'), 'src/');
  assert.equal(maskAutomationPath('see /home/me/secret.txt'), 'see …/secret.txt');

  const restored = automationFormFromTrigger({
    name: '巡检',
    workflowId: 'wf_1',
    type: 'webhook',
    enabled: true,
    hasSecret: true,
    params: { a: '1' },
    permissions: { sandboxMode: 'required' },
  });
  assert.equal(restored.secret, '');
  assert.equal(restored.hasSecret, true);
  assert.equal(restored.paramsText, 'a=1');
  assert.equal(restored.sandboxMode, 'required');
});

test('F3 审批共享服务：同动作在途复用、相反动作并发明确拒绝', async () => {
  let calls = 0;
  let release = null;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const settled = [];
  const service = createApprovalService({
    request: async (path) => {
      calls += 1;
      await pending;
      return { approval: { status: 'approved' }, path };
    },
    onSettled: (event) => settled.push(event.action),
  });
  const first = service.decide({ runId: 'run_abcd', nodeId: 'ap1', action: 'approve' });
  const duplicate = service.decide({ runId: 'run_abcd', nodeId: 'ap1', action: 'approve' });
  await assert.rejects(
    () => service.decide({ runId: 'run_abcd', nodeId: 'ap1', action: 'reject' }),
    (error) => error.code === 'approval_action_inflight' && approvalErrorInfo(error).kind === 'conflict',
  );
  release();
  const [a, b] = await Promise.all([first, duplicate]);
  assert.equal(calls, 1, '同动作只发一次请求');
  assert.equal(a, b);
  assert.equal(a.approval.status, 'approved');
  assert.deepEqual(settled, ['approve']);
  assert.equal(service.isBusy('run_abcd', 'ap1'), false);
});

test('F3 审批共享服务：同步抛错不卡锁、onSettled 异常不影响审批结果', async () => {
  let calls = 0;
  const service = createApprovalService({
    request: () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('boom'), { code: 'offline' });
      return Promise.resolve({ approval: { status: 'rejected' } });
    },
    onSettled: () => {
      throw new Error('render failed');
    },
  });
  await assert.rejects(() => service.decide({ runId: 'run_sync', nodeId: 'ap1', action: 'approve' }), /boom/);
  assert.equal(service.isBusy('run_sync', 'ap1'), false, '同步抛错后不能残留锁');
  const result = await service.decide({ runId: 'run_sync', nodeId: 'ap1', action: 'reject' });
  assert.equal(result.approval.status, 'rejected');
  assert.equal(service.isBusy('run_sync', 'ap1'), false);
});

test('F3 动态标签映射：模型内标签/确认文案都有英文映射', () => {
  const source = fs.readFileSync(new URL('../public/i18n.js', import.meta.url), 'utf8');
  const keys = new Set();
  const entry = /^\s*(?:'((?:[^'\\]|\\.)*)'|([\p{ID_Start}$][\p{ID_Continue}$]*))\s*:/gmu;
  for (const match of source.matchAll(entry)) {
    const key = (match[1] ?? match[2]).replace(/\\(.)/g, (_, ch) =>
      ch === 'n' ? '\n' : ch === 't' ? '\t' : ch,
    );
    keys.add(key);
  }
  const required = [
    ...Object.values(APPROVAL_TIMEOUT_LABEL),
    ...Object.values(APPROVAL_RESULT_LABEL),
    ...Object.values(APPROVAL_STATUS_LABEL),
    ...Object.values(INBOX_KIND_LABEL),
    ...Object.values(INBOX_ACTION_LABEL),
    ...Object.values(INBOX_ACTION_CONFIRM),
    ...Object.values(BLACKBOARD_KIND_LABEL),
    ...Object.values(BLACKBOARD_STATUS_LABEL),
    ...Object.values(CONFLICT_LABEL),
    ...Object.values(TRIGGER_TYPE_LABEL),
    ...Object.values(TRIGGER_TYPE_HINT),
    ...Object.values(SANDBOX_LABEL),
  ];
  const missing = [...new Set(required)].filter((text) => text && !keys.has(text));
  assert.deepEqual(missing, [], `动态标签缺少英文映射：${missing.join(' | ')}`);
});
