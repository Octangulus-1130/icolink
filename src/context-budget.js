/**
 * 上下文预算分配（O-211）。
 *
 * 解决的问题很具体：主管模式里下游任务会把上游产出**整段**拼进 prompt，
 * 同一份内容被反复发送；任务一长，光「别人说过什么」就吃掉大半窗口，真正的
 * 指令与证据反而被挤到角落。这里把「往 prompt 里放什么」变成一件有预算、
 * 有优先级、有记录的事。
 *
 * 四条规矩：
 *
 * 1. **能引用就不复制**。上游有成品的就给它路径，让执行者自己去读；复制进
 *    prompt 的只是开头一小段，用来判断「这文件值不值得打开」。
 * 2. **任务与约束永不被压缩**。摘要可以丢细节，但「必须做到什么」丢一条就会
 *    产出完全错的东西。所以预算再紧，任务原文与约束整段保留。
 * 3. **同样的东西只发一次**。两个上游产出一模一样时，第二次只留一句「与 X
 *    相同」，而不是把同样的几千字再贴一遍。
 * 4. **压缩必须留痕**。`stats.actions` 记下每一个动作（摘要 / 截断 / 引用 /
 *    去重 / 丢弃）与前后字数，界面或日志才有得查「为什么这段只剩两行」。
 *
 * 纯函数：不读文件、不看时钟，输入输出都是内存数据。
 */

/** 压缩动作。界面与日志按这个分类统计，不要另起一套词。 */
export const CONTEXT_ACTIONS = Object.freeze({
  /** 长文本换成「开头 + 结尾」摘要。 */
  SUMMARY: 'summary',
  /** 预算不够，进一步砍到只剩开头。 */
  TRUNCATE: 'truncate',
  /** 有成品文件，改成给路径而不是内容。 */
  REFERENCE: 'reference',
  /** 与前面某段完全相同，不再重复发送。 */
  DEDUPE: 'dedupe',
  /** 预算耗尽，整段不进 prompt。 */
  DROP: 'drop',
});

/**
 * 默认输入预算（字符）。
 *
 * 这个数不是「模型的上下文窗口」，我们拿不到那个值：CLI 的 `--help` 不会印
 * 模型窗口大小，能力画像里也没有这一项。它只是「一次注入多少材料比较稳妥」
 * 的保守默认，`source: 'default'` 会一路带着这个事实，界面不该把它当成实测。
 */
export const DEFAULT_INPUT_CHARS = 24_000;

const MIN_BUDGET = 1_000;
export const MAX_BUDGET = 400_000;
/** 一段摘要至少留这么多字，再少就只剩标点，不如直接丢弃并说明。 */
const MIN_EXCERPT = 240;

/**
 * 这个 Harness 的输入预算（O-211 第 1、10 条）。
 *
 * 优先级：Harness 自己声明的 `inputBudgetChars` → 全局设置 → 默认值。
 * 能力画像（capabilities.json）里**没有**上下文窗口这一项——它是模型属性，
 * 探测命令行问不出来，所以这里不去编一个。拿不到就明说拿不到。
 */
export function resolveContextBudget({ harness = null, settings = null } = {}) {
  const own = Number(harness?.inputBudgetChars);
  if (Number.isFinite(own) && own >= MIN_BUDGET) {
    return {
      chars: Math.min(Math.floor(own), MAX_BUDGET),
      source: 'harness',
      note: '这个 Harness 自己声明的输入上限',
    };
  }
  const shared = Number(settings?.context?.inputChars);
  if (Number.isFinite(shared) && shared >= MIN_BUDGET) {
    return {
      chars: Math.min(Math.floor(shared), MAX_BUDGET),
      source: 'settings',
      note: '全局设置里的输入上限',
    };
  }
  return {
    chars: DEFAULT_INPUT_CHARS,
    source: 'default',
    note: '没有上下文窗口信息，按默认值',
  };
}

