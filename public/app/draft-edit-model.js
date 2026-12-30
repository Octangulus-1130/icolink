/* eslint-disable complexity -- 字段映射/表单初值线性分支集中一处，便于与后端契约逐项对照。 */
/**
 * Phase F2 纯模型：右栏草稿编辑（dirty 字段 → 结构化 ops）、版本来源/回滚参数、
 * dirty 冲突策略、已应用差异卡撤销唯一性。不读 DOM、不发请求。
 */
import { t } from '../i18n.js';
import {
  executorTargets,
  executorOp,
  roundsOp,
  consensusOp,
  budgetOp,
  budgetSummaryParts,
  askUserEditPatch,
} from './plan-card-model.js';
import { buildTriggerOps, triggerFormFromNode } from './trigger-model.js';
import { harnessDisplayName } from './format.js';

/** G2.4：当前复核者不在可用模型列表时的回退显示——显示名优先，未知回退人话「当前复核者」而非内部 id。 */
export function reviewerFallbackOption(id, harnesses = []) {
  const key = String(id || '');
  if (!key) return ['', t('无复核')];
  const display = harnessDisplayName(key, Array.isArray(harnesses) ? harnesses : []);
  return [key, display && display !== key ? display : t('当前复核者')];
}

const TRIGGER_FIELD_MAP = {
  'trigger.type': 'type',
  'trigger.enabled': 'enabled',
  'trigger.everySec': 'everySec',
  'trigger.paths': 'paths',
  'trigger.debounceSec': 'debounceSec',
  'trigger.recursive': 'recursive',
  'trigger.minIntervalSec': 'minIntervalSec',
  'trigger.maxRunsPerHour': 'maxRunsPerHour',
  'trigger.params': 'params',
  'trigger.sandboxMode': 'sandboxMode',
  'trigger.policy': 'policy',
  'trigger.maxTokens': 'maxTokens',
  'trigger.maxCostUsd': 'maxCostUsd',
  'trigger.inboxTimeout': 'inboxTimeout',
  'trigger.notifyOnFailure': 'notifyOnFailure',
  'trigger.runStates': 'runStates',
  'trigger.graphPin': 'graphPin',
};

const SOURCE_LABEL = {
  initial: '初始',
  template: '模板',
  planner: '规划',
  edit: '编辑',
  manual: '手动编辑',
  patch: '改图',
  replan: '重新规划',
  undo: '撤销',
  fork: '复制',
};

export function historySourceLabel(source) {
  const key = String(source || '').trim();
  if (!key) return '';
  return SOURCE_LABEL[key] ? t(SOURCE_LABEL[key]) : key;
}

export function buildEditForm(node, draft, models = []) {
  const budget = draft?.defaults?.budget || {};
  const limits = budget.limits || {};
  const targets = executorTargets(node);
  const executors = targets.map((target, index) => ({
    index,
    kind: target.kind,
    field: target.field || '',
    harnessId: target.harnessId || '',
    isParticipant: target.kind === 'participant',
  }));
  let reviewer = { kind: null, value: '' };
  if (node?.kind === 'review') {
    reviewer = { kind: 'review', value: node.params?.reviewerHarness || '' };
  } else if (node?.kind === 'agent') {
    reviewer = { kind: 'agent', value: node.reviewer || '' };
  }
  return {
    title: node?.title || '',
    description: node?.description || '',
    executors,
    reviewer,
    rounds:
      node?.kind === 'panel'
        ? Number(node.params?.maxRounds ?? 2)
        : node?.kind === 'loop'
          ? Number(node.params?.maxIterations ?? 1)
          : null,
    consensus: node?.kind === 'panel' ? node.params?.consensus?.strategy || 'all' : null,
    maxRevisions: node?.kind === 'review' ? Number(node.params?.maxRevisions ?? 1) : null,
    timeout: ['panel', 'loop', 'parallel'].includes(node?.kind)
      ? Number(node?.params?.timeoutSec || 0)
      : null,
    triggerEnabled: node?.kind === 'trigger' ? node?.trigger?.enabled === true : null,
    trigger: node?.kind === 'trigger' ? triggerFormFromNode(node) : null,
    askUser:
      node?.kind === 'ask_user'
        ? {
            question: node.question || '',
            optionsText: (Array.isArray(node.options) ? node.options : [])
              .map((item) => item.label)
              .join('\n'),
            allowMultiple: node.allowMultiple === true,
            allowFreeText: node.allowFreeText !== false,
          }
        : null,
    budget: {
      maxTokens: limits.maxTokens ?? '',
      maxCostUsd: limits.maxCostUsd ?? '',
      policy: budget.policy || 'stop',
      summary: budgetSummaryParts(budget),
    },
    models: (Array.isArray(models) ? models : []).map((item) => ({
      id: item.id,
      name: item.name || item.id,
    })),
  };
}

