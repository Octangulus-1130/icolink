/**
 * 批次 5：协作模式输入契约（接力分工 relaySegments / 圆桌角色 roundtableRoles）。
 *
 * 只做与参与者名单相关的输入校验、脱敏与有界收敛；没有这两个字段时返回空数组，
 * 旧请求完全走原路径。校验失败统一抛 HttpError(400, 文案, 稳定错误码)，路由层
 * 与 error-i18n 都按错误码给用户提示。
 */

import { HttpError } from './security.js';
import { redactBoundedText } from './redact-value.js';

export const RELAY_SEGMENT_LIMITS = Object.freeze({
  maxSegments: 8,
  role: 40,
  objective: 500,
  deliverable: 400,
  boundaries: 400,
  handoffContract: 400,
});

export const ROUNDTABLE_ROLE_LIMITS = Object.freeze({
  maxRoles: 8,
  role: 40,
  stance: 200,
  focus: 300,
});

const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** 单行化控制字符 + 脱敏 + 截断。 */
function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  const normalized = value.replace(/\r\n?/g, '\n').replace(CONTROL_RE, ' ');
  return redactBoundedText(normalized, max).trim();
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 校验并归一接力分工槽位。
 *
 * - harnessId 可省略（留给编排层按能力画像/评分卡自动分配）；
 * - 显式给出时必须在本次有效参与者名单里；
 * - objective 必填，其余文本有界脱敏。
 */
export function sanitizeRelaySegments(raw, participantIds = []) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new HttpError(400, 'relaySegments 必须是数组', 'relay_segments_invalid');
  }
  if (!raw.length) return [];
  if (raw.length > RELAY_SEGMENT_LIMITS.maxSegments) {
    throw new HttpError(
      400,
      `接力分工最多 ${RELAY_SEGMENT_LIMITS.maxSegments} 个槽位，这次给了 ${raw.length} 个`,
      'relay_segments_too_many',
    );
  }
  const roster = new Set(
    (Array.isArray(participantIds) ? participantIds : []).filter((id) => typeof id === 'string' && id),
  );
  const out = [];
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index];
    if (!isPlainObject(item)) {
      throw new HttpError(400, `第 ${index + 1} 个接力槽位必须是对象`, 'relay_segments_invalid');
    }
    const objective = cleanText(item.objective, RELAY_SEGMENT_LIMITS.objective);
    if (!objective) {
      throw new HttpError(400, `第 ${index + 1} 个接力槽位缺少目标 objective`, 'relay_segments_invalid');
    }
    let harnessId = '';
    if (item.harnessId !== undefined && item.harnessId !== null && item.harnessId !== '') {
      if (typeof item.harnessId !== 'string' || !item.harnessId.trim()) {
        throw new HttpError(
          400,
          `第 ${index + 1} 个接力槽位的 harnessId 不合法`,
          'relay_segment_harness_invalid',
        );
      }
      harnessId = item.harnessId.trim().slice(0, 40);
      if (!roster.has(harnessId)) {
        throw new HttpError(
          400,
          `第 ${index + 1} 个接力槽位的执行者不在本次参与者名单里：${harnessId}`,
          'relay_segment_harness_invalid',
        );
      }
    }
    out.push({
      harnessId,
      role: cleanText(item.role, RELAY_SEGMENT_LIMITS.role),
      objective,
      deliverable: cleanText(item.deliverable, RELAY_SEGMENT_LIMITS.deliverable),
      boundaries: cleanText(item.boundaries, RELAY_SEGMENT_LIMITS.boundaries),
      handoffContract: cleanText(item.handoffContract, RELAY_SEGMENT_LIMITS.handoffContract),
    });
  }
  return out;
}

/**
 * 校验并归一圆桌角色化评审配置。
 *
 * - harnessId 必填且必须在参与者名单里；
 * - 同一个 harnessId 重复出现时只保留第一条；
 * - role/stance/focus 有界脱敏。
 */
