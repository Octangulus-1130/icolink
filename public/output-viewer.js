/* icolink · 历史步骤全文查看器（P2-5）
   默认快照每步只带前 6000 字符；这个查看器按页读取 /api/runs/:id/steps/:stepId/output，
   支持分页与关键词搜索（含落盘溢出文本，接口侧脱敏），全部用 textContent 渲染。 */

import { t } from './i18n.js';
import { elem, openSheet } from './app/dom.js';

const PAGE_CHARS = 8_000;

export function createOutputViewer({ request, notify, errorText }) {
  let dialog = null;
  let parts = null;
  let current = null;
  let loadSeq = 0;

  function ensureDialog() {
    if (dialog) return;
    dialog = elem('dialog', 'sheet sheet-narrow output-dialog');
    dialog.id = 'output-viewer-dialog';
    dialog.setAttribute('aria-labelledby', 'output-viewer-title');
    const head = elem('header', 'sheet-head');
    const heading = elem('h2', null, t('查看完整输出'));
    heading.id = 'output-viewer-title';
    const close = elem('button', 'icon-btn', '×');
    close.type = 'button';
    close.setAttribute('aria-label', t('关闭'));
    close.addEventListener('click', () => {
      if (dialog.open) dialog.close();
      else dialog.removeAttribute('open');
    });
    head.append(heading, close);

    const body = elem('div', 'sheet-body output-body');
    const meta = elem('p', 'field-note output-meta', '');
    const searchRow = elem('div', 'output-search-row');
    const search = elem('input', 'output-search');
    search.type = 'search';
    search.maxLength = 200;
    search.placeholder = t('在当前步骤全文中搜索关键词');
    search.setAttribute('aria-label', t('在当前步骤全文中搜索关键词'));
    const searchBtn = elem('button', 'btn btn-quiet btn-sm', t('搜索全文'));
    searchBtn.type = 'button';
    searchBtn.addEventListener('click', () => load({ q: search.value.trim() }));
    search.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      load({ q: search.value.trim() });
    });
    searchRow.append(search, searchBtn);
    const pre = elem('pre', 'output-full-pre');
    const actions = elem('div', 'output-actions');
    const prev = elem('button', 'btn btn-quiet btn-sm', t('上一页'));
    prev.type = 'button';
    prev.addEventListener('click', () => {
      const base = Math.max(0, (current?.offset || 0) - PAGE_CHARS);
      load({ offset: base, q: current?.query || '' });
    });
    const next = elem('button', 'btn btn-quiet btn-sm', t('下一页'));
    next.type = 'button';
    next.addEventListener('click', () => {
      if (current?.nextOffset == null) return;
      load({ offset: current.nextOffset, q: current.query || '' });
    });
    const done = elem('button', 'btn btn-sm', t('关闭'));
    done.type = 'button';
    done.addEventListener('click', () => {
      if (dialog.open) dialog.close();
      else dialog.removeAttribute('open');
    });
    actions.append(prev, next, done);
    body.append(meta, searchRow, pre, actions);
    dialog.append(head, body);
    dialog.addEventListener('close', () => {
      current = null;
    });
    document.body.append(dialog);
    parts = { meta, search, pre, prev, next };
  }

  // eslint-disable-next-line complexity -- 逐项渲染全文元信息与分页状态
  async function load({ offset = null, q = '' } = {}) {
    if (!current) return;
    const mine = (loadSeq += 1);
    const params = new URLSearchParams();
    params.set('limit', String(PAGE_CHARS));
    if (offset != null) params.set('offset', String(Math.max(0, Math.floor(offset))));
    if (q) params.set('q', q);
    parts.meta.textContent = t('正在读取全文…');
    try {
      const data = await request(
        `/api/runs/${encodeURIComponent(current.runId)}/steps/${encodeURIComponent(
          current.stepId,
        )}/output?${params.toString()}`,
      );
      if (mine !== loadSeq || !current) return;
      const pageOffset = Number(data?.pageOffset) || 0;
      const pageText = String(data?.output || '');
      parts.pre.textContent = pageText;
      current.offset = pageOffset;
      current.nextOffset = data?.nextOffset ?? null;
      current.query = q;
      const total = Number(data?.totalLength) || pageText.length;
      const bits = [
        t('第 {from}–{to} 字符 / 共 {total} 字符', {
          from: pageText ? pageOffset + 1 : 0,
          to: pageOffset + pageText.length,
          total,
        }),
      ];
      if (data?.spilled) bits.push(t('包含已落盘的溢出部分'));
      if (data?.truncated) bits.push(t('记录本身已截断'));
      if (q) {
        bits.push(
          Number(data?.matchCount) > 0 ? t('搜索到 {n} 处匹配', { n: data.matchCount }) : t('没有找到匹配'),
        );
      }
      parts.meta.textContent = bits.join(' · ');
      parts.prev.disabled = pageOffset <= 0;
      parts.next.disabled = current.nextOffset == null;
      if (data?.spilled === false && data?.truncated === true) {
        parts.meta.textContent += ` · ${t('完整内容受记录上限限制')}`;
      }
    } catch (error) {
      if (mine !== loadSeq) return;
      parts.meta.textContent = errorText(error);
    }
  }

  function open(runId, step) {
    ensureDialog();
    current = {
      runId: String(runId || ''),
      stepId: String(step?.id || ''),
      offset: 0,
      nextOffset: null,
      query: '',
    };
    parts.search.value = '';
    parts.pre.textContent = '';
    parts.meta.textContent = t('步骤：{name}', { name: step?.label || step?.name || step?.id || '' });
    if (!current.runId || !current.stepId) return;
    if (!dialog.open) openSheet(dialog);
    load({ offset: 0 }).catch((error) => notify(errorText(error), 'error'));
  }

  return { open };
}
