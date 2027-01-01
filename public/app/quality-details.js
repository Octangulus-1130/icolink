/* icolink · 质量弹窗明细区
   规则检查明细与逐任务复核明细（summary/criteria/issues/unverified）。
   内容多时放在可折叠的 details 内并限高滚动；旧记录缺字段安全降级。 */

import { t } from '../i18n.js';
import { collectEvidence } from '../evidence-view.js';
import { elem } from './dom.js';

function qualityChecksSection(quality) {
  const checks = Array.isArray(quality.ruleChecks?.checks) ? quality.ruleChecks.checks : [];
  if (!checks.length) return null;
  const wrap = elem('details', 'quality-details');
  wrap.open = true;
  wrap.append(elem('summary', null, t('规则检查明细（{n}）· verifier=rule-checks', { n: checks.length })));
  const list = elem('ul', 'quality-checks quality-details-body');
  for (const check of checks) {
    list.append(
      elem(
        'li',
        `is-${check.level || 'info'}`,
        `[${check.level || 'info'}] ${check.taskId ? `${check.taskId} · ` : ''}${
          check.detail || check.id || ''
        }`,
      ),
    );
  }
  wrap.append(list);
  return wrap;
}

function qualityTaskReviewItem(task, harnessLabel = (id) => id) {
  const review = task.review;
  const item = elem('div', 'quality-task-review');
  item.append(elem('strong', null, `${task.id} · ${task.title || task.id}`));
  item.append(
    elem(
      'p',
      'field-note',
      t('复核：{status} · 复核者 {reviewer} · 策略 {policy} · 独立性 {independence}', {
        status: review.status,
        reviewer: review.reviewer ? harnessLabel(review.reviewer) || review.reviewer : t('未记录'),
        policy: review.policy,
        independence: review.independenceOk ? t('已确认') : t('未确认'),
      }),
    ),
  );
  if (review.summary) {
    item.append(elem('p', 'quality-review-summary', t('摘要：{text}', { text: review.summary })));
  }
  for (const criterion of review.criteria) {
    item.append(
      elem(
        'p',
        'field-note',
        `${criterion.status || 'UNVERIFIED'} · ${criterion.name || ''}${
          criterion.reason ? ` · ${criterion.reason}` : ''
        }`,
      ),
    );
  }
  for (const issue of review.issues) {
    const label = issue.description || issue.title || issue.id || '';
    item.append(
      elem(
        'p',
        'quality-review-issue',
        `[${issue.severity || 'issue'}] ${label}${issue.suggestion ? ` · ${issue.suggestion}` : ''}`,
      ),
    );
  }
  for (const unresolved of review.unverified) {
    item.append(elem('p', 'field-note', t('无法确认：{item}', { item: unresolved })));
  }
  return item;
}

function qualityReviewSection(run, harnessLabel = (id) => id) {
  const tasks = collectEvidence(run).tasks;
  const reviewed = tasks.filter((task) => task.review.hasReview);
  const wrap = elem('details', 'quality-details');
  wrap.open = true;
  wrap.append(
    elem(
      'summary',
      null,
      t('任务复核明细（已复核 {reviewed} / 共 {total}）', {
        reviewed: reviewed.length,
        total: tasks.length,
      }),
    ),
  );
  const body = elem('div', 'quality-details-body quality-task-reviews');
  if (!reviewed.length) {
    body.append(elem('p', 'field-note', t('这次运行没有任务复核记录。')));
  }
  for (const task of reviewed) body.append(qualityTaskReviewItem(task, harnessLabel));
  wrap.append(body);
  return wrap;
}

/** 质量弹窗的两块明细：规则检查 + 逐任务复核。 */
export function buildQualityDetailSections(run, quality, { harnessLabel = (id) => id } = {}) {
  const sections = [];
  const checks = qualityChecksSection(quality);
  if (checks) sections.push(checks);
  sections.push(qualityReviewSection(run, harnessLabel));
  return sections;
}
