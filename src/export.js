/**
 * 统一成果导出（P-307）。
 *
 * 目标是让一次协作**离开这台机器也能读**：报告是给人看的 Markdown，JSON 是
 * 给程序读的结构化记录，附件原样打包，输入材料留引用。四者缺一不可——
 * 只有报告，细节无从复核；只有 JSON，人打不开；只有文件，不知道谁产出的。
 *
 * 三个必须说清楚的设计决定：
 *
 * 1. **不引第三方 ZIP 库**。项目运行时零依赖，而 ZIP 的 store 模式（不压缩）
 *    只需要 CRC32 + 两段头；几十行代码换掉一个依赖是划算的。
 * 2. **文本内容导出前脱敏，二进制按原样**。文本能扫出密钥，就扫；图片/压缩包
 *    扫不了，也不假装扫过——所以对明显是凭据的文件名（`.env`、`id_rsa`、
 *    `*.pem`）直接不打包，并在 manifest 里逐条写明「跳过了什么、为什么」。
 *    静默跳过比打包出去更危险：用户会以为任务包里什么都没有。
 * 3. **绝不覆盖已有文件**。导出名带运行 id 与时间戳，仍然用 `wx` 排他创建，
 *    冲突时加序号。一次导出把上一次的包覆盖掉，是数据丢失里最不该发生的一种。
 *
 * 导出目录默认在 `<数据目录>/exports`，也允许用户指定；指定目录必须位于
 * 已授权的工作区内（与上传同一条白名单），否则「导出」就成了任意写盘入口。
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { APP_VERSION } from './appinfo.js';
import { publicRun } from './store.js';
import { isTextMediaType, looksLikeUtf8Text } from './artifacts/metadata.js';
import { HttpError, SENSITIVE_FILE_RE, authorizeCwd, isInsideRoot } from './security.js';
import { redact } from './util.js';
import { redactValue, redactBoundedText } from './redact-value.js';
import { buildProvenanceReport, renderProvenanceReport } from './provenance-report.js';
import { normalizeCostMeasure, normalizeMeasure } from './budget.js';
import { buildRunGovernanceSummary } from './governance-summary.js';
import { maskReportText } from './path-redact.js';

export const EXPORT_SCHEMA = 1;

/** 可选的导出内容。顺序即界面上的顺序。 */
export const EXPORT_INCLUDES = Object.freeze([
  'report',
  'provenance',
  'json',
  'records',
  'inputs',
  'artifacts',
  'knowledge',
  'board',
]);

export const EXPORT_LIMITS = Object.freeze({
  maxArtifacts: 200,
  maxPerFile: 32 * 1024 * 1024,
  // 整包上限。所有条目（含 JSON/报告）都计入，不只是附件。
  maxTotalBytes: 64 * 1024 * 1024,
  maxStepOutput: 100_000,
  maxReportPrompt: 20_000,
  maxInputs: 64,
  maxProjectRuns: 20,
});

const SECRET_SENTINEL_RE = /SECRET_[A-Za-z0-9_-]{2,}/gi;

function scrubSecretSentinels(text) {
  return text.replace(SECRET_SENTINEL_RE, '[已隐藏:凭据]');
}

function scrubSentinelValue(value, depth = 0) {
  if (typeof value === 'string') return scrubSecretSentinels(value);
  if (depth >= 40 || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => scrubSentinelValue(item, depth + 1));
  const out = {};
  for (const [key, item] of Object.entries(value)) out[key] = scrubSentinelValue(item, depth + 1);
  return out;
}

function exportedText(value, max) {
  return scrubSecretSentinels(redactBoundedText(value, max));
}

