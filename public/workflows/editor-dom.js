/* icolink · 工作流视图的 DOM 引用
   一次性把工作流视图用到的元素查到一张表里；查不到就是 null，由各模块自行兜底。
   这里只读 document，不改状态、不发请求。 */

export function editorDom() {
  const dom = {
    // 工作流现在是主区里的视图，不再是 <dialog>。
    view: document.getElementById('view-workflows'),
    sub: document.getElementById('wf-sub'),
    templates: document.getElementById('wf-templates'),
    sideEmpty: document.getElementById('wf-side-empty'),
    count: document.getElementById('wf-count'),
    add: document.getElementById('wf-add'),
    canvas: document.getElementById('wf-canvas'),
    canvasEmpty: document.getElementById('wf-canvas-empty'),
    world: document.getElementById('wf-world'),
    edges: document.getElementById('wf-edges'),
    nodes: document.getElementById('wf-nodes'),
    minimap: document.getElementById('wf-minimap'),
    minimapSvg: document.getElementById('wf-minimap-svg'),
    search: document.getElementById('wf-search'),
    searchCount: document.getElementById('wf-search-count'),
    grid: document.getElementById('wf-grid'),
    problems: document.getElementById('wf-problems'),
    inspector: document.getElementById('wf-inspector'),
    zoom: document.getElementById('wf-zoom'),
    zoomNote: document.getElementById('wf-zoom-note'),
    runState: document.getElementById('wf-run-state'),
    locate: document.getElementById('wf-locate'),
    rerun: document.getElementById('wf-rerun'),
    save: document.getElementById('wf-save'),
    del: document.getElementById('wf-delete'),
    preview: document.getElementById('wf-preview'),
    previewDialog: document.getElementById('wf-preview-dialog'),
    previewSub: document.getElementById('wf-preview-sub'),
    previewBody: document.getElementById('wf-preview-body'),
    previewNote: document.getElementById('wf-preview-note'),
    previewRun: document.getElementById('wf-preview-run'),
    previewCancel: document.getElementById('wf-preview-cancel'),
    closePreview: document.getElementById('close-wf-preview'),
    run: document.getElementById('wf-run'),
    newBtn: document.getElementById('wf-new'),
    // 示例模板（UI-06）
    examplesBtn: document.getElementById('wf-examples'),
    exampleDialog: document.getElementById('wf-example-dialog'),
    exampleList: document.getElementById('wf-example-list'),
    exampleNote: document.getElementById('wf-example-note'),
    exampleClose: document.getElementById('wf-example-close'),
    close: document.getElementById('wf-close'),
    layout: document.getElementById('wf-layout'),
    zoomIn: document.getElementById('wf-zoom-in'),
    zoomOut: document.getElementById('wf-zoom-out'),
    fit: document.getElementById('wf-fit'),
    fitSelection: document.getElementById('wf-fit-selection'),
    inspectorToggle: document.getElementById('wf-inspector-toggle'),
  };

  return dom;
}
