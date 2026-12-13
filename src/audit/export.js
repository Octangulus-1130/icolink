/**
 * 审计导出（A-410）。
 *
 * 与「成果导出」是两件事：那边打包产出文件，这边是把审计流变成一段
 * 可交给别人的文本。共同点是**都不覆盖已有文件**。
 *
 * 为什么导出时不复用 readAudit 的分页：查询是给界面看的（单页几百条、
 * 有界扫描），导出要的是「这一段时间的全部」。用分页循环拼，会在总行数
 * 超过扫描上限时永远拿不到更早的记录——一个看起来成功、实际少了一半的导出。
 */

import { maskRecord } from './redact.js';
import { normalizeAuditRecord } from './schema.js';
// 读取上限与查询共用：写侧的大小闸只管我们自己写的文件，外部追加要靠读侧兜。
import { matchesAuditFilters, readAuditFile, selectAuditFiles } from './query.js';

/** 导出上限。超过就截断并在尾行写明，不悄悄少给。 */
export const MAX_EXPORT_RECORDS = 200000;
export const MAX_EXPORT_BYTES = 32 * 1024 * 1024;

const CSV_COLUMNS = [
  'at',
  'type',
  'event',
  'outcome',
  'runId',
  'stepId',
  'harnessId',
  'actor',
  'reason',
  'detail',
];

/** CSV 转义：含逗号/引号/换行时加引号，内部引号双写。 */
function csvCell(value) {
  const text = value == null ? '' : String(value);
  // 公式注入：Excel/Sheets 对**加引号**的 `=...+...` 同样求值，所以只加引号
  // 不是防护。以这些字符开头的单元格前面加一个单引号，让表格软件按文本读。
  const neutralized = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  if (!/[",\n\r]/.test(neutralized)) return neutralized;
  return `"${neutralized.replace(/"/g, '""')}"`;
}

/**
 * 导出的每一行都重走一遍「读侧」的处理：白名单化 + 路径掩码 + 凭据脱敏。
 *
 * 不是「写的时候没脱敏」，而是导出可能读到**别人手改过的旧文件**，或者更早
 * 版本写的记录。导出是这些数据离开这台机器的最后一道口，所以用与查询完全
 * 相同的两段（normalizeAuditRecord → maskRecord），不做更弱的第三套实现。
 */
function harden(record, { home = '', roots = [] } = {}) {
  // now:null：不伪造时间。at 缺失的记录保留空值并标 invalidAt，导出里能看见。
  const clean = normalizeAuditRecord(record, { now: null });
  if (!clean) return null;
  return maskRecord(clean, { home, roots });
}

function flatten(record) {
  return {
    at: record.at || '',
    type: record.type || '',
    event: record.event || '',
    outcome: record.outcome || '',
    runId: record.scope?.runId || '',
    stepId: record.scope?.stepId || '',
    harnessId: record.scope?.harnessId || '',
    actor: record.actor ? `${record.actor.kind}${record.actor.id ? `:${record.actor.id}` : ''}` : '',
    reason: record.reason || '',
    detail: record.detail ? JSON.stringify(record.detail) : '',
  };
}

/**
 * 生成导出内容。
 *
 * JSONL 没有注释语法，所以用两条哨兵记录交代「这份文件完整不完整」：
 * 头行写明筛选条件与生成时间，尾行写明行数与是否被截断。没有尾行
 * 或者尾行 truncated=true，读的人立刻知道这份导出不能当全量用。
 */
export function buildAuditExport(
  dir,
  {
    format = 'jsonl',
    from = '',
    to = '',
    type = '',
    event = '',
    runId = '',
    harnessId = '',
    projectId = '',
    outcome = '',
    q = '',
    now = () => new Date(),
    // 导出与读侧共用同一套掩码：不传 home/roots 时按「不掩码」处理（旧调用方），
    // 生产路径（server / CLI）都必须传，否则导出文件里会留绝对路径。
    home = '',
    roots = [],
    maxRecords = MAX_EXPORT_RECORDS,
    maxBytes = MAX_EXPORT_BYTES,
    // 另一条流（MCP 的调用与权限变更）不在这台目录里，但「同一个筛选条件
    // 查询看得到、导出拿不到」是说不过去的：由调用方读好传进来。
    extraRecords = [],
  } = {},
) {
  const files = selectAuditFiles(dir, { from, to });
  const filters = { type, event, runId, harnessId, projectId, outcome, from, to };
  const needle = String(q || '')
    .trim()
    .toLowerCase()
    .slice(0, 100);
  const capRecords = capRecordsOf(maxRecords);
  const capBytes = capBytesOf(maxBytes);

  const collected = collectAudit(dir, files, { filters, needle, home, roots, capRecords });
  const merged = mergeExtra(collected, {
    extraRecords,
    filters,
    needle,
    home,
    roots,
    capRecords,
  });
  const generatedAt = now().toISOString();
  const stamp = stampOf(from, to);
  const meta = {
    truncated: merged.truncated,
    skipped: merged.skipped,
    unreadable: collected.unreadable,
    files: files.map((file) => file.name),
    stamp,
  };

  return format === 'csv'
    ? renderCsv(merged.records, { ...meta, capBytes })
    : renderJsonl(merged.records, { ...meta, capBytes, generatedAt, filters });
}

function capRecordsOf(value) {
  return Math.max(1, Math.min(Number(value) || MAX_EXPORT_RECORDS, MAX_EXPORT_RECORDS));
}

function capBytesOf(value) {
  return Math.max(1024, Math.min(Number(value) || MAX_EXPORT_BYTES, MAX_EXPORT_BYTES));
}

function stampOf(from, to) {
  return `${(from || '').slice(0, 10) || 'all'}-${(to || '').slice(0, 10) || 'now'}`.replace(
    /[^0-9a-z-]/gi,
    '',
  );
}

/**
 * 从审计目录按时间倒序收集：触顶时保留最近发生的记录（与查询同一策略），
 * 收集完再整体反转成时间升序。
 */ function collectAudit(dir, files, { filters, needle, home, roots, capRecords }) {
  const records = [];
  let truncated = false;
  let skipped = 0;
  // 整份文件读不了（超上限/非普通文件/无权限）：与「坏行」分开计数，
  // 否则一个 20 MB 的月份文件会以一个不起眼的 skipped=1 悄悄消失。
  let unreadable = 0;

  for (let fileIndex = files.length - 1; fileIndex >= 0; fileIndex -= 1) {
    const file = files[fileIndex];
    const text = readAuditFile(dir, file.name);
    if (text === null) {
      unreadable += 1;
      continue;
    }
    const lines = text.split('\n');
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index];
      if (!line.trim()) continue;
      if (records.length >= capRecords) {
        truncated = true;
        break;
      }
      const record = parseLine(line);
      if (!record) {
        skipped += 1;
        continue;
      }
      // 白名单化 + 路径掩码：导出是数据离开这台机器的最后一道口，
      // 不能比查询侧更弱（旧实现只对字符串做一次凭据替换）。
      const clean = harden(record, { home, roots });
      if (!clean) {
        skipped += 1;
        continue;
      }
      if (!keepRecord(clean, filters, needle)) continue;
      records.push(clean);
    }
    if (truncated) break;
  }
  // 逆序收集 → 反转成升序：导出的读者期待「从旧到新」。
  records.reverse();
  return { records, truncated, skipped, unreadable };
}

