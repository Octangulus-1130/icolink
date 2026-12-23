/**
 * 审计流的读取（A-410）。
 *
 * 三条约束决定了这里的形状：
 *   1. **只读、可容忍坏行**：文件是 append-only 的，进程崩溃可能留下半行。
 *      半行不该让整个查询失败，跳过并计数即可。
 *   2. **有界**：不允许「把整个目录读出来」。单次扫描封顶，超了明确告诉
 *      调用方被截断，让它收窄范围，而不是悄悄少给几条。
 *   3. **排序稳定**：同一毫秒可能有多条，必须用「文件 + 行号」兜底，
 *      否则翻页会重复或漏。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import { clampInt } from '../util.js';
import { normalizeAuditRecord } from './schema.js';
import { maskRecord } from './redact.js';

const FILE_RE = /^audit-(\d{4})-(\d{2})(?:\.p(\d{1,3}))?\.jsonl$/;
/** 单次查询最多扫这么多行。超出就把范围交给调用方去收窄。 */
export const MAX_SCAN_LINES = 20000;
export const MAX_LIMIT = 500;
/**
 * 单个审计文件的读取上限。
 *
 * 写入侧按 16 MB 轮转，但那是**我们**写的时候；同一台机器上的其它进程
 * （包括未隔离的 Harness）可以直接往文件里追加。不设读侧上限时，一个
 * `/api/audit` 就能把几百 MB 读进内存。
 */
export const MAX_READ_BYTES = 16 * 1024 * 1024;

/**
 * 读一个审计文件。超过大小上限或读不到时返回 `null`——调用方记一笔
 * `skipped` 就够了，不应该让整个查询失败。
 */
export function readAuditFile(dir, name, maxBytes = MAX_READ_BYTES) {
  const full = path.join(dir, name);
  try {
    const info = statSync(full);
    // 不是普通文件或超过读上限：返回 null 由调用方**单独计数**——把它并进
    // 「跳过 N 行无法解析」会让「整份文件读不了」看起来像 1 行坏数据。
    if (!info.isFile() || info.size > maxBytes) return null;
    return readFileSync(full, 'utf8');
  } catch {
    return null;
  }
}

function parseFile(name) {
  const match = FILE_RE.exec(name);
  if (!match) return null;
  return {
    name,
    month: `${match[1]}-${match[2]}`,
    part: match[3] ? Number(match[3]) : 1,
  };
}

