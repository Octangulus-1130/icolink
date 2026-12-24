/**
 * 上传路由（Batch 2 第九组）。
 *
 * 落点由服务端按工作区白名单决定，客户端不能指定目录；上传不接受「完全
 * 访问」这种 run 级授权。错误码逐个映射成 4xx/5xx，登记产物失败不让上传失败。
 */

import { HttpError, authorizeCwd } from '../security.js';
import { MAX_UPLOAD_BYTES, handleUpload } from '../uploads.js';
import { ocrProbeSummary } from '../ocr.js';
import { sendJson } from '../http/response.js';

export function createUploadRoutes({ core }) {
  return async function handleUploads(req, res, { pathname, method }) {
    if (pathname === '/api/upload' && method === 'POST') {
      // 落点必须由服务端按工作区白名单决定，不能让客户端指定任意目录：
      // 这是整个应用里唯一「外部内容直接写盘」的入口。
      // 注意：上传不接受「完全访问」授权。它是运行之外的独立动作，没有
      // 「这一次任务」的上下文；把单次授权借给附件落盘等于绕过授权记录。
      const roots = core.config.settings.workspaceRoots;
      const uploadStartedAt = Date.now();
      const result = await handleUpload(req, {
        // 返回 { real, root }：uploads 落盘前要用 root 再核对一次归属，
        // 而不是只信「刚才有人校验过」。
        // 附件只落在工作区内；完全访问是 run 级授权，不对上传生效。
        resolveCwd: (value) => authorizeCwd(value || roots[0] || process.cwd(), roots),
      }).catch((error) => {
        const code = error?.code;
        // 只记原因和耗时：日志经常被贴进 issue，文件名和内容都不该出现在这里。
        console.warn(`[icolink] 上传失败 ${code || 'unknown'} · ${Date.now() - uploadStartedAt}ms`);
        if (code === 'too_large') {
          throw new HttpError(
            413,
            `附件总量超过上限（${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB）`,
            'upload_too_large',
          );
        }
        if (code === 'bad_content_type') {
          throw new HttpError(415, '上传格式不正确', 'upload_bad_type');
        }
        if (code === 'no_files') {
          throw new HttpError(400, '没有收到任何文件', 'upload_empty');
        }
        if (code === 'unsafe_upload_path') {
          // 上传目录里出现了符号链接 / Junction，或者 realpath 跑出了工作区。
          // 这是必须让用户知道的拒绝，不能降级成「悄悄跳过」。
          throw new HttpError(403, '上传目录包含链接或不在工作区内，已拒绝写入', 'upload_unsafe_path');
        }
        if (code === 'upload_dir_unsafe') {
          // 整个目录在这一批的写入过程中被换掉：中止整批，而不是逐条跳过
          // 之后返回一个「201 + 空列表」。
          throw new HttpError(403, '上传目录在写入过程中被替换为链接，已中止这次上传', code);
        }
        if (code === 'upload_target_invalid') {
          throw new HttpError(403, '无法确定上传落点：工作目录不可用', 'upload_target_invalid');
        }
        if (code === 'upload_quota_exceeded') {
          // 507：这不是请求有错，是工作区里的上传目录装满了。清理旧批次后可重试。
          throw new HttpError(507, error.message, code);
        }
        if (code === 'upload_aborted') {
          throw new HttpError(400, '客户端在传完之前断开了', 'upload_aborted');
        }
        if (code === 'upload_busy') {
          // 队列满或排队超时：429 让客户端知道「过一会儿再来」，而不是当成请求有错。
          throw new HttpError(429, error.message, 'upload_busy');
        }
        if (
          code === 'upload_idle_timeout' ||
          code === 'upload_total_timeout' ||
          code === 'upload_stream_error'
        ) {
          throw new HttpError(408, error.message, code);
        }
        if (typeof code === 'string' && code.startsWith('multipart_')) {
          throw new HttpError(400, error.message, code);
        }
        throw error;
      });
      // 登记到产物索引（P-304）：附件在响应里只是一段 JSON，刷新页面就没了；
      // 登记之后它才有可查询的类型、大小、哈希与预览入口。
      // 登记失败不能让上传变成失败——文件已经落盘，丢的是元数据而不是文件。
      if (core.artifacts) {
        try {
          result.files = await core.artifacts.registerUploads(result.files);
        } catch (error) {
          console.warn(`[icolink] 附件元数据没有登记：${error?.message || error}`);
        }
      }
      // P2-3：上传处提示本机 OCR 引擎是否可用与安装指引（不自动下载安装）。
      result.ocr = ocrProbeSummary();
      console.log(
        `[icolink] 收到附件 ${result.files.length} 个 · ${result.dir} · ${Date.now() - uploadStartedAt}ms`,
      );
      sendJson(res, 201, result);
      return true;
    }

    return false;
  };
}
