import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * C05：前端没有打包器，模块与 DOM 的接线错一条，界面会静默少一块。
 * 这三条静态检查把「拼错的 id」「不存在的导入」挡在运行之前。
 *
 * 扫的是 public 下**所有**模块，不只是 app.js：工作流编辑器与触发器视图
 * 各自持有一批 id（wf-*、trg-*），它们拼错时页面照样能打开，只是那一块
 * 永远不生效——正是最难靠肉眼发现的一类。
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const HTML = read('public/index.html');

/** public 下所有前端模块（递归）：子目录里的模块也要算进来。 */
function moduleFiles(dir = '', prefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(path.join(PUBLIC, dir), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...moduleFiles(path.join(dir, entry.name), rel));
    else if (entry.name.endsWith('.js')) out.push(rel);
  }
  return out;
}

const MODULES = moduleFiles().sort();
const SOURCES = MODULES.map((file) => ({ file, text: read(`public/${file}`) }));

test('C05 UI 静态：index.html 的 id 不重复', () => {
  const ids = [...HTML.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
  const seen = new Set();
  const duplicates = [];
  for (const id of ids) {
    if (seen.has(id)) duplicates.push(id);
    seen.add(id);
  }
  assert.deepEqual(duplicates, [], `重复的 id：${duplicates.join('、')}`);
});

test('C05 UI 静态：前端模块引用的 DOM id 都存在于 index.html', () => {
  assert.ok(MODULES.length >= 10, `只扫到 ${MODULES.length} 个前端模块，扫描器大概坏了`);
  const missing = [];
  let count = 0;
  for (const { file, text } of SOURCES) {
    const ids = new Set([...text.matchAll(/getElementById\('([^']+)'\)/g)].map((match) => match[1]));
    count += ids.size;
    for (const id of ids) {
      if (!HTML.includes(`id="${id}"`)) missing.push(`${file} -> #${id}`);
    }
  }
  assert.ok(count > 100, `只解析到 ${count} 个 id，解析器大概坏了`);
  assert.deepEqual(missing, [], `这些 id 在 index.html 里找不到：\n${missing.join('\n')}`);
});

test('C05 UI 静态：前端模块的相对导入文件都存在', () => {
  const missing = [];
  let count = 0;
  for (const { file, text } of SOURCES) {
    const specs = [...text.matchAll(/^import[^'"]*['"](\.[^'"]+)['"]/gm)].map((match) => match[1]);
    count += specs.length;
    for (const spec of specs) {
      // 相对导入相对「该文件自己的目录」，子目录模块不能用 public 根来解。
      if (!fs.existsSync(path.join(PUBLIC, path.dirname(file), spec))) missing.push(`${file} -> ${spec}`);
    }
  }
  assert.ok(count > 5, `只解析到 ${count} 个导入`);
  assert.deepEqual(missing, [], `导入的文件不存在：\n${missing.join('\n')}`);
});

test('H2 UI 静态：public 下没有空 catch，失败必须有出口', () => {
  // 用户主动操作走 runUiAction（toast），后台刷新走 noteBackgroundError
  // （控制台诊断）。两种都行，唯独不能再出现「吞掉」。
  const hits = [];
  for (const { file, text } of SOURCES) {
    text.split('\n').forEach((line, index) => {
      if (/catch\s*(\([^)]*\))?\s*\{\s*\}|\.catch\(\(\)\s*=>\s*\{\s*\}\)/.test(line)) {
        hits.push(`${file}:${index + 1}`);
      }
    });
  }
  assert.deepEqual(hits, [], `这些空 catch 会把失败吞掉：\n${hits.join('\n')}`);
});

test('A11y UI 静态：装饰 SVG 隐藏、提示区可播报、焦点环对比度足够', () => {
  const svgs = HTML.match(/<svg[^>]*>/g) || [];
  assert.ok(svgs.length >= 60, `只扫到 ${svgs.length} 个 SVG`);
  const unlabeled = svgs.filter((tag) => !tag.includes('aria-hidden="true"') && !tag.includes('role="img"'));
  assert.deepEqual(unlabeled, [], `这些装饰 SVG 没有 aria-hidden：\n${unlabeled.join('\n')}`);

  const noteIds = [
    'settings-note',
    'add-note',
    'hd-note',
    'ws-note',
    'project-hint',
    'share-hint',
    'update-note',
    'material-note',
    'wf-preview-note',
  ];
  for (const id of noteIds) {
    const match = new RegExp('<[a-z][^>]*[ ]id="' + id + '"[^>]*>').exec(HTML);
    assert.ok(match, `找不到提示区 #${id}`);
    const tag = match[0];
    assert.ok(
      tag.includes('aria-live=') || tag.includes('role="alert"'),
      `提示区 #${id} 缺少 live region：${tag}`,
    );
  }
  for (const id of ['add-name', 'hd-command', 'ws-cwd', 'project-name']) {
    const match = new RegExp('<[a-z][^>]*[ ]id="' + id + '"[^>]*>').exec(HTML);
    assert.ok(match && match[0].includes('aria-describedby='), `输入框 #${id} 缺少 aria-describedby`);
  }

  const css = read('public/styles.css');
  const rings = [...css.matchAll(new RegExp('--focus-ring:[ ]*(#[0-9a-fA-F]{6})', 'g'))].map(
    (match) => match[1],
  );
  assert.ok(rings.length >= 3, `--focus-ring 应在浅色与深色主题都定义，实际 ${rings.length} 处`);
  const linear = (channel) => {
    const value = channel / 255;
    return value <= 0.03928 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
  };
  const luminance = (hex) => {
    const value = parseInt(hex.slice(1), 16);
    return (
      0.2126 * linear((value >> 16) & 255) +
      0.7152 * linear((value >> 8) & 255) +
      0.0722 * linear(value & 255)
    );
  };
  const contrast = (a, b) => {
    const first = luminance(a);
    const second = luminance(b);
    return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
  };
  assert.ok(
    rings.some((ring) => contrast(ring, '#ffffff') >= 4.5),
    '浅色焦点环对白底的对比度应不低于 4.5:1',
  );
  assert.ok(
    rings.some((ring) => ['#161619', '#212125', '#26262b'].every((bg) => contrast(ring, bg) >= 4.5)),
    '深色焦点环对三层深色底的对比度应不低于 4.5:1',
  );
  const focusRules = [...css.matchAll(/([^{}]*:focus(?:-visible|-within)?[^{}]*)\{([^{}]*)\}/g)];
  const leaked = focusRules.filter(([, , body]) => body.includes('outline: 2px solid var(--accent'));
  assert.deepEqual(
    leaked.map(([, selector]) => selector.trim()),
    [],
    '焦点规则仍在用 --accent，深色对比余量不足',
  );
});

test('M1 UI 静态：showModal 只允许出现在 app/dom.js 的统一入口（R2-34）', () => {
  const hits = [];
  for (const { file, text } of SOURCES) {
    if (file === 'app/dom.js') continue;
    text.split('\n').forEach((line, index) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
      if (line.includes('.showModal(')) hits.push(`${file}:${index + 1}`);
    });
  }
  assert.deepEqual(hits, [], `绕过集中入口的 showModal 调用：\n${hits.join('\n')}`);
  const dom = read('public/app/dom.js');
  assert.ok(dom.includes('export function openSheet('), 'app/dom.js 应导出 openSheet');
  assert.ok(dom.includes('export function saveBlob('), 'app/dom.js 应导出 saveBlob');
});

test('C07 UI 静态：有跳到主内容入口、视图标题为 h1、静态按钮都有显式 type（C-06 / C-07）', () => {
  const skip = /<a class="skip-link" href="#stage"[^>]*>/.exec(HTML);
  assert.ok(skip, '缺少跳到主内容的 skip link');
  assert.ok(HTML.includes('data-i18n="跳到主内容"'), 'skip link 文案应走 i18n');
  const stage = /<main\b[^>]*id="stage"[^>]*>/.exec(HTML);
  assert.ok(stage && stage[0].includes('tabindex="-1"'), '#stage 应可被程序化聚焦');

  // R5：自动化总览与知识库改为覆在会话上方的低层级抽屉（非 <dialog>），不再有独立整页。
  for (const id of ['view-workflows']) {
    const match = new RegExp('<section\\b[^>]*\\bid="' + id + '"[^>]*>').exec(HTML);
    assert.ok(match && match[0].includes('tabindex="-1"'), '#' + id + ' 应可接住跳过链接焦点');
  }
  for (const id of ['automation-drawer', 'knowledge-drawer']) {
    const match = new RegExp('<aside\\b[^>]*\\bid="' + id + '"[^>]*>').exec(HTML);
    assert.ok(match && match[0].includes('role="dialog"'), '#' + id + ' 应是低层级抽屉（非独立页面）');
  }
  assert.equal(HTML.includes('id="view-triggers"'), false, '旧独立触发器整页已移除');
  assert.equal(
    /<dialog[^>]*id="(?:knowledge|workspace)-dialog"/.test(HTML),
    false,
    '旧知识库/工作目录模态已移除',
  );
  assert.ok(read('public/app/ui.js').includes("skipLink: document.getElementById('skip-link')"));
  const shell = read('public/app/shell.js');
  assert.ok(
    shell.includes("ui.skipLink?.setAttribute('href', '#stage')"),
    '主视图只有会话，跳过链接始终指向 #stage',
  );
  assert.ok(
    shell.includes("const legacyWorkflows = name === 'workflows'") &&
      shell.includes('workbenchController?.openLibrary?.(true)'),
    '旧 workflows 深链应重定向到右侧工作台模板抽屉',
  );
  assert.ok(
    shell.includes("const legacyTriggers = name === 'triggers'") && shell.includes('triggersView?.open()'),
    '旧 triggers 深链应打开自动化总览抽屉而不是独立页',
  );

  for (const id of ['run-title', 'wf-title', 'trg-title']) {
    const match = new RegExp('<h1\\b[^>]*\\bid="' + id + '"').exec(HTML);
    assert.ok(match, '视图标题 #' + id + ' 应为 h1');
  }

  const missingType = [...HTML.matchAll(/<button\b[^>]*>/g)]
    .map((match) => match[0])
    .filter((tag) => !/\btype=/.test(tag));
  assert.deepEqual(missingType, [], '这些静态按钮缺少显式 type：\n' + missingType.join('\n'));
});

test('A11y UI 静态：动态参数弹窗有可访问名、检查器页签有完整键盘语义（A-05 / A-06）', () => {
  const runtime = read('public/workflows/runtime.js');
  assert.ok(runtime.includes("dialog.setAttribute('aria-labelledby', 'wf-param-title')"));
  assert.ok(runtime.includes("title.id = 'wf-param-title'"), '弹窗标题要有对应的 id');
  const inspector = read('public/workflows/inspector.js');
  assert.ok(inspector.includes("tabs.setAttribute('role', 'tablist')"));
  assert.ok(inspector.includes("tabs.addEventListener('keydown'"), '页签应支持方向键');
  assert.ok(inspector.includes("['ArrowLeft', 'ArrowRight', 'Home', 'End']"));
  assert.ok(inspector.includes("body.setAttribute('role', 'tabpanel')"), '页签内容应为 tabpanel');
  assert.ok(inspector.includes('nodeTab.tabIndex = showNode ? 0 : -1'), '页签应使用 roving tabindex');
});