/**
 * 长文本 → 开头 + 结尾，中间用一句可追溯的标记代替。
 *
 * 标记里必须写清**省了多少字、原文在哪**：只写「已省略」等于让读者相信
 * 一段他无法核对的摘要（第 7、8 条）。
 */
export function summarizeText(text, { limit = 1_200, head = 700, ref = '', reason = '' } = {}) {
  const value = String(text ?? '');
  if (value.length <= limit) {
    return { text: value, action: null, from: value.length, to: value.length };
  }
  const where = reason ? `（${reason}）` : '';
  // 引用路径也可能很长。不先压它，标记本身就能吃掉整个限额：实测一个 350 字
  // 的路径配上 limit=240，摘要反而变成 487 字——「压缩」成了放大。
  const overhead = 48 + where.length;
  const refBudget = Math.max(0, limit - overhead - 20);
  const safeRef = ref && ref.length > refBudget ? `${ref.slice(0, Math.max(0, refBudget - 1))}…` : ref;
  const pointer = safeRef ? `原文见 ${safeRef}` : '原文仍在本次运行记录里';

  let keep = Math.max(2, limit - overhead - pointer.length);
  let keepHead = Math.max(1, Math.min(head, Math.floor(keep * 0.7)));
  let keepTail = Math.max(0, keep - keepHead);

  const build = () => {
    const omitted = value.length - keepHead - keepTail;
    const marker = `\n…（中间省略 ${omitted} 字，${pointer}${where}）…\n`;
    const tail = keepTail ? value.slice(-keepTail) : '';
    return `${value.slice(0, keepHead)}${marker}${tail}`;
  };

  let merged = build();
  // 先砍结尾（结论通常在结尾，尽量留住），不够再砍开头。最多几轮，标记长度
  // 只会随数字位变化，不会无限循环。
  while (merged.length > limit && keepTail > 0) {
    keepTail = Math.max(0, keepTail - 8);
    merged = build();
  }
  while (merged.length > limit && keepHead > 1) {
    keepHead = Math.max(1, keepHead - 8);
    merged = build();
  }

  return {
    text: merged,
    action: CONTEXT_ACTIONS.SUMMARY,
    from: value.length,
    to: merged.length,
  };
}

/** 归一化一段文本用于判重：只比内容，不比首尾空白与行尾差异。 */
function dedupeKey(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .trim();
}

/**
 * 组装注入材料。
 *
 * 返回 `{ text, stats }`。调用方把 `text` 拼到任务描述后面即可；`stats` 记到
 * 这一步上（第 9 条），压缩行为就不再依赖日志。
 *
 * @param {object} input
 * @param {object} [input.task] 当前任务（用 id/title 做标注）
 * @param {Array<{id: string, title?: string, output?: string, artifacts?: string[]}>} [input.upstream]
 * @param {Array<{id: string, title?: string, output?: string}>} [input.history] 更低优先级的旧内容
 * @param {number} [input.budgetChars] 本次可用的字符预算
 * @param {(item: object) => string} [input.refOf] 把一段产出映射成可追溯的位置
 */
