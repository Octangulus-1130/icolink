/**
 * 把用户写的第一句话压成一个会话标题。
 *
 * 为什么不直接截断第一行：用户写的是「各自在桌面上新建一个txt文档看看」这种
 * 带称呼、带语气词的口语句子。原样搬进侧栏，每条都读成一句话，扫一眼分不出
 * 哪条是哪条；而按长度硬截会把尾巴上的关键信息（txt、文档）切掉。
 *
 * 为什么不用模型来概括：侧栏每渲染一次都要标题，为它多发一次请求既慢又花钱，
 * 而且同样的输入必须得到同样的标题。这里只用规则做「去客套、去语气词、
 * 去元话语、挑主句、压修饰」，结果稳定、可断言。
 *
 * 三条规则决定了「概括到什么程度」：
 *   1. 多条目指令（1. … 2. … 3. …）报件数，不报第一件的细节——
 *      「附件和文件夹整合等 3 项」比「附件和文件夹整合成一个新的附件」更像概括；
 *   2. 长句在分句里挑「到底要做什么」，跳过「用三句话解释一下」这类元话语，
 *      也跳过「现在你们能读到这份文件吗」这类问句；
 *   3. 剩下的主句还要压掉方位、时间、指示代词这些对「这次做什么」没有区分度的词。
 *
 * 任何一步失败都不抛：拿不到理想结果时退回第一行原文，
 * 标题难看总比侧栏空着强。
 */

// 开头的客套与请求语。中文没有词边界，只能靠字面量逐个剥。
// 长的放前面：`麻烦你` 必须在 `麻烦` 之前匹配，否则会剩一个光秃秃的 `你`。
const LEADING_POLITE = [
  '麻烦你',
  '麻烦您',
  '麻烦',
  '劳驾',
  '辛苦你',
  '辛苦',
  '拜托',
  '帮我',
  '帮忙',
  '请你',
  '请您',
  '请',
  '给我',
  '替我',
  '为我',
  '我想要',
  '我想',
  '我要',
  '我需要',
  '我们需要',
  '我们想',
  '我希望',
  '你能不能',
  '您能不能',
  '能不能',
  '可不可以',
  '可以帮我',
  '可以',
];

// 开头的观看类动词：「看看桌面上有什么」真正的主语在后面。
const LEADING_SOFT_VERB = ['看一看', '看一下', '看看', '瞧瞧', '查查', '试试', '试一下'];

// 主语：留着只会让标题都以「我」开头。
const LEADING_SUBJECT = ['你们', '你', '您', '我们', '咱们', '大家', '各位', '我', '自己', '各自'];

// 结尾的语气词。「看看」单列，因为它常被当成动词尾巴丢掉（「…文档看看」）。
const TRAILING_PARTICLES = [
  '可以吗',
  '好吗',
  '行吗',
  '怎么样',
  '谢谢',
  '多谢',
  '感谢',
  '看看吧',
  '试试吧',
  '看看',
  '试试',
  '一下',
  '呗',
  '吧',
  '呢',
  '啊',
  '哦',
  '嘛',
  '呀',
  '哈',
];

// 动词表：分句评分、方位状语剥离都要认「这句里有没有动作」。
// 不求全，只收录任务指令里高频出现的那些。
const VERB_WORDS = [
  '创建',
  '新建',
  '删除',
  '移除',
  '去掉',
  '修改',
  '修复',
  '整合',
  '合并',
  '拆分',
  '上传',
  '下载',
  '读取',
  '写入',
  '保存',
  '生成',
  '导出',
  '导入',
  '解释',
  '说明',
  '描述',
  '总结',
  '汇总',
  '列出',
  '搜索',
  '查找',
  '检查',
  '排查',
  '优化',
  '重构',
  '实现',
  '支持',
  '添加',
  '增加',
  '调整',
  '替换',
  '搬到',
  '移到',
  '安装',
  '运行',
  '测试',
  '验证',
  '打开',
  '关闭',
  '选择',
  '整理',
  '概括',
  '压缩',
  '截断',
  '渲染',
  '滚动',
  '显示',
  '隐藏',
  '折叠',
  '配置',
  '设置',
  '更新',
  '升级',
  '部署',
  '打包',
  '发布',
  '翻译',
  '转换',
  '对比',
  '比较',
  '分析',
  '统计',
  '计算',
  '删',
  '改',
  '写',
  '读',
  '做',
  '加',
  '跑',
  '装',
  '换',
  '查',
  '找',
  '看',
  '说',
  '讲',
  '列',
  '选',
];
const VERB_RE = new RegExp(`(?:${VERB_WORDS.join('|')})`);

