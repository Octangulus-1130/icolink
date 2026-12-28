/* eslint-disable complexity, max-lines-per-function -- CLI 子动作分发与模组清单集中在一个函数便于核对确认门。 */
/** Phase 1/2 CLI：drafts get/patch/apply/undo/versions/replan/confirm/run 与 threads new/show。 */
import fs from 'node:fs';
import process from 'node:process';
import { createCore } from '../../src/core.js';
import { withWrite } from './lease.js';
import { waitForRun } from '../wait-run.js';
import { reportRun } from '../report-run.js';
import {
  createThreadWithPlan,
  getDraft,
  getDraftHistory,
  getDraftVersion,
  patchDraft,
  applyDraftPatch,
  undoDraft,
  replanDraft,
  confirmDraft,
  runDraft,
} from '../../src/drafts/service.js';
import { publicThread } from '../../src/drafts/sanitize.js';
import { getModule, listModules } from '../../src/modules/registry.js';

function parseRevision(value) {
  if (value === undefined || value === null || value === '') return undefined;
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
  const baseAction = rest[0] || 'get';
  const action = baseAction === 'show' ? 'get' : baseAction === 'edit' ? 'patch' : baseAction;
  const id = action === 'create' ? '' : rest[1] || '';
  const noIdActions = new Set(['list', 'modules', 'create']);
  if (!id && !noIdActions.has(action)) {
    console.error('缺少草稿 id。示例：icolink drafts get drf_xxx');
    process.exitCode = 1;
    return;
  }
  const core = createCore();
  const run = async () => {
    try {
      if (action === 'create') {
        const prompt = rest[1] || '';
        if (!prompt) {
          console.error('缺少需求文本。示例：icolink drafts create "梳理模块" --with claude,codex');
          process.exitCode = 1;
          return;
        }
        const harnessIds = String(flags.with || '')
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean);
        await core.config.listHarnessesAsync?.().catch(() => {});
        const created = await createThreadWithPlan(core, {
          prompt,
          harnessIds,
          cwd: typeof flags.cwd === 'string' ? flags.cwd : process.cwd(),
          ...(flags.budget ? { budget: JSON.parse(String(flags.budget)) } : {}),
        });
        if (flags.json) console.log(JSON.stringify(created, null, 2));
        else {
          console.log(`  会话 ${created.thread.id} · 草稿 ${created.draft.id} v${created.draft.revision}`);
          console.log(`  标题：${created.draft.title}`);
          console.log(
            `  确认并运行：icolink drafts run ${created.draft.id} --revision ${created.draft.revision} --confirm`,
          );
        }
        core.store.persist();
        return;
      }
      if (action === 'modules') {
        if (id) {
          const mod = getModule(id);
          if (!mod) {
            console.error(`未知模组：${id}`);
            process.exitCode = 1;
            return;
          }
          if (flags.json) console.log(JSON.stringify({ ...mod, version: mod.version || 1 }, null, 2));
          else {
            console.log(`  ${mod.id} · v${mod.version || 1} · ${mod.name} · phase ${mod.phase}`);
            console.log(`  ${mod.description || ''}`);
            console.log(`  参数：${Object.keys(mod.params || {}).join(', ') || '（无）'}`);
          }
          return;
        }
        const list = listModules({ phase: flags.phase ? Number(flags.phase) : 3 }).map((m) => ({
          id: m.id,
          name: m.name,
          category: m.category,
          phase: m.phase,
          version: m.version || 1,
          params: Object.keys(m.params || {}),
          ports: m.ports || { inputs: [], outputs: [] },
        }));
        if (flags.json) console.log(JSON.stringify({ modules: list }, null, 2));
        else {
          for (const m of list)
            console.log(`  ${m.id} · v${m.version} · ${m.name}（${m.category}/P${m.phase}）`);
        }
        return;
      }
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
      if (action === 'versions' || action === 'history') {
        if (flags.rev !== undefined || flags.version !== undefined) {
          const version = getDraftVersion(core, id, flags.rev !== undefined ? flags.rev : flags.version);
          if (flags.json) console.log(JSON.stringify(version, null, 2));
          else {
            console.log(
              `  草稿 ${version.draftId} · v${version.revision} · ${version.source} · ${version.summary}`,
            );
            for (const node of version.draft?.graph?.tasks || []) {
              console.log(`  - ${node.id} [${node.kind}] ${node.title || ''}`);
            }
          }
          return;
        }
        const history = getDraftHistory(core, id);
        if (flags.json) console.log(JSON.stringify(history, null, 2));
        else {
          console.log(`  草稿 ${history.draftId} · 当前 v${history.currentRevision}`);
          for (const item of history.items || []) {
            console.log(
              `  - v${item.revision}${item.current ? '（当前）' : ''} ${item.source} ${item.summary || ''}`,
            );
          }
        }
        return;
      }
      if (action === 'patch') {
        const baseRevision = parseRevision(flags.revision);
        const body = readBodyFile(typeof flags.file === 'string' ? flags.file : '');
        if (flags['risk-ack'] === true) body.riskAck = true;
        if (flags.strict === true) body.strict = true;
        const result = await patchDraft(core, id, { ...body, ...(baseRevision ? { baseRevision } : {}) });
        if (flags.json) console.log(JSON.stringify(result, null, 2));
        else
          console.log(`  已更新草稿 ${id} → v${result.draft.revision}${result.changed ? '' : '（无变化）'}`);
        return;
      }
      if (action === 'apply') {
        const baseRevision = parseRevision(flags.revision);
        const fileBody = typeof flags.file === 'string' && flags.file ? readBodyFile(flags.file) : {};
        const instruction =
          typeof flags.instruction === 'string'
            ? flags.instruction
            : typeof flags.text === 'string'
              ? flags.text
              : fileBody.instruction;
        const body = {
          ...fileBody,
          ...(baseRevision ? { baseRevision } : {}),
          ...(typeof instruction === 'string' ? { instruction } : {}),
          mode: flags.mode === 'apply' ? 'apply' : 'preview',
          ...(flags.target === 'new-draft' ? { target: 'new-draft' } : {}),
          ...(flags['risk-ack'] === true ? { riskAck: true } : {}),
          ...(typeof flags['request-id'] === 'string' ? { requestId: flags['request-id'] } : {}),
          ...(typeof flags.selected === 'string' ? { selectedNodeId: flags.selected } : {}),
        };
        const result = await applyDraftPatch(core, id, body);
        if (flags.json) {
          console.log(JSON.stringify(result, null, 2));
          return;
        }
        if (!result.ok) {
          console.error(`  改图未通过：${result.code || ''} ${result.message || ''}`);
          process.exitCode = 1;
          return;
        }
        console.log(
          `  ${result.applied ? '已应用改图' : '预览改图'} · 风险 ${result.impact?.risk || 'low'} · ${result.summary || result.diff?.summary || ''}`,
        );
        if (result.applied) console.log(`  草稿 ${id} → v${result.revision}`);
        else console.log(`  预览基于 v${result.revision}（未落盘）；应用请加 --mode apply`);
        return;
      }
      if (action === 'replan') {
        const baseRevision = parseRevision(flags.revision);
        const instruction =
          typeof flags.instruction === 'string'
            ? flags.instruction
            : typeof flags.text === 'string'
              ? flags.text
              : '';
        const result = await replanDraft(core, id, {
          ...(baseRevision ? { baseRevision } : {}),
          mode: flags.mode === 'apply' ? 'apply' : 'preview',
          ...(instruction ? { instruction } : {}),
          ...(flags.target === 'new-draft' ? { target: 'new-draft' } : {}),
          ...(typeof flags['plan-mode'] === 'string' ? { planMode: flags['plan-mode'] } : {}),
          ...(typeof flags.module === 'string' ? { moduleId: flags.module } : {}),
        });
        if (flags.json) console.log(JSON.stringify(result, null, 2));
        else {
          console.log(
            `  ${result.applied ? '已重新规划' : '重新规划预览'} · v${result.revision} · ${result.plan?.rationale?.summary || ''}`,
          );
          const nodes = (result.draft || result.proposedDraft)?.graph?.tasks || [];
          for (const node of nodes) console.log(`  - ${node.id} [${node.kind}] ${node.title || ''}`);
        }
        return;
      }
      if (action === 'undo') {
        const baseRevision = parseRevision(flags.revision);
        const toRevision = flags.to !== undefined ? parseRevision(flags.to) : undefined;
        const result = await undoDraft(core, id, {
          ...(baseRevision ? { baseRevision } : {}),
          ...(toRevision ? { toRevision } : {}),
        });
        if (flags.json) console.log(JSON.stringify(result, null, 2));
        else
          console.log(
            `  已撤销草稿 ${id} 到 v${result.restoredFrom} → 新版本 v${result.revision}（确认已失效）`,
          );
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
          ...(flags.rerun === true ? { rerun: true } : {}),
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
      console.error(
        `未知 drafts 动作：${action}（可用：get / patch / apply / undo / versions / replan / confirm / run / modules）`,
      );
      process.exitCode = 1;
    } catch (error) {
      console.error(String(error?.message || error));
      process.exitCode = 1;
    }
  };
  if (['patch', 'apply', 'undo', 'replan', 'confirm', 'run', 'create'].includes(action)) {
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
  if (action === 'list') {
    const filter =
      typeof flags.filter === 'string' ? flags.filter : flags.automation === true ? 'automation' : 'all';
    const projectId =
      typeof flags.project === 'string'
        ? flags.project
        : typeof flags.projectId === 'string'
          ? flags.projectId
          : '';
    const limitRaw = Number(flags.limit ?? 50);
    const limit = Number.isInteger(limitRaw) && limitRaw >= 1 && limitRaw <= 100 ? limitRaw : 50;
    const items = core.threads.list().map((thread) => ({
      id: thread.id,
      title: thread.title || '',
      latestTurn: thread.latestTurn || 1,
      turnCount: Array.isArray(thread.turns) ? thread.turns.length : 0,
      updatedAt: thread.updatedAt || '',
      projectId: thread.projectId || '',
      origin: thread.origin || { kind: 'user' },
      archivedAt: thread.archivedAt || null,
    }));
    let filtered = items;
    if (projectId) filtered = filtered.filter((t) => t.projectId === projectId);
    if (filter === 'automation') filtered = filtered.filter((t) => t.origin?.kind === 'automation');
    else if (filter === 'archived') filtered = filtered.filter((t) => t.archivedAt);
    else if (filter === 'active') filtered = filtered.filter((t) => !t.archivedAt);
    filtered.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    const page = filtered.slice(0, limit);
    if (flags.json) {
      console.log(
        JSON.stringify(
          { threads: page, nextCursor: page.length < filtered.length ? String(limit) : '' },
          null,
          2,
        ),
      );
    } else {
      if (!page.length) console.log('还没有会话。');
      for (const t of page) {
        console.log(
          `  ${t.id} · ${t.title} · 第 ${t.latestTurn} 轮 · ${t.updatedAt}${t.origin?.kind === 'automation' ? ' · 自动' : ''}`,
        );
      }
    }
    return;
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
  console.error(`未知 threads 动作：${action}（可用：new / list / show）`);
  process.exitCode = 1;
}
