/* Harness 能力画像（O-203 / O-204）。
 *
 * 这个模块只回答一个问题：某个 CLI 在**非交互**模式下能做什么。
 *
 * 三种取值，必须分清，不能互相冒充：
 *   true  + source=probe     —— 本机跑过 --help，文本里确实出现了对应开关
 *   true  + source=declared  —— 预设声明支持，但本机没验过（多半是没装）
 *   null  + source=unknown   —— 既没验到，预设也没声明
 *
 * 没有 false。
 *
 * 为什么没有 false：help 里没写不等于不支持。有的 CLI 把开关藏在子命令里，
 * 有的干脆不写文档。把「没看到」当成「不支持」，主管模式就会凭空排除一个
 * 本来能用的 Harness——这种错误不会报错，只会让分工越来越窄。
 * 只有预设**明确声明**不支持时才会出现 false，且 source 一定是 declared。
 *
 * 为什么单独一个模块：能力判断要同时被探测层（registry）、配置层（config）、
 * 接口层（server）和界面用到。放在任何一层里都会让另外三层反过来依赖它，
 * 最后变成 orchestrator 里再长出一份 if/else。
 *
 * 调用方（后续接线）：
 *   - src/config.js 构造函数（new CapabilityCache）与 decorateHarness / probeHarnessCapabilities
 *   - src/server.js publicHarness 的统计字段与 /api/harnesses/:id/capabilities 路由
 *   - test/capabilities.test.js
 *
 * 读写的唯一数据文件：<HOME_DATA_DIR>/capabilities.json，形如
 *   { "<harnessId>": { harnessId, at, version, source,
 *                      entries: { "<capabilityKey>": { value, source, evidence } },
 *                      summary: { confirmed, declared, unknown, total }, helpChars } }
 */

import { readFileSync } from 'node:fs';

import { atomicWriteJson } from './util.js';

/**
 * 能力词表。
 *
 * 只收「会影响编排决策」的项。像「支持多少个并发」「上下文窗口多大」这类
 * 既无法从 help 判断、又会随账号/模型变化的东西，一律不收——收进来就只能靠猜。
 *
 * patterns 是判定依据：命中任意一条即视为「本机确认支持」。
 * 宁可漏判（落到 declared/unknown），也不能错判成 true。
 */
export const CAPABILITIES = Object.freeze([
  {
    key: 'stdinPrompt',
    label: '标准输入接收指令',
    hint: '指令可以走 stdin，不出现在命令行参数里',
    patterns: [
      /`?-\s*`?\s*reads?\s+stdin/i,
      /reads?\s+(?:the\s+)?(?:task|prompt|input)[^\n]{0,20}from\s+stdin/i,
      /from\s+stdin/i,
      /useful\s+for\s+pipes?/i,
    ],
  },
  {
    key: 'streaming',
    label: '流式输出',
    hint: '执行过程中就能看到输出，而不是等结束才吐一次',
    patterns: [
      /stream-json/i,
      /--include-partial-messages/i,
      /newline-delimited/i,
      /streamed\s+in\s+real\s+time/i,
      /incremental[^\n]{0,40}(?:messages?|output)/i,
    ],
  },
  {
    key: 'jsonOutput',
    label: '结构化结果',
    hint: '能输出 JSON / 事件流，便于程序解析',
    patterns: [
      /--output-format[^\n]{0,160}\bjson\b/i,
      /--json(?:-schema)?\b/i,
      /newline-delimited/i,
      /stream-json/i,
    ],
  },
  {
    key: 'tools',
    label: '非交互下调工具',
    hint: '能读写文件、执行命令，而不只是对话',
    patterns: [/--tools\b/i, /--allowed[-_]?tools\b/i, /--disallowed[-_]?tools\b/i],
  },
  {
    key: 'permissionModes',
    label: '权限档位可切换',
    hint: '有工作目录/完全访问这类权限开关',
    patterns: [/--permission-mode\b/i, /--dangerously-skip-permissions/i, /--sandbox\b/i],
  },
  {
    key: 'resume',
    label: '会话可恢复',
    hint: '能接着上一次会话继续，而不是每次从零开始',
    patterns: [/--resume\b/i, /--continue\b/i, /--session-id\b/i],
  },
  {
    key: 'extraDirs',
    label: '可追加工作目录',
    hint: '单次任务里额外开一个目录的读写权限',
    patterns: [/--add-dir\b/i, /--additional-director/i],
  },
  {
    key: 'mcp',
    label: '可挂 MCP',
    hint: '能加载 MCP server 扩展工具',
    patterns: [/--mcp-config\b/i, /--mcp-server\b/i],
  },
  {
    key: 'modelSelect',
    label: '可按任务选模型',
    hint: '每次调用都能指定模型，而不是只能改全局配置',
    patterns: [/--model\b/i],
  },
  {
    // O-203 补齐：模型清单能不能问出来，决定「选模型」是挑清单还是手填。
    key: 'modelDiscovery',
    label: '可发现模型清单',
    hint: '能列出当前账号可用的模型，而不是只能手填一个名字',
    patterns: [/--list-models?\b/i, /\bmodels?\s+list\b/i, /\/v1\/models\b/i],
  },
  {
    // 多模态是硬筛选条件之一：声明了才参与筛选，帮助里命中才算 probe。
    key: 'imageInput',
    label: '图片输入',
    hint: '能把图片作为输入交给模型（多模态）',
    patterns: [/--image\b/i, /\bimage_path\b/i, /--input-image\b/i],
  },
  {
    // 这条刻意没有 help 模式：帮助文本里几乎不会写「我的会话是隔离的」。
    // 只认预设或用户显式声明，别从只言片语里推断——推断错的代价是并发串会话。
    key: 'sessionIsolation',
    label: '并发会话隔离',
    hint: '同时跑多个任务时互不串会话，决定同一个 Harness 能不能并发',
    patterns: [],
  },
]);