// 「用三句话解释一下」「只回答两个字」「不要做别的」——都是在交代怎么回答，
// 不是这次要做的事。标题里留着它们，就等于把整句原话搬进了侧栏。
const META_CLAUSE = [
  /^(?:用|以)?[一二两三四五六七八九十\d]+\s*(?:句|段|行|条|个字|字)[^，。；：]{0,8}(?:解释|说明|回答|描述|总结|介绍|概括|说|写|讲)/,
  /^(?:只|就)(?:回答|回复|输出|说|写|做|改|动)/,
  /^(?:不要|别|不用|无需|不必)(?:做|改|动|管|问|解释)/,
  /^(?:记住|注意|备注)[，,：:]/,
];

const SENTENCE_END = /[。！？!?；;\n]/;
/** 逗号、顿号、冒号都是天然的分句点：「第 4 项：汇总页无法滚动」两截各说一件事。 */
const CLAUSE_END = /[，,、：:]/;
const MAX_TITLE_CHARS = 14;
/** 截断时不该停在句尾的字：停在这些字上，标题会像被刀切了一半。 */
const BAD_TAIL = new Set('的了是在和与把被很太更最又也都就而并或及其之个这那成为到给回于');

function stripLeading(text, list) {
  let out = text;
  let changed = true;
  // 反复剥：「请帮我…」要连剥两次才干净。
  while (changed) {
    changed = false;
    for (const word of list) {
      if (out.startsWith(word)) {
        out = out.slice(word.length).trimStart();
        changed = true;
        break;
      }
    }
  }
  return out;
}

function stripTrailing(text, list) {
  let out = text.trimEnd();
  let changed = true;
  while (changed) {
    changed = false;
    for (const word of list) {
      if (out.endsWith(word) && out.length > word.length) {
        out = out.slice(0, -word.length).trimEnd();
        changed = true;
        break;
      }
    }
  }
  return out;
}

