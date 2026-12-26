/**
 * 失败分类（O-206 第 1 条）：这次失败值不值得再试一次。
 *
 * 分类方向是**白名单重试**：只有明确认得出来的瞬时故障才重试，其余一律
 * 当作不可重试。反过来做（默认重试、认出永久故障才停）看起来更「宽容」，
 * 但最常见的一类失败恰恰是「命令写错了 / 没装这个 CLI」——它会稳定地失败，
 * 每重试一次就是几十秒加一次额度，用户还以为系统在努力。
 *
 * 判据只看两样东西：状态码与错误文本。不去猜调用栈，也不依赖某个 CLI 的
 * 私有错误格式——那会让这一层跟着外部工具一起变。
 */

/** 分类结果。`kind` 给日志与界面用，`reason` 是能直接给用户看的一句话。 */
export const FAILURE_KIND = Object.freeze({
  TIMEOUT: 'timeout',
  RATE_LIMIT: 'rate_limit',
  NETWORK: 'network',
  CRASH: 'crash',
  EMPTY: 'empty_output',
  MISSING: 'missing_command',
  PERMISSION: 'permission',
  AUTH: 'auth',
  // 下面三类都是「改配置才能过」的永久失败。单列出来是为了给出可操作的一句话，
  // 而不是让用户对着 unknown 去猜。
  BILLING: 'billing',
  CONTEXT: 'context',
  MODEL: 'model',
  BAD_ARGUMENT: 'bad_argument',
  // P0-2：Harness 未就绪（登录 / 凭据 / 模型配置缺失）与「有输出但被展示过滤丢弃」。
  NOT_READY: 'not_ready',
  OUTPUT_FILTERED: 'output_filtered',
  // P1-04：输出超过软/硬上限被 runner 终止（output_limit_raw / output_limit_chars）。
  OUTPUT_LIMIT: 'output_limit',
  UNKNOWN: 'unknown',
});

/**
 * 认得出来的瞬时故障。命中即重试。
 *
 * 正则全部用小写匹配，写法上宁可宽一点：漏判一次可重试故障的代价是「任务
 * 白挂一次」，而误判一次永久故障的代价是「多等几十秒」——前者更伤。
 */
const TRANSIENT = [
  { kind: FAILURE_KIND.TIMEOUT, pattern: /timeout|timed out|超时|deadline exceeded/ },
  // 额度不足不是「过一会儿再来」：重试只会再撞一次同样的墙，还会多花时间。
  // 它归 BILLING，见下面的永久故障表。
  // `quota exceeded` 是「这一分钟用超了」，退避重试是对的；真正的余额问题
  // 另有 `insufficient_quota` / 402 / 余额不足，归 BILLING。
  {
    kind: FAILURE_KIND.RATE_LIMIT,
    pattern: /rate.?limit|too many requests|quota exceeded|\b429\b|限流|请求过于频繁/,
  },
  {
    kind: FAILURE_KIND.NETWORK,
    pattern: /econnreset|etimedout|enotfound|eai_again|socket hang up|network|连接被重置|网络/,
  },
  // 注意不要把「进程退出码 N」算作崩溃：任何非零退出都有这句话，把它当崩溃
  // 等于给所有不认识的失败开了一张「可重试」的通行证，违反白名单重试的初衷。
  { kind: FAILURE_KIND.CRASH, pattern: /crash|segmentation|out of memory|heap out|signal|崩溃/ },
  { kind: FAILURE_KIND.EMPTY, pattern: /空输出|没有产出|no output|empty output/ },
];

/**
 * 认得出为永久故障的。这一类即使也命中了瞬时规则，也优先判为不重试——
 * 例如「权限被拒绝：超时」这种混合文本，真正要修的是权限。
 */
