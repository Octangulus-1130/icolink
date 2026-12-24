/* A-408 在编排层的接线：能力筛选、清单注入、记录落库。
 *
 * 三件事必须成立：
 * 1. 带图片却没有「声明过图片输入」的参与者 → 拒绝运行（而不是把图发给读不了的人）；
 * 2. 有能力的参与者 → 提示词里带上材料清单与引用路径；
 * 3. 越界/缺失的材料也进清单，写清原因——不允许静默消失。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { Orchestrator } from '../src/orchestrator.js';
import { Store } from '../src/store.js';
import { MATERIAL_STATUS } from '../src/materials.js';

function tempStore(t) {
  const file = path.join(os.tmpdir(), `icolink-mat-orch-${randomUUID()}.json`);
  t.after(() => {
    try {
      fs.unlinkSync(file);
    } catch {
      /* 可能没落盘 */
    }
    try {
      fs.rmSync(`${file}.runs`, { recursive: true, force: true });
    } catch {
      /* 可能没建 */
    }
  });
  return new Store(file);
}

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-mat-cwd-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

const HARNESS = { id: 'a', name: '甲', monogram: '甲', detected: true, timeoutMs: 60_000 };

function fakeConfig(roots, { imageCapable = false, capabilities = {} } = {}) {
  return {
    settings: { maxConcurrent: 2, defaultTimeoutMs: 60_000, workspaceRoots: roots },
    findHarness: (id) => (id === HARNESS.id ? HARNESS : null),
    runtimeSecrets: () => ({}),
    capabilityProfiles: () => ({
      ...(imageCapable ? { a: { entries: { imageInput: { value: true } } } } : {}),
      ...capabilities,
    }),
  };
}

const OK_STEP = {
  state: 'COMPLETED',
  reason: 'ok',
  output: '好了',
  exitCode: 0,
  durationMs: 3,
  error: '',
  truncated: false,
  stdinMode: true,
};

async function waitRun(store, id) {
  for (let index = 0; index < 400; index += 1) {
    const run = store.get(id);
    if (run && ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(run.state)) return run;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('运行没有在预期时间内结束');
}

test('A-408 带图片但没有参与者声明图片输入：拒绝运行并说清原因', async (t) => {
  const store = tempStore(t);
  const cwd = tempDir(t);
  const png = path.join(cwd, 'shot.png');
  fs.writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig([cwd], { imageCapable: false }),
    board: null,
    execute: async () => OK_STEP,
  });

  await assert.rejects(
    () =>
      orchestrator.start({
        prompt: '看图说话',
        harnessIds: ['a'],
        mode: 'broadcast',
        cwd,
        materials: [
          {
            path: png,
            name: 'shot.png',
            textStatus: 'unsupported',
            mediaCategory: 'image',
            mediaType: 'image/png',
          },
        ],
      }),
    (error) => error.status === 409 && error.code === 'materials_need_vision',
  );
});

test('A-408 有图片输入能力时：清单进提示词，材料清单落库', async (t) => {
  const store = tempStore(t);
  const cwd = tempDir(t);
  const png = path.join(cwd, 'shot.png');
  fs.writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const note = path.join(cwd, 'note.txt');
  fs.writeFileSync(note, '只允许用 Node 20');

  const seen = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig([cwd], { imageCapable: true }),
    board: null,
    execute: async (options) => {
      seen.push(options.prompt);
      return OK_STEP;
    },
  });

  const started = await orchestrator.start({
    prompt: '看图写结论',
    harnessIds: ['a'],
    mode: 'broadcast',
    cwd,
    materials: [
      { path: png, name: 'shot.png', textStatus: 'unsupported', mediaCategory: 'image' },
      { path: note, name: 'note.txt', textStatus: 'text', mediaCategory: 'text' },
    ],
  });
  const run = await waitRun(store, started.id);

  assert.equal(run.state, 'COMPLETED');
  assert.ok(seen.length >= 1);
  const prompt = seen[0];
  assert.match(prompt, /## 输入材料/);
  assert.match(prompt, /shot\.png/);
  assert.match(prompt, /图片不做 OCR/);
  assert.match(prompt, /只允许用 Node 20/, '规划阶段要能看到文本材料的正文');

  assert.ok(Array.isArray(run.materials), '材料清单要落库');
  assert.equal(run.materials.length, 2);
  assert.equal(run.materials[0].status, MATERIAL_STATUS.IMAGE);
  assert.equal(run.materials[1].status, MATERIAL_STATUS.TEXT);
  // 正文不落库：会话文件不该被材料全文撑大。
  assert.equal(JSON.stringify(run.materials).includes('只允许用 Node 20'), false);
});

