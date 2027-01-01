/* icolink · lead 模式下的单任务执行
   任务图调度（runGraph）把每个 ready 的节点交给它：判断条件分支、挑执行者、
   组装 prompt、跑一步、追踪产物、写归因。

   这一段原本内联在 #lead 的 runGraph({ execute }) 里，捕获了 this/runId/
   harnesses/collected 等十来个变量。改成工厂函数后，这些依赖全部显式列出，
   执行逻辑可以脱离编排类阅读与测试。

   注意：collected 与 skippedTasks 是调用方的可变集合，这里只追加、不重建。 */

import { attachProvenance, classifyArtifacts, collectRecentArtifacts } from '../task-graph/artifacts.js';
import { isFileWritingMakerTask } from '../workspace-isolation-policy.js';
import { evaluateCondition } from '../task-graph/condition.js';
import {
  evaluateTransform,
  extractList,
  formatTransformInputs,
  formatTransformResult,
} from '../drafts/transform.js';
import { STATES } from '../status.js';
import { globalBrief, writeGuardHint } from './prompts.js';
import { buildContextSlice, contextRecordForSlice } from '../context-slice.js';
import { resolveContextBudget } from '../context-budget.js';
import { continuationPromptSection } from '../followup/continuation.js';

/**
 * @param {object} deps
 * @param {Function} deps.getRun            取运行快照
 * @param {Function} deps.runStep           跑一步（并发/预算/落库都在里面）
 * @param {string} deps.prompt              用户的原始任务
 * @param {Array} deps.harnesses            全部参与者（续跑时可能只有 1 人）
 * @param {object} deps.settings            全局设置
 * @param {string} deps.materialManifest    材料清单（不含正文）
 * @param {Function} deps.fileClaims        取本运行的文件认领表
 * @param {Set} deps.skippedTasks           条件跳过集合（与调度层共享）
 * @param {Array} deps.collected            已完成的步骤（与汇总共享）
 */