const PERMANENT = [
  {
    kind: FAILURE_KIND.MISSING,
    pattern: /enoent|command not found|不是内部或外部命令|找不到命令|no such file/,
  },
  {
    kind: FAILURE_KIND.PERMISSION,
    pattern: /eacces|eperm|permission denied|access is denied|权限不足|拒绝访问/,
  },
  // 鉴权的说法各家不同：`Invalid token`（dsh 的实际报错）、`invalid api key`、
  // `Your api key is invalid`（语序相反）都出现过。只写 `invalid api key` 一条，
  // 真实报错会被判成 unknown——验收时就是这么漏掉的。
  {
    kind: FAILURE_KIND.AUTH,
    pattern:
      /\b401\b|\b403\b|unauthorized|invalid api key|invalid token|api key.{0,20}(?:invalid|expired|revoked)|token.{0,12}(?:invalid|expired)|authentication|鉴权|未授权|密钥无效|令牌无效|登录.{0,4}(?:过期|失效)/,
  },
  {
    kind: FAILURE_KIND.NOT_READY,
    pattern:
      /\bnot_ready\b|has no endpoint url|no endpoint url|model not configured|missing_credential|not logged in|please use \/login|authentication required|no api key|api key not set|还没就绪|未就绪/,
  },
  {
    kind: FAILURE_KIND.OUTPUT_FILTERED,
    pattern:
      /\boutput_filtered\b|output filtered|filtered output|被展示过滤|经展示过滤|安全过滤丢弃|过滤后没有可显示的正文/,
  },
  {
    kind: FAILURE_KIND.OUTPUT_LIMIT,
    pattern: /\boutput_limit_(?:raw|chars)\b|\boutput_limit\b|output limit exceeded|output_limit_exceeded/,
  },
  {
    kind: FAILURE_KIND.BILLING,
    pattern:
      /insufficient balance|insufficient_quota|insufficient quota|payment required|credit balance is too low|\b402\b|余额不足|额度不足|欠费|请充值/,
  },
  {
    kind: FAILURE_KIND.CONTEXT,
    pattern:
      /context length|context window|maximum context|too many tokens|reduce the length|输入过长|上下文.{0,6}(?:超|过长)/,
  },
  {
    kind: FAILURE_KIND.MODEL,
    pattern: /model not found|unknown model|no such model|invalid model|模型不存在|不支持的模型/,
  },
  {
    kind: FAILURE_KIND.BAD_ARGUMENT,
    pattern: /invalid (?:argument|option)|unknown option|unrecognized argument|参数错误|未知选项/,
  },
];

/**
 * 判断一次失败是否可重试。
 *
 * @param {object} failure
 * @param {string} [failure.error] 错误文本
 * @param {string} [failure.stderr] 这一步的标准错误。CLI 的报错通常在这里，
 *   它比 output 可信：output 里可能混着大段正文。
 * @param {string} [failure.output] 标准输出（与 stderr 合并后的展示文本）。
 *   只在没有 stderr 且长度不超过 1200 字时参与判定——长正文里的「429」
 *   「余额不足」是讨论，不是报错。
 * @param {string} [failure.status] 抽取池那种状态码（timeout / crashed / cancelled …）
 * @returns {{retryable: boolean, kind: string, reason: string}}
 */
export function classifyFailure(failure = {}) {
  const text = [failure.error, failure.message, errorPart(failure)].filter(Boolean).join('\n').toLowerCase();

  // 状态码优先：抽取池与执行器已经给出了结构化结论，不必再从文本里猜。
  if (failure.status === 'timeout') {
    return { retryable: true, kind: FAILURE_KIND.TIMEOUT, reason: '执行超时' };
  }
  if (failure.status === 'crashed') {
    return { retryable: true, kind: FAILURE_KIND.CRASH, reason: '执行进程异常退出' };
  }
  // 取消不是失败：重试一个用户已经喊停的任务是错误的。
  if (failure.status === 'cancelled' || failure.cancelled) {
    return { retryable: false, kind: 'cancelled', reason: '任务已被取消' };
  }
  // 结构化原因比文案可靠：runner 已经分清了「没有输出」「未就绪」与「被过滤丢弃」。
  const structured = typeof failure.reason === 'string' ? failure.reason.trim() : '';
  if (structured === 'output_filtered') {
    return {
      retryable: false,
      kind: FAILURE_KIND.OUTPUT_FILTERED,
      reason: permanentReason(FAILURE_KIND.OUTPUT_FILTERED),
    };
  }
  if (structured === 'empty_output') {
    return { retryable: true, kind: FAILURE_KIND.EMPTY, reason: transientReason(FAILURE_KIND.EMPTY) };
  }
  if (structured === 'not_ready') {
    return {
      retryable: false,
      kind: FAILURE_KIND.NOT_READY,
      reason: permanentReason(FAILURE_KIND.NOT_READY),
    };
  }
  if (structured === 'output_limit_raw' || structured === 'output_limit_chars') {
    return {
      retryable: false,
      kind: FAILURE_KIND.OUTPUT_LIMIT,
      reason: permanentReason(FAILURE_KIND.OUTPUT_LIMIT),
    };
  }

  for (const rule of PERMANENT) {
    if (rule.pattern.test(text)) {
      return { retryable: false, kind: rule.kind, reason: permanentReason(rule.kind, text) };
    }
  }
  for (const rule of TRANSIENT) {
    if (rule.pattern.test(text)) {
      return { retryable: true, kind: rule.kind, reason: transientReason(rule.kind) };
    }
  }
  // 不认识的错误不重试。让用户看到原始报错，比让系统反复撞同一堵墙有用。
  return { retryable: false, kind: FAILURE_KIND.UNKNOWN, reason: '未知错误（不自动重试）' };
}