function monthOfIso(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** 月份加减：`2026-01` -1 → `2025-12`。 */
function shiftMonth(month, delta) {
  const [year, part] = String(month).split('-').map(Number);
  const date = new Date(Date.UTC(year, part - 1 + delta, 1));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * 按时间范围选文件。不能假设「本月＝当期文件」——保留策略与跨月轮转
 * 都可能让当前月之外的文件才是查询目标。
 *
 * 两端各多带**相邻一个月**：文件名按月来自写入时刻，而记录 `at` 来自事件时刻；
 * 23:59:5x 的事件写进次月文件后，只读当月的范围会永远查不到它。
 */
export function selectAuditFiles(dir, { from = '', to = '' } = {}) {
  if (!dir || !existsSync(dir)) return [];
  let names = [];
  try {
    names = readdirSync(dir).filter((name) => FILE_RE.test(name));
  } catch {
    return [];
  }
  const fromMonth = monthOfIso(from);
  const toMonth = monthOfIso(to);
  const lower = fromMonth ? shiftMonth(fromMonth, -1) : '';
  const upper = toMonth ? shiftMonth(toMonth, 1) : '';
  return names
    .map(parseFile)
    .filter(Boolean)
    .filter((file) => (!lower || file.month >= lower) && (!upper || file.month <= upper))
    .sort((a, b) => (a.month === b.month ? a.part - b.part : a.month.localeCompare(b.month)));
}

function matchOne(record, filters) {
  const { type, event, runId, harnessId, projectId, outcome } = filters;
  if (type && record.type !== type) return false;
  if (event && record.event !== event) return false;
  if (runId && record.scope?.runId !== runId) return false;
  if (harnessId && record.scope?.harnessId !== harnessId) return false;
  if (projectId && record.scope?.projectId !== projectId) return false;
  if (outcome && record.outcome !== outcome) return false;
  return true;
}

function searchable(record) {
  // 只在已经脱敏的字段上做子串匹配：审计文件本身是脱敏后的，
  // 但「读进来的旧文件」不可信，所以先拼一次再搜。
  return `${record.reason || ''} ${JSON.stringify(record.detail || {})}`.toLowerCase();
}

/**
 * 一套过滤条件，两处数据源共用（文件流 + MCP 流）。
 *
 * 之前 MCP 合并只判 `type`：选「最近 7 天」还能看到去年的 MCP 调用，
 * 而导出根本不支持合并——同一个筛选条件，查询和导出不是同一份数据。
 */
export function matchesAuditFilters(
  record,
  {
    from = '',
    to = '',
    type = '',
    event = '',
    runId = '',
    harnessId = '',
    projectId = '',
    outcome = '',
    q = '',
  } = {},
) {
  if (!record || typeof record !== 'object') return false;
  if (!matchOne(record, { type, event, runId, harnessId, projectId, outcome })) return false;
  // `at` 缺失/非法时不能「不满足条件就算通过」：那会让坏时间记录出现在任何
  // 时间窗里。既然调用方给了时间范围，无法定位时间的记录就不该算命中。
  if (from && (!record.at || record.at < from)) return false;
  if (to && (!record.at || record.at > to)) return false;
  const needle = String(q || '')
    .trim()
    .toLowerCase()
    .slice(0, 100);
  if (needle && !searchable(record).includes(needle)) return false;
  return true;
}

/**
 * 读一页审计。
 *
 * 返回值里刻意带上 `scanned` / `skipped` / `truncated` / `files`：
 * 用户看到的必须是「实际读了什么」，而不是「以为读了什么」。
 */
export function readAudit(
  dir,
  {
    from = '',
    to = '',
    type = '',
    event = '',
    runId = '',
    harnessId = '',
    projectId = '',
    outcome = '',
    q = '',
    limit = 200,
    cursor = '',
    maxScanLines = MAX_SCAN_LINES,
    // 读侧也要掩码：文件可能来自旧版本，也可能被人改过。写入时掩过不代表
    // 读到的就是掩过的。
    home = '',
    roots = [],
  } = {},
) {
  const files = selectAuditFiles(dir, { from, to });
  const wanted = clampInt(limit, 1, MAX_LIMIT, 200);
  const cap = clampInt(maxScanLines, 100, MAX_SCAN_LINES, MAX_SCAN_LINES);

  const rows = [];
  let scanned = 0;
  let skipped = 0;
  let unreadable = 0;
  let truncated = false;

  // 从最新的文件往回读：截断时保证「最近发生的」一定在里面。
  for (let i = files.length - 1; i >= 0; i -= 1) {
    if (scanned >= cap) {
      truncated = true;
      break;
    }
    const file = files[i];
    const text = readAuditFile(dir, file.name);
    if (text === null) {
      // 整份文件读不了/超上限：单独计数，不伪装成「1 行坏数据」。
      unreadable += 1;
      continue;
    }
    const lines = text.split('\n');
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index];
      if (!line.trim()) continue;
      if (scanned >= cap) {
        truncated = true;
        break;
      }
      scanned += 1;
      let record = null;
      try {
        record = JSON.parse(line);
      } catch {
        skipped += 1;
        continue;
      }
      if (!record || typeof record !== 'object') {
        skipped += 1;
        continue;
      }
      // 读侧复检：只放行白名单内的形状，并重新掩码。旧文件/被改过的文件
      // 可能带着 prompt、任意键甚至别处的路径。
      // `now: null`：at 缺失/格式不对时不填「当前时间」——那会把旧记录伪造成
      // 刚刚发生，还会让游标键每次查询都变。
      const clean = normalizeAuditRecord(record, { now: null });
      if (!clean) {
        skipped += 1;
        continue;
      }
      const masked = maskRecord(clean, { home, roots });
      // 与 matchesAuditFilters 同一份判定（含 at 缺失时不落进任何时间窗），
      // 不再在这里手抄第二份：两份逻辑迟早漂移。
      if (
        !matchesAuditFilters(masked, {
          type,
          event,
          runId,
          harnessId,
          projectId,
          outcome,
          from,
          to,
          q,
        })
      )
        continue;
      rows.push({ record: masked, file: file.name, line: index + 1 });
    }
    if (truncated) break;
  }

  // 倒序收集后按 (at, 文件, 行号) 再排一次：跨文件交替写入时，
  // 单纯按文件倒序会让同一条时间线断开。
  // 排序与游标比较必须用**同一个比较器**：以前排序末级是数值减法、游标却把
  // 行号拼进字符串做字典序，`"…|9" < "…|10"` 为假，同毫秒的多行会被静默跳过。
  const compareRows = (a, b) => {
    const at = String(b.record.at || '').localeCompare(String(a.record.at || ''));
    if (at !== 0) return at;
    const file = String(b.file).localeCompare(String(a.file));
    if (file !== 0) return file;
    return b.line - a.line;
  };
  rows.sort(compareRows);

  let start = 0;
  let staleCursor = false;
  if (cursor) {
    const [cursorAt, cursorFile, cursorLine] = String(cursor).split('|');
    if (!cursorAt && !cursorFile && !cursorLine) {
      staleCursor = true;
    } else {
      const cursorRow = {
        record: { at: cursorAt || '' },
        file: cursorFile || '',
        line: Number(cursorLine) || 0,
      };
      const cursorIndex = rows.findIndex(
        (row) =>
          String(row.record.at || '') === String(cursorRow.record.at) &&
          row.file === cursorRow.file &&
          row.line === cursorRow.line,
      );
      if (cursorIndex === -1) {
        // 游标行本身不在当前窗口（文件被清理/新增记录把它挤出扫描上限）：
        // 从第一页重扫并明确标记，避免「空页 → 假装没有更多」。
        staleCursor = true;
        start = 0;
      } else {
        start = cursorIndex + 1;
      }
    }
  }
  const page = rows.slice(start, start + wanted);
  const next =
    page.length === wanted && start + wanted < rows.length
      ? `${page[page.length - 1].record.at}|${page[page.length - 1].file}|${page[page.length - 1].line}`
      : '';

  return {
    records: page.map((row) => row.record),
    nextCursor: next,
    scanned,
    skipped,
    // 整份文件读不了（超限/非普通文件/无权限）的数量：与「坏行」分开报。
    unreadable,
    // 游标没命中：调用方应当从第一页重扫，不能当成「没有更多」。
    staleCursor,
    truncated,
    files: files.map((file) => file.name),
    reason: truncated ? 'scan_capped' : staleCursor ? 'cursor_stale' : '',
  };
}

