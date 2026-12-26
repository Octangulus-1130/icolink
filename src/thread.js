/**
 * 同一话题的多轮对话：从历史运行里摘出「用户问了什么、协作交出了什么」，
 * 拼成下一轮可注入的上下文，并给界面提供每一轮的简短回答。
 *
 * 一个话题（thread）由若干次运行组成：第 1 轮就是最初那次协作，之后用户
 * 每追问一次就追加一轮——一条新的运行记录，沿用同一个 threadId，turn 递增。
 * 每轮仍是独立的运行记录：终态不可回退的状态机、取消、预算与导出都不必
 * 为「终态再开跑」破例，历史也保持只追加。
 *
 * 纯函数：不读文件、不看时钟；调用方把运行记录传进来即可。
 */

import { summarizeText } from './context-budget.js';
import { redactBoundedText } from './redact-value.js';
import { collectThreadRefs } from './thread-refs.js';

/** 注入下一轮的对话历史总上限（字符）。超出时从最早的一轮开始省略。 */
export const THREAD_CONTEXT_CHARS = 16_000;

/** 单轮回答进上下文时的上限：完整正文仍留在那一轮的运行记录里。 */
export const TURN_ANSWER_CHARS = 4_000;

/** 话题固定约束：最多保留几条、每条多长。 */
export const THREAD_PIN_LIMITS = Object.freeze({ maxPins: 8, maxPinChars: 400, maxLocks: 50 });

/** 话题锁定轮次：只收 1..9999 的整数，去重升序，最多 50 个。 */
export function sanitizeThreadLocks(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  for (const item of list) {
    const n = typeof item === 'number' ? item : /^\d+$/.test(String(item ?? '').trim()) ? Number(item) : NaN;
    if (!Number.isInteger(n) || n < 1 || n > 9999) continue;
    if (!out.includes(n)) out.push(n);
    if (out.length >= THREAD_PIN_LIMITS.maxLocks) break;
  }
  return out.sort((a, b) => a - b);
}

/** 话题固定约束：脱敏、去重、限长限条数。空内容与空白一律丢弃。 */
export function sanitizeThreadPins(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const clean = redactBoundedText(
      item.trim().replace(/[\u0000-\u001f\u007f]+/g, ' '),
      THREAD_PIN_LIMITS.maxPinChars,
    );
    if (!clean || !clean.trim()) continue;
    if (!out.includes(clean)) out.push(clean);
    if (out.length >= THREAD_PIN_LIMITS.maxPins) break;
  }
  return out;
}

/** 跨轮次合并话题设置：锁定轮次取并集；固定约束按出现顺序去重。 */
export function collectThreadSettings(runs) {
  const list = Array.isArray(runs) ? runs : [];
  const locks = [];
  const pins = [];
  for (const run of list) {
    for (const turn of sanitizeThreadLocks(run?.threadLocks)) {
      if (!locks.includes(turn) && locks.length < THREAD_PIN_LIMITS.maxLocks) locks.push(turn);
    }
  }
  for (const run of list) {
    for (const pin of sanitizeThreadPins(run?.threadPins)) {
      if (!pins.includes(pin) && pins.length < THREAD_PIN_LIMITS.maxPins) pins.push(pin);
    }
  }
  const refs = collectThreadRefs(list);
  return { locks: locks.sort((a, b) => a - b), pins, refs };
}

function sanitizeForkMeta(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const idRe = /^run_[A-Za-z0-9_-]{4,40}$/;
  if (typeof raw.threadId !== 'string' || !idRe.test(raw.threadId)) return null;
  if (typeof raw.runId !== 'string' || !idRe.test(raw.runId)) return null;
  const turn = Number(raw.turn);
  const copiedTurns = Number(raw.copiedTurns);
  if (!Number.isInteger(turn) || turn < 1 || turn > 9999) return null;
  return {
    threadId: raw.threadId,
    runId: raw.runId,
    turn,
    copiedTurns:
      Number.isInteger(copiedTurns) && copiedTurns >= 0 ? Math.min(copiedTurns, 9999) : Math.max(0, turn - 1),
  };
}

export { sanitizeForkMeta };

/** 分叉话题时冻结的此前历史快照：已脱敏、有界，随运行记录持久化。 */
export function sanitizeThreadBase(raw) {
  return typeof raw === 'string'
    ? redactBoundedText(raw.slice(0, THREAD_CONTEXT_CHARS + 200), THREAD_CONTEXT_CHARS + 200)
    : '';
}

