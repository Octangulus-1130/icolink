/* icolink · 环境体检控制器（P2-1 / P2-6 批次 3）
   只读体检接口 /api/doctor 的展示层：逐项列出检查结论与可执行的下一步。
   安全边界：本面板打开/刷新只发只读 GET；「打开登录终端」「运行能力自检（会真实调用
   模型）」「启用/恢复推荐安全基线」都必须由用户显式点击对应按钮才会触发。 */

import { t } from '../../i18n.js';
import { elem, openSheet } from '../dom.js';

let ui, state, request, notify, errorText;
let showSheet, hideSheetLocal, openHarness, openSettings, loadRun, refreshState;
let doctorSeq = 0;

function fallbackHideSheet(dialog) {
  if (!dialog) return;
  if (typeof dialog.close === 'function') dialog.close();
  else dialog.removeAttribute('open');
}

export function createDoctorController(ctx) {
  ({ ui, state, request, notify, errorText } = ctx);
  showSheet = ctx.showSheet || openSheet;
  hideSheetLocal = ctx.hideSheet || fallbackHideSheet;
  openHarness = ctx.openHarness;
  openSettings = ctx.openSettings;
  loadRun = ctx.loadRun;
  refreshState = ctx.refreshState;
  return { bind, open, load };
}

function actionLabel(type) {
  switch (type) {
    case 'open-login':
      return t('打开登录终端');
    case 'open-harness':
      return t('打开 Harness 详情');
    case 'open-install-dir':
      return t('重选安装目录');
    case 'self-check':
      return t('运行能力自检（会真实调用模型）');
    case 'open-run':
      return t('打开运行详情');
    case 'apply-baseline':
      return t('启用推荐安全基线');
    case 'restore-baseline':
      return t('恢复启用前设置');
    case 'open-settings':
      return t('打开设置');
    default:
      return t('执行');
  }
}

function isEnglish() {
  return state?.settings?.locale === 'en';
}

function checkText(check, key, fallback = '') {
  if (isEnglish() && check?.en && typeof check.en[key] === 'string') return check.en[key];
  return typeof check?.[key] === 'string' ? check[key] : fallback;
}

function setNote(text, tone = '') {
  if (!ui.doctorNote) return;
  ui.doctorNote.textContent = text || '';
  ui.doctorNote.classList.toggle('is-error', tone === 'error');
  ui.doctorNote.classList.toggle('is-ok', tone === 'ok');
}

// eslint-disable-next-line complexity -- 单个入口按 action.type 分派，线性分支比拆散更难读。
async function runAction(action, button) {
  const type = action?.type || '';
  if ((type === 'open-harness' || type === 'open-install-dir') && action.harnessId) {
    hideSheetLocal(ui.doctorDialog);
    openHarness?.(action.harnessId);
    return;
  }
  if (type === 'open-run' && action.runId) {
    hideSheetLocal(ui.doctorDialog);
    loadRun?.(action.runId);
    return;
  }
  if (type === 'open-settings') {
    hideSheetLocal(ui.doctorDialog);
    openSettings?.();
    return;
  }
  if (type === 'open-login' && action.harnessId) {
    button.disabled = true;
    try {
      await request(`/api/harnesses/${encodeURIComponent(action.harnessId)}/login`, { method: 'POST' });
      notify(t('已打开登录终端。完成授权后回来点「重新体检」。'), 'ok');
    } catch (error) {
      if (error?.code !== 'unauthorized') setNote(errorText(error), 'error');
    } finally {
      button.disabled = false;
    }
    return;
  }
  if (type === 'self-check' && action.harnessId) {
    button.disabled = true;
    setNote(t('正在运行自检（会真实调用一次模型）…'));
    try {
      const data = await request(`/api/harnesses/${encodeURIComponent(action.harnessId)}/self-check`, {
        method: 'POST',
        body: {},
        timeout: 240_000,
      });
      setNote(data?.note || t('自检完成'), data?.runtime?.status === 'verified' ? 'ok' : 'error');
      await load();
    } catch (error) {
      if (error?.code !== 'unauthorized') setNote(errorText(error), 'error');
    } finally {
      button.disabled = false;
    }
    return;
  }
  if (type === 'apply-baseline' || type === 'restore-baseline') {
    button.disabled = true;
    setNote(t('正在更新安全基线…'));
    try {
      const data = await request('/api/settings/safety-baseline', {
        method: 'POST',
        body: { action: type === 'apply-baseline' ? 'apply' : 'restore' },
      });
      if (data?.changed === false) {
        setNote(t('当前没有可恢复的基线设置。'), 'error');
        return;
      }
      if (data?.settings) state.settings = data.settings;
      const source = isEnglish() ? data?.limitationsEn || data?.limitations : data?.limitations;
      const lines = Array.isArray(source) ? source : [];
      setNote(lines.join(' '), 'ok');
      notify(type === 'apply-baseline' ? t('已启用推荐安全基线') : t('已恢复启用前设置'), 'ok');
      await refreshState?.();
      await load();
    } catch (error) {
      if (error?.code !== 'unauthorized') setNote(errorText(error), 'error');
    } finally {
      button.disabled = false;
    }
    return;
  }
  if (action?.onCall) action.onCall();
}

