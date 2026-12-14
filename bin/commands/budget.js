/**
 * `commandBudget` 子命令（Batch 3e）。
 *
 * 参数解析由主入口注入，避免每个命令模块各带一份 argv 约定；
 * 退出码仍写 process.exitCode，不在这里 process.exit。
 */

import process from 'node:process';
import { createCore } from '../../src/core.js';
import { withWrite } from './lease.js';

export async function commandBudget(argv, { parseArgs }) {
  const { flags, rest } = parseArgs(argv);
  const runId = rest[0];
  if (!runId) {
    console.error('缺少运行 id。示例：icolink budget run_xxx --grant');
    process.exitCode = 1;
    return;
  }
  const core = createCore();
  const grant = flags.grant === true || flags.grant === '';
  const deny = flags.deny === true || flags.deny === '';
  if (!grant && !deny) {
    console.error('需要 --grant 或 --deny 之一。');
    process.exitCode = 1;
    return;
  }
  // 授权与拒绝都会改运行记录里的预算账本：这是写操作，要登记。
  return withWrite(core, 'CLI 预算', async () => {
    try {
      const seconds = Number(flags.seconds);
      const limits =
        grant && Number.isFinite(seconds) && seconds > 0 ? { maxDurationMs: Math.round(seconds) * 1000 } : {};
      const result = grant
        ? core.orchestrator.grantBudget(runId, limits)
        : core.orchestrator.denyBudget(runId, '命令行选择停止');
      console.log(grant ? `已授权继续：${result.applied?.join('；') || '预算已放宽'}` : '已停止这次运行。');
    } catch (error) {
      console.error(String(error?.message || error));
      process.exitCode = 1;
    }
  });
}
