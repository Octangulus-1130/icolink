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

test('layoutGraphNodes 给无坐标节点稳定坐标，boundsOfNodes 计算包围盒', () => {
  const laid = layoutGraphNodes(sampleView());
  const a = laid.find((node) => node.id === 'a');
  const b = laid.find((node) => node.id === 'b');
  const c = laid.find((node) => node.id === 'c');
  assert.deepEqual(a.position, { x: 60, y: 40 });
  assert.ok(b.position.x > a.position.x);
  assert.ok(c.position.y > b.position.y);
  assert.equal(Number.isFinite(b.position.x), true);
  const bounds = boundsOfNodes(laid);
  assert.ok(bounds.minX <= 60);
  assert.ok(bounds.maxX >= b.position.x + CANVAS_NODE.width);
  assert.ok(bounds.height >= CANVAS_NODE.height);
  assert.deepEqual(boundsOfNodes([]), { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 });
});

test('fitTransform 居中并夹紧缩放范围；空图安全', () => {
  const laid = layoutGraphNodes(sampleView());
  const bounds = boundsOfNodes(laid);
  const fit = fitTransform(bounds, { width: 600, height: 400 });
  assert.ok(fit.zoom >= 0.35 && fit.zoom <= 1.5);
  const centerX = (bounds.minX + bounds.maxX) / 2;
  const centerY = (bounds.minY + bounds.maxY) / 2;
  assert.ok(Math.abs(600 / 2 - (centerX * fit.zoom + fit.panX)) < 1);
  assert.ok(Math.abs(400 / 2 - (centerY * fit.zoom + fit.panY)) < 1);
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
});

test('方向键选节点：按几何最近邻移动，边界不越界', () => {
  const view = sampleView();
  const laid = layoutGraphNodes(view);
  const right = nextNodeInDirection(laid, 'a', 'ArrowRight');
  assert.ok(right && right.id !== 'a' && right.position.x >= laid[0].position.x);
  const fromD = nextNodeInDirection(laid, 'd', 'ArrowRight');
  assert.equal(fromD, null);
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
