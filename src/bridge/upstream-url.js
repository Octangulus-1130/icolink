/* 上游地址拼接：两个方向各有一条固定的端点规则。
 *
 * 这里只处理「基址 → 完整 URL」，鉴权与请求体仍由各自的 relay 负责。
 */

/** 去掉地址末尾的斜杠；不用正则，避免路径里出现反斜杠时的转义歧义。 */
function trimSlash(value) {
  let text = String(value || '').trim();
  while (text.endsWith('/')) text = text.slice(0, -1);
  return text;
}

/**
 * 在基址后面接一段路径，**保留 query**。
 *
 * 直接做字符串拼接会把 `https://gw/v1?key=xxx` 变成
 * `https://gw/v1?key=xxx/chat/completions`——query 把后半段吃掉了，
 * 实际请求仍是 /v1，上游 404，而错误信息看起来像「路径写错」。
 */
function appendPath(base, suffix) {
  const raw = String(base || '').trim();
  try {
    const url = new URL(raw);
    url.pathname = `${url.pathname.replace(/\/+$/, '')}${suffix}`;
    return url.toString();
  } catch {
    return `${trimSlash(raw)}${suffix}`;
  }
}

/** 上游可能写成 .../v1 或 .../v1/，统一去掉尾巴再拼 /chat/completions。 */
function chatCompletionsUrl(base) {
  return appendPath(base, '/chat/completions');
}

/**
 * Anthropic 的 Messages 路径。
 *
 * 标准写法是 `{基址}/v1/messages`：官方基址 `https://api.anthropic.com`、
 * dsh 的 `https://api.deepseek.com/anthropic` 都属于这种。只有基址已经写到
 * `/v1`（或直接给了 `/messages`）时才不重复补，否则会拼成 `/anthropic/messages`
 * ——上游 404，而错误信息看起来像「地址填错了」，很难查。
 */
function messagesUrl(base) {
  const raw = String(base || '').trim();
  try {
    // 走 URL 解析：基址带 query（网关常见 ?key=…）时也能只改 pathname，
    // 不会把 query 后面的内容当成路径。
    const url = new URL(raw);
    const pathname = url.pathname.replace(/\/+$/, '');
    if (pathname.endsWith('/messages')) return url.toString();
    url.pathname = pathname.endsWith('/v1') ? `${pathname}/messages` : `${pathname}/v1/messages`;
    return url.toString();
  } catch {
    const root = trimSlash(raw);
    if (root.endsWith('/messages')) return root;
    if (root.endsWith('/v1')) return `${root}/messages`;
    return `${root}/v1/messages`;
  }
}

export { chatCompletionsUrl, messagesUrl };
