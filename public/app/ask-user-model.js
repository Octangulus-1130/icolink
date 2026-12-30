/**
 * H1.2「向你提问」纯模型：卡片显示模型、回答草稿校验、端点与错误文案映射。
 * 不读 DOM、不发请求；只根据公开 run.askUsers / graph 任务推导。
 */
import { t } from '../i18n.js';

export const ASK_USER_STATUS_LABEL = {
  pending: '等待你的回答',
  answered: '已回答',
  cancelled: '已取消',
  expired: '已过期',
  orphaned: '已中断',
};

export function askUserEndpoint(runId, nodeId) {
  if (!runId || !nodeId) return '';
  return `/api/runs/${encodeURIComponent(runId)}/ask-user/${encodeURIComponent(nodeId)}/answer`;
}

// eslint-disable-next-line complexity -- 从公开运行/任务图归并提问条目，分支逐项核对。
export function askUserList(run) {
  if (!run || typeof run !== 'object') return [];
  const tasks = Array.isArray(run.graph?.tasks) ? run.graph.tasks : [];
  const nodeById = new Map(tasks.map((task) => [task?.id, task]));
  const fromRun = Array.isArray(run.askUsers) ? run.askUsers : [];
  const out = [];
  const seen = new Set();
  for (const item of fromRun) {
    if (!item || typeof item !== 'object' || !item.nodeId || seen.has(item.nodeId)) continue;
    if (!item.question && !nodeById.get(item.nodeId)?.askUser) continue;
    seen.add(item.nodeId);
    out.push(item);
  }
  // 兼容旧快照/测试夹具：只有任务图上的 askUser、还没有 run.askUsers 时也能显示等待卡。
  for (const task of tasks) {
    if (!task || task.kind !== 'ask_user' || seen.has(task.id)) continue;
    const spec = task.askUser || null;
    if (!spec || !spec.question) continue;
    if (task.askUserState && task.askUserState !== 'pending') continue;
    out.push({
      nodeId: task.id,
      question: spec.question,
      options: Array.isArray(spec.options) ? spec.options : [],
      allowMultiple: spec.allowMultiple === true,
      allowFreeText: spec.allowFreeText !== false,
      recommendedId: spec.recommendedId || '',
      status: task.askUserState || 'pending',
      requestedAt: '',
      expiresAt: '',
      answer: task.askUserAnswer || null,
    });
  }
  return out;
}

export function askUserResultText(entry) {
  const answer = entry?.answer;
  if (!answer || typeof answer !== 'object') return '';
  const options = Array.isArray(entry.options) ? entry.options : [];
  const labels = (Array.isArray(answer.selected) ? answer.selected : []).map(
    (id) => options.find((item) => item.id === id)?.label || id,
  );
  const bits = [];
  if (labels.length) bits.push(t('你选了：{labels}', { labels: labels.join('、') }));
  const freeText = String(answer.freeText || '').trim();
  if (freeText) bits.push(t('补充：{text}', { text: freeText }));
  return bits.join(' · ');
}

export function askUserCardModel(entry, { runId = '', node = null } = {}) {
  if (!entry || typeof entry !== 'object' || !entry.nodeId) return null;
  const rawStatus = String(entry.status || 'pending');
  const status = ['pending', 'answered', 'cancelled', 'expired', 'orphaned'].includes(rawStatus)
    ? rawStatus
    : 'pending';
  const pending = status === 'pending';
  const options = (Array.isArray(entry.options) ? entry.options : [])
    .filter((item) => item && item.id && item.label)
    .slice(0, 6)
    .map((item) => ({
      id: String(item.id),
      label: String(item.label).slice(0, 120),
      description: String(item.description || '').slice(0, 200),
    }));
  return {
    runId,
    nodeId: String(entry.nodeId),
    title: node?.title || t('向你提问'),
    question: String(entry.question || node?.askUser?.question || '').slice(0, 500),
    options,
    allowMultiple: entry.allowMultiple === true,
    allowFreeText: entry.allowFreeText !== false,
    recommendedId: String(entry.recommendedId || ''),
    status,
    pending,
    badgeLabel: pending ? t('等待你的回答') : t(ASK_USER_STATUS_LABEL[status] || '已回答'),
    resultText: pending ? '' : askUserResultText(entry),
    emptyOptionsOnlyText: !options.length && entry.allowFreeText !== false,
  };
}

/** 校验用户当前草稿：只接受合法选项/有界自由文本；不自动补默认选项。 */
export function validateAskUserDraft(model, draft = {}) {
  const selected = Array.isArray(draft.selected)
    ? [...new Set(draft.selected.filter((id) => typeof id === 'string' && id))]
    : [];
  const validIds = new Set((model?.options || []).map((item) => item.id));
  for (const id of selected) {
    if (!validIds.has(id)) return { ok: false, reason: 'invalid_option' };
  }
  if (!model?.allowMultiple && selected.length > 1) return { ok: false, reason: 'single_only' };
  const freeText = typeof draft.freeText === 'string' ? draft.freeText.trim() : '';
  if (freeText.length > 2000) return { ok: false, reason: 'too_long' };
  if (freeText && !model?.allowFreeText) return { ok: false, reason: 'free_text_forbidden' };
  if (!selected.length && !freeText) return { ok: false, reason: 'empty' };
  return { ok: true, body: { selected, freeText } };
}

export function askUserErrorInfo(error) {
  const code = String(error?.code || '');
  const status = Number(error?.status) || 0;
  let message = '';
  if (code === 'ask_user_already_answered') message = t('这个问题已经回答过了，已刷新为最新状态。');
  else if (code === 'ask_user_expired') message = t('这个问题已超时，不会再接受回答，也不会自动选择。');
  else if (code === 'ask_user_cancelled') message = t('这个问题已取消，不会再接受回答。');
  else if (code === 'ask_user_orphaned') message = t('等待进程已中断，请重新运行后再回答。');
  else if (code === 'ask_user_pending_external') {
    message = t('这次运行由另一个窗口持有，请在启动它的窗口里回答。');
  } else if (code === 'ask_user_not_pending') message = t('这个问题当前不在等待回答，可能已结束。');
  else if (code === 'ask_user_answer_invalid' || code === 'ask_user_answer_too_long') {
    message = t(String(error?.message || '') || '回答不合法，请检查选项或补充文字。');
  } else if (status === 409) message = t('这个问题状态已变化，已尝试刷新。');
  else if (!status || status >= 500) message = t('提交失败，请检查连接后重试。');
  else message = String(error?.message || t('提交失败，请重试。'));
  return {
    code,
    message,
    conflict:
      code === 'ask_user_already_answered' ||
      code === 'ask_user_expired' ||
      code === 'ask_user_cancelled' ||
      code === 'ask_user_orphaned' ||
      code === 'ask_user_not_pending',
  };
}
