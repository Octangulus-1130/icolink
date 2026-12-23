/* icolink · 工作流工具栏与问题列表
   顶部新增节点按钮、底部问题列表、右侧动作按钮的接线，以及属性面板的
   撤销入栈。状态仍由编辑器实例持有，这里只调用传入的动作。

   迁移说明：函数体从 workflows.js 原样搬来，闭包依赖改成调用时传入的 ctx。 */

import { t } from '../i18n.js';
import { KINDS, KIND_ORDER, autoLayout, createNode, nextNodeId } from '../workflow-model.js';
import { normalizeGrid, GRID_KEY, h } from './fields.js';
import { NODE_W } from './geometry.js';

function renderProblems(ctx) {
  const { dom, state, nodeById, render, focusInspector } = ctx;
  const { centerNode } = ctx.view;
  const problems = state.problems;
  dom.problems.replaceChildren();
  dom.problems.hidden = !problems.length;
  if (!problems.length) return;
  for (const item of problems.slice(0, 8)) {
    const line = h('p');
    if (item.nodeId) {
      const button = h('button', '', t(item.message));
      button.type = 'button';
      button.addEventListener('click', () => {
        state.selectedId = item.nodeId;
        state.selectedEdge = null;
        render();
        const node = nodeById(item.nodeId);
        if (node) {
          centerNode(node);
          // 点错误直接进属性面板：定位到节点后再多一步点击没有意义。
          focusInspector();
        }
      });
      line.append(button);
    } else {
      line.append(h('span', '', item.message));
    }
    dom.problems.append(line);
  }
}

function renderAddButtons(ctx) {
  const { dom, state, pushHistory, render } = ctx;
  // 调色板文案在渲染时取 t()。编辑器是在 boot 设定语言之前构造的，
  // 若在模块初始化时就把按钮拼好，英文界面会一直留着中文节点类型。
  dom.add.replaceChildren();
  for (const kind of KIND_ORDER) {
    const button = h('button', 'btn btn-quiet btn-compact', t(KINDS[kind].label));
    button.type = 'button';
    button.title = t(KINDS[kind].hint);
    button.addEventListener('click', () => {
      const node = createNode(kind);
      node.id = nextNodeId(state.nodes);
      node.title = `${t(KINDS[kind].label)} ${state.nodes.length + 1}`;
      // 新节点放在视口中心附近，避免落在已有节点正下方看不见。
      const rect = dom.canvas.getBoundingClientRect();
      node.position = {
        x: Math.round((rect.width / 2 - state.pan.x) / state.zoom - NODE_W / 2),
        y: Math.round((rect.height / 2 - state.pan.y) / state.zoom - 30) + state.nodes.length * 8,
      };
      pushHistory();
      state.nodes = [...state.nodes, node];
      state.selectedId = node.id;
      state.selectedEdge = null;
      state.dirty = true;
      render();
    });
    dom.add.append(button);
  }
}

