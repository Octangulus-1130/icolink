/**
 * Harness 兼容矩阵（阶段 4B）。
 *
 * 只读汇总本机已经探测到的事实：检测状态、版本兼容结论、能力证据计数、
 * 已知限制/解析降级提示与诊断指引。不发起模型调用，不重新探测 CLI，
 * 不包含密钥、命令、安装根或任何绝对路径。
 */

import { CAPABILITY_KEYS, capabilityEvidenceCounts } from './capabilities.js';
import { compatibilityStatus } from './compatibility.js';
import { redactBoundedText } from './redact-value.js';

export { capabilityEvidenceCounts };

export const COMPAT_MATRIX_VERSION = 1;

export const COMPAT_MATRIX_LIMITS = Object.freeze({
  harnesses: 100,
  items: 12,
  name: 80,
  version: 80,
  text: 120,
});

const COMPAT_CODES = new Set(['verified', 'changed', 'local', 'unknown']);
const RUNTIME_STATUSES = new Set(['verified', 'partial', 'failed', 'unknown']);

/** 自由文本先脱敏再屏蔽常见绝对路径，最后按上限截断。 */
function maskAbsolutePaths(text) {
  return String(text || '')
    .replace(/\b[A-Za-z]:[\\/][^\s"'`<>|，。；）)]*/g, '<path>')
    .replace(/\\\\[^\s"'`<>|]+/g, '<path>')
    .replace(
      /(^|[\s(（"'])\/(?:Users|home|root|tmp|var|opt|Applications|Volumes|etc|private)\/[^\s"'`<>|，。；）)]*/g,
      '$1<path>',
    );
}

function cleanText(value, max = COMPAT_MATRIX_LIMITS.text) {
  const raw = typeof value === 'string' ? value : String(value ?? '');
  const bounded = redactBoundedText(raw.slice(0, Math.max(max * 4, 512)), max * 4);
  const masked = maskAbsolutePaths(bounded)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim();
  return redactBoundedText(masked, max).trim();
}

function pushCode(list, code, max = COMPAT_MATRIX_LIMITS.items) {
  if (!code || list.length >= max || list.includes(code)) return;
  list.push(code);
}

function normalizeCompatibility(item) {
  const given = item?.compatibility;
  const fallback =
    given && typeof given === 'object' && typeof given.code === 'string'
      ? given
      : compatibilityStatus({
          version: item?.version || '',
          profile: item?.capabilitySummary || null,
        });
  const code = COMPAT_CODES.has(fallback.code) ? fallback.code : 'unknown';
  return {
    code,
    stale: fallback.stale === true || code === 'changed',
    currentVersion: cleanText(fallback.currentVersion ?? item?.version ?? '', COMPAT_MATRIX_LIMITS.version),
    profileVersion: cleanText(fallback.profileVersion || '', COMPAT_MATRIX_LIMITS.version),
    runtimeStatus: RUNTIME_STATUSES.has(fallback.runtimeStatus) ? fallback.runtimeStatus : '',
  };
}

function normalizeRuntime(item, profile, compat) {
  const raw =
    item?.capabilitySummary?.runtime?.status || profile?.runtime?.status || compat.runtimeStatus || '';
  return RUNTIME_STATUSES.has(raw) ? raw : '';
}

function normalizeParser(item) {
  const format = ['claude-json', 'dsh-json'].includes(item?.streamFormat) ? item.streamFormat : 'plain';
  const structured = format !== 'plain';
  return {
    structured,
    format,
    degradeTracking: structured ? 'counted_and_raw_preserved' : 'not_structured',
    hint: structured
      ? '未知 JSON 事件或非 JSON 行会按降级处理：保留脱敏原始行，并计入 parserUnknownEvents / parserNonJsonLines'
      : '纯文本输出，不做结构化事件解析降级计数',
  };
}

function capabilityView(item, profile) {
  const entries =
    profile && typeof profile === 'object' && profile.entries && typeof profile.entries === 'object'
      ? profile.entries
      : null;
  const counts = capabilityEvidenceCounts(profile);
  const declaredUnsupported = [];
  if (entries) {
    for (const key of CAPABILITY_KEYS) {
      const entry = entries[key];
      if (entry?.source === 'declared' && entry.value === false) {
        declaredUnsupported.push(key);
        if (declaredUnsupported.length >= COMPAT_MATRIX_LIMITS.items) break;
      }
    }
  }
  const source = profile?.source === 'probe' || profile?.source === 'declared' ? profile.source : '';
  const stale =
    item?.capabilitySummary?.stale === true ||
    Boolean(profile?.version && item?.version && profile.version !== item.version);
  return { source, stale, counts, declaredUnsupported };
}

function addGuidance(limitations, diagnostics, item, compat, runtime, evidence) {
  const detected = item.detected === true;
  const probeOk = item.probeOk !== false;
  if (!detected) {
    pushCode(limitations, 'not_detected');
    pushCode(diagnostics, 'install_not_detected');
  } else if (!probeOk) {
    pushCode(limitations, 'probe_failed');
    pushCode(diagnostics, 'probe_failed');
  }
  if (item.experimental === true) pushCode(limitations, 'experimental');
  if (compat.code === 'changed') {
    pushCode(limitations, 'version_profile_changed');
    pushCode(diagnostics, 'version_changed');
  } else if (compat.code === 'unknown') {
    pushCode(limitations, 'version_unknown');
    pushCode(diagnostics, 'check_version_probe');
  }
  if (detected && runtime !== 'verified') {
    pushCode(limitations, 'runtime_self_check_not_run');
    pushCode(diagnostics, 'run_self_check_optional');
  }
  if (runtime === 'partial' || runtime === 'failed') {
    pushCode(limitations, `runtime_self_check_${runtime}`);
    pushCode(diagnostics, `runtime_self_check_${runtime}`);
  }
  if (detected) {
    const authStatus = ['missing', 'conflict', 'unknown'].includes(item.authStatus) ? item.authStatus : '';
    if (authStatus) {
      pushCode(limitations, `auth_${authStatus}`);
      pushCode(diagnostics, `auth_${authStatus}`);
    }
  }
  if (evidence.declaredUnsupported.length) pushCode(limitations, 'declared_unsupported');
}

const DIAGNOSTIC_HINTS = Object.freeze({
  install_not_detected: '未检测到安装：安装 CLI 后在 Harness 详情重新检测，或手动选择安装目录',
  probe_failed: '自检失败：检查 CLI 是否可执行、运行时依赖是否齐全，再重新检测',
  version_changed: 'CLI 版本与能力画像不一致：重新检测能力并运行自检（会真实调用模型）',
  check_version_probe: '未探测到版本号：先确认 CLI 可执行并重新检测，兼容性尚未确认',
  run_self_check_optional: '尚未做运行时自检：可运行自检确认（会真实调用模型并可能消耗额度）',
  runtime_self_check_partial: '运行时自检只部分通过：查看能力自检说明后重试',
  runtime_self_check_failed: '运行时自检未通过：检查登录、凭据与模型配置后重试',
  auth_missing: '未检测到所需凭据：填写 API Key 或检查它的本地配置',
  auth_conflict: '凭据来源不一致：检查 icolink 里的密钥与它自己的凭据库',
  auth_unknown: '未检测到登录记录：如该 CLI 已自行配置可忽略，否则打开登录终端或填 API Key',
});

function buildEntry(item, profiles) {
  const id = typeof item?.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(item.id) ? item.id : '';
  if (!id) return null;
  const profile = profiles && typeof profiles === 'object' ? profiles[id] : null;
  const detected = item.detected === true;
  const probeOk = detected ? item.probeOk !== false : false;
  const detectionStatus = !detected ? 'not_detected' : probeOk ? 'detected' : 'probe_failed';
  const version = cleanText(item.version || '', COMPAT_MATRIX_LIMITS.version);
  const compatibility = normalizeCompatibility({ ...item, version });
  const runtime = normalizeRuntime(item, profile, compatibility);
  const capabilities = capabilityView({ ...item, version }, profile);
  const limitations = [];
  const diagnosticCodes = [];
  addGuidance(
    limitations,
    diagnosticCodes,
    { ...item, detected, probeOk },
    compatibility,
    runtime,
    capabilities,
  );
  return {
    id,
    name: cleanText(item.name || id, COMPAT_MATRIX_LIMITS.name),
    custom: item.custom === true,
    detected,
    probeOk,
    enabled: item.enabled !== false,
    detectionStatus,
    missingCode: item.missingCode === 'harness_install_missing' ? 'harness_install_missing' : '',
    version,
    compatibility,
    runtime: runtime ? { status: runtime } : null,
    capabilities,
    parser: normalizeParser(item),
    limitations,
    diagnostics: diagnosticCodes.map((code) => ({ code, hint: DIAGNOSTIC_HINTS[code] || code })),
  };
}

/**
 * 生成兼容矩阵对象。纯函数、只读、有界；调用方负责提供已探测的 harnesses
 * 与 capabilityProfiles（两者都来自现有本地探测/缓存，不触发真实模型调用）。
 */
export function buildCompatMatrix({ harnesses = [], profiles = {}, now = Date.now() } = {}) {
  const source = (Array.isArray(harnesses) ? harnesses : []).slice(0, COMPAT_MATRIX_LIMITS.harnesses);
  const entries = source.map((item) => buildEntry(item, profiles)).filter(Boolean);
  const counts = {
    harnesses: entries.length,
    detected: entries.filter((item) => item.detected).length,
    probeFailed: entries.filter((item) => item.detectionStatus === 'probe_failed').length,
    notDetected: entries.filter((item) => item.detectionStatus === 'not_detected').length,
    compatibility: { verified: 0, changed: 0, local: 0, unknown: 0 },
    capabilities: { proven: 0, declared: 0, unknown: 0, absent: 0 },
  };
  for (const item of entries) {
    counts.compatibility[item.compatibility.code] += 1;
    for (const key of ['proven', 'declared', 'unknown', 'absent']) {
      counts.capabilities[key] += item.capabilities.counts[key];
    }
  }
  const stamp = Number.isFinite(Number(now)) ? new Date(Number(now)).toISOString() : new Date().toISOString();
  return {
    schemaVersion: COMPAT_MATRIX_VERSION,
    generatedAt: stamp,
    readOnly: true,
    modelCalls: false,
    limits: { ...COMPAT_MATRIX_LIMITS },
    counts,
    harnesses: entries,
  };
}