function parseBudgetLimit(raw) {
  const text = String(raw ?? '').trim();
  if (text === '') return null;
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) return NaN;
  return value;
}

export function buildDirtyOps(node, draft, dirty = {}, _models = [], options = {}) {
  const ops = [];
  const problems = [];
  if (!node || !draft || typeof dirty !== 'object' || !dirty) return { ops, problems };
  const has = (key) => Object.prototype.hasOwnProperty.call(dirty, key);
  const nodeId = node.id;

  const pushUpdate = (patch) => {
    if (!patch || !Object.keys(patch).length) return;
    ops.push({ op: 'updateNode', id: nodeId, patch });
  };

  if (has('title')) {
    const next = String(dirty.title ?? '').trim();
    if (!next) problems.push(t('节点标题不能为空'));
    else if (next !== String(node.title || '')) pushUpdate({ title: next.slice(0, 60) });
  }
  if (has('description')) {
    const next = String(dirty.description ?? '').trim();
    if (node.kind === 'agent' && !next) problems.push(t('任务节点需要描述'));
    else if (next !== String(node.description || '')) pushUpdate({ description: next.slice(0, 4000) });
  }

  const targets = executorTargets(node);
  targets.forEach((target, index) => {
    const key = `executor.${index}`;
    if (!has(key)) return;
    const next = String(dirty[key] ?? '').trim();
    if (next === String(target.harnessId || '').trim()) return;
    if (!next) {
      if (target.kind === 'field') {
        pushUpdate({ [target.field || 'assignedHarness']: null });
      }
      return;
    }
    const op = executorOp(node, target, next);
    if (op) ops.push(op);
  });

  if (has('reviewer')) {
    const next = String(dirty.reviewer ?? '').trim();
    if (node.kind === 'review') {
      const current = String(node.params?.reviewerHarness || '').trim();
      if (next !== current) pushUpdate({ params: { reviewerHarness: next } });
    } else if (node.kind === 'agent') {
      const current = String(node.reviewer || '').trim();
      if (next !== current) {
        if (next && next === String(node.assignedHarness || '').trim()) {
          problems.push(t('复核者不能与被复核任务使用同一 Harness'));
        } else {
          pushUpdate({ reviewer: next || null });
        }
      }
    }
  }

  if (has('rounds') && (node.kind === 'panel' || node.kind === 'loop')) {
    const value = Number(dirty.rounds);
    if (!Number.isInteger(value) || value < 1 || value > 5) {
      problems.push(t('轮数必须是 1–5 的整数'));
    } else {
      const op = roundsOp(node, value);
      if (op) ops.push(op);
    }
  }
  if (has('consensus') && node.kind === 'panel') {
    const op = consensusOp(node, String(dirty.consensus || ''));
    if (op) ops.push(op);
  }
  if (has('maxRevisions') && node.kind === 'review') {
    const value = Number(dirty.maxRevisions);
    if (!Number.isInteger(value) || value < 0 || value > 3) {
      problems.push(t('最多修订必须是 0–3 的整数'));
    } else if (value !== Number(node.params?.maxRevisions ?? 1)) {
      pushUpdate({ params: { maxRevisions: value } });
    }
  }
  if (node.kind === 'ask_user') {
    const keys = ['askQuestion', 'askOptionsText', 'askAllowMultiple', 'askAllowFreeText'];
    if (keys.some((key) => has(key))) {
      const currentOptionsText = (Array.isArray(node.options) ? node.options : [])
        .map((item) => item.label)
        .join('\n');
      const result = askUserEditPatch(node, {
        question: has('askQuestion') ? dirty.askQuestion : node.question || '',
        optionsText: has('askOptionsText') ? dirty.askOptionsText : currentOptionsText,
        allowMultiple: has('askAllowMultiple')
          ? dirty.askAllowMultiple === true || dirty.askAllowMultiple === 'true'
          : node.allowMultiple === true,
        allowFreeText: has('askAllowFreeText')
          ? dirty.askAllowFreeText === true || dirty.askAllowFreeText === 'true'
          : node.allowFreeText !== false,
      });
      if (!result.ok) {
        const map = {
          question_required: '请填写问题',
          options_range: '选项需要 2–6 个，或留空只让用户输入',
          duplicate: '选项文字不能重复',
          no_answer_channel: '至少保留选项或允许补充文字',
        };
        problems.push(t(map[result.error] || '请检查提问内容'));
      } else if (Object.keys(result.patch).length) {
        pushUpdate(result.patch);
      }
    }
  }
  if (has('timeout') && (node.kind === 'panel' || node.kind === 'loop' || node.kind === 'parallel')) {
    const value = Number(dirty.timeout);
    const current = Number(node.params?.timeoutSec || 0);
    if (!Number.isInteger(value) || value < 0 || value > 3600) {
      problems.push(t('超时必须是 0–3600 秒的整数'));
    } else if (value !== current) {
      pushUpdate({ params: { timeoutSec: value } });
    }
  }
  if (node.kind === 'trigger') {
    const form = {};
    for (const [dirtyKey, formKey] of Object.entries(TRIGGER_FIELD_MAP)) {
      if (has(dirtyKey)) form[formKey] = dirty[dirtyKey];
    }
    if (has('triggerEnabled') && !has('trigger.enabled')) {
      form.enabled = dirty.triggerEnabled === true || dirty.triggerEnabled === 'true';
    }
    if (Object.keys(form).length) {
      const result = buildTriggerOps(node, form, options);
      if (!result.ok) problems.push(...result.problems);
      else if (result.ops.length) {
        // 兼容旧端：只有启用开关变化时保持最小 patch 形状。
        const onlyEnabled =
          Object.keys(form).length === 1 &&
          Object.prototype.hasOwnProperty.call(form, 'enabled') &&
          has('triggerEnabled') &&
          !has('trigger.enabled');
        if (onlyEnabled) {
          const next = form.enabled === true || form.enabled === 'true';
          if (next !== (node.trigger?.enabled === true)) {
            ops.push({ op: 'updateTrigger', nodeId, trigger: { enabled: next } });
          }
        } else {
          ops.push(result.ops[0]);
        }
      }
    }
  }

  const budgetKeys = ['budget.maxTokens', 'budget.maxCostUsd', 'budget.policy'];
  if (budgetKeys.some((key) => has(key))) {
    const budget = draft.defaults?.budget || {};
    const limits = budget.limits || {};
    const maxTokens = has('budget.maxTokens')
      ? parseBudgetLimit(dirty['budget.maxTokens'])
      : (limits.maxTokens ?? null);
    const maxCostUsd = has('budget.maxCostUsd')
      ? parseBudgetLimit(dirty['budget.maxCostUsd'])
      : (limits.maxCostUsd ?? null);
    if (Number.isNaN(maxTokens) || Number.isNaN(maxCostUsd)) {
      problems.push(t('预算必须是大于 0 的数字'));
    } else {
      const policy = ['stop', 'ask', 'degrade'].includes(dirty['budget.policy'])
        ? dirty['budget.policy']
        : budget.policy || 'stop';
      const op = budgetOp(draft, { maxTokens, maxCostUsd, policy });
      if (op) ops.push(op);
    }
  }

  return { ops, problems };
}

