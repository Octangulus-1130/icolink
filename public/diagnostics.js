/**
 * 错误诊断（UI-04）。
 *
 * 后端已经把失败归成 `{ kind, reason, retryable }`（见 task-graph/errors.js）。
 * 这一层只做三件事：给用户一句能看懂的原因、一条能动手的建议、以及一份
 * 给开发者的技术详情。不要再把「进程退出码 1」直接甩到界面上。
 *
 * 没有 kind 的旧记录按文本兜底分类：宁可粗一点，也不要让界面只剩原文。
 */

import { t } from './i18n.js';

const TITLE = {
  timeout: '执行超时',
  rate_limit: '被限流',
  network: '网络故障',
  crash: '执行进程异常退出',
  empty_output: '没有产出',
  not_ready: '这个 Harness 还没就绪',
  missing_command: '找不到执行命令',
  permission: '权限不足',
  auth: '登录或密钥失效',
  billing: '额度或余额不足',
  context: '上下文超长',
  model: '模型不可用',
  bad_argument: '参数不被接受',
  output_filtered: '输出被安全过滤丢弃',
  output_limit: '输出超过上限',
  cancelled: '已取消',
  sandbox: '沙箱不可用',
  workspace: '工作目录不在允许范围',
  unknown: '执行失败',
};

const HELP = {
  timeout: '调大单步超时，或把任务拆小；如果 CLI 在等交互输入，也会一直卡到超时。',
  missing_command: '在设置里填对启动命令，或先安装这个 CLI。',
  permission: '检查目标目录的权限与沙箱策略；完全访问不等于修好权限。',
  auth: '重新登录这个执行者，或检查密钥是否过期。',
  workspace: '检查项目的工作区根，确认目标目录在允许范围内。',
  sandbox: '本机没有可用的沙箱机制：改用「优先」、安装 bwrap，或换一台支持隔离的机器。',
  billing: '充值或更换可用的密钥 / 模型。',
  not_ready: '这个 Harness 还没就绪：检查登录、凭据与模型配置，可先在 Harness 详情里运行能力自检。',
  output_filtered:
    '脱敏后的原始输出可在步骤卡片的「查看原始输出」中核对（没有保存时会给出提示）；当前保持 fail-closed 安全取舍，未放宽过滤，可调整提示词或换执行者后重试。',
  empty_output: '模型或 CLI 没有写出正文：检查下面的 stderr 与模型配置，或重试一次。',
  output_limit:
    '单步输出超过 2 MB 上限，进程已被终止（不是模型没答）：让执行者把长结果写入工作区文件并只回报路径与摘要，或拆成更小的步骤后重试。',
  rate_limit: '触发了服务限流：稍等片刻再重试，或降低同时发起的任务数。',
  network: '网络连接抖动或中断：检查网络/代理后重试；仍失败时查看技术详情。',
  crash: '执行进程异常退出：查看技术详情与步骤卡片里的错误/原始输出，再重试。',
  context: '输入超过模型上下文上限：缩短指令/材料，或换更大上下文的模型后重试。',
  model: '模型名不被接受或不可用：到 Harness 详情检查模型名与接口配置，再重新运行自检。',
  bad_argument: '启动参数不被这个 CLI 接受：到 Harness 详情修正参数模板后重试。',
  cancelled: '运行已被用户或父任务停止：需要继续时重新发送，或对失败的步骤发起重跑/返工。',
};

/** 旧记录没有 kind：按文本兜底，顺序从「更具体」到「更泛」。 */
function classifyByText(text) {
  const value = String(text || '').toLowerCase();
  if (!value) return 'unknown';
  if (/沙箱|sandbox|bwrap|sandbox-exec/.test(value)) return 'sandbox';
  if (/不在.*(工作区|范围)|工作目录.*(权限|范围)|cwd_forbidden|authoriz/.test(value)) return 'workspace';
  if (/enoe?nt|找不到命令|不是内部或外部命令|command not found/.test(value)) return 'missing_command';
  if (/eacces|eperm|permission denied|权限不足|拒绝访问/.test(value)) return 'permission';
  if (/被展示过滤|被安全过滤丢弃|展示过滤后没有可显示的正文|output_filtered|output filtered/.test(value)) {
    return 'output_filtered';
  }
  if (/output_limit|输出超过上限|output limit|超过.{0,8}上限/.test(value)) return 'output_limit';
  if (/not_ready|还没就绪|未就绪|has no endpoint url|no endpoint url|model not configured/.test(value)) {
    return 'not_ready';
  }
  if (/401|403|unauthorized|invalid token|登录.*(过期|失效)/.test(value)) return 'auth';
  if (/超时|timeout|timed out/.test(value)) return 'timeout';
  if (/余额|额度不足|insufficient|402/.test(value)) return 'billing';
  if (/上下文|context length|too many tokens/.test(value)) return 'context';
  if (/网络|network|econnreset|enotfound/.test(value)) return 'network';
  if (/空输出|没有产出|empty output/.test(value)) return 'empty_output';
  if (/取消|cancel/.test(value)) return 'cancelled';
  return 'unknown';
}

/**
 * @param {{kind?: string, reason?: string, retryable?: boolean} | null} failure
 * @param {string} [fallbackText] 失败原文（旧记录只有这一份）
 * @returns {{kind: string, title: string, summary: string, help: string,
 *   retryable: boolean, raw: string}}
 */
export function explainFailure(failure, fallbackText = '') {
  const known = failure?.kind && TITLE[failure.kind] ? failure.kind : '';
  const kind = known || classifyByText(failure?.reason || fallbackText);
  const title = t(TITLE[kind] || TITLE.unknown);
  const raw = String(failure?.reason || fallbackText || '').trim();
  const retryable = failure?.retryable === true;
  let help = HELP[kind] ? t(HELP[kind]) : '';
  if (!help) {
    help = retryable
      ? t('这是临时故障，可以稍后重试。')
      : t('这类失败通常不会自己恢复，先按下面的技术详情修配置再重试。');
  }
  return {
    kind,
    title,
    summary: raw || title,
    help,
    retryable,
    raw,
  };
}

/** 给任务行用的一行摘要：标题 + 原因，原文留在 title 属性里。 */
export function shortFailureText(failure, fallbackText = '') {
  const info = explainFailure(failure, fallbackText);
  // 分类结论是服务端下发的固定短句，走 EN 表翻译；没有 reason 的旧记录才回落到原文。
  const reasonRaw = failure?.reason || (failure?.kind ? '' : fallbackText);
  const reason = reasonRaw ? t(reasonRaw) : '';
  return reason && reason !== info.title ? `${info.title} · ${reason}` : info.title;
}
