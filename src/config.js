/* eslint-disable max-lines -- 设置默认值、清洗与历史迁移规则集中在同一模块，便于核对默认关闭与旧配置兼容。 */
import path from 'node:path';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { HOME_DATA_DIR, asStringArray, atomicWriteJson, clampInt, readJsonFile } from './util.js';
import { PRESETS, envValue, inspectHarness, inspectHarnessAsync, readHelpAsync } from './registry.js';
import { describeSelfCheck, runSelfCheck } from './harness-check.js';
import { compatibilityStatus } from './compatibility.js';
import {
  PROBE_ERRORS,
  CapabilityCache,
  buildProfile,
  capabilityEvidenceCounts,
  declaredFromPreset,
  profileIsStale,
  summarizeProfile,
} from './capabilities.js';
import { buildCompatMatrix } from './compat-matrix.js';
import { adapterFromHarness } from './harness-adapters.js';
import { HttpError, isTooBroadRoot } from './security.js';
// 只借两个纯函数：上限归一化与策略词表。budget.js 不 import 任何模块，
// 不会和 config 形成环。
import { normalizeLimits, normalizePolicy } from './budget.js';
import { normalizeRetentionRuns } from './store.js';
import {
  bridgeAppliesTo,
  bridgePlan,
  bridgeSuggestedFor,
  decideBridge,
  endpointProtocolOf,
} from './config/bridge.js';
import { DECISION_GATE_DEFAULT, sanitizeDecisionGateSettings } from './decision-gate.js';
import { EVENTS_PERSIST_DEFAULT, sanitizeEventsSettings } from './event-spill.js';
import { DEFAULT_EMPIRICAL_SCORING, sanitizeEmpiricalScoring } from './harness-score/policy.js';
import { sanitizePlannerApiConfig } from './planner/api.js';

export { bridgePlan, bridgeSuggestedFor, decideBridge, endpointProtocolOf };
import {
  SECRET_KEYS,
  isLayoutTemplateCommand,
  isLegacyToolsDisabled,
  isStaleSelfCommand,
  modelAppliesTo,
  parseBaseUrl,
  sanitizeBaseUrl,
  sanitizeCommand,
  sanitizeCustomHarness,
  sanitizeEnvNames,
  sanitizeInstallDir,
  sanitizeModel,
  sanitizePromptTransport,
  sanitizeSecretValue,
  sanitizeSecrets,
  sanitizeStaticArgs,
} from './config/harness-schema.js';
import { normalizeWorkspaceIsolation } from './workspace-isolation-policy.js';
import { normalizeSandboxPolicy } from './sandbox/policy.js';
import { normalizeResourceLimits } from './sandbox/limits.js';
// MCP 客户端的权限表（A-402）。清洗函数放在权限模块里：配置层与运行期读的
// 必须是同一份规则，否则「配置里存了 A、启动时按 B 判断」这种偏差极难查。
import { MAX_MCP_CLIENTS, sanitizeMcpClient, sanitizeMcpClients } from './mcp-permissions.js';

export const CONFIG_FILE = path.join(HOME_DATA_DIR, 'config.json');
// 能力画像单独一份文件：它是探测结果，会被整份覆盖写。
// 混进 config.json 时，一次「恢复默认配置」就会把画像一起清掉。
export const CAPABILITIES_FILE = path.join(HOME_DATA_DIR, 'capabilities.json');
const CONFIG_VERSION = 2;

function defaultSettings() {
  return {
    maxConcurrent: 6,
    // 同一个 Harness 的并发上限。默认 1：多数 CLI 共用一份登录态、会话目录
    // 和工作区文件，同时开两个会互相干扰。不同 Harness 之间不受此限制。
    defaultHarnessConcurrency: 1,
    // 按 Harness id 单独放宽，例如 { "codex": 2 }；没列出的走上面的默认值。
    harnessConcurrency: {},
    defaultTimeoutMs: 300000,
    // 只放行启动服务时所在的目录。默认放开整个 home 权限过大，
    // 而绝大多数时候用户就是在项目目录里启动的。需要更多目录可在工作空间里追加。
    workspaceRoots: [process.cwd()],
    // 界面语言与主题只影响呈现，不参与任何执行决策。
    locale: 'zh',
    theme: 'system',
    // 侧栏「最近」显示多少条。**显示**上限，与下面的保留策略是两件事。
    historyLimit: 12,
    // 历史保留条数（P-301）：磁盘上真正留下多少条运行记录。
    // 以前这个数是写死的 40，用户改不动——统计也就永远只能看到最近 40 条。
    historyRetentionRuns: 40,
    // 产物索引的保留天数（P-304）。0 表示永久保留。
    // 它只决定「元数据留多久」，**不会删除工作区里的任何文件**——清理索引
    // 与删用户成果是两件事，后者只能由用户显式发起。
    artifactRetentionDays: 30,
    // 审计流的保留天数（A-410）。0 表示永久保留。
    // 与上面两项不同：审计按**整月**删文件（append-only 不重写），所以实际
    // 留下的可能略多于这个天数。真正保留了多久要看 audit 的 status。
    auditRetentionDays: 30,
    // 新会话默认是否勾选「结束后汇总」。
    synthesizeByDefault: true,
    // O-208 模型评审（规则校验之外的主观判断）。默认关闭：它是**额外一次完整
    // CLI 调用**，和独立复核同理，不该让所有人替这个功能买单。
    qualityModelReview: false,
    // 崩溃后自动恢复（A-406）。默认关闭：它会在启动时自己起 CLI 进程，
    // 必须由用户显式打开；打开后也只恢复「可以自动恢复」的那一类。
    autoResume: false,
    // 自动恢复最多尝试几次（A-406）。超过就转人工：确定性失败不该每次启动都重试。
    maxAutoAttempts: 1,
    // 系统级沙箱（A-407）。默认关闭：大多数人在本机跑自己的 CLI，加沙箱会改行为。
    // 打开后按探测到的机制执行；`required` 在本机没有机制时**拒绝启动**。
    sandbox: { mode: 'off', allowNetwork: true },
    // 批次 7：工作区隔离（C2）。默认 shared（关闭）；task 仅对写文件 maker 任务建独立目录。
    // 它是文件可见范围/冲突控制，不是 OS 安全沙箱，也不会自动删除隔离目录。
    workspaceIsolation: 'shared',
    // 资源上限（A-407）。0 = 不限；非 0 时要求本机有 systemd-run，否则拒绝启动。
    resourceLimits: { memoryMb: 0, tasks: 0, cpuPercent: 0 },
    // 引用策略（A-408）：warn = 结论没引用材料时记一条提示；strict = 再试一次
    // 并在提示词里强调要标来源；off = 不检查。默认 warn：不干扰、但不再静默。
    citationPolicy: 'warn',
    // 完全访问的「能力开关」，不是默认授权。
    // 打开它只表示允许用户为某一次任务单独申请完全访问；每次运行仍要带
    // 一次显式确认（见 orchestrator.resolvePermission）。默认关闭：它等于
    // 把本机文件系统的写权限交给模型，既不能默认，也不能由请求体自行宣称。
    allowFullAccess: false,
    // 预算（O-210）。默认**不设上限**：给一个看起来合理的默认值（比如 30 分钟）
    // 会让长任务在没人要求的情况下被砍断，而「跑完了但被截断」比「跑得久」更难查。
    // 上限要么用户在这里设，要么这次请求带；`policy` 决定超限后怎么处置。
    budget: { policy: 'stop', limits: {} },
    // P1-6 批次 3：可选的工作流用户决定闸门。默认关闭以保持既有行为兼容；
    // 开启后默认等待 30 分钟，超时取消运行（0 = 不限，可改为按原判定收尾）。
    decisionGate: { ...DECISION_GATE_DEFAULT },
    // C3：事件窗口按需落盘。默认关闭，关闭时绝不创建事件文件。
    events: { ...EVENTS_PERSIST_DEFAULT },
    // Harness 实证评分：展示默认开启；assignInfluence 默认 assist（可信下界低权重辅助派活），可显式设 off。
    empiricalScoring: { ...DEFAULT_EMPIRICAL_SCORING, excludeHarnesses: [] },
    // P2-6 批次 3：推荐安全基线启用状态与原设置备份（只在用户点击时写入）。
    safetyBaseline: { active: false, appliedAt: '', limitsSupported: false, backup: null },
    // 旧版全局 envPassthrough 的原文。只用于界面提示与迁移说明，
    // 不参与任何一次 spawn —— 旧配置不能自动变成「所有 Harness 都拿到」。
    legacyEnvPassthrough: [],
    // P2-5：单步展示/上下文输出软上限（超过先截断落盘继续跑，默认保持 2 MB 安全上限）。
    stepOutputLimitChars: 2_000_000,
    // 规划器（G3）：LLM 规划默认 auto（复杂/开放式需求调用）、超时放宽到 75s（可配 1–120s）、可关闭。
    planner: {
      llm: {
        enabled: 'auto',
        source: 'local',
        harnessId: '',
        timeoutMs: 75000,
        totalTimeoutMs: 75000,
        maxPromptChars: 6000,
        maxOutputChars: 24000,
        api: sanitizePlannerApiConfig(null),
      },
      classifier: { enabled: true, timeoutMs: 10000 },
    },
    // G3.3：简单只读/纯回答任务由主界面显式请求时直接运行；可在设置里关闭。
    simpleAutoRun: true,
    // G3.2：首次使用引导是否已完成（跳过/接入 API/选择本机模型后为 true）。
    onboarding: { plannerDone: false },
    // P1-4：启动后/每日静默检查更新（可关闭，不自动安装；失败静默）。
    autoCheckUpdates: true,
  };
}

