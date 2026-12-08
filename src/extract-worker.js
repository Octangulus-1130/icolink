/**
 * 抽取 Worker 的入口。
 *
 * 为什么需要这一层：ZIP/PDF 解析是纯 CPU 的同步代码。一条伪造成 32 MB 的
 * deflate 条目在 `inflate` 期间会把事件循环整个占住——这期间 HTTP 服务不响应
 * 任何请求，连「取消」都送不进来，界面上只有一个转不动的圈。`extract.js` 里
 * 那些预算管的是内存，管不了「占多久 CPU」；时限只能靠线程 + terminate。
 *
 * 协议只做两件事：报阶段、给结果。
 * - 进度发的是**阶段名**（parsing / done），不是百分比：解压进度没法估，
 *   编一个 47% 只会让用户以为卡住了。
 * - 结果分成功与失败。`extractText` 自己已经区分了「抽不出来」（返回 null），
 *   这里的失败分支只接真正意外的情况（内存耗尽之类），如实报回去。
 */

import { parentPort } from 'node:worker_threads';

import { extractText } from './extract.js';

/**
 * 把主线程发来的数据读成 Buffer。
 *
 * 结构化克隆会把 Buffer 变成普通 Uint8Array，`Buffer.isBuffer` 在 Worker 里
 * 为 false，而 `extractText` 的第一行就要求它是 Buffer。断言之前先转一次，
 * 免得「所有文档都抽不出文本」这种最难看懂的症状。
 */
function asBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

parentPort?.on('message', (message) => {
  if (message?.type !== 'extract') return;
  const { id, name } = message;
  try {
    parentPort.postMessage({ type: 'progress', id, phase: 'parsing' });
    const buffer = asBuffer(message.data);
    // 不是 Buffer / 空输入按「抽不出来」处理，而不是报错：这和直接调
    // extractText 的语义保持一致，调用方不需要为两条路径写两套判断。
    const result = buffer && buffer.length ? extractText(buffer, name, { kind: message.kind }) : null;
    parentPort.postMessage({ type: 'progress', id, phase: 'done' });
    parentPort.postMessage({ type: 'result', id, ok: true, result });
  } catch (error) {
    parentPort.postMessage({
      type: 'result',
      id,
      ok: false,
      error: { code: 'extract_failed', message: String(error?.message || error) },
    });
  }
});