export function sanitizeRoundtableRoles(raw, participantIds = []) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new HttpError(400, 'roundtableRoles 必须是数组', 'roundtable_roles_invalid');
  }
  if (!raw.length) return [];
  if (raw.length > ROUNDTABLE_ROLE_LIMITS.maxRoles) {
    throw new HttpError(
      400,
      `圆桌角色最多 ${ROUNDTABLE_ROLE_LIMITS.maxRoles} 项，这次给了 ${raw.length} 项`,
      'roundtable_roles_too_many',
    );
  }
  const roster = new Set(
    (Array.isArray(participantIds) ? participantIds : []).filter((id) => typeof id === 'string' && id),
  );
  const seen = new Set();
  const out = [];
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index];
    if (!isPlainObject(item)) {
      throw new HttpError(400, `第 ${index + 1} 项圆桌角色必须是对象`, 'roundtable_roles_invalid');
    }
    if (typeof item.harnessId !== 'string' || !item.harnessId.trim()) {
      throw new HttpError(400, `第 ${index + 1} 项圆桌角色缺少 harnessId`, 'roundtable_roles_invalid');
    }
    const harnessId = item.harnessId.trim().slice(0, 40);
    if (!roster.has(harnessId)) {
      throw new HttpError(
        400,
        `第 ${index + 1} 项圆桌角色的执行者不在本次参与者名单里：${harnessId}`,
        'roundtable_role_harness_invalid',
      );
    }
    if (seen.has(harnessId)) continue;
    seen.add(harnessId);
    out.push({
      harnessId,
      role: cleanText(item.role, ROUNDTABLE_ROLE_LIMITS.role),
      stance: cleanText(item.stance, ROUNDTABLE_ROLE_LIMITS.stance),
      focus: cleanText(item.focus, ROUNDTABLE_ROLE_LIMITS.focus),
    });
  }
  return out;
}

/** 落盘读取时的宽松清洗：跳过坏条目，绝不抛错。旧记录没有字段时返回空数组。 */
export function sanitizeStoredRelaySegments(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, RELAY_SEGMENT_LIMITS.maxSegments)) {
    if (!isPlainObject(item)) continue;
    const objective = cleanText(item.objective, RELAY_SEGMENT_LIMITS.objective);
    if (!objective) continue;
    const harnessId =
      typeof item.harnessId === 'string' && item.harnessId.trim() ? cleanText(item.harnessId, 40) : '';
    const reasons = Array.isArray(item.assignmentReasons)
      ? item.assignmentReasons
          .filter((reason) => typeof reason === 'string')
          .slice(0, 4)
          .map((reason) => cleanText(reason, 160))
      : [];
    out.push({
      ...(harnessId ? { harnessId } : {}),
      role: cleanText(item.role, RELAY_SEGMENT_LIMITS.role),
      objective,
      deliverable: cleanText(item.deliverable, RELAY_SEGMENT_LIMITS.deliverable),
      boundaries: cleanText(item.boundaries, RELAY_SEGMENT_LIMITS.boundaries),
      handoffContract: cleanText(item.handoffContract, RELAY_SEGMENT_LIMITS.handoffContract),
      ...(item.autoAssigned === true ? { autoAssigned: true } : {}),
      ...(reasons.length ? { assignmentReasons: reasons } : {}),
    });
  }
  return out;
}

export function sanitizeStoredRoundtableRoles(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw.slice(0, ROUNDTABLE_ROLE_LIMITS.maxRoles)) {
    if (!isPlainObject(item)) continue;
    if (typeof item.harnessId !== 'string' || !item.harnessId.trim()) continue;
    const harnessId = cleanText(item.harnessId, 40);
    if (!harnessId || seen.has(harnessId)) continue;
    seen.add(harnessId);
    out.push({
      harnessId,
      role: cleanText(item.role, ROUNDTABLE_ROLE_LIMITS.role),
      stance: cleanText(item.stance, ROUNDTABLE_ROLE_LIMITS.stance),
      focus: cleanText(item.focus, ROUNDTABLE_ROLE_LIMITS.focus),
    });
  }
  return out;
}

/** 步骤上的圆桌角色快照清洗（旧步骤没有该字段时不调用）。 */
export function sanitizeRoundtableRoleSpec(raw) {
  if (!isPlainObject(raw)) return null;
  const role = cleanText(raw.role, ROUNDTABLE_ROLE_LIMITS.role);
  const stance = cleanText(raw.stance, ROUNDTABLE_ROLE_LIMITS.stance);
  const focus = cleanText(raw.focus, ROUNDTABLE_ROLE_LIMITS.focus);
  if (!role && !stance && !focus) return null;
  return { role, stance, focus };
}

const FINDING_KINDS = new Set(['claim', 'risk', 'evidence', 'review_finding']);

/** 步骤上的结构化 roleFindings 清洗：最多 5 条，每条文本 ≤200。 */
export function sanitizeRoleFindings(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, 5)) {
    if (!isPlainObject(item)) continue;
    const kind = FINDING_KINDS.has(item.kind) ? item.kind : 'claim';
    const text = cleanText(item.text, 200);
    if (!text) continue;
    out.push({ kind, text });
  }
  return out;
}

export function sanitizeRoleVote(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return ['agree', 'disagree', 'abstain', 'unknown'].includes(value) ? value : '';
}
