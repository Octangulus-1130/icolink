/* icolink · 导出（P-307）
   运行与项目共用同一个对话框：选要打包的内容、可选目标目录，然后交给服务端
   打包。界面这边只负责收集选项与展示结果——文件落在哪、打了多少字节，
   都以服务端返回为准。

   导出目标是共享 state 里的一个槽位（`state.exportTarget` / `state.exportDir`）：
   项目对话框与运行工具栏都会打开同一个面板，谁最后打开就以谁为准。 */

import { t } from '../../i18n.js';
import { formatBytes } from '../format.js';
import { createActionRunner } from '../action-runner.js';
import { saveBlob } from '../dom.js';

export function createExportController(ctx) {
  // exportSeq 区分每一次「打开导出弹窗」（A-08）：旧目标的响应不能写进新面板。
  const local = { ...ctx, exportSeq: 0 };
  const runAction = createActionRunner(local);
  return {
    open: (target) => open(local, target),
    bind: () => bind(local, runAction),
  };
}

const EXPORT_ITEMS = [
  ['report', 'Markdown 报告'],
  ['provenance', '溯源报告（Markdown + JSON）'],
  ['json', 'JSON 结构化数据'],
  ['records', '完整任务记录'],
  ['inputs', '输入材料引用'],
  ['artifacts', '生成附件打包'],
  ['knowledge', '知识条目'],
  ['board', '黑板快照'],
];

function renderIncludes(ctx, selected) {
  const { ui } = ctx;
  const make = ctx.elem;
  const frag = document.createDocumentFragment();
  for (const [value, label] of EXPORT_ITEMS) {
    const wrap = make('label', 'check');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = value;
    input.dataset.include = value;
    input.checked = selected.includes(value);
    wrap.append(input, make('span', '', t(label)));
    frag.append(wrap);
  }
  ui.exportIncludes.replaceChildren(frag);
}

function open(ctx, target) {
  const { state, ui, showSheet } = ctx;
  ctx.exportSeq = (ctx.exportSeq || 0) + 1;
  state.exportTarget = target;
  ui.exportSub.textContent =
    target.kind === 'project' ? t('项目：{name}', { name: target.name }) : t('运行：{id}', { id: target.id });
  renderIncludes(
    ctx,
    EXPORT_ITEMS.map(([value]) => value),
  );
  ui.exportDir.value = state.exportDir || '';
  ui.exportNote.textContent = '';
  if (ui.exportReportHtml) {
    ui.exportReportHtml.hidden = target.kind !== 'run';
    ui.exportReportHtml.disabled = false;
  }
  ctx.prDraftMarkdown = '';
  if (ui.exportPr) {
    ui.exportPr.hidden = target.kind !== 'run';
    if (ui.exportPrText) ui.exportPrText.value = '';
    if (ui.exportGitInfo) {
      ui.exportGitInfo.hidden = true;
      ui.exportGitInfo.textContent = '';
    }
    if (ui.exportGitToggle) ui.exportGitToggle.checked = false;
    if (ui.exportPrNote) ui.exportPrNote.textContent = '';
  }
  if (target.kind === 'run') loadPrDraft(ctx, target.id, ctx.exportSeq);
  // 上一次导出的在途请求不会替新弹窗恢复按钮：打开就重置成可点。
  if (ui.exportGo) {
    ui.exportGo.disabled = false;
    ui.exportGo.removeAttribute('aria-busy');
  }
  showSheet(ui.exportDialog);
}

async function doExport(ctx) {
  const { request, state, ui, notify, errorText } = ctx;
  const target = state.exportTarget;
  if (!target || ui.exportGo.disabled) return;
  const include = [...ui.exportIncludes.querySelectorAll('input[data-include]')]
    .filter((input) => input.checked)
    .map((input) => input.value);
  if (!include.length) {
    notify(t('至少选择要导出的内容。'), 'error');
    return;
  }
  const seq = ctx.exportSeq || 0;
  ui.exportGo.disabled = true;
  ui.exportGo.setAttribute('aria-busy', 'true');
  ui.exportNote.textContent = t('正在打包…');
  try {
    const endpoint =
      target.kind === 'project'
        ? `/api/projects/${encodeURIComponent(target.id)}/export`
        : `/api/runs/${encodeURIComponent(target.id)}/export`;
    const dir = ui.exportDir.value.trim();
    const data = await request(endpoint, {
      method: 'POST',
      body: { include, dir },
      // 打包可能耗时（含附件压缩），比普通请求宽松。
      timeout: 120_000,
    });
    // 期间关掉弹窗并为另一个目标重开：旧响应不能写进新面板（A-08）。
    if (seq !== ctx.exportSeq) return;
    // 记忆以输入框为准：清空后导出走默认目录，下次打开也不该回填旧值（R2-29）。
    state.exportDir = dir;
    ui.exportNote.textContent = t('已导出：{path}（{size}）', {
      path: data.path,
      size: formatBytes(data.bytes),
    });
    notify(t('导出完成'));
  } catch (error) {
    if (seq === ctx.exportSeq) ui.exportNote.textContent = errorText(error);
  } finally {
    if (seq === ctx.exportSeq) {
      ui.exportGo.disabled = false;
      ui.exportGo.removeAttribute('aria-busy');
    }
  }
}

