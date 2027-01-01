/**
 * C3 角色标签白名单（本地编排角色，不是多用户权限体系）。
 * 新枚举：maker/checker/verifier/synthesizer/lead/merger/member；
 * 旧值 worker/planner/synthesis 继续兼容读取，不反写历史记录。
 */
export const STEP_ROLES = Object.freeze([
  'maker',
  'checker',
  'verifier',
  'synthesizer',
  'lead',
  'merger',
  'member',
]);
export const LEGACY_STEP_ROLES = Object.freeze(['worker', 'planner', 'synthesis']);
const ROLE_SET = new Set([...STEP_ROLES, ...LEGACY_STEP_ROLES]);

export function isKnownStepRole(raw) {
  return ROLE_SET.has(
    String(raw || '')
      .trim()
      .toLowerCase(),
  );
}

export function sanitizeStepRole(raw, fallback = 'member') {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase().slice(0, 20) : '';
  return ROLE_SET.has(value) ? value : fallback;
}

export function normalizeReviewerRole(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return value === 'verifier' || value === 'checker' ? value : '';
}
