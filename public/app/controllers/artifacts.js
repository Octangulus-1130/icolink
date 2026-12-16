/* icolink · 产物面板与正文预览
   产物列表、分页预览、原件下载与「为什么读不出正文」都在这里。

   运行快照里的 `run.artifacts` 只有相对路径；大小、类型、哈希与 artifactId
   要按需登记（GET /api/runs/:id/artifacts）。所以先渲染快照、再换成索引结果：
   慢一步也比「点开是空的」好。索引不可用时保留快照——用户至少还能看到产出在哪。

   控制器只读写共享 state 里的 run / preview，不碰别的业务；事件绑定跟着
   产物自己的入口走，不再堆在主入口的 bindEvents 里。 */

import { t } from '../../i18n.js';
import { elem, saveBlob } from '../dom.js';
import { extractLabel, formatBytes } from '../format.js';
import { createActionRunner } from '../action-runner.js';
import { handleApiResponse } from '../../error-i18n.js';

export function createArtifactsController(ctx) {
  // 清单 / 预览 / 预览翻页各自的序号（R2-09）：旧请求回来时不许再写面板。
  const local = { ...ctx, artifactsSeq: 0, previewSeq: 0, pageSeq: 0 };
  const runAction = createActionRunner(local);
  return {
    open: () => open(local),
    openPreview: (artifactId) => openPreview(local, artifactId),
    bind: () => bind(local, runAction),
  };
}

/**
 * 打开产物预览。
 *
 * 附件 chip 与产出行共用这一条路径：它们都只有一个 artifactId，
 * 不知道也不该知道文件在哪、有多大、能不能读——那些由服务端验证。
 */
async function openPreview(ctx, artifactId) {
  const { state, ui, showSheet } = ctx;
  if (!artifactId) return;
  // 每次打开都是一个新的预览对象：旧预览的在途翻页按对象比对直接失效。
  const seq = (ctx.previewSeq = (ctx.previewSeq || 0) + 1);
  state.preview = { id: artifactId, data: null, seq };
  ui.artifactTitle.textContent = t('正在读取…');
  ui.artifactSub.textContent = '';
  ui.artifactFacts.replaceChildren();
  ui.artifactNote.hidden = true;
  ui.artifactText.hidden = true;
  ui.artifactText.textContent = '';
  ui.artifactPager.hidden = true;
  if (ui.artifactDownload) ui.artifactDownload.disabled = true;
  showSheet(ui.artifactDialog);
  await loadPage(ctx, 0);
}

async function loadPage(ctx, offset) {
  const { request, state, ui, errorText } = ctx;
  const preview = state.preview;
  if (!preview) return;
  const seq = (ctx.pageSeq = (ctx.pageSeq || 0) + 1);
  // 翻页请求在途时先禁掉两个按钮，连点不会对同一段/不同段发两次（R2-09）。
  if (ui.artifactPrev) ui.artifactPrev.disabled = true;
  if (ui.artifactNext) ui.artifactNext.disabled = true;
  const current = () => seq === ctx.pageSeq && state.preview === preview && ui.artifactDialog?.open;
  try {
    const data = await request(
      `/api/artifacts/${encodeURIComponent(preview.id)}/preview?offset=${Math.max(0, offset)}&limit=20000`,
    );
    if (!current()) return;
    preview.data = data;
    renderPreview(ctx);
  } catch (error) {
    if (!current()) return;
    if (ui.artifactDownload) ui.artifactDownload.disabled = true;
    ui.artifactTitle.textContent = t('读不出这个产物');
    ui.artifactFacts.replaceChildren();
    ui.artifactNote.hidden = false;
    ui.artifactNote.textContent = errorText(error);
    ui.artifactText.hidden = true;
    ui.artifactPager.hidden = true;
  }
}

/**
 * 下载原件（U04 尾项）。
 *
 * 预览只读文件头部 2 MB；「预览窗口到此为止」之后必须有一条能拿到全文的路。
 * 下载要 Bearer 令牌，只能 fetch；响应处理与审计导出共用 handleApiResponse
 * （C-01）：401 回启动页、离线亮连接条、错误按 code 本地化；120 秒超时并
 * 在 finally 恢复按钮（换份 / 重开预览后旧请求不再改按钮状态）。
 */
