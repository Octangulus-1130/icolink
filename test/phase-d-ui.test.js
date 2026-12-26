import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('阶段 D UI 静态：D1 导出弹窗含 PR 草稿查看/复制/下载与 Git 状态切换，控制器走只读 API', () => {
  const html = read('public/index.html');
  for (const id of [
    'export-pr',
    'export-git-toggle',
    'export-git-info',
    'export-pr-text',
    'export-pr-copy',
    'export-pr-download',
    'export-pr-note',
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `缺少 #${id}`);
  }
  assert.match(html, /data-i18n="PR 摘要草稿"/);
  assert.match(html, /data-i18n="显示 Git 状态"/);
  const ui = read('public/app/ui.js');
  assert.match(ui, /exportPrText/);
  assert.match(ui, /exportGitToggle/);
  const controller = read('public/app/controllers/export.js');
  assert.match(controller, /\/api\/runs\/\$\{encodeURIComponent\(runId\)\}\/pr-draft/);
  assert.match(controller, /draft\?\.git|draft\.git/);
  assert.match(controller, /saveBlob\(/);
  assert.match(controller, /pr-draft-\$\{target\.id\}\.md/);
});

test('阶段 D UI 静态：D3 模板搜索/筛选、示例搜索/分类与历史恢复旧版入口已接线', () => {
  const html = read('public/index.html');
  for (const id of [
    'wf-template-search',
    'wf-template-domain',
    'wf-template-risk',
    'wf-template-tag',
    'wf-example-search',
    'wf-example-category',
    'wf-example-domain',
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), `缺少 #${id}`);
  }
  const dom = read('public/workflows/editor-dom.js');
  for (const key of [
    'templateSearch',
    'templateDomain',
    'templateRisk',
    'templateTag',
    'exampleSearch',
    'exampleCategory',
    'exampleDomain',
  ]) {
    assert.match(dom, new RegExp(`${key}:`), `缺少 DOM 引用 ${key}`);
  }
  const templates = read('public/workflows/templates.js');
  assert.match(templates, /filterWorkflowExamples/);
  assert.match(templates, /bindFilters/);
  assert.match(templates, /matchesTemplateFilters/);
  const history = read('public/workflows/history-panel.js');
  assert.match(history, /\/restore`/);
  assert.match(history, /恢复为新版本/);
  const panel = read('public/workflows/template-panel.js');
  assert.match(panel, /onRestored/);
  assert.match(panel, /current\.tags/);
});