export function createTaskExecutor(deps) {
  const {
    getRun,
    runStep,
    prompt,
    harnesses,
    settings,
    materialManifest,
    fileClaims,
    skippedTasks,
    collected,
    approval = null,
    askUser = null,
    getParams = () => ({}),
    writeTransformKnowledge = null,
    continuation = null,
    // 批次 7：仅 workspaceIsolation='task' 时由编排层注入；shared 时不传，行为与旧版完全一致。
    workspaceManager = null,
  } = deps;
  const continuationText = continuationPromptSection(continuation);

  // 下游要读到上游隔离目录里的结果（即使上游之后合并冲突未写回基线）。
  const collectIsolatedSeeds = (task, graph) => {
    const seeds = [];
    const seen = new Set();
    const push = (seed) => {
      const rel = typeof seed === 'string' ? seed : seed?.path;
      if (typeof rel !== 'string' || !rel) return;
      const key = rel.replace(/\\/g, '/').toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      seeds.push(typeof seed === 'string' ? seed : seed);
    };
    const deletedFromDeps = new Set();
    for (const depId of task.dependencies || []) {
      const up = graph?.get?.(depId);
      if (!up || up.status !== 'COMPLETED' || up.skipped === true) continue;
      const artifacts = Array.isArray(up.artifacts) ? up.artifacts : [];
      const info = workspaceManager?.get?.(up.id);
      const changeByKey = new Map();
      for (const entry of info?.changeSet || []) {
        if (entry && typeof entry.path === 'string') {
          const key = entry.path.replace(/\\/g, '/').toLowerCase();
          changeByKey.set(key, entry);
          if (entry.op === 'delete') deletedFromDeps.add(key);
        }
      }
      for (const artifact of artifacts) {
        if (typeof artifact !== 'string' || !artifact) continue;
        const key = artifact.replace(/\\/g, '/').toLowerCase();
        if (deletedFromDeps.has(key)) continue;
        const change = changeByKey.get(key);
        if (info && change && change.op !== 'delete') {
          // 隔离结果还没合并（或冲突未合并）：下游直接从上游隔离目录取，避免读到旧/空文件。
          push({ path: artifact, root: info.dir });
        } else {
          push(artifact);
        }
      }
    }
    for (const item of Array.isArray(task.inputArtifacts) ? task.inputArtifacts : []) {
      push(item);
    }
    for (const item of Array.isArray(task.expectedOutput) ? task.expectedOutput : []) {
      push({ path: item, optional: true });
    }
    return seeds;
  };

  // eslint-disable-next-line complexity -- 任务执行按 approval/transform/fan-out/普通执行分支处理。
  return async (task, ctx) => {
    const run = getRun();
    // 带 `cancelled` 标记：任务图要把它记成「取消」，而不是一次普通执行失败。
    if (!run || run.cancelled) return { ok: false, cancelled: true, error: '运行已取消' };

    // 条件分支在**启动任何进程之前**求值。跳过要记进 skip 集合，
    // 让这条分支的下游一起跳过；求值不了（引用丢了）按失败处理，
    // 不能当成「不成立」安静地少跑一条路。
    const conditionGuard = evaluateCondition(task, (id) => ctx.graph.get(id), skippedTasks);
    // 有 when 且真的判出了结论：落一个标记，续跑才敢复用这个判断。
    if (task.when && conditionGuard.action !== 'fail') task.conditionEvaluated = true;
    if (conditionGuard.action === 'skip') {
      skippedTasks.add(task.id);
      task.skipped = true;
      return { ok: true, output: `【已跳过】${conditionGuard.reason}`, artifacts: [] };
    }
    if (conditionGuard.action === 'fail') return { ok: false, error: conditionGuard.reason };

    // Phase 3 人工确认闸门：不调用 Harness，等待用户批准/拒绝/超时；不写 userDecision。
    if (task.approval) {
      if (typeof approval !== 'function') return { ok: false, error: '人工确认运行时不可用' };
      return approval(task, ctx);
    }

    // H1.2「向你提问」：普通有界等待节点，进入确定性执行器；不调用 Harness，不伪造答案。
    if (task.askUser) {
      if (typeof askUser !== 'function') return { ok: false, error: '向你提问运行时不可用' };
      return askUser(task, ctx);
    }

    // Phase 3 确定性 transform：纯服务端模板求值，不调用 Harness、不执行任意代码。
    if (task.transform) {
      const upstream = (task.dependencies || [])
        .map((id) => ctx.graph.get(id))
        .filter(Boolean)
        .map((item) => ({ id: item.id, title: item.title, output: item.output }));
      const result = evaluateTransform(task.transform, {
        params: getParams() || {},
        inputs: formatTransformInputs(upstream),
        steps: Object.fromEntries(upstream.map((item) => [item.id, { output: item.output }])),
      });
      if (!result.ok) return { ok: false, error: result.message || 'transform 失败' };
      const text = formatTransformResult(result.outputs);
      if (task.transform.writeKnowledge === true && typeof writeTransformKnowledge === 'function') {
        try {
          writeTransformKnowledge(task, text);
        } catch {
          /* 黑板写入失败不影响确定性结果 */
        }
      }
      return { ok: true, output: text, artifacts: [] };
    }

    // 在**全部参与者**里找，而不是只在 workers 里：续跑可能只有一个人，
    // 那时 workers 为空，按 workers 找会得到「找不到执行者」。
    // 正常主管模式的规划已经保证任务只派给 workers，这一改不会放宽校验。
    const harness =
      harnesses.find((item) => item.id === task.assignedHarness) ||
      // 单人续跑没有分配器可用：任务里没写执行者（从未开跑过）时，
      // 唯一的那个人就是执行者，不该报「找不到」。
      (harnesses.length === 1 ? harnesses[0] : null);
    if (!harness) return { ok: false, error: `找不到执行者 ${task.assignedHarness}` };

    // 批次 7：只有会写文件的 maker 任务在 task 模式下才建隔离工作区；
    // 初始化失败必须失败关闭（绝不悄悄退回共享 cwd 假装隔离）。
    const wantsIsolation = Boolean(workspaceManager) && isFileWritingMakerTask(task);
    let isolatedInfo = null;
    if (wantsIsolation) {
      try {
        isolatedInfo = await workspaceManager.prepare(task.id, collectIsolatedSeeds(task, ctx.graph));
        task.workspace = workspaceManager.workspaceOf(task.id);
      } catch (error) {
        return {
          ok: false,
          error: `任务工作区隔离初始化失败：${String(error?.message || error).slice(0, 200)}`,
        };
      }
    }
    const scanIsolation = async () => {
      if (!isolatedInfo) return null;
      try {
        const scanned = await workspaceManager.scan(task.id);
        task.workspace = workspaceManager.workspaceOf(task.id);
        return scanned;
      } catch (error) {
        // 隔离目录被替换成链接/越界/别名：不产出 artifacts/changeSet，记 skipped 并交人。
        task.needsHuman = true;
        task.artifacts = [];
        task.workspace = workspaceManager.workspaceOf(task.id);
        const failure = new Error(`任务隔离目录校验失败：${String(error?.message || error).slice(0, 180)}`);
        failure.code = 'unsafe_isolation_dir';
        failure.reason = error?.reason || 'unsafe_isolation_dir';
        throw failure;
      }
    };

    // 运行期有界 fan-out（over 上游结构化数组字段）：在一个普通任务内按列表
    // 有界展开调用（≤16 项），每次调用仍走 runStep（预算/取消/超时/落盘一致）。
    if (task.fanOut?.over) {
      const upstreamTasks = (task.dependencies || []).map((id) => ctx.graph.get(id)).filter(Boolean);
      const source =
        upstreamTasks.find((item) => item.status === 'COMPLETED' && item.skipped !== true) ||
        upstreamTasks[0];
      const items = extractList(source?.output || '', task.fanOut.over).slice(
        0,
        Math.min(16, Math.max(1, Number(task.fanOut.maxItems) || 16)),
      );
      if (!items.length) {
        return {
          ok: true,
          output: `【fan-out】上游字段「${task.fanOut.over}」为空，未展开`,
          artifacts: [],
        };
      }
      const variable = task.fanOut.itemVar || 'item';
      const chunks = [];
      for (let i = 0; i < items.length; i += 1) {
        if (ctx.signal?.aborted) return { ok: false, cancelled: true, error: '已取消' };
        const raw = items[i];
        const itemText = typeof raw === 'string' ? raw : JSON.stringify(raw);
        const re = new RegExp(`\\{\\{\\s*${variable}\\s*\\}\\}`, 'g');
        const promptText = re.test(task.description)
          ? task.description.replace(re, () => itemText)
          : `${task.description}\n\n当前项（${variable}）：${itemText}`;
        const step = await runStep(harness, {
          prompt: `${promptText}${continuationText ? `\n\n${continuationText}` : ''}\n\n（整体目标与约束，仅供对齐：\n${globalBrief(prompt)}）`,
          role: 'maker',
          label: `${task.title} · ${i + 1}/${items.length}`,
          taskId: task.id,
          ...(isolatedInfo ? { cwd: isolatedInfo.dir } : {}),
        });
        collected.push({ ...step, taskId: task.id });
        if (step.state === STATES.CANCELLED) {
          const scanned = await scanIsolation();
          if (scanned) task.artifacts = scanned.artifacts;
          return { ok: false, cancelled: true, error: '已取消', artifacts: task.artifacts || [] };
        }
        if (step.reason === 'budget_degraded') {
          const scanned = await scanIsolation();
          if (scanned) task.artifacts = scanned.artifacts;
          return {
            ok: true,
            skipped: true,
            output: '【预算降级，未执行】',
            artifacts: task.artifacts || [],
          };
        }
        if (step.state !== STATES.COMPLETED || !String(step.output || '').trim()) {
          const scanned = await scanIsolation();
          if (scanned) task.artifacts = scanned.artifacts;
          return {
            ok: false,
            error: step.error || step.note || `fan-out 第 ${i + 1} 项失败`,
            artifacts: task.artifacts || [],
          };
        }
        chunks.push(`### ${i + 1}. ${itemText.slice(0, 80)}\n${step.output}`);
      }
      const scanned = await scanIsolation();
      if (scanned) task.artifacts = scanned.artifacts;
      return { ok: true, output: chunks.join('\n\n'), artifacts: task.artifacts || [] };
    }

    // 批次 6A：上下文按任务切片（ContextSlice）组装，取代原来只拼直接依赖的
    // dependencyContext。任务/约束、复核意见、写保护、直接依赖（引用优先/摘要/
    // 去重/丢弃留痕）、材料清单、话题续跑与整体约束都在一份有预算、可解释的切片
    // 里；步骤 context 只落有界 slice 摘要，不存正文。
    const fixHint = ctx.previousReview || '';
    // 重试/返工时把已产出的文件摆到它面前，减少重复创建（O-206 第 7 条）。
    const guard = ctx.attempt > 0 || ctx.revision > 0 ? writeGuardHint(task.artifacts) : '';
    // 整体任务只给有界摘要，不再原样复制（O-202 第 9 条 / O-211）。
    const overview = globalBrief(prompt);
    const directDeps = (task.dependencies || [])
      .map((id) => ctx.graph.get(id))
      .filter((up) => up && up.status === 'COMPLETED')
      .map((up) => ({
        id: up.id,
        title: up.title,
        output: up.output,
        artifacts: up.artifacts || [],
      }));
    const slice = buildContextSlice({
      role: 'maker',
      bucket: task.taskType || (Array.isArray(task.requires) ? task.requires[0] : '') || '',
      task,
      directDeps,
      artifacts: Array.isArray(task.artifacts) ? task.artifacts : [],
      threadSlice: continuationText,
      materialIndex: materialManifest || '',
      previousReview: fixHint,
      writeGuard: guard,
      overview,
      harness,
      settings,
    });
    const baseBudget = resolveContextBudget({ harness, settings });
    const budgetSource = Number(task.contextBudgetChars) > 0 ? 'task' : baseBudget.source;
    const contextInfo = {
      text: '',
      stats: contextRecordForSlice(slice, { budgetSource }),
    };
    const stepPrompt = slice.brief;

    const startedAtDate = new Date();
    // 时间戳要在**调用 #runStep 之前**取：追踪的语义是「这段窗口内写过的
    // 文件」，取晚了会漏掉刚开始那几毫秒。
    const startedAtMs = startedAtDate.getTime();
    let step;
    let tracked;
    try {
      // O-212：先执行，再单次扫描「这之后写过的文件」。
      // 之前这里填的是 `task.expectedOutput`——那是「期望产出什么」，被当成
      // 「实际产出了什么」用，下游会被告知去读一个并不存在的文件。
      //
      // 注意不能用「执行前后各拍一次」的做法：那次前置快照会把 step 的注册
      // 推迟一拍，run 会趁这个空隙被判成终态，随后 addStep 落空、整次运行
      // 永远停在「进行中」。
      step = await runStep(harness, {
        prompt: stepPrompt,
        role: 'maker',
        label: task.title,
        context: contextInfo.stats,
        // 条目的「关联任务」靠它（O-209 第 8 条）：没有它，下游只能知道
        // 「某个 Agent 说过」，无法回到具体哪一步。
        taskId: task.id,
        ...(isolatedInfo ? { cwd: isolatedInfo.dir } : {}),
      });
      if (isolatedInfo) {
        const scanned = await scanIsolation();
        task.artifacts = scanned.artifacts;
        tracked = { artifacts: scanned.artifacts, tracked: true, truncated: scanned.truncated };
      } else {
        tracked = await collectRecentArtifacts(run.cwd, startedAtMs);
      }
    } catch (error) {
      if (isolatedInfo) {
        if (error?.code !== 'unsafe_isolation_dir') {
          const scanned = await scanIsolation().catch(() => null);
          if (scanned) task.artifacts = scanned.artifacts;
        } else {
          task.artifacts = [];
          task.workspace = workspaceManager.workspaceOf(task.id);
        }
      }
      // 执行抛错时追踪结果仍带着已落盘的部分（O-206 第 3 条），
      // 原样往上抛，让调度层保留中间成果。
      const wrapped = new Error(String(error?.message || error));
      wrapped.artifacts =
        error?.artifacts ||
        (isolatedInfo
          ? {
              artifacts: task.artifacts || [],
              added: [],
              modified: [],
              removed: [],
              tracked: true,
              truncated: false,
            }
          : undefined);
      wrapped.status = error?.status;
      wrapped.code = error?.code;
      throw wrapped;
    }

    // 带上 taskId：汇总前要按任务过滤掉「复核没过」的产出。
    // 不这样做，一份被复核两次拒绝的东西照样会进最终答案。
    // 先登记引用，等归因字段补齐后再原地回填：sources/provenance 需要拿到
    // 真实的 artifacts/artifactCount/artifactsTruncated，而不是空壳。
    const collectedEntry = { ...step, taskId: task.id };
    collected.push(collectedEntry);
    const done = step.state === STATES.COMPLETED && String(step.output || '').trim().length > 0;
    // 预算降级不是执行失败：这一步没有跑，但已有产出仍要收尾。按「跳过」
    // 返回，任务图会记 skipped，而不是 FAILED/BLOCKED。
    if (step.reason === 'budget_degraded') {
      return { ok: true, skipped: true, output: '【预算降级，未执行】', artifacts: [] };
    }
    task.artifacts = tracked.artifacts;
    // 归因：同一文件被别的任务先认领时标成 shared，不当作本任务的独占成果。
    const claims = fileClaims();
    const classified = classifyArtifacts(claims, task.id, tracked.artifacts);
    task.artifactsShared = classified.shared;
    attachProvenance(task, {
      runId: run.id,
      projectId: run.projectId,
      harnessId: harness.id,
      files: tracked.artifacts,
      shared: classified.shared,
      tracked: tracked.tracked,
      truncation: tracked.truncated,
      startedAt: startedAtDate.toISOString(),
      endedAt: new Date().toISOString(),
    });
    Object.assign(collectedEntry, {
      artifacts: [...task.artifacts],
      artifactCount: task.provenance.artifactCount,
      artifactsTruncated: task.provenance.artifactsTruncated,
      provenance: task.provenance,
    });

    return {
      ok: done,
      output: step.output,
      artifacts: tracked.artifacts,
      error: done ? '' : step.error || step.note || '没有产出',
      // 预算停止/用户取消都会让步骤以 CANCELLED 收尾。调度层据此按取消
      // 结算，而不是再记一次「执行失败」。
      cancelled: step.state === STATES.CANCELLED,
    };
  };
}
