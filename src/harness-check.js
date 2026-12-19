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
export const SELF_CHECK_PROMPT =
  '这是一次连通性自检。请只回复两个字母：OK。不要使用任何工具，不要读写文件，不要解释。';
export const SELF_CHECK_EXPECT = 'OK';

/** 深度自检（`deep: true`）用的结构化输出指令：只考「能不能按格式回 JSON」。 */
export const SELF_CHECK_JSON_PROMPT =
  '这是一次结构化输出自检。请只输出一行 JSON：{"ok":true}。不要解释，不要使用工具，不要读写文件。';

/**
 * 单项能力的结论。
 *
 * 与三级 `status` 分开：三级是「这个 Harness 现在能不能用」，能力是「它会不会
 * 这件事」。一个能用的 Harness 完全可能不具备图片输入，反过来也一样。
 */
export const ABILITY_STATUS = Object.freeze({
  VERIFIED: 'verified',
  FAILED: 'failed',
  UNKNOWN: 'unknown',
});

function digest(text, max = 120) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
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
/** 参数存在性：只认本机 probe 到的项。预设声明的不算「验证过」。 */
function argsStage(profile) {
  if (!profile?.entries) return { ok: false, detail: '没有探测记录' };
  const probed = Object.values(profile.entries).filter(
    (item) => item?.source === 'probe' && item.value === true,
  ).length;
  if (probed > 0) return { ok: true, detail: `本机帮助里确认了 ${probed} 项能力` };
  return { ok: false, detail: '帮助里没有确认任何能力（可能未探测或该 CLI 不打印帮助）' };
}

/** 能启动：版本号是「进程真的起过并正常退出」的副产物。 */
function startStage(harness) {
  if (harness?.detected && harness?.version) {
    return { ok: true, detail: `版本 ${digest(harness.version, 60)}` };
  }
  if (harness?.detected) return { ok: false, detail: '检测到安装但没有拿到版本号' };
  return { ok: false, detail: '没有检测到安装' };
}

/** 功能真跑一次。启动都不成功就不必再花一次调用。 */
async function functionalStage({ harness, execute, cwd, timeoutMs, signal, secrets, startOk }) {
  if (!startOk) return { ok: false, detail: 'CLI 未能启动，跳过功能验证', durationMs: 0 };
  if (typeof execute !== 'function') {
    return { ok: false, detail: '没有可用的执行器，未做功能验证', durationMs: 0, skipped: true };
  }
  const started = Date.now();
  // 数一下输出分几块到达：>1 才说明流式真的在工作。
  let chunks = 0;
  try {
    const result = await execute({
      harness,
      prompt: SELF_CHECK_PROMPT,
      cwd,
      timeoutMs,
      signal,
      // 与正常运行同一份密钥环境（调用方没传就是空对象）。
      secrets: secrets || {},
      extraEnv: {},
      onChunk: () => {
        chunks += 1;
      },
    });
    const output = String(result?.output || '');
    const ok = result?.state === 'COMPLETED' && output.trim().length > 0;
    return {
      ok,
      detail: ok
        ? `返回了 ${output.trim().length} 个字符`
        : result?.error || result?.reason || `状态 ${result?.state || '未知'}`,
      durationMs: Number(result?.durationMs) || Date.now() - started,
      digest: digest(output),
      // 有没有按约定回 OK 是「模型是否听话」，不是「连通性」。只记录，不参与判定：
      // 有些 CLI 会加一句「好的，OK」，那同样说明它跑通了。
      matched: output.toUpperCase().includes(SELF_CHECK_EXPECT),
      // 传输方式由执行器回报：走没走 stdin 是我们自己的选择，但「真的走了」
      // 只能在运行之后确认，所以记在这里而不是靠配置推断。
      stdinMode: result?.stdinMode === true,
      chunks,
    };
  } catch (error) {
    return {
      ok: false,
      detail: String(error?.message || error).slice(0, 160),
      durationMs: Date.now() - started,
      stdinMode: false,
      chunks,
    };
  }
}

function overallStatus(stages) {
  if (!stages.start.ok) return CHECK_STATUS.FAILED;
  if (stages.functional.skipped) return CHECK_STATUS.UNKNOWN;
  if (stages.args.ok && stages.functional.ok) return CHECK_STATUS.VERIFIED;
  return CHECK_STATUS.PARTIAL;
}

function stdinAbility(fn) {
  if (fn.ok && fn.stdinMode) return { status: ABILITY_STATUS.VERIFIED, detail: '指令确实通过 stdin 传入' };
  return {
    status: ABILITY_STATUS.UNKNOWN,
    detail: fn.ok
      ? '这次没有走 stdin（该 Harness 配置为命令行参数，或执行器未回报传输方式）'
      : '功能调用没有跑通，无法判定传输方式',
  };
}

