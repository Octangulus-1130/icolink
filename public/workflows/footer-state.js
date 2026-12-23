/* icolink · 底部状态栏的状态折算
   一次运行 + 当前选择 → 「显示什么字、什么色调、哪几个按钮可用」。
   这里只算，不碰 DOM：编辑器拿到结果后一次性写进节点。

   抽出它的原因：这些判定（谁能重跑、什么时候显示「定位失败」）原本挤在
   渲染函数里，复杂度和 DOM 操作混在一起，改一条规则要看半天结构。 */

import { t } from '../i18n.js';
import { RUN_STATE_TEXT } from './status.js';

const TERMINAL = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);

/**
 * @param {object} input
 * @param {object|null} input.run          运行快照
 * @param {boolean} input.hasCurrent       当前是否已保存过模板
 * @param {object|null} input.node         选中的节点
 * @param {string} input.nodeState         选中节点的状态（idle/pending/…）
 * @param {boolean} input.rerunning        是否正在提交重跑
 */
function runFooterStatus(run, hasCurrent) {
  if (!run) {
    return { label: hasCurrent ? t('未运行') : t('保存后才能运行'), tone: '' };
  }
  const tasks = run.graph?.tasks || [];
  const failed = tasks.filter((task) => task.status === 'FAILED' || task.status === 'BLOCKED').length;
  const label =
    `${run.kind === 'trial' ? `${t('试运行')} · ` : ''}${run.id} · ${t(
      RUN_STATE_TEXT[run.state] || run.state,
    )}` + (failed ? ` · ${t('{n} 个节点未成功', { n: failed })}` : '');
  if (run.state === 'RUNNING' || run.state === 'QUEUED' || run.state === 'PENDING') {
    return { label, tone: 'is-running' };
  }
  return { label, tone: failed ? 'is-failed' : 'is-ok' };
}

function mappedTaskIds(run, node) {
  if (!node || !run) return [];
  return run.graph?.nodeMap?.[node.id] || (node.kind === 'agent' ? [node.id] : []);
}

function rerunIsHidden(node, run, nodeState, mapped) {
  // 条件跳过的节点不能单独重跑：那等于绕过条件。要跑就重跑条件的上游。
  const skipped = nodeState === 'skipped';
  return !(
    node &&
    run &&
    TERMINAL.has(run.state) &&
    mapped.length &&
    !skipped &&
    (node.kind === 'agent' || node.kind === 'verify')
  );
}

function locateIsHidden(run) {
  return !(
    run && (run.graph?.tasks || []).some((task) => task.status === 'FAILED' || task.status === 'BLOCKED')
  );
}

export function footerState({ run, hasCurrent, node, nodeState, rerunning }) {
  const { label, tone } = runFooterStatus(run, hasCurrent);
  const mapped = mappedTaskIds(run, node);
  return {
    label,
    tone,
    rerunHidden: rerunIsHidden(node, run, nodeState, mapped),
    rerunDisabled: rerunning,
    locateHidden: locateIsHidden(run),
  };
}
