import { clampInt, redact } from '../util.js';

const DRAFT_ID_RE = /^drf_[a-z0-9]{8,16}$/;
const CONFIRMED_BY_RE = /^(local-user|automation:(?:trg_|aut_)[a-z0-9]{8,16})$/;

/** Phase 1：草稿关联 / 确认溯源 / 运行来源（新旧记录共用；旧记录缺省按 user/旧值）。 */
/* eslint-disable complexity -- 运行谱系字段按白名单逐项清洗并截断。 */
export function sanitizeRunLineage(raw, { legacyGraphVersion = null } = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const clean = (value, max) => (typeof value === 'string' ? redact(value).slice(0, max) : '');
  const draftId = DRAFT_ID_RE.test(String(source.draftId || '')) ? source.draftId : null;
  const draftRevNum = Number(source.draftRevision);
  const draftRevision =
    Number.isInteger(draftRevNum) && draftRevNum >= 1 && draftRevNum <= 9999 ? draftRevNum : null;
  const confirmedBy =
    CONFIRMED_BY_RE.test(String(source.confirmedBy || '')) && String(source.confirmedBy).length <= 80
      ? source.confirmedBy
      : null;
  let confirmedAt = null;
  if (typeof source.confirmedAt === 'string' && source.confirmedAt.length <= 40) {
    const ms = Date.parse(source.confirmedAt);
    if (Number.isFinite(ms)) confirmedAt = source.confirmedAt;
  }
  const confirmedHash = /^[a-f0-9]{64}$/.test(String(source.confirmedHash || ''))
    ? source.confirmedHash
    : null;
  const gv = Number(source.graphVersion);
  const graphVersion =
    Number.isInteger(gv) && gv >= 1 && gv <= 99
      ? gv
      : source.graphVersion === undefined || source.graphVersion === null
        ? legacyGraphVersion
        : 1;
  const originRaw = source.origin && typeof source.origin === 'object' ? source.origin : null;
  let origin = { kind: 'user' };
  if (originRaw && ['user', 'automation', 'legacy', 'rerun'].includes(originRaw.kind)) {
    origin = { kind: originRaw.kind };
    if (originRaw.kind === 'automation') {
      if (/^(trg_|aut_)[a-z0-9]{8,16}$/.test(String(originRaw.automationId || ''))) {
        origin.automationId = originRaw.automationId;
      }
      const name = clean(originRaw.automationName, 60);
      if (name) origin.automationName = name;
      const triggerId = clean(originRaw.triggerId, 40);
      if (triggerId) origin.triggerId = triggerId;
      if (
        ['manual', 'schedule', 'file', 'webhook', 'mcp', 'runComplete', 'github'].includes(
          originRaw.triggerType,
        )
      ) {
        origin.triggerType = originRaw.triggerType;
      }
      const eventId = clean(originRaw.eventId, 80);
      if (eventId) origin.eventId = eventId;
      const eventSummary = clean(originRaw.eventSummary, 120);
      if (eventSummary) origin.eventSummary = eventSummary;
      const depth = Number(originRaw.chainDepth);
      if (Number.isInteger(depth) && depth >= 1 && depth <= 3) origin.chainDepth = depth;
    }
    if (
      originRaw.kind === 'legacy' &&
      ['broadcast', 'relay', 'roundtable', 'lead', 'discuss'].includes(originRaw.legacyMode)
    ) {
      origin.legacyMode = originRaw.legacyMode;
    }
  }
  let automation = null;
  if (source.automation && typeof source.automation === 'object' && !Array.isArray(source.automation)) {
    automation = {
      id: clean(source.automation.id, 40),
      workflowId: clean(source.automation.workflowId, 40),
      workflowVersion: clampInt(source.automation.workflowVersion, 1, 9999, 1),
      workflowFingerprint: clean(source.automation.workflowFingerprint, 64),
      firedAt: clean(source.automation.firedAt, 40),
      reasonCode: clean(source.automation.reasonCode, 64),
    };
  }
  return {
    draftId,
    draftRevision,
    confirmedBy,
    confirmedAt,
    confirmedHash,
    graphVersion,
    origin,
    ...(automation ? { automation } : {}),
  };
}
