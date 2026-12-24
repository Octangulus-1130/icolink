/* 批次 4 静态回归：上下文管理、全文查看、日志诊断与自动更新的前端接线。 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { STATIC_FILES } from '../src/server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => fs.readFileSync(path.join(ROOT, relative), 'utf8');

test('批次 4 UI 静态：上下文面板、全文查看、日志诊断、自动更新与 OCR 提示接线齐全', () => {
  assert.ok(STATIC_FILES.has('/app/controllers/thread-context.js'));
  assert.ok(STATIC_FILES.has('/output-viewer.js'));
  const html = read('public/index.html');
  for (const needle of [
    'id="thread-context"',
    'id="update-badge"',
    'id="set-auto-check-updates"',
    'id="set-step-output-limit"',
    'id="export-diagnostics"',
    'id="clear-logs"',
    'id="diagnostics-note"',
  ]) {
    assert.ok(html.includes(needle), `index.html 缺少 ${needle}`);
  }
  const thread = read('public/app/controllers/thread-context.js');
  assert.match(thread, /\/api\/runs\/.*\/context/);
  assert.match(thread, /\/api\/runs\/.*\/fork/);
  assert.match(read('public/app/shell.js'), /createThreadContextController/);
  const channels = read('public/app/controllers/channels.js');
  assert.match(channels, /createOutputViewer/);
  assert.match(channels, /查看全文/);
  assert.match(read('public/output-viewer.js'), /\/api\/runs\/.*\/output/);
  assert.match(read('public/output-viewer.js'), /searchParams|x|params\.set/);
  const settings = read('public/app/controllers/settings.js');
  assert.match(settings, /\/api\/update\/status/);
  assert.match(settings, /\/api\/diagnostics/);
  assert.match(settings, /\/api\/logs\/clear/);
  assert.match(read('public/app/controllers/materials.js'), /分块注入/);
  assert.match(read('public/app/controllers/composer.js'), /ocr/);
  assert.match(read('public/app/controllers/composer.js'), /音视频/);
  assert.match(read('desktop/main.js'), /autoUpdateCheck: true/);
});
