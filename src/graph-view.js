/**
 * 统一 GraphView 投影入口（批次 1a）。
 *
 * 实现拆在 `src/graph-view/` 三个小文件里（common / project / stream），
 * 这里只负责对外导出，保持调用方只认 `src/graph-view.js`。
 */

export { GRAPH_VIEW_LIMITS } from './graph-view/common.js';
export { buildGraphView, boundGraphView, graphViewBytes, diffGraphViews } from './graph-view/project.js';
export { slimRunForStream, splitChunkText } from './graph-view/stream.js';
