/**
 * Harness 版本兼容状态（P1-5）。
 *
 * 只基于已有事实说话，不编造「已验证版本表」：
 * - 能力画像版本与当前探测版本不一致 → `changed`（沿用 profileIsStale 的判定口径）；
 * - 画像版本与当前版本一致且本机运行时自检真实通过 → `verified`；
 * - 有本地探测版本但未做运行时自检（或画像一致但只做过 --help 探测）→ `local`；
 * - 既没有版本号也没有画像依据 → `unknown`。
 */

export const COMPATIBILITY_CODES = Object.freeze({
  VERIFIED: 'verified',
  CHANGED: 'changed',
  LOCAL: 'local',
  UNKNOWN: 'unknown',
});

export function compatibilityStatus({ version = '', profile = null } = {}) {
  const current = String(version || '')
    .trim()
    .slice(0, 80);
  const configured = String(profile?.version || '')
    .trim()
    .slice(0, 80);
  const runtimeStatus = typeof profile?.runtime?.status === 'string' ? profile.runtime.status : '';
  const stale = Boolean(configured && current && configured !== current);

  if (stale) {
    return {
      code: COMPATIBILITY_CODES.CHANGED,
      stale: true,
      currentVersion: current,
      profileVersion: configured,
      runtimeStatus,
    };
  }
  if (!current) {
    return {
      code: COMPATIBILITY_CODES.UNKNOWN,
      stale: false,
      currentVersion: '',
      profileVersion: configured,
      runtimeStatus,
    };
  }
  if (configured && runtimeStatus === 'verified') {
    return {
      code: COMPATIBILITY_CODES.VERIFIED,
      stale: false,
      currentVersion: current,
      profileVersion: configured,
      runtimeStatus,
    };
  }
  return {
    code: COMPATIBILITY_CODES.LOCAL,
    stale: false,
    currentVersion: current,
    profileVersion: configured,
    runtimeStatus,
  };
}