export function buildDeleteOps(node) {
  if (!node?.id) return [];
  return [{ op: 'removeNode', id: node.id }];
}

export function rollbackParams(draft, toRevision) {
  if (!draft?.id) return { ok: false, reason: t('没有可回滚的草稿') };
  const current = Number(draft.revision);
  const target = Number(toRevision);
  if (!Number.isInteger(target) || target < 1) {
    return { ok: false, reason: t('回滚目标版本不合法') };
  }
  if (!Number.isInteger(current) || current <= 1) {
    return { ok: false, reason: t('没有可回滚的历史版本') };
  }
  if (target >= current) {
    return { ok: false, reason: t('只能回滚到更早的版本') };
  }
  return { ok: true, body: { baseRevision: current, toRevision: target } };
}

export function versionDiffParams(currentRevision, targetRevision) {
  const current = Number(currentRevision);
  const target = Number(targetRevision);
  if (!Number.isInteger(current) || !Number.isInteger(target) || target < 1 || current < 1) return null;
  if (target === current) return null;
  return { from: target, to: current };
}

export function dirtyConflictPolicy({
  currentDraft = null,
  incomingDraft = null,
  selectedNodeId = '',
  dirtyKeys = [],
} = {}) {
  if (!incomingDraft) return { adopt: false, conflict: false, keepDirty: false, clearDirty: [] };
  const keys = Array.isArray(dirtyKeys) ? dirtyKeys.filter(Boolean) : [];
  const sameDraft = !currentDraft?.id || currentDraft.id === incomingDraft.id;
  if (!sameDraft) {
    return {
      adopt: true,
      resetDraft: true,
      conflict: false,
      keepDirty: false,
      clearDirty: keys,
      dropSelection: true,
    };
  }
  const sameRevision = Number(currentDraft?.revision || 0) === Number(incomingDraft.revision || 0);
  if (sameRevision) {
    return { adopt: true, conflict: false, keepDirty: keys.length > 0, clearDirty: [] };
  }
  if (!keys.length) {
    return { adopt: true, conflict: false, keepDirty: false, clearDirty: [] };
  }
  const tasks = Array.isArray(incomingDraft?.graph?.tasks) ? incomingDraft.graph.tasks : [];
  const nodeExists = !selectedNodeId || tasks.some((node) => node.id === selectedNodeId);
  if (!nodeExists) {
    return {
      adopt: true,
      conflict: true,
      keepDirty: false,
      clearDirty: keys,
      dropSelection: true,
      message: t('所选节点已不存在，已清除本地修改。'),
    };
  }
  return {
    adopt: true,
    conflict: true,
    keepDirty: true,
    clearDirty: [],
    message: t('草稿已更新到 v{revision}，已保留你的修改，请重新应用。', {
      revision: incomingDraft.revision,
    }),
  };
}

export function cardCanUndo(card, draft, _cards = []) {
  if (!card || !draft?.id) return false;
  if (card.draftId !== draft.id) return false;
  if (card.status !== 'applied') return false;
  if (card.appliedRevision === null || card.appliedRevision === undefined) return false;
  return Number(card.appliedRevision) === Number(draft.revision);
}

export function planCardShowsUndo(cards, draft) {
  if (!draft?.id) return true;
  return !(Array.isArray(cards) ? cards : []).some((card) => cardCanUndo(card, draft));
}

export function rollbackNotice(fromRevision, newRevision) {
  return t('已回滚到 v{from}（当前 v{to}），需重新确认并运行', {
    from: fromRevision,
    to: newRevision,
  });
}

export function previewNotice(newRevision) {
  return t('已更新到 v{revision}，需重新确认并运行', { revision: newRevision });
}

export function appliedNotice(newRevision) {
  return t('已应用修改到 v{revision}，需重新确认并运行', { revision: newRevision });
}

export function readonlyDraft(draft) {
  if (!draft) return false;
  return draft.status === 'consumed' || draft.status === 'running';
}
