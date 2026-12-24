/* eslint-disable max-lines -- 产物/材料/单步全文读取路由集中一处，分派顺序即安全顺序 */
/**
 * 产物与材料读取路由（Batch 2 第七组）。
 *
 * 全是只读接口：产物列表/详情/预览/下载、单步全文、材料正文/原文件。
 * 文件内容一律流式发送并按登记的 cwd 重新解析，不能让 id 变成任意文件读取；
 * 预览与下载共用产物层的授权检查。
 */

import path from 'node:path';
import { createReadStream } from 'node:fs';
import { HttpError, SECURITY_HEADERS } from '../security.js';
import { sendJson } from '../http/response.js';
import { asHttpError } from '../http/errors.js';
import { readMaterialText, resolveMaterialFile } from '../materials.js';
import { MAX_STEP_OUTPUT, MAX_STEP_RAW, MAX_STEP_STDERR } from '../store/constants.js';
import { readSanitizedRun, sanitizeMaterials } from '../store/sanitizers.js';
import { redactBoundedText } from '../redact-value.js';
import { stripKnowledgeBlocks } from '../knowledge-filter.js';
import { readStepRawFrom } from '../raw-store.js';
import { SPILL_LIMITS, readSpillText } from '../output-spill.js';

function dataDirOf(core) {
  const indexFile = core?.store?.storage?.indexFile;
  if (typeof indexFile === 'string' && indexFile) return path.dirname(indexFile);
  const sessionFile = core?.store?.file;
  if (typeof sessionFile === 'string' && sessionFile) return path.dirname(sessionFile);
  return '';
}

/**
 * 把文件流式写回响应，并把文件流与响应的生命周期绑在一起。
 *
 * 客户端提前断开（或连接被服务端关闭）时，res 的 close/error 会触发，
 * 必须立刻 destroy 读取流释放文件句柄；否则 Windows 上文件一直被占用，
 * 清理临时目录会报 ENOTEMPTY。正常读完时流也会自动关闭，监听一并摘掉。
 */
function streamFileToResponse(res, file) {
  const stream = createReadStream(file);
  const destroyStream = () => {
    if (!stream.destroyed) stream.destroy();
  };
  const onResponseClose = () => destroyStream();
  const onResponseError = () => destroyStream();
  const detach = () => {
    res.off('close', onResponseClose);
    res.off('error', onResponseError);
  };
  res.once('close', onResponseClose);
  res.once('error', onResponseError);
  stream.once('close', detach);
  stream.once('error', () => {
    detach();
    // 读取出错时响应头已经发出，只能毁掉连接，不能再补一个 JSON 错误。
    if (!res.destroyed) res.destroy();
  });
  stream.pipe(res);
}

/**
 * P0-1：单步原始输出（脱敏后、展示过滤前）与脱敏 stderr 的读取 / 下载。
 * 只认运行记录里存在的步骤；路径与大小都有严格边界，missing/超限/损坏一律 fail-closed。
 */
