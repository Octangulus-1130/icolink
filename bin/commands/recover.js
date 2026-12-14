/**
 * `commandRecover` 子命令（Batch 3e）。
 *
 * 参数解析由主入口注入，避免每个命令模块各带一份 argv 约定；
 * 退出码仍写 process.exitCode，不在这里 process.exit。
 */

import process from 'node:process';
import { createCore } from '../../src/core.js';
import { withWrite } from './lease.js';

export async function commandRecover(argv, { parseArgs }) {
  const { flags, rest } = parseArgs(argv);
  const action = rest[0] || 'list';
  const core = createCore();

  if (action === 'list') {
    const entries = core.recovery.scan();
    if (!entries.length) {
      console.log('没有被打断的运行。');
      return;
    }
    for (const entry of entries) {
      const counts = entry.counts;
      console.log(`${entry.runId}  ${entry.action === 'auto' ? '[可自动恢复]' : '[需确认]'}`);
      console.log(
        `  ${String(entry.prompt || '')
          .split('\n')[0]
          .slice(0, 60)}`,
      );
      console.log(
        `  复用 ${counts.reuse} · 待跑 ${counts.pending} · 中断 ${counts.interrupted}` +
          ` · 失败 ${counts.failed} · 阻塞 ${counts.blocked}`,
      );
      console.log(`  原因：${entry.reason}`);
    }
    console.log('');
    console.log('恢复：icolink recover apply <runId>   放弃：icolink recover drop <runId>');
    return;
  }

  const runId = rest[1];
  if (!runId) {
    console.error(`用法：icolink recover ${action} <runId>`);
    process.exitCode = 1;
    return;
  }

  if (action === 'drop') {
    // 放弃恢复会删检查点：同样是对数据目录的写操作。
    return withWrite(core, 'CLI 恢复', async () => {
      core.recovery.drop(runId);
      console.log(`已放弃恢复 ${runId}，检查点已删除。`);
    });
  }

  if (action === 'apply') {
    // 恢复会写运行记录与检查点：整段持写入租约，备份/恢复期间不允许开跑。
    return withWrite(core, 'CLI 恢复', async () => {
      try {
        const result = await core.recovery.recover(runId, {
          force: flags.force === true,
          reason: '命令行手动恢复',
        });
        if (result.needsConfirmation) {
          console.error(`需要确认：${result.error}`);
          console.error(`确认这一步可以重跑后再执行：icolink recover apply ${runId} --force`);
          process.exitCode = 1;
          return;
        }
        if (result.nothing) {
          console.log(`无需恢复：${result.plan.reason}`);
          return;
        }
        console.log(`已恢复为运行 ${result.run.id}`);
        console.log(
          `复用 ${result.plan.reuse.length} 个已完成节点，重跑 ` +
            `${result.plan.interrupted.length + result.plan.failed.length + result.plan.pending.length} 个`,
        );
        return;
      } catch (error) {
        console.error(error?.message || error);
        process.exitCode = 1;
        return;
      }
    });
  }

  console.error(`未知子命令：${action}（可用：list / apply / drop）`);
  process.exitCode = 1;
}
