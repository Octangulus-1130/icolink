/**
 * 环境体检只读接口（P2-1 批次 3）。
 *
 * GUI 的「环境体检」面板复用 `collectDoctor`：数据目录/配置/备份/事务/磁盘/
 * Harness 凭据来源/版本兼容/模型说明/安全边界/最近失败摘要。
 * 只读：不修改配置、不发起任何真实模型调用；仅按现有探测结果汇总本地事实。
 */

import path from 'node:path';
import { APP_VERSION } from '../appinfo.js';
import { collectDoctor, collectRecentFailures } from '../doctor.js';
import { sendJson } from '../http/response.js';
import { baselineSummary } from '../safety-baseline.js';
import { HOME_DATA_DIR } from '../util.js';

function pickField(value, max) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function pickAuthMode(harness) {
  const rawMode = harness?.authMode || harness?.auth?.mode || 'none';
  return ['login', 'env', 'none'].includes(rawMode) ? rawMode : 'none';
}

function pickRuntime(harness) {
  const runtime = harness?.capabilitySummary?.runtime;
  return runtime && typeof runtime === 'object' ? { status: runtime.status || '' } : null;
}

function pickCompat(harness) {
  const compat = harness?.compatibility;
  return compat && typeof compat === 'object' ? compat : null;
}

function publicDoctorHarness(harness) {
  const authMode = pickAuthMode(harness);
  return {
    id: pickField(harness?.id, 40),
    name: pickField(harness?.name, 80),
    detected: harness?.detected === true,
    version: pickField(harness?.version, 80),
    model: pickField(harness?.model, 80),
    authMode,
    authStatus: harness?.authStatus || 'none',
    authSource: harness?.authSource || '',
    loginAvailable: authMode === 'login' && Boolean(harness?.loginAvailable || harness?.resolvedCommand),
    compatibility: pickCompat(harness),
    capabilitySummary: { runtime: pickRuntime(harness) },
  };
}

export function createDoctorRoutes({ core }) {
  return async function handleDoctor(req, res, { pathname, method }) {
    if (pathname === '/api/doctor' && method === 'GET') {
      const settings = core.config?.settings || {};
      let harnesses = [];
      try {
        harnesses = (await core.config.listHarnessesAsync()).map(publicDoctorHarness);
      } catch {
        harnesses = [];
      }
      let recentFailures = [];
      try {
        const history =
          typeof core.store?.historyRuns === 'function'
            ? core.store.historyRuns()
            : { runs: core.store?.list?.(40) || [] };
        recentFailures = collectRecentFailures(history?.runs || []);
      } catch {
        recentFailures = [];
      }
      const sessionsFile =
        typeof core.store?.file === 'string' && core.store.file
          ? core.store.file
          : path.join(HOME_DATA_DIR, 'sessions.json');
      const dataDir = path.dirname(sessionsFile);
      const auditStatus = core.audit?.status?.() || null;
      const report = await collectDoctor({
        dataDir,
        version: APP_VERSION,
        harnesses,
        audit: auditStatus
          ? { writable: auditStatus.writable !== false, lastError: auditStatus.lastError || '' }
          : null,
        settings,
        recentFailures,
        writeProbe: false,
      });
      sendJson(res, 200, {
        ...report,
        boundary: baselineSummary(settings),
        readOnly: true,
      });
      return true;
    }
    return false;
  };
}
