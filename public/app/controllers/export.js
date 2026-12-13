/* icolink · 导出（P-307）
   运行与项目共用同一个对话框：选要打包的内容、可选目标目录，然后交给服务端
   打包。界面这边只负责收集选项与展示结果——文件落在哪、打了多少字节，
   都以服务端返回为准。

   导出目标是共享 state 里的一个槽位（`state.exportTarget` / `state.exportDir`）：
   项目对话框与运行工具栏都会打开同一个面板，谁最后打开就以谁为准。 */

import { t } from '../../i18n.js';
import { formatBytes } from '../format.js';
import { createActionRunner } from '../action-runner.js';

export function createExportController(ctx) {
  const runAction = createActionRunner(ctx);
  return {
    open: (target) => open(ctx, target),
    bind: () => bind(ctx, runAction),
  };
}

const EXPORT_ITEMS = [
  ['report', 'Markdown 报告'],
  ['json', 'JSON 结构化数据'],
  ['records', '完整任务记录'],
  ['inputs', '输入材料引用'],
  ['artifacts', '生成附件打包'],
  ['knowledge', '知识条目'],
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
  state.exportTarget = target;
  ui.exportSub.textContent =
    target.kind === 'project' ? t('项目：{name}', { name: target.name }) : t('运行：{id}', { id: target.id });
  renderIncludes(
    ctx,
    EXPORT_ITEMS.map(([value]) => value),
  );
  ui.exportDir.value = state.exportDir || '';
  ui.exportNote.textContent = '';
  showSheet(ui.exportDialog);
}

async function doExport(ctx) {
  const { request, state, ui, notify, errorText } = ctx;
  const target = state.exportTarget;
  if (!target) return;
  const include = [...ui.exportIncludes.querySelectorAll('input[data-include]')]
    .filter((input) => input.checked)
    .map((input) => input.value);
  if (!include.length) {
    notify(t('至少选择要导出的内容。'), 'error');
    return;
  }
  ui.exportGo.disabled = true;
  ui.exportNote.textContent = t('正在打包…');
  try {
    const endpoint =
      target.kind === 'project'
        ? `/api/projects/${encodeURIComponent(target.id)}/export`
        : `/api/runs/${encodeURIComponent(target.id)}/export`;
    const data = await request(endpoint, {
      method: 'POST',
      body: { include, dir: ui.exportDir.value.trim() },
    });
    if (ui.exportDir.value.trim()) state.exportDir = ui.exportDir.value.trim();
    ui.exportNote.textContent = t('已导出：{path}（{size}）', {
      path: data.path,
      size: formatBytes(data.bytes),
    });
    notify(t('导出完成'));
  } catch (error) {
    ui.exportNote.textContent = errorText(error);
  } finally {
    ui.exportGo.disabled = false;
  }
}

function bind(ctx, runAction) {
  const { state, ui, hideSheet } = ctx;
  ui.exportBtn?.addEventListener('click', () => {
    const run = state.run;
    if (!run) return;
    open(ctx, { kind: 'run', id: run.id });
  });
  ui.exportGo?.addEventListener('click', () => {
    runAction(() => doExport(ctx), { label: '导出' });
  });
  ui.exportCancel?.addEventListener('click', () => hideSheet(ui.exportDialog));
  ui.closeExport?.addEventListener('click', () => hideSheet(ui.exportDialog));
}