/** 把分叉冻结的基础历史与话题自身轮次拼成完整历史（固定约束仍只出现一次）。 */
export function mergeThreadHistory(base, transcript) {
  const frozen = String(base || '').trim();
  const own = String(transcript || '').trim();
  if (!frozen) return own;
  if (!own) return frozen;
  const at = own.search(/^### 第 \d+ 轮 · 用户$/m);
  // 议题：own 直接以某轮标题开头时（常见于没有固定约束前缀），历史必须在旧轮次之后，
  // 不能把新轮次排到冻结历史前面；只有 own 没有轮次标题（纯前缀）时才按原样拼接。
  if (at === 0) return `${frozen}\n\n${own}`;
  if (at < 0) return `${own}\n\n${frozen}`;
  const prefix = own.slice(0, at).trim();
  const rest = own.slice(at).trim();
  return [prefix, frozen, rest].filter(Boolean).join('\n\n');
}

/** 导出固定约束标题块（分叉/预览时需要把固定约束放在历史最前面）。 */
export function buildThreadPinsHeader(pins, maxChars = THREAD_CONTEXT_CHARS) {
  const total =
    Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Number(maxChars) : THREAD_CONTEXT_CHARS;
  return pinsPrefixOf(pins, total).trimEnd();
}

/** 解析冻结历史（threadBase）里的轮次号。 */
function baseTurnsOf(runs) {
  const list = Array.isArray(runs) ? runs : [];
  const base = list.find((run) => typeof run?.threadBase === 'string' && run.threadBase.trim())?.threadBase;
  if (!base) return { base: '', turns: [] };
  const turns = [];
  const pattern = /^### 第 (\d+) 轮 · 用户$/gm;
  let match;
  while ((match = pattern.exec(base))) {
    const turn = Number(match[1]);
    if (Number.isInteger(turn) && turn > 0 && !turns.includes(turn)) turns.push(turn);
  }
  return { base, turns: turns.sort((a, b) => a - b) };
}

/** 同一话题实际存在的轮次号（含分叉继承的冻结历史轮次），用于校验锁定轮次。 */
export function threadTurnNumbers(runs) {
  const list = sortTurns(runs);
  const set = new Set();
  for (let index = 0; index < list.length; index += 1) set.add(turnOf(list[index], index + 1));
  for (const turn of baseTurnsOf(list).turns) set.add(turn);
  return [...set].sort((a, b) => a - b);
}

function pinsPrefixOf(pins, total) {
  const list = sanitizeThreadPins(pins);
  if (!list.length) return '';
  const cap = Math.max(40, Math.min(2_000, Math.floor(total * 0.35)));
  const lines = ['## 固定约束（用户锁定）'];
  let used = lines[0].length;
  let cut = false;
  for (const pin of list) {
    const line = `- ${pin}`;
    if (used + 1 + line.length > cap) {
      cut = true;
      break;
    }
    lines.push(line);
    used += 1 + line.length;
  }
  if (lines.length === 1) return '';
  if (cut) lines.push('（固定约束过长，其余已截断）');
  return `${lines.join('\n')}\n\n`;
}

/** 第几轮：旧记录没有 turn 时按第 1 轮读，不把 undefined 写进标题。 */
export function turnOf(run, fallback = 1) {
  const value = Number(run?.turn);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/** 按轮次升序；同一轮次按创建时间升序，保证上下文顺序稳定。 */
export function sortTurns(runs) {
  return (Array.isArray(runs) ? runs.filter(Boolean) : []).sort((a, b) => {
    const diff = turnOf(a) - turnOf(b);
    return diff !== 0 ? diff : String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
  });
}

/**
 * 这一轮协作最终交给用户的回答。
 *
 * 有汇总就用汇总正文（用户看到的就是它）；没有汇总（或汇总没产出）时退回
 * 参与者各自的最终发言：圆桌取每个人最后一轮，主管按任务各取一份，广播/
 * 接力每人一份。只有被标记为不可交付的排产步骤（主管拆解）不参与。
 *
 * @returns {{ text: string, kind: 'synthesis'|'steps'|'' }}
 */
export function answerOfRun(run) {
  const synthesis = run?.synthesis;
  if (synthesis && typeof synthesis.output === 'string' && synthesis.output.trim()) {
    return { text: synthesis.output.trim(), kind: 'synthesis' };
  }
  const steps = Array.isArray(run?.steps) ? run.steps : [];
  // 同一 Key 只留最后一轮：圆桌每位参与者每轮一步，最终立场才是回答；
  // 主管的每个任务是不同的 Key，不能按参与者合并掉。
  const finalByKey = new Map();
  for (const step of steps) {
    if (!step || step.deliverable === false) continue;
    if (typeof step.output !== 'string' || !step.output.trim()) continue;
    const key = step.taskId || step.harnessId || step.id;
    const previous = finalByKey.get(key);
    if (!previous || turnOf({ turn: step.round || 1 }) >= turnOf({ turn: previous.round || 1 })) {
      finalByKey.set(key, step);
    }
  }
  const picked = [...finalByKey.values()];
  if (!picked.length) return { text: '', kind: '' };
  if (picked.length === 1) return { text: picked[0].output.trim(), kind: 'steps' };
  const text = picked
    .map((step) => {
      const name = step.name || step.harnessId || '参与者';
      const label = step.label ? ` · ${step.label}` : '';
      return `### ${name}${label}\n${step.output.trim()}`;
    })
    .join('\n\n');
  return { text, kind: 'steps' };
}

/**
 * 给界面/接口的一轮回答：按上限截断，并明确告诉调用方截了没有、原文多长。
 * `text` 是原文前缀，不掺任何标记（界面自己决定怎么提示截断）。
 */
export function threadAnswer(run, { limit = 6_000 } = {}) {
  const { text, kind } = answerOfRun(run);
  const max = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.floor(Number(limit)) : 6_000;
  const truncated = text.length > max;
  return {
    text: redactBoundedText(text, max),
    kind,
    truncated,
    length: text.length,
  };
}

function makeTurnBlock(run, turn, { answerLimit, promptLimit, locked = false }) {
  const prompt = String(run?.prompt || '').trim();
  const { text } = answerOfRun(run);
  const refLabel = redactBoundedText(String(run?.id || ''), 80);
  let questionTruncated = false;
  let answerTruncated = false;
  let promptText = '（无指令）';
  if (prompt) {
    const summary = summarizeText(prompt, {
      limit: promptLimit,
      head: Math.floor(promptLimit * 0.65),
      ref: `运行记录 ${refLabel}`,
      reason: '同一话题历史对话',
    });
    questionTruncated = summary.action != null;
    promptText = redactBoundedText(summary.text, promptLimit);
  }
  const lines = [`### 第 ${turn} 轮 · 用户`];
  if (locked) lines.push('【已锁定】');
  lines.push(promptText, '', `### 第 ${turn} 轮 · 协作结果`);
  if (text) {
    const summary = summarizeText(text, {
      limit: answerLimit,
      head: Math.floor(answerLimit * 0.65),
      ref: `运行记录 ${refLabel}`,
      reason: '同一话题历史对话',
    });
    answerTruncated = summary.action != null;
    lines.push(redactBoundedText(summary.text, answerLimit));
  } else {
    lines.push('（这一轮没有留下有效回答）');
  }
  return {
    block: lines.join('\n'),
    truncated: questionTruncated || answerTruncated,
  };
}

function noteOf(omittedCount, lockedKept, lockedDropped) {
  if (omittedCount <= 0) return '';
  const detail = [];
  if (lockedKept.length) detail.push(`已优先保留锁定轮次：第 ${lockedKept.join('、')} 轮`);
  if (lockedDropped.length) detail.push(`锁定轮次第 ${lockedDropped.join('、')} 轮因预算不足未注入`);
  const suffix = detail.length ? `；${detail.join('；')}` : '';
  return `（更早的 ${omittedCount} 轮对话因长度限制已省略${suffix}）\n\n`;
}

/**
 * 带结构化状态的版本：除文本外还给每一轮注入/截断/锁定/省略状态，
 * 供发送前预览与话题上下文管理使用。
 */
// eslint-disable-next-line complexity, max-lines-per-function -- 逐轮分配与锁定优先的线性分支集中在一处
export function buildThreadTranscriptDetailed(
  runs,
  {
    maxChars = THREAD_CONTEXT_CHARS,
    perTurn = TURN_ANSWER_CHARS,
    locks = [],
    pins = [],
    includePins = true,
  } = {},
) {
  const list = sortTurns(runs);
  const total =
    Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Number(maxChars) : THREAD_CONTEXT_CHARS;
  const empty = {
    text: '',
    maxChars: total,
    usedChars: 0,
    omittedTurns: list.length,
    locks: sanitizeThreadLocks(locks),
    pins: includePins ? sanitizeThreadPins(pins) : [],
    turns: list.map((run, index) => ({
      turn: turnOf(run, index + 1),
      runId: String(run?.id || ''),
      locked: sanitizeThreadLocks(locks).includes(turnOf(run, index + 1)),
      injected: false,
      truncated: false,
      injectedChars: 0,
      omitted: true,
    })),
  };
  if (!list.length) return { ...empty, omittedTurns: 0, turns: [] };
  const lockList = sanitizeThreadLocks(locks);
  const pinList = includePins ? sanitizeThreadPins(pins) : [];
  const pinsPrefix = includePins ? pinsPrefixOf(pinList, total) : '';
  const answerLimit = Math.max(200, Math.min(Number(perTurn) || TURN_ANSWER_CHARS, Math.floor(total * 0.45)));
  const promptLimit = Math.max(100, Math.min(2_000, Math.floor(total * 0.2)));
  const lockedIndices = new Set();
  for (let index = 0; index < list.length; index += 1) {
    if (lockList.includes(turnOf(list[index], index + 1))) lockedIndices.add(index);
  }
  const selected = [];
  const ledger = new Map();
  let used = 0;
  let skipped = 0;
  if (!pinsPrefix && !lockedIndices.size) {
    // 默认路径与既有行为逐字一致：从最新往旧装，装不下就停并计入省略。
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const run = list[index];
      const turn = turnOf(run, index + 1);
      const built = makeTurnBlock(run, turn, { answerLimit, promptLimit });
      const candidate = used + (selected.length ? 2 : 0) + built.block.length;
      if (candidate > total) {
        skipped = index + 1;
        break;
      }
      selected.unshift({ index, run, turn, block: built.block, locked: false, truncated: built.truncated });
      used = candidate;
      ledger.set(index, {
        injected: true,
        truncated: built.truncated,
        locked: false,
        injectedChars: built.block.length,
      });
    }
    while (selected.length) {
      const head = skipped ? `（更早的 ${skipped} 轮对话因长度限制已省略）\n\n` : '';
      const body = selected.map((item) => item.block).join('\n\n');
      if (head.length + body.length <= total) {
        const text = head + body;
        for (let index = 0; index < list.length; index += 1) {
          if (!ledger.has(index))
            ledger.set(index, { injected: false, truncated: false, locked: false, injectedChars: 0 });
        }
        return {
          text,
          maxChars: total,
          usedChars: text.length,
          omittedTurns: list.length - selected.length,
          locks: lockList,
          pins: pinList,
          turns: list.map((run, index) => {
            const state = ledger.get(index) || {};
            return {
              turn: turnOf(run, index + 1),
              runId: String(run.id || ''),
              locked: false,
              injected: state.injected === true,
              truncated: state.truncated === true,
              injectedChars: state.injectedChars || 0,
              omitted: state.injected !== true,
            };
          }),
        };
      }
      const removed = selected.shift();
      if (removed) ledger.delete(removed.index);
      skipped += 1;
    }
    return { ...empty, omittedTurns: list.length };
  }

  // 有固定约束或锁定轮次：先保固定约束，再按优先级保留锁定轮次，
  // 剩余预算仍从最新轮往前装；最后统一校验总长度并计入省略说明。
  const joinSelected = (items) =>
    items
      .slice()
      .sort((a, b) => a.index - b.index)
      .map((item) => item.block)
      .join('\n\n');
  const processedLocks = new Set();
  const compose = () => {
    const keptLocks = selected
      .filter((item) => item.locked)
      .map((item) => item.turn)
      .sort((a, b) => a - b);
    const droppedLocks = [];
    for (let index = 0; index < list.length; index += 1) {
      if (
        lockedIndices.has(index) &&
        processedLocks.has(index) &&
        !selected.some((item) => item.index === index)
      ) {
        droppedLocks.push(turnOf(list[index], index + 1));
      }
    }
    const omittedCount = list.length - selected.length;
    const note = noteOf(omittedCount, keptLocks, droppedLocks);
    const body = joinSelected(selected);
    const parts = [pinsPrefix, note, body].filter(Boolean).join('');
    return { text: parts, keptLocks, droppedLocks, omittedCount };
  };
  const tryTake = (index, lock) => {
    const run = list[index];
    const turn = turnOf(run, index + 1);
    let built = makeTurnBlock(run, turn, { answerLimit, promptLimit, locked: lock });
    let item = { index, run, turn, block: built.block, locked: lock, truncated: built.truncated };
    selected.push(item);
    if (compose().text.length <= total) return true;
    selected.pop();
    if (lock) {
      // 锁定的轮次缩到最小也要试一次：宁可行数很紧也不能把关键约束丢了。
      const tightAnswer = Math.max(24, Math.floor(answerLimit / 4));
      const tightPrompt = Math.max(16, Math.floor(promptLimit / 4));
      built = makeTurnBlock(run, turn, { answerLimit: tightAnswer, promptLimit: tightPrompt, locked: true });
      item = { index, run, turn, block: built.block, locked: true, truncated: built.truncated };
      selected.push(item);
      if (compose().text.length <= total) return true;
      selected.pop();
    }
    return false;
  };
  const lockedOrder = [...lockedIndices].sort((a, b) => b - a);
  for (const index of lockedOrder) {
    processedLocks.add(index);
    if (tryTake(index, true)) {
      const item = selected[selected.length - 1];
      ledger.set(index, {
        injected: true,
        truncated: item.truncated,
        locked: true,
        injectedChars: item.block.length,
      });
    }
  }
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (lockedIndices.has(index)) continue;
    const run = list[index];
    const turn = turnOf(run, index + 1);
    const built = makeTurnBlock(run, turn, { answerLimit, promptLimit });
    const candidate = { index, run, turn, block: built.block, locked: false, truncated: built.truncated };
    selected.push(candidate);
    if (compose().text.length > total) {
      selected.pop();
      break;
    }
    ledger.set(index, {
      injected: true,
      truncated: built.truncated,
      locked: false,
      injectedChars: built.block.length,
    });
  }
  while (selected.length) {
    const result = compose();
    if (result.text.length <= total) {
      for (let index = 0; index < list.length; index += 1) {
        if (!ledger.has(index))
          ledger.set(index, { injected: false, truncated: false, locked: false, injectedChars: 0 });
      }
      return {
        text: result.text,
        maxChars: total,
        usedChars: result.text.length,
        omittedTurns: result.omittedCount,
        locks: lockList,
        pins: pinList,
        turns: list.map((run, index) => {
          const state = ledger.get(index) || {};
          return {
            turn: turnOf(run, index + 1),
            runId: String(run.id || ''),
            locked: lockedIndices.has(index),
            injected: state.injected === true,
            truncated: state.truncated === true,
            injectedChars: state.injectedChars || 0,
            omitted: state.injected !== true,
          };
        }),
      };
    }
    const ordered = selected.slice().sort((a, b) => a.index - b.index);
    const drop = ordered.find((item) => !item.locked) || ordered[0];
    selected.splice(selected.indexOf(drop), 1);
    ledger.delete(drop.index);
  }
  return { ...empty, omittedTurns: list.length };
}

