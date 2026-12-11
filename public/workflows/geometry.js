/* icolink · 画布几何
   节点端点、连线的贝塞尔路径、拖动时的吸附与对齐辅助线。
   全部是纯函数：输入节点坐标与尺寸，输出坐标；不读 DOM、不碰编辑器状态。

   画布与预览共用同一份算法，避免「画的时候贴一条线、存的时候贴另一条」。 */

/** 节点宽度。与 styles.css 的 .wf-node 宽度保持一致。 */
export const NODE_W = 190;

/** 吸附阈值（像素）：超过这个距离就不强行对齐。 */
const SNAP_THRESHOLD = 6;

/**
 * 出端口位置。条件节点有两个出端口，分别对应「成立 / 不成立」。
 * matches 为 null 表示普通节点（只有一个出端口，取中线）。
 */
export function outPoint(node, height, matches = null) {
  // 与 styles.css 里条件节点两个出端口的偏移保持一致（50% ∓ 16/18px），
  // 否则连线会落在端口旁边几个像素处。
  const y = matches === null ? height / 2 : matches ? height / 2 - 16 : height / 2 + 18;
  return { x: (node.position?.x || 0) + NODE_W + 2, y: (node.position?.y || 0) + y };
}

/** 入端口位置：节点左侧中点。 */
export function inPoint(node, height) {
  return {
    x: node.position?.x || 0,
    y: (node.position?.y || 0) + height / 2,
  };
}

/** 三次贝塞尔：横向控制点随距离增长，但至少留 40px 的缓冲。 */
export function edgePath(a, b) {
  const dx = Math.max(40, Math.abs(b.x - a.x) * 0.45);
  return `M ${a.x} ${a.y} C ${a.x + dx} ${a.y}, ${b.x - dx} ${b.y}, ${b.x} ${b.y}`;
}

/**
 * 拖动落点：先按网格取整，再与其它节点的左/中/右、上/中/下六条参考线比对，
 * 命中阈值内就贴上去，并把命中的那条线回报给调用方画辅助线。
 *
 * others 由调用方提供（[{ x, y, width, height }]），因为只有它知道 DOM 上的
 * 实际高度；本函数只负责算。
 */
export function snapPosition({ position, grid, selfHeight = 64, others = [] }) {
  let x = Math.round(position.x / grid) * grid;
  let y = Math.round(position.y / grid) * grid;
  const guides = { x: null, y: null };
  const axes = [
    {
      values: [x, x + NODE_W / 2, x + NODE_W],
      targets: (box) => [box.x, box.x + box.width / 2, box.x + box.width],
    },
    {
      values: [y, y + selfHeight / 2, y + selfHeight],
      targets: (box) => [box.y, box.y + box.height / 2, box.y + box.height],
    },
  ];
  const best = [null, null];
  for (const box of others) {
    for (let axis = 0; axis < 2; axis += 1) {
      for (const value of axes[axis].values) {
        for (const target of axes[axis].targets(box)) {
          const delta = target - value;
          if (Math.abs(delta) > SNAP_THRESHOLD) continue;
          if (!best[axis] || Math.abs(delta) < Math.abs(best[axis].delta)) {
            best[axis] = { delta, target };
          }
        }
      }
    }
  }
  if (best[0]) {
    x += best[0].delta;
    guides.x = best[0].target;
  }
  if (best[1]) {
    y += best[1].delta;
    guides.y = best[1].target;
  }
  return { position: { x: Math.round(x), y: Math.round(y) }, guides };
}
