/**
 * Harness 运行时自检（O-204）。
 *
 * 原来的「能力画像」只读 `--help`：帮助里出现 `--output-format json`，不等于
 * 这个 CLI 在这台机器上真能吐出 JSON——可能没登录、可能模型不可用、可能一跑
 * 就崩。把「帮助里写了」当成「已验证」，是这一版最容易被高估的一处。
 *
 * 这里把自检拆成三级，每一级都单独记录结论：
 *
 * 1. `args`       参数存在性：`--help` 里命中过（来自 O-203 的 probe 结果）。
 * 2. `start`      CLI 能启动：列表探测跑过 `--version` 并拿到了版本号。
 * 3. `functional` 功能真跑一次：发一句最小的 prompt，要求回固定内容。
 *
 * 三级都过才是 `verified`；只有前两级是 `partial`；启动都失败是 `failed`；
 * 没给执行器或没跑是 `unknown`。**任何一级都不能由下一级推断**——这正是
 * 「已确认」三个字该有的门槛。
 *
 * 只做判定与组装结果，真正起进程由调用方注入（生产传 `executeHarness`），
 * 因此可以被单测完全覆盖。
 */

export const CHECK_STATUS = Object.freeze({
  VERIFIED: 'verified',
  PARTIAL: 'partial',
  FAILED: 'failed',
  UNKNOWN: 'unknown',
});

/** 自检用的最小指令。要求固定回答，才能一眼看出「跑通了」还是「回了别的东西」。 */
export const SELF_CHECK_PROMPT = '这是一次连通性自检。请只回复两个字母：OK。不要使用任何工具，不要读写文件，不要解释。';
export const SELF_CHECK_EXPECT = 'OK';

function digest(text, max = 120) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * @param {object} input
 * @param {object} input.harness 已探测的 Harness（含 detected / version）
 * @param {object} [input.profile] 能力画像（取 args 级证据）
 * @param {(args: object) => Promise<object>} [input.execute] 起进程的执行器
 * @param {string} [input.cwd] 工作目录（必须是已授权目录）
 * @param {number} [input.timeoutMs]
 * @param {AbortSignal} [input.signal]
 */
export async function runSelfCheck({
  harness,
  profile = null,
  execute = null,
  cwd = '',
  timeoutMs = 60_000,
  signal = null,
} = {}) {
  const at = new Date().toISOString();
  const stages = {
    args: { ok: false, detail: '没有探测记录' },
    start: { ok: false, detail: '没有检测到安装' },
    functional: { ok: false, detail: '没有运行', durationMs: 0 },
  };

  // 1) 参数存在性：只认本机 probe 到的项。预设声明的不算「验证过」。
  const probed = profile?.entries
    ? Object.values(profile.entries).filter((item) => item?.source === 'probe' && item.value === true).length
    : 0;
  if (probed > 0) {
    stages.args = { ok: true, detail: `本机帮助里确认了 ${probed} 项能力` };
  } else if (profile?.entries) {
    stages.args = { ok: false, detail: '帮助里没有确认任何能力（可能未探测或该 CLI 不打印帮助）' };
  }

  // 2) 能启动：版本号是「进程真的起过并正常退出」的副产物。
  if (harness?.detected && harness?.version) {
    stages.start = { ok: true, detail: `版本 ${digest(harness.version, 60)}` };
  } else if (harness?.detected) {
    stages.start = { ok: false, detail: '检测到安装但没有拿到版本号' };
  } else {
    stages.start = { ok: false, detail: '没有检测到安装' };
  }

  // 3) 功能真跑一次。启动都不成功就不必再花一次调用。
  if (!stages.start.ok) {
    stages.functional = { ok: false, detail: 'CLI 未能启动，跳过功能验证', durationMs: 0 };
  } else if (typeof execute !== 'function') {
    stages.functional = { ok: false, detail: '没有可用的执行器，未做功能验证', durationMs: 0, skipped: true };
  } else {
    const started = Date.now();
    try {
      const result = await execute({
        harness,
        prompt: SELF_CHECK_PROMPT,
        cwd,
        timeoutMs,
        signal,
        // 自检不需要密钥；也不该因为某个 Harness 没授权而判它不可用。
        secrets: {},
        extraEnv: {},
        onChunk: null,
      });
      const output = String(result?.output || '');
      const ok = result?.state === 'COMPLETED' && output.trim().length > 0;
      stages.functional = {
        ok,
        detail: ok
          ? `返回了 ${output.trim().length} 个字符`
          : (result?.error || result?.reason || `状态 ${result?.state || '未知'}`),
        durationMs: Number(result?.durationMs) || (Date.now() - started),
        digest: digest(output),
        // 有没有按约定回 OK 是「模型是否听话」，不是「连通性」。只记录，不参与判定：
        // 有些 CLI 会加一句「好的，OK」，那同样说明它跑通了。
        matched: output.toUpperCase().includes(SELF_CHECK_EXPECT),
      };
    } catch (error) {
      stages.functional = {
        ok: false,
        detail: String(error?.message || error).slice(0, 160),
        durationMs: Date.now() - started,
      };
    }
  }

  let status = CHECK_STATUS.UNKNOWN;
  if (!stages.start.ok) status = CHECK_STATUS.FAILED;
  else if (stages.functional.skipped) status = CHECK_STATUS.UNKNOWN;
  else if (stages.args.ok && stages.functional.ok) status = CHECK_STATUS.VERIFIED;
  else if (stages.functional.ok) status = CHECK_STATUS.PARTIAL;
  else status = CHECK_STATUS.PARTIAL;

  return { at, status, stages };
}

/** 一句话结论，给界面与日志用。 */
export function describeSelfCheck(result) {
  switch (result?.status) {
    case CHECK_STATUS.VERIFIED: return '已实测：参数、启动、功能三级都通过';
    case CHECK_STATUS.PARTIAL: return '部分验证：CLI 能启动，但未能完成一次真实调用';
    case CHECK_STATUS.FAILED: return '未通过：CLI 无法启动';
    default: return '未做运行时验证';
  }
}