/** 去掉 Markdown、贴图占位符、长路径与空白噪声。 */
function normalize(text) {
  return (
    String(text || '')
      // 代码围栏整段不要：围栏里的内容通常不是「这次要做什么」。
      .replace(/```[\s\S]*?```/g, ' ')
      // 从编辑器里贴进来的图片会带 @image#1:<路径>，标题里只剩一串路径字符。
      // 只吃到路径结束（空白、中文、引号）为止：`\S*` 会把紧跟着的正文本一起吞掉，
      // 用户原文里图片后面往往直接接汉字。
      .replace(/@image#\d+:?[^\s\u4e00-\u9fff“”‘’「」]*/gi, ' ')
      .replace(/`([^`]*)`/g, '$1')
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/https?:\/\/\S+/gi, ' ')
      // 长路径只留最后一段：C://Users//dev//Desktop//x.txt → x.txt。
      // 侧栏宽度只够十来个字，路径前缀会把真正有信息量的文件名挤到省略号后面。
      .replace(/(?:[A-Za-z]:)?[\\/]{1,2}(?:[^\s\\/，,。；;：:]+[\\/]+)+([^\s\\/，,。；;：:]+)/g, '$1')
      .replace(/[“”‘’"]/g, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/^\s*(?:[#>*+-]|\d+[.、)）])\s*/gm, '')
      // 同一行里的编号（「1. 甲，2. 乙」）也要剥掉，否则标题会以「2.」开头。
      .replace(/(^|[，,、；;。：:])\s*\d+[.、)）]\s*(?=[^\s\d]|$)/g, '$1')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

function limitFor(text, maxChars) {
  // 中文一个字信息量大，按字数给；英文同样字数只剩「Please help me…」，
  // 所以纯拉丁文本按两倍多给，并退到词边界，不切半个单词。
  return /[\u4e00-\u9fff]/.test(text) ? maxChars : Math.round(maxChars * 2.2);
}

/** 截到 limit 个字符，但不许停在「的/成/很」这种接不下去的字上。 */
function cutAt(text, limit) {
  let cut = String(text).slice(0, limit);
  while (cut.length > 3 && BAD_TAIL.has(cut[cut.length - 1])) cut = cut.slice(0, -1);
  return cut.replace(/[，,、。．.：:\-—\s]+$/, '');
}

function truncate(text, maxChars) {
  const limit = limitFor(text, maxChars);
  if (text.length <= limit) return text;
  const slice = text.slice(0, limit);
  const lastSpace = slice.lastIndexOf(' ');
  const base = !/[\u4e00-\u9fff]/.test(text) && lastSpace > limit * 0.6 ? slice.slice(0, lastSpace) : slice;
  return `${cutAt(base, base.length)}…`;
}

/**
 * 多条目指令的短语头。
 *
 * 「附件和文件夹整合成一个新的附件按钮」截到 10 个字是「…整合成一个」，
 * 停在补语上像半句话。宁可切在「成/为/到/给」之前，落在一个完整的动宾上：
 * 「附件和文件夹整合」。
 */
function headAt(text, max) {
  const out = String(text || '').replace(/^[“”‘’"'\s]+|[“”‘’"'\s]+$/g, '');
  if (out.length <= max) return out;
  const window = out.slice(0, max);
  for (let i = window.length - 1; i >= 4; i -= 1) {
    if ('成为到给'.includes(window[i])) return window.slice(0, i).replace(/[，,、\s]+$/, '');
  }
  return cutAt(out, max);
}

/**
 * 编号条目：`1.` `2)` `3、`，标记后面必须跟非数字——否则「升级到 2.0」
 * 会被当成一个编号切开。计数与取首条必须用同一套边界，否则会出现
 * 「数到 3 条、却从第 2 条开始取」这种自相矛盾。
 */
const ISSUE_MARK = String.raw`\d+[.、)）]\s*(?=[^\s\d]|$)`;
const ISSUE_BOUNDARY = String.raw`(?:^|[；;。！？!?\s，,、：:])`;

/** 代码围栏里的 `- foo` 是代码，不是待办事项。 */
function stripFences(text) {
  return String(text || '').replace(/```[\s\S]*?```/g, ' ');
}

/** 开头的 `1.` `2)` `-` 这类编号一共出现了几次。 */
function countIssues(text) {
  const src = stripFences(text);
  const lineHits = src
    .split(/\r?\n/)
    // 项目符号后面必须有空白：`---` 是分隔线，不是一条任务。
    .filter((line) => /^\s*(?:\d+[.、)）]|[-*•](?=\s))\s*\S/.test(line)).length;
  // 也有把几件事写在同一行里的：「1. 甲；2. 乙；3. 丙」。
  const inline = (src.match(new RegExp(`${ISSUE_BOUNDARY}\\s*${ISSUE_MARK}`, 'g')) || []).length;
  return Math.max(lineHits, inline);
}

/** 取出第一条的内容，用来给多条目标题起头。 */
function firstIssue(text) {
  const parts = stripFences(text).split(new RegExp(`${ISSUE_BOUNDARY}\\s*${ISSUE_MARK}`));
  // 丢掉第一个标记之前的文字——「步骤 1. 打开设置」里那句「步骤」只是引子。
  return (
    parts
      .slice(1)
      .map((one) => one.trim())
      .filter(Boolean)[0] || ''
  );
}

/** 取第一行有意义的内容，顺手去掉行首的列表符号与标题井号。 */
function firstMeaningfulLine(text) {
  for (const line of String(text || '').split(/\r?\n/)) {
    const cleaned = line
      // 项目符号后面要有空白，否则「---」会被剥成一个光秃秃的「-」。
      .replace(/^\s*(?:#{1,6}\s+|[>*+-]\s+|\d+[.、)）]\s*)/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) continue;
    // 代码围栏行、Markdown 分隔线本身没有信息量，跳过它去找下一行。
    if (/^```/.test(cleaned)) continue;
    if (/^[-*_=—\s]{2,}$/.test(cleaned)) continue;
    return cleaned;
  }
  return '';
}

/** 去客套、去主语、去语气词。 */
function cleanSentence(text) {
  let out = String(text || '');
  out = stripLeading(out, LEADING_POLITE);
  out = stripLeading(out, LEADING_SUBJECT);
  // 「看看日志」剥成「日志」只剩两个字，反而不像一件事；剥完太短就整条留着。
  const beforeSoft = out;
  out = stripLeading(out, LEADING_SOFT_VERB);
  if (out.length < 3) out = beforeSoft;
  out = stripTrailing(out, TRAILING_PARTICLES);
  // 去完语气词后可能又露出新的客套（「…谢谢」剥掉后才看到开头的「请」）。
  out = stripLeading(out, LEADING_POLITE);
  return out.replace(/^[，,、。．.：:\-—\s]+/, '').replace(/[，,、。．.：:\-—\s]+$/, '');
}

/**
 * 给一个分句打分：哪个分句最像「这次要做什么」。
 *
 * 加分只有两条：含有动词（动宾短语才是任务）、长度像个标题。
 * 扣分有三条：是元话语、是问句、没有动作。同分时靠前的优先。
 */