/** 给界面一个「大概有什么」的摘要，不必真的把日志读一遍。 */
export function summarizeAudit(records) {
  const byType = {};
  const byOutcome = {};
  for (const record of records) {
    byType[record.type] = (byType[record.type] || 0) + 1;
    if (record.outcome) byOutcome[record.outcome] = (byOutcome[record.outcome] || 0) + 1;
  }
  return { total: records.length, byType, byOutcome };
}

/**
 * 把 MCP 自己的审计（`mcp-audit.json`）转成统一形状，供查询与导出合并。
 *
 * 为什么不把它搬进新的审计流：那份文件是 `McpAuditLog` 的写入目标，
 * 已有测试与权限命令都依赖它的形状。审计这边只做**读取层合并**，
 * 两边各自演进，谁都不用改谁。
 */
export function readMcpAudit(file, { limit = 500 } = {}) {
  if (!file || !existsSync(file)) return [];
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    if (out.length >= limit) break;
    let item = null;
    try {
      item = JSON.parse(line);
    } catch {
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'call') {
      out.push({
        v: 1,
        at: String(item.at || ''),
        type: 'tool',
        event: 'tool.call',
        actor: { kind: 'mcp', id: String(item.clientId || 'default').slice(0, 40) },
        scope: {
          runId: String(item.runId || '').slice(0, 40),
          projectId: String(item.projectId || '').slice(0, 40),
        },
        outcome: item.ok === true ? 'ok' : 'failed',
        reason: String(item.code || '').slice(0, 160),
        detail: {
          tool: String(item.tool || '').slice(0, 40),
          action: String(item.action || '').slice(0, 24),
          note: String(item.note || '').slice(0, 160),
        },
      });
    } else if (item.type === 'change') {
      out.push({
        v: 1,
        at: String(item.at || ''),
        type: 'perm',
        event: 'perm.change',
        actor: { kind: 'mcp', id: String(item.clientId || item.actor || '').slice(0, 40) },
        reason: String(item.change || '').slice(0, 160),
        detail: {
          change: String(item.change || '').slice(0, 20),
          clientId: String(item.clientId || '').slice(0, 40),
          by: String(item.actor || '').slice(0, 20),
        },
      });
    }
  }
  return out;
}
