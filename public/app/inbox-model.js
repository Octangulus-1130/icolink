/**
 * Phase F3 纯模型：收件箱六类条目、处置动作映射与过滤（不读 DOM、不发请求）。
 * 动作以服务端 item.actions 为准；这里只负责人类可读文案、危险确认与请求体构造。
 */
import { t } from '../i18n.js';

export const INBOX_KINDS = Object.freeze([
  'decision',
  'approval',
  'ask_user',
  'budget',
  'review_human',
  'knowledge_conflict',
  'automation_failure',
]);

export const INBOX_KIND_LABEL = {
  decision: '待决定',
  approval: '人工确认',
  ask_user: '需要你回答',
  budget: '预算授权',
  review_human: '人工复核',
  knowledge_conflict: '知识冲突',
  automation_failure: '自动化失败',
};

export const INBOX_KIND_ICON = {
  decision: 'i-check',
  approval: 'i-shield',
  ask_user: 'i-kind-agent',
  budget: 'i-chart',
  review_human: 'i-edit',
  knowledge_conflict: 'i-book',
  automation_failure: 'i-clock',
};

export const INBOX_ACTION_LABEL = {
  accept: '接受',
  modify: '需修改',
  reject: '拒绝',
  grant: '追加额度',
  deny: '忽略并停止',
  approve: '批准',
  answer: '去回答',
  acknowledge: '已处理',
  ignore: '忽略',
  resolve: '裁决',
  close: '关闭冲突',
  supersede: '标记取代',
};

const ACTION_TONE = {
  accept: 'primary',
  approve: 'primary',
  answer: 'primary',
  grant: 'primary',
  resolve: 'primary',
  acknowledge: 'primary',
  modify: 'quiet',
  reject: 'danger',
  deny: 'danger',
  close: 'danger',
  supersede: 'quiet',
  ignore: 'quiet',
};

export const INBOX_ACTION_CONFIRM = {
  reject: '确认拒绝？',
  deny: '确认停止并忽略？',
  close: '确认关闭这个冲突？',
  supersede: '确认标记为已取代？',
};

export function inboxKindLabel(kind) {
  return t(INBOX_KIND_LABEL[kind] || kind || '事项');
}

export function inboxKindIcon(kind) {
  return INBOX_KIND_ICON[kind] || 'i-inbox';
}

const INBOX_PATH_MASK_RE =
  /(?:^|(?<![A-Za-z0-9]))(?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\/(?:Users|home|root|etc|opt|tmp|srv|var|usr|private|mnt|Volumes|Library|data|media)\/)[^\s"'<>|]*/g;

/** 脱敏摘要：去掉绝对路径前缀、控制字符并限长；列表不展示敏感正文。 */
export function safeInboxText(value, max = 200) {
  let text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(INBOX_PATH_MASK_RE, (match) => {
      const parts = match.split(/[\\/]/).filter(Boolean);
      const last = parts[parts.length - 1] || '';
      return last ? `…/${last.slice(0, 40)}` : '…';
    })
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > max) text = `${text.slice(0, max - 1)}…`;
  return text;
}

export function inboxActionIds(item) {
  return Array.isArray(item?.actions) ? item.actions.filter((id) => typeof id === 'string') : [];
}

/** 动作描述：标签、语气、是否需要内联二次确认、是否需要输入备注/内容。 */
export function inboxActionView(action, kind, { pending = true } = {}) {
  const id = String(action || '');
  if (!id) return null;
  const confirm = INBOX_ACTION_CONFIRM[id] || '';
  return {
    id,
    label: t(INBOX_ACTION_LABEL[id] || id),
    tone: ACTION_TONE[id] || 'quiet',
    confirmLabel: confirm ? t(confirm) : '',
    needsConfirm: Boolean(confirm),
    needsNote: id === 'modify' || id === 'reject',
    needsContent: kind === 'knowledge_conflict' && id === 'resolve',
    disabled: !pending,
  };
}

export function inboxActionsFor(item) {
  const pending = item?.state === 'pending' && !item?.resolvedAt;
  if (!pending) return [];
  return inboxActionIds(item)
    .map((id) => inboxActionView(id, item.kind, { pending }))
    .filter(Boolean);
}

export function inboxStateLabel(item) {
  if (item?.resolvedAt || item?.state === 'resolved') {
    const action = item?.resolution?.action || '';
    const label = INBOX_ACTION_LABEL[action] ? t(INBOX_ACTION_LABEL[action]) : t('已处置');
    return t('已处置 · {action}', { action: label });
  }
  if (item?.state === 'expired') return t('已过期');
  if (item?.read) return t('已读');
  return t('待处置');
}

