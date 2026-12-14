/**
 * run / resume 子命令（Batch 3e 收口）。
 */

import process from 'node:process';
import path from 'node:path';
import { createCore } from '../../src/core.js';
import { registerActiveProcess } from '../../src/data-lease.js';
import { reportRun } from '../report-run.js';
import { waitForRun } from '../wait-run.js';
import { isTerminal } from '../../src/status.js';

/** CLI 运行同样会写数据目录：登记到名册，备份/恢复会据此拒绝。 */
function leaseDataDir(core, role) {
  const release = registerActiveProcess(path.dirname(core.store.file), role);
  process.once('exit', release);
  return release;
}

export async function commandResume(argv, { parseArgs }) {
  const { flags, rest } = parseArgs(argv);
  const runId = rest[0];
  if (!runId) {
    console.error('缺少运行 id。示例：icolink resume run_xxx');
    process.exitCode = 1;
    return;
  }
  const core = createCore();
  leaseDataDir(core, 'CLI 续跑');
  try {
    const plan = await core.orchestrator.resumePlanOf(runId);
    if (!plan.ok) {
      console.error(`不能续跑：${plan.summary}`);
      process.exitCode = 1;
      return;
    }
    console.log(plan.summary);
    const run = await core.orchestrator.resumeRun(runId, {
      harnessIds: flags.with
        ? String(flags.with)
            .split(',')
            .map((id) => id.trim())
            .filter(Boolean)
        : [],
      note: flags.note ? String(flags.note) : '',
    });
    console.log(`已提交续跑：${run.id}（原运行 ${runId}）`);
    reportRun(await waitForRun(core, run.id), run.id);
  } catch (error) {
    console.error(String(error?.message || error));
    process.exitCode = 1;
  }
}

export async function commandRun(argv, { parseArgs }) {
  const { flags, rest } = parseArgs(argv);
  const prompt = rest[0];
  if (!prompt) {
    console.error('缺少指令。示例：icolink run "梳理这个模块的耦合点" --with claude,codex');
    process.exitCode = 1;
    return;
  }
  const ids = String(flags.with || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (!ids.length) {
    console.error('缺少 --with，例如 --with claude,codex。先用 icolink list 查看可用项。');
    process.exitCode = 1;
    return;
  }

  const core = createCore();
  leaseDataDir(core, 'CLI 运行');
  const run = await core.orchestrator.start({
    prompt,
    harnessIds: ids,
    mode: flags.mode || 'broadcast',
    cwd: flags.cwd || process.cwd(),
    rounds: flags.rounds,
    synthesize: flags['no-synthesize'] ? false : true,
    timeoutMs: flags.timeout ? Number(flags.timeout) * 1000 : undefined,
    // 规划失败后是否退回广播。默认 stop：编程任务里广播可能让多个 Agent
    // 并发改同一批文件，要不要退化由用户显式决定。
    planFallback: flags['plan-fallback'] === 'broadcast' ? 'broadcast' : 'stop',
  });

  console.log(`  运行 ${run.id} · ${run.mode} · ${run.harnessIds.join(', ')}`);
  const labels = new Map();
  core.store.subscribe(run.id, (event) => {
    if (event.t !== 'run' || !event.run) return;
    for (const step of event.run.steps) {
      const key = `${step.id}`;
      const round = Number(step.round) > 1 ? ` · 第 ${step.round} 轮` : '';
      const line = `${step.name} · ${step.label || step.role}${round}`;
      if (labels.get(key) !== step.state) {
        labels.set(key, step.state);
        console.log(`  ${line} → ${step.state}`);
      }
    }
  });

  const deadline = Date.now() + (flags.timeout ? Number(flags.timeout) * 1000 : 1_800_000);
  let final = core.store.get(run.id);
  while (Date.now() < deadline && final && !isTerminal(final.state)) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    final = core.store.get(run.id);
  }

  console.log('');
  console.log(
    `  状态 ${final.state}${final.outcome ? ` (${final.outcome})` : ''}${final.note ? ` · ${final.note}` : ''}`,
  );
  for (const step of final.steps) {
    console.log('');
    console.log(`--- ${step.name} · ${step.state}${step.error ? ` · ${step.error}` : ''} ---`);
    console.log(String(step.output || '（无输出）').slice(0, 20000));
  }
  if (final.synthesis) {
    console.log('');
    console.log(`=== 汇总 · ${final.synthesis.name} · ${final.synthesis.state} ===`);
    console.log(String(final.synthesis.output || '（无汇总）').slice(0, 20000));
  }
  core.store.persist();
}
