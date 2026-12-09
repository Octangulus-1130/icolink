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
        // 不要 tesseract 的配置建议，只要正文。
        'quiet',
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
      const text = cleanText(stdout).slice(0, OCR_LIMITS.maxChars);
      if (!text) {
        // 认不出字与「图片里确实没有字」在结论上是一回事：没有可信正文。
        finish(OCR_STATUS.EMPTY, '', 'OCR 跑完了，但没有识别出文字（模糊、纯图形或语言包不匹配）');
        return;
      }
      finish(OCR_STATUS.OK, text, '');
    });
  });
}
