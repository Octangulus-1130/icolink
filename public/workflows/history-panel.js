/* icolink · 工作流版本历史与对比（C-04）
   模板设置面板里的最小可用入口：按需拉取版本列表，选中某个版本与当前版本
   （或相邻版本）对比，把结构化差异摊成可读条目。所有文本走 textContent。 */

import { t } from '../i18n.js';
import { askConfirm } from '../confirm.js';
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

function sideRunLine(label, side) {
  if (!side) return '';
  const rate = side.overall?.runs?.successRate;
  const bits = [
    t('{label}：运行 {n} 次', { label, n: Number(side.runs) || 0 }),
    rate == null ? t('成功率未知') : t('成功率 {p}%', { p: Math.round(Number(rate) * 100) }),
  ];
  if (Number(side.trialsExcluded) > 0) {
    bits.push(t('不含试运行 {n} 次', { n: Number(side.trialsExcluded) }));
  }
  if (side.insufficient) {
    bits.push(t('样本不足（{n}/3）', { n: Number(side.runs) || 0 }));
  }
  return bits.join(' · ');
}

/** 版本对比里的按版本运行统计：样本不足时明确提示，不拿小样本下结论。 */
export function runsCompareLines(runs) {
  if (!runs || typeof runs !== 'object') return [];
  const lines = [];
  const fromText = sideRunLine(t('旧版本 v{v}', { v: runs.from?.version ?? '' }), runs.from);
  const toText = sideRunLine(t('新版本 v{v}', { v: runs.to?.version ?? '' }), runs.to);
  if (fromText) lines.push(fromText);
  if (toText) lines.push(toText);
  if (runs.from?.insufficient || runs.to?.insufficient) {
    lines.push(t('运行样本不足时，成功率仅供参考。'));
  }
  return lines;
}

function renderDiffResult(box, diff, runs) {
  box.replaceChildren();
  const list = h('ul', 'wf-history-diff-list');
  for (const line of describeDiff(diff)) list.append(h('li', '', line));
  box.append(list);
  const runLines = runsCompareLines(runs || diff?.runs);
  if (runLines.length) {
    const runBox = h('div', 'wf-history-runs');
    runBox.append(h('h4', '', t('按版本运行统计')));
    const runList = h('ul', 'wf-history-runs-list');
    for (const line of runLines) runList.append(h('li', '', line));
    runBox.append(runList);
    box.append(runBox);
  }
}

export function renderHistorySection({ inspector, current, request, errorText, confirmDiscard, onRestored }) {
  const section = h('div', 'wf-section wf-history');
  section.append(h('h3', '', t('版本历史')));
  if (!current?.id) {
    section.append(h('p', 'field-note', t('保存模板后可以查看版本历史。')));
    inspector.append(section);
    return;
  }
  const button = h('button', 'btn btn-quiet btn-compact', t('刷新版本历史'));
  button.type = 'button';
  const noteInput = h('input', 'wf-history-note');
  noteInput.type = 'text';
  noteInput.maxLength = 200;
  noteInput.placeholder = t('版本备注（可选）');
  noteInput.setAttribute('aria-label', t('版本备注（可选）'));
  const listBox = h('div', 'wf-history-list');
  const diffBox = h('div', 'wf-history-diff');
  section.append(h('p', 'field-note', t('已保存模板自动加载版本历史；对比可查看改动与各版本运行统计。')));
  const showError = (error) => {
    listBox.replaceChildren();
    listBox.append(
      h('p', 'field-note is-error', errorText ? errorText(error) : t(error?.message || error || '')),
    );
  };
  async function restore(entry, restoreBtn) {
    const version = entry.version;
    if (typeof confirmDiscard === 'function') {
      const canContinue = await confirmDiscard(t('恢复旧版本会丢失当前未保存的修改。'));
      if (!canContinue) return;
    }
    const confirmed = await askConfirm({
      title: t('恢复为新版本'),
      message: t('从版本 v{v} 恢复为新版本？', { v: version }),
      detail: t('会生成一个新版本，历史记录不会被改写。'),
      confirmLabel: t('恢复为新版本'),
    });
    if (!confirmed) return;
    restoreBtn.disabled = true;
    restoreBtn.setAttribute('aria-busy', 'true');
    try {
      await request(`/api/workflows/${encodeURIComponent(current.id)}/restore`, {
        method: 'POST',
        body: { version, note: noteInput.value.trim() },
      });
      noteInput.value = '';
      if (typeof onRestored === 'function') await onRestored(current.id);
      else await load();
    } catch (error) {
      diffBox.replaceChildren(
        h('p', 'field-note is-error', errorText ? errorText(error) : String(error?.message || error)),
      );
    } finally {
      restoreBtn.disabled = false;
      restoreBtn.removeAttribute('aria-busy');
    }
  }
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
      renderDiffResult(diffBox, data.diff, data.runs || data.diff?.runs);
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
          `v${entry.version}${entry.version === currentVersion ? ` · ${t('当前版本')}` : ''}${entry.note ? ` · ${entry.note}` : ''}${entry.source ? ` · ${entry.source}` : ''}`,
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
        const actions = h('div', 'wf-history-actions');
        actions.append(compareBtn);
        if (entry.version !== currentVersion) {
          const restoreBtn = h('button', 'btn btn-quiet btn-compact', t('恢复为新版本'));
          restoreBtn.type = 'button';
          restoreBtn.addEventListener('click', () => {
            restore(entry, restoreBtn).catch((error) => {
              diffBox.replaceChildren(
                h('p', 'field-note is-error', errorText ? errorText(error) : String(error?.message || error)),
              );
            });
          });
          actions.append(restoreBtn);
        }
        row.append(meta, actions);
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
  section.append(button, noteInput, listBox, diffBox);
  inspector.append(section);
  // 面向发现：已保存模板打开设置页就自动加载最近历史，不必先找到按钮再点一次。
  load().catch((error) => {
    if (section.isConnected) showError(error);
  });
}