/** 报告里的不可信文本：先脱敏，再按 Markdown 转义，避免标题里的 `![](...)` 变成图片请求。 */
function mdText(value, max = 400) {
  return exportedText(value, max)
    .replace(/[\\<>[\]()`]/g, (ch) => `\\${ch}`)
    .replace(/\r?\n/g, ' ');
}

function realOf(value) {
  try {
    return realpathSync.native(String(value || ''));
  } catch {
    return '';
  }
}

/**
 * 导出 JSON 的递归脱敏。
 *
 * 只重写 prompt/steps 是不够的：规划器可能把密钥回显到 task.title、
 * quality.reason、note 里，而这些字段同样会进 run.json 与报告。文本必须
 * 在**所有层级**上过一遍，manifest 里的 `redacted: true` 才站得住。
 * 使用共享 `redactValue`（循环保护、原型安全、字符串/深度/节点有界），
 * 预算按导出上限放宽以保留完整导出内容。
 */
const redactExport = (value) =>
  scrubSentinelValue(
    redactValue(value, {
      maxDepth: 32,
      maxNodes: 100_000,
      maxString: 100_000,
      maxItems: 1000,
      maxKeys: 500,
      maxKey: 200,
    }),
  );

function formatBytes(value) {
  const size = Number(value);
  if (!Number.isFinite(size) || size < 0) return '—';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

/** 只保留叶子名并收窄字符集：它会进 ZIP 条目名，不能带 `../`。 */
export function safeEntryName(value, fallback = 'file') {
  const leaf =
    String(value || '')
      .split(/[\\/]/)
      .pop() || '';
  const cleaned = leaf
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 120);
  return cleaned || fallback;
}

/**
 * ZIP 里的路径：保留目录层级，但逐段净化。
 *
 * 不能直接用 `safeEntryName`——它只留叶子名，会把 `records/事件.json`
 * 压成 `事件.json`，包里的目录结构就没了。这里对每一段做叶子净化，
 * `..` 通过出栈消解，绝对路径的前导分隔符被丢掉。
 */
export function safeZipPath(value) {
  const parts = String(value || '').split(/[\\/]+/);
  const out = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      out.pop();
      continue;
    }
    out.push(safeEntryName(part, 'entry'));
  }
  return out.join('/') || 'entry';
}

/**
 * 用户选的导出范围。
 *
 * 缺省 / 非数组按「全选」读（旧客户端不发这个字段）；**显式空数组返回空集**，
 * 不能把「什么都不想导出」当成「全都要」——那会把二进制附件也塞进包里。
 */
export function normalizeInclude(value) {
  const wanted = new Set();
  if (value === undefined || value === null || !Array.isArray(value)) {
    for (const item of EXPORT_INCLUDES) wanted.add(item);
    return wanted;
  }
  for (const item of value) {
    if (typeof item === 'string' && EXPORT_INCLUDES.includes(item)) wanted.add(item);
  }
  return wanted;
}

/* ── 最小 ZIP（store 模式） ─────────────────────────────── */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let bit = 0; bit < 8; bit += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosStamp(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const year = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

/**
 * 把若干条目打成 ZIP（不压缩）。
 *
 * 4 GB 以上不支持：导出上限 96 MB，超出这个范围说明预算判断失效了，
 * 这时抛错比写出一个 Zip64 头更诚实。
 */
export function buildZip(entries, { now = new Date() } = {}) {
  const stamp = dosStamp(now);
  const locals = [];
  const centrals = [];
  let offset = 0;
  let total = 0;
  let count = 0;
  for (const entry of Array.isArray(entries) ? entries : []) {
    const name = safeZipPath(entry?.name);
    const data = Buffer.isBuffer(entry?.data) ? entry.data : Buffer.from(String(entry?.data ?? ''), 'utf8');
    total += data.length;
    if (total > 0xfffffff0) throw new Error('导出内容超过 4 GB，ZIP（store）不支持');
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    // bit 11 = 条目名是 UTF-8。中文文件名没有它，解压出来就是乱码。
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(stamp.time, 10);
    local.writeUInt16LE(stamp.date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(stamp.time, 12);
    central.writeUInt16LE(stamp.date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + data.length;
    count += 1;
  }
  const centralSize = centrals.reduce((sum, item) => sum + item.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(count, 8);
  eocd.writeUInt16LE(count, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

/* ── 报告 ───────────────────────────────────────────────── */

function renderTaskLines(run, md = mdText) {
  const tasks = Array.isArray(run.graph?.tasks) ? run.graph.tasks : [];
  if (!tasks.length) return ['（这次运行没有任务图：广播 / 接力 / 圆桌模式按步骤记录。）'];
  const lines = [];
  for (const task of tasks) {
    const harness = task.assignedHarness ? ` · ${md(task.assignedHarness, 40)}` : '';
    lines.push(
      `- [${task.status || '?'}] ${md(task.title || task.id, 120)}${harness} · 尝试 ${task.attempts || 0} 次`,
    );
    if (task.error) lines.push(`  - 失败原因：${md(task.error, 400)}`);
    if (Array.isArray(task.artifacts) && task.artifacts.length) {
      lines.push(
        `  - 产出：${task.artifacts
          .slice(0, 8)
          .map((file) => md(file, 200))
          .join('、')}`,
      );
    }
  }
  return lines;
}

/**
 * 生成给人看的 Markdown 报告。
 *
 * 不含完整步骤输出——那是 run.json 的事。报告要能在几分钟内读完，
 * 把 20 万字输出塞进来只会让它变成另一份没人读的日志。
 */
function tokensReportText(view) {
  if (!view || view.source === 'unknown' || view.value == null) return '未知';
  return `${Math.round(Number(view.value)).toLocaleString('en-US')}${
    view.source === 'estimated' ? '（估算）' : '（实测）'
  }`;
}

function costReportText(view) {
  if (!view || view.source === 'unknown' || view.value == null) return '未知（API 未返回计价）';
  return `$${Number(view.value).toFixed(4)}${view.source === 'estimated' ? '（估算）' : '（实测）'}`;
}

// eslint-disable-next-line max-lines-per-function, complexity -- 报告按摘要/任务/治理/导出说明线性拼接，集中便于核对脱敏与顺序。
export function renderReport({
  run,
  artifacts = [],
  knowledge = [],
  board = null,
  calibration = null,
  exportedAt,
  projectId = '',
}) {
  const roots = [run.cwd, run.workspace].filter((item) => typeof item === 'string' && item.trim());
  const scrub = (value) => value.replace(SECRET_SENTINEL_RE, '[已隐藏:凭据]');
  const md = (value, max = 400) =>
    scrub(maskReportText(typeof value === 'string' ? value : String(value ?? ''), { max: max + 128, roots }))
      .slice(0, max)
      .replace(/[\\<>[\]()`]/g, (ch) => `\\${ch}`)
      .replace(/\r?\n/g, ' ');
  const block = (value, max) =>
    scrub(maskReportText(typeof value === 'string' ? value : String(value ?? ''), { max, roots }));
  const governance = buildRunGovernanceSummary({ run, knowledge, board, calibration });
  const template = governance.template;
  const templateBits = [
    template.workflowName ? md(template.workflowName, 120) : '',
    template.workflowVersion ? `v${template.workflowVersion}` : '',
    template.workflowId ? `\`${md(template.workflowId, 40)}\`` : '',
  ].filter(Boolean);
  const handoff = governance.handoff;
  const handoffKnowledge = handoff.knowledge;
  const pairText = (counts) =>
    Object.entries(counts || {})
      .filter(([, count]) => Number(count) > 0)
      .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
      .map(([key, count]) => `${md(key, 30)} ${Number(count)}`)
      .join('、') || '—';
  const lines = [
    `# ${md(run.title || '协作记录', 120)}`,
    '',
    `- 运行：\`${run.id}\``,
    `- 项目：${md(projectId || run.projectId || '（未指定）', 80)}`,
    `- 创建：${run.createdAt || '—'}${run.endedAt ? ` · 结束：${run.endedAt}` : ''}`,
    `- 模式：${run.mode || '—'} · 状态：${run.state}${run.outcome ? `（${run.outcome}）` : ''}`,
    `- 工作目录：\`${md(run.cwd, 400)}\``,
    ...(templateBits.length ? [`- 模板：${templateBits.join(' · ')}`] : []),
    `- 参与者：${(run.harnessIds || []).map((id) => md(id, 40)).join('、') || '—'}`,
    `- Token 用量：${tokensReportText(normalizeMeasure(run.budget?.tokens))} · 费用：${costReportText(
      normalizeCostMeasure(run.budget?.cost, run.budget?.tokens),
    )}`,
    '',
    '## 指令',
    '',
    '```text',
    block(run.prompt || '', EXPORT_LIMITS.maxReportPrompt) || '（空）',
    '```',
    '',
    '## 任务',
    '',
    ...renderTaskLines(run, md),
    '',
  ];

  if (run.synthesis?.output) {
    lines.push('## 汇总', '', '```text', block(run.synthesis.output, 20_000), '```', '');
  }
  if (Array.isArray(run.failures) && run.failures.length) {
    lines.push('## 失败清单', '');
    for (const failure of run.failures.slice(0, 20)) {
      lines.push(
        `- ${md(failure.harnessId || '?', 40)} · ${md(failure.kind || '失败', 40)} · ${md(failure.reason || failure.message || '', 300)}`,
      );
    }
    lines.push('');
  }
  if (artifacts.length) {
    lines.push('## 产出文件', '');
    for (const file of artifacts.slice(0, 200)) {
      lines.push(
        `- \`${md(file.path, 400)}\` · ${formatBytes(file.size)}${file.taskId ? ` · 任务 ${md(file.taskId, 40)}` : ''}`,
      );
    }
    lines.push('');
  }

  lines.push(
    '## 交接摘要',
    '',
    `- 知识条目：${Number(handoffKnowledge.total || 0)} 条 · 类型计数：${pairText(handoffKnowledge.byKind)} · 状态计数：${pairText(handoffKnowledge.byStatus)}`,
    `- 冲突计数：未决 ${Number(handoffKnowledge.byConflict?.open || 0)} · 已解决 ${Number(
      handoffKnowledge.byConflict?.resolved || 0,
    )} · 无冲突 ${Number(handoffKnowledge.byConflict?.none || 0)} · 有争议 ${Number(handoffKnowledge.byConflict?.disputed || 0)}`,
    `- 黑板：${handoff.board?.available ? `${Number(handoff.board.entries || 0)} 条` : '无记录'}`,
    '',
  );
  if (handoff.unresolvedConflicts.length) {
    lines.push('### 未决冲突', '');
    for (const item of handoff.unresolvedConflicts) {
      const others = item.conflictsWith?.length ? `，与 ${md(item.conflictsWith.join('、'), 120)}` : '';
      lines.push(
        `- ${md(item.id, 40)} [${md(item.kind, 24)}]（${item.conflictState === 'open' ? '未决冲突' : '有争议'}${others}）：${md(item.excerpt, 300)}`,
      );
    }
    lines.push('');
  } else {
    lines.push('没有未决冲突。', '');
  }
  if (handoff.entries.length) {
    lines.push('### 交接条目摘要', '');
    for (const item of handoff.entries) {
      lines.push(
        `- ${md(item.id, 40)} [${md(item.kind, 24)}/${md(item.status, 24)}/${md(item.conflictState, 20)}] ${md(item.excerpt, 300)}`,
      );
    }
    lines.push('');
  }
  if (handoff.board?.available && handoff.board.items?.length) {
    lines.push('### 黑板摘要', '');
    for (const item of handoff.board.items) {
      lines.push(
        `- ${md(item.stepId || '—', 40)} · ${md(item.name || item.harnessId || '黑板', 80)} · ${md(item.status || '', 24)}：${md(item.excerpt, 300)}${item.problem ? `（${md(item.problem, 80)}）` : ''}`,
      );
    }
    lines.push('');
  }

  lines.push('## Finding 生命周期', '');
  const findingCounts = Object.entries(governance.findings.counts || {})
    .map(([status, count]) => `${md(status, 24)} ${Number(count)}`)
    .join(' · ');
  lines.push(
    `- 状态计数：${findingCounts || '暂无记录'}${governance.findings.truncated ? '（清单已截断）' : ''}`,
    '',
  );
  if (governance.findings.items.length) {
    for (const item of governance.findings.items) {
      lines.push(
        `- ${md(item.id, 40)} [${md(item.severity, 12)}/${md(item.category, 24)}] ${md(item.status, 24)} · ${md(item.taskId || '任务', 40)} ${md(item.taskTitle, 120)}：${md(item.description, 300)}${item.suggestion ? ` · 建议：${md(item.suggestion, 200)}` : ''}${item.decision?.action ? ` · 人工决定 ${md(item.decision.action, 20)}` : ''}`,
      );
    }
    lines.push('');
  } else {
    lines.push('没有处于未解决 / 需人工 / 接受风险 / 豁免状态的 finding（未运行复核不代表已验证）。', '');
  }

  if (governance.conflicts.available || governance.conflicts.total || governance.conflicts.decisions.length) {
    lines.push('## 合并冲突', '');
    lines.push(
      `- 工作区隔离：${governance.conflicts.workspaceIsolation} · 冲突 ${Number(
        governance.conflicts.total,
      )} 条 · 未解决 ${Number(governance.conflicts.unresolved)} 条${governance.conflicts.needsHuman ? ' · 需要人工处理' : ''}`,
      '',
    );
    if (governance.conflicts.items.length) {
      for (const item of governance.conflicts.items) {
        lines.push(
          `- \`${md(item.path || '—', 200)}\` · 任务 ${md(item.taskId || '—', 40)}${item.otherTaskId ? ` ↔ ${md(item.otherTaskId, 40)}` : ''} · 原因 ${md(item.reason, 40)} · ${item.resolved ? '已处理' : '未解决'}`,
        );
      }
      lines.push('');
    } else {
      lines.push('没有登记合并冲突。', '');
    }
    if (governance.conflicts.decisions.length) {
      lines.push('### 人工决定', '');
      for (const item of governance.conflicts.decisions) {
        lines.push(
          `- ${md(item.action, 40)} · \`${md(item.path || '—', 200)}\` · 任务 ${md(item.taskId || '—', 40)}${item.applied ? ' · 已应用' : ''}${item.note ? `：${md(item.note, 200)}` : ''}`,
        );
      }
      lines.push('');
    }
  }

  const cal = governance.calibration;
  const pct = (value) =>
    value === null || value === undefined ? '未知' : `${(Number(value) * 100).toFixed(1)}%`;
  lines.push('## 校准与评估（只读）', '');
  lines.push(`- 只读口径：${md(cal.note, 300)}`);
  if (cal.basis === 'calibration' && cal.samples) {
    const conf = cal.samples.confidenceCounts || {};
    lines.push(
      `- 只读校准摘要：Harness ${Number(cal.samples.harnesses || 0)} 个（有样本 ${Number(
        cal.samples.harnessesWithSamples || 0,
      )}） · 置信档 稳定 ${Number(conf.stable || 0)} / 初步 ${Number(conf.preliminary || 0)} / 不足 ${Number(
        conf.insufficient || 0,
      )} · 探索派活 ${Number(cal.exploration?.explorationCount || 0)}/${Number(
        cal.exploration?.totalAssignments || 0,
      )}（${pct(cal.exploration?.explorationRatio)}，配置 ${cal.exploration?.configuredRate ?? '未知'}） · trial 留出 ${Number(
        cal.holdout?.trialCount || 0,
      )} 次（${cal.holdout?.available ? '已具备' : '无'}） · 费用未知 ${Number(cal.cost?.unknown || 0)}/${Number(
        cal.cost?.observations || 0,
      )}（${pct(cal.cost?.unknownRate)}）`,
    );
  } else {
    lines.push(
      `- 本次运行：${template.kind === 'trial' ? 'trial 留出运行' : '正式运行'} · 探索派活 ${Number(
        cal.exploration?.explorationCount || 0,
      )}/${Number(cal.exploration?.totalAssignments || 0)} · 费用未知 ${Number(cal.cost?.unknown || 0)}/${Number(
        cal.cost?.observations || 0,
      )}（${pct(cal.cost?.unknownRate)}）`,
    );
  }
  for (const note of cal.notes || []) lines.push(`- 说明：${md(note, 300)}`);
  lines.push('');

  lines.push(
    '## 导出说明',
    '',
    `- 导出时间：${exportedAt}`,
    '- 文本内容已做凭据脱敏；二进制附件按原样打包。',
    '- 明显是凭据的文件（如 `.env`、`id_rsa`、`*.pem`）不会被打包，原因见 manifest.json。',
    '- summary.json 为有界白名单治理摘要（交接/finding/合并冲突/校准口径/模板版本），不含密钥与绝对路径。',
    '',
  );
  return lines.join('\n');
}