function sanitizePlannerSettings(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const llmRaw = source.llm && typeof source.llm === 'object' && !Array.isArray(source.llm) ? source.llm : {};
  const enabled = llmRaw.enabled === 'off' ? 'off' : llmRaw.enabled === 'on' ? 'on' : 'auto';
  const sourceMode = llmRaw.source === 'api' ? 'api' : 'local';
  const timeout = clampInt(llmRaw.timeoutMs, 1000, 120_000, 75000);
  const totalTimeoutMs = clampInt(llmRaw.totalTimeoutMs, 3000, 120_000, 75000);
  const maxPromptChars = clampInt(llmRaw.maxPromptChars, 1000, 6000, 6000);
  const maxOutputChars = clampInt(llmRaw.maxOutputChars, 1000, 24000, 24000);
  const harnessId = typeof llmRaw.harnessId === 'string' ? llmRaw.harnessId.trim().slice(0, 40) : '';
  const classifierRaw =
    source.classifier && typeof source.classifier === 'object' && !Array.isArray(source.classifier)
      ? source.classifier
      : {};
  const thresholdsRaw = source.thresholds && typeof source.thresholds === 'object' ? source.thresholds : {};
  const thresholds = {};
  for (const key of ['simpleMax', 'moduleMax', 'llmMin']) {
    const n = Number(thresholdsRaw[key]);
    if (Number.isInteger(n) && n >= 0 && n <= 10) thresholds[key] = n;
  }
  return {
    llm: {
      enabled,
      source: sourceMode,
      harnessId,
      timeoutMs: timeout,
      totalTimeoutMs,
      maxPromptChars,
      maxOutputChars,
      api: sanitizePlannerApiConfig(llmRaw.api),
    },
    classifier: {
      enabled: classifierRaw.enabled !== false,
      timeoutMs: clampInt(classifierRaw.timeoutMs, 3000, 12_000, 10_000),
    },
    ...(Object.keys(thresholds).length ? { thresholds } : {}),
  };
}

function sanitizeOnboardingSettings(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return { plannerDone: source.plannerDone === true };
}

/**
 * 保存时把工作区根落成真实路径。
 *
 * 产物层在读取时会拒绝「根本身是链接」的授权根（防止根被换成指向 home 的
 * junction）。如果配置里存的是链接字符串，用户就会看到「上传成功但产出全部
 * 不可预览」——保存时解析一次，把真实目录存下来，两边语义就一致了。
 */
function canonicalRoot(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  const absolute = path.resolve(value.trim());
  if (!existsSync(absolute)) return '';
  try {
    const real = realpathSync.native(absolute);
    return statSync(real).isDirectory() ? real : '';
  } catch {
    return '';
  }
}

function sanitizeLocale(value) {
  return value === 'en' ? 'en' : 'zh';
}

function sanitizeTheme(value) {
  return value === 'light' || value === 'dark' ? value : 'system';
}

/**
 * 产物元数据保留天数。
 *
 * 0 是合法值（永久保留）；负数、布尔、空串一律回落到默认 30。
 * 不用 clampInt：它会把 -1 读成 0，等于用户多打一个负号就把清理关掉了。
 */
function sanitizeRetentionDays(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.min(3650, Math.max(0, Math.trunc(value)));
  }
  if (typeof value === 'string' && /^\d{1,4}$/.test(value.trim())) {
    return Math.min(3650, Number(value.trim()));
  }
  return fallback;
}

/**
 * 按 Harness 的并发覆盖表。
 *
 * 只收「id 形状合法 + 数值 1..8」的项，其它静默丢弃：这张表直接决定同时
 * 开几个 CLI 会话，写错一个值不该把整份配置拦下来，但也不该被当成有效。
 */
function sanitizeHarnessConcurrency(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  let count = 0;
  for (const [id, value] of Object.entries(raw)) {
    if (count >= 24) break;
    if (!/^[A-Za-z0-9_.-]{1,40}$/.test(id)) continue;
    // 只收真正的数字或纯数字字符串：Number(true) === 1、Number([2]) === 2，
    // 用 Number() 会把「写错了」当成有效配置。
    const numeric =
      typeof value === 'number'
        ? value
        : typeof value === 'string' && /^\d+$/.test(value)
          ? Number(value)
          : NaN;
    const limit = Math.trunc(numeric);
    if (!Number.isFinite(limit) || limit < 1) continue;
    out[id] = Math.min(8, limit);
    count += 1;
  }
  return out;
}

function sanitizeSafetyBaseline(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { active: false, appliedAt: '', limitsSupported: false, backup: null };
  }
  const base = defaultSettings();
  const backupSource = raw.backup;
  if (
    raw.active !== true ||
    !backupSource ||
    typeof backupSource !== 'object' ||
    Array.isArray(backupSource)
  ) {
    return { active: false, appliedAt: '', limitsSupported: false, backup: null };
  }
  return {
    active: true,
    appliedAt:
      typeof raw.appliedAt === 'string'
        ? raw.appliedAt.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 40)
        : '',
    limitsSupported: raw.limitsSupported === true,
    backup: {
      sandbox: normalizeSandboxPolicy(backupSource.sandbox, base.sandbox),
      resourceLimits: normalizeResourceLimits(backupSource.resourceLimits, base.resourceLimits),
      budget: {
        policy: normalizePolicy(backupSource.budget?.policy, base.budget.policy),
        limits: normalizeLimits(backupSource.budget?.limits || {}),
      },
      allowFullAccess: backupSource.allowFullAccess === true,
      autoResume: backupSource.autoResume === true,
      citationPolicy: ['warn', 'strict', 'off'].includes(backupSource.citationPolicy)
        ? backupSource.citationPolicy
        : base.citationPolicy,
    },
  };
}

