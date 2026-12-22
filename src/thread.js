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

/** 注入下一轮的对话历史总上限（字符）。超出时从最早的一轮开始省略。 */
export const THREAD_CONTEXT_CHARS = 16_000;

/** 单轮回答进上下文时的上限：完整正文仍留在那一轮的运行记录里。 */
export const TURN_ANSWER_CHARS = 4_000;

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

/**
 * 把此前若干轮压成一段对话记录，供下一轮注入。
 *
 * 从最新的一轮往前装：上限先保证「刚刚说过的话」完整在场；单轮的问题与
 * 回答各自有上限（超长时经 summarizeText 留头留尾并注明出处）。一旦某一轮
 * 装不下就停下，把所有更早的轮次统一计入省略说明——不会跳过最新轮去保留
 * 旧轮，省略说明本身也计入总预算，返回值保证不超过 maxChars。
 */
export function buildThreadTranscript(
  runs,
  { maxChars = THREAD_CONTEXT_CHARS, perTurn = TURN_ANSWER_CHARS } = {},
) {
  const list = sortTurns(runs);
  if (!list.length) return '';
  const total =
    Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Number(maxChars) : THREAD_CONTEXT_CHARS;
  const answerLimit = Math.max(200, Math.min(Number(perTurn) || TURN_ANSWER_CHARS, Math.floor(total * 0.45)));
  const promptLimit = Math.max(100, Math.min(2_000, Math.floor(total * 0.2)));
  const blocks = [];
  let used = 0;
  let skipped = 0;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const run = list[index];
    const turn = turnOf(run, index + 1);
    const prompt = String(run.prompt || '').trim();
    const { text } = answerOfRun(run);
    const refLabel = redactBoundedText(String(run.id || ''), 80);
    const promptText = prompt
      ? redactBoundedText(
          summarizeText(prompt, {
            limit: promptLimit,
            head: Math.floor(promptLimit * 0.65),
            ref: `运行记录 ${refLabel}`,
            reason: '同一话题历史对话',
          }).text,
          promptLimit,
        )
      : '（无指令）';
    const lines = [`### 第 ${turn} 轮 · 用户`, promptText, '', `### 第 ${turn} 轮 · 协作结果`];
    if (text) {
      lines.push(
        redactBoundedText(
          summarizeText(text, {
            limit: answerLimit,
            head: Math.floor(answerLimit * 0.65),
            ref: `运行记录 ${refLabel}`,
            reason: '同一话题历史对话',
          }).text,
          answerLimit,
        ),
      );
    } else {
      lines.push('（这一轮没有留下有效回答）');
    }
    const block = lines.join('\n');
    const candidate = used + (blocks.length ? 2 : 0) + block.length;
    if (candidate > total) {
      skipped = index + 1;
      break;
    }
    blocks.unshift(block);
    used = candidate;
  }
  // 省略说明也要算进上限：加上去超过预算时继续丢最旧的已保留轮次并计入省略。
  while (blocks.length) {
    const head = skipped ? `（更早的 ${skipped} 轮对话因长度限制已省略）\n\n` : '';
    const body = blocks.join('\n\n');
    if (head.length + body.length <= total) return head + body;
    blocks.shift();
    skipped += 1;
  }
  return '';
}

/**
 * 把已经拼好的历史对话再按总预算收敛（start() 在知道本轮 prompt 与材料段
 * 长度后用）：整轮整轮地丢最旧的轮次，绝不改变「最新轮在最后」的顺序。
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
  const groups = marks.map((mark, index) => ({
    turn: mark.turn,
    text: text.slice(mark.index, index + 1 < marks.length ? marks[index + 1].index : text.length).trimEnd(),
  }));
  const prior = /^（更早的 (\d+) 轮对话因长度限制已省略）/.exec(text);
  let omitted = prior ? Number(prior[1]) : 0;
  if (!groups.length) {
    return summarizeText(text, {
      limit: total,
      head: Math.floor(total * 0.35),
      reason: '受单条指令长度上限限制',
    }).text;
  }
  let startIdx = groups.length;
  let used = 0;
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const add = groups[index].text.length + (startIdx < groups.length ? 2 : 0);
    if (used + add > total) {
      if (startIdx === groups.length) {
        // 最新一轮本身就超长：压缩它，保住「刚刚说过的话」。
        const room = Math.max(160, total - 24);
        const cut = summarizeText(groups[index].text, {
          limit: room,
          head: Math.floor(room * 0.35),
          reason: '受单条指令长度上限限制',
        });
        groups[index] = { ...groups[index], text: cut.text };
        startIdx = index;
        used = cut.text.length;
        omitted += index;
      } else {
        omitted += index + 1;
      }
      break;
    }
    startIdx = index;
    used += add;
  }
  while (startIdx < groups.length) {
    const head = omitted ? `（更早的 ${omitted} 轮对话因长度限制已省略）\n\n` : '';
    const body = groups
      .slice(startIdx)
      .map((group) => group.text)
      .join('\n\n');
    if (head.length + body.length <= total) return head + body;
    startIdx += 1;
    omitted += 1;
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
