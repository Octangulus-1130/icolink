/**
 * Harness 实证评分路由（批次 1，只读）。
 *
 * - GET /api/harness-scores?projectId=&days=&from=&to=&bucket=&role=&mode=&harnessId=&includeTrials=0&source=auto|derived|aggregate
 * - GET /api/harness-scores/:harnessId/explain?bucket=&role=&days=...
 *
 * 复用服务端令牌/Host/Origin 校验；参数校验与 CLI 共用服务层。响应只含
 * harnessId、桶键、计数、比例、时长、CI 与错误码，不含任何正文/路径。
 */

import { HttpError } from '../security.js';
import { sendJson } from '../http/response.js';
import { sanitizeHarnessId } from '../harness-score/policy.js';
import { explainForCore, scorecardForCore, validateScoreQuery } from '../harness-score/service.js';

const EXPLAIN_PATH = /^\/api\/harness-scores\/([A-Za-z0-9_.-]{1,40})\/explain$/;

export function createHarnessScoresRoutes({ core }) {
  return async function handleHarnessScores(req, res, { url, pathname, method }) {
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
