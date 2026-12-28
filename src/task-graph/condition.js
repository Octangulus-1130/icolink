/**
 * 条件分支的求值（A-404 第 6 条）。
 *
 * 这一层是纯函数：给一个任务、一个能按 id 取任务的函数、以及「已被跳过」的
 * 集合，回答「该不该跑」。它不启动进程、不写盘，也不认识 Harness——
 * 求值结果由编排层翻译成「跳过」或「失败」。
 *
 * 为什么条件只看上游**文本输出**：
 * 任务图的边只保证「上游成功」，没有结构化的返回值。要判断「复核有没有过」，
 * 最可靠的做法是让复核任务在结论里写一个约定的词，再按词匹配。比让模型输出
 * JSON 再解析稳：模型漏一个括号就整条分支失效。
 */

const MODE_LABEL = {
  contains: '包含',
  notContains: '不包含',
  equals: '等于',
  matches: '匹配',
  gt: '大于',
  gte: '大于等于',
  lt: '小于',
  lte: '小于等于',
  noneOf: '不满足任一分支',
};

const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,39}$/;
const FIELD_FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype']);

function short(value, max = 24) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 从输出里安全提取结构化字段（只读，不执行任何表达式）。 */
// eslint-disable-next-line complexity -- 平衡 JSON 扫描与文本行兜底集中实现，便于安全复核。
export function extractOutputField(output, field) {
  if (typeof field !== 'string' || !FIELD_RE.test(field)) return '';
  const parts = field.split('.');
  if (parts.some((part) => FIELD_FORBIDDEN.has(part))) return '';
  const raw = String(output ?? '').slice(0, 16000);
  let parsed = null;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    parsed = null;
  }
  if (parsed === null) {
    // 扫描输出里的平衡 JSON 对象（取最后一个包含该字段的对象）
    let last = null;
    for (let i = 0; i < raw.length; i += 1) {
      if (raw[i] !== '{') continue;
      let depth = 0;
      let inString = false;
      let escaped = false;
      for (let j = i; j < raw.length && j < i + 8000; j += 1) {
        const ch = raw[j];
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === '\\') escaped = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') inString = true;
        else if (ch === '{') depth += 1;
        else if (ch === '}') {
          depth -= 1;
          if (depth === 0) {
            try {
              const candidate = JSON.parse(raw.slice(i, j + 1));
              if (candidate && typeof candidate === 'object') last = candidate;
            } catch {
              /* ignore */
            }
            i = j;
            break;
          }
        }
      }
    }
    parsed = last;
  }
  if (parsed !== null && typeof parsed === 'object') {
    let current = parsed;
    for (const part of parts) {
      if (!current || typeof current !== 'object' || FIELD_FORBIDDEN.has(part)) return '';
      current = Object.hasOwn(current, part) ? current[part] : undefined;
      if (current === undefined || current === null) return '';
    }
    return typeof current === 'string' ? current : JSON.stringify(current);
  }
  // 文本行 `field: value` / `"field": value` 兜底
  const lastPart = parts[parts.length - 1];
  const lineRe = new RegExp(`(?:^|\\n)\\s*"?${lastPart}"?\\s*[:：]\\s*([^\\n\\r]{1,200})`);
  const m = lineRe.exec(raw);
  return m ? m[1].trim().replace(/^"|"$/g, '') : '';
}

function compareValue(text, value, op) {
  if (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') {
    const leftRaw = String(text ?? '').trim();
    const rightRaw = String(value ?? '').trim();
    if (!leftRaw || !rightRaw) return false;
    const left = Number(leftRaw);
    const right = Number(rightRaw);
    if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
    if (op === 'gt') return left > right;
    if (op === 'gte') return left >= right;
    if (op === 'lt') return left < right;
    return left <= right;
  }
  return null;
}

function matchOne(text, when) {
  const value = String(when?.value ?? '');
  const numeric = compareValue(text, value, when?.op);
  if (numeric !== null) return numeric;
  switch (when?.op) {
    case 'equals':
      return text.trim() === value.trim();
    case 'notContains':
      return !text.includes(value);
    case 'matches':
      try {
        return new RegExp(value, 'u').test(text);
      } catch {
        return false;
      }
    case 'contains':
    default:
      return text.includes(value);
  }
}