/**
 * 把此前若干轮压成一段对话记录，供下一轮注入。
 *
 * 从最新的一轮往前装：上限先保证「刚刚说过的话」完整在场；单轮的问题与
 * 回答各自有上限（超长时经 summarizeText 留头留尾并注明出处）。锁定轮次与
 * 固定约束优先保留，省略说明本身也计入总预算，返回值保证不超过 maxChars。
 */
export function buildThreadTranscript(
  runs,
  {
    maxChars = THREAD_CONTEXT_CHARS,
    perTurn = TURN_ANSWER_CHARS,
    locks = [],
    pins = [],
    includePins = true,
  } = {},
) {
  return buildThreadTranscriptDetailed(runs, { maxChars, perTurn, locks, pins, includePins }).text;
}

/** 发送前/话题管理面板看到的结构化上下文计划。 */
export function planThreadContext(
  runs,
  { maxChars = THREAD_CONTEXT_CHARS, perTurn = TURN_ANSWER_CHARS, locks = [], pins = [] } = {},
) {
  const list = sortTurns(runs);
  const settings = collectThreadSettings(list);
  const effectiveLocks = sanitizeThreadLocks(locks).length ? sanitizeThreadLocks(locks) : settings.locks;
  const effectivePins = sanitizeThreadPins(pins).length ? sanitizeThreadPins(pins) : settings.pins;
  const detailed = buildThreadTranscriptDetailed(list, {
    maxChars,
    perTurn,
    locks: effectiveLocks,
    pins: effectivePins,
  });
  const inherited = baseTurnsOf(list);
  let finalTurns = detailed.turns;
  let finalOmitted = detailed.omittedTurns;
  let finalText = detailed.text;
  let finalUsed = detailed.usedChars;
  if (inherited.base) {
    const combined = mergeThreadHistory(inherited.base, detailed.text);
    const bounded =
      combined.length > detailed.maxChars ? trimThreadTranscript(combined, detailed.maxChars) : combined;
    const ownTurns = new Set(detailed.turns.map((item) => item.turn));
    const baseEntries = inherited.turns
      .filter((turn) => !ownTurns.has(turn))
      .map((turn) => {
        const header = new RegExp(`^### 第 ${turn} 轮 · 用户$`, 'm');
        const blockRe = new RegExp(`^### 第 ${turn} 轮 · 用户[\\s\\S]*?(?=^### 第 \\d+ 轮 · 用户$|$)`, 'm');
        const injected = header.test(bounded);
        const block = injected ? blockRe.exec(bounded)?.[0] || '' : '';
        return {
          turn,
          runId: '',
          locked: effectiveLocks.includes(turn),
          injected,
          truncated: block.includes('中间省略'),
          injectedChars: block.length,
          omitted: !injected,
          base: true,
        };
      });
    finalTurns = [...baseEntries, ...detailed.turns].sort((a, b) => a.turn - b.turn);
    finalText = bounded;
    finalUsed = bounded.length;
    finalOmitted = finalTurns.filter((item) => !item.injected).length;
  }
  const lockedKept = finalTurns.filter((item) => item.locked && item.injected).map((item) => item.turn);
  const lockedOmitted = finalTurns.filter((item) => item.locked && !item.injected).map((item) => item.turn);
  const details = [];
  if (effectiveLocks.length) {
    details.push(
      lockedOmitted.length
        ? `锁定轮次优先保留：第 ${lockedKept.join('、') || '无'} 轮已注入；第 ${lockedOmitted.join('、')} 轮因预算不足未注入`
        : `锁定轮次优先保留：第 ${lockedKept.join('、') || effectiveLocks.join('、')} 轮`,
    );
  }
  if (effectivePins.length) details.push(`固定约束 ${effectivePins.length} 条`);
  if (inherited.base) details.push('分叉继承历史');
  if (finalOmitted > 0) {
    details.push(`因长度限制省略 ${finalOmitted} 轮`);
  } else if (finalTurns.some((item) => item.truncated)) {
    details.push('有轮次内容经摘要截断后注入');
  }
  return {
    ...detailed,
    text: finalText,
    threadId: String(list[0]?.threadId || list[0]?.id || ''),
    maxChars: detailed.maxChars,
    usedChars: finalUsed,
    omittedTurns: finalOmitted,
    locks: effectiveLocks,
    pins: effectivePins,
    turns: finalTurns,
    baseIncluded: Boolean(inherited.base),
    note: details.join('；'),
  };
}

