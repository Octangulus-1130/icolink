/* icolink · 工作流版本历史与对比（C-04）
   模板设置面板里的最小可用入口：按需拉取版本列表，选中某个版本与当前版本
   （或相邻版本）对比，把结构化差异摊成可读条目。所有文本走 textContent。 */

import { t } from '../i18n.js';
import { h } from './fields.js';

function joinList(items) {
  return items && items.length ? items.join('、') : t('无');
}

function nodeLines(diff) {
  const lines = [];
  const nodes = diff.nodes || {};
  if (nodes.added?.length) lines.push(t('节点新增：{list}', { list: joinList(nodes.addedIds) }));
  if (nodes.removed?.length) lines.push(t('节点删除：{list}', { list: joinList(nodes.removedIds) }));
  if (nodes.changed?.length) lines.push(t('节点修改：{list}', { list: joinList(nodes.changedIds) }));
  return lines;
}

function dependencyLines(diff) {
  const lines = [];
  const deps = diff.dependencies || {};
  if (deps.added?.length) {
    lines.push(t('依赖新增：{list}', { list: joinList(deps.addedPairs) }));
  }
  if (deps.removed?.length) {
    lines.push(t('依赖删除：{list}', { list: joinList(deps.removedPairs) }));
  }
  return lines;
}

function paramLines(diff) {
  const lines = [];
  const params = diff.params || {};
  if (params.added?.length) lines.push(t('参数新增：{list}', { list: joinList(params.addedNames) }));
  if (params.removed?.length) {
    lines.push(t('参数删除：{list}', { list: joinList(params.removedNames) }));
  }
  if (params.changed?.length) {
    lines.push(t('参数修改：{list}', { list: joinList(params.changedNames) }));
  }
  if (diff.inputs?.promptTemplate?.changed) lines.push(t('整体目标有变化'));
  return lines;
}

function otherLines(diff) {
  const lines = [];
  if (diff.reviewPolicy?.changed) lines.push(t('复核策略有变化'));
  if (diff.budget?.changed) lines.push(t('预算有变化'));
  if (diff.executors?.changed) lines.push(t('执行者有变化'));
  if (diff.metadata?.changed) {
    lines.push(t('元数据有变化：{list}', { list: joinList(Object.keys(diff.metadata.changes || {})) }));
  }
  return lines;
}

function describeDiff(diff) {
  if (!diff || diff.unchanged) return [t('内容一致：两个版本没有差异')];
  return [...nodeLines(diff), ...dependencyLines(diff), ...paramLines(diff), ...otherLines(diff)];
}

function renderDiffResult(box, diff) {
  box.replaceChildren();
  const list = h('ul', 'wf-history-diff-list');
  for (const line of describeDiff(diff)) list.append(h('li', '', line));
  box.append(list);
}

export function renderHistorySection({ inspector, current, request, errorText }) {
  const section = h('div', 'wf-section wf-history');
  section.append(h('h3', '', t('版本历史')));
  if (!current?.id) {
    section.append(h('p', 'field-note', t('保存模板后可以查看版本历史。')));
    inspector.append(section);
    return;
  }
  const button = h('button', 'btn btn-quiet btn-compact', t('加载版本历史'));
  button.type = 'button';
  const listBox = h('div', 'wf-history-list');
  const diffBox = h('div', 'wf-history-diff');
  const showError = (error) => {
    listBox.replaceChildren();
    listBox.append(
      h('p', 'field-note is-error', errorText ? errorText(error) : t(error?.message || error || '')),
    );
  };
  async function compare(entry, currentVersion) {
    let from = entry.version;
    let to = currentVersion;
    if (from === to) {
      if (from <= 1) {
        renderDiffResult(diffBox, { unchanged: true });
        return;
      }
      to = entry.version;
      from = entry.version - 1;
    }
    diffBox.replaceChildren(h('p', 'field-note', t('正在对比版本…')));
    try {
      const data = await request(
        `/api/workflows/${current.id}/compare?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
      );
      renderDiffResult(diffBox, data.diff);
    } catch (error) {
      diffBox.replaceChildren(
        h('p', 'field-note is-error', errorText ? errorText(error) : t(error?.message || error || '')),
      );
    }
  }
  async function load() {
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    listBox.replaceChildren(h('p', 'field-note', t('正在加载版本历史…')));
    try {
      const data = await request(`/api/workflows/${current.id}/history`);
      const versions = Array.isArray(data.versions) ? [...data.versions] : [];
      const currentVersion = current.version || data.currentVersion || 0;
      listBox.replaceChildren();
      if (!versions.length) {
        listBox.append(h('p', 'field-note', t('还没有版本历史。')));
        return;
      }
      versions.reverse();
      for (const entry of versions) {
        const row = h('div', 'wf-history-row');
        const meta = h(
          'span',
          'wf-history-meta',
          `v${entry.version}${entry.version === currentVersion ? ` · ${t('当前版本')}` : ''}`,
        );
        const compareBtn = h(
          'button',
          'btn btn-quiet btn-compact',
          entry.version === currentVersion ? t('对比相邻版本') : t('与当前版本对比'),
        );
        compareBtn.type = 'button';
        compareBtn.addEventListener('click', () => {
          compare(entry, currentVersion).catch((error) => {
            diffBox.replaceChildren(
              h('p', 'field-note is-error', errorText ? errorText(error) : String(error?.message || error)),
            );
          });
        });
        row.append(meta, compareBtn);
        listBox.append(row);
      }
    } catch (error) {
      showError(error);
    } finally {
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }
  }
  button.addEventListener('click', () => {
    load().catch((error) => {
      showError(error);
    });
  });
  section.append(button, listBox, diffBox);
  inspector.append(section);
}
