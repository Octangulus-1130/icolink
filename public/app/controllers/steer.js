/* icolink · 受控插话（批次 6B）
   运行中/可续跑视图里的轻量入口：默认折叠，只在下一步开始时生效，不打断当前步骤。
   排队与状态来自 run.steerLog（publicRun 已脱敏有界），提交走 POST /api/runs/:id/steer。 */

import { t } from '../../i18n.js';
import { elem } from '../dom.js';

const TERMINAL = new Set(['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED']);
const STATUS_KEYS = {
  queued: '排队中',
  applied: '已应用',
  discarded: '已丢弃',
  expired: '已失效',
};
const VISIBLE_ITEMS = 5;
const MAX_TEXT = 2000;

function statusLabel(status) {
  const key = STATUS_KEYS[String(status || '')];
  return key ? t(key) : t('未知');
}

export function createSteerController({ host, request, notify, errorText, onAppliedRun = null } = {}) {
  const box = host || document.getElementById('steer-box');
  const form = document.getElementById('steer-form');
  const targetSelect = document.getElementById('steer-target');
  const input = document.getElementById('steer-text');
  const meta = document.getElementById('steer-meta');
  const status = document.getElementById('steer-status');
  const list = document.getElementById('steer-list');
  let currentRunId = '';
  let currentRun = null;
  let submitting = false;
  let lastSig = '';

  function taskTitles(run) {
    const map = new Map();
    for (const task of Array.isArray(run?.graph?.tasks) ? run.graph.tasks : []) {
      if (task && typeof task.id === 'string') map.set(task.id, String(task.title || task.id));
    }
    return map;
  }

  function renderTargets(run) {
    if (!targetSelect) return;
    const selected = targetSelect.value || 'run';
    const tasks = (Array.isArray(run?.graph?.tasks) ? run.graph.tasks : []).filter(
      (task) =>
        task &&
        typeof task.id === 'string' &&
        !['COMPLETED', 'FAILED', 'CANCELLED', 'SKIPPED', 'BLOCKED', 'RUNNING', 'RETRYING'].includes(
          String(task.status || '').toUpperCase(),
        ),
    );
    const options = [elem('option', '', t('接下来的步骤'))];
    options[0].value = 'run';
    for (const task of tasks.slice(0, 12)) {
      const option = elem('option', '', String(task.title || task.id).slice(0, 40));
      option.value = task.id;
      options.push(option);
    }
    targetSelect.replaceChildren(...options);
    targetSelect.value = options.some((option) => option.value === selected) ? selected : 'run';
  }

  function renderMeta(run) {
    if (!meta) return;
    const entries = Array.isArray(run?.steerLog) ? run.steerLog : [];
    const queued = entries.filter((item) => item && item.status === 'queued').length;
    const applied = entries.filter((item) => item && item.status === 'applied').length;
    let text = '';
    if (queued && applied) {
      text = t('排队 {queued} 条 · 已应用 {applied} 条', { queued, applied });
    } else if (queued) {
      text = t('排队 {queued} 条', { queued });
    } else if (applied) {
      text = t('已应用 {applied} 条', { applied });
    }
    meta.textContent = text;
  }

  function renderList(run) {
    if (!list) return;
    const entries = Array.isArray(run?.steerLog) ? run.steerLog.slice(-VISIBLE_ITEMS) : [];
    const titles = taskTitles(run);
    const frag = document.createDocumentFragment();
    for (const entry of entries) {
      if (!entry || !entry.text) continue;
      const li = elem('li', 'steer-item');
      li.dataset.status = String(entry.status || 'queued');
      const dash = elem('span', 'steer-item-status', statusLabel(entry.status));
      const target =
        entry.target === 'run' || !entry.target
          ? t('接下来的步骤')
          : titles.get(entry.target) || t('指定步骤');
      const scope = elem('span', 'steer-item-target', target);
      const text = elem('span', 'steer-item-text', String(entry.text));
      text.title = String(entry.text);
      li.append(dash, scope, text);
      frag.append(li);
    }
    list.replaceChildren(frag);
    list.hidden = !list.childElementCount;
    list.setAttribute('aria-label', t('插话记录'));
  }

  function syncDisabled() {
    if (input) input.disabled = submitting;
    if (targetSelect) targetSelect.disabled = submitting;
    const submit = document.getElementById('steer-submit');
    if (submit) {
      submit.disabled = submitting;
      submit.setAttribute('aria-busy', submitting ? 'true' : 'false');
    }
  }

  function show(run) {
    if (!box) return;
    const nextId = run?.id || '';
    if (nextId !== currentRunId) {
      currentRunId = nextId;
      if (input) input.value = '';
      if (status) {
        status.hidden = true;
        status.textContent = '';
      }
      if (targetSelect) targetSelect.value = 'run';
      if (box.open) box.open = false;
    }
    currentRun = run || null;
    const active = Boolean(run && run.id && !TERMINAL.has(String(run.state || '')));
    box.hidden = !active;
    if (!active) {
      lastSig = '';
      return;
    }
    const sig = JSON.stringify([
      run.id,
      run.state,
      (Array.isArray(run.steerLog) ? run.steerLog : []).map((item) => [
        item.id,
        item.status,
        item.target,
        item.text,
      ]),
      (Array.isArray(run.graph?.tasks) ? run.graph.tasks : []).map((task) => [
        task.id,
        task.title,
        task.status,
      ]),
    ]);
    if (sig === lastSig) return;
    lastSig = sig;
    renderTargets(run);
    renderMeta(run);
    renderList(run);
    syncDisabled();
  }

  async function onSubmit(event) {
    event.preventDefault();
    if (!currentRunId || submitting) return;
    const text = String(input?.value || '').trim();
    if (!text) {
      notify?.(t('请先写下要补充的要求'), 'error');
      return;
    }
    if (text.length > MAX_TEXT) {
      notify?.(t('插话内容最多 2000 字'), 'error');
      return;
    }
    const runId = currentRunId;
    const target = targetSelect?.value || 'run';
    submitting = true;
    syncDisabled();
    try {
      const data = await request(`/api/runs/${encodeURIComponent(runId)}/steer`, {
        method: 'POST',
        body: { text, target },
      });
      if (currentRunId !== runId) return;
      if (input) input.value = '';
      const nextRun = data?.run || currentRun;
      if (nextRun) {
        currentRun = nextRun;
        lastSig = '';
        if (typeof onAppliedRun === 'function') onAppliedRun(nextRun);
        show(nextRun);
      }
      if (status) {
        status.hidden = false;
        status.textContent = t('已排队，将在下一步开始时生效');
      }
      notify?.(t('已排队，将在下一步开始时生效'));
    } catch (error) {
      notify?.(errorText ? errorText(error) : String(error?.message || error), 'error');
    } finally {
      submitting = false;
      syncDisabled();
    }
  }

  function bind() {
    if (!form || form.dataset.steerBound === '1') return;
    form.dataset.steerBound = '1';
    form.addEventListener('submit', onSubmit);
  }

  return {
    show,
    bind,
    clear: () => show(null),
  };
}
