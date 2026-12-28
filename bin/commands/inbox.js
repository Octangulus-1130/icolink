/** Phase 4：`icolink inbox` 只读列表与统一处置（写操作需显式 --yes/--confirm）。 */
import process from 'node:process';
import { createCore } from '../../src/core.js';
import { listInbox, resolveInboxItem } from '../../src/inbox/service.js';
import { withWrite } from './lease.js';

export async function commandInbox(argv, { parseArgs }) {
  const { flags, rest } = parseArgs(argv);
  const action = rest[0] || 'list';
  const core = createCore();
  if (action === 'list' || action === 'count') {
    try {
      const data = listInbox(core, {
        state: typeof flags.state === 'string' ? flags.state : 'pending',
        kind: typeof flags.kind === 'string' ? flags.kind : '',
        projectId:
          typeof flags.project === 'string'
            ? flags.project
            : typeof flags.projectId === 'string'
              ? flags.projectId
              : '',
        limit: flags.limit,
        cursor: flags.cursor,
      });
      if (flags.json) {
        console.log(
          JSON.stringify(
            action === 'count' ? { pending: data.pending, countsByKind: data.countsByKind } : data,
            null,
            2,
          ),
        );
        return;
      }
      console.log(`待处理 ${data.pending} 项`);
      for (const item of data.items) {
        console.log(`  ${item.id} [${item.kind}/${item.state}] ${item.title} · ${item.summary}`);
        if (item.actions?.length) console.log(`    动作：${item.actions.join(' / ')}`);
      }
    } catch (error) {
      console.error(String(error?.message || error));
      process.exitCode = 1;
    }
    return;
  }
  if (action === 'resolve') {
    const itemId = rest[1] || '';
    if (!itemId) {
      console.error(
        '用法：icolink inbox resolve <itemId> --action approve|reject|grant|deny|accept|modify|resolve|ignore [--note ...] --yes',
      );
      process.exitCode = 1;
      return;
    }
    if (flags.yes !== true && flags.confirm !== true && flags.confirm !== 'true') {
      console.error('处置收件箱条目需要显式 --yes（或 --confirm）；未确认不会执行任何处置。');
      process.exitCode = 2;
      return;
    }
    let limits;
    if (typeof flags.limits === 'string') {
      try {
        limits = JSON.parse(flags.limits);
      } catch {
        console.error('--limits 需要一段 JSON');
        process.exitCode = 1;
        return;
      }
    }
    return withWrite(core, 'CLI 收件箱', async () => {
      try {
        const result = await resolveInboxItem(core, itemId, {
          action: typeof flags.action === 'string' ? flags.action : '',
          note: typeof flags.note === 'string' ? flags.note : '',
          ...(limits && typeof limits === 'object' ? { limits } : {}),
          ...(typeof flags.content === 'string' ? { content: flags.content } : {}),
        });
        if (flags.json) console.log(JSON.stringify(result, null, 2));
        else
          console.log(
            `已处置 ${itemId}（${result.reused ? '幂等重放' : result.item?.resolution?.action || ''}）。`,
          );
      } catch (error) {
        console.error(String(error?.message || error));
        process.exitCode = 1;
      }
    });
  }
  console.error(`未知 inbox 动作：${action}（可用：list / count / resolve）`);
  process.exitCode = 1;
}
