/* eslint-disable complexity -- 节点命令按动作分发并输出 JSON。 */
/** Phase 4：`icolink nodes` 节点级操作（approve/reject/rerun/reassign/steer）。 */
import process from 'node:process';
import { createCore } from '../../src/core.js';
import { approveNode, reassignNode, rerunNode, steerNode } from '../../src/nodes/service.js';
import { withWrite } from './lease.js';

export async function commandNodes(argv, { parseArgs }) {
  const { flags, rest } = parseArgs(argv);
  const action = rest[0] || '';
  const runId = rest[1] || '';
  const nodeId = rest[2] || '';
  const confirmed =
    flags.confirm === true || flags.confirm === 'true' || flags.yes === true || flags.yes === 'true';
  if (!['approve', 'reject', 'rerun', 'reassign', 'steer'].includes(action)) {
    console.error(
      '用法：icolink nodes approve|reject|rerun|reassign|steer <runId> <nodeId> [--note ...] --confirm',
    );
    process.exitCode = 1;
    return;
  }
  if (!runId || !nodeId) {
    console.error(`缺少 runId 或 nodeId：icolink nodes ${action} <runId> <nodeId>`);
    process.exitCode = 1;
    return;
  }
  if (!confirmed) {
    console.error('节点写操作需要显式 --confirm（未确认不会执行）。');
    process.exitCode = 2;
    return;
  }
  const core = createCore();
  return withWrite(core, 'CLI 节点操作', async () => {
    try {
      let result;
      if (action === 'approve' || action === 'reject') {
        result = approveNode(core, runId, nodeId, action, typeof flags.note === 'string' ? flags.note : '');
      } else if (action === 'rerun') {
        result = await rerunNode(core, runId, nodeId, {
          note: typeof flags.note === 'string' ? flags.note : '',
          harnessIds:
            typeof flags.harness === 'string'
              ? flags.harness
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean)
              : [],
        });
      } else if (action === 'reassign') {
        const harnessId = typeof flags.harness === 'string' ? flags.harness : String(rest[3] || '');
        result = reassignNode(
          core,
          runId,
          nodeId,
          harnessId,
          typeof flags.note === 'string' ? flags.note : '',
        );
      } else {
        const text =
          typeof flags.text === 'string' ? flags.text : typeof flags.note === 'string' ? flags.note : '';
        result = steerNode(core, runId, nodeId, text);
      }
      if (flags.json) {
        console.log(
          JSON.stringify(
            {
              runId: result.run?.id || runId,
              state: result.run?.state || '',
              ...(result.approval ? { approval: result.approval, reused: result.reused === true } : {}),
              ...(result.steer ? { steer: result.steer } : {}),
              ...(result.harnessId ? { harnessId: result.harnessId } : {}),
            },
            null,
            2,
          ),
        );
      } else {
        console.log(`已执行 ${action}：运行 ${result.run?.id || runId} · 状态 ${result.run?.state || ''}`);
      }
    } catch (error) {
      console.error(String(error?.message || error));
      process.exitCode = 1;
    }
  });
}
