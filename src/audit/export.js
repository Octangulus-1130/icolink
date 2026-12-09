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
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { redactAuditText } from './redact.js';
import { selectAuditFiles } from './query.js';

/** 导出上限。超过就截断并在尾行写明，不悄悄少给。 */
export const MAX_EXPORT_RECORDS = 200000;
export const MAX_EXPORT_BYTES = 32 * 1024 * 1024;

const CSV_COLUMNS = [
  'at', 'type', 'event', 'outcome', 'runId', 'stepId', 'harnessId', 'actor', 'reason', 'detail',
];

/** CSV 转义：含逗号/引号/换行时加引号，内部引号双写。 */
function csvCell(value) {
  const text = value == null ? '' : String(value);
  if (!/[",\n\r]/.test(text)) return text;
  return `"${text.replace(/"/g, '""')}"`;
}

function filterRecord(record, filters) {
  const { type, event, runId, harnessId, projectId, outcome, from, to } = filters;
  if (type && record.type !== type) return false;
  if (event && record.event !== event) return false;
  if (runId && record.scope?.runId !== runId) return false;
  if (harnessId && record.scope?.harnessId !== harnessId) return false;
  if (projectId && record.scope?.projectId !== projectId) return false;
  if (outcome && record.outcome !== outcome) return false;
  if (from && record.at && record.at < from) return false;
  if (to && record.at && record.at > to) return false;
  return true;
}

/**
 * 导出的每一行都再过一次脱敏。
 *
 * 理由不是「写的时候没脱敏」，而是导出可能读到**别人手改过的旧文件**，
 * 或者更早版本写的记录。导出是这些数据离开这台机器的最后一道口。
 */
function harden(record) {
  const out = { ...record };
  if (typeof out.reason === 'string') out.reason = redactAuditText(out.reason);
  if (out.detail && typeof out.detail === 'object') {
    const detail = {};
    for (const [key, value] of Object.entries(out.detail)) {
      detail[key] = typeof value === 'string' ? redactAuditText(value) : value;
    }
    out.detail = detail;
  }
  return out;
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
export function buildAuditExport(dir, {
  format = 'jsonl',
  from = '', to = '', type = '', event = '', runId = '', harnessId = '', projectId = '',
  outcome = '', q = '', now = () => new Date(),
} = {}) {
  const files = selectAuditFiles(dir, { from, to });
  const needle = String(q || '').trim().toLowerCase().slice(0, 100);
  const records = [];
  let truncated = false;
  let skipped = 0;

  for (const file of files) {
    let text = '';
    try {
      text = readFileSync(path.join(dir, file.name), 'utf8');
    } catch {
      skipped += 1;
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      if (records.length >= MAX_EXPORT_RECORDS) {
        truncated = true;
        break;
      }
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
      if (!filterRecord(record, { type, event, runId, harnessId, projectId, outcome, from, to })) continue;
      if (needle) {
        const hay = `${record.reason || ''} ${JSON.stringify(record.detail || {})}`.toLowerCase();
        if (!hay.includes(needle)) continue;
      }
      records.push(harden(record));
    }
    if (truncated) break;
  }

  const generatedAt = now().toISOString();
  const filters = { from, to, type, event, runId, harnessId, projectId, outcome, q };
  const stamp = `${(from || '').slice(0, 10) || 'all'}-${(to || '').slice(0, 10) || 'now'}`
    .replace(/[^0-9a-z-]/gi, '');

  if (format === 'csv') {
    const lines = [CSV_COLUMNS.join(',')];
    for (const record of records) {
      const row = flatten(record);
      lines.push(CSV_COLUMNS.map((column) => csvCell(row[column])).join(','));
    }
    const text = `${lines.join('\n')}\n`;
    return {
      text,
      format: 'csv',
      lines: records.length,
      truncated,
      skipped,
      files: files.map((file) => file.name),
      filename: `icolink-audit-${stamp}.csv`,
      byteLength: Buffer.byteLength(text),
    };
  }

  const lines = [];
  lines.push(JSON.stringify({
    type: 'export.header', v: 1, at: generatedAt, filters, records: records.length,
  }));
  for (const record of records) lines.push(JSON.stringify(record));
  lines.push(JSON.stringify({
    type: 'export.footer', v: 1, at: generatedAt, lines: records.length, truncated, skipped,
  }));

  let text = `${lines.join('\n')}\n`;
  if (Buffer.byteLength(text) > MAX_EXPORT_BYTES) {
    // 超字节闸：按行退，直到落回上限内。退掉的行必须体现在 footer 里，
    // 否则「导出了 8 万条」和文件里实际的条数对不上。
    let keep = lines.length - 1;
    while (keep > 2 && Buffer.byteLength(`${lines.slice(0, keep).join('\n')}\n`) > MAX_EXPORT_BYTES) {
      keep -= 1;
    }
    const kept = lines.slice(0, keep);
    const realLines = kept.length - 1;
    kept.push(JSON.stringify({
      type: 'export.footer', v: 1, at: generatedAt, lines: realLines,
      truncated: true, skipped, reason: 'byte_cap',
    }));
    text = `${kept.join('\n')}\n`;
    return {
      text,
      format: 'jsonl',
      lines: realLines,
      truncated: true,
      skipped,
      files: files.map((file) => file.name),
      filename: `icolink-audit-${stamp}.jsonl`,
      byteLength: Buffer.byteLength(text),
    };
  }

  return {
    text,
    format: 'jsonl',
    lines: records.length,
    truncated,
    skipped,
    files: files.map((file) => file.name),
    filename: `icolink-audit-${stamp}.jsonl`,
    byteLength: Buffer.byteLength(text),
  };
}
