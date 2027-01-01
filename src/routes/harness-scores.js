/**
 * Harness 实证评分路由（批次 1，只读）。
 *
 * - GET /api/harness-scores?projectId=&days=&from=&to=&bucket=&role=&mode=&harnessId=&includeTrials=0&source=auto|derived|aggregate
 * - GET /api/harness-scores/calibration?projectId=&days=&from=&to=&bucket=&role=&mode=&harnessId=&source=...
 * - GET /api/harness-scores/:harnessId/explain?bucket=&role=&days=...
 *
 * 复用服务端令牌/Host/Origin 校验；参数校验与 CLI 共用服务层。响应只含
 * harnessId、桶键、计数、比例、时长、CI 与错误码，不含任何正文/路径。
 */

import { HttpError } from '../security.js';
import { sendJson } from '../http/response.js';
import { sanitizeHarnessId } from '../harness-score/policy.js';
import {
  calibrationForCore,
  explainForCore,
  scorecardForCore,
  validateScoreQuery,
} from '../harness-score/service.js';

const EXPLAIN_PATH = /^\/api\/harness-scores\/([A-Za-z0-9_.-]{1,40})\/explain$/;
const CALIBRATION_PATH = '/api/harness-scores/calibration';
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_READS = 120;

export function createHarnessScoresRoutes({ core }) {
  const readBuckets = new Map();
  function checkReadRate(req) {
    const key = req.socket?.remoteAddress || 'local';
    const now = Date.now();
    if (readBuckets.size > 64) {
      for (const [bucketKey, times] of readBuckets) {
        if (!times.length || now - times[times.length - 1] >= RATE_WINDOW_MS) readBuckets.delete(bucketKey);
      }
    }
    const bucket = (readBuckets.get(key) || []).filter((time) => now - time < RATE_WINDOW_MS);
    if (bucket.length >= RATE_MAX_READS) {
      throw new HttpError(429, '请求过于频繁，请稍后再试', 'rate_limited');
    }
    bucket.push(now);
    readBuckets.set(key, bucket);
  }

  return async function handleHarnessScores(req, res, { url, pathname, method }) {
    if (method === 'GET' && pathname === CALIBRATION_PATH) {
      checkReadRate(req);
      const validated = validateScoreQuery(url.searchParams);
      if (!validated.ok) throw new HttpError(400, validated.message, validated.code);
      const calibration = calibrationForCore(core, validated.query);
      sendJson(res, 200, { calibration });
      return true;
    }
    if (method === 'GET' && pathname === '/api/harness-scores') {
      const validated = validateScoreQuery(url.searchParams);
      if (!validated.ok) throw new HttpError(400, validated.message, validated.code);
      const scores = scorecardForCore(core, validated.query);
      sendJson(res, 200, { scores });
      return true;
    }
    if (method === 'GET') {
      const match = EXPLAIN_PATH.exec(pathname);
      if (match) {
        const harnessId = sanitizeHarnessId(match[1]);
        if (!harnessId || harnessId !== match[1]) {
          throw new HttpError(400, 'harnessId 不合法', 'score_harness_invalid');
        }
        const validated = validateScoreQuery(url.searchParams);
        if (!validated.ok) throw new HttpError(400, validated.message, validated.code);
        const explain = explainForCore(core, harnessId, validated.query);
        sendJson(res, 200, { explain });
        return true;
      }
    }
    return false;
  };
}
