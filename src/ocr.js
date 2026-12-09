/**
 * 图片 OCR（A-408 的最后一截）。
 *
 * 为什么用外部命令行而不是库：这个项目运行时零依赖，而 OCR 引擎（tesseract）
 * 本身就是个几百 MB 的原生程序——把它塞进 npm 依赖只会让安装变成一场灾难。
 * 所以这里做的是「**适配器**」：本机装了 `tesseract` 就用，没装就如实说没有，
 * 绝不假装认出了字。
 *
 * 三条边界：
 * - 有预算：单张超时、超大小不送、单次运行最多几张；
 * - 失败是状态：超时 / 空结果 / 引擎报错都返回结构化结论，不抛给上传流程；
 * - 语言可配：默认 `eng`，需要中文时用 `ICOLINK_OCR_LANGS=eng+chi_sim`，
 *   但语言包缺不缺是引擎的事——报错原样带回 `reason`，不猜测。
 */

import { spawn } from 'node:child_process';

import { findBinary } from './sandbox/probe.js';

export const OCR_LIMITS = Object.freeze({
  /** 超过这个体积不送 OCR：手机照片动辄 8 MB 以上，先让用户压一下。 */
  maxBytes: 8 * 1024 * 1024,
  /** 单张图片的 OCR 时限。超过就按超时记，不无限等。 */
  timeoutMs: 20_000,
  /** 单次上传批次里最多 OCR 几张：每张都是一次子进程 + 一次模型级耗时。 */
  maxImages: 4,
  /** 写进材料的正文上限（与 materials 的单份预算一致）。 */
  maxChars: 12_000,
});

export const OCR_STATUS = Object.freeze({
  OK: 'ok',
  EMPTY: 'empty',
  TIMEOUT: 'timeout',
  FAILED: 'failed',
  TOO_LARGE: 'too_large',
  UNAVAILABLE: 'unavailable',
});

/**
 * 探测本机有没有可用的 OCR 引擎。
 *
 * @returns {{available: boolean, command: string, backend: string, languages: string, note: string}}
 */
export function detectOcr({
  platform = process.platform,
  pathValue = process.env.PATH || '',
  exists = null,
  languages = process.env.ICOLINK_OCR_LANGS || 'eng',
} = {}) {
  const options = exists ? { platform, pathValue, exists } : { platform, pathValue };
  const command = findBinary('tesseract', options);
  if (command) {
    return {
      available: true,
      command,
      backend: 'tesseract',
      languages,
      note: '',
    };
  }
  return {
    available: false,
    command: '',
    backend: '',
    languages,
    note: '没有找到 tesseract；图片不做 OCR，会按原文件交给支持图片输入的 Harness（'
      + '安装 tesseract 后重试，或设置 ICOLINK_OCR_LANGS 指定语言）',
  };
}