/* ── 打包 ───────────────────────────────────────────────── */

function exportableRun(run) {
  const pub = publicRun(run);
  if (!pub) return null;
  const outputs = new Map();
  for (const step of Array.isArray(run.steps) ? run.steps : []) {
    outputs.set(step.id, redact(String(step.output || '')));
  }
  const withOutput = (step) => {
    if (!step) return step;
    const full = outputs.get(step.id) || '';
    return {
      ...step,
      output: full.slice(0, EXPORT_LIMITS.maxStepOutput),
      outputTruncated: full.length > EXPORT_LIMITS.maxStepOutput,
    };
  };
  return {
    ...pub,
    prompt: redactBoundedText(String(run.prompt || ''), 20_000),
    steps: (pub.steps || []).map(withOutput),
    synthesis: withOutput(pub.synthesis),
  };
}

/**
 * 组装一次运行的导出条目。
 *
 * `budget` 在项目导出里跨运行共享：20 次运行各 96 MB 会做出一个 2 GB 的包，
 * 那不是一个「任务包」，是一次迁移。
 */
async function runEntries({
  run,
  manager,
  knowledge = [],
  include,
  prefix = '',
  exportedAt,
  budget,
  skipped,
  board = null,
}) {
  const entries = [];
  const runCwd = realOf(run.cwd) || '';
  /**
   * 索引里的 runId/path 不是事实来源：只接受「属于这个项目、真实路径在
   * 本次运行目录内」的记录。否则一条被改过的索引就能把别的项目的文件
   * 带进这个导出包。
   */
  const owned = (item) => {
    if ((item.projectId || '') !== (run.projectId || '')) return false;
    if (!runCwd) return false;
    const real = realOf(item.path);
    return Boolean(real) && isInsideRoot(runCwd, real);
  };
  const allArtifacts = manager
    .list({ runId: run.id })
    .filter((item) => item.scope !== 'input' && owned(item));
  const artifacts = allArtifacts.slice(0, EXPORT_LIMITS.maxArtifacts);
  if (allArtifacts.length > artifacts.length) {
    skipped.push({ reason: 'artifact_limit', count: allArtifacts.length - artifacts.length });
  }

  const prompt = String(run.prompt || '');
  // 输入材料没有直接的 run 外键：上传发生在运行之前，只能按指令里拼进去的
  // 精确路径回找，并要求真实路径在本次运行目录内。不按文件名做裸子串匹配：
  // 一个常见文件名就能把别的项目的输入元数据带进来。
  const allInputs = manager.list({ scope: 'input' }).filter((item) => {
    if (item.runId && item.runId === run.id) return true;
    if (!runCwd || !item.path || !prompt.includes(item.path)) return false;
    const real = realOf(item.path);
    return Boolean(real) && isInsideRoot(runCwd, real);
  });
  const inputs = allInputs.slice(0, EXPORT_LIMITS.maxInputs);
  if (allInputs.length > inputs.length) {
    skipped.push({ reason: 'input_limit', count: allInputs.length - inputs.length });
  }

  /** 所有条目共用一个预算；超出就写 skipped，而不是先把内存花掉。 */
  const pushEntry = (name, data, { force = false } = {}) => {
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''), 'utf8');
    if (!force && budget.total + buffer.length > EXPORT_LIMITS.maxTotalBytes) {
      skipped.push({ reason: 'bundle_budget', path: name });
      return false;
    }
    budget.total += buffer.length;
    entries.push({ name, data: buffer });
    return true;
  };

  const files = [];
  if (include.has('artifacts')) {
    for (const item of artifacts) {
      const name = safeEntryName(item.name || path.basename(item.path), item.artifactId);
      if (SENSITIVE_FILE_RE.test(item.path) || SENSITIVE_FILE_RE.test(item.name || '')) {
        skipped.push({ reason: 'sensitive_name', path: item.path, artifactId: item.artifactId });
        continue;
      }
      try {
        const { buffer } = await manager.readArtifactBytes(item.artifactId, {
          maxBytes: EXPORT_LIMITS.maxPerFile,
        });
        // 读完之后再用**实际字节**复算一次预算：索引里的 size 可能陈旧。
        if (budget.total + buffer.length > EXPORT_LIMITS.maxTotalBytes) {
          skipped.push({ reason: 'bundle_budget', path: item.path, artifactId: item.artifactId });
          continue;
        }
        // 文本在打包前脱敏；二进制保持原字节（脱敏二进制只会把它弄坏）。
        // 判定文本时看实际字节，不只信索引里的 mediaType——一个被标成
        // application/octet-stream 的 UTF-8 文件同样可能藏着密钥。
        let data = buffer;
        let redactedText = false;
        if (isTextMediaType(item.mediaType) || looksLikeUtf8Text(buffer)) {
          const asText = buffer.toString('utf8');
          const clean = redact(asText);
          if (clean !== asText) redactedText = true;
          data = Buffer.from(clean, 'utf8');
        }
        const entryName = `${prefix}artifacts/${item.artifactId.slice(-8)}-${name}`;
        if (!pushEntry(entryName, data)) continue;
        files.push({
          artifactId: item.artifactId,
          name: item.name,
          path: item.path,
          size: item.size,
          sha256: item.sha256,
          mediaType: item.mediaType,
          scope: item.scope,
          taskId: item.taskId,
          harnessId: item.sourceHarness,
          versions: item.versions || [],
          bundledAs: entryName,
          redactedText,
        });
      } catch (error) {
        skipped.push({
          reason: error?.code || 'artifact_unreadable',
          path: item.path,
          artifactId: item.artifactId,
        });
      }
    }
  } else {
    for (const item of artifacts) {
      files.push({
        artifactId: item.artifactId,
        name: item.name,
        path: item.path,
        size: item.size,
        sha256: item.sha256,
        mediaType: item.mediaType,
        scope: item.scope,
        taskId: item.taskId,
        harnessId: item.sourceHarness,
        versions: item.versions || [],
        bundledAs: '',
        redactedText: false,
      });
    }
  }

  const boardPrefixes = [typeof run.cwd === 'string' ? run.cwd : '', os.homedir()].filter(
    (item) => item && item.length > 3,
  );
  const scrubBoard = (value, max) => {
    let text = typeof value === 'string' ? value : String(value ?? '');
    for (const prefix of boardPrefixes) {
      text = text.split(prefix).join('~');
    }
    return exportedText(text, max);
  };
  const safeBoard =
    board && typeof board === 'object' && include.has('board')
      ? {
          runId: exportedText(board.runId || run.id, 60),
          createdAt: exportedText(board.createdAt || '', 40),
          prompt: scrubBoard(board.prompt || '', 1000),
          text: scrubBoard(board.text || '', 4000),
          entries: (Array.isArray(board.entries) ? board.entries : []).slice(0, 20).map((entry) => ({
            stepId: exportedText(entry?.stepId || '', 80),
            harnessId: exportedText(entry?.harnessId || '', 40),
            name: exportedText(entry?.name || '', 120),
            label: exportedText(entry?.label || '', 120),
            role: exportedText(entry?.role || '', 40),
            status: exportedText(entry?.status || '', 40),
            excerpt: scrubBoard(entry?.excerpt || '', 1000),
            problem: exportedText(entry?.problem || '', 120),
          })),
          note: '黑板快照已脱敏并有界截断（目录/文件名元数据与工作目录/主目录前缀已移除；用户文本中的其他路径仍可能存在）。',
        }
      : null;

  const governanceSummary = buildRunGovernanceSummary({
    run,
    knowledge,
    board: safeBoard || board,
  });

  const manifest = {
    schema: EXPORT_SCHEMA,
    kind: 'run',
    exportedAt,
    tool: 'icolink',
    toolVersion: APP_VERSION,
    runId: run.id,
    projectId: run.projectId || '',
    includes: [...include],
    redacted: true,
    boardIncluded: false,
    summary: `${prefix}summary.json`,
    counts: {
      tasks: Array.isArray(run.graph?.tasks) ? run.graph.tasks.length : 0,
      steps: Array.isArray(run.steps) ? run.steps.length : 0,
      artifacts: files.length,
      inputs: inputs.length,
      knowledge: knowledge.length,
      board: safeBoard ? safeBoard.entries.length : 0,
      findings: governanceSummary.findings.total,
    },
    skipped,
    notes: [
      '文本内容已脱敏；二进制附件按原样打包。',
      '超过 32 MB 的单个产物、超过 64 MB 的总量不会被收入包内，原因见 skipped。',
      'summary.json 为有界白名单治理摘要（交接/finding/合并冲突/校准口径/模板版本），不含密钥与绝对路径。',
    ],
  };

  if (include.has('report')) {
    pushEntry(
      `${prefix}report.md`,
      renderReport({
        run,
        artifacts,
        knowledge,
        board: safeBoard || board,
        exportedAt,
        projectId: run.projectId,
      }),
    );
  }
  if (include.has('provenance')) {
    const report = buildProvenanceReport({ run, artifacts, exportedAt });
    pushEntry(`${prefix}provenance.md`, renderProvenanceReport(report));
    pushEntry(`${prefix}provenance.json`, JSON.stringify(redactExport(report), null, 2));
  }
  if (include.has('json') || include.has('records')) {
    // 整份记录递归脱敏：graph / note / quality 同样可能回显 prompt 里的密钥。
    pushEntry(`${prefix}run.json`, JSON.stringify(redactExport(exportableRun(run)), null, 2));
  }
  if (include.has('records')) {
    pushEntry(
      `${prefix}records/tasks.json`,
      JSON.stringify(redactExport(publicRun(run)?.graph || null), null, 2),
    );
    pushEntry(
      `${prefix}records/events.json`,
      JSON.stringify(redactExport(Array.isArray(run.events) ? run.events : []), null, 2),
    );
    pushEntry(
      `${prefix}records/steps.json`,
      JSON.stringify(redactExport(exportableRun(run)?.steps || []), null, 2),
    );
  }
  if (include.has('inputs')) {
    pushEntry(
      `${prefix}inputs.json`,
      JSON.stringify(
        redactExport(
          inputs.map((item) => ({
            artifactId: item.artifactId,
            name: item.name,
            path: item.path,
            size: item.size,
            mediaType: item.mediaType,
            sha256: item.sha256,
            textStatus: item.extractStatus,
            note: '输入材料以引用形式记录；原件未打进包内。',
          })),
        ),
        null,
        2,
      ),
    );
  }
  if (include.has('knowledge')) {
    pushEntry(
      `${prefix}knowledge.json`,
      JSON.stringify(
        redactExport(
          knowledge.map((entry) => ({
            id: entry.id,
            type: entry.type,
            kind: entry.kind || '',
            status: entry.status || '',
            content: exportedText(entry.content, 1200),
            stage: entry.stage,
            verification: entry.verification,
            conflictState: entry.conflictState || 'none',
            ...(Array.isArray(entry.conflictsWith) && entry.conflictsWith.length
              ? { conflictsWith: entry.conflictsWith.slice(0, 8).map((id) => exportedText(id, 40)) }
              : {}),
            ...(Array.isArray(entry.supersedes) && entry.supersedes.length
              ? { supersedes: entry.supersedes.slice(0, 8).map((id) => exportedText(id, 40)) }
              : {}),
            ...(Array.isArray(entry.relatesTo) && entry.relatesTo.length
              ? { relatesTo: entry.relatesTo.slice(0, 8).map((id) => exportedText(id, 40)) }
              : {}),
            ...(Array.isArray(entry.evidence) && entry.evidence.length
              ? {
                  evidence: entry.evidence.slice(0, 6).map((item) => ({
                    kind: item.kind,
                    ref: exportedText(item.ref, 200),
                    ...(item.sha256 ? { sha256: item.sha256 } : {}),
                    ...(item.range ? { range: exportedText(item.range, 40) } : {}),
                    ...(item.note ? { note: exportedText(item.note, 160) } : {}),
                  })),
                }
              : {}),
            ...(entry.resolution
              ? {
                  resolution: {
                    by: exportedText(entry.resolution.by, 40),
                    at: exportedText(entry.resolution.at, 40),
                    note: exportedText(entry.resolution.note || '', 200),
                  },
                }
              : {}),
            sourceHarness: entry.sourceHarness,
            sourceTask: entry.sourceTask,
            authorRole: entry.authorRole || '',
            createdAt: entry.createdAt,
          })),
        ),
        null,
        2,
      ),
    );
  }
  let boardIncluded = false;
  if (include.has('board') && safeBoard) {
    boardIncluded = pushEntry(`${prefix}board.json`, JSON.stringify(redactExport(safeBoard), null, 2));
    if (boardIncluded) {
      manifest.boardIncluded = true;
      manifest.notes.push('黑板快照已脱敏并有界截断；元数据路径字段与工作目录/主目录前缀已移除。');
    }
  }
  pushEntry(`${prefix}artifacts.json`, JSON.stringify(redactExport(files), null, 2));
  pushEntry(`${prefix}summary.json`, JSON.stringify(redactExport(governanceSummary), null, 2));
  // manifest 始终写：它是这个包的说明书，不能因为预算刚好用尽而消失。
  pushEntry(`${prefix}manifest.json`, JSON.stringify(manifest, null, 2), { force: true });
  return { entries, manifest, artifacts, boardIncluded };
}

