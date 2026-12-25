/* icolink · 共享工作空间面板（P-308）
   任务、文件、成果归属、知识条目与黑板摘要，都是「这一轮留下了什么」。
   实时视图跟着运行走，运行结束后可以冻结成快照；归档单条文件/知识需要
   服务端确认，所以这里只发请求、不先改本地 UI。

   注意：这个控制器管的是「运行的工作空间」对话框；「本次工作目录」
   （workspaceRoots）是设置那一块的对话框，两者不是一回事。 */

import { t } from '../../i18n.js';
import { elem } from '../dom.js';
import { formatBytes } from '../format.js';
import { renderUsageInto } from './budget.js';
import { createActionRunner } from '../action-runner.js';

export function createWorkspaceController(ctx) {
  // 加载序号与冻结在途标志（R2-09）：换运行 / 关闭后旧响应不许再写面板。
  const local = { ...ctx, workspaceSeq: 0, freezePending: false, loadPending: false };
  const runAction = createActionRunner(local);
  return {
    open: () => open(local),
    load: () => load(local),
    render: (data) => render(local, data),
    bind: () => bind(local, runAction),
  };
}

async function open(ctx) {
  const { state, ui, showSheet } = ctx;
  const run = state.run;
  if (!run) return;
  ui.workspaceSub.textContent = run.title || run.id;
  ui.wsStats.textContent = t('正在读取…');
  ui.wsTasks.replaceChildren();
  ui.wsFiles.replaceChildren();
  ui.wsOutputs.replaceChildren();
  ui.wsKnowledge.replaceChildren();
  ui.wsBoard.textContent = '';
  state.workspaceBudgetUsage = null;
  showSheet(ui.sharedWsDialog);
  // 打开面板必须总能发起自己的加载：上一次加载可能还在途（A-07），不能复用它的 pending。
  await load(ctx, { force: true });
}

async function load(ctx, { force = false } = {}) {
  const { request, state, ui, errorText } = ctx;
  const run = state.run;
  if (!run || (ctx.loadPending && !force)) return;
  const runId = run.id;
  const seq = (ctx.workspaceSeq = (ctx.workspaceSeq || 0) + 1);
  const current = () => seq === ctx.workspaceSeq && state.run?.id === runId && ui.sharedWsDialog?.open;
  // 刷新在途禁用（R2-31）：连点「刷新」只发一次，读完后恢复。
  ctx.loadPending = true;
  if (ui.wsRefresh) {
    ui.wsRefresh.disabled = true;
    ui.wsRefresh.setAttribute('aria-busy', 'true');
  }
  try {
    const data = await request(`/api/runs/${encodeURIComponent(runId)}/workspace`);
    // 面板关闭 / 换了一条运行 / 又刷新一次：旧快照直接丢弃（R2-09）。
    if (!current()) return;
    state.workspace = data.workspace;
    if (data.budgetUsage) state.workspaceBudgetUsage = data.budgetUsage;
    render(ctx, data);
  } catch (error) {
    if (!current()) return;
    ui.wsStats.textContent = errorText(error);
  } finally {
    // 被新的打开/刷新请求取代时，旧请求不能提前把忙态放开（A-07）。
    if (seq === ctx.workspaceSeq) {
      ctx.loadPending = false;
      if (ui.wsRefresh) {
        ui.wsRefresh.disabled = false;
        ui.wsRefresh.removeAttribute('aria-busy');
      }
    }
  }
}

function wsItem(children) {
  const item = elem('li', 'ws-item');
  item.append(...children);
  return item;
}

function wsArchiveButton(ctx, kind, id, archived) {
  const { notify, errorText } = ctx;
  const button = elem('button', 'mini', archived ? t('取消归档') : t('归档'));
  button.type = 'button';
  button.addEventListener('click', () => {
    if (button.disabled) return;
    button.disabled = true;
    archive(ctx, kind, id, !archived)
      .catch((error) => notify(errorText(error), 'error'))
      .finally(() => {
        button.disabled = false;
      });
  });
  return button;
}

function render(ctx, { workspace }) {
  if (!workspace) return;
  renderHeader(ctx, workspace);
  renderTasks(ctx, workspace);
  renderFiles(ctx, workspace);
  renderOutputs(ctx, workspace);
  renderKnowledge(ctx, workspace);
  renderBoard(ctx, workspace);
}

function renderHeader(ctx, workspace) {
  const { ui, state, relativeTime } = ctx;
  const stats = workspace.stats || {};
  const taskStats = stats.tasks || {};
  const fileStats = stats.files || {};
  const knowledgeStats = stats.knowledge || {};
  if (ui.wsBudget) renderUsageInto(ui.wsBudget, state.workspaceBudgetUsage, { compact: false });
  ui.workspaceSub.textContent = workspace.frozenAt
    ? t('已冻结 · {time}', { time: relativeTime(workspace.frozenAt) })
    : t('实时视图（运行未结束）');
  ui.wsStats.textContent = t('{done}/{total} 个任务完成 · {files} 个文件 · {knowledge} 条知识', {
    done: taskStats.completed || 0,
    total: taskStats.total || 0,
    files: fileStats.total || 0,
    knowledge: knowledgeStats.total || 0,
  });
  ui.wsFreeze.hidden = Boolean(workspace.frozenAt);
  ui.wsFreeze.disabled = workspace.live === true;
}

