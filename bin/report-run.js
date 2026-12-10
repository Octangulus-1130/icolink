/**
 * 运行结果的一行式汇报（CLI 与 workflows 命令共用）。
 */

import process from 'node:process';

export function reportRun(run, runId) {
  if (!run) {
    console.error(`运行 ${runId} 已不在本地记录里（可能被保留策略清理）。`);
    process.exitCode = 1;
    return;
  }
  if (run.budget?.paused) {
    // 等授权只发生在发起它的进程里，别处 `budget --grant` 会拿到 404。
    // 与其给一条用户执行不了的命令，不如把事实说清楚。
    console.log(
      `运行 ${run.id} 因预算用尽停在等授权，且只存在于本进程；` +
        '命令行无法跨进程授权，请在桌面应用的运行页处理，或调高预算上限后重跑。',
    );
    return;
  }
  console.log(`状态：${run.state}${run.outcome ? `（${run.outcome}）` : ''}`);
  if (run.note) console.log(`说明：${run.note}`);
}