function parseLine(line) {
  try {
    const record = JSON.parse(line);
    return record && typeof record === 'object' ? record : null;
  } catch {
    return null;
  }
}

function keepRecord(clean, filters, needle) {
  if (!matchesAuditFilters(clean, filters)) return false;
  if (!needle) return true;
  const hay = `${clean.reason || ''} ${JSON.stringify(clean.detail || {})}`.toLowerCase();
  return hay.includes(needle);
}

/**
 * 外部流按同一套过滤并入，再整体按时间排序。条数仍受 capRecords 约束，
 * 超了从**最旧**的一端切（与文件流一致：保留最近发生的）。
 */
function mergeExtra(
  { records, truncated, skipped },
  { extraRecords, filters, needle, home, roots, capRecords },
) {
  if (!Array.isArray(extraRecords) || !extraRecords.length) {
    return { records, truncated, skipped };
  }
  for (const record of extraRecords) {
    const clean = harden(record, { home, roots });
    if (!clean) {
      skipped += 1;
      continue;
    }
    if (!keepRecord(clean, filters, needle)) continue;
    records.push(clean);
  }
  records.sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
  if (records.length > capRecords) {
    records.splice(0, records.length - capRecords);
    truncated = true;
  }
  return { records, truncated, skipped };
}

function renderCsv(records, { capBytes, truncated, skipped, unreadable, files, stamp }) {
  const lines = [CSV_COLUMNS.join(',')];
  // CSV 以前直接 join 返回，完全绕过字节闸：200k 条就能把内存打满。
  // 现在与 jsonl 走同一道闸，并且是**增量**计数，不做「拼完再退」。
  let bytes = Buffer.byteLength(lines[0]) + 1;
  let cut = false;
  for (const record of records) {
    const row = flatten(record);
    const line = CSV_COLUMNS.map((column) => csvCell(row[column])).join(',');
    const size = Buffer.byteLength(line) + 1;
    if (bytes + size > capBytes) {
      cut = true;
      break;
    }
    lines.push(line);
    bytes += size;
  }
  const text = `${lines.join('\n')}\n`;
  return {
    text,
    format: 'csv',
    lines: lines.length - 1,
    truncated: truncated || cut,
    skipped,
    unreadable,
    files,
    filename: `icolink-audit-${stamp}.csv`,
    byteLength: Buffer.byteLength(text),
  };
}

function renderJsonl(
  records,
  { capBytes, truncated, skipped, unreadable, files, stamp, generatedAt, filters },
) {
  const header = JSON.stringify({
    type: 'export.header',
    v: 1,
    at: generatedAt,
    filters,
    records: records.length,
  });
  const parts = [header];
  let bytes = Buffer.byteLength(header) + 1;
  let cut = false;
  // 增量累计，一旦超闸立刻停：原来的做法是「先全部拼好、再逐行退」，
  // 那个 while 循环每次都重新 Buffer.byteLength 整份字符串，是 O(n²)。
  // 还要给 footer 留出余量，否则刚好卡在边界上会把尾行挤掉。
  const FOOTER_ROOM = 512;
  for (const record of records) {
    const line = JSON.stringify(record);
    const size = Buffer.byteLength(line) + 1;
    if (bytes + size > capBytes - FOOTER_ROOM) {
      cut = true;
      break;
    }
    parts.push(line);
    bytes += size;
  }
  const realLines = parts.length - 1;
  parts.push(
    JSON.stringify({
      type: 'export.footer',
      v: 1,
      at: generatedAt,
      lines: realLines,
      truncated: truncated || cut,
      skipped,
      unreadable,
      ...(cut ? { reason: 'byte_cap' } : {}),
    }),
  );
  const text = `${parts.join('\n')}\n`;

  return {
    text,
    format: 'jsonl',
    lines: realLines,
    truncated: truncated || cut,
    skipped,
    unreadable,
    files,
    filename: `icolink-audit-${stamp}.jsonl`,
    byteLength: Buffer.byteLength(text),
  };
}
