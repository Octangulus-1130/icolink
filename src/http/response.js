/**
 * HTTP 响应的统一出口。
 *
 * 所有 JSON 响应都从这里写出：安全头、Content-Length 与序列化只有一份实现，
 * 路由拆分后也不会出现某个端点漏掉安全头的情况。
 */

import { SECURITY_HEADERS } from '../security.js';
import { describeBundle } from '../export.js';

export function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    ...(extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {}),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

export function sendEmpty(res, status) {
  res.writeHead(status, SECURITY_HEADERS);
  res.end();
}

/** 导出完成后的统一回执：路径、字节数与可读摘要。 */
export function sendExport(res, { path: file, bytes }, manifest) {
  sendJson(res, 201, {
    path: file,
    bytes,
    summary: describeBundle(manifest),
    manifest,
  });
}
