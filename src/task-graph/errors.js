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
  BAD_ARGUMENT: 'bad_argument',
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
  { kind: FAILURE_KIND.RATE_LIMIT, pattern: /rate.?limit|too many requests|\b429\b|限流|额度不足|quota exceeded/ },
  { kind: FAILURE_KIND.NETWORK, pattern: /econnreset|etimedout|enotfound|eai_again|socket hang up|network|连接被重置|网络/ },
  { kind: FAILURE_KIND.CRASH, pattern: /crash|segmentation|out of memory|heap out|signal|进程退出|崩溃/ },
  { kind: FAILURE_KIND.EMPTY, pattern: /空输出|没有产出|no output|empty output/ },
];

/**
 * 认得出为永久故障的。这一类即使也命中了瞬时规则，也优先判为不重试——
 * 例如「权限被拒绝：超时」这种混合文本，真正要修的是权限。
 */
const PERMANENT = [
  { kind: FAILURE_KIND.MISSING, pattern: /enoent|command not found|不是内部或外部命令|找不到命令|no such file/ },
  { kind: FAILURE_KIND.PERMISSION, pattern: /eacces|eperm|permission denied|access is denied|权限不足|拒绝访问/ },
  { kind: FAILURE_KIND.AUTH, pattern: /\b401\b|\b403\b|unauthorized|invalid api key|authentication|鉴权|未授权/ },
  { kind: FAILURE_KIND.BAD_ARGUMENT, pattern: /invalid (?:argument|option)|unknown option|unrecognized argument|参数错误|未知选项/ },
];

/**
 * 判断一次失败是否可重试。
 *
 * @param {object} failure
 * @param {string} [failure.error] 错误文本
 * @param {string} [failure.status] 抽取池那种状态码（timeout / crashed / cancelled …）
 * @returns {{retryable: boolean, kind: string, reason: string}}
 */
export function classifyFailure(failure = {}) {
  const text = String(failure.error || failure.message || '').toLowerCase();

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

function permanentReason(kind, text) {
  switch (kind) {
    case FAILURE_KIND.MISSING:
      return '找不到可执行命令：检查这个 Harness 的安装与命令配置';
    case FAILURE_KIND.PERMISSION:
      return '权限不足：检查工作目录的读写权限';
    case FAILURE_KIND.AUTH:
      return '鉴权失败：检查这个 Harness 的密钥或登录状态';
    case FAILURE_KIND.BAD_ARGUMENT:
      return '参数不被接受：检查这个 Harness 的启动参数';
    default:
      return text.slice(0, 120);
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
      return '没有产出内容，可以重试';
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
  return Math.min(cap, base * (2 ** n));
}
