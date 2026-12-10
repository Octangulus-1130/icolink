/**
 * 错误归一化。
 *
 * 产物层的错误自带 HTTP 语义（403/404/400），但 `ArtifactError` 不是
 * `HttpError`。不转换的话，一次「文件已不在」会变成 500「服务内部错误」，
 * 真正的原因（被删了 / 不在授权范围）被吞掉。
 */

import { HttpError } from '../security.js';

export function asHttpError(error) {
  if (error?.name === 'ArtifactError') {
    return new HttpError(error.status || 400, error.message, error.code || 'artifact_error');
  }
  return error;
}
