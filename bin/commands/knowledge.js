/**
 * D4 `icolink knowledge` 只读子命令：search / list。
 *
 * 复用 /api/knowledge 同源的参数校验与 searchKnowledgePayload（范围必填、
 * 项目归属、知识存储脱敏），不回显密钥或敏感正文。
 */

import process from 'node:process';
import { createCore } from '../../src/core.js';
import { parseKnowledgeFilters, searchKnowledgePayload } from '../../src/routes/knowledge.js';
import { maskReportText } from '../../src/path-redact.js';

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

function stringFlag(flags, ...names) {
  for (const name of names) if (typeof flags[name] === 'string') return flags[name];
  return '';
}

function paramsOf(flags, rest, action) {
  const params = new URLSearchParams();
  const set = (key, value) => {
    if (typeof value === 'string' && value) params.set(key, value);
  };
  if (action === 'list') set('runId', rest[1] || stringFlag(flags, 'runId', 'run'));
  else {
    set('projectId', stringFlag(flags, 'projectId', 'project'));
    set('workspace', stringFlag(flags, 'workspace'));
    set('runId', stringFlag(flags, 'runId', 'run'));
    set('threadId', stringFlag(flags, 'threadId', 'thread'));
    set('query', stringFlag(flags, 'query', 'q'));
    set('type', stringFlag(flags, 'type'));
    set('stage', stringFlag(flags, 'stage'));
    set('verification', stringFlag(flags, 'verification'));
    set('from', stringFlag(flags, 'from'));
    set('to', stringFlag(flags, 'to'));
    set('cursor', stringFlag(flags, 'cursor'));
    set('limit', stringFlag(flags, 'limit'));
  }
  return params;
}

export async function commandKnowledge(argv, { parseArgs }) {
  const { flags, rest } = parseArgs(argv);
  const action = rest[0] || 'search';
  if (action !== 'search' && action !== 'list') {
    fail(`未知子命令：${action}（可用：search / list）`);
    return;
  }
  const params = paramsOf(flags, rest, action);
  let filters;
  try {
    filters = parseKnowledgeFilters(new URL(`http://local/api/knowledge?${params}`));
  } catch (error) {
    fail(error?.message || String(error));
    return;
  }
  const core = createCore({ autoPruneAudit: false });
  let payload;
  try {
    payload = searchKnowledgePayload(core, filters);
  } catch (error) {
    fail(error?.message || String(error));
    return;
  }
  if (flags.json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  if (!payload.entries.length) {
    console.log('没有匹配的知识条目。');
    return;
  }
  const roots = core.config?.settings?.workspaceRoots || [];
  for (const entry of payload.entries) {
    const content = maskReportText(String(entry.content || ''), { max: 220, roots }).replace(/\r?\n+/g, ' ');
    console.log(
      `${entry.id || ''}  [${entry.type || ''}/${entry.stage || ''}/${entry.verification || ''}]  ${maskReportText(String(entry.title || ''), { max: 80, roots })}`,
    );
    if (content) console.log(`  ${content}`);
  }
  if (payload.nextCursor) console.log(`下一批：--cursor ${payload.nextCursor}`);
}