export const CAPABILITY_KEYS = Object.freeze(CAPABILITIES.map((item) => item.key));

/**
 * 能力自检失败时的短提示。
 *
 * 这些原文会经 `/api/harnesses/:id/capabilities` 的 `error` 字段回到界面，
 * 由前端 `t(meta.error)` 查 EN 表——所以这里是词表的唯一来源，`test/i18n.test.js`
 * 也直接导入本表做反向覆盖断言，避免再出现「界面上新加了一句、中文表里有、
 * 英文表忘了」的漏网。
 */
export const PROBE_ERRORS = Object.freeze({
  notDetected: '未检测到安装',
  noCommand: '没有可执行的命令',
  notLocated: '入口尚未定位，先完成安装检测',
  emptyHelp: '帮助信息为空',
});

const BY_KEY = new Map(CAPABILITIES.map((item) => [item.key, item]));

/** 把任意写法收敛成 true / false / 缺省。缺省不等于 false，不能乱补。 */
export function normalizeDeclared(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const key of CAPABILITY_KEYS) {
    const value = raw[key];
    if (value === true || value === 'yes' || value === 'true') out[key] = true;
    else if (value === false || value === 'no' || value === 'false') out[key] = false;
  }
  return out;
}

/** 「能按任务指定模型」的几种落地方式：模型环境变量、overlay 补丁、按次追加参数、参数里的 {model}。 */
function supportsModelSelection(preset, args) {
  if (preset.modelEnv || preset.modelPatch) return true;
  if (Array.isArray(preset.modelArgs) && preset.modelArgs.length) return true;
  return args.some((arg) => arg.includes('{model}'));
}

/**
 * 从预设自身已有的字段推导声明值。
 *
 * 只用「预设自己的参数/配置里已经写着」的事实，不引入新的知识：
 * 参数里有 `--tools`，就说明它被设计成能用工具；`streamFormat: claude-json`
 * 就说明调用方已经在按流式解析它。这类推导比手写一张表更不容易和实际配置脱节。
 */
export function declaredFromPreset(preset) {
  if (!preset || typeof preset !== 'object') return {};
  const args = [
    ...(Array.isArray(preset.args) ? preset.args : []),
    ...(Array.isArray(preset.probeArgs) ? preset.probeArgs : []),
  ].map((item) => String(item));
  const hasFlag = (flag) => args.some((arg) => arg === flag || arg.startsWith(`${flag} `));

  const declared = {};
  if (hasFlag('--tools') || hasFlag('--allowedTools') || hasFlag('--allowed-tools')) {
    declared.tools = true;
  }
  if (preset.permission && preset.permission.flag) declared.permissionModes = true;
  if (preset.streamFormat === 'claude-json') {
    declared.streaming = true;
    declared.jsonOutput = true;
  }
  if (hasFlag('--mcp-config') || hasFlag('--mcp-server')) declared.mcp = true;
  if (hasFlag('--add-dir')) declared.extraDirs = true;
  if (hasFlag('--resume') || hasFlag('--continue') || hasFlag('--session-id')) {
    declared.resume = true;
  }
  // 模型：环境变量、overlay 补丁、按次追加的模型参数、位置参数，都算「能按任务指定」。
  if (supportsModelSelection(preset, args)) declared.modelSelect = true;
  // 自定义 Harness 默认走 stdin；预设若显式声明 stdin，同样算能力。
  if (preset.promptTransport === 'stdin') declared.stdinPrompt = true;
  // 有 modelsFrom 就说明「可以问模型清单」这件事被配置过（CLI 命令或网关 GET）。
  if (preset.modelsFrom && typeof preset.modelsFrom === 'object') declared.modelDiscovery = true;
  // 会话隔离属于「预设自己知道」的事实：显式声明才认，默认留 unknown。
  if (preset.sessionIsolation === true) declared.sessionIsolation = true;

  // 预设里手写的 capabilities 优先级最高，允许覆盖上面的推导。
  return { ...declared, ...normalizeDeclared(preset.capabilities) };
}