export async function buildRunBundle({
  run,
  manager,
  knowledge = [],
  include = null,
  board = null,
  exportedAt = new Date().toISOString(),
}) {
  const wanted = include instanceof Set ? include : normalizeInclude(include);
  const skipped = [];
  const budget = { total: 0 };
  const result = await runEntries({
    run,
    manager,
    knowledge,
    include: wanted,
    prefix: '',
    exportedAt,
    budget,
    skipped,
    board,
  });
  return { ...result, skipped, include: wanted };
}

export async function buildProjectBundle({
  project,
  runs = [],
  manager,
  knowledgeOf = () => [],
  boardOf = () => null,
  include = null,
  exportedAt = new Date().toISOString(),
}) {
  const wanted = include instanceof Set ? include : normalizeInclude(include);
  const skipped = [];
  const budget = { total: 0 };
  const entries = [];
  const index = [];
  const selected = (Array.isArray(runs) ? runs : []).slice(0, EXPORT_LIMITS.maxProjectRuns);
  if (Array.isArray(runs) && runs.length > selected.length) {
    skipped.push({ reason: 'run_limit', count: runs.length - selected.length });
  }

  for (const run of selected) {
    const prefix = `runs/${run.id}/`;
    const result = await runEntries({
      run,
      manager,
      knowledge: knowledgeOf(run.id) || [],
      include: wanted,
      prefix,
      exportedAt,
      budget,
      skipped,
      board: boardOf(run.id) || null,
    });
    entries.push(...result.entries);
    index.push({
      runId: run.id,
      title: run.title || '',
      state: run.state,
      outcome: run.outcome || null,
      createdAt: run.createdAt,
      endedAt: run.endedAt || '',
      artifacts: result.artifacts.length,
      report: wanted.has('report') ? `${prefix}report.md` : '',
      provenance: wanted.has('provenance') ? `${prefix}provenance.md` : '',
      board: wanted.has('board') && result.boardIncluded ? `${prefix}board.json` : '',
      summary: `${prefix}summary.json`,
    });
  }

  const manifest = {
    schema: EXPORT_SCHEMA,
    kind: 'project',
    exportedAt,
    tool: 'icolink',
    toolVersion: APP_VERSION,
    projectId: project.id,
    projectName: project.name,
    includes: [...wanted],
    redacted: true,
    counts: { runs: selected.length, artifacts: index.reduce((sum, item) => sum + item.artifacts, 0) },
    skipped,
    notes: [
      '项目包只包含该项目的运行；不同项目的文件与凭据不会自动带进来。',
      '文本内容已脱敏；二进制附件按原样打包。',
    ],
  };

  entries.push({
    name: 'project.json',
    data: JSON.stringify(
      {
        ...project,
        // 项目备注是用户输入，可能被粘进过密钥；导出前同样要过一遍。
        note: exportedText(project.note || '', 400),
      },
      null,
      2,
    ),
  });
  entries.push({ name: 'index.json', data: JSON.stringify(redactExport(index), null, 2) });
  entries.push({ name: 'manifest.json', data: JSON.stringify(manifest, null, 2) });
  return { entries, manifest, skipped, index };
}