function handleStepRaw(req, res, core, url, runId, stepId) {
  const run = readSanitizedRun(core.store, runId);
  if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
  const step =
    (Array.isArray(run.steps) ? run.steps : []).find((item) => item.id === stepId) ||
    (run.synthesis?.id === stepId ? run.synthesis : null);
  if (!step) throw new HttpError(404, '找不到这一步', 'step_missing');
  const record = readStepRawFrom(core.store, runId, stepId);
  if (!record?.ok) {
    if (record?.reason === 'too_large') {
      throw new HttpError(413, '这一步的原始输出文件超过大小上限，已拒绝读取', 'raw_too_large');
    }
    throw new HttpError(
      404,
      '这一步没有保存过滤前的原始输出（旧版本记录不保存它；若运行早于展示过滤，当前显示的内容本身就是原文）',
      'raw_not_saved',
    );
  }
  const data = record.data;
  const download = url.searchParams.get('download');
  if (download === '1' || download === 'true') {
    const kind = String(url.searchParams.get('kind') || 'raw').toLowerCase();
    if (!['raw', 'stderr', 'all'].includes(kind)) {
      throw new HttpError(400, '下载类型只能是 raw、stderr 或 all', 'raw_kind_invalid');
    }
    const text =
      kind === 'raw'
        ? data.raw
        : kind === 'stderr'
          ? data.stderr
          : `=== stdout (raw, pre-display-filter) ===\n${data.raw}\n\n=== stderr (raw) ===\n${data.stderr}`;
    const body = redactBoundedText(String(text || ''), MAX_STEP_RAW + MAX_STEP_STDERR + 256);
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Content-Disposition': `attachment; filename="${stepId}-${kind}.txt"`,
      'Cache-Control': 'no-store',
    });
    res.end(body);
    return;
  }
  sendJson(res, 200, {
    id: stepId,
    available: true,
    raw: data.raw,
    stderr: data.stderr,
    rawTruncated: data.rawTruncated,
    stderrTruncated: data.stderrTruncated,
    rawLength: data.raw.length,
    stderrLength: data.stderr.length,
    filtering: data.filtering,
    savedAt: data.savedAt,
    step: {
      filteredLines: Number.isFinite(Number(step.filteredLines))
        ? Math.max(0, Math.floor(Number(step.filteredLines)))
        : 0,
      droppedAnswer: step.droppedAnswer === true,
      dropReason: typeof step.dropReason === 'string' ? step.dropReason.slice(0, 60) : '',
      parserUnknownEvents: Number.isFinite(Number(step.parserUnknownEvents))
        ? Math.max(0, Math.floor(Number(step.parserUnknownEvents)))
        : 0,
      parserNonJsonLines: Number.isFinite(Number(step.parserNonJsonLines))
        ? Math.max(0, Math.floor(Number(step.parserNonJsonLines)))
        : 0,
    },
  });
}

