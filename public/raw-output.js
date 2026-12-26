/* icolink · 原始输出安全查看器（P0-1 / P0-1a / P0-2）
   原始输出是脱敏后、展示过滤前的本地文本。只在用户主动点时读取，全部用
   textContent 渲染进 <pre>，绝不把内容当 HTML/Markdown 解析。 */

import { t } from './i18n.js';
import { elem, openSheet, saveBlob } from './app/dom.js';

function safeFilename(stepId, kind) {
  const id = String(stepId || 'step').replace(/[^A-Za-z0-9_-]+/g, '_');
  return `${id}-${kind}.txt`;
}

export function createRawOutputViewer({ request, apiBlob, notify, errorText }) {
  let dialog = null;
  let parts = null;
  let current = null;

  function ensureDialog() {
    if (dialog) return;
    dialog = elem('dialog', 'sheet sheet-narrow raw-dialog');
    dialog.id = 'raw-output-dialog';
    dialog.setAttribute('aria-labelledby', 'raw-output-title');
    const head = elem('header', 'sheet-head');
    const heading = elem('h2', null, t('查看原始输出'));
    heading.id = 'raw-output-title';
    const close = elem('button', 'icon-btn', '×');
    close.type = 'button';
    close.setAttribute('aria-label', t('关闭'));
    close.addEventListener('click', () => {
      if (dialog.open) dialog.close();
      else dialog.removeAttribute('open');
    });
    head.append(heading, close);
    const body = elem('div', 'sheet-body raw-body');
    const warning = elem('p', 'raw-warning', t(RAW_WARNING));
    const meta = elem('p', 'field-note raw-meta', '');
    const empty = elem('p', 'field-note raw-empty', '');
    empty.hidden = true;

    const rawSection = elem('section', 'raw-section');
    const rawHead = elem('div', 'raw-section-head');
    const rawLabel = elem('strong', null, t('标准输出（脱敏后、展示过滤前）'));
    const rawNote = elem('span', 'field-note', '');
    rawHead.append(rawLabel, rawNote);
    const rawPre = elem('pre', 'raw-pre');
    rawSection.append(rawHead, rawPre);

    const errSection = elem('section', 'raw-section');
    const errHead = elem('div', 'raw-section-head');
    const errLabel = elem('strong', null, t('标准错误 stderr（脱敏后）'));
    const errNote = elem('span', 'field-note', '');
    errHead.append(errLabel, errNote);
    const errPre = elem('pre', 'raw-pre');
    errSection.append(errHead, errPre);

    const actions = elem('div', 'raw-actions');
    const downloadRaw = elem('button', 'btn btn-quiet', t('下载原始输出'));
    downloadRaw.type = 'button';
    downloadRaw.addEventListener('click', () => download('raw', downloadRaw));
    const downloadStderr = elem('button', 'btn btn-quiet', t('下载 stderr'));
    downloadStderr.type = 'button';
    downloadStderr.addEventListener('click', () => download('stderr', downloadStderr));
    const done = elem('button', 'btn', t('关闭'));
    done.type = 'button';
    done.addEventListener('click', () => {
      if (dialog.open) dialog.close();
      else dialog.removeAttribute('open');
    });
    actions.append(downloadRaw, downloadStderr, done);
    body.append(warning, meta, empty, rawSection, errSection, actions);
    dialog.append(head, body);
    dialog.addEventListener('close', () => {
      current = null;
    });
    document.body.append(dialog);
    parts = {
      meta,
      empty,
      rawSection,
      rawNote,
      rawPre,
      errSection,
      errNote,
      errPre,
      downloadRaw,
      downloadStderr,
    };
  }

  async function download(kind, button) {
    if (!current) return;
    button.disabled = true;
    try {
      const path = `/api/runs/${encodeURIComponent(current.runId)}/steps/${encodeURIComponent(
        current.stepId,
      )}/raw?download=1&kind=${kind}`;
      const blob = await apiBlob(path);
      saveBlob(blob, safeFilename(current.stepId, kind));
    } catch (error) {
      if (error?.code === 'raw_not_saved') showUnavailable('missing');
      else if (error?.code === 'raw_too_large') {
        showUnavailable('too_large');
        notify(errorText(error), 'error');
      } else notify(errorText(error), 'error');
    } finally {
      button.disabled = false;
    }
  }

  function resetSections() {
    parts.rawPre.textContent = '';
    parts.errPre.textContent = '';
    parts.rawNote.textContent = '';
    parts.errNote.textContent = '';
    parts.rawSection.hidden = false;
    parts.errSection.hidden = false;
    parts.empty.hidden = true;
    parts.empty.textContent = '';
    parts.meta.textContent = '';
    parts.downloadRaw.disabled = true;
    parts.downloadStderr.disabled = true;
  }

  function showUnavailable(reason) {
    parts.rawSection.hidden = true;
    parts.errSection.hidden = true;
    parts.empty.hidden = false;
    parts.empty.textContent =
      reason === 'missing'
        ? t(
            '这一步没有保存过滤前的原始输出：旧版本记录不会保存它。如果这条运行早于展示过滤功能，卡片里当前显示的内容本身就是未过滤原文，可以继续用「下载全文」保存。',
          )
        : reason === 'too_large'
          ? t('原始输出文件超过大小上限，无法在查看器中打开；这是文件过大被拒绝读取，不是没有保存。')
          : t('原始输出当前不可读取。');
  }

  function fill(raw, stderr, rawTruncated, stderrTruncated) {
    const hasRaw = typeof raw === 'string' && raw.length > 0;
    const hasStderr = typeof stderr === 'string' && stderr.length > 0;
    if (!hasRaw && !hasStderr) {
      parts.rawSection.hidden = true;
      parts.errSection.hidden = true;
      parts.empty.hidden = false;
      parts.empty.textContent = t('这一步没有保存可显示的原始文本。');
      return;
    }
    parts.empty.hidden = true;
    parts.rawSection.hidden = !hasRaw;
    parts.errSection.hidden = !hasStderr;
    parts.rawPre.textContent = hasRaw ? raw : '';
    parts.errPre.textContent = hasStderr ? stderr : '';
    parts.rawNote.textContent = rawTruncated ? t('（原文过长，只保留了末尾部分）') : '';
    parts.errNote.textContent = stderrTruncated ? t('（stderr 过长，只保留了末尾部分）') : '';
    parts.downloadRaw.disabled = !hasRaw;
    parts.downloadStderr.disabled = !hasStderr;
  }

  function filteringBits(filtering) {
    const bits = [t('已过滤 {n} 行', { n: Number(filtering?.filteredLines) || 0 })];
    if (filtering?.droppedAnswer) bits.push(t('回答被安全过滤丢弃'));
    if (Number(filtering?.diagnosticsTruncated) > 0) {
      bits.push(t('诊断被截断 {n} 行', { n: filtering.diagnosticsTruncated }));
    }
    if (Number(filtering?.parserUnknownEvents) > 0) {
      bits.push(t('未识别 {n} 条 JSON 事件，已降级保留原始行', { n: filtering.parserUnknownEvents }));
    }
    if (Number(filtering?.parserNonJsonLines) > 0) {
      bits.push(t('{n} 行非 JSON 输出，已保留原始行', { n: filtering.parserNonJsonLines }));
    }
    return bits;
  }

  function handleLoadError(error) {
    const reason = { raw_not_saved: 'missing', raw_too_large: 'too_large' }[error?.code] || 'error';
    if (current) showUnavailable(reason);
    if (reason !== 'missing') notify(errorText(error), 'error');
  }

  async function open(runId, step) {
    ensureDialog();
    resetSections();
    current = { runId: String(runId || ''), stepId: String(step?.id || '') };
    const opened = current;
    const stepName = step?.label || step?.name || step?.id || '';
    parts.meta.textContent = t('步骤：{name}', { name: stepName });
    if (!current.runId || !current.stepId) return;
    if (!dialog.open) openSheet(dialog);
    try {
      const data = await request(
        `/api/runs/${encodeURIComponent(opened.runId)}/steps/${encodeURIComponent(opened.stepId)}/raw`,
      );
      if (current !== opened) return;
      fill(data?.raw || '', data?.stderr || '', data?.rawTruncated === true, data?.stderrTruncated === true);
      if (data?.filtering) {
        const bits = filteringBits(data.filtering);
        parts.meta.textContent = [parts.meta.textContent, bits.join(' · ')].filter(Boolean).join(' · ');
      }
    } catch (error) {
      if (current === opened) handleLoadError(error);
    }
  }

  return { open };
}

export const RAW_WARNING =
  '原始输出是脱敏后、展示过滤前的本地文本，可能包含工具输出、提示词回显或敏感片段；已脱敏已知密钥，但仍请勿随意分享。当前保持 fail-closed 安全取舍，查看原始输出不会放宽过滤规则。';
