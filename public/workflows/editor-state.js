/* icolink · 工作流编辑器的初始状态
   整个编辑器只有这一份 state：画布、事件、面板、运行侧都拿同一个引用，
   不复制缩放、选择或拖动状态。 */

import { readStoredGrid } from './fields.js';

export function createEditorState() {
  const state = {
    ready: false,
    harnesses: [],
    templates: [],
    current: null,
    nodes: [],
    selectedId: '',
    selectedEdge: null,
    dirty: false,
    problems: [],
    status: {},
    run: null,
    runId: '',
    runTimer: 0,
    rerunning: false,
    zoom: 1,
    pan: { x: 24, y: 24 },
    connecting: null,
    // 键盘连线（C04-1）：在端口上按 Enter 进入，选目标节点再按 Enter。
    keyboardConnect: null,
    // 撤销/重做（C04-2）：只存节点与选择，不存运行状态。
    history: [],
    future: [],
    dragging: false,
    // 拖动时的对齐辅助线（U04）：{ x, y } 是世界坐标里的线位置。
    guides: null,
    // 小地图的当前映射：点击时把屏幕坐标换回世界坐标。
    minimap: null,
    // 多选（U04）：Shift 点选；selectedId 仍是主选，属性面板只显示它。
    multi: new Set(),
    // 网格步长（U04 尾项）：吸附与背景点阵共用；只影响拖动落点。
    grid: readStoredGrid(),
  };

  return state;
}