/**
 * 写出 ZIP，返回落盘路径。
 *
 * `wx` 是排他创建：同名文件已存在时换一个序号，**绝不覆盖**。导出通常发生在
 * 「用户想把成果发给别人」的时候，覆盖上一次导出的包等于把那份成果弄丢。
 */
export async function writeBundle({ entries, dir, baseName, now = new Date() }) {
  if (!Array.isArray(entries) || !entries.length) throw new Error('导出内容为空');
  if (typeof dir !== 'string' || !dir) throw new Error('导出目录为空');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const safeBase = safeEntryName(baseName, 'icolink-export').replace(/\.zip$/i, '');
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const zip = buildZip(entries, { now });
  for (let index = 0; index < 50; index += 1) {
    const suffix = index === 0 ? '' : `-${index}`;
    const file = path.join(dir, `${safeBase}-${stamp}${suffix}.zip`);
    try {
      await writeFile(file, zip, { flag: 'wx', mode: 0o600 });
      return { path: file, bytes: zip.length };
    } catch (error) {
      if (error?.code === 'EEXIST') continue;
      throw error;
    }
  }
  throw new Error('同名导出文件过多');
}

/** 默认导出目录。放在数据目录下，不需要额外授权。 */
export function defaultExportDir(dataDir) {
  return path.join(dataDir, 'exports');
}