function renderTasks(ctx, workspace) {
  const { ui, harnessLabel, runText } = ctx;
  ui.wsTasks.replaceChildren(
    ...(workspace.tasks || []).map((task) =>
      wsItem([
        // 任务状态和运行状态共用一套取值，但界面上要显示中文；直接贴 COMPLETED
        // 只会让用户去猜这个英文单词在协作上下文里是什么意思。
        elem('span', 'tag', task.status ? runText(task.status) : '?'),
        elem('span', 'ws-title', task.title || task.id),
        elem(
          'span',
          'ws-meta',
          [
            task.harnessId ? harnessLabel(task.harnessId) : '',
            task.attempts > 1 ? t('尝试 {n} 次', { n: task.attempts }) : '',
          ]
            .filter(Boolean)
            .join(' · '),
        ),
      ]),
    ),
  );
  if (!workspace.tasks?.length) ui.wsTasks.append(elem('li', 'ws-empty', t('还没有任务记录。')));
}

function renderFiles(ctx, workspace) {
  const { ui, harnessLabel } = ctx;
  ui.wsFiles.replaceChildren(
    ...(workspace.files || []).map((file) =>
      wsItem([
        elem('code', 'ws-path', file.path),
        elem(
          'span',
          'ws-meta',
          [
            formatBytes(file.size),
            file.harnessId ? harnessLabel(file.harnessId) : '',
            file.archived ? t('已归档') : '',
          ]
            .filter(Boolean)
            .join(' · '),
        ),
        wsArchiveButton(ctx, 'files', file.artifactId, file.archived),
      ]),
    ),
  );
  if (!workspace.files?.length) ui.wsFiles.append(elem('li', 'ws-empty', t('还没有登记到文件。')));
}

function renderOutputs(ctx, workspace) {
  const { ui, harnessLabel } = ctx;
  ui.wsOutputs.replaceChildren(
    ...(workspace.outputs || []).map((item) =>
      wsItem([
        elem('span', 'ws-title', item.harnessId ? harnessLabel(item.harnessId) : t('未分配')),
        elem(
          'span',
          'ws-meta',
          t('{tasks} 个任务 · {files} 个文件', {
            tasks: item.taskCount || 0,
            files: item.fileCount || 0,
          }),
        ),
      ]),
    ),
  );
  if (!workspace.outputs?.length) ui.wsOutputs.append(elem('li', 'ws-empty', t('还没有成果归属。')));
}

function renderKnowledge(ctx, workspace) {
  const { ui, harnessLabel } = ctx;
  ui.wsKnowledge.replaceChildren(
    ...(workspace.knowledge || []).map((entry) =>
      wsItem([
        elem('span', 'tag', `${entry.type} / ${entry.stage}`),
        elem('span', 'ws-title', entry.content),
        elem('span', 'ws-meta', entry.sourceHarness ? harnessLabel(entry.sourceHarness) : ''),
        wsArchiveButton(ctx, 'knowledge', entry.id, entry.archived),
      ]),
    ),
  );
  if (!workspace.knowledge?.length)
    ui.wsKnowledge.append(elem('li', 'ws-empty', t('这次运行没有沉淀知识条目。')));
}

function renderBoard(ctx, workspace) {
  const { ui } = ctx;
  ui.wsBoard.textContent = workspace.board?.entries?.length
    ? t('黑板：{n} 条 · {chars} 字', {
        n: workspace.board.entries.length,
        chars: workspace.board.chars || 0,
      })
    : t('这次运行没有黑板记录。');
}

async function freeze(ctx) {
  const { request, state, ui, notify, errorText } = ctx;
  const run = state.run;
  if (!run) return;
  if (ctx.freezePending) return;
  ctx.freezePending = true;
  const runId = run.id;
  if (ui.wsFreeze) ui.wsFreeze.disabled = true;
  try {
    const data = await request(`/api/runs/${encodeURIComponent(runId)}/workspace/freeze`, {
      method: 'POST',
      body: {},
    });
    if (state.run?.id !== runId) return;
    state.workspace = data.workspace;
    if (data.budgetUsage) state.workspaceBudgetUsage = data.budgetUsage;
    render(ctx, data);
    notify(data.created ? t('已冻结快照') : t('这份快照之前已经冻结'));
  } catch (error) {
    notify(errorText(error), 'error');
  } finally {
    ctx.freezePending = false;
    if (ui.wsFreeze && !ui.wsFreeze.hidden) ui.wsFreeze.disabled = state.workspace?.live === true;
  }
}

async function archive(ctx, kind, id, archived) {
  const { request, state } = ctx;
  const run = state.run;
  if (!run) return;
  const runId = run.id;
  const data = await request(`/api/runs/${encodeURIComponent(runId)}/workspace/archive`, {
    method: 'POST',
    body: { kind, id, archived },
  });
  // 期间换了运行就不许把旧运行的工作空间写进当前面板（R2-09）。
  if (state.run?.id !== runId) return;
  state.workspace = data.workspace;
  const renderLocal = () => render(ctx, { workspace: data.workspace, frozen: true });
  if (data.budgetUsage) state.workspaceBudgetUsage = data.budgetUsage;
  renderLocal();
}

function bind(ctx, runAction) {
  const { ui, hideSheet } = ctx;
  ui.workspaceBtn?.addEventListener('click', () => {
    runAction(() => open(ctx), { label: '加载工作空间' });
  });
  ui.wsRefresh?.addEventListener('click', () => {
    runAction(() => load(ctx), { label: '刷新工作空间' });
  });
  ui.wsFreeze?.addEventListener('click', () => {
    runAction(() => freeze(ctx), { label: '冻结工作空间' });
  });
  ui.wsDone?.addEventListener('click', () => hideSheet(ui.sharedWsDialog));
  ui.closeWorkspace?.addEventListener('click', () => hideSheet(ui.sharedWsDialog));
}