function scoreClause(clause, index) {
  let score = 0;
  if (VERB_RE.test(clause)) score += 2;
  if (META_CLAUSE.some((re) => re.test(clause))) score -= 5;
  // 「顺便 / 另外 / 然后」开头的是补充说明，不是这次的主任务。
  if (/^(?:顺便|另外|还有|此外|然后|接着|最后|以及)\s*/.test(clause)) score -= 2.5;
  if (/[吗么呢]\s*$/.test(clause)) score -= 3;
  if (/^(?:为什么|为何|怎么|如何|是否|能不能|可不可以)/.test(clause)) score -= 1;
  if (clause.length < 4) score -= 1;
  if (clause.length >= 4 && clause.length <= 16) score += 1;
  return score - index * 0.05;
}

/** 压掉对「这次做什么」没有区分度的修饰。 */
function compressClause(text) {
  let out = String(text || '').trim();
  // 「在桌面上」「在文件里」：方位说明的是环境，不是任务。
  // 只有当后面紧跟着动词时才剥，否则「在这个页面上的按钮」会被剥成「的按钮」；
  // 剥完只剩两三个字时也不剥（「在服务器上部署」不该只剩「部署」）。
  const withoutPlace = out.replace(
    new RegExp(`^在\\s*[^，。；：]{1,30}?[上里中下内边]\\s*(?=${VERB_WORDS.join('|')})`),
    '',
  );
  if (withoutPlace.length >= 4) out = withoutPlace;
  out = out.replace(/^(?:现在|目前|刚才|先|首先|然后|接着|最后|另外|还有|顺便|此外|总之)\s*/, '');
  // 疑问词先剥：`为什么同一个模型…` 剥掉「为什么」才轮得到「同一个」。
  out = out.replace(/^(?:为什么|为何|怎么|如何|是否|是不是)\s*/, '');
  out = out.replace(/^(?:同一个|一个|这个|那个|这些|那些|这样的|这种|那种|这样|那样)\s*/, '');
  // 「描述一下文件内容」里的「一下」只是口语缓冲，去掉不影响意思。
  out = out.replace(/(?:一下|一遍|一眼)/g, '');
  // 「差异很大」这种程度补语在标题里没有信息量，句子偏长时优先丢掉。
  out = out.replace(/(?:很|比较|特别|非常|太)(?:大|小|多|少|快|慢|好|差|高|低)(?=$|[。！？，,；;])/, '');
  return out.trim();
}

/** 主入口。返回一句话的概括，最多 maxChars 个字符。 */
export function summarizeTitle(text, { maxChars = MAX_TITLE_CHARS } = {}) {
  // 兜底用的一行：全是代码围栏时 normalize 会把内容整段吃掉，至少还有东西可显示。
  const raw = String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return '';

  const line = firstMeaningfulLine(text) || raw;
  const normalized = normalize(line);
  if (!normalized) return truncate(raw, maxChars);

  // 多条目指令：报件数，不报第一件的全部细节。
  const issues = countIssues(text);
  if (issues >= 3) {
    const head = headAt(cleanSentence(normalize(firstIssue(text) || normalized)), maxChars - 4);
    if (head.length >= 4) return `${head} 等 ${issues} 项`;
  }

  // 只取第一句：后面通常是补充说明，塞进标题就超长。
  const sentence = normalized.split(SENTENCE_END)[0].trim() || normalized;
  const cleaned = cleanSentence(sentence) || normalized;

  // 短句只压修饰，不拆句：再拆再压只会把并列信息弄丢（「上传照片，转成 PDF」）。
  // 判长短要看「压过修饰之前」的长度：先压到 14 字以内就返回，等于绕过了
  // 「挑主句」那一步，「…，顺便看看日志」这种就整句留下了。
  if (cleaned.length <= limitFor(cleaned, maxChars)) {
    return truncate(cleanSentence(compressClause(cleaned)) || cleaned, maxChars);
  }

  // 长句分两步：先在分句里挑主句，再压掉主句上的修饰。
  let out = cleaned;
  const clauses = cleaned
    .split(CLAUSE_END)
    .map((one) => one.trim())
    .filter(Boolean);
  if (clauses.length > 1) {
    let best = clauses[0];
    let bestScore = scoreClause(best, 0);
    for (let i = 1; i < clauses.length; i += 1) {
      const score = scoreClause(clauses[i], i);
      if (score > bestScore) {
        bestScore = score;
        best = clauses[i];
      }
    }
    out = best;
  }

  out = cleanSentence(compressClause(out)) || out;
  return truncate(out, maxChars);
}
