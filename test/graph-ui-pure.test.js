/**
 * 前端画布/命令面板纯函数（批次 1a）：布局、适配、导航、节点指纹、
 * 命令过滤与键盘移动，不依赖 DOM。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CANVAS_NODE,
  boundsOfNodes,
  buildGraphGroups,
  connectedNodeIds,
  edgePath,
  fitTransform,
  layoutGraphNodes,
  moveSelection,
  nodeSignature,
  nodeStatusTone,
  nextNodeInDirection,
} from '../public/app/graph/model.js';
import {
  PALETTE_ACTIONS,
  PALETTE_MIN_ACTIONS,
  filterActions,
  moveActiveIndex,
  paletteActionById,
  SHORTCUT_HINTS,
} from '../public/app/graph/command-palette.js';

function sampleView() {
  return {
    runId: 'r1',
    nodes: [
      { id: 'a', title: 'A', status: 'COMPLETED', layer: 0, order: 0, position: { x: 60, y: 40 } },
      { id: 'b', title: 'B', status: 'RUNNING', layer: 1, order: 0, position: null },
      { id: 'c', title: 'C', status: 'FAILED', layer: 1, order: 1, position: null },
      { id: 'd', title: 'D', status: 'PENDING', layer: 2, order: 0, position: null },
    ],
    edges: [{ id: 'e1', from: 'a', to: 'b', type: 'dependency' }],
  };
}

test('layoutGraphNodes 给无坐标节点稳定坐标（自上而下分层、同层并排）并计算包围盒', () => {
  const laid = layoutGraphNodes(sampleView());
  const a = laid.find((node) => node.id === 'a');
  const b = laid.find((node) => node.id === 'b');
  const c = laid.find((node) => node.id === 'c');
  const d = laid.find((node) => node.id === 'd');
  assert.deepEqual(a.position, { x: 60, y: 40 });
  assert.ok(b.position.y > a.position.y, '下游节点在源节点下方');
  assert.equal(b.position.y, c.position.y, '同层并行节点同一行');
  assert.ok(c.position.x > b.position.x, '同层并行节点左右并排');
  assert.ok(d.position.y > b.position.y, '下一层继续向下');
  assert.equal(Number.isFinite(b.position.x), true);
  const bounds = boundsOfNodes(laid);
  assert.ok(bounds.minX <= 60);
  assert.ok(bounds.maxX >= c.position.x + CANVAS_NODE.width);
  assert.ok(bounds.height >= CANVAS_NODE.height);
  assert.deepEqual(boundsOfNodes([]), { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 });
});

test('fitTransform 宽度优先且不小于可读缩放；高度超出时顶部对齐可纵向滚动', () => {
  const laid = layoutGraphNodes(sampleView());
  const bounds = boundsOfNodes(laid);
  const fit = fitTransform(bounds, { width: 600, height: 400 });
  assert.ok(fit.zoom >= 0.9 && fit.zoom <= 1.5);
  const centerX = (bounds.minX + bounds.maxX) / 2;
  const centerY = (bounds.minY + bounds.maxY) / 2;
  assert.ok(Math.abs(600 / 2 - (centerX * fit.zoom + fit.panX)) < 1);
  assert.ok(Math.abs(400 / 2 - (centerY * fit.zoom + fit.panY)) < 1);
  const narrow = fitTransform(bounds, { width: 389, height: 780 });
  assert.ok(narrow.zoom >= 0.9, `默认右栏宽度下缩放应可读：${narrow.zoom}`);
  assert.equal(narrow.overflowX, false, '2 个并行节点在默认右栏宽度内无需横向溢出');
  const tall = fitTransform(
    { minX: 0, minY: 0, maxX: 360, maxY: 1400, width: 360, height: 1400 },
    { width: 389, height: 480 },
  );
  assert.equal(tall.overflowY, true, '高度超出视口时允许纵向滚动');
  assert.ok(tall.zoom >= 0.9, '高度超出也不把整图缩到不可读');
  assert.ok(tall.panY < 20, '纵向溢出时初始定位在顶部');
  const single = fitTransform(
    { minX: 0, minY: 0, maxX: 100, maxY: 50, width: 100, height: 50 },
    { width: 600, height: 400 },
  );
  assert.ok(single.zoom <= 1.5);
  assert.deepEqual(fitTransform(bounds, { width: 0, height: 0 }).zoom, 1);
});

test('nodeStatusTone / nodeSignature / edgePath', () => {
  assert.equal(nodeStatusTone('COMPLETED'), 'ok');
  assert.equal(nodeStatusTone('FAILED'), 'failed');
  assert.equal(nodeStatusTone('TIMED_OUT'), 'failed');
  assert.equal(nodeStatusTone('RUNNING'), 'running');
  assert.equal(nodeStatusTone('RETRYING'), 'running');
  assert.equal(nodeStatusTone('CANCELLED'), 'cancelled');
  assert.equal(nodeStatusTone('BLOCKED'), 'blocked');
  assert.equal(nodeStatusTone('SKIPPED'), 'skipped');
  assert.equal(nodeStatusTone('PENDING'), 'queued');
  assert.equal(nodeStatusTone('UNKNOWN'), 'queued');
  const n = sampleView().nodes[0];
  assert.equal(nodeSignature(n), nodeSignature({ ...n }));
  assert.notEqual(nodeSignature(n), nodeSignature({ ...n, status: 'FAILED' }));
  assert.notEqual(nodeSignature(n), nodeSignature({ ...n, needsHuman: true }));
  const path = edgePath({ x: 0, y: 0 }, { x: 300, y: 100 });
  assert.match(path, /^M /);
  assert.ok(path.includes('C'));
  const vertical = edgePath({ x: 0, y: 0 }, { x: 0, y: 112 });
  assert.match(
    vertical,
    new RegExp(`^M ${CANVAS_NODE.width / 2} ${CANVAS_NODE.height} C `),
    '自上而下依赖从源底部连到下游顶部',
  );
});

test('方向键选节点：按几何最近邻移动，边界不越界', () => {
  const view = sampleView();
  const laid = layoutGraphNodes(view);
  const down = nextNodeInDirection(laid, 'a', 'ArrowDown');
  assert.ok(down && down.id !== 'a' && down.position.y > laid[0].position.y);
  const right = nextNodeInDirection(laid, 'a', 'ArrowRight');
  assert.ok(right && right.id === 'c');
  const left = nextNodeInDirection(laid, 'b', 'ArrowLeft');
  assert.equal(left, null, '最左侧继续向左不越界');
  const fromD = nextNodeInDirection(laid, 'd', 'ArrowDown');
  assert.equal(fromD, null, '最底层继续向下不越界');
  const prev = moveSelection(laid, 'b', -1);
  assert.equal(prev.id, 'a');
  const next = moveSelection(laid, 'd', 1);
  assert.equal(next.id, 'a', '列表末尾回到开头');
});

test('组/迭代摘要与聚焦路径纯函数：旧广播/圆桌分组，显式图不分组', () => {
  const broadcast = {
    legacy: true,
    nodes: [
      { id: 'a', parallel: true, status: 'COMPLETED' },
      { id: 'b', parallel: true, status: 'FAILED' },
      { id: 's', kind: 'summary', role: 'synthesizer', status: 'COMPLETED' },
    ],
    edges: [],
  };
  const groups = buildGraphGroups(broadcast);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].kind, 'parallel');
  assert.deepEqual(groups[0].nodes, ['a', 'b']);
  const round = {
    legacy: true,
    nodes: [
      { id: 'r1a', round: 1 },
      { id: 'r1b', round: 1 },
      { id: 'r2a', round: 2 },
      { id: 'sum', kind: 'summary', round: 2 },
    ],
    edges: [],
  };
  const roundGroups = buildGraphGroups(round);
  assert.deepEqual(
    roundGroups.map((g) => g.round),
    [1, 2],
  );
  assert.deepEqual(roundGroups[1].nodes, ['r2a']);
  assert.deepEqual(buildGraphGroups({ legacy: false, nodes: [{ id: 'a', parallel: true, round: 1 }] }), []);
  const edges = [
    { from: 'a', to: 'b' },
    { from: 'b', to: 'c' },
    { from: 'x', to: 'y' },
  ];
  assert.deepEqual([...connectedNodeIds(edges, 'a')].sort(), ['a', 'b', 'c']);
  assert.equal(connectedNodeIds(edges, ''), null);
});

test('命令面板：动作表 ≥10 个、按中文/英文/关键词过滤、按 id 查找', () => {
  assert.ok(PALETTE_ACTIONS.length >= PALETTE_MIN_ACTIONS);
  assert.ok(PALETTE_MIN_ACTIONS >= 10);
  const ids = PALETTE_ACTIONS.map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length, '动作 id 不重复');
  assert.equal(filterActions('').length, PALETTE_ACTIONS.length);
  assert.ok(filterActions('全屏').some((item) => item.id === 'toggle-fullscreen'));
  assert.ok(filterActions('fit').some((item) => item.id === 'fit-canvas'));
  assert.ok(filterActions('失败').some((item) => item.id === 'locate-failed'));
  assert.ok(filterActions('focus input').some((item) => item.id === 'focus-input'));
  assert.equal(filterActions('no-such-action-xyz').length, 0);
  const action = paletteActionById('open-settings');
  assert.ok(action);
  assert.equal(action.id, 'open-settings');
  assert.equal(paletteActionById('nope'), null);
  assert.ok(SHORTCUT_HINTS.some((item) => item.keys.includes('Ctrl/Cmd+K')));
  assert.ok(SHORTCUT_HINTS.some((item) => item.keys.includes('Ctrl/Cmd+Shift+G')));
  assert.ok(SHORTCUT_HINTS.some((item) => item.keys.includes('Ctrl/Cmd+\\')));
});

test('命令面板：键盘上下移动循环，越界安全', () => {
  assert.equal(moveActiveIndex(0, 1, 3), 1);
  assert.equal(moveActiveIndex(2, 1, 3), 0);
  assert.equal(moveActiveIndex(0, -1, 3), 2);
  assert.equal(moveActiveIndex(-1, 1, 3), 0);
  assert.equal(moveActiveIndex(5, 1, 3), 0);
  assert.equal(moveActiveIndex(0, 1, 0), -1);
});

test('B03：显式图按真实 layer 识别并行层分组，且不把存在依赖边的同层节点误判为并行', () => {
  const view = {
    legacy: false,
    nodes: [
      { id: 'p', kind: 'agent', layer: 0 },
      { id: 'a', kind: 'agent', layer: 1 },
      { id: 'b', kind: 'verify', layer: 1 },
      { id: 'c', kind: 'agent', layer: 1 },
      { id: 'j', kind: 'join', layer: 2 },
    ],
    edges: [
      { from: 'p', to: 'a' },
      { from: 'p', to: 'b' },
      { from: 'a', to: 'c' },
    ],
  };
  const groups = buildGraphGroups(view);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].kind, 'parallel-layer');
  assert.equal(groups[0].layer, 1);
  assert.deepEqual(groups[0].parents, ['p']);
  assert.deepEqual(groups[0].nodes, ['a', 'b']);
});