export function buildTaskContext({
  task: _task = null,
  upstream = [],
  history = [],
  budgetChars = DEFAULT_INPUT_CHARS,
  refOf = null,
} = {}) {
  const budget =
    Number.isFinite(Number(budgetChars)) && Number(budgetChars) > 0
      ? Math.floor(Number(budgetChars))
      : DEFAULT_INPUT_CHARS;

  const actions = [];
  const blocks = [];
  const seen = new Map();
  let used = 0;

  /**
   * 放一个**完整**块（含标题与分隔符）进结果。
   *
   * 旧实现只把正文长度记进 used：块标题、`产出文件：` 说明、固定提示这些
   * 同样是模型要读的字，却没算进预算。于是「预算 1200」实际可能注入了 1400，
   * 界面显示的数和模型收到的内容对不上——这正是审计指出的绕过路径。
   */
  const pushBlock = (content) => {
    blocks.push(content);
    used += content.length + (blocks.length > 1 ? 2 : 0);
  };

  const referenceOf = (item) => {
    if (typeof refOf === 'function') {
      try {
        const value = refOf(item);
        if (value) return String(value);
      } catch {
        /* 取不到引用不影响组装：退回不写位置的措辞 */
      }
    }
    return '';
  };

  /** 放一段内容进结果，预算不够时按优先级降级。 */
  const place = (item, { rank }) => {
    const label = item?.title ? `${item.id}：${item.title}` : String(item?.id || '上游任务');
    const raw = dedupeKey(item?.output);
    const artifacts = Array.isArray(item?.artifacts)
      ? item.artifacts.filter((value) => typeof value === 'string' && value.trim()).slice(0, 4)
      : [];
    const ref = referenceOf(item);

    // 判重放在最前面：连预算都不用算，直接给一句「与 X 相同」。
    if (raw && seen.has(raw)) {
      actions.push({
        action: CONTEXT_ACTIONS.DEDUPE,
        source: String(item?.id || ''),
        from: raw.length,
        to: 0,
        note: `与 ${seen.get(raw)} 的产出完全相同`,
      });
      pushBlock(`【${label}】的产出与「${seen.get(raw)}」相同，不再重复发送。${ref ? `原文见 ${ref}` : ''}`);
      return;
    }
    if (raw) seen.set(raw, label);

    const left = budget - used;
    // 有成品文件时优先给引用（第 4 条）：内容复制过来只会让下游重读一遍，
    // 而它本来可以直接打开文件。
    if (artifacts.length) {
      const excerpt = raw
        ? summarizeText(raw, {
            limit: Math.max(120, Math.min(240, left - 160)),
            head: 200,
            ref,
            reason: '这里只给开头摘录',
          })
        : { text: '', action: null, from: 0, to: 0 };
      const body = `产出文件：${artifacts.join('、')}\n请直接读取这些文件，不要依赖下面的摘录。${excerpt.text ? `\n\n${excerpt.text}` : ''}`;
      pushBlock(`【${label}】\n${body}`);
      actions.push({
        action: CONTEXT_ACTIONS.REFERENCE,
        source: String(item?.id || ''),
        from: raw.length,
        to: body.length,
        note: `改为传 ${artifacts.length} 个文件路径`,
      });
      return;
    }

    if (!raw) {
      pushBlock(`【${label}】没有可用的文字产出。`);
      return;
    }

    // 预算还剩多少就给多少，但低于下限就不再摘要而是丢弃——一段只剩几个字的
    // 摘要会让人以为「上游就说了这么点」。
    if (left < MIN_EXCERPT) {
      // 预算已经不够一段有意义的摘要。这里**不再塞一行说明**：说明本身也要
      // 占字，会把这最后一点余量顶穿，然后被末尾截断吃掉——提示丢了，内容
      // 也没省下。缺了什么记在 stats.actions 里，那是给人和界面看的。
      actions.push({
        action: CONTEXT_ACTIONS.DROP,
        source: String(item?.id || ''),
        from: raw.length,
        to: 0,
        note: `预算不足（剩余 ${Math.max(0, left)} 字），这一段没有放进 prompt`,
      });
      return;
    }

    // 预算要扣掉块标题本身：`【t1：实现登录】` 也是模型要读的字。
    const headerCost = label.length + 4;
    const limit = Math.min(raw.length, left - headerCost - 4);
    if (limit >= raw.length) {
      pushBlock(`【${label}】\n${raw}`);
      return;
    }
    if (limit < MIN_EXCERPT) {
      actions.push({
        action: CONTEXT_ACTIONS.TRUNCATE,
        source: String(item?.id || ''),
        from: raw.length,
        to: 0,
        note: `块标题与说明后剩余 ${Math.max(0, limit)} 字，不足以放摘要`,
      });
      pushBlock(`【${label}】产出 ${raw.length} 字，因上下文预算不足未展开。${ref ? `原文见 ${ref}` : ''}`);
      return;
    }
    const excerpt = summarizeText(raw, { limit, head: Math.floor(limit * 0.7), ref });
    pushBlock(`【${label}】\n${excerpt.text}`);
    actions.push({
      action:
        excerpt.action === CONTEXT_ACTIONS.SUMMARY && limit <= MIN_EXCERPT * 2
          ? CONTEXT_ACTIONS.TRUNCATE
          : CONTEXT_ACTIONS.SUMMARY,
      source: String(item?.id || ''),
      from: raw.length,
      to: excerpt.text.length,
      note: rank === 'history' ? '旧内容按更低优先级压缩' : '长文本改为摘要',
    });
  };

  for (const item of Array.isArray(upstream) ? upstream : []) {
    place(item, { rank: 'upstream' });
  }
  // 历史记录优先级最低（第 3 条）：上游都放不下的预算，不该先喂给旧内容。
  for (const item of Array.isArray(history) ? history : []) {
    place(item, { rank: 'history' });
  }

  let text = blocks.length ? blocks.join('\n\n') : '';
  // 兜底硬上限：上面的逐块计算已经算进标题与分隔符，但只要有一条分支算漏，
  // 界面上的「预算」就会变成一句空话。超出时截断并留下明确标记，宁可少给
  // 一段，也不能让「实际注入 > 显示预算」悄悄发生。
  if (text.length > budget) {
    // 从**中间**截：摘要在这一层是「开头 + 结尾」，砍末尾等于把结论砍掉，
    // 而结论往往比中间的过程更该留在 prompt 里。
    const marker = '\n…（上下文预算已满，中间内容未注入；原文仍在运行记录里）…\n';
    const keep = Math.max(120, budget - marker.length);
    const headLen = Math.floor(keep * 0.7);
    const tailLen = keep - headLen;
    const trimmed = `${text.slice(0, headLen)}${marker}${text.slice(-tailLen)}`;
    actions.push({
      action: CONTEXT_ACTIONS.TRUNCATE,
      source: '',
      from: text.length,
      to: trimmed.length,
      note: `总长超出预算 ${budget} 字，已从中间截断（保留开头与结尾）`,
    });
    text = trimmed;
    used = text.length;
  }
  return {
    text,
    stats: {
      budgetChars: budget,
      usedChars: text.length,
      blocks: blocks.length,
      actions,
    },
  };
}