async function download(ctx) {
  const { state, ui, notify, errorText, http } = ctx;
  const preview = state.preview;
  if (!preview?.id) return;
  const button = ui.artifactDownload;
  if (button?.disabled) return;
  const seq = ctx.previewSeq;
  if (button) {
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
  }
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 120_000);
  try {
    let response;
    try {
      response = await fetch(`/api/artifacts/${encodeURIComponent(preview.id)}/download`, {
        headers: { Authorization: `Bearer ${state.token}` },
        cache: 'no-store',
        signal: controller.signal,
      });
    } catch {
      if (controller.signal.aborted) {
        const error = new Error(t('请求超时，本地服务没有在预期时间内响应'));
        error.code = 'timeout';
        throw error;
      }
      http.setConn(false);
      const error = new Error(t('连不上本地服务，进程可能已经退出了'));
      error.code = 'offline';
      throw error;
    }
    const blob = await handleApiResponse(response, {
      showBoot: http.showBoot,
      setConn: http.setConn,
      timeoutAborted: controller.signal.aborted,
      blob: true,
    });
    const name =
      String(preview.data?.artifact?.name || preview.data?.artifact?.path || 'artifact')
        .split(/[\\/]/)
        .pop() || 'artifact';
    const filename = name.replace(/[\\/:*?"<>|]+/g, '_');
    saveBlob(blob, filename);
  } catch (error) {
    if (error?.code !== 'unauthorized') notify(errorText(error), 'error');
  } finally {
    window.clearTimeout(timer);
    // 预览已换份 / 重新打开时，按钮状态归新预览管，旧请求不能把它提前放开。
    if (button && state.preview === preview && seq === ctx.previewSeq) {
      button.disabled = false;
      button.removeAttribute('aria-busy');
    }
  }
}

function artifactFact(label, value, mono = false) {
  const row = elem('div', 'artifact-fact');
  row.append(elem('dt', '', label));
  row.append(elem('dd', mono ? 'is-mono' : '', value));
  return row;
}

/* 二进制 / 抽不出正文时，把「为什么」说清楚，而不是只显示一个空框。 */
const BINARY_REASON = {
  unsupported: '这类文件不做文本抽取（图片、压缩包或未知二进制）。',
  empty: '解析跑完了，但没有可信正文（可能是扫描件或编码字体）。',
  timeout: '解析超时，正文没有抽出来。',
  crashed: '解析线程崩溃，正文没有抽出来。',
  too_large: '文件超过单份解析上限，没有抽取。',
  deadline: '这一批附件的解析预算已用完。',
  busy: '解析队列已满，稍后重新上传可以再试。',
  write_failed: '正文抽出来了，但副本没有写成。',
  cancelled: '解析被取消。',
  ocr_unavailable: '本机没有 OCR 引擎，图片按原文件交给支持图片输入的 Harness。',
  ocr_empty: 'OCR 跑完了，但没有识别出文字（模糊、纯图形或语言包不匹配）。',
  ocr_timeout: 'OCR 超时，正文没有抽出来。',
  ocr_failed: 'OCR 引擎出错，正文没有抽出来。',
  ocr_budget: '本次上传的 OCR 张数已用完，这张按原文件传递。',
  extracted: '可读副本已不存在；原件是二进制，无法按文本预览。',
  binary: '这是二进制文件，无法按文本预览。',
};

function binaryReason(reason) {
  return t(BINARY_REASON[reason] || BINARY_REASON.binary);
}

function renderPreview(ctx) {
  const { state, ui, harnessLabel } = ctx;
  const data = state.preview?.data;
  if (!data?.artifact) return;
  const item = data.artifact;
  // 原件能读到才允许下载：binary / 读取失败时留给上面的错误分支处理。
  if (ui.artifactDownload) ui.artifactDownload.disabled = false;
  const scopeText = { input: '输入材料', output: '任务产出', final: '最终交付' }[item.scope] || '任务产出';
  ui.artifactTitle.textContent = item.name;
  ui.artifactSub.textContent = item.path;

  const facts = [
    artifactFact(t('类型'), item.mediaType || '—'),
    artifactFact(t('大小'), formatBytes(item.size) || '—'),
    artifactFact(t('归属'), t(scopeText)),
  ];
  if (item.taskId) facts.push(artifactFact(t('任务'), item.taskId));
  if (item.sourceHarness) {
    facts.push(artifactFact(t('执行者'), harnessLabel(item.sourceHarness)));
  }
  if (item.extractStatus)
    facts.push(artifactFact(t('解析状态'), extractLabel(item.extractStatus) || item.extractStatus));
  if (item.sha256) {
    facts.push(artifactFact(t('SHA-256'), `${item.sha256.slice(0, 16)}…`, true));
  } else if (item.hashSkipped) {
    facts.push(artifactFact(t('SHA-256'), t('文件过大，未计算')));
  }
  if (item.duplicateOf) facts.push(artifactFact(t('重复文件'), t('与另一条产物的内容相同')));
  facts.push(artifactFact(t('路径'), item.path, true));
  ui.artifactFacts.replaceChildren(...facts);

  if (data.kind === 'binary') {
    ui.artifactText.hidden = true;
    ui.artifactPager.hidden = true;
    ui.artifactNote.hidden = false;
    ui.artifactNote.textContent = binaryReason(data.reason);
    return;
  }

  ui.artifactNote.hidden = data.kind !== 'extracted';
  if (data.kind === 'extracted') {
    ui.artifactNote.textContent = t('下面是抽取出的正文；原件仍在磁盘上，Harness 读的是原件。');
  }
  ui.artifactText.hidden = false;
  ui.artifactText.textContent = data.text || '';
  const total = Number(data.total) || 0;
  ui.artifactPager.hidden = total === 0;
  const from = total ? data.offset + 1 : 0;
  const to = data.offset + (data.text || '').length;
  // partial 表示服务端只读了文件头部：这时 total 不是全文长度，不能写成「共 N 字」。
  // 窗口读完了还要再说一句「到此为止」——只把「下一页」变灰，看起来像全文结束。
  ui.artifactRange.textContent = data.partial
    ? data.windowExhausted
      ? t('第 {from}–{to} 字 · 只预览了前 {size}，预览窗口到此为止；全文请下载原件', {
          from,
          to,
          size: formatBytes(data.fileBytes),
        })
      : t('第 {from}–{to} 字 · 文件较大，只读了前 {size}', {
          from,
          to,
          size: formatBytes(data.fileBytes),
        })
    : t('第 {from}–{to} 字，共 {total} 字', { from, to, total });
  ui.artifactPrev.disabled = !data.offset;
  ui.artifactNext.disabled = data.nextOffset == null;
}

/** 先用运行快照里的路径占位，避免点开面板时先看到一片空白。 */
function rowsFromRun(run) {
  const items = Array.isArray(run.artifacts) ? run.artifacts : [];
  return items.map((item) => ({
    path: item.path,
    taskId: item.taskId,
    harnessId: item.harnessId,
    shared: item.shared === true,
  }));
}

function renderRows(ctx, rows) {
  const { ui, notify, errorText, harnessLabel } = ctx;
  ui.artifactList.replaceChildren();
  ui.artifactsEmpty.hidden = rows.length > 0;
  for (const item of rows) {
    const row = elem('li', 'artifact');
    if (item.artifactId) {
      row.classList.add('is-openable');
      row.tabIndex = 0;
      row.setAttribute('role', 'button');
      const open = () => {
        openPreview(ctx, item.artifactId).catch((error) => notify(errorText(error), 'error'));
      };
      row.addEventListener('click', open);
      row.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        open();
      });
    }
    // 文件类型单独成一个小标签，长路径仍然完整显示并允许折行。
    const base =
      String(item.path || '')
        .split(/[\\/]/)
        .pop() || '';
    const ext = base.includes('.') ? base.split('.').pop().toUpperCase().slice(0, 5) : '';
    if (ext) row.append(elem('span', 'artifact-kind', ext));
    const path = elem('code', 'artifact-path', item.path);
    path.title = item.path;
    const meta = [];
    if (item.taskId) meta.push(t('任务 {id}', { id: item.taskId }));
    if (item.harnessId) meta.push(harnessLabel(item.harnessId));
    if (item.missing) meta.push(t('文件已不在'));
    else if (item.size != null) meta.push(formatBytes(item.size));
    row.append(path, elem('span', 'artifact-meta', meta.join(' · ')));
    // 共享不能只用颜色表示：加一枚文字标签，色盲与灰度下也读得出来。
    if (item.shared) row.append(elem('span', 'tag', t('共享')));
    ui.artifactList.append(row);
  }
}

