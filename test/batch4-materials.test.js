/* P2-3 多模态与大材料边界：分块检索注入、OCR 引擎探测提示、文档转译降级、音视频指引。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  MATERIAL_STATUS,
  assembleMaterials,
  buildMaterialsPrompt,
  splitMaterialChunks,
  summarizeMaterials,
} from '../src/materials.js';
import { classifyAttachment } from '../src/attachments.js';
import { ocrProbeSummary } from '../src/ocr.js';
import { collectDoctor } from '../src/doctor.js';
import { DIRECTION_FORWARD, PROTOCOL_MODEL, analyzeRequest } from '../src/protocols.js';
import { toOpenAIRequest } from '../src/bridge/convert-forward.js';
import { sniffMedia } from '../src/artifacts/metadata.js';
import { Orchestrator } from '../src/orchestrator.js';
import { Store } from '../src/store.js';
import { startServer } from '../src/server.js';

function tempDir(t, prefix = 'icolink-b4-mat-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

test('大材料分块：线性切块有界，相关性片段优先注入，明确列出注入/省略片段', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'handbook.txt');
  const filler = '日常流程说明，与问题无关。\n'.repeat(1400);
  const target = '第十五条 违约金：逾期交付按合同总额每日千分之一计算。\n';
  const other = '附录：办公用品采购流程见内网。\n';
  fs.writeFileSync(file, `${filler}${other}${filler}${target}${filler}`);

  const [material] = assembleMaterials([{ path: file, name: 'handbook.txt', textStatus: 'text' }], {
    cwd: dir,
  });
  assert.equal(material.status, MATERIAL_STATUS.TEXT);
  assert.ok(material.text.length <= 8000);
  assert.ok(material.indexText.length > material.text.length, '大材料应保留有界的分块索引文本');
  const chunks = splitMaterialChunks(material.indexText, { chunkChars: 500, maxChunks: 60 });
  assert.ok(chunks.length > 1 && chunks.length <= 60);
  assert.ok(chunks.every((chunk) => chunk.text.length <= 500));
  assert.deepEqual(
    chunks.map((item) => item.index),
    chunks.map((_, i) => i + 1),
  );
  // 超多块时截到 maxChunks，且不无限增长。
  const bounded = splitMaterialChunks('x'.repeat(5000), { chunkChars: 100, maxChunks: 5 });
  assert.equal(bounded.length, 5);

  const report = { materials: [] };
  const prompt = buildMaterialsPrompt([material], {
    inlineText: true,
    query: '违约金怎么计算',
    maxChars: 12_000,
    report,
  });
  assert.match(prompt, /违约金/);
  assert.match(prompt, /片段/);
  assert.match(prompt, /省略/);
  assert.match(prompt, /M1/);
  assert.ok(prompt.length <= 12_000 + 400, `提示词应有界，实际 ${prompt.length}`);
  const plan = report.materials.find((item) => item.id === 'M1');
  assert.equal(plan.mode, 'chunks');
  assert.ok(plan.chunkCount > 1);
  assert.ok(plan.injected.length >= 1 && plan.injected.length < plan.chunkCount);
  assert.ok(plan.omitted >= 1);
  const summary = summarizeMaterials([
    {
      ...material,
      chunkCount: plan.chunkCount,
      chunkInjected: plan.injected,
      chunkOmitted: plan.omitted,
    },
  ])[0];
  assert.equal(summary.chunkCount, plan.chunkCount);
  assert.deepEqual(summary.chunkInjected, plan.injected);
  assert.equal(summary.chunkOmitted, plan.omitted);
});

test('小材料保持直接注入兼容：未超过预算时仍全文内联，不切成片段', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'small.md');
  fs.writeFileSync(file, '小材料全文：必须原样注入。');
  const [material] = assembleMaterials([{ path: file, name: 'small.md', textStatus: 'text' }], { cwd: dir });
  assert.equal(material.indexText.length, material.text.length);
  const report = { materials: [] };
  const prompt = buildMaterialsPrompt([material], {
    inlineText: true,
    query: '原样注入',
    report,
  });
  assert.match(prompt, /小材料全文：必须原样注入。/);
  assert.equal(prompt.includes('片段'), false);
  assert.equal(report.materials[0].mode, 'inline');
});

test('编排层：大材料按本轮指令选择片段注入，落库摘要带分块信息', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'spec.txt');
  fs.writeFileSync(
    file,
    `${'无关的普通条款。\n'.repeat(1600)}关键条款：缓存必须按 LRU 淘汰，最大 200 条。\n${'更多无关内容。\n'.repeat(800)}`,
  );
  const store = new Store(path.join(dir, 'sessions.json'));
  const harness = { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60_000 };
  const prompts = [];
  const orchestrator = new Orchestrator({
    store,
    config: {
      settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: [dir] },
      findHarness: (id) => (id === 'a' ? harness : null),
      runtimeSecrets: () => ({}),
    },
    board: null,
    execute: async ({ prompt }) => {
      prompts.push(prompt);
      return {
        state: 'COMPLETED',
        reason: 'ok',
        output: '已阅读',
        exitCode: 0,
        durationMs: 1,
        error: '',
        truncated: false,
        stdinMode: true,
      };
    },
  });
  const started = await orchestrator.start({
    prompt: '请按缓存淘汰条款检查实现',
    harnessIds: ['a'],
    mode: 'broadcast',
    synthesize: false,
    cwd: dir,
    materials: [{ path: file, name: 'spec.txt', textStatus: 'text' }],
  });
  for (let i = 0; i < 400; i += 1) {
    const run = store.get(started.id);
    if (run && ['COMPLETED', 'FAILED'].includes(run.state)) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const text = prompts.join('\n');
  assert.match(text, /LRU 淘汰/);
  assert.match(text, /片段/);
  assert.match(text, /省略/);
  const saved = store.get(started.id);
  assert.ok(saved.materials?.[0]?.chunkCount > 1);
  assert.ok(saved.materials[0].chunkInjected.length >= 1);
});

test('OCR 探测摘要与体检项：说明 tesseract 可用性/安装指引，不含本机命令路径', async (t) => {
  const summary = ocrProbeSummary({
    available: false,
    command: 'C:/secret/bin/tesseract',
    backend: 'tesseract',
    languages: 'eng',
    note: '没有找到 tesseract；安装后重试',
  });
  assert.equal(summary.available, false);
  assert.match(summary.note, /tesseract/);
  assert.equal(JSON.stringify(summary).includes('secret'), false);
  const dir = tempDir(t);
  const report = await collectDoctor({
    dataDir: dir,
    writeProbe: false,
    statfs: async () => ({ bavail: 10_000_000, bsize: 4096 }),
  });
  const ocr = report.checks.find((item) => item.id === 'ocr');
  assert.ok(ocr, '体检必须包含 OCR 引擎检查项');
  assert.ok(['ok', 'warn'].includes(ocr.level));
  assert.match(`${ocr.title} ${ocr.detail} ${ocr.hint}`, /tesseract|OCR/i);
});

test('上传响应带 OCR 引擎探测摘要与安装指引（不自动下载安装）', async (t) => {
  const dir = tempDir(t);
  const token = 'upload-ocr-token-0123456789';
  const core = {
    store: { file: path.join(dir, 'sessions.json'), get: () => null, list: () => [] },
    config: {
      settings: { workspaceRoots: [dir] },
      secretsSummary: () => ({}),
      listHarnessesAsync: async () => [],
    },
  };
  const server = await startServer({ core, token, port: 0 });
  t.after(() => server.close());
  const form = new FormData();
  form.append('file', new Blob(['hello ocr probe'], { type: 'text/plain' }), 'note.txt');
  form.append('cwd', dir);
  const res = await fetch(`http://127.0.0.1:${server.port}/api/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  assert.equal(res.status, 201);
  const data = await res.json();
  assert.equal(typeof data.ocr?.available, 'boolean');
  assert.match(String(data.ocr?.note || ''), /tesseract|OCR/i);
  assert.equal(JSON.stringify(data.ocr).includes('C:/'), false, '不暴露本机命令路径');
});

test('音视频上传：识别为音视频并给出先转文本的明确指引', (t) => {
  const mp3 = Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  assert.equal(sniffMedia(mp3, 'meeting.mp3').category, 'audio');
  const mp4 = Buffer.concat([
    Buffer.from([0, 0, 0, 0x18]),
    Buffer.from('ftypisom', 'ascii'),
    Buffer.alloc(12),
  ]);
  assert.equal(sniffMedia(mp4, 'demo.mp4').category, 'video');
  const classified = classifyAttachment(mp3, 'meeting.mp3');
  assert.equal(classified.mediaCategory, 'audio');
  assert.equal(classified.status, 'unsupported');

  const dir = tempDir(t);
  const file = path.join(dir, 'meeting.mp3');
  fs.writeFileSync(file, mp3);
  const [material] = assembleMaterials(
    [{ path: file, name: 'meeting.mp3', textStatus: 'unsupported', mediaCategory: 'audio' }],
    { cwd: dir },
  );
  assert.equal(material.status, MATERIAL_STATUS.UNSUPPORTED);
  assert.match(material.reason, /音视频|转成文本|转写/);
  assert.equal(material.reasonCode, 'material_audio_video_unsupported');
});

test('协议转译：Anthropic document 自动抽取文本并告警，无法降级才明确报错', () => {
  const feature = PROTOCOL_MODEL.directions[DIRECTION_FORWARD].features.find(
    (item) => item.key === 'document',
  );
  assert.notEqual(feature.support, 'unsupported');

  const textDoc = analyzeRequest(DIRECTION_FORWARD, {
    model: 'm',
    max_tokens: 128,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: '总结文档' },
          {
            type: 'document',
            source: { type: 'text', media_type: 'text/plain', data: '合同正文：交付日期 2027-01-01' },
          },
        ],
      },
    ],
  });
  assert.deepEqual(textDoc.fatal, []);
  assert.ok(textDoc.warnings.some((item) => item.code === 'document_degraded_to_text'));

  const base64Doc = analyzeRequest(DIRECTION_FORWARD, {
    model: 'm',
    max_tokens: 128,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'document',
            source: {
              type: 'base64',
              media_type: 'text/plain',
              data: Buffer.from('Base64 文档正文').toString('base64'),
            },
          },
        ],
      },
    ],
  });
  assert.deepEqual(base64Doc.fatal, []);
  assert.ok(base64Doc.warnings.some((item) => item.code === 'document_degraded_to_text'));

  let warned = false;
  const payload = toOpenAIRequest(
    {
      model: 'm',
      max_tokens: 128,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'document',
              source: { type: 'text', media_type: 'text/plain', data: '合同正文：交付日期 2027-01-01' },
            },
          ],
        },
      ],
    },
    {
      warn: () => {
        warned = true;
      },
    },
  );
  const allText = JSON.stringify(payload.messages);
  assert.match(allText, /合同正文/);
  assert.equal(warned, true);

  const bad = analyzeRequest(DIRECTION_FORWARD, {
    model: 'm',
    max_tokens: 128,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'AA' } },
        ],
      },
    ],
  });
  assert.ok(bad.fatal.some((item) => item.code === 'unsupported_document'));
});
