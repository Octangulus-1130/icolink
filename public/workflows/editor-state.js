/* icolink · 工作流编辑器的初始状态
   整个编辑器只有这一份 state：画布、事件、面板、运行侧都拿同一个引用，
   不复制缩放、选择或拖动状态。 */

import { readStoredGrid } from './fields.js';

export function createEditorState() {
  const state = {
    ready: false,
    harnesses: [],
    projects: [],
    cwd: '',
    templates: [],
    templateFilters: { query: '', domain: '', risk: '', tag: '' },
    exampleFilters: { query: '', category: '', domain: '' },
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
    // 轮询代号：停表 / 换模板 / 重跑都递增，在途的旧快照回来一律丢弃（R2-05/10）。
    pollSeq: 0,
    // 在途锁（R2-04）：保存 / 运行 / 预演各自独立，防止连点重复提交与二次 showModal。
    saving: false,
    runPending: false,
    previewPending: false,
    testPending: false,
    trialPending: false,
    // 删除模板 / 从示例创建也是用户可连点的写操作（A-09）。
    deletingTemplate: false,
    exampleCreating: false,
    // 模板选择序号（R2-10）：连点两个模板时只有最后点的那份响应能落地。
    templateSeq: 0,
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
    // R2：简化模式默认关闭高级节点面板/完整字段，按需展开。
    advanced: false,
  };

  return state;
}