/**
 * 把已经拼好的历史对话再按总预算收敛（start() 在知道本轮 prompt 与材料段
 * 长度后用）：整轮整轮地丢最旧的轮次，绝不改变「最新轮在最后」的顺序。
 * 固定约束前缀与锁定轮次优先保留，并在省略说明里交代。
 */
export function trimThreadTranscript(history, maxChars) {
  const text = String(history || '').trim();
  const total = Number(maxChars);
  if (!Number.isFinite(total) || total <= 0 || !text) return '';
  if (text.length <= total) return text;
  if (total < 80) return '';
  const marks = [];
  const pattern = /^### 第 (\d+) 轮 · 用户$/gm;
  let match;
  while ((match = pattern.exec(text))) marks.push({ index: match.index, turn: Number(match[1]) });
  const groups = marks.map((mark, index) => {
    const raw = text
      .slice(mark.index, index + 1 < marks.length ? marks[index + 1].index : text.length)
      .trimEnd();
    return {
      turn: mark.turn,
      text: raw,
      locked: /^### 第 \d+ 轮 · 用户\n【已锁定】/.test(raw),
    };
  });
  if (!groups.length) {
    return summarizeText(text, {
      limit: total,
      head: Math.floor(total * 0.35),
      reason: '受单条指令长度上限限制',
    }).text;
  }
  const prefixRaw = text.slice(0, marks[0].index).trimEnd();
  const prior = /（更早的 (\d+) 轮对话因长度限制已省略[^）]*）/.exec(prefixRaw);
  const priorOmitted = prior ? Number(prior[1]) : 0;
  let pinsText = prior ? prefixRaw.replace(prior[0], '').trim() : prefixRaw;
  const pinsCap = Math.max(40, Math.floor(total * 0.4));
  if (pinsText.length > pinsCap) {
    pinsText = summarizeText(pinsText, {
      limit: pinsCap,
      head: Math.floor(pinsCap * 0.65),
      reason: '受单条指令长度上限限制',
    }).text;
  }
  const selected = new Set();
  const compose = () => {
    const kept = groups
      .filter((_group, index) => selected.has(index))
      .map((group) => group.text)
      .join('\n\n');
    const keptLocks = groups
      .filter((group, index) => group.locked && selected.has(index))
      .map((group) => group.turn);
    const droppedLocks = groups
      .filter((group, index) => group.locked && !selected.has(index))
      .map((group) => group.turn);
    const omittedCount = groups.length - selected.size + priorOmitted;
    const note = omittedCount > 0 ? noteOf(omittedCount, keptLocks, droppedLocks) : '';
    const prefixParts = [pinsText, note].filter(Boolean);
    const prefix = prefixParts.length
      ? `${prefixParts.join(prefixParts[0] === pinsText && pinsText ? '\n\n' : '')}`
      : '';
    return [prefix, kept].filter(Boolean).join(prefix.length && kept ? '\n\n' : '');
  };
  const trySelect = (index, { compress = false } = {}) => {
    selected.add(index);
    if (compose().length <= total) return true;
    selected.delete(index);
    if (compress) {
      const original = groups[index];
      const room = Math.max(160, total - 24 - pinsText.length);
      const cut = summarizeText(original.text, {
        limit: room,
        head: Math.floor(room * 0.35),
        reason: '受单条指令长度上限限制',
      });
      groups[index] = { ...original, text: cut.text, compressed: true };
      selected.add(index);
      if (compose().length <= total) return true;
      selected.delete(index);
      groups[index] = original;
    }
    return false;
  };
  // 先保锁定轮次（按原顺序）；预算不够时尝试摘要压缩。
  for (let index = 0; index < groups.length; index += 1) {
    if (!groups[index].locked) continue;
    if (selected.has(index)) continue;
    trySelect(index, { compress: true });
  }
  // 再从最新轮往前装非锁定轮次。
  let newestTried = false;
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    if (selected.has(index)) continue;
    const isNewestAvailable = !newestTried;
    newestTried = true;
    if (trySelect(index, { compress: isNewestAvailable && selected.size === 0 })) continue;
    break;
  }
  while (selected.size) {
    const composed = compose();
    if (composed.length <= total) return composed;
    const ordered = [...selected].sort((a, b) => a - b);
    const drop = ordered.find((index) => !groups[index].locked) ?? ordered[0];
    selected.delete(drop);
  }
  return '';
}

/**
 * 把历史对话与本轮用户消息拼成实际发给 Harness 的指令。
 *
 * 顺序按聊天习惯：历史在前、本轮在最后；同时把「这是延续」写在最前面，
 * 避免模型看到一大段历史后仍把它当新话题从头回答。
 */
export function composeThreadPrompt(history, prompt, turn = 2) {
  const prior = String(history || '').trim();
  if (!prior) return prompt;
  const current = Number.isInteger(turn) && turn > 1 ? turn : 2;
  return [
    `## 同一话题的历史对话（前 ${current - 1} 轮）`,
    '这是同一话题的延续：请结合下面的历史继续回应，不要当成新话题重新开始；如果本轮要求与历史结论冲突，以本轮为准。',
    '',
    prior,
    '',
    `## 本轮用户消息（第 ${current} 轮）`,
    prompt,
  ].join('\n');
}