/** 在一段 help 文本里找证据；返回命中的那一行（截断），找不到就是空串。 */
function evidenceFor(text, patterns) {
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (!match) continue;
    const at = typeof match.index === 'number' ? match.index : 0;
    const lineStart = text.lastIndexOf('\n', at) + 1;
    const lineEnd = text.indexOf('\n', at);
    const line = text
      .slice(lineStart, lineEnd === -1 ? text.length : lineEnd)
      .replace(/\s+/g, ' ')
      .trim();
    return line.slice(0, 160);
  }
  return '';
}

/** ANSI 颜色码会让正则和界面都出错，探测结果先洗一遍。 */
export function stripAnsi(text) {
  return String(text || '').replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

/**
 * 生成画像。
 *
 * helpText 为空表示「这次没探测」：此时只回放声明，profile.source 记为 declared。
 * 探测到了文本，则逐项判断：命中 → probe(true)；没命中但声明过 → declared；
 * 两者都没有 → unknown(null)。
 */
export function buildProfile({
  harnessId = '',
  declared = {},
  helpText = '',
  version = '',
  at = new Date().toISOString(),
} = {}) {
  const fallback = normalizeDeclared(declared);
  const text = stripAnsi(helpText).slice(0, 200_000);
  const probed = text.trim().length > 0;
  const entries = {};
  let confirmed = 0;
  let declaredCount = 0;
  let unknown = 0;

  for (const key of CAPABILITY_KEYS) {
    const spec = BY_KEY.get(key);
    const label = spec.label;
    const hint = spec.hint;
    const evidence = probed ? evidenceFor(text, spec.patterns) : '';
    if (evidence) {
      entries[key] = { value: true, source: 'probe', evidence, label, hint };
      confirmed += 1;
      continue;
    }
    if (Object.hasOwn(fallback, key)) {
      entries[key] = {
        value: fallback[key],
        source: 'declared',
        evidence: '预设声明，本机未验证',
        label,
        hint,
      };
      declaredCount += 1;
      continue;
    }
    entries[key] = { value: null, source: 'unknown', evidence: '', label, hint };
    unknown += 1;
  }

  return {
    harnessId,
    at,
    version: String(version || '').slice(0, 80),
    source: probed ? 'probe' : 'declared',
    entries,
    summary: { confirmed, declared: declaredCount, unknown, total: CAPABILITY_KEYS.length },
    helpChars: text.length,
  };
}

/** 只给界面用的统计；没有画像时返回一份「全未知」的统计，而不是 null。 */
export function summarizeProfile(profile) {
  const summary = profile && profile.summary;
  if (summary && typeof summary === 'object') {
    return {
      confirmed: Number(summary.confirmed) || 0,
      declared: Number(summary.declared) || 0,
      unknown: Number(summary.unknown) || 0,
      total: Number(summary.total) || CAPABILITY_KEYS.length,
    };
  }
  return { confirmed: 0, declared: 0, unknown: CAPABILITY_KEYS.length, total: CAPABILITY_KEYS.length };
}

/**
 * 兼容矩阵用的证据计数（4B）：
 * - proven  = 本机 help 探测确认支持（source=probe, value=true）
 * - declared = 预设声明支持但本机未验证（source=declared, value=true）
 * - absent  = 预设明确声明不支持（source=declared, value=false）
 * - unknown = 既未探测到也未声明（其余情形）
 * 每项必落入且只落入一个桶，四者之和恒等于能力词表长度。
 */
export function capabilityEvidenceCounts(profile) {
  const counts = { proven: 0, declared: 0, unknown: 0, absent: 0, total: CAPABILITY_KEYS.length };
  const entries = profile && typeof profile === 'object' ? profile.entries : null;
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    counts.unknown = CAPABILITY_KEYS.length;
    return counts;
  }
  for (const key of CAPABILITY_KEYS) {
    const entry = entries[key];
    if (!entry || typeof entry !== 'object') {
      counts.unknown += 1;
      continue;
    }
    if (entry.source === 'probe' && entry.value === true) counts.proven += 1;
    else if (entry.source === 'declared' && entry.value === false) counts.absent += 1;
    else if (entry.source === 'declared' && entry.value === true) counts.declared += 1;
    else counts.unknown += 1;
  }
  return counts;
}

