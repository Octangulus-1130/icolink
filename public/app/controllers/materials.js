/* icolink · 输入材料面板（A-408）
   运行快照里只有材料引用；正文与图片按份从磁盘读取，读不到时说明原因。

   迁移说明：函数体从 app.js 原样搬来，依赖经 ctx 注入、别名保持原调用名。 */

import { t } from '../../i18n.js';
import { elem } from '../dom.js';
import { materialReasonText, serverNoteText } from '../format.js';

let ui;
let state;
let api;
let apiBlob;
let toast;
let errText;
let showSheet;
// 预览请求代号（R2-08）：换了一份材料 / 关闭弹窗 / 重开，都要作废在途的响应。
let previewSeq = 0;

export function createMaterialsController(ctx) {
  ({ ui, state } = ctx);
  api = ctx.request;
  apiBlob = ctx.apiBlob;
  toast = ctx.notify;
  errText = ctx.errorText;
  showSheet = ctx.showSheet;
  return {
    open: openMaterials,
    clearPreview: clearMaterialPreview,
    renderRows: renderMaterialRows,
  };
}

function materialStatusText(item) {
  switch (item?.status) {
    case 'text':
      return t('文本');
    case 'extracted':
      return t('已抽取 {n} 字', { n: item.textChars || 0 });
    case 'image':
      return t('图片（未做 OCR）');
    case 'unsupported':
      return t('未做文本抽取');
    case 'empty':
      return t('没有可信正文');
    case 'too_large':
      return t('超出解析预算');
    case 'failed':
      return t('解析失败');
    case 'missing':
      return t('文件已不在');
    case 'outside':
      return t('不在工作目录');
    default:
      return item?.status || t('未知状态');
  }
}

function renderMaterialRows(run) {
  const list = Array.isArray(run?.materials) ? run.materials : [];
  ui.materialList.replaceChildren(
    ...list.map((item) => {
      const row = elem('li', 'artifact is-openable');
      row.tabIndex = 0;
      row.setAttribute('role', 'button');
      const name = elem('code', 'artifact-path', `${item.id} · ${item.name || ''}`);
      name.title = item.path || item.name || '';
      const chunkNote =
        Number(item.chunkCount) > 1
          ? t('分块注入 {injected}/{total} 段（省略 {omitted} 段）', {
              injected: Array.isArray(item.chunkInjected) ? item.chunkInjected.length : 0,
              total: item.chunkCount,
              omitted: Number(item.chunkOmitted) || 0,
            })
          : '';
      const meta = elem(
        'span',
        'artifact-meta',
        [materialStatusText(item), materialReasonText(item), chunkNote].filter(Boolean).join(' · '),
      );
      row.append(name, meta);
      const open = () => {
        openMaterialText(run, item).catch((error) => {
          // 已经关掉面板的旧请求失败，不再弹一条无处安放的红框。
          if (ui.materialsDialog?.open) toast(errText(error), 'error');
        });
      };
      row.addEventListener('click', open);
      row.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        open();
      });
      return row;
    }),
  );
  ui.materialsEmpty.hidden = list.length > 0;
  ui.materialsSub.textContent = list.length ? t('{n} 份材料', { n: list.length }) : '';
}

function clearMaterialPreview() {
  // 先作废在途请求：关闭弹窗或点另一份材料后，晚到的响应不许再写 DOM（R2-08）。
  previewSeq += 1;
  if (!ui.materialImage) return;
  const url = ui.materialImage.dataset.url;
  if (url) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      /* 已经释放 */
    }
    delete ui.materialImage.dataset.url;
  }
  ui.materialImage.removeAttribute('src');
  ui.materialImage.hidden = true;
}

/** 按份拉正文：运行快照里只有引用，正文在磁盘上按需读。 */
async function openMaterialText(run, item) {
  clearMaterialPreview();
  ui.materialNote.hidden = true;
  ui.materialText.hidden = true;
  ui.materialText.textContent = '';
  const seq = (previewSeq += 1);
  // 请求回来的前提：还是最后点的那一份，而且面板仍开着。
  const alive = () => seq === previewSeq && ui.materialsDialog?.open;
  const showNote = (text) => {
    if (!alive()) return;
    ui.materialNote.textContent = text;
    ui.materialNote.hidden = false;
  };
  // 图片先按原始文件预览；OCR 抽出正文时再往下走，两种信息都保留。
  if (item.mediaCategory === 'image' && ui.materialImage) {
    try {
      const blob = await apiBlob(
        `/api/runs/${encodeURIComponent(run.id)}/materials/${encodeURIComponent(item.id)}/raw`,
      );
      if (!alive()) return;
      const url = URL.createObjectURL(blob);
      ui.materialImage.src = url;
      ui.materialImage.dataset.url = url;
      ui.materialImage.alt = item.name || '';
      ui.materialImage.hidden = false;
      showNote(t('按原始文件预览；识别状态见上面的条目。'));
    } catch (error) {
      showNote(errText(error));
      return;
    }
    if (item.status !== 'extracted') return;
  }
  const data = await api(
    `/api/runs/${encodeURIComponent(run.id)}/materials/${encodeURIComponent(item.id)}/text`,
  );
  if (!alive()) return;
  const noteText = serverNoteText(data?.reason);
  if (noteText) {
    ui.materialNote.textContent = noteText;
    ui.materialNote.hidden = false;
  }
  if (data?.text) {
    ui.materialText.textContent = data.text;
    ui.materialText.hidden = false;
    if (data.truncated) {
      ui.materialNote.textContent = t('只显示前 {n} 字。', { n: data.text.length });
      ui.materialNote.hidden = false;
    }
  }
}

function openMaterials() {
  const run = state.run;
  if (!run) return;
  renderMaterialRows(run);
  ui.materialNote.hidden = true;
  ui.materialText.hidden = true;
  ui.materialText.textContent = '';
  clearMaterialPreview();
  showSheet(ui.materialsDialog);
}

/* ── 导出（P-307） ────────────────────────────────────── */

/* ── 续跑 / 分支 ─────────────────────────────────────── */