/** 给界面看的一句话摘要。 */
export function describeBundle(manifest) {
  if (!manifest) return '';
  const counts = manifest.counts || {};
  if (manifest.kind === 'project') {
    return `项目包 · ${counts.runs || 0} 次运行 · ${counts.artifacts || 0} 个产物`;
  }
  return `任务包 · ${counts.tasks || 0} 个任务 · ${counts.artifacts || 0} 个产物`;
}

/**
 * 解析导出目录（P-307）。
 *
 * 默认落在数据目录下；用户指定目录时，必须位于已授权的工作区或数据目录内。
 * 「导出」是一次写盘动作，如果接受任意路径，它就成了比上传更宽松的写入口。
 *
 * `extraRoots` 非 null 时表示这次导出属于某个项目：除了全局根，它还必须在
 * 项目自己的文件范围内。空数组意味着项目范围已失效，直接拒绝——不能退回
 * 全局根。
 */
export function resolveExportDir(core, requested, extraRoots = null) {
  const dataDir = path.dirname(core.store.file);
  if (extraRoots !== null && !extraRoots.length) {
    throw new HttpError(409, '项目的文件范围已失效，无法确定导出目录', 'project_roots_empty');
  }
  const roots =
    extraRoots === null ? [...core.config.settings.workspaceRoots, dataDir] : [...extraRoots, dataDir];
  // 用户没指定就用数据目录下的 exports；指定了就用他写的那个。
  // 两条路都可能指向一个**还不存在**的目录，而 authorizeCwd 只接受已存在的
  // 目录——直接调用会让「第一次导出」永远失败（默认目录本身就是这种情况）。
  const asked = requested == null ? '' : String(requested).trim();
  const target = asked || defaultExportDir(dataDir);
  // 相对路径会按服务端进程的 cwd 解析，等于让「导出到 reports」落在启动目录；
  // 这类含糊输入不该靠猜，直接让调用方写清楚。
  if (!path.isAbsolute(target)) {
    throw new HttpError(400, '导出目录必须是绝对路径', 'export_dir_relative');
  }
  return ensureDirWithin(target, roots);
}