export function createArtifactRoutes({ core }) {
  // eslint-disable-next-line complexity, max-lines-per-function -- 只读路由按路径线性分派，顺序即边界
  return async function handleArtifacts(req, res, { url, pathname, method }) {
    if (pathname === '/api/artifacts' && method === 'GET') {
      const runId = url.searchParams.get('runId') || '';
      const scope = url.searchParams.get('scope') || '';
      if (runId && !/^run_[A-Za-z0-9_-]{4,40}$/.test(runId)) {
        throw new HttpError(400, 'runId 不合法', 'run_id_invalid');
      }
      sendJson(res, 200, {
        artifacts: core.artifacts.list({ runId, scope }),
        stats: core.artifacts.stats(),
      });
      return true;
    }

    // 输入材料的正文预览（A-408）：界面要能让用户看到「系统到底读出了什么」。
    // 一次只取一份、按次读：正文可能几十万字，塞进运行快照会把推送撑爆。
    // P0-1：单步原始输出（脱敏后、展示过滤前）与脱敏 stderr。
    const stepRawMatch = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/steps\/([A-Za-z0-9_-]{1,40})\/raw$/.exec(
      pathname,
    );
    if (stepRawMatch && method === 'GET') {
      handleStepRaw(req, res, core, url, stepRawMatch[1], stepRawMatch[2]);
      return true;
    }

    // 单步全文（C03-3）+ P2-5 分页/搜索/溢出落盘：
    // 默认无参数仍返回完整正文（保持旧调用兼容）；带 limit/offset/q 时按页返回并搜索。
    const stepOutputMatch =
      /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/steps\/([A-Za-z0-9_-]{1,40})\/output$/.exec(pathname);
    if (stepOutputMatch && method === 'GET') {
      const runId = stepOutputMatch[1];
      const stepId = stepOutputMatch[2];
      const run = readSanitizedRun(core.store, runId);
      if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
      const step =
        (Array.isArray(run.steps) ? run.steps : []).find((item) => item.id === stepId) ||
        (run.synthesis?.id === stepId ? run.synthesis : null);
      if (!step) throw new HttpError(404, '找不到这一步', 'step_missing');
      const baseOutput = redactBoundedText(
        stripKnowledgeBlocks(typeof step.output === 'string' ? step.output : ''),
        MAX_STEP_OUTPUT,
      );
      const dataDir = dataDirOf(core);
      const spill =
        dataDir && step.outputSpillSaved === true
          ? readSpillText(dataDir, runId, stepId, { maxChars: SPILL_LIMITS.maxChars })
          : { ok: false, reason: 'missing', text: '', truncated: false, bytes: 0 };
      const spillText = spill.ok
        ? redactBoundedText(stripKnowledgeBlocks(spill.text), SPILL_LIMITS.maxChars)
        : '';
      const combined = baseOutput + spillText;
      const totalLength = combined.length;
      const spilled = spill.ok && spillText.length > 0;
      const outputLimitInfo =
        Number(step.outputLimitChars) > 0
          ? {
              limitChars: Number(step.outputLimitChars) || 0,
              spilledChars: Number(step.outputSpilledChars) || 0,
              spillSaved: step.outputSpillSaved === true,
              spillTruncated: step.outputSpillTruncated === true,
            }
          : null;
      const truncatedFlag = step.truncated === true || spill.truncated === true;
      const search = url?.searchParams && typeof url.searchParams.get === 'function' ? url.searchParams : url;
      const param = (name) => (search && typeof search.get === 'function' ? search.get(name) : null);
      const limitRaw = param('limit');
      const offsetRaw = param('offset');
      const query = String(param('q') || '').trim();
      if (query.length > 200) {
        throw new HttpError(400, '搜索词过长（上限 200 字）', 'output_query_too_long');
      }
      if (limitRaw != null && !/^\d+$/.test(limitRaw)) {
        throw new HttpError(400, 'limit 必须是非负整数', 'output_limit_invalid');
      }
      if (offsetRaw != null && !/^\d+$/.test(offsetRaw)) {
        throw new HttpError(400, 'offset 必须是非负整数', 'output_offset_invalid');
      }
      if (limitRaw == null && offsetRaw == null && !query) {
        sendJson(res, 200, {
          id: stepId,
          output: combined,
          length: combined.length,
          totalLength,
          truncated: truncatedFlag,
          spilled,
          spillTruncated: spill.truncated === true,
          outputLimit: outputLimitInfo,
        });
        return true;
      }
      const limit = limitRaw != null ? Math.min(20_000, Math.max(1, Number(limitRaw))) : 6_000;
      let matches = [];
      let matchCount = 0;
      let matchesTruncated = false;
      if (query) {
        const lower = combined.toLowerCase();
        const needle = query.toLowerCase();
        let from = 0;
        while (from < lower.length) {
          const at = lower.indexOf(needle, from);
          if (at < 0) break;
          matchCount += 1;
          if (matches.length < 50) {
            matches.push({
              offset: at,
              preview: redactBoundedText(
                combined.slice(Math.max(0, at - 60), at + Math.max(60, needle.length + 60)),
                200,
              ),
            });
          } else {
            matchesTruncated = true;
            break;
          }
          from = at + Math.max(1, needle.length);
        }
      }
      const fallbackOffset = query && matches.length ? Math.max(0, matches[0].offset - 200) : 0;
      const offset =
        offsetRaw != null ? Math.max(0, Math.min(totalLength, Number(offsetRaw))) : fallbackOffset;
      const page = combined.slice(offset, offset + limit);
      const nextOffset = offset + page.length < totalLength ? offset + page.length : null;
      sendJson(res, 200, {
        id: stepId,
        output: page,
        length: page.length,
        totalLength,
        pageOffset: offset,
        pageLimit: limit,
        hasMore: nextOffset != null,
        nextOffset,
        truncated: truncatedFlag,
        spilled,
        spillTruncated: spill.truncated === true,
        outputLimit: outputLimitInfo,
        query,
        ...(query ? { matches, matchCount, matchesTruncated } : {}),
      });
      return true;
    }

    // 材料原文件（C03-3）：只服务这次运行登记过的对象，不能变成任意文件读取。
    const materialRawMatch = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/materials\/(M\d{1,2})\/raw$/.exec(
      pathname,
    );
    if (materialRawMatch && method === 'GET') {
      const runId = materialRawMatch[1];
      const materialId = materialRawMatch[2];
      const run = readSanitizedRun(core.store, runId);
      if (!run) throw new HttpError(404, '找不到这次运行', 'run_missing');
      const item = (Array.isArray(run.materials) ? run.materials : []).find(
        (entry) => entry.id === materialId,
      );
      if (!item) throw new HttpError(404, '找不到这份材料', 'material_missing');
      // 材料里存的是相对本次运行 cwd 的路径；从登记到预览之间文件还可能被换成
      // 符号链接。直接 stat 会落到服务进程的 cwd 上，所以必须重新解析并复核归属。
      const resolved = resolveMaterialFile(item, { cwd: run.cwd });
      if (!resolved.ok) {
        throw resolved.code === 'outside'
          ? new HttpError(403, resolved.reason, 'material_forbidden')
          : new HttpError(404, resolved.reason, 'material_missing');
      }
      if (resolved.size > 64 * 1024 * 1024) {
        throw new HttpError(413, '材料文件超过 64 MB，界面上不预览', 'material_too_large');
      }
      const type =
        typeof item.mediaType === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(item.mediaType)
          ? item.mediaType
          : 'application/octet-stream';
      const rawName = path
        .basename(String(item.name || item.path || `material-${materialId}`))
        .replace(/[^\x20-\x7e]/g, '_')
        .replace(/["\\]/g, '_');
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': type,
        'Content-Length': resolved.size,
        'Cache-Control': 'no-store',
        // 原文件可能是客户端影响的 HTML/SVG：浏览器只下载、不内联渲染；
        // CSP 再叠加 sandbox，即使被直接打开也不能执行脚本或读取同源内容。
        'Content-Disposition': `attachment; filename="${rawName || `material-${materialId}`}"`,
        'Content-Security-Policy':
          "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; media-src 'self'",
      });
      streamFileToResponse(res, resolved.real);
      return true;
    }

    const materialMatch = /^\/api\/runs\/(run_[A-Za-z0-9_-]{4,40})\/materials\/(M\d{1,2})\/text$/.exec(
      pathname,
    );
    if (materialMatch && method === 'GET') {
      const [, materialRunId, materialId] = materialMatch;
      const materialRun = readSanitizedRun(core.store, materialRunId);
      if (!materialRun) throw new HttpError(404, '找不到这次运行', 'run_missing');
      const material = (Array.isArray(materialRun.materials) ? materialRun.materials : []).find(
        (item) => item.id === materialId,
      );
      if (!material) throw new HttpError(404, '这次运行没有这份材料', 'material_missing');
      const result = readMaterialText(material, { cwd: materialRun.cwd, maxChars: 20_000 });
      // 材料对象也要过落盘白名单再回显：篡改记录的 reasonCode/path 等字段
      // 不能借这个只读路由把原文带出来。
      const safeMaterial = sanitizeMaterials([material])?.[0] || null;
      // 没有正文不是 404：它是材料的一个状态（图片、空解析、文件已不在），
      // 界面要照着 reason 说明，而不是显示一个「请求失败」。
      sendJson(res, 200, {
        material: safeMaterial,
        text: redactBoundedText(result.text, 20_000),
        truncated: result.truncated,
        path: redactBoundedText(result.path, 400),
        reason: redactBoundedText(result.reason, 300),
      });
      return true;
    }

    const artifactMatch = /^\/api\/artifacts\/(art_[a-f0-9]{16})(\/preview|\/download)?$/.exec(pathname);
    if (artifactMatch && method === 'GET') {
      const artifactId = artifactMatch[1];
      // 下载原件：预览只读前 2 MB，全文从这里取。流式发送，不把整份文件
      // 读进内存；边界检查与预览共用同一套（授权根 / 链接 / inode）。
      if (artifactMatch[2] === '/download') {
        try {
          const { artifact, file, size } = await core.artifacts.artifactFile(artifactId);
          const name = path
            .basename(String(artifact?.name || artifact?.path || 'artifact'))
            .replace(/[\r\n"\\]/g, '_');
          const encoded = encodeURIComponent(name).replace(
            /['()*]/g,
            (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
          );
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(size),
            'Content-Disposition': `attachment; filename="artifact"; filename*=UTF-8''${encoded}`,
            'Cache-Control': 'no-store',
          });
          streamFileToResponse(res, file);
        } catch (error) {
          throw asHttpError(error);
        }
        return true;
      }
      if (artifactMatch[2]) {
        try {
          // 只传用户真正给了的参数：`get()` 在没有该参数时返回 null，
          // 而 Number(null) === 0 会被夹成最小页长 200，悄悄改变默认值。
          const offset = url.searchParams.get('offset');
          const limit = url.searchParams.get('limit');
          const page = await core.artifacts.preview(artifactId, {
            ...(offset == null ? {} : { offset }),
            // 上限由产物层再夹一次：路由这一层不做「信任客户端」的假设。
            ...(limit == null ? {} : { limit }),
          });
          sendJson(res, 200, page);
        } catch (error) {
          throw asHttpError(error);
        }
        return true;
      }
      const artifact = core.artifacts.get(artifactId);
      if (!artifact) throw new HttpError(404, '找不到这个产物', 'artifact_not_found');
      sendJson(res, 200, { artifact });
      return true;
    }

    return false;
  };
}