function streamingAbility(fn) {
  if (fn.ok && Number(fn.chunks) > 1) {
    return { status: ABILITY_STATUS.VERIFIED, detail: `输出分 ${fn.chunks} 块到达` };
  }
  return {
    status: ABILITY_STATUS.UNKNOWN,
    detail: fn.ok
      ? '输出一次性到达，无法区分「不支持流式」与「这次回得太快」'
      : '功能调用没有跑通，无法判定流式',
  };
}

/**
 * 单项能力（O-204 补齐）。只把真做过的记为 verified：
 *   · stdin、流式 —— 从刚才那次真实调用里取证，零额外成本；
 *   · 结构化输出 —— 只有 deep=true 才发第二次调用去真验；
 *   · 取消 / 临时目录 / 网络 —— 确定性验证需要受控的长任务或外部网络，
 *     自检不发起，明确记 unknown 并写明原因，而不是假装验过。
 */
function baseAbilities(fn) {
  return {
    stdin: stdinAbility(fn),
    streaming: streamingAbility(fn),
    structured: { status: ABILITY_STATUS.UNKNOWN, detail: '未做深度自检（deep 未开启）' },
    cancellation: {
      status: ABILITY_STATUS.UNKNOWN,
      detail: '取消需要一条受控的长任务才能验；自检不额外发起调用',
    },
    tempdir: {
      status: ABILITY_STATUS.UNKNOWN,
      detail: '临时目录读写依赖该 CLI 的文件工具权限，自检不替用户做这个授权',
    },
    network: {
      status: ABILITY_STATUS.UNKNOWN,
      detail: 'CLI 自己的联网能力（如网页抓取）需要外部网络与相应权限，自检不探测',
    },
  };
}

/**
 * 深度自检：再发一次调用，要求回一行 JSON。这是唯一能证明「结构化输出真的
 * 能用」的方式——help 里有 --output-format json 只说明参数存在。
 */
async function deepStructured({ harness, execute, cwd, timeoutMs, signal, secrets }) {
  const started = Date.now();
  try {
    const result = await execute({
      harness,
      prompt: SELF_CHECK_JSON_PROMPT,
      cwd,
      timeoutMs,
      signal,
      secrets: secrets || {},
      extraEnv: {},
      onChunk: null,
    });
    const output = String(result?.output || '');
    const start = output.indexOf('{');
    const end = output.lastIndexOf('}');
    let parsed = null;
    if (start !== -1 && end > start) {
      try {
        parsed = JSON.parse(output.slice(start, end + 1));
      } catch {
        parsed = null;
      }
    }
    if (parsed && parsed.ok === true) {
      return {
        status: ABILITY_STATUS.VERIFIED,
        detail: '按约定回了 {"ok":true}',
        durationMs: Date.now() - started,
      };
    }
    return {
      status: ABILITY_STATUS.FAILED,
      detail: parsed
        ? '回了 JSON，但内容不是 {"ok":true}'
        : `没有回出可解析的 JSON：${digest(output, 80) || '（空）'}`,
      durationMs: Date.now() - started,
    };
  } catch (error) {
    return {
      status: ABILITY_STATUS.FAILED,
      detail: String(error?.message || error).slice(0, 160),
      durationMs: Date.now() - started,
    };
  }
}

export async function runSelfCheck({
  harness,
  profile = null,
  execute = null,
  cwd = '',
  timeoutMs = 60_000,
  signal = null,
  secrets = {},
  // 深度自检：多花一次调用，真验「能不能按 JSON 回」。默认关——
  // 自检是用户点的，不该悄悄多烧一次模型调用。
  deep = false,
} = {}) {
  const at = new Date().toISOString();
  const start = startStage(harness);
  const stages = {
    args: argsStage(profile),
    start,
    functional: await functionalStage({
      harness,
      execute,
      cwd,
      timeoutMs,
      signal,
      secrets,
      startOk: start.ok,
    }),
  };
  const abilities = baseAbilities(stages.functional);
  if (deep && stages.functional.ok && typeof execute === 'function') {
    abilities.structured = await deepStructured({ harness, execute, cwd, timeoutMs, signal, secrets });
  }
  return { at, status: overallStatus(stages), stages, abilities };
}

/** 一句话结论，给界面与日志用。 */
export function describeSelfCheck(result) {
  switch (result?.status) {
    case CHECK_STATUS.VERIFIED:
      return '已实测：参数、启动、功能三级都通过';
    case CHECK_STATUS.PARTIAL:
      return '部分验证：CLI 能启动，但未能完成一次真实调用';
    case CHECK_STATUS.FAILED:
      return '未通过：CLI 无法启动';
    default:
      return '未做运行时验证';
  }
}