/**
 * 把 `target` 变成「已存在、且真实路径在授权根内」的目录。
 *
 * 逐级创建而不是 `mkdir -r`：每一级都先 lstat，遇到符号链接就停下。
 * 递归创建会把中间某一级是指向外部的链接当成普通目录，等 realpath 发现
 * 越界时，目录已经在授权范围外被建出来了——写操作不能靠事后检查补救。
 *
 * 但「最深的已存在祖先」本身是链接时不该一律拒绝：数据目录被用户用
 * junction 挪到别的盘是很正常的做法，一律拒绝等于默认导出永远 403。
 * 这里解一次真实路径，交给 authorizeCwd 判断——它在根内就放行，在根外
 * 就 403，两种情况的结论都由真实路径决定，而不是由「是不是链接」决定。
 */
function ensureDirWithin(target, roots) {
  const absolute = path.resolve(String(target).trim());
  // 先找到最深的已存在祖先：它必须自己就在授权范围内。
  let ancestor = absolute;
  const pending = [];
  for (;;) {
    try {
      const info = lstatSync(ancestor);
      let real = ancestor;
      if (info.isSymbolicLink()) {
        try {
          real = realpathSync.native(ancestor);
        } catch {
          throw new HttpError(400, `导出目录无法解析：${ancestor}`, 'export_dir_unresolvable');
        }
      } else if (!info.isDirectory()) {
        throw new HttpError(400, '导出目录必须是一个文件夹', 'export_dir_not_dir');
      }
      if (!statSync(real).isDirectory()) {
        throw new HttpError(400, '导出目录必须是一个文件夹', 'export_dir_not_dir');
      }
      ancestor = real;
      break;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (error?.code !== 'ENOENT') {
        throw new HttpError(400, `导出目录无法访问：${ancestor}`, 'export_dir_unreadable');
      }
      const parent = path.dirname(ancestor);
      if (parent === ancestor) {
        throw new HttpError(400, '导出目录路径无效', 'export_dir_invalid');
      }
      pending.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  }
  const realAncestor = authorizeCwd(ancestor, roots).real;
  let current = realAncestor;
  for (const part of pending) {
    const next = path.join(current, part);
    try {
      const info = lstatSync(next);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new HttpError(403, '导出目录不能是符号链接或文件', 'export_dir_symlink');
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (error?.code !== 'ENOENT') {
        throw new HttpError(400, `导出目录无法创建：${next}`, 'export_dir_unwritable');
      }
      try {
        mkdirSync(next, { mode: 0o700 });
      } catch (mkdirError) {
        throw new HttpError(400, `导出目录无法创建：${next}`, 'export_dir_unwritable');
      }
    }
    current = next;
  }
  // 最后再走一次授权：创建过程中任何一级被换掉都会在这里暴露。
  return authorizeCwd(current, roots).real;
}