/** 把 tesseract 的 stdout 清洗成正文。多余空行与首尾空白都去掉。 */
function cleanText(raw) {
  return String(raw || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 解析 tesseract 的 TSV 输出，按「块 → 段落 → 行」重排。
 *
 * 为什么不用纯文本模式：纯文本把整张图摊成一行行字，**列与列之间只剩一个空格**，
 * 表格和双栏文档读起来就是一串没有边界的话。TSV 每个词都带坐标，我们可以：
 * - 用 line_num 保行结构；
 * - 用词框间距判断「这是同一行的两个词」还是「两列之间的空隙」——后者写成
 *   两个空格，下游（人或模型）还能看出列边界；
 * - 用 block_num 分段落，空行隔开。
 *
 * 解析不出来时返回空数组，调用方回落到原始文本（旧行为）。
 */
function parseTsvRows(text) {
  const lines = String(text || '').split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) return [];
  const header = lines[0].split('\t');
  const index = {
    level: header.indexOf('level'),
    block: header.indexOf('block_num'),
    par: header.indexOf('par_num'),
    line: header.indexOf('line_num'),
    word: header.indexOf('word_num'),
    left: header.indexOf('left'),
    width: header.indexOf('width'),
    height: header.indexOf('height'),
    text: header.indexOf('text'),
  };
  if (Object.values(index).some((value) => value < 0)) return [];
  const rows = [];
  for (const line of lines.slice(1)) {
    const cells = line.split('\t');
    // level 5 = 词。其余是页/块/段/行层级，文字列是空的。
    if (cells[index.level] !== '5') continue;
    const text = String(cells[index.text] || '').trim();
    if (!text) continue;
    rows.push({
      block: Number(cells[index.block]) || 0,
      par: Number(cells[index.par]) || 0,
      line: Number(cells[index.line]) || 0,
      word: Number(cells[index.word]) || 0,
      left: Number(cells[index.left]) || 0,
      width: Number(cells[index.width]) || 0,
      height: Number(cells[index.height]) || 0,
      text,
    });
  }
  return rows;
}

/** 把词行重排成「块之间空行、行内保留列间距」的正文。 */
function layoutFromRows(rows) {
  if (!rows.length) return '';
  const blocks = new Map();
  for (const row of rows) {
    const key = `${row.block}:${row.par}:${row.line}`;
    if (!blocks.has(key)) blocks.set(key, []);
    blocks.get(key).push(row);
  }
  const out = [];
  let lastBlock = null;
  for (const key of blocks.keys()) {
    const words = blocks.get(key).sort((a, b) => a.word - b.word || a.left - b.left);
    const block = words[0].block;
    if (lastBlock !== null && block !== lastBlock) out.push('');
    lastBlock = block;
    let line = words[0].text;
    for (let index = 1; index < words.length; index += 1) {
      const prev = words[index - 1];
      const current = words[index];
      const gap = current.left - (prev.left + prev.width);
      // 词距超过半个字高，按「列间距」处理：写成两个空格，让边界显形。
      const separator = gap > Math.max(6, prev.height * 0.6) ? '  ' : ' ';
      line += separator + current.text;
    }
    out.push(line);
  }
  return out.join('\n').trim();
}

/**
 * 对一张图片跑 OCR。
 *
 * @param {string} file 图片路径
 * @param {{detection?: object, timeoutMs?: number, maxBytes?: number, spawnImpl?: Function}} options
 * @returns {Promise<{status: string, text: string, chars: number, reason: string, durationMs: number}>}
 */
export async function runOcr(file, {
  detection = null,
  timeoutMs = OCR_LIMITS.timeoutMs,
  maxBytes = OCR_LIMITS.maxBytes,
  spawnImpl = spawn,
} = {}) {
  const engine = detection || detectOcr();
  if (!engine.available) {
    return { status: OCR_STATUS.UNAVAILABLE, text: '', chars: 0, reason: engine.note, durationMs: 0 };
  }
  const started = Date.now();
  return new Promise((resolve) => {
    let child;
    let settled = false;
    let timedOut = false;
    const finish = (status, text, reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        status,
        text,
        chars: text.length,
        reason,
        durationMs: Date.now() - started,
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child?.kill('SIGKILL');
      } catch {
        /* 已经退出 */
      }
      finish(OCR_STATUS.TIMEOUT, '', `OCR 超过 ${Math.round(timeoutMs / 1000)} 秒，已终止`);
    }, timeoutMs);

    try {
      child = spawnImpl(engine.command, [
        file,
        'stdout',
        '-l', engine.languages,
        // PSM 3 = 全自动分页；对单张截图/扫描件最稳。
        '--psm', '3',
        // 要带坐标的 TSV：纯文本会把列边界抹平，表格/双栏就没法读了。
        'tsv',
      ], { windowsHide: true });
    } catch (error) {
      finish(OCR_STATUS.FAILED, '', `无法启动 OCR 引擎：${error?.message || error}`);
      return;
    }

    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < maxBytes) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-2000);
    });
    child.on('error', (error) => {
      finish(OCR_STATUS.FAILED, '', `OCR 引擎出错：${error?.message || error}`);
    });
    child.on('close', (code) => {
      if (timedOut) return;
      if (code !== 0) {
        finish(OCR_STATUS.FAILED, '', `OCR 引擎退出码 ${code}${stderr ? `：${stderr.trim().slice(0, 300)}` : ''}`);
        return;
      }
      // 优先按 TSV 重排；解析不出来（老引擎/被裁剪的输出）就回落到原始文本。
      const rows = parseTsvRows(stdout);
      const laidOut = rows.length ? layoutFromRows(rows) : '';
      const text = (laidOut || cleanText(stdout)).slice(0, OCR_LIMITS.maxChars);
      if (!text) {
        // 认不出字与「图片里确实没有字」在结论上是一回事：没有可信正文。
        finish(OCR_STATUS.EMPTY, '', 'OCR 跑完了，但没有识别出文字（模糊、纯图形或语言包不匹配）');
        return;
      }
      finish(OCR_STATUS.OK, text, '');
    });
  });
}
