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
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { clampInt } from '../util.js';
import { normalizeAuditRecord } from './schema.js';
import { maskRecord } from './redact.js';

const FILE_RE = /^audit-(\d{4})-(\d{2})(?:\.p(\d{1,3}))?\.jsonl$/;
/** 单次查询最多扫这么多行。超出就把范围交给调用方去收窄。 */
export const MAX_SCAN_LINES = 20000;
export const MAX_LIMIT = 500;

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

/**
 * 按时间范围选文件。不能假设「本月＝当期文件」——保留策略与跨月轮转
 * 都可能让当前月之外的文件才是查询目标。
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
  return names
    .map(parseFile)
    .filter(Boolean)
    .filter((file) => (!fromMonth || file.month >= fromMonth) && (!toMonth || file.month <= toMonth))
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
 * 读一页审计。
 *
 * 返回值里刻意带上 `scanned` / `skipped` / `truncated` / `files`：
 * 用户看到的必须是「实际读了什么」，而不是「以为读了什么」。
 */
export function readAudit(dir, {
  from = '', to = '', type = '', event = '', runId = '', harnessId = '', projectId = '',
  outcome = '', q = '', limit = 200, cursor = '', maxScanLines = MAX_SCAN_LINES,
  // 读侧也要掩码：文件可能来自旧版本，也可能被人改过。写入时掩过不代表
  // 读到的就是掩过的。
  home = '', roots = [],
} = {}) {
  const files = selectAuditFiles(dir, { from, to });
  const wanted = clampInt(limit, 1, MAX_LIMIT, 200);
  const needle = String(q || '').trim().toLowerCase().slice(0, 100);
  const cap = clampInt(maxScanLines, 100, MAX_SCAN_LINES, MAX_SCAN_LINES);

  const rows = [];
  let scanned = 0;
  let skipped = 0;
  let truncated = false;

  // 从最新的文件往回读：截断时保证「最近发生的」一定在里面。
  for (let i = files.length - 1; i >= 0; i -= 1) {
    if (scanned >= cap) {
      truncated = true;
      break;
    }
    const file = files[i];
    let text = '';
    try {
      text = readFileSync(path.join(dir, file.name), 'utf8');
    } catch {
      skipped += 1;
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
      if (!matchOne(masked, { type, event, runId, harnessId, projectId, outcome })) continue;
      if (from && masked.at && masked.at < from) continue;
      if (to && masked.at && masked.at > to) continue;
      if (needle && !searchable(masked).includes(needle)) continue;
      rows.push({ record: masked, file: file.name, line: index + 1 });
    }
    if (truncated) break;
  }

  // 倒序收集后按 (at, 文件, 行号) 再排一次：跨文件交替写入时，
  // 单纯按文件倒序会让同一条时间线断开。
  rows.sort((a, b) => {
    const at = String(b.record.at || '').localeCompare(String(a.record.at || ''));
    if (at !== 0) return at;
    const file = String(b.file).localeCompare(String(a.file));
    if (file !== 0) return file;
    return b.line - a.line;
  });

  let start = 0;
  if (cursor) {
    const index = rows.findIndex((row) => `${row.record.at}|${row.file}|${row.line}` < cursor);
    // 找不到（文件被清理过）就从头开始：宁可重复一条，也不要假装没有更多。
    start = index === -1 ? rows.length : index;
  }
  const page = rows.slice(start, start + wanted);
  const next = page.length === wanted && start + wanted < rows.length
    ? `${page[page.length - 1].record.at}|${page[page.length - 1].file}|${page[page.length - 1].line}`
    : '';

  return {
    records: page.map((row) => row.record),
    nextCursor: next,
    scanned,
    skipped,
    truncated,
    files: files.map((file) => file.name),
    reason: truncated ? 'scan_capped' : '',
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
          action: String(item.action || '').slice(0, 12),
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
