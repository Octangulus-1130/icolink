/* eslint-disable complexity -- CLI 子动作分发集中在一个函数便于核对确认门。 */
/** Phase 1 CLI：drafts get/patch/confirm/run 与 threads new/show（全部走确认门）。 */
import fs from 'node:fs';
import process from 'node:process';
import { createCore } from '../../src/core.js';
import { withWrite } from './lease.js';
import { waitForRun } from '../wait-run.js';
import { reportRun } from '../report-run.js';
import {
  createThreadWithPlan,
  getDraft,
  patchDraft,
  confirmDraft,
  runDraft,
} from '../../src/drafts/service.js';
import { publicThread } from '../../src/drafts/sanitize.js';

function parseRevision(value) {
  if (value === undefined || value === null) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error('--revision 需要正整数');
  return n;
}

function readBodyFile(file) {
  if (!file) return {};
  const raw = fs.readFileSync(file, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('JSON 文件必须是对象');
  return parsed;
}

export async function commandDrafts(argv, { parseArgs }) {
  const { flags, rest } = parseArgs(argv);
  const action = rest[0] || 'get';
  const id = rest[1] || '';
  if (!id) {
    console.error('缺少草稿 id。示例：icolink drafts get drf_xxx');
    process.exitCode = 1;
    return;
  }
  const core = createCore();
  const run = async () => {
    try {
      if (action === 'get') {
        const detail = getDraft(core, id, { preview: flags.preview === true });
        if (flags.json) console.log(JSON.stringify(detail, null, 2));
        else {
          const d = detail.draft;
          console.log(`  草稿 ${d.id} · v${d.revision} · ${d.status} · ${d.title}`);
          console.log(
            `  校验：${detail.validation.ok ? '通过' : detail.validation.problems.map((p) => p.code).join(', ')}`,
          );
          for (const node of d.graph?.tasks || []) {
            console.log(
              `  - ${node.id} [${node.kind}] ${node.title}${node.assignedHarness ? ` · ${node.assignedHarness}` : ''}`,
            );
          }
        }
        return;
      }
      if (action === 'patch') {
        const baseRevision = parseRevision(flags.revision);
        const body = readBodyFile(typeof flags.file === 'string' ? flags.file : '');
        const result = await patchDraft(core, id, { ...body, ...(baseRevision ? { baseRevision } : {}) });
        if (flags.json) console.log(JSON.stringify(result, null, 2));
        else
          console.log(`  已更新草稿 ${id} → v${result.draft.revision}${result.changed ? '' : '（无变化）'}`);
        return;
      }
      if (action === 'confirm') {
        const revision = parseRevision(flags.revision);
        const result = await confirmDraft(core, id, {
          confirm: true,
          ...(revision ? { confirmedRevision: revision } : {}),
        });
        if (flags.json) console.log(JSON.stringify(result, null, 2));
        else console.log(`  已确认草稿 ${id} v${result.confirmation.revision}（未运行）`);
        return;
      }
      if (action === 'run') {
        const confirmed =
          flags.confirm === true || flags.confirm === 'true' || flags.yes === true || flags.yes === 'true';
        const revision = parseRevision(flags.revision);
        if (!confirmed) {
          console.error('草稿运行需要显式 --confirm（未确认不会启动运行）');
          process.exitCode = 2;
          return;
        }
        const draft = getDraft(core, id).draft;
        await core.config.listHarnessesAsync?.().catch(() => {});
        const result = await runDraft(core, id, {
          confirmedRevision: revision ?? draft.revision,
          confirm: true,
        });
        if (flags.json) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        console.log(`  已启动运行 ${result.run.id}`);
        const final = await waitForRun(core, result.run.id);
        reportRun(final, result.run.id);
        core.store.persist();
        return;
      }
      console.error(`未知 drafts 动作：${action}（可用：get / patch / confirm / run）`);
      process.exitCode = 1;
    } catch (error) {
      console.error(String(error?.message || error));
      process.exitCode = 1;
    }
  };
  if (action === 'patch' || action === 'confirm' || action === 'run') {
    return withWrite(core, 'CLI 草稿', run);
  }
  return run();
}

export async function commandThreads(argv, { parseArgs }) {
  const { flags, rest } = parseArgs(argv);
  const action = rest[0] || 'show';
  const core = createCore();
  if (action === 'new') {
    const prompt = rest[1];
    if (!prompt) {
      console.error('缺少需求文本。示例：icolink threads new "梳理模块" --with claude,codex');
      process.exitCode = 1;
      return;
    }
    const harnessIds = String(flags.with || '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    return withWrite(core, 'CLI 线程', async () => {
      try {
        await core.config.listHarnessesAsync().catch(() => {});
        const created = await createThreadWithPlan(core, {
          prompt,
          harnessIds,
          cwd: flags.cwd || process.cwd(),
          ...(flags.budget ? { budget: JSON.parse(String(flags.budget)) } : {}),
        });
        if (flags.json) {
          console.log(JSON.stringify(created, null, 2));
        } else {
          console.log(`  会话 ${created.thread.id} · 草稿 ${created.draft.id} v${created.draft.revision}`);
          console.log(`  标题：${created.draft.title}`);
          console.log(
            `  确认并运行：icolink drafts run ${created.draft.id} --revision ${created.draft.revision} --confirm`,
          );
        }
        core.store.persist();
      } catch (error) {
        console.error(String(error?.message || error));
        process.exitCode = 1;
      }
    });
  }
  if (action === 'show') {
    const id = rest[1];
    const thread = core.threads.get(id);
    if (!thread) {
      console.error(`找不到会话 ${id || ''}`);
      process.exitCode = 1;
      return;
    }
    if (flags.json) console.log(JSON.stringify({ thread: publicThread(thread) }, null, 2));
    else {
      console.log(`  会话 ${thread.id} · ${thread.title} · 第 ${thread.latestTurn} 轮`);
      for (const turn of thread.turns) {
        console.log(
          `  - 轮次 ${turn.turn} [${turn.status}] 草稿 ${turn.draftId || '-'} 运行 ${turn.runId || '-'}`,
        );
      }
    }
    return;
  }
  console.error(`未知 threads 动作：${action}（可用：new / show）`);
  process.exitCode = 1;
}
