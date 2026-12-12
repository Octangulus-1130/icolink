/* icolink · 按本次运行重算 Harness 启动参数
   两件事，都必须是「临时」的：不能写回磁盘，也不能在配置合并时算。

   1. 完全访问：要改两处才真的生效——cwd 白名单（在 start 里按 run.cwd 判）
      与 CLI 自己的权限模式（args 里的 acceptEdits / bypassPermissions）。
      后者写回配置的话，一次「这次用完全访问」会永久改掉往后每一次调用。
   2. 协议转译：开了 bridge 时 CLI 连的必须是本机转译层，而不是上游。正向靠
      环境变量；写进 provider 的那种（dsh）只能把地址换成转译层端点，否则
      overlay 会把上游地址直接写进去，转译层根本没参与。 */

import { applyPermission } from '../registry.js';

/**
 * @param {object} harness
 * @param {object|null} run            读 run.permission.mode
 * @param {(id:string)=>string|null} bridgeEndpoint
 * @returns {object} 需要修改时返回浅拷贝，否则原样返回
 */
export function effectiveHarness(harness, run, bridgeEndpoint = () => null) {
  let next = harness;
  if (run?.permission?.mode === 'full' && harness?.permission) {
    const args = applyPermission(harness.args, harness.permission, true);
    if (args !== harness.args) next = { ...next, args };
  }
  if (next?.bridge === true && next.baseUrlEnv) {
    const endpoint = bridgeEndpoint(next.id);
    if (endpoint) next = { ...next, baseUrlForCli: endpoint };
  }
  return next;
}