async function downloadHtmlReport(ctx, button) {
  const target = ctx.state.exportTarget;
  if (!target || target.kind !== 'run' || button?.disabled) return;
  if (typeof ctx.apiBlob !== 'function') {
    ctx.notify(t('当前环境不支持下载文件。'), 'error');
    return;
  }
  if (button) button.disabled = true;
  try {
    const blob = await ctx.apiBlob(`/api/runs/${encodeURIComponent(target.id)}/report.html`);
    saveBlob(blob, `report-${target.id}.html`);
    ctx.notify(t('HTML 报告已下载'));
  } catch (error) {
    ctx.notify(ctx.errorText ? ctx.errorText(error) : String(error || ''), 'error');
  } finally {
    if (button) button.disabled = false;
  }
}

function gitSummary(git) {
  if (!git || git.available !== true) {
    return t('Git 状态不可用（{reason}）', { reason: git?.reason || 'unknown' });
  }
  const branch = git.branch || t('（detached HEAD）');
  const head = git.shortHead || '（未知）';
  const dirty = git.dirty
    ? t('有未提交改动（{n} 项）', { n: Number(git.changes?.total) || 0 })
    : t('工作区干净');
  return t('分支：{branch} · HEAD：{head} · {dirty}', { branch, head, dirty });
}

async function loadPrDraft(ctx, runId, seq) {
  const { request, ui } = ctx;
  if (!ui.exportPrText || !ui.exportGitInfo) return;
  ui.exportPrText.value = t('正在加载 PR 摘要草稿…');
  ui.exportPrNote.textContent = '';
  try {
    const draft = await request(`/api/runs/${encodeURIComponent(runId)}/pr-draft`);
    if (seq !== ctx.exportSeq) return;
    ctx.prDraftMarkdown = typeof draft?.markdown === 'string' ? draft.markdown : '';
    ui.exportPrText.value = ctx.prDraftMarkdown;
    ui.exportGitInfo.textContent = gitSummary(draft?.git || null);
    ui.exportGitInfo.hidden = !ui.exportGitToggle?.checked;
  } catch (error) {
    if (seq !== ctx.exportSeq) return;
    ctx.prDraftMarkdown = '';
    ui.exportPrText.value = '';
    ui.exportPrNote.textContent = ctx.errorText ? ctx.errorText(error) : String(error?.message || error);
  }
}

async function copyPrDraft(ctx, button) {
  const value = String(ctx.prDraftMarkdown || '');
  if (!value.trim()) return;
  let ok = false;
  try {
    await navigator.clipboard.writeText(value);
    ok = true;
  } catch {
    const area = document.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', '');
    area.className = 'visually-hidden';
    document.body.append(area);
    area.select();
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    area.remove();
  }
  ctx.notify(t(ok ? '已复制 PR 摘要草稿' : '复制失败'), ok ? 'info' : 'error');
  if (ok && button) {
    const original = button.textContent;
    button.textContent = t('已复制');
    window.setTimeout(() => {
      button.textContent = original;
    }, 1400);
  }
}

function downloadPrDraft(ctx) {
  const value = String(ctx.prDraftMarkdown || '');
  const target = ctx.state.exportTarget;
  if (!value.trim() || !target || target.kind !== 'run') return;
  const blob = new Blob([value], { type: 'text/markdown;charset=utf-8' });
  saveBlob(blob, `pr-draft-${target.id}.md`);
  ctx.notify(t('PR 摘要草稿已下载'));
}

function bind(ctx, runAction) {
  const { state, ui, hideSheet } = ctx;
  ui.exportBtn?.addEventListener('click', () => {
    const run = state.run;
    if (!run) return;
    open(ctx, { kind: 'run', id: run.id });
  });
  ui.exportGitToggle?.addEventListener('change', () => {
    if (ui.exportGitInfo) ui.exportGitInfo.hidden = !ui.exportGitToggle.checked;
  });
  ui.exportPrCopy?.addEventListener('click', () => {
    runAction(() => copyPrDraft(ctx, ui.exportPrCopy), { label: '复制草稿' });
  });
  ui.exportPrDownload?.addEventListener('click', () => {
    runAction(() => downloadPrDraft(ctx), { label: '下载 .md' });
  });
  ui.exportGo?.addEventListener('click', () => {
    runAction(() => doExport(ctx), { label: '导出' });
  });
  ui.exportReportHtml?.addEventListener('click', () => {
    runAction(() => downloadHtmlReport(ctx, ui.exportReportHtml), { label: '下载 HTML 报告' });
  });
  ui.exportCancel?.addEventListener('click', () => hideSheet(ui.exportDialog));
  ui.closeExport?.addEventListener('click', () => hideSheet(ui.exportDialog));
}
