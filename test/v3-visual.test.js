import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

test('B03：v3 视觉层保持冷灰低饱和、无渐变/欢迎大卡，并支持检查器并排与减弱动效', async () => {
  const html = fs.readFileSync('public/index.html', 'utf8');
  const css = fs.readFileSync('public/styles/v3.css', 'utf8');
  assert.ok(html.indexOf('/styles/g5.css') < html.indexOf('/styles/v3.css'), 'v3 必须最后加载');
  const { STATIC_FILES } = await import('../src/server.js');
  assert.equal(STATIC_FILES.has('/styles/v3.css'), true);
  assert.doesNotMatch(css, /(?:linear|radial)-gradient\s*\(/, '不引入渐变/发光底');
  assert.doesNotMatch(css, /\.v3-welcome/, '空会话不画营销欢迎大卡');
  assert.doesNotMatch(css, /--accent:\s*#/, '不覆盖 G5 冷灰低饱和强调令牌');
  assert.match(css, /\.graph-node\.is-selected/);
  assert.match(css, /\.graph-node\[data-status='running'\]/);
  assert.match(css, /#graph-pane\.has-node-inspector \.graph-canvas-host/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
});
