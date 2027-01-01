/* C3 finding 状态标签：所有界面共用同一套中英映射。 */
import { t } from '../i18n.js';

export const FINDING_STATUS_LABEL = Object.freeze({
  open: '待处理',
  fixed: '已修复（待验证）',
  verified: '已验证',
  reopened: '重新打开',
  'accepted-risk': '已接受风险',
  waived: '已豁免',
  needsHuman: '需人工处理',
  rejectedNeedHuman: '已拒绝，需人工处理',
  claimed: '已认领',
  resolved: '已解决',
  blocked: '已阻塞',
});

const ACTIVE = new Set(['open', 'reopened', 'needsHuman', 'rejectedNeedHuman']);

export function findingStatusLabel(status) {
  const key = String(status || '');
  if (!key) return '';
  return t(FINDING_STATUS_LABEL[key] || key);
}

export function isOpenFindingStatus(status) {
  return ACTIVE.has(String(status || ''));
}