/** 把 stats 收成一行可读文本，note 与日志共用。 */
export function describeContextStats(stats) {
  if (!stats) return '';
  const counts = new Map();
  for (const action of stats.actions || []) {
    counts.set(action.action, (counts.get(action.action) || 0) + 1);
  }
  const parts = [];
  if (counts.get(CONTEXT_ACTIONS.REFERENCE))
    parts.push(`${counts.get(CONTEXT_ACTIONS.REFERENCE)} 项改为引用`);
  if (counts.get(CONTEXT_ACTIONS.SUMMARY)) parts.push(`${counts.get(CONTEXT_ACTIONS.SUMMARY)} 项压缩为摘要`);
  if (counts.get(CONTEXT_ACTIONS.TRUNCATE))
    parts.push(`${counts.get(CONTEXT_ACTIONS.TRUNCATE)} 项进一步截断`);
  if (counts.get(CONTEXT_ACTIONS.DEDUPE))
    parts.push(`${counts.get(CONTEXT_ACTIONS.DEDUPE)} 项重复内容未重发`);
  if (counts.get(CONTEXT_ACTIONS.DROP)) parts.push(`${counts.get(CONTEXT_ACTIONS.DROP)} 项因预算不足未展开`);
  if (!parts.length) return `上下文 ${stats.usedChars} / ${stats.budgetChars} 字`;
  return `上下文 ${stats.usedChars} / ${stats.budgetChars} 字：${parts.join('、')}`;
}