/**
 * 从输出里取出「算得上报错」的部分。
 *
 * 不能把整段输出当判据：长报告里写「客户端应在 429 时退避」「context length
 * 超了要分段」是常事，正文里的词会压过真正的错误，把限流判成余额、把成功
 * 讨论判成鉴权失败。短输出（≤1200 字）通常就是一段报错，整段都算。
 */
function errorPart(failure) {
  // 1) stderr 是 CLI 自己的报错通道，最可信。
  const stderr = String(failure.stderr || '').slice(-4000);
  if (stderr.trim()) return stderr;
  // 2) 没有 stderr 时，只接受**短**输出。长输出是正文：报告里写「客户端应在
  //    429 时退避」是常事，让它参与判定会把限流判成余额、把讨论判成鉴权失败。
  //    宁可判 unknown，也不能给出错误建议。
  const output = String(failure.output || '');
  return output.length <= 1200 ? output : '';
}

function permanentReason(kind, _text) {
  switch (kind) {
    case FAILURE_KIND.MISSING:
      return '找不到可执行命令：检查这个 Harness 的安装与命令配置';
    case FAILURE_KIND.PERMISSION:
      return '权限不足：检查工作目录的读写权限';
    case FAILURE_KIND.AUTH:
      return '鉴权失败：检查这个 Harness 的密钥或登录状态';
    case FAILURE_KIND.BAD_ARGUMENT:
      return '参数不被接受：检查这个 Harness 的启动参数';
    case FAILURE_KIND.BILLING:
      return '额度或余额不足：充值或换一把有额度的密钥，重试不会有用';
    case FAILURE_KIND.CONTEXT:
      return '输入超过模型的上下文上限：缩短指令或上游材料，或换更大上下文的模型';
    case FAILURE_KIND.MODEL:
      return '模型名不被接受：检查这个 Harness 配置的模型是否存在';
    case FAILURE_KIND.NOT_READY:
      return '这个 Harness 还没就绪：检查登录、凭据与模型配置（缺一项都拿不到真正产出）';
    case FAILURE_KIND.OUTPUT_FILTERED:
      return '输出被展示过滤丢弃：没有可显示的正文；可在步骤卡片查看本地原始输出，调整提示词或换执行者后再试';
    case FAILURE_KIND.OUTPUT_LIMIT:
      return '输出超过上限：让执行者把长结果写入工作区文件并只回报路径与摘要，或拆成更小的步骤后重试';
    default:
      // 不回填原文：新加 kind 忘了写 case 时，这里会把 CLI 报文（可能含密钥）
      // 原样写进运行记录。
      return '这类失败还没有专门的说明';
  }
}

function transientReason(kind) {
  switch (kind) {
    case FAILURE_KIND.TIMEOUT:
      return '执行超时，可以重试';
    case FAILURE_KIND.RATE_LIMIT:
      return '触发了限流，可以稍后重试';
    case FAILURE_KIND.NETWORK:
      return '网络抖动，可以重试';
    case FAILURE_KIND.CRASH:
      return '执行进程异常退出，可以重试';
    case FAILURE_KIND.EMPTY:
      return '没有产出内容，可以重试；仍为空时检查模型配置与 stderr';
    default:
      return '可以重试';
  }
}

/**
 * 给重试加一点退避。
 *
 * 指数退避但封顶：限流类故障等 1s、2s、4s 比连打三次更有意义，而封顶 8 秒
 * 是为了不让一次任务在重试上耗掉一分钟——真需要等更久的场景，用户会重跑。
 */
export function backoffMs(attempt, base = 1000, cap = 8000) {
  const n = Math.max(0, Number(attempt) || 0);
  return Math.min(cap, base * 2 ** n);
}