/**
 * 产出面板。
 *
 * 快照里的 `run.artifacts` 只有相对路径；大小、类型、哈希与 artifactId
 * 要按需登记（GET /api/runs/:id/artifacts）。所以先渲染快照、再换成
 * 索引结果：慢一步也比「点开是空的」好。索引不可用时保留快照——
 * 用户至少还能看到产出在哪。
 */
async function open(ctx) {
  const { request, state, ui, showSheet } = ctx;
  const run = state.run;
  if (!run) return;
  const runId = run.id;
  const seq = (ctx.artifactsSeq = (ctx.artifactsSeq || 0) + 1);
  const fallback = rowsFromRun(run);
  renderRows(ctx, fallback);
  ui.artifactsSub.textContent = fallback.length ? t('{n} 个文件', { n: fallback.length }) : '';
  showSheet(ui.artifactsDialog);

  try {
    const data = await request(`/api/runs/${encodeURIComponent(runId)}/artifacts`);
    // 面板关了、换了运行、或又点开了一次：这份旧索引不能再覆盖当前内容（R2-09）。
    if (seq !== ctx.artifactsSeq || state.run?.id !== runId || !ui.artifactsDialog.open) return;
    const indexed = (Array.isArray(data.artifacts) ? data.artifacts : []).map((item) => ({
      path: item.path,
      artifactId: item.artifactId,
      taskId: item.taskId,
      harnessId: item.sourceHarness,
      shared: item.shared === true,
      size: item.size,
    }));
    // 运行记录里有、磁盘上已经没有的路径也要列出来，并标明原因：
    // 静默消失会让人以为任务根本没产出过这个文件。
    const known = new Set(indexed.map((item) => item.path));
    const missing = (Array.isArray(data.skipped) ? data.skipped : [])
      .filter((item) => item.reason === 'missing' && !known.has(item.path))
      .map((item) => ({ path: item.path, missing: true }));
    const rows = indexed.length || missing.length ? [...indexed, ...missing] : fallback;
    renderRows(ctx, rows);
    ui.artifactsSub.textContent = rows.length ? t('{n} 个文件', { n: rows.length }) : '';
  } catch {
    // 索引不可用：保留快照里的路径列表，不把整个面板变成错误页。
  }
}

