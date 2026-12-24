/**
 * 诊断包与日志清空路由（P2-4）。
 *
 * 诊断包只在本机按需生成：GET /api/diagnostics（?download=1 带附件头）；
 * POST /api/logs/clear 只删除数据目录 logs/ 下 icolink 自己的滚动日志文件。
 * 令牌、Host/Origin 校验仍由 server.handle 统一完成。
 */

import path from 'node:path';
import { SECURITY_HEADERS } from '../security.js';
import { sendJson } from '../http/response.js';
import { APP_VERSION } from '../appinfo.js';
import { HOME_DATA_DIR } from '../util.js';
import { clearAppLogs } from '../app-log.js';
import { buildDiagnosticsBundle } from '../diagnostics.js';

function dataDirOf(core) {
  const indexFile = core?.store?.storage?.indexFile;
  if (typeof indexFile === 'string' && indexFile) return path.dirname(indexFile);
  const sessionFile = core?.store?.file;
  if (typeof sessionFile === 'string' && sessionFile) return path.dirname(sessionFile);
  return HOME_DATA_DIR;
}

function safeFilenameVersion(version) {
  const clean = String(version || APP_VERSION || 'unknown')
    .replace(/[^A-Za-z0-9_.-]/g, '_')
    .slice(0, 40);
  return clean || 'unknown';
}

export function createDiagnosticsRoutes({ core, appRuntime }) {
  return async function handleDiagnostics(req, res, { url, pathname, method }) {
    if (pathname === '/api/diagnostics' && method === 'GET') {
      const dataDir = dataDirOf(core);
      const bundle = buildDiagnosticsBundle({
        core,
        appRuntime,
        logger: core.appLog || null,
        dataDir,
      });
      const body = Buffer.from(JSON.stringify(bundle, null, 2), 'utf8');
      const headers = {
        ...SECURITY_HEADERS,
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
      };
      if (url.searchParams.get('download') === '1') {
        headers['Content-Disposition'] =
          `attachment; filename="icolink-diagnostics-${safeFilenameVersion(appRuntime?.version)}.json"`;
      }
      core.appLog?.log?.('info', 'diagnostics', '诊断包已导出（本地生成，未上传）');
      res.writeHead(200, headers);
      res.end(body);
      return true;
    }
    if (pathname === '/api/logs/clear' && method === 'POST') {
      const dataDir = dataDirOf(core);
      const result = core.appLog?.clear?.() || { cleared: true, removed: clearAppLogs(dataDir) };
      sendJson(res, 200, { cleared: result.cleared !== false, removed: Number(result.removed) || 0 });
      return true;
    }
    return false;
  };
}