function actionButtons(actions) {
  const list = Array.isArray(actions) ? actions : [];
  if (!list.length) return null;
  const row = elem('div', 'doctor-actions');
  for (const action of list) {
    const button = elem('button', 'btn btn-quiet btn-sm', actionLabel(action?.type));
    button.type = 'button';
    button.addEventListener('click', () => runAction(action, button));
    row.append(button);
  }
  return row;
}

// eslint-disable-next-line complexity -- 检查项与子项的渲染分支集中在一个纯展示函数里。
function renderCheck(check) {
  const row = elem('article', `doctor-check is-${check?.level || 'ok'}`);
  const head = elem('div', 'doctor-check-head');
  head.append(
    elem('span', `doctor-level is-${check?.level || 'ok'}`, check?.level || 'ok'),
    elem('strong', 'doctor-title', checkText(check, 'title') || t('检查项')),
  );
  row.append(head);
  const detail = checkText(check, 'detail');
  const hint = checkText(check, 'hint');
  if (detail) row.append(elem('p', 'doctor-detail', detail));
  if (hint) row.append(elem('p', 'field-note doctor-hint', hint));
  const items = Array.isArray(check?.items) ? check.items : [];
  for (const item of items) {
    const line = elem('div', 'doctor-item');
    const itemText = isEnglish() && item?.detailEn ? item.detailEn : item?.detail || item?.name || '';
    line.append(elem('span', 'doctor-item-text', itemText));
    const buttons = actionButtons(item?.actions);
    if (buttons) line.append(buttons);
    row.append(line);
  }
  if (!items.length || Array.isArray(check?.actions)) {
    const buttons = actionButtons(check?.actions);
    if (buttons) row.append(buttons);
  }
  return row;
}

async function load() {
  if (!ui.doctorChecks) return;
  const seq = (doctorSeq = (doctorSeq || 0) + 1);
  if (ui.doctorRefresh) ui.doctorRefresh.disabled = true;
  ui.doctorSummary.textContent = t('正在体检…');
  try {
    const data = await request('/api/doctor');
    if (seq !== doctorSeq || !ui.doctorDialog?.open) return;
    state.doctor = data;
    const checks = Array.isArray(data?.checks) ? data.checks : [];
    ui.doctorChecks.replaceChildren(...checks.map(renderCheck));
    ui.doctorSummary.textContent = t('失败 {fail} 项 · 提醒 {warn} 项 · 共 {total} 项（只读，不调用模型）', {
      fail: Number(data?.failures) || 0,
      warn: Number(data?.warnings) || 0,
      total: checks.length,
    });
  } catch (error) {
    if (seq !== doctorSeq || !ui.doctorDialog?.open) return;
    if (error?.code !== 'unauthorized') {
      ui.doctorSummary.textContent = errorText(error);
      ui.doctorChecks.replaceChildren();
    }
  } finally {
    if (seq === doctorSeq && ui.doctorRefresh) ui.doctorRefresh.disabled = false;
  }
}

function open() {
  if (!ui.doctorDialog) return;
  setNote('');
  showSheet(ui.doctorDialog);
  load();
}

function close() {
  if (ui.doctorDialog) hideSheetLocal(ui.doctorDialog);
}

function bind() {
  ui.openDoctor?.addEventListener('click', () => open());
  ui.doctorRefresh?.addEventListener('click', () => load());
  ui.doctorClose?.addEventListener('click', () => close());
  ui.doctorDone?.addEventListener('click', () => close());
}