function bind(ctx, runAction) {
  const { ui, state, hideSheet } = ctx;
  ui.artifactsBtn?.addEventListener('click', () => {
    runAction(() => open(ctx), { label: '打开产物' });
  });
  ui.artifactsDone?.addEventListener('click', () => hideSheet(ui.artifactsDialog));
  ui.closeArtifacts?.addEventListener('click', () => hideSheet(ui.artifactsDialog));
  // 预览分页（P-306）：上一段按 offset-limit 回退，下一段用服务端给的
  // nextOffset。不在前端自己算位置——一页多少字符由服务端决定。
  ui.artifactDone?.addEventListener('click', () => hideSheet(ui.artifactDialog));
  ui.closeArtifact?.addEventListener('click', () => hideSheet(ui.artifactDialog));
  ui.artifactPrev?.addEventListener('click', () => {
    const data = state.preview?.data;
    if (data) {
      runAction(() => loadPage(ctx, Math.max(0, data.offset - data.limit)), { label: '加载产物' });
    }
  });
  ui.artifactNext?.addEventListener('click', () => {
    const data = state.preview?.data;
    if (data?.nextOffset != null) {
      runAction(() => loadPage(ctx, data.nextOffset), { label: '加载产物' });
    }
  });
  ui.artifactDownload?.addEventListener('click', () => {
    runAction(() => download(ctx), { label: '下载产物' });
  });
  // 运行概况里的「产物」入口与工具栏按钮是同一件事。
  ui.roArtifacts?.addEventListener('click', () => {
    runAction(() => open(ctx), { label: '打开产物' });
  });
}
