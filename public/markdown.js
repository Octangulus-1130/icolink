/* icolink · 输出正文的零依赖 Markdown 渲染
 *
 * Agent 的回答常带 Markdown 排版（**加粗**、标题、列表、代码块、表格）。
 * 这里把它安全地渲染成 DOM：解析结果是纯 AST 对象，渲染只用 createElement /
 * textContent，不拼 HTML 字符串、不解析原始 HTML 标签，避免模型输出变成
 * XSS 入口；链接只放行 http / https / mailto。
 *
 * 同时跳过 ```knowledge 提交块（旧记录兜底）：它属于编排元数据，不是回答。
 *
 * 解析器是纯函数（可在 Node 里直接测 AST）；renderMarkdown 需要 DOM。
 * 面对畸形 / 恶意输出有硬边界：块与行内递归深度上限、节点数预算（超限后
 * 剩余内容按纯文本保留，不会丢字）、链接标签 / URL 扫描上限、标题线性解析。
 */

const MAX_BLOCK_DEPTH = 12;
const MAX_INLINE_DEPTH = 10;
const MAX_LINK_LABEL = 512;
const MAX_LINK_URL = 2048;
const MAX_LINK_SCANS = 1000;
const MAX_TABLE_COLS = 32;
const MAX_NODES = 6000;
// 与服务端流式过滤器一致：超过 64KB 的行不当作围栏开 / 闭（病态输入 fail-closed）。
const MAX_FENCE_LINE = 64 * 1024;
const MAX_INLINE_SCAN = 300_000;
const MAX_CODE_SPAN_RUN = 32;
const FENCE_RE = /^\s*(`{3,}|~{3,})(.*)$/;
const HR_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const UL_RE = /^(\s*)([-*+])\s+(.*)$/;
const OL_RE = /^(\s*)(\d{1,9})[.)]\s+(.*)$/;
const QUOTE_RE = /^ {0,3}> ?(.*)$/;
const SAFE_URL = /^(?:https?:|mailto:)/i;

function createBudget() {
  return { count: 0, limit: MAX_NODES, linkScans: 0, inlineScan: 0, over: false };
}

function spend(budget) {
  budget.count += 1;
  if (budget.count > budget.limit) {
    budget.over = true;
    return false;
  }
  return true;
}

function plainParagraph(text) {
  const value = String(text ?? '').trim();
  return value ? { type: 'paragraph', plain: true, children: [{ type: 'text', text: value }] } : null;
}

function leadSpaces(line) {
  let count = 0;
  while (count < line.length && line[count] === ' ') count += 1;
  return count;
}

function stripCr(line) {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

function fenceMatch(line) {
  if (line.length > MAX_FENCE_LINE) return null;
  const match = FENCE_RE.exec(line);
  if (!match) return null;
  return { marker: match[1][0], length: match[1].length, info: match[2].trim() };
}

function isFenceClose(line, marker, length) {
  if (line.length > MAX_FENCE_LINE) return false;
  const match = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
  return Boolean(match && match[1][0] === marker && match[1].length >= length);
}

function isFenceCloseInfo(info, fence) {
  return Boolean(info) && info.info === '' && info.marker === fence.marker && info.length >= fence.length;
}

/** 标题行线性解析：找 # 前缀与尾部空白 / 可选闭合 #，不用带重叠分组的正则。 */
function parseHeadingLine(line) {
  let index = 0;
  while (index < 3 && line[index] === ' ') index += 1;
  let level = 0;
  while (level < 6 && line[index + level] === '#') level += 1;
  if (level === 0) return null;
  index += level;
  if (index < line.length && line[index] !== ' ' && line[index] !== '\t') return null;
  while (index < line.length && (line[index] === ' ' || line[index] === '\t')) index += 1;
  const start = index;
  let end = line.length;
  while (end > start && (line[end - 1] === ' ' || line[end - 1] === '\t')) end -= 1;
  let hashEnd = end;
  while (hashEnd > start && line[hashEnd - 1] === '#') hashEnd -= 1;
  if (hashEnd < end && hashEnd > start && (line[hashEnd - 1] === ' ' || line[hashEnd - 1] === '\t')) {
    end = hashEnd;
    while (end > start && (line[end - 1] === ' ' || line[end - 1] === '\t')) end -= 1;
  }
  return { level, text: line.slice(start, end) };
}

function matchListItem(line) {
  const ul = UL_RE.exec(line);
  if (ul) return { indent: ul[1].length, ordered: false, start: 1, content: ul[3] };
  const ol = OL_RE.exec(line);
  if (ol) return { indent: ol[1].length, ordered: true, start: Number(ol[2]), content: ol[3] };
  return null;
}

function splitTableRow(line) {
  let text = line.trim();
  if (text.startsWith('|')) text = text.slice(1);
  if (text.endsWith('|')) text = text.slice(0, -1);
  const cells = [];
  let current = '';
  let escaped = false;
  for (const ch of text) {
    if (escaped) {
      current += ch;
      escaped = false;
    } else if (ch === '\\') {
      escaped = true;
    } else if (ch === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function isTableDelimiter(line) {
  if (!line.includes('|')) return false;
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell.replace(/\s+/g, '')));
}

function isTableStart(lines, index) {
  const line = lines[index] ?? '';
  if (!line.includes('|') || splitTableRow(line).length > MAX_TABLE_COLS) return false;
  return index + 1 < lines.length && isTableDelimiter(lines[index + 1]);
}

function isBlockStart(lines, index) {
  const line = lines[index] ?? '';
  if (line.trim() === '') return true;
  if (fenceMatch(line)) return true;
  if (parseHeadingLine(line)) return true;
  if (HR_RE.test(line)) return true;
  if (QUOTE_RE.test(line)) return true;
  if (matchListItem(line)) return true;
  return isTableStart(lines, index);
}

function parseCodeFence(lines, start) {
  const open = fenceMatch(lines[start]);
  if (!open) return { node: null, next: start + 1 };
  const marker = open.marker;
  const length = open.length;
  const info = open.info;
  const lang = (info.split(/\s+/)[0] || '').replace(/[^\w.+#-]/g, '').slice(0, 24);
  let index = start + 1;
  if (/^knowledge\b/i.test(info)) {
    // 单行写完的 knowledge 块只跳过这一行。
    if (info.includes(marker.repeat(length))) return { node: null, next: start + 1 };
    while (index < lines.length && !isFenceClose(lines[index], marker, length)) index += 1;
    return { node: null, next: Math.min(lines.length, index + 1) };
  }
  const body = [];
  while (index < lines.length && !isFenceClose(lines[index], marker, length)) {
    body.push(lines[index]);
    index += 1;
  }
  const next = index < lines.length ? index + 1 : index;
  return { node: { type: 'code', lang, text: body.join('\n') }, next };
}

function parseTable(lines, start, budget) {
  const headCells = splitTableRow(lines[start]).slice(0, MAX_TABLE_COLS);
  const head = [];
  for (const cell of headCells) {
    if (budget.over) break;
    head.push(parseInline(cell, 0, budget));
    spend(budget);
  }
  // 表头还没解析完预算就用尽：整张表交给调用方按原文回落，不能丢掉剩余表头单元格。
  if (budget.over) return { node: null, next: start };
  const rows = [];
  let index = start + 2;
  while (index < lines.length && lines[index].trim() !== '' && lines[index].includes('|')) {
    if (budget.over) break;
    const cells = splitTableRow(lines[index]);
    const parsed = [];
    for (const cell of cells.slice(0, head.length)) {
      if (budget.over) break;
      parsed.push(parseInline(cell, 0, budget));
      spend(budget);
    }
    if (budget.over) break;
    // 数据行缺列（合并单元格 / 省略尾列）是模型输出的正常形态：补空单元格，
    // 不能当预算耗尽处理，否则后面的整段正文都会降级成纯文本。
    while (parsed.length < head.length) parsed.push([]);
    rows.push(parsed);
    spend(budget);
    index += 1;
  }
  return { node: { type: 'table', head, rows }, next: index };
}

/** 列表解析：按缩进递归嵌套，项内内容再按块解析（段落 / 子列表）。 */
function parseList(lines, start, depth, budget) {
  const first = matchListItem(lines[start]);
  const baseIndent = first.indent;
  const items = [];
  let index = start;
  let current = null;
  const addPart = (part) => {
    if (!current) return;
    current.parts.push(part);
  };
  while (index < lines.length) {
    if (budget.over) break;
    const line = lines[index];
    if (line.trim() === '') {
      let probe = index;
      while (probe < lines.length && lines[probe].trim() === '') probe += 1;
      if (probe >= lines.length) break;
      const nextItem = matchListItem(lines[probe]);
      const trimmedLead = leadSpaces(lines[probe]);
      const continues =
        (nextItem && nextItem.indent >= baseIndent && nextItem.ordered === first.ordered) ||
        trimmedLead > baseIndent;
      if (!continues) break;
      // 一次跳过整段空行：逐行重扫会让「列表项 + 大段空行 + 下一项」退化成 O(k²)。
      // 空行部分在下面按 item 解析时本来就会被丢弃，等价于逐行追加空文本。
      addPart({ kind: 'text', lines: [''] });
      index = probe;
      continue;
    }
    const item = matchListItem(line);
    if (item && item.indent > baseIndent) {
      if (!current || depth >= MAX_BLOCK_DEPTH) {
        addPart({ kind: 'text', lines: [line.trim()] });
        index += 1;
        continue;
      }
      const nested = parseList(lines, index, depth + 1, budget);
      if (nested.node.items.length) addPart({ kind: 'list', node: nested.node });
      if (nested.next > index) index = nested.next;
      else {
        // 预算在嵌套列表建项前就用尽：保留这一行原文，不能整行跳过。
        addPart({ kind: 'text', lines: [line.trim()] });
        index += 1;
      }
      continue;
    }
    if (item && item.indent <= baseIndent) {
      if (item.indent < baseIndent || item.ordered !== first.ordered) break;
      if (!spend(budget)) break;
      current = { parts: [{ kind: 'text', lines: [item.content] }] };
      items.push(current);
      index += 1;
      continue;
    }
    if (!current) break;
    const lead = leadSpaces(line);
    if (lead > baseIndent || !isBlockStart(lines, index)) {
      const strip = Math.min(lead, baseIndent + 2);
      addPart({ kind: 'text', lines: [line.slice(strip)] });
      index += 1;
      continue;
    }
    break;
  }
  const blocks = items.map((item) => {
    const out = [];
    for (const part of item.parts) {
      if (part.kind === 'list') {
        out.push(part.node);
        continue;
      }
      const text = part.lines.join('\n').replace(/^\n+|\n+$/g, '');
      if (!text.trim()) continue;
      out.push(...parseBlocks(text.split('\n'), depth + 1, budget));
    }
    return { type: 'list-item', blocks: out };
  });
  return {
    node: {
      type: 'list',
      ordered: first.ordered,
      start: first.start,
      items: blocks,
    },
    next: index,
  };
}

function appendRestPlain(blocks, lines, from) {
  const rest = plainParagraph(lines.slice(from).join('\n'));
  if (rest) blocks.push(rest);
}

function parseBlocks(lines, depth = 0, budget = createBudget()) {
  if (depth >= MAX_BLOCK_DEPTH) {
    const fallback = plainParagraph(lines.join('\n'));
    return fallback ? [fallback] : [];
  }
  const blocks = [];
  const pushBlock = (node) => {
    blocks.push(node);
    spend(budget);
  };
  let index = 0;
  while (index < lines.length) {
    if (budget.over) {
      appendRestPlain(blocks, lines, index);
      break;
    }
    const line = lines[index];
    if (line.trim() === '') {
      index += 1;
      continue;
    }
    if (fenceMatch(line)) {
      const { node, next } = parseCodeFence(lines, index);
      if (node) pushBlock(node);
      index = next;
      continue;
    }
    const heading = parseHeadingLine(line);
    if (heading) {
      pushBlock({
        type: 'heading',
        level: heading.level,
        children: parseInline(heading.text, 0, budget),
      });
      index += 1;
      continue;
    }
    if (HR_RE.test(line)) {
      pushBlock({ type: 'hr' });
      index += 1;
      continue;
    }
    if (QUOTE_RE.test(line)) {
      const quoteLines = [];
      while (index < lines.length && QUOTE_RE.test(lines[index])) {
        quoteLines.push(QUOTE_RE.exec(lines[index])[1]);
        index += 1;
      }
      const children = parseBlocks(quoteLines, depth + 1, budget);
      pushBlock({ type: 'blockquote', children });
      continue;
    }
    if (matchListItem(line)) {
      const { node, next } = parseList(lines, index, depth, budget);
      if (node.items.length) pushBlock(node);
      if (budget.over) {
        // next === index 表示一项都没消费（预算在首项前用尽）：从当前行继续保留原文。
        appendRestPlain(blocks, lines, Math.max(index, next));
        break;
      }
      index = Math.max(index + 1, next);
      continue;
    }
    if (line.includes('|') && isTableStart(lines, index)) {
      const { node, next } = parseTable(lines, index, budget);
      if (node) pushBlock(node);
      if (budget.over) {
        appendRestPlain(blocks, lines, Math.max(index, next));
        break;
      }
      index = Math.max(index + 1, next);
      continue;
    }
    const para = [line];
    index += 1;
    while (index < lines.length && !isBlockStart(lines, index)) {
      para.push(lines[index]);
      index += 1;
    }
    pushBlock({ type: 'paragraph', children: parseInline(para.join('\n'), 0, budget) });
  }
  return blocks;
}

function isWordChar(ch) {
  return Boolean(ch && /[A-Za-z0-9]/.test(ch));
}

/** 按反斜杠奇偶判断候选闭合符是否被转义（`\\*` 是合法 closer，`\*` 不是）。 */
function isEscapedAt(source, index) {
  let backslashes = 0;
  let at = index - 1;
  while (at >= 0 && source[at] === '\\') {
    backslashes += 1;
    at -= 1;
  }
  return backslashes % 2 === 1;
}

function findClose(source, delim, from, budget) {
  if (budget.inlineScan >= MAX_INLINE_SCAN) return -1;
  let at = source.indexOf(delim, from);
  while (at !== -1) {
    // 有界行内扫描：病态输入里反复从不同起点找闭合符时，超限即按纯文本降级，
    // 避免 O(n²) 扫描把渲染线程卡死。
    budget.inlineScan += at - from + delim.length;
    if (budget.inlineScan > MAX_INLINE_SCAN) return -1;
    if (!isEscapedAt(source, at)) return at;
    from = at + delim.length;
    at = source.indexOf(delim, from);
  }
  budget.inlineScan += source.length - from;
  return -1;
}

function parseLinkAt(source, start) {
  // 限制标签与目标长度，并只截取一小段做 indexOf：畸形输入里成千上万个 `[`
  // 不能每个都把整个字符串扫一遍（否则退化成 O(n²) 卡住界面）。
  const labelEnd = Math.min(source.length, start + 1 + MAX_LINK_LABEL);
  const closeRel = source.slice(start + 1, labelEnd).indexOf(']');
  if (closeRel === -1) return null;
  const close = start + 1 + closeRel;
  if (source[close + 1] !== '(') return null;
  let depth = 1;
  let index = close + 2;
  const urlLimit = Math.min(source.length, close + 2 + MAX_LINK_URL);
  while (index < urlLimit && depth > 0) {
    if (source[index] === '(') depth += 1;
    else if (source[index] === ')') depth -= 1;
    index += 1;
  }
  if (depth !== 0) return null;
  const inner = source.slice(close + 2, index - 1).trim();
  const target = /^<?([^\s>]+)>?(?:\s+["'(].*["')])?$/.exec(inner);
  const url = target ? target[1] : inner.split(/\s+/)[0] || '';
  return { label: source.slice(start + 1, close), url, next: index };
}

function safeHref(url) {
  const value = String(url || '').trim();
  if (!value || /[\u0000-\u0020]/.test(value)) return '';
  return SAFE_URL.test(value) ? value : '';
}

function parseCodeSpanAt(source, start, budget) {
  let run = 1;
  while (source[start + run] === '`') run += 1;
  const from = start + run;
  // 先于 indexOf 硬限：超长反引号 run 不构造超长 needle，直接按纯文本降级。
  if (run > MAX_CODE_SPAN_RUN || budget.inlineScan >= MAX_INLINE_SCAN) {
    return { node: null, next: from };
  }
  const delim = '`'.repeat(run);
  const end = source.indexOf(delim, from);
  // 行内反引号扫描也与 findClose 共用预算：递减 run 链不能退化成 O(n²)。
  budget.inlineScan += (end === -1 ? source.length : end) - from + run;
  if (end === -1 || budget.inlineScan > MAX_INLINE_SCAN) return { node: null, next: from };
  let code = source.slice(from, end);
  if (code.startsWith(' ') && code.endsWith(' ') && code.trim()) code = code.slice(1, -1);
  return { node: { type: 'code', text: code }, next: end + run };
}

function parseDelimitedAt(source, start, ch, depth, budget) {
  if (ch === '*' || ch === '_') {
    const triple = ch + ch + ch;
    const tripleEnd =
      source.startsWith(triple, start) && !(ch === '_' && isWordChar(source[start - 1]))
        ? findClose(source, triple, start + 3, budget)
        : -1;
    if (tripleEnd > start + 3) {
      return {
        node: {
          type: 'strong',
          children: [
            { type: 'em', children: parseInline(source.slice(start + 3, tripleEnd), depth + 1, budget) },
          ],
        },
        next: tripleEnd + 3,
      };
    }
    const strongDelim = ch + ch;
    const strongEnd =
      source.startsWith(strongDelim, start) && !(ch === '_' && isWordChar(source[start - 1]))
        ? findClose(source, strongDelim, start + 2, budget)
        : -1;
    if (strongEnd > start + 2) {
      return {
        node: {
          type: 'strong',
          children: parseInline(source.slice(start + 2, strongEnd), depth + 1, budget),
        },
        next: strongEnd + 2,
      };
    }
    const emOk = ch === '*' || (!isWordChar(source[start - 1]) && !isWordChar(source[start + 1]));
    if (emOk) {
      const emEnd = findClose(source, ch, start + 1, budget);
      if (emEnd > start + 1) {
        return {
          node: { type: 'em', children: parseInline(source.slice(start + 1, emEnd), depth + 1, budget) },
          next: emEnd + 1,
        };
      }
    }
    return null;
  }
  if (source.startsWith('~~', start)) {
    const end = findClose(source, '~~', start + 2, budget);
    if (end > start + 2) {
      return {
        node: { type: 'del', children: parseInline(source.slice(start + 2, end), depth + 1, budget) },
        next: end + 2,
      };
    }
  }
  return null;
}

function parseLinkOrImageAt(source, start, depth, budget) {
  if (budget.linkScans >= MAX_LINK_SCANS) return null;
  budget.linkScans += 1;
  if (source[start] === '!' && source[start + 1] === '[') {
    const image = parseLinkAt(source, start + 1);
    if (!image) return null;
    return { nodes: [{ type: 'text', text: image.label }], next: image.next };
  }
  if (source[start] !== '[') return null;
  const link = parseLinkAt(source, start);
  if (!link) return null;
  const href = safeHref(link.url);
  const nodes = href
    ? [{ type: 'link', href, children: parseInline(link.label, depth + 1, budget) }]
    : [{ type: 'text', text: link.label }];
  return { nodes, next: link.next };
}

/** 把一段行内 Markdown 解析成节点树（纯数据，可在 Node 中测试；有节点预算）。 */
export function parseInline(text, depth = 0, budget = createBudget()) {
  const source = String(text ?? '');
  const nodes = [];
  let buffer = '';
  const flush = () => {
    if (!buffer) return;
    nodes.push({ type: 'text', text: buffer });
    buffer = '';
    spend(budget);
  };
  const pushStructured = (node, next) => {
    flush();
    nodes.push(node);
    spend(budget);
    return next;
  };
  let i = 0;
  while (i < source.length) {
    if (budget.over) {
      if (buffer) {
        nodes.push({ type: 'text', text: buffer + source.slice(i) });
        buffer = '';
      } else {
        nodes.push({ type: 'text', text: source.slice(i) });
      }
      i = source.length;
      break;
    }
    const ch = source[i];
    if (ch === '\n') {
      flush();
      nodes.push({ type: 'br' });
      spend(budget);
      i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < source.length && /[\\`*_{}[\]()#+\-.!~>|]/.test(source[i + 1])) {
      buffer += source[i + 1];
      i += 2;
      continue;
    }
    if (ch === '`') {
      const span = parseCodeSpanAt(source, i, budget);
      if (span.node) {
        i = pushStructured(span.node, span.next);
      } else {
        buffer += '`'.repeat(span.next - i);
        i = span.next;
      }
      continue;
    }
    if (depth < MAX_INLINE_DEPTH) {
      const delimited = parseDelimitedAt(source, i, ch, depth, budget);
      if (delimited) {
        i = pushStructured(delimited.node, delimited.next);
        continue;
      }
      if (ch === '[' || (ch === '!' && source[i + 1] === '[')) {
        const link = parseLinkOrImageAt(source, i, depth, budget);
        if (link) {
          flush();
          nodes.push(...link.nodes);
          spend(budget);
          i = link.next;
          continue;
        }
      }
    }
    buffer += ch;
    i += 1;
  }
  flush();
  return nodes;
}

/** 解析整段 Markdown 为块节点数组；knowledge 提交块不出现在 AST 里。 */
export function parseMarkdown(source) {
  const text = String(source ?? '').replace(/\r\n?/g, '\n');
  return parseBlocks(text.split('\n'), 0, createBudget());
}

/** 去掉 knowledge 提交块（保留其余原文，用于复制旧记录的干净正文）。 */
export function stripKnowledgeBlocks(text) {
  const value = String(text ?? '').replace(/\r(?!\n)/g, '\n');
  // 线性预筛：没有 knowledge 字样时直接原样返回，轮询旧记录不必切分整段输出。
  if (!/knowledge/i.test(value)) return value;
  const lines = value.split('\n');
  const kept = [];
  let otherFence = null;
  let index = 0;
  while (index < lines.length) {
    const raw = lines[index];
    const info = fenceMatch(stripCr(raw));
    if (otherFence) {
      if (isFenceCloseInfo(info, otherFence)) otherFence = null;
      kept.push(raw);
      index += 1;
      continue;
    }
    if (info && /^knowledge\b/i.test(info.info)) {
      if (info.info.includes(info.marker.repeat(info.length))) {
        index += 1;
        continue;
      }
      const open = { marker: info.marker, length: info.length };
      index += 1;
      while (index < lines.length) {
        const close = fenceMatch(stripCr(lines[index]));
        index += 1;
        if (isFenceCloseInfo(close, open)) break;
      }
      continue;
    }
    if (info) otherFence = { marker: info.marker, length: info.length };
    kept.push(raw);
    index += 1;
  }
  return kept.join('\n');
}

function make(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderInlineNodes(doc, nodes, parent) {
  for (const node of nodes || []) {
    if (node.type === 'text') {
      // 预算回落文本可能含换行：普通空白会把它折成一行，用 pre-wrap 保留原样。
      if (node.text.includes('\n')) parent.append(make(doc, 'span', 'md-plain', node.text));
      else parent.append(doc.createTextNode(node.text));
    } else if (node.type === 'br') {
      parent.append(doc.createElement('br'));
    } else if (node.type === 'code') {
      parent.append(make(doc, 'code', 'md-code-inline', node.text));
    } else if (node.type === 'strong') {
      const el = make(doc, 'strong');
      renderInlineNodes(doc, node.children, el);
      parent.append(el);
    } else if (node.type === 'em') {
      const el = make(doc, 'em');
      renderInlineNodes(doc, node.children, el);
      parent.append(el);
    } else if (node.type === 'del') {
      const el = make(doc, 'del');
      renderInlineNodes(doc, node.children, el);
      parent.append(el);
    } else if (node.type === 'link') {
      const el = make(doc, 'a', 'md-link');
      el.href = node.href;
      el.target = '_blank';
      el.rel = 'noopener noreferrer';
      el.title = node.href;
      renderInlineNodes(doc, node.children, el);
      parent.append(el);
    }
  }
}

function renderList(doc, node, parent) {
  const list = make(doc, node.ordered ? 'ol' : 'ul');
  if (node.ordered && node.start !== 1) list.setAttribute('start', String(node.start));
  for (const item of node.items) {
    const li = doc.createElement('li');
    if (item.blocks.length === 1 && item.blocks[0].type === 'paragraph') {
      renderInlineNodes(doc, item.blocks[0].children, li);
    } else {
      renderBlocks(doc, item.blocks, li);
    }
    list.append(li);
  }
  parent.append(list);
}

function renderTable(doc, node, parent) {
  const wrap = make(doc, 'div', 'md-table-wrap');
  const table = doc.createElement('table');
  const thead = doc.createElement('thead');
  const headRow = doc.createElement('tr');
  for (const cell of node.head) {
    const th = doc.createElement('th');
    renderInlineNodes(doc, cell, th);
    headRow.append(th);
  }
  thead.append(headRow);
  const tbody = doc.createElement('tbody');
  for (const row of node.rows) {
    const tr = doc.createElement('tr');
    for (const cell of row) {
      const td = doc.createElement('td');
      renderInlineNodes(doc, cell, td);
      tr.append(td);
    }
    tbody.append(tr);
  }
  table.append(thead, tbody);
  wrap.append(table);
  parent.append(wrap);
}

function renderBlocks(doc, blocks, parent) {
  for (const node of blocks || []) {
    if (node.type === 'heading') {
      const el = doc.createElement(`h${Math.min(6, Math.max(1, node.level))}`);
      renderInlineNodes(doc, node.children, el);
      parent.append(el);
    } else if (node.type === 'paragraph') {
      const el = make(doc, 'p', node.plain ? 'md-plain' : '');
      renderInlineNodes(doc, node.children, el);
      parent.append(el);
    } else if (node.type === 'code') {
      const pre = make(doc, 'pre', 'md-code');
      const code = make(doc, 'code', node.lang ? `language-${node.lang}` : '');
      if (node.lang) code.dataset.lang = node.lang;
      code.textContent = node.text;
      pre.append(code);
      parent.append(pre);
    } else if (node.type === 'blockquote') {
      const quote = doc.createElement('blockquote');
      renderBlocks(doc, node.children, quote);
      parent.append(quote);
    } else if (node.type === 'list') {
      renderList(doc, node, parent);
    } else if (node.type === 'table') {
      renderTable(doc, node, parent);
    } else if (node.type === 'hr') {
      parent.append(doc.createElement('hr'));
    }
  }
}

/** 把 Markdown 渲染进容器（替换原有子节点）；全部通过 DOM API 构造，无 HTML 注入。 */
export function renderMarkdown(container, source) {
  if (!container) return;
  const doc = container.ownerDocument || globalThis.document;
  if (!doc) return;
  try {
    const fragment = doc.createDocumentFragment();
    renderBlocks(doc, parseMarkdown(source), fragment);
    container.replaceChildren(fragment);
    container.classList?.remove('md-fallback');
  } catch {
    // 解析 / 渲染异常时退回纯文本：宁可没有排版，也不能让整张卡片空白。
    container.classList?.add('md-fallback');
    container.textContent = String(source ?? '');
  }
}