// eslint-disable-next-line complexity -- 收件箱条目视图字段映射/动作推导集中一处。
export function inboxItemView(item) {
  const kind = INBOX_KINDS.includes(item?.kind) ? item.kind : 'decision';
  const runId = String(item?.runId || '');
  const threadId = String(item?.threadId || runId || '');
  const automationId = String(item?.automationId || '');
  const rawTitle = String(item?.title || '');
  const summary = safeInboxText(item?.summary || '', 180);
  const title = safeInboxText(rawTitle || summary || inboxKindLabel(kind), 80);
  return {
    id: String(item?.id || ''),
    kind,
    kindLabel: inboxKindLabel(kind),
    kindIcon: inboxKindIcon(kind),
    title,
    summary,
    threadId,
    runId,
    automationId,
    nodeId: String(item?.nodeId || ''),
    state: String(item?.state || 'pending'),
    stateLabel: inboxStateLabel(item),
    read: item?.read === true,
    resolved: Boolean(item?.resolvedAt || item?.state === 'resolved'),
    resolvedAt: item?.resolvedAt || '',
    resolutionAction: item?.resolution?.action || '',
    createdAt: String(item?.createdAt || ''),
    expiresAt: String(item?.expiresAt || ''),
    pending: item?.state === 'pending' && !item?.resolvedAt,
    expiredLike:
      item?.state === 'expired' ||
      (item?.state === 'pending' &&
        Number.isFinite(Date.parse(String(item?.expiresAt || ''))) &&
        Date.parse(String(item.expiresAt)) <= Date.now()),
    actions: inboxActionsFor(item),
    askOptions: (Array.isArray(item?.askOptions) ? item.askOptions : [])
      .filter((option) => option && option.id && option.label)
      .slice(0, 6)
      .map((option) => ({
        id: String(option.id).slice(0, 24),
        label: safeInboxText(option.label, 120),
      })),
    allowMultiple: item?.allowMultiple === true,
    allowFreeText: item?.allowFreeText !== false,
    isNotification: kind === 'automation_failure',
    canLocate: Boolean(threadId || runId || automationId),
  };
}

/**
 * 过滤/分页参数。tab：pending(未读/待处置) / all / read(已读通知) / ignored(已忽略/已处置)。
 * read/ignored 需要拉 state=all 再在本地过滤；服务端分页仍按 limit 拉取。
 */
export function inboxQuery({ tab = 'pending', kind = '', cursor = '', limit = 30 } = {}) {
  const state = tab === 'pending' ? 'pending' : 'all';
  const params = new URLSearchParams();
  params.set('state', state);
  if (INBOX_KINDS.includes(kind)) params.set('kind', kind);
  const safeLimit =
    Number.isInteger(Number(limit)) && Number(limit) >= 1 && Number(limit) <= 100 ? Number(limit) : 30;
  params.set('limit', String(safeLimit));
  if (/^\d{1,6}$/.test(String(cursor || ''))) params.set('cursor', String(cursor));
  return params.toString();
}

export function filterInboxItems(items, tab = 'pending', kind = '') {
  const list = Array.isArray(items) ? items : [];
  return list.filter((item) => {
    if (kind && item.kind !== kind) return false;
    if (tab === 'pending') return item.state === 'pending' && !item.resolvedAt;
    if (tab === 'read') {
      return (
        item.read === true &&
        !item.resolved &&
        !item.resolvedAt &&
        item.state !== 'resolved' &&
        item.state !== 'expired'
      );
    }
    if (tab === 'ignored') {
      return Boolean(
        item.resolved || item.resolvedAt || item.state === 'expired' || item.state === 'resolved',
      );
    }
    return true;
  });
}

/** 点击条目定位目标：优先关联运行（打开 thread/run），失败给清晰空态；自动化失败无运行时打开自动化总览。 */
export function inboxNavigationTarget(item) {
  if (!item) return null;
  const runId = String(item.runId || '');
  const threadId = String(item.threadId || '');
  const automationId = String(item.automationId || '');
  if (runId || (threadId && /^run_/.test(threadId))) {
    return { type: 'run', runId: runId || threadId, threadId: threadId || runId };
  }
  if (automationId) return { type: 'automation', automationId };
  return null;
}

/** 构造 resolve 请求体：不自动批准、不伪造决定；仅传递用户显式输入。 */
export function buildInboxResolveBody(action, { note = '', content = '', objective = '' } = {}) {
  const id = String(action || '').trim();
  const body = { action: id };
  const cleanNote = String(note || '')
    .trim()
    .slice(0, 200);
  if (cleanNote) body.note = cleanNote;
  if (id === 'resolve' && String(content || '').trim()) {
    body.content = String(content).trim().slice(0, 2000);
  }
  if (id === 'resolve' && String(objective || '').trim()) {
    body.objective = String(objective).trim().slice(0, 200);
  }
  return body;
}

export function inboxCountText(count) {
  const n = Math.max(0, Number(count) || 0);
  return n > 99 ? '99+' : String(n);
}

export function inboxEmptyText(tab = 'pending', kind = '') {
  if (kind) return t('这个类型下没有待处理事项。');
  if (tab === 'read') return t('没有已读通知。');
  if (tab === 'ignored') return t('没有已忽略或已处置的事项。');
  if (tab === 'all') return t('收件箱是空的。');
  return t('没有待处理事项。');
}

export function inboxResolvedNotice(result) {
  if (!result) return t('已处置');
  if (result.reused) return t('这项已经处置过，结果保持一致。');
  return t('已处置');
}