function sanitizeSettings(raw) {
  const base = defaultSettings();
  const source = raw && typeof raw === 'object' ? raw : {};
  const roots = asStringArray(source.workspaceRoots, { maxItems: 8, maxLength: 400 }) ?? [];
  // 落成真实路径后再判「过宽」：链接指向 home 的情况，字面字符串看不出来。
  const usable = roots.map(canonicalRoot).filter((value) => value && !isTooBroadRoot(value));
  // 兜底的 cwd 也可能是根目录（从 C:\ 启动时），过不了同样的检查就留空，
  // 让 assertCwd 用 roots_empty 明确报错，而不是悄悄放开整个盘。
  const fallback = base.workspaceRoots.map(canonicalRoot).filter((value) => value && !isTooBroadRoot(value));
  return {
    maxConcurrent: clampInt(source.maxConcurrent, 1, 12, base.maxConcurrent),
    defaultHarnessConcurrency: clampInt(
      source.defaultHarnessConcurrency,
      1,
      8,
      base.defaultHarnessConcurrency,
    ),
    harnessConcurrency: sanitizeHarnessConcurrency(source.harnessConcurrency),
    defaultTimeoutMs: clampInt(source.defaultTimeoutMs, 10_000, 3_600_000, base.defaultTimeoutMs),
    workspaceRoots: usable.length ? usable : fallback,
    locale: sanitizeLocale(source.locale),
    theme: sanitizeTheme(source.theme),
    historyLimit: clampInt(source.historyLimit, 4, 40, base.historyLimit),
    // 保留策略与展示条数分开校验：上限比展示大得多（统计要靠它）。
    historyRetentionRuns: normalizeRetentionRuns(source.historyRetentionRuns, base.historyRetentionRuns),
    // 0 是合法值（永久保留）；负数与写错的值回落到默认 30 天。
    artifactRetentionDays: sanitizeRetentionDays(source.artifactRetentionDays, base.artifactRetentionDays),
    // 审计保留（A-410）。同一套「0 = 永久」语义，上限放到 3650 天。
    auditRetentionDays: sanitizeRetentionDays(source.auditRetentionDays, base.auditRetentionDays),
    synthesizeByDefault:
      source.synthesizeByDefault === undefined
        ? base.synthesizeByDefault
        : Boolean(source.synthesizeByDefault),
    qualityModelReview:
      source.qualityModelReview === undefined ? base.qualityModelReview : Boolean(source.qualityModelReview),
    // 安全开关只认严格的 true：字符串 "false"、1、"no" 都不该把「启动时自动起
    // CLI 进程」这件事打开。这不是宽容解析的场合。
    autoResume: source.autoResume === undefined ? base.autoResume : source.autoResume === true,
    // 1..5：0 会让「自动恢复」永远不跑，>5 又等于无限重试，都拒绝。
    maxAutoAttempts: clampInt(source.maxAutoAttempts, 1, 5, base.maxAutoAttempts),
    // 沙箱是安全开关：非法 mode 回落到 off（不是 required），并把原因留给调用方；
    // allowNetwork 只认严格 false——「关掉网络」这种事不能靠字符串推断。
    sandbox: normalizeSandboxPolicy(source.sandbox, base.sandbox),
    // 批次 7：非法值回落默认 shared（设置 PATCH 路由会另行 400 拒绝显式非法值）。
    workspaceIsolation: normalizeWorkspaceIsolation(source.workspaceIsolation, base.workspaceIsolation),
    resourceLimits: normalizeResourceLimits(source.resourceLimits, base.resourceLimits),
    // 只认三个已知值；写错就回落到默认，避免一个拼写错误把「不检查」静默生效。
    citationPolicy: ['warn', 'strict', 'off'].includes(source.citationPolicy)
      ? source.citationPolicy
      : base.citationPolicy,
    // 只认真正的 true：字符串 "false"、1、"on" 都不该把这道闸打开。
    allowFullAccess: source.allowFullAccess === true,
    budget: {
      policy: normalizePolicy(source.budget?.policy, base.budget.policy),
      // 写错的项归一化成 null（= 这一项不限制），而不是 0。0 会让每一次运行
      // 一开头就被判超限，用户只会看到「预算用尽」却查不到是谁设的。
      limits: normalizeLimits(source.budget?.limits || {}),
    },
    decisionGate: sanitizeDecisionGateSettings(source.decisionGate),
    events: sanitizeEventsSettings(source.events),
    empiricalScoring: sanitizeEmpiricalScoring(source.empiricalScoring),
    safetyBaseline: sanitizeSafetyBaseline(source.safetyBaseline),
    // 旧版全局透传的存档。runner 只读每个 Harness 自己的清单，这一项
    // 永远不参与 spawn；留着是为了在界面上说清「它们已经不再生效」。
    legacyEnvPassthrough: sanitizeEnvNames(source.legacyEnvPassthrough),
    stepOutputLimitChars: clampInt(
      source.stepOutputLimitChars,
      100_000,
      2_000_000,
      base.stepOutputLimitChars,
    ),
    autoCheckUpdates:
      typeof source.autoCheckUpdates === 'boolean' ? source.autoCheckUpdates : base.autoCheckUpdates,
    planner: sanitizePlannerSettings(source.planner),
    simpleAutoRun: source.simpleAutoRun !== false,
    onboarding: sanitizeOnboardingSettings(source.onboarding),
  };
}

/** 参数覆盖：null 清掉；旧默认值不再写回；返回「模型名还用不用得上」。 */
function applyArgsOverride(next, preset, patch) {
  // args / command 传 null 表示「清掉这条覆盖」，回落到预设原值。
  // 参数必须先落位：下面判断「模型名还用不用得上」，要看保存之后的样子。
  // 用改之前的参数判断会犯两个反向的错——同一次提交里加 {model} 和模型名被
  // 误拒，删掉 {model} 时又留着一条用不上的模型名。
  if (patch?.args === null) delete next.args;
  else if (Array.isArray(patch?.args) && patch.args.length) {
    const args = sanitizeStaticArgs(patch.args);
    // 旧默认值不该再被写回去，否则每次保存都把「禁用工具」重新钉上。
    if (args && args.length && isLegacyToolsDisabled(preset, args)) delete next.args;
    else if (args && args.length) next.args = args;
  }
  const effectiveArgs = next.args || preset.args;
  const modelApplies = modelAppliesTo(preset, effectiveArgs);
  return modelApplies;
}

/** 模型名：换成没有落地方式的名字要拒绝；删掉 {model} 时静默收掉。 */
function applyModelOverride(next, patch, current, modelApplies) {
  if (typeof patch?.model === 'string') {
    const model = sanitizeModel(patch.model);
    // 换成另一个名字、又没有落地方式时直接拒绝：界面上写着在用某个模型，
    // 实际请求根本没带这个值，是最难自查的一类失败。
    // 但值没变、只是跟着表单一起回来的，说明用户正在删掉 {model}：
    // 那不是「设置模型」，静默丢掉即可。
    if (model && model !== current.model && !modelApplies) {
      throw new HttpError(400, '这个 Harness 不支持设置模型名', 'model_not_supported');
    }
    if (model && modelApplies) next.model = model;
    else delete next.model;
  }
  // 参数里已经不剩 {model} 了，留着的模型名就是死配置。
  if (next.model && !modelApplies) delete next.model;
}

/** 接口地址：null/空串回落官方；没有开关的预设直接拒绝。 */
function applyBaseUrlOverride(next, preset, patch) {
  // 传 null 或空串都表示「用回官方地址」。
  if (patch?.baseUrl === null) delete next.baseUrl;
  else if (typeof patch?.baseUrl === 'string') {
    const text = patch.baseUrl.trim();
    if (!text) delete next.baseUrl;
    else {
      // 没有地址开关的 Harness 收下这个值，只会变成看不见、用不上、
      // 也清不掉的死配置，所以同样直接拒绝。
      if (!preset.baseUrlEnv) {
        throw new HttpError(400, '这个 Harness 没有可用的接口地址开关', 'base_url_unsupported');
      }
      const parsed = parseBaseUrl(text);
      // 非空但格式不对时必须报出来。静默丢弃会让界面显示「已保存」、
      // 实际还跑在官方地址上，是最难自查的一类失败。
      if (!parsed.url) throw new HttpError(400, parsed.message, parsed.code);
      next.baseUrl = parsed.url;
    }
  }
}

/** 安装目录：null 或空串清掉；保存时必须指向真实存在的目录。 */
function applyInstallDirOverride(next, patch) {
  if (patch?.installDir === null) {
    delete next.installDir;
    return;
  }
  if (typeof patch?.installDir !== 'string') return;
  const raw = patch.installDir.trim();
  if (!raw) {
    delete next.installDir;
    return;
  }
  const dir = sanitizeInstallDir(raw);
  if (!dir) {
    throw new HttpError(400, '安装目录必须是绝对路径，且不能包含引号、% 或换行', 'install_dir_invalid');
  }
  let ok = false;
  try {
    ok = existsSync(dir) && statSync(dir).isDirectory();
  } catch {
    ok = false;
  }
  // 存一条不存在的路径只会让界面永远显示「未安装」，不如当场说清楚。
  if (!ok) throw new HttpError(400, '这个安装目录不存在，或不是目录', 'install_dir_missing');
  next.installDir = dir;
}

