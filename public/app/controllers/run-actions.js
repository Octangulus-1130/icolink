/* icolink · 运行级动作（P-302 / P-303 / P-301）
   续跑、分支与「存为模板」：三件事都从当前运行出发，但都不属于运行流本身。

   边界：新运行真正开始跟随后续事件的部分在运行流控制器里，这里只通过
   `followRun(id)` 交出去；调用方不关心它是 SSE 还是轮询。 */

import { t } from '../../i18n.js';
import { resumeSummaryText } from '../format.js';
import { createActionRunner } from '../action-runner.js';
import { openSheet } from '../dom.js';

export function createRunActionsController(ctx) {
  // 私有在途标志（C-05）：续跑方案请求与存模板在返回前不重复发起。
  const local = {
    ...ctx,
    runAction: createActionRunner(ctx),
    resumeOpening: false,
    templateSaving: false,
  };
  return {
    openResume: () => openResume(local),
    openBranch: () => openBranch(local),
    bind: () => bind(local, local.runAction),
  };
}

async function openResume(ctx) {
  const { request, state, ui, notify, errorText, showSheet } = ctx;
  const run = state.run;
  if (!run || ctx.resumeOpening) return;
  const runId = run.id;
  ctx.resumeOpening = true;
  if (ui.resumeBtn) {
    ui.resumeBtn.disabled = true;
    ui.resumeBtn.setAttribute('aria-busy', 'true');
  }
  try {
    const data = await request(`/api/runs/${encodeURIComponent(runId)}/resume-plan`);
    // 在途期间用户可能已经翻到别的运行：旧方案不能再弹框，更不能把
    // resumeId 指回旧运行——否则一点确认续跑的就是已经离开的那一条（A-02）。
    if (state.run?.id !== runId) return;
    const plan = data?.plan;
    // 不可行时直接把原因说出来：这里再弹一个框只会多一次点击。
    if (!plan || !plan.ok) {
      notify(resumeSummaryText(plan) || t('这次运行无法续跑'));
      return;
    }
    state.resumeId = runId;
    ui.resumeSummary.textContent = resumeSummaryText(plan);
    showSheet(ui.resumeDialog);
  } catch (error) {
    notify(errorText(error), 'error');
  } finally {
    ctx.resumeOpening = false;
    if (ui.resumeBtn) {
      ui.resumeBtn.disabled = false;
      ui.resumeBtn.removeAttribute('aria-busy');
    }
  }
}

async function doResume(ctx) {
  const { request, state, ui, notify, errorText, hideSheet, followRun, adoptLiveRun } = ctx;
  const id = state.resumeId;
  if (!id) return;
  ui.resumeGo.disabled = true;
  try {
    const data = await request(`/api/runs/${encodeURIComponent(id)}/resume`, {
      method: 'POST',
      body: {},
      timeout: 120_000,
    });
    hideSheet(ui.resumeDialog);
    if (data?.run) {
      // 新运行已经在服务端跑起来了：立刻认领，否则停止按钮不出现、发送按钮还亮着（R2-01）。
      adoptLiveRun?.(data.run.id, data.run);
      followRun(data.run.id);
      notify(t('已开始续跑'));
    }
  } catch (error) {
    notify(errorText(error), 'error');
  } finally {
    ui.resumeGo.disabled = false;
  }
}

function openBranch(ctx) {
  const { state, ui, showSheet } = ctx;
  const run = state.run;
  if (!run) return;
  ui.branchPrompt.value = run.prompt || '';
  ui.branchMode.value = '';
  showSheet(ui.branchDialog);
  // 打开就落在要改的地方：默认焦点跑到关闭按钮上，键盘用户得先 Tab 一圈。
  ui.branchPrompt.focus();
  ui.branchPrompt.setSelectionRange(ui.branchPrompt.value.length, ui.branchPrompt.value.length);
}

async function doBranch(ctx) {
  const { request, state, ui, notify, errorText, hideSheet, followRun, adoptLiveRun } = ctx;
  const run = state.run;
  if (!run) return;
  ui.branchGo.disabled = true;
  try {
    const data = await request(`/api/runs/${encodeURIComponent(run.id)}/branch`, {
      method: 'POST',
      body: {
        prompt: ui.branchPrompt.value.trim(),
        mode: ui.branchMode.value,
      },
      timeout: 120_000,
    });
    hideSheet(ui.branchDialog);
    if (data?.run) {
      adoptLiveRun?.(data.run.id, data.run);
      followRun(data.run.id);
      notify(t('已创建分支'));
    }
  } catch (error) {
    notify(errorText(error), 'error');
  } finally {
    ui.branchGo.disabled = false;
  }
}

async function saveAsTemplate(ctx) {
  const { request, state, ui, notify, errorText } = ctx;
  if (!state.run || ctx.templateSaving) return;
  const name = String(ui.saveTemplateName.value || '').trim();
  if (!name) {
    notify(t('模板需要一个名字'), 'error');
    return;
  }
  ctx.templateSaving = true;
  if (ui.saveTemplateBtn) {
    ui.saveTemplateBtn.disabled = true;
    ui.saveTemplateBtn.setAttribute('aria-busy', 'true');
  }
  try {
    const data = await request(`/api/runs/${state.run.id}/workflow`, { method: 'POST', body: { name } });
    notify(t('已保存为模板「{name}」，可在顶部「工作流」里打开。', { name: data.workflow.name }));
  } catch (error) {
    notify(errorText(error), 'error');
  } finally {
    ctx.templateSaving = false;
    if (ui.saveTemplateBtn) {
      ui.saveTemplateBtn.disabled = false;
      ui.saveTemplateBtn.removeAttribute('aria-busy');
    }
  }
}

function bind(ctx, runAction) {
  const { state, ui, hideSheet } = ctx;
  ui.resumeBtn?.addEventListener('click', () => {
    runAction(() => openResume(ctx), { label: '打开续跑' });
  });
  ui.resumeGo?.addEventListener('click', () => {
    runAction(() => doResume(ctx), { label: '续跑' });
  });
  ui.resumeCancel?.addEventListener('click', () => hideSheet(ui.resumeDialog));
  ui.closeResume?.addEventListener('click', () => hideSheet(ui.resumeDialog));

  ui.branchBtn?.addEventListener('click', () => openBranch(ctx));
  ui.branchGo?.addEventListener('click', () => {
    runAction(() => doBranch(ctx), { label: '创建分支' });
  });
  ui.branchCancel?.addEventListener('click', () => hideSheet(ui.branchDialog));
  ui.closeBranch?.addEventListener('click', () => hideSheet(ui.branchDialog));

  ui.saveTemplateBtn?.addEventListener('click', () => {
    if (!state.run) return;
    // 默认名字取指令的第一行：用户十有八九会改，但空白输入框更糟。
    const suggestion = String(state.run.prompt || '')
      .trim()
      .split('\n')[0]
      .slice(0, 28);
    ui.saveTemplateName.value = suggestion || t('运行 {id} 的流程', { id: state.run.id });
    ui.saveTemplateDialog.returnValue = '';
    openSheet(ui.saveTemplateDialog);
    ui.saveTemplateName.focus();
    ui.saveTemplateName.select();
  });
  ui.saveTemplateDialog?.addEventListener('close', () => {
    if (ui.saveTemplateDialog.returnValue !== 'ok' || !state.run) return;
    saveAsTemplate(ctx);
  });
}