/**
 * 这份画像是否已经过期。
 *
 * 只要检测时记下的版本和当前版本不一致就判过期。版本拿不到时一律返回 false：
 * 没有证据的「过期」会让人反复点重新检测，而每次检测都要起一个子进程。
 */
export function profileIsStale(profile, version) {
  const then = String(profile?.version || '');
  const now = String(version || '');
  if (!then || !now) return false;
  return then !== now;
}

/**
 * 运行时自检结果（O-204）。只保留三级结论与最小证据，不存完整输出。
 */
function sanitizeRuntime(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const stage = (value) =>
    value && typeof value === 'object'
      ? {
          ok: value.ok === true,
          detail: typeof value.detail === 'string' ? value.detail.slice(0, 160) : '',
          durationMs: Number.isFinite(Number(value.durationMs)) ? Number(value.durationMs) : 0,
          digest: typeof value.digest === 'string' ? value.digest.slice(0, 120) : '',
          matched: value.matched === true,
        }
      : { ok: false, detail: '', durationMs: 0 };
  return {
    at: typeof raw.at === 'string' ? raw.at.slice(0, 40) : '',
    status: ['verified', 'partial', 'failed', 'unknown'].includes(raw.status) ? raw.status : 'unknown',
    stages: {
      args: stage(raw.stages?.args),
      start: stage(raw.stages?.start),
      functional: stage(raw.stages?.functional),
    },
  };
}

function sanitizeStoredProfile(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const entries = {};
  for (const key of CAPABILITY_KEYS) {
    const spec = BY_KEY.get(key);
    const item = raw.entries && raw.entries[key];
    if (!item || typeof item !== 'object') {
      entries[key] = { value: null, source: 'unknown', evidence: '', label: spec.label, hint: spec.hint };
      continue;
    }
    const source = item.source === 'probe' || item.source === 'declared' ? item.source : 'unknown';
    const value = item.value === true || item.value === false ? item.value : null;
    entries[key] = {
      value: source === 'unknown' ? null : value,
      source,
      evidence: typeof item.evidence === 'string' ? item.evidence.slice(0, 160) : '',
      // label / hint 不从盘上读：它们是代码里的词表，改了词表就该立刻生效，
      // 而不是等用户重新检测一次才更新文案。
      label: spec.label,
      hint: spec.hint,
    };
  }
  return {
    harnessId: typeof raw.harnessId === 'string' ? raw.harnessId.slice(0, 40) : '',
    // 运行时自检（O-204）：三级结论分开存。老画像没有这一项就是 null，
    // 表示「没做过运行时验证」——不能补成 partial 或 verified。
    runtime: sanitizeRuntime(raw.runtime),
    at: typeof raw.at === 'string' ? raw.at.slice(0, 40) : '',
    version: typeof raw.version === 'string' ? raw.version.slice(0, 80) : '',
    source: raw.source === 'probe' ? 'probe' : 'declared',
    entries,
    summary: summarizeProfile({ summary: raw.summary }),
    helpChars: Number(raw.helpChars) || 0,
  };
}

/**
 * 画像的落盘缓存。
 *
 * 单独一个文件而不是塞进 config.json：这份数据是「探测结果」，会被覆盖写，
 * 和用户手写的配置混在一起时，一次误删配置就会连带丢掉能力信息。
 *
 * 读盘失败一律当作空缓存——画像不是运行必需数据，不能因为它起不来。
 */
export class CapabilityCache {
  constructor(file) {
    this.file = file;
    this.data = this.#load();
  }

  #load() {
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
      const out = {};
      for (const [id, value] of Object.entries(raw)) {
        if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) continue;
        const profile = sanitizeStoredProfile(value);
        if (profile) out[id] = profile;
      }
      return out;
    } catch {
      return {};
    }
  }

  get(id) {
    return this.data[id] || null;
  }

  set(id, profile) {
    if (!profile) return null;
    const clean = sanitizeStoredProfile({ ...profile, harnessId: id });
    if (!clean) return null;
    this.data[id] = clean;
    try {
      atomicWriteJson(this.file, this.data, 0o600);
    } catch {
      // 写不进去只影响「下次启动还能不能看到上次结果」，不该让本次探测失败。
    }
    return clean;
  }

  remove(id) {
    if (!this.data[id]) return;
    delete this.data[id];
    try {
      atomicWriteJson(this.file, this.data, 0o600);
    } catch {
      /* 同上 */
    }
  }
}