/** 布局入口是否声明了与预设命令不同的启动模板（如 codex 的 `{entry}`）。 */
function hasDistinctLayoutCommand(preset) {
  return (Array.isArray(preset?.entryCandidates) ? preset.entryCandidates : []).some(
    (spec) =>
      spec &&
      typeof spec === 'object' &&
      typeof spec.command === 'string' &&
      spec.command.trim() !== '' &&
      spec.command.trim() !== String(preset.command || '').trim(),
  );
}

/**
 * 提交的命令等于预设自带默认命令（如详情页原样提交的 `claude` / `codex`）→ 视为
 * 未修改，不落成覆盖。否则 `commandOverridden` 会变成 true，把手选安装目录 /
 * 全机扫描找到的绝对路径顶回命令名，而命令名只查 PATH，检测立刻变「未安装」。
 *
 * 例外：布局预设的默认模板与预设命令不同（codex 的 `{entry}` vs `codex`）时，
 * 用户特意填回 `codex` 是在要求强制走 PATH 版本，这个覆盖要保留。
 */
function isDefaultPresetCommand(preset, command) {
  const base = typeof preset?.command === 'string' ? preset.command.trim() : '';
  if (!base || command !== base) return false;
  return !hasDistinctLayoutCommand(preset);
}

/** 启动命令：等于当前可执行文件或预设默认命令时按「恢复默认」处理。 */
function applyCommandOverride(next, preset, patch) {
  if (patch?.command === null) delete next.command;
  else if (typeof patch?.command === 'string' && patch.command.trim()) {
    const command = sanitizeCommand(patch.command);
    // 表单里「启动命令」显示的就是 harness.command，对 workbuddy 这类
    // command 取 process.execPath 的预设来说，它天生就是一个绝对路径。
    // 用户只改模型名/超时也会把它一起提交回来，这时落库毫无意义，
    // 反而会在下次换安装位置后变成一条指向空路径的覆盖。
    // 等于当前可执行文件 / 布局模板 / 预设默认命令时按「恢复默认」处理。
    if (
      command &&
      (isStaleSelfCommand(preset, command) ||
        isLayoutTemplateCommand(command) ||
        isDefaultPresetCommand(preset, command))
    ) {
      delete next.command;
    } else if (command) next.command = command;
  }
}

/** 协议转译：地址没了就一起收掉，避免「开着但没地方转发」。 */
function applyBridgeOverride(next, preset, patch) {
  // 转译开关必须在 baseUrl 之后判定：它要的上游就是这个地址。
  // 地址被清空时连同开关一起收掉，否则会留下一条「打开着但没地方转发」的配置，
  // 用户下次跑起来只看到一句 503，很难联想到是这里。
  if (!next.baseUrl) {
    delete next.bridge;
    delete next.bridgeMode;
  }
  if (patch?.bridgeMode === 'auto' || patch?.bridgeMode === 'on' || patch?.bridgeMode === 'off') {
    const mode = patch.bridgeMode;
    if (mode === 'on') {
      if (!bridgeAppliesTo(preset)) {
        throw new HttpError(400, '这个 Harness 用不上协议转译', 'bridge_unsupported');
      }
      if (!next.baseUrl) {
        throw new HttpError(400, '先填接口地址：转译层要知道往哪里转发', 'bridge_needs_base_url');
      }
    }
    next.bridgeMode = mode;
    // 新字段优先，避免旧值继续覆盖自动判断。
    delete next.bridge;
  } else if (typeof patch?.bridge === 'boolean') {
    if (patch.bridge) {
      if (!bridgeAppliesTo(preset)) {
        throw new HttpError(400, '这个 Harness 用不上协议转译', 'bridge_unsupported');
      }
      if (!next.baseUrl) {
        throw new HttpError(400, '先填接口地址：转译层要知道往哪里转发', 'bridge_needs_base_url');
      }
      next.bridge = true;
      delete next.bridgeMode;
    } else {
      delete next.bridge;
      delete next.bridgeMode;
    }
  }
}

/** 传输方式、环境变量与超时。 */
function applyTransportOverride(next, patch) {
  const transport = sanitizePromptTransport(patch?.promptTransport ?? patch?.promptMode);
  if (transport) next.promptTransport = transport;
  // 传 null 表示「清空这份授权」，空数组同义：两者都回到「一个都不额外透传」。
  if (patch?.envPassthrough === null) delete next.envPassthrough;
  else if (Array.isArray(patch?.envPassthrough)) {
    const names = sanitizeEnvNames(patch.envPassthrough);
    if (names.length) next.envPassthrough = names;
    else delete next.envPassthrough;
  }
  if (patch?.envBlocked === null) delete next.envBlocked;
  else if (Array.isArray(patch?.envBlocked)) {
    const names = sanitizeEnvNames(patch.envBlocked, 16);
    if (names.length) next.envBlocked = names;
    else delete next.envBlocked;
  }
  if (Number.isFinite(Number(patch?.timeoutMs))) {
    next.timeoutMs = clampInt(patch.timeoutMs, 10_000, 3_600_000, 300_000);
  }
}

export class ConfigStore {
  constructor(file = CONFIG_FILE, capabilitiesFile = CAPABILITIES_FILE, mcpClientsFile = '') {
    this.file = file;
    // #load() 会把「旧版本写下的默认值」丢掉并把这里置位，构造函数末尾再回写。
    // 不回写的话有两个后果：每次启动都要重判一遍；更要紧的是配置文件里
    // 那条 `--tools ""` 会一直躺着，看代码的人会以为「禁用工具」仍然生效。
    this.rewriteNeeded = false;
    // MCP 权限表单独一份文件（A-402）。
    //
    // 为什么不放 config.json：桌面端的 ConfigStore 是长生命周期的，而
    // `save()` 整份写 `data`。用户用 CLI 收紧或删除一个客户端之后，桌面端
    // 任何一次「保存设置」都会把内存里的旧权限表写回去——撤销被无声复活，
    // 而 mcp 进程拿到的还是旧权限。拆出去之后，settings 的写入永远不会碰它。
    this.mcpFile = mcpClientsFile || path.join(path.dirname(file), 'mcp-clients.json');
    this.legacyMcp = null;
    // 最近一次异步探测的可用性摘要（只含 id/name/detected/enabled，不含命令或凭据）。
    // 草稿修补需要同步判断哪些 Harness 真的装在本机，不能把 mergeHarnesses()
    // 里尚未探测的预设（detected 为 undefined）当成都已安装。
    // 配置变更会递增代数并清空摘要；在途异步探测只在代数未变时回写，避免旧结果覆盖新配置。
    this.inspectedHarnesses = null;
    this.harnessesGeneration = 0;
    this.data = this.#load();
    this.mcp = { clients: this.#loadMcpClients() };
    if (this.rewriteNeeded) {
      try {
        this.save();
      } catch {
        // 只读安装、文件被占用时不该让应用起不来：内存里已经是清理过的结果，
        // 这一次照常可用，下一次启动再试。
      }
    }
    // 由 core 装配时挂进来。这里只反向问它「这个 Harness 现在该用哪个地址」，
    // 不反过来管它的生命周期。
    this.bridge = null;
    // 能力画像缓存：构造时读一次盘，之后探测结果直接覆盖写。
    // 它与 config.json 分家——「恢复默认配置」不该把花了十几秒测出来的画像清空。
    this.capabilityCache = new CapabilityCache(capabilitiesFile);
  }

  /** 配置（Harness 覆盖/自定义/启停等）一旦落盘，旧探测摘要立即失效。 */
  #invalidateHarnesses() {
    this.inspectedHarnesses = null;
    this.harnessesGeneration += 1;
  }