function bindToolbar(ctx) {
  const { dom, state, notify, errorText, confirmDiscard, newDraft, save } = ctx;
  const {
    openExamples,
    closeExamples,
    openPreview,
    closePreview,
    runTemplate,
    testTemplate,
    trialTemplate,
    closeTest,
    removeTemplate,
  } = ctx;
  const { locateFailed, rerunSelected, pushHistory, render } = ctx;
  const { fitView, zoomBy, applyGrid } = ctx.view;

  dom.newBtn.addEventListener('click', () => {
    confirmDiscard(t('当前修改还没保存，新建会丢失。'))
      .then((ok) => {
        if (ok) newDraft();
      })
      .catch((error) => notify(errorText(error), 'error'));
  });
  dom.examplesBtn?.addEventListener('click', openExamples);
  dom.exampleClose?.addEventListener('click', closeExamples);
  dom.save.addEventListener('click', () => save());
  dom.preview?.addEventListener('click', () => {
    openPreview().catch((error) => notify(errorText(error), 'error'));
  });
  dom.test?.addEventListener('click', () => {
    testTemplate().catch((error) => notify(errorText(error), 'error'));
  });
  dom.testRun?.addEventListener('click', () => {
    testTemplate().catch((error) => notify(errorText(error), 'error'));
  });
  dom.trial?.addEventListener('click', () => {
    trialTemplate().catch((error) => notify(errorText(error), 'error'));
  });
  dom.testClose?.addEventListener('click', closeTest);
  dom.closeTest?.addEventListener('click', closeTest);
  dom.previewCancel?.addEventListener('click', closePreview);
  dom.closePreview?.addEventListener('click', closePreview);
  dom.previewRun?.addEventListener('click', () => {
    closePreview();
    runTemplate();
  });
  dom.del.addEventListener('click', removeTemplate);
  dom.run.addEventListener('click', runTemplate);
  dom.close?.addEventListener('click', () => ctx.close());
  dom.locate.addEventListener('click', locateFailed);
  dom.rerun.addEventListener('click', rerunSelected);
  dom.layout.addEventListener('click', () => {
    pushHistory();
    state.nodes = autoLayout(state.nodes);
    state.dirty = true;
    render();
    fitView();
  });
  dom.zoomIn.addEventListener('click', () => zoomBy(1.15));
  dom.zoomOut.addEventListener('click', () => zoomBy(1 / 1.15));
  dom.fit.addEventListener('click', () => fitView());
  dom.fitSelection?.addEventListener('click', () => {
    const result = fitView({ target: 'selection' });
    if (!result?.ok && result?.reason === 'no_selection') {
      notify(t('先在画布上选择一个节点，再点「适配选中」。'), 'error');
    }
  });
  // 配置面板可收起：画布在 1080 宽窗口里不再只剩一半；收起后自动适应一次。
  dom.inspectorToggle?.addEventListener('click', () => {
    const nextHidden = !dom.inspector.hidden;
    dom.inspector.hidden = nextHidden;
    dom.view?.classList.toggle('is-inspector-hidden', nextHidden);
    const label = nextHidden ? t('展开配置面板') : t('收起配置面板');
    dom.inspectorToggle.setAttribute('aria-expanded', String(!nextHidden));
    dom.inspectorToggle.setAttribute('aria-label', label);
    dom.inspectorToggle.title = label;
    if (nextHidden && state.nodes.length) {
      window.requestAnimationFrame(() => fitView());
    }
  });
  // 网格步长：背景点阵与吸附一起换档，已经摆好的节点不动。
  dom.grid?.addEventListener('change', () => {
    state.grid = normalizeGrid(dom.grid.value);
    try {
      window.localStorage.setItem(GRID_KEY, String(state.grid));
    } catch {
      // 隐私模式写不进去：本次会话仍然生效。
    }
    applyGrid();
  });
  applyGrid();

  // 属性面板的编辑也要能撤销：聚焦时先压一次栈（一次编辑会话一条）。
  dom.inspector?.addEventListener('focusin', (event) => {
    if (!event.target.matches('input, textarea, select')) return;
    pushHistory();
  });
}

/**
 * @param {object} ctx
 * @param {object} ctx.dom
 * @param {object} ctx.state
 * @param {(message:string, tone?:string)=>void} ctx.notify
 * @param {Function} ctx.confirmDiscard
 * @param {Function} ctx.newDraft
 * @param {Function} ctx.save
 * @param {Function} ctx.openExamples
 * @param {Function} ctx.closeExamples
 * @param {Function} ctx.openPreview
 * @param {Function} ctx.closePreview
 * @param {Function} ctx.runTemplate
 * @param {Function} ctx.testTemplate
 * @param {Function} ctx.trialTemplate
 * @param {Function} ctx.closeTest
 * @param {Function} ctx.removeTemplate
 * @param {Function} ctx.locateFailed
 * @param {Function} ctx.rerunSelected
 * @param {()=>void} ctx.pushHistory
 * @param {()=>void} ctx.render
 * @param {()=>void} ctx.close
 * @param {()=>void} ctx.focusInspector
 * @param {(id:string)=>object|null} ctx.nodeById
 * @param {{centerNode:Function,fitView:Function,zoomBy:Function,applyGrid:Function}} ctx.view
 */
export function createToolbar(ctx) {
  return {
    renderProblems: () => renderProblems(ctx),
    renderAddButtons: () => renderAddButtons(ctx),
    bindToolbar: () => bindToolbar(ctx),
  };
}