/**
 * 输出文本是否满足条件。
 *
 * 一律按字符串比较：数字、布尔在输出里本来就是文本，没必要猜类型。
 * 正则写错时返回 false —— 校验层已经拦过，这里是兜底，不抛错。
 */
export function matchOutput(output, when) {
  // 只比较前 8000 字：条件要判断的通常是结论里的一个词，而正则作用在
  // 几十万字的输出上会把事件循环卡住（JS 没有正则超时）。这是一个上限，
  // 不是截断语义——真要判断文末的内容，应该让上游把结论写在开头。
  const raw = String(output ?? '').slice(0, 8000);
  const text = when?.field ? extractOutputField(output, when.field).slice(0, 8000) : raw;
  let matched;
  if (when?.op === 'noneOf') {
    const cases = Array.isArray(when.cases) ? when.cases : [];
    matched = !cases.some((item) => matchOne(text, { ...item, field: undefined }));
  } else {
    matched = matchOne(text, when);
  }
  // negate 给「条件不成立」那一侧用：两条分支共用同一个条件，
  // 靠取反区分，而不是把「不等于」这类反向操作也塞进 op 枚举。
  return when?.negate === true ? !matched : matched;
}

/**
 * 判断一个任务该不该执行。
 *
 * @param {object} task 已归一化的任务（含 when 与 dependencies）
 * @param {(id: string) => object|null} getTask 按 id 取任务
 * @param {Set<string>} skipped 本轮已跳过的任务 id
 * @returns {{action: 'run'|'skip'|'fail', reason: string}}
 *   - `skip`：条件不成立或上游被跳过，任务以「已跳过」完成，下游继续；
 *   - `fail`：条件本身没法求值（引用丢了、上游没结束）。不能当成不成立——
 *     那会安静地少跑一条分支，而用户以为流程跑完了。
 */
export function evaluateCondition(task, getTask, skipped = new Set()) {
  if (!task || typeof task !== 'object') return { action: 'run', reason: '' };

  // 上游被跳过时无条件跟着跳过：一条不成立的分支后面不该继续执行。
  // 这比让每个下游自己写一遍条件简单，也避免「只跳过第一个节点」的漏洞。
  //
  // 汇合任务是例外：它的依赖里天然会有一条「没走到」的分支（if/else 的
  // 另一侧），按这条规则会把合流后的任务整条跳过。它的结论由汇合策略
  // 自己算：被跳过的分支不算成功，其余分支够数就照常开始。
  const deps = Array.isArray(task.dependencies) ? task.dependencies : [];
  if (!task.join) {
    const skippedUpstream = deps.find((id) => skipped.has(id));
    if (skippedUpstream) {
      return { action: 'skip', reason: `上游「${skippedUpstream}」已被跳过` };
    }
  } else {
    const carried = Math.max(0, Number(task.join.done) || 0);
    const need =
      task.join.mode === 'any'
        ? 1
        : Math.min(Math.max(1, Number(task.join.count) || 1), deps.length + carried);
    let done = carried;
    for (const id of deps) {
      const up = typeof getTask === 'function' ? getTask(id) : null;
      if (up && up.status === 'COMPLETED' && up.skipped !== true && !skipped.has(id)) done += 1;
    }
    if (done < need) {
      return {
        action: 'skip',
        reason: `汇合需要 ${need} 条成功，实际只有 ${done} 条（被跳过的分支不算成功）`,
      };
    }
  }

  const when = task.when;
  if (!when) return { action: 'run', reason: '' };

  const ref = typeof getTask === 'function' ? getTask(when.ref) : null;
  if (!ref) {
    return { action: 'fail', reason: `执行条件引用的任务「${when.ref}」不存在` };
  }
  // 走到这里说明依赖都满足了；状态不是 COMPLETED 只可能是记录被人改过。
  if (ref.status !== 'COMPLETED') {
    return {
      action: 'fail',
      reason: `执行条件引用的任务「${when.ref}」没有成功（${ref.status}），无法判断条件`,
    };
  }
  if (matchOutput(ref.output, when)) return { action: 'run', reason: '' };
  const negated = when.negate === true ? '不' : '';
  return {
    action: 'skip',
    reason: `条件不成立：${when.ref} 的输出${negated}${MODE_LABEL[when.op] || '满足'}「${short(when.value)}」`,
  };
}