test('A-408 越界材料不会让运行失败，但必须在清单里写明"未纳入"', async (t) => {
  const store = tempStore(t);
  const cwd = tempDir(t);
  const outsideDir = tempDir(t);
  const outside = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(outside, '不该被读到');

  const seen = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig([cwd]),
    board: null,
    execute: async (options) => {
      seen.push(options.prompt);
      return OK_STEP;
    },
  });

  const started = await orchestrator.start({
    prompt: '读一下材料',
    harnessIds: ['a'],
    mode: 'broadcast',
    cwd,
    materials: [{ path: outside, name: 'secret.txt', textStatus: 'text' }],
  });
  const run = await waitRun(store, started.id);

  assert.equal(run.state, 'COMPLETED', '越界材料被拒，但运行本身照常');
  assert.equal(run.materials[0].status, MATERIAL_STATUS.OUTSIDE);
  assert.match(seen[0], /未纳入|工作目录内/);
  assert.equal(seen[0].includes('不该被读到'), false, '越界文件的正文绝不能进提示词');
});

test('A-408 没有材料时保持旧行为（不注入清单、不落字段）', async (t) => {
  const store = tempStore(t);
  const cwd = tempDir(t);
  const seen = [];
  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig([cwd]),
    board: null,
    execute: async (options) => {
      seen.push(options.prompt);
      return OK_STEP;
    },
  });
  const started = await orchestrator.start({
    prompt: '普通任务',
    harnessIds: ['a'],
    mode: 'broadcast',
    cwd,
  });
  const run = await waitRun(store, started.id);
  assert.equal(run.materials, null);
  assert.equal(seen[0].includes('## 输入材料'), false);
});

test('A-408 单 Agent 运行也会校验引用：不汇总不等于不用对材料负责', async (t) => {
  const store = tempStore(t);
  const cwd = tempDir(t);
  const note = path.join(cwd, 'note.txt');
  fs.writeFileSync(note, '第一行\n第二行：必须用 Node 20\n第三行');

  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig([cwd]),
    board: null,
    // 只有一个参与者 → synthesize 为 false，走的是「没有汇总」的收尾路径。
    execute: async () => ({ ...OK_STEP, output: '结论：必须用 Node 20 [M1:2]' }),
  });

  const started = await orchestrator.start({
    prompt: '读一下材料',
    harnessIds: ['a'],
    mode: 'broadcast',
    cwd,
    materials: [{ path: note, name: 'note.txt', textStatus: 'text' }],
  });
  const run = await waitRun(store, started.id);
  assert.ok(Array.isArray(run.citations), '单 Agent 运行也应有 citations');
  assert.equal(run.citations.length, 1);
  assert.equal(run.citations[0].id, 'M1');
  assert.equal(run.citations[0].valid, true);
  assert.match(run.citations[0].excerpt, /Node 20/);
});

test('A-408 截断过的材料：引用落在注入上限之外时按全文校验', async (t) => {
  const store = tempStore(t);
  const cwd = tempDir(t);
  const note = path.join(cwd, 'long.txt');
  // 2000 行，远超注入时按字符截断的位置（这里用较小的 maxChars 模拟）。
  fs.writeFileSync(note, Array.from({ length: 2000 }, (_, i) => `第 ${i + 1} 行`).join('\n'));

  const orchestrator = new Orchestrator({
    store,
    config: fakeConfig([cwd]),
    board: null,
    execute: async () => ({ ...OK_STEP, output: '见 [M1:1999-2000]' }),
  });

  const started = await orchestrator.start({
    prompt: '读长文',
    harnessIds: ['a'],
    mode: 'broadcast',
    cwd,
    materials: [{ path: note, name: 'long.txt', textStatus: 'text' }],
  });
  const run = await waitRun(store, started.id);
  assert.ok(Array.isArray(run.citations) && run.citations.length === 1);
  assert.equal(run.citations[0].valid, true, run.citations[0].reason);
  assert.match(run.citations[0].excerpt, /第 2000 行/);
});