  /**
   * 同步读取最近一次探测的可用性摘要（返回拷贝，调用方改不坏缓存）。
   * 尚未探测过时退回一次同步、不跑 --version 的命令解析探测；失败返回空数组（fail-closed）。
   */
  cachedHarnesses() {
    if (Array.isArray(this.inspectedHarnesses) && this.inspectedHarnesses.length) {
      return this.inspectedHarnesses.map((item) => ({ ...item }));
    }
    try {
      const summary = this.listHarnesses({ probe: false }).map((item) => ({
        id: item.id,
        name: item.name || item.id,
        detected: item.detected === true && item.enabled !== false,
        enabled: item.enabled !== false,
      }));
      // 探测一次即记住；后续配置变更经 save() 失效，不重复阻塞调用路径。
      if (summary.length) this.inspectedHarnesses = summary.map((item) => ({ ...item }));
      return summary;
    } catch {
      return [];
    }
  }

  /**
   * 读权限表：独立文件优先；没有就尝试从旧 config.json 迁移一次。
   *
   * 迁移后把 config.json 里的旧字段清掉（`rewriteNeeded`），否则每次启动
   * 都会重新尝试，而且「config.json 里明明还写着」会让排查的人以为它仍然生效。
   */
  #loadMcpClients() {
    const raw = readJsonFile(this.mcpFile, null);
    if (raw && typeof raw === 'object' && Array.isArray(raw.clients)) {
      // 独立文件已在，旧字段还留着：清掉它，避免「config.json 里写着、实际不生效」。
      if (this.legacyMcp) this.rewriteNeeded = true;
      return sanitizeMcpClients(raw.clients);
    }
    const legacy = this.legacyMcp;
    if (!legacy || !Array.isArray(legacy.clients) || !legacy.clients.length) return [];
    const migrated = sanitizeMcpClients(legacy.clients);
    if (!migrated.length) {
      // 旧字段里全是非法项，没有可迁移的内容；允许清掉。
      this.rewriteNeeded = true;
      return [];
    }
    try {
      atomicWriteJson(this.mcpFile, { version: 1, clients: migrated }, 0o600);
    } catch {
      // 写不进去时仍返回内存里的结果，但**不能**清掉 config.json 里的旧字段：
      // 那会让下一次启动找不到任何权限，等于把用户的配置删了。下次再迁。
      return migrated;
    }
    this.rewriteNeeded = true;
    return migrated;
  }

  #load() {
    const raw = readJsonFile(this.file, null);
    const source = raw && typeof raw === 'object' ? raw : {};
    const rawSettings = source.settings && typeof source.settings === 'object' ? source.settings : {};
    // 3.x：此前 empiricalScoring.assignInfluence 被策略强制固定为 off（用户无从选择），
    // 旧版配置里落盘的 off 是旧默认值而不是用户选择；升级到 v2 一次性迁移为默认 assist。
    // v2 之后用户显式切换并保存的 off 会原样保留。
    if (
      Number(source.version || 0) < 2 &&
      rawSettings.empiricalScoring &&
      typeof rawSettings.empiricalScoring === 'object' &&
      rawSettings.empiricalScoring.assignInfluence !== 'assist'
    ) {
      rawSettings.empiricalScoring = { ...rawSettings.empiricalScoring, assignInfluence: 'assist' };
      this.rewriteNeeded = true;
    }
    // 旧版全局 envPassthrough 迁移：原文搬进 legacyEnvPassthrough 存档，
    // 但绝不复制给任何 Harness —— 那会把「用户当年为某一个 CLI 放行过
    // GITHUB_TOKEN」变成「所有 CLI 都能读到」。要生效就逐个 Harness 重新授权。
    const legacyEnv = sanitizeEnvNames(rawSettings.envPassthrough);
    if (legacyEnv.length) {
      rawSettings.legacyEnvPassthrough = [
        ...new Set([...sanitizeEnvNames(rawSettings.legacyEnvPassthrough), ...legacyEnv]),
      ];
      delete rawSettings.envPassthrough;
      this.rewriteNeeded = true;
    }
    // 旧 fullAccess 是「一开全开」的全局授权，新版拆成能力开关 + 单任务确认。
    // 迁移只保留意图（允许用户申请），不会给任何一次运行自动发放权限。
    if (rawSettings.fullAccess !== undefined) {
      if (rawSettings.allowFullAccess === undefined) {
        rawSettings.allowFullAccess = rawSettings.fullAccess === true;
      }
      delete rawSettings.fullAccess;
      this.rewriteNeeded = true;
    }
    const custom = Array.isArray(source.custom)
      ? source.custom.map(sanitizeCustomHarness).filter(Boolean).slice(0, 24)
      : [];
    const overrides = {};
    if (source.overrides && typeof source.overrides === 'object') {
      for (const [id, value] of Object.entries(source.overrides)) {
        if (!/^[A-Za-z0-9_-]{1,40}$/.test(id) || !value || typeof value !== 'object') continue;
        // 逐项判断后再赋值：把非法值写成 `command: undefined` 会让
        // `'command' in override` 为真，界面据此显示「恢复默认」，
        // 但实际并没有任何覆盖项可恢复。
        const preset = PRESETS.find((item) => item.id === id);
        const entry = {};
        if (typeof value.enabled === 'boolean') entry.enabled = value.enabled;
        const command = sanitizeCommand(value.command);
        // 历史脏数据在这里自愈：旧版本保存过一次就会把 process.execPath 存成绝对
        // 路径，换安装位置后它指向空路径；详情页保存过一次还会把布局模板 `{entry}`
        // 存成覆盖，换掉布局后占位符永远填不上。丢掉它们，command 回落到预设的动态值。
        if (
          command &&
          !isStaleSelfCommand(preset, command) &&
          !isLayoutTemplateCommand(command) &&
          !isDefaultPresetCommand(preset, command)
        ) {
          entry.command = command;
        } else if (command) this.rewriteNeeded = true;
        const installDir = preset ? sanitizeInstallDir(value.installDir) : undefined;
        if (installDir) entry.installDir = installDir;
        else if (typeof value.installDir === 'string' && value.installDir.trim()) this.rewriteNeeded = true;
        const args = sanitizeStaticArgs(value.args);
        if (args && args.length) {
          if (isLegacyToolsDisabled(preset, args)) this.rewriteNeeded = true;
          else entry.args = args;
        }
        const model = sanitizeModel(value.model);
        if (model) entry.model = model;
        const baseUrl = sanitizeBaseUrl(value.baseUrl);
        if (baseUrl) entry.baseUrl = baseUrl;
        // 转译层：旧配置里的布尔开关迁移成三档。以前打开过的，现在交给
        // 自动判断（协议不匹配才开）；显式关掉的保持关闭，尊重用户意图。
        if (value.bridgeMode === 'auto' || value.bridgeMode === 'on' || value.bridgeMode === 'off') {
          entry.bridgeMode = value.bridgeMode;
        } else if (value.bridge === true && baseUrl) {
          entry.bridgeMode = 'auto';
          this.rewriteNeeded = true;
        } else if (value.bridge === false) {
          entry.bridgeMode = 'off';
          this.rewriteNeeded = true;
        }
        // 旧字段 promptMode 一并接住：配置里写的是 'arg'，归一化成 'argv'。
        const transport = sanitizePromptTransport(value.promptTransport ?? value.promptMode);
        if (transport) entry.promptTransport = transport;
        if (Array.isArray(value.envPassthrough))
          entry.envPassthrough = sanitizeEnvNames(value.envPassthrough);
        if (Array.isArray(value.envBlocked)) entry.envBlocked = sanitizeEnvNames(value.envBlocked, 16);
        if (Number.isFinite(Number(value.timeoutMs))) {
          entry.timeoutMs = clampInt(value.timeoutMs, 10_000, 3_600_000, 300_000);
        }
        // 全部字段都被判定为非法时不留空对象：`{}` 会让 `'command' in override`
        // 这类判断在别处留下歧义，配置文件里攒一堆空壳也没法看。
        if (Object.keys(entry).length) overrides[id] = entry;
      }
    }
    // MCP 权限表已经搬到独立文件；这里只记下旧字段，是否清掉由迁移是否
    // 真的写盘成功决定（见 #loadMcpClients）。
    this.legacyMcp = source.mcp && typeof source.mcp === 'object' ? source.mcp : null;

    return {
      version: CONFIG_VERSION,
      settings: sanitizeSettings(source.settings),
      secrets: sanitizeSecrets(source.secrets),
      overrides,
      custom,
    };
  }

  get settings() {
    return this.data.settings;
  }

  /** 已配置的 MCP 客户端权限表。永远返回数组，调用方不必判空。 */
  get mcpClients() {
    return Array.isArray(this.mcp?.clients) ? this.mcp.clients : [];
  }

  #saveMcp() {
    atomicWriteJson(this.mcpFile, { version: 1, clients: this.mcpClients }, 0o600);
  }

  /**
   * 新增或更新一个 MCP 客户端。
   *
   * 返回 `{ before, client, created }`：权限变更是安全事件，调用方要拿
   * before/after 写审计，这里不能只回一个 bool。
   */
  upsertMcpClient(raw) {
    const client = sanitizeMcpClient(raw);
    if (!client)
      throw new HttpError(400, 'MCP 客户端配置不合法：id 只允许小写字母、数字、- 和 _', 'mcp_client_invalid');
    if (client.id === 'default') {
      // default 是内置身份，不能被外部配置覆盖——否则「没指定客户端」的
      // 含义会随配置漂移，审计里也分不清是内置还是自建。
      throw new HttpError(400, 'default 是内置身份，不能覆盖；请为客户端另取一个 id', 'mcp_client_reserved');
    }
    const list = this.mcpClients.slice();
    const index = list.findIndex((item) => item.id === client.id);
    const before = index >= 0 ? list[index] : null;
    if (index >= 0) list[index] = client;
    else {
      if (list.length >= MAX_MCP_CLIENTS) {
        throw new HttpError(400, `MCP 客户端最多 ${MAX_MCP_CLIENTS} 个`, 'mcp_client_limit');
      }
      list.push(client);
    }
    this.mcp = { clients: list };
    this.#saveMcp();
    return { before, client, created: index < 0 };
  }

  removeMcpClient(id) {
    const wanted = typeof id === 'string' ? id.trim().toLowerCase() : '';
    if (!wanted || wanted === 'default') {
      throw new HttpError(400, '不能删除内置的 default 身份', 'mcp_client_reserved');
    }
    const list = this.mcpClients.slice();
    const index = list.findIndex((item) => item.id === wanted);
    if (index < 0) throw new HttpError(404, '找不到这个 MCP 客户端配置', 'mcp_client_missing');
    const [before] = list.splice(index, 1);
    this.mcp = { clients: list };
    this.#saveMcp();
    return { before };
  }

  save() {
    // 任何配置落盘都可能改变某个 Harness 的安装/启停/命令解析结果，旧摘要立即失效。
    this.#invalidateHarnesses();
    atomicWriteJson(this.file, this.data, 0o600);
  }

  updateSettings(patch) {
    const merged = { ...this.data.settings, ...(patch || {}) };
    // 旧客户端（CLI / MCP）还在发 fullAccess。语义已经从「一开全开」
    // 收窄成「允许用户为单次任务申请」，这里只做字段改名，不发放权限。
    if (patch && patch.fullAccess !== undefined && patch.allowFullAccess === undefined) {
      merged.allowFullAccess = patch.fullAccess === true;
    }
    const roots = asStringArray(merged.workspaceRoots, { maxItems: 8, maxLength: 400 }) || [];
    // 读配置时非法值静默丢弃就够了；用户主动提交时必须给出原因，
    // 否则界面上会出现「填了却被悄悄改回默认」的困惑。
    for (const root of roots) {
      if (isTooBroadRoot(root)) {
        // 文案固定，不把路径拼进去：i18n 按中文原文匹配，拼接后英文界面
        // 就翻不了。前端本来就知道用户刚填的是哪一项。
        throw new HttpError(400, '设为工作区的目录范围过大，等于取消白名单', 'root_too_broad');
      }
    }
    this.data.settings = sanitizeSettings(merged);
    this.save();
    return this.data.settings;
  }

  updateOverride(id, patch) {
    const preset = PRESETS.find((item) => item.id === id);
    if (!preset) return null;
    const current = this.data.overrides[id] || {};
    const next = { ...current };
    if (typeof patch?.enabled === 'boolean') next.enabled = patch.enabled;
    const modelApplies = applyArgsOverride(next, preset, patch);
    applyModelOverride(next, patch, current, modelApplies);
    applyBaseUrlOverride(next, preset, patch);
    applyInstallDirOverride(next, patch);
    applyCommandOverride(next, preset, patch);
    // 转译开关必须在 baseUrl 之后判定：它要的上游就是这个地址。
    applyBridgeOverride(next, preset, patch);
    applyTransportOverride(next, patch);
    // 全部字段都清掉时不留空对象：`'command' in override` 之类的判断会被
    // 一个空壳带偏，配置文件里攒一堆 `{}` 也没法看。
    if (Object.keys(next).length) this.data.overrides[id] = next;
    else delete this.data.overrides[id];
    this.save();
    return next;
  }

  addCustom(raw) {
    const harness = sanitizeCustomHarness(raw);
    if (!harness) return null;
    // 参数里没有 {model} 的，模型名存下来也用不上，直接丢掉。
    // 与 updateCustom 同口径，避免新建时先塞进一条死配置。
    if (harness.model && !modelAppliesTo({}, harness.args)) delete harness.model;
    this.data.custom.push(harness);
    this.save();
    return harness;
  }

  removeCustom(id) {
    const before = this.data.custom.length;
    this.data.custom = this.data.custom.filter((item) => item.id !== id);
    if (this.data.custom.length === before) return false;
    delete this.data.overrides[id];
    this.save();
    return true;
  }

  /**
   * 改写一个已有的自定义 Harness。名称和命令是必填项，
   * 调用方只传要改的字段，其余沿用原值。
   */
  updateCustom(id, patch) {
    const index = this.data.custom.findIndex((item) => item.id === id);
    if (index === -1) return null;
    const current = this.data.custom[index];
    // 自定义 Harness 没有环境变量通道，模型名只能靠参数里的 {model}。
    // 判定要用「保存之后的参数」：用户可能在同一次提交里既加 {model} 又填模型名。
    const nextArgs =
      Array.isArray(patch?.args) && patch.args.length
        ? (sanitizeStaticArgs(patch.args) ?? current.args)
        : current.args;
    const modelGiven = typeof patch?.model === 'string' ? patch.model.trim() : '';
    // 换成另一个名字、又没有落地方式才拒绝。值没变说明用户正在删 {model}，
    // 那不是「设置模型」，放行之后下面会把用不上的值丢掉。
    if (modelGiven && modelGiven !== (current.model || '') && !modelAppliesTo({}, nextArgs)) {
      throw new HttpError(400, '这个 Harness 不支持设置模型名', 'model_not_supported');
    }
    const merged = sanitizeCustomHarness({
      ...current,
      ...(patch && typeof patch === 'object' ? patch : {}),
      id: current.id,
    });
    if (!merged) return null;
    // sanitizeCustomHarness 会重新生成 id，这里必须钉回原值。
    merged.id = current.id;
    // 参数里已经没有 {model} 了，这个模型名就用不上，不留死配置。
    if (merged.model && !modelAppliesTo({}, merged.args)) delete merged.model;
    this.data.custom[index] = merged;
    this.save();
    return merged;
  }

  isCustom(id) {
    return this.data.custom.some((item) => item.id === id);
  }

  /** 前端只能看到「哪些密钥已配置」，永远拿不到密钥本身。 */
  secretsSummary() {
    const out = {};
    for (const key of SECRET_KEYS) out[key] = Boolean(this.data.secrets[key]);
    return out;
  }

  /** 传空字符串即删除该密钥。 */
  setSecret(key, value) {
    if (!SECRET_KEYS.has(key)) return null;
    const clean = sanitizeSecretValue(value);
    if (clean) this.data.secrets[key] = clean;
    else delete this.data.secrets[key];
    this.save();
    return { key, configured: Boolean(clean) };
  }

  /** G3.2：规划 API Key 只供服务端规划客户端读取，绝不通过任何 API 回传。 */
  plannerApiKey() {
    const raw = this.data?.secrets?.ICOLINK_PLANNER_API_KEY;
    return typeof raw === 'string' ? raw.trim() : '';
  }

  /**
   * 只做「配置合并」，不碰进程。
   *
   * 合并是纯计算，探测要起子进程——把两者拆开，才能只跑一次合并、
   * 让探测并发跑（或干脆复用缓存），而不是每个 Harness 串一条 `--version`。
   */
  mergeHarnesses() {
    const all = [...PRESETS, ...this.data.custom];
    return all.map((preset) => {
      const override = this.data.overrides[preset.id] || {};
      // 自定义地址与模型只在预设声明了对应变量名时才注入。声明是逐个人工核对过
      // 的（见 registry.js 里的注释），没核对的 Harness 不写——把值塞进一个
      // CLI 根本不读的变量，只会让界面看起来配置成功、实际毫无作用。
      const env = { ...(preset.env || {}) };
      if (preset.baseUrlEnv && override.baseUrl) env[preset.baseUrlEnv] = override.baseUrl;
      if (preset.modelEnv && override.model) env[preset.modelEnv] = override.model;
      // 完全访问不再在合并阶段改 args：它是「单次运行」的授权，由编排层在
      // 真正要跑的那一刻按 run.permission 计算（见 orchestrator）。合并阶段
      // 只回放用户配置，详情页看到的也就是原样的参数。
      const baseArgs = override.args || preset.args;
      const merged = {
        ...preset,
        ...override,
        args: baseArgs,
        command: override.command || preset.command,
        // 预设原始模板与覆盖标记：materialize() 按安装布局切换默认命令/参数时，
        // 既要知道布局默认值（同一预设的不同入口可能用不同参数），也不能顶掉
        // 用户显式保存过的启动命令 / 参数。
        baseArgs: Array.isArray(preset.args) ? [...preset.args] : preset.args,
        baseCommand: preset.command,
        argsOverridden: Array.isArray(override.args),
        commandOverridden: typeof override.command === 'string' && override.command.trim() !== '',
        promptTransport: override.promptTransport || preset.promptTransport || 'argv',
        // 每个 Harness 自己的一份授权；没有就是空数组，等于只继承系统白名单。
        envPassthrough: override.envPassthrough ?? preset.envPassthrough ?? [],
        envBlocked: override.envBlocked ?? preset.envBlocked ?? [],
        timeoutMs: override.timeoutMs || preset.timeoutMs,
        enabled: typeof override.enabled === 'boolean' ? override.enabled : undefined,
      };
      if (Object.keys(env).length) merged.env = env;
      else delete merged.env;
      return { merged, override };
    });
  }

  /** 探测完之后补上「前端要用、但探测本身算不出来」的那几个判断。 */
  decorateHarness(inspected, merged, override) {
    // 这个 Harness 到底会不会用上配的模型名。前端据此决定模型输入框
    // 可不可编辑、状态行该写模型名还是「由 Harness 自己决定」。
    const modelApplies = modelAppliesTo(merged, merged.args);
    const bridgeApplies = bridgeAppliesTo(merged);
    // 转译默认按「provider 协议 vs 端点协议」自动决定，on/off 只是覆盖。
    const plan = bridgePlan(merged, override);
    // 能力画像：有落盘结果就回放它，没有就先拿预设里的声明拼一份。
    // 这里刻意不触发探测——列表页每次刷新都跑十个 --help，没人受得了；
    // 真正读 help 只发生在用户点「检测能力」时。
    const stored = this.capabilityCache.get(inspected.id);
    const profile =
      stored ||
      buildProfile({
        harnessId: inspected.id,
        declared: declaredFromPreset(merged),
        version: inspected.version,
      });
    // P1-5：版本兼容状态只基于本地探测版本与已有能力画像/运行时自检，
    // 没有已验证版本表时不编造「已验证」。
    const compatibility = compatibilityStatus({ version: inspected.version, profile: stored });
    const counts = capabilityEvidenceCounts(profile);
    return {
      ...inspected,
      // 用不上的模型名不留在结果里：界面显示一个「正在用」的名字其实是假的，
      // 比空着更糟。配置里的原值不动，等参数里出现 {model} 时它会重新生效。
      model: modelApplies ? inspected.model || '' : '',
      modelApplies,
      // 转译层：applies 决定界面上有没有这个开关，on 是它现在开着没有。
      bridgeApplies,
      bridgeSuggested: plan.auto,
      bridgeMode: plan.mode,
      bridgeAuto: plan.auto,
      bridgeReason: plan.reason,
      bridge: plan.on,
      enabled: merged.enabled ?? (inspected.detected && inspected.probeOk),
      // 详情页的「恢复默认」靠这个判据出现：只改过超时/模型名时，
      // 重置命令与参数没有意义，按钮就没必要露出来。
      launchOverridden: 'command' in override || 'args' in override,
      // 只给统计，完整画像走单独接口：九项 × 十个 Harness 全塞进 /api/state
      // 会让每次轮询多背十几 KB，而用户一次只看一个详情页。
      capabilitySummary: {
        ...summarizeProfile(profile),
        // 4B 兼容矩阵/详情页的细分证据计数：declared 保持原有口径（含声明不支持），
        // 这里额外给出声明支持与明确不支持的拆分。
        proven: counts.proven,
        declaredSupported: counts.declared,
        absent: counts.absent,
        source: profile.source,
        at: profile.at || '',
        stale: profileIsStale(profile, inspected.version),
        compatibility,
        // 运行时自检（O-204）：与「帮助里有没有这个参数」分开显示。
        // 没有记录就是 null，界面不该画成「已验证」。
        runtime: profile.runtime || null,
        runtimeNote: profile.runtime ? describeSelfCheck(profile.runtime) : '',
      },
      compatibility,
    };
  }

  /**
   * 汇总探测结果，附带当前可用的密钥。同步：给脚本、单测和 MCP 用。
   *
   * @param {{probe?: boolean}} [options] `probe: false` 只确认命令能解析，不起子进程
   * @returns {import('./types.js').HarnessProfile[]}
   */
  listHarnesses(options = {}) {
    const context = { secrets: this.data.secrets };
    return this.mergeHarnesses().map(({ merged, override }) =>
      this.decorateHarness(inspectHarness(merged, context, options), merged, override),
    );
  }

  /**
   * 全部 Harness 的逐项能力画像（同步，不探测、不落盘）。
   *
   * 和 `capabilitySummary` 的分工：摘要够界面显示「6/9 已确认」，但分配器要
   * 逐项判断任务的 `requires`，必须拿到完整的 entries。
   *
   * 这里**绝不触发探测**：`probeHarnessCapabilities` 会起子进程读 help，一次
   * 十几秒。分配发生在每次派活时，那个代价不可接受。也只回放已有结果：没测过
   * 的用预设声明拼一份，于是它的未测项是 unknown——分配器会当成「不知道」
   * 而不是「不支持」，这正是我们要的语义。
   */
  capabilityProfiles() {
    const out = {};
    for (const { merged } of this.mergeHarnesses()) {
      const stored = this.capabilityCache.get(merged.id);
      out[merged.id] =
        stored ||
        buildProfile({
          harnessId: merged.id,
          declared: declaredFromPreset(merged),
          version: '',
        });
    }
    return out;
  }

  /**
   * 并发探测版：界面和 HTTP 接口走这条。
   *
   * 十个 Harness 串行跑 `--version` 实测约 900 ms，而且是 spawnSync——
   * 那 900 ms 里事件循环是死的，正在流式输出的会话会整段停住。
   * 并发之后等的是「最慢的那一个」。
   *
   * 但「同时」不等于「同一拍」：Windows 上每次 CreateProcess 本体也要
   * 十毫秒级，十个挤在同一个微任务里连着起，照样能拼出一次上百毫秒的卡顿。
   * 所以每起一个就让出一拍——总时长几乎不变，单次停顿落到一个进程的量级。
   */
  async listHarnessesAsync() {
    const generation = this.harnessesGeneration || 0;
    const context = { secrets: this.data.secrets };
    const pending = [];
    for (const { merged, override } of this.mergeHarnesses()) {
      pending.push(
        inspectHarnessAsync(merged, context).then((inspected) =>
          this.decorateHarness(inspected, merged, override),
        ),
      );
      await new Promise((resolve) => setImmediate(resolve));
    }
    const results = await Promise.all(pending);
    // 探测期间配置被改过（覆盖/启停/自定义）就丢弃这次结果，不把旧可用性写回缓存。
    if ((this.harnessesGeneration || 0) === generation) {
      this.inspectedHarnesses = results.map((item) => ({
        id: item.id,
        name: item.name || item.id,
        detected: item.detected === true && item.enabled !== false,
        enabled: item.enabled !== false,
      }));
    }
    return results;
  }

  /**
   * 读一次 --help，生成能力画像并落盘（O-203 / O-204）。
   *
   * 与列表探测分开：列表只跑 --version（3.5 秒上限），这里跑 --help。
   * 实测 codebuddy 1.3 秒、dsh 2.3 秒，但慢机器上可能是十几秒（要加载整个
   * bundle），所以只能由用户显式触发，或者详情页打开时命中缓存。
   *
   * 返回 null 表示没有这个 Harness（调用方转 404）。
   */
  /**
   * 跑一次运行时自检（O-204）。
   *
   * `execute` 由调用方注入（HTTP 层传 orchestrator 的执行器）：config 不负责
   * 起子进程，它只管把结果写进画像。自检发的是最小指令，但它仍然是一次真实
   * 的模型调用——会花时间、可能计费，所以只能由用户显式触发。
   */
  async selfCheckHarness(id, { execute, cwd = '', timeoutMs = 60_000 } = {}) {
    const harness = (await this.listHarnessesAsync()).find((item) => item.id === id);
    if (!harness) return null;
    const stored = this.capabilityCache.get(id);
    const profile =
      stored ||
      buildProfile({
        harnessId: id,
        declared: declaredFromPreset(harness),
        version: harness.version,
      });
    const runtime = await runSelfCheck({
      harness,
      profile,
      execute,
      cwd,
      timeoutMs,
      // 自检也是这个 Harness 的一次真实调用：与正常运行一样带上它自己的可选密钥，
      // 否则「已配置 API Key」的 Harness 点自检会凭空失败。
      secrets: this.runtimeSecrets(harness) || {},
    });
    // 只合并 runtime，不覆盖能力条目：自检不重新读 help，没有资格改 args 结论。
    const saved = this.capabilityCache.set(id, { ...profile, runtime });
    return {
      runtime,
      note: describeSelfCheck(runtime),
      capabilities: saved || { ...profile, runtime },
    };
  }

  async probeHarnessCapabilities(id, { refresh = false } = {}) {
    const harness = (await this.listHarnessesAsync()).find((item) => item.id === id);
    if (!harness) return null;

    const declared = declaredFromPreset(harness);
    const stored = this.capabilityCache.get(id);
    if (!refresh && stored && !profileIsStale(stored, harness.version)) {
      return { capabilities: stored, probed: false, durationMs: 0, error: '' };
    }

    if (!harness.detected) {
      const profile = buildProfile({ harnessId: id, declared, version: harness.version });
      return { capabilities: profile, probed: false, durationMs: 0, error: PROBE_ERRORS.notDetected };
    }

    const help = await readHelpAsync(harness, { refresh });
    const profile = buildProfile({
      harnessId: id,
      declared,
      helpText: help.text,
      version: harness.version,
    });
    // 读失败时不要把「只剩声明」的结果落盘：那会把上一次真实探测的结果覆盖掉，
    // 用户下次打开详情页会以为能力退化了。宁可不更新，也不能倒退。
    const capabilities = help.ok ? this.capabilityCache.set(id, profile) || profile : profile;
    return {
      capabilities,
      probed: help.ok,
      durationMs: help.durationMs,
      error: help.error || '',
    };
  }

  /**
   * 取出某个 Harness 真正需要的密钥，用于注入子进程环境。
   *
   * env 型是必需凭据；login 型是可选项——用户在 icolink 里填了就优先用填的，
   * 没填则沿用进程环境里已有的同名变量（只限预设声明的 auth.envKeys，
   * 与「登录与凭据」把它识别为可用保持一致；不会扩成整份 process.env）。
   * 两者都没有时返回 null，完全沿用 CLI 自己的配置。
   * 单独开一个方法而不是塞进 listHarnesses 的返回值：这份数据只能流向
   * spawn 的 env，绝不能进 /api/state、日志或登录终端脚本。
   */
  runtimeSecrets(harness) {
    const auth = harness?.auth;
    const keys = Array.isArray(auth?.envKeys) ? auth.envKeys : [];
    if (!keys.length) return null;
    // 明确禁止继承的变量不参与环境回退（用户主动在 icolink 里填的密钥仍按配置生效）。
    const blocked = new Set(
      (Array.isArray(harness?.envBlocked) ? harness.envBlocked : [])
        .filter((name) => typeof name === 'string')
        .map((name) => name.toLowerCase()),
    );
    const out = {};
    for (const key of keys) {
      if (!SECRET_KEYS.has(key)) continue;
      const fallback = blocked.has(key.toLowerCase()) ? undefined : envValue(key);
      const raw = this.data.secrets[key] || fallback;
      const value = typeof raw === 'string' ? raw.trim() : '';
      if (value) out[key] = value;
    }
    return Object.keys(out).length ? out : null;
  }

  /**
   * 阶段 4B：按 id 取统一 HarnessAdapter（内置预设与自定义 Harness 都覆盖）。
   * 只构造契约对象，不触发探测、执行或模型调用；需要真实执行时由调用方注入 deps。
   */
  adapterFor(id, deps = {}) {
    const entry = this.mergeHarnesses().find(({ merged }) => merged.id === id);
    if (!entry) return null;
    return adapterFromHarness(entry.merged, {
      secrets: this.data.secrets,
      profile: this.capabilityCache.get(id),
      ...deps,
    });
  }

  /** 阶段 4B：列出当前全部 Harness 的 adapter（内置预设 + 自定义）。 */
  listAdapters(deps = {}) {
    return this.mergeHarnesses().map(({ merged }) =>
      adapterFromHarness(merged, {
        secrets: this.data.secrets,
        profile: this.capabilityCache.get(merged.id),
        ...deps,
      }),
    );
  }

  /**
   * 阶段 4B：只读兼容矩阵。复用现有本地探测（版本检测）与能力画像缓存，
   * 不跑 --help、不调用模型、不写盘，也不包含密钥或绝对路径。
   */
  async compatMatrix(options = {}) {
    const harnesses = await this.listHarnessesAsync();
    return buildCompatMatrix({ harnesses, profiles: this.capabilityProfiles(), ...options });
  }

  /**
   * 按 id 取一个 Harness 的完整画像；找不到返回 null。
   *
   * @param {string} id
   * @returns {import('./types.js').HarnessProfile|null}
   */
  findHarness(id) {
    return this.listHarnesses().find((item) => item.id === id) || null;
  }

  /** 装配时把转换层挂进来；之后编排层与界面都从这里问「现在走不走转译」。 */
  attachBridge(bridge) {
    this.bridge = bridge || null;
  }

  /**
   * 某个 Harness 现在该用的本机转译端点；空串表示不转译。
   *
   * 转换层没起来时这里也会是空串，调用方据此回落到直连——宁可像以前那样
   * 直接打网关，也不要把 CLI 指向一个不存在的端口。
   */
  bridgeEndpoint(harnessId) {
    if (!this.bridge) return '';
    return this.bridge.baseUrlFor(harnessId) || '';
  }

  /**
   * 转译层该把请求转发到哪。与 bridgeEndpoint 成对：一个给 CLI，一个给转换层。
   * 没开转译、或没有上游地址时返回空串，转换层据此回 503 而不是乱猜地址。
   */
  bridgeUpstream(harnessId) {
    const preset = PRESETS.find((item) => item.id === harnessId);
    if (!preset) return '';
    const override = this.data.overrides[harnessId] || {};
    if (!override.baseUrl) return '';
    // 与 decorateHarness 共用 bridgePlan：自动模式的判断必须在「界面显示的
    // 状态」与「转发目标」之间完全一致，否则会出现开着却不转发。
    const merged = { ...preset, ...override };
    return bridgePlan(merged, override).on ? override.baseUrl : '';
  }
}
