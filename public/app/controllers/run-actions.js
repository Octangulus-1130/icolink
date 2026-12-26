/* icolink · 运行级动作（P-302 / P-303 / P-301）
   续跑、分支与「存为模板」：三件事都从当前运行出发，但都不属于运行流本身。

   边界：新运行真正开始跟随后续事件的部分在运行流控制器里，这里只通过
   `followRun(id)` 交出去；调用方不关心它是 SSE 还是轮询。 */

import { t } from '../../i18n.js';
import { resumeSummaryText } from '../format.js';
import { createActionRunner } from '../action-runner.js';
import { elem, openSheet } from '../dom.js';

export function createRunActionsController(ctx) {
  // 私有在途标志（C-05）：续跑方案请求与存模板在返回前不重复发起。
  const local = {
    ...ctx,
    runAction: createActionRunner(ctx),
    resumeOpening: false,
    rerunOpening: false,
    templateSaving: false,
  };
  return {
    openResume: () => openResume(local),
    openRerunSteps: () => openRerunSteps(local),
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
  const { request, state, ui, notify, errorText, hideSheet, followRun, adoptLiveRun, loadRun } = ctx;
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
      // 新运行已经在服务端跑起来了：立刻认领并切换到新 run 的舞台，
      // 停止按钮与输出流都绑定到它（P1-2）。
      adoptLiveRun?.(data.run.id, data.run);
      if (loadRun) await loadRun(data.run.id, { force: true });
      else followRun(data.run.id);
      notify(t('已开始续跑'));
    }
  } catch (error) {
    notify(errorText(error), 'error');
  } finally {
    ui.resumeGo.disabled = false;
  }
}

function rerunReasonText(target) {
  const state = String(target?.state || '');
  if (!state) return t('未执行');
  if (target.reason === 'empty_output') return t('无输出');
  if (state === 'CANCELLED') return t('已停止');
  if (state === 'TIMED_OUT') return t('超时');
  if (state === 'FAILED') {
    return target.reason === 'after_incomplete' ? t('依赖前序未完成') : t('失败');
  }
  return t('未完成');
}

async function openRerunSteps(ctx) {
  const { request, state, ui, notify, errorText, showSheet } = ctx;
  const run = state.run;
  if (!run || ctx.rerunOpening) return;
  const runId = run.id;
  ctx.rerunOpening = true;
  if (ui.rerunStepsBtn) {
    ui.rerunStepsBtn.disabled = true;
    ui.rerunStepsBtn.setAttribute('aria-busy', 'true');
  }
  try {
    const data = await request(`/api/runs/${encodeURIComponent(runId)}/step-resume-plan`);
    if (state.run?.id !== runId) return;
    const plan = data?.plan;
    if (!plan || !plan.ok) {
      notify(plan?.detail || t('这次运行没有需要重跑的步骤'));
      return;
    }
    state.stepResumeId = runId;
    ui.rerunStepsSummary.textContent = t('将重跑 {n} 个失败或未完成的参与者，复用 {m} 个已完成参与者', {
      n: plan.targets.length,
      m: (plan.reused || []).length,
    });
    ui.rerunStepsNote.textContent = plan.synthesize?.enabled
      ? t('重跑产生新完成产出后会按原设置重新汇总；取消可随时停止。')
      : t('重跑只追加新尝试并合并到原运行记录；取消可随时停止。');
    const list = document.createDocumentFragment();
    for (const target of plan.targets) {
      const round = Number(target.round) > 1 ? ` · ${t('第 {n} 轮', { n: target.round })}` : '';
      list.append(
        elem('li', 'rerun-target', `${target.name || target.harnessId}${round} · ${rerunReasonText(target)}`),
      );
    }
    ui.rerunStepsList.replaceChildren(list);
    const reused = plan.reused || [];
    ui.rerunStepsReused.textContent = reused.length
      ? t('复用已完成：{names}', { names: reused.map((item) => item.name || item.harnessId).join('、') })
      : '';
    showSheet(ui.rerunStepsDialog);
  } catch (error) {
    notify(errorText(error), 'error');
  } finally {
    ctx.rerunOpening = false;
    if (ui.rerunStepsBtn) {
      ui.rerunStepsBtn.disabled = false;
      ui.rerunStepsBtn.removeAttribute('aria-busy');
    }
  }
}

async function doRerunSteps(ctx) {
  const { request, state, ui, notify, errorText, hideSheet, followRun, adoptLiveRun, loadRun, askConfirm } =
    ctx;
  const id = state.stepResumeId;
  if (!id) return;
  ui.rerunStepsGo.disabled = true;
  try {
    const body = {};
    // 完全访问是单次授权：旧运行带 full 权限时，重跑前必须再显式确认一次。
    if (state.run?.permission?.mode === 'full') {
      const ok = askConfirm
        ? await askConfirm({
            title: t('以完全访问重跑'),
            message: t('这次重跑将沿用完全访问权限。'),
            detail: t(
              'Harness 可以读写工作目录之外的任何文件，等于把这台机器的文件权限交给模型；只对这一次重跑生效。',
            ),
            confirmLabel: t('仍然重跑'),
            danger: true,
          })
        : false;
      if (!ok) return;
      body.acknowledgeFullAccess = true;
    }
    const data = await request(`/api/runs/${encodeURIComponent(id)}/step-resume`, {
      method: 'POST',
      body,
      timeout: 120_000,
    });
    hideSheet(ui.rerunStepsDialog);
    if (data?.run) {
      adoptLiveRun?.(data.run.id, data.run);
      if (loadRun) await loadRun(data.run.id, { force: true });
      else followRun(data.run.id);
      notify(t('已开始重跑未完成步骤'));
    }
  } catch (error) {
    notify(errorText(error), 'error');
  } finally {
    ui.rerunStepsGo.disabled = false;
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
  const { request, state, ui, notify, errorText, hideSheet, followRun, adoptLiveRun, loadRun } = ctx;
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
      if (loadRun) await loadRun(data.run.id, { force: true });
      else followRun(data.run.id);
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

// eslint-disable-next-line complexity -- 事件落盘响应分支（persisted/spill/continued）集中组装提示
async function toggleEventsPersist(ctx) {
  const { request, state, ui, notify, errorText } = ctx;
  const run = state.run;
  if (!run || ui.eventsPersistBtn?.disabled) return;
  const explicit = typeof run.persistEvents === 'boolean' ? run.persistEvents : null;
  const globalOn = state.settings?.events?.persist === 'on';
  const active = explicit === true || (explicit !== false && globalOn);
  const runId = run.id;
  if (ui.eventsPersistBtn) {
    ui.eventsPersistBtn.disabled = true;
    ui.eventsPersistBtn.setAttribute('aria-busy', 'true');
  }
  try {
    const data = await request(`/api/runs/${encodeURIComponent(runId)}/events/persist`, {
      method: 'POST',
      body: { enabled: !active },
    });
    if (data?.run && state.run?.id === runId) ctx.applyRun?.(data.run);
    const spillReason = (code) => {
      if (code === 'write_failed') return t('无法写入事件文件，请检查数据目录是否可写');
      if (code === 'corrupt') return t('已有事件文件损坏或不可读');
      if (code === 'missing') return t('尚未生成事件文件');
      return code ? t('原因：{reason}', { reason: code }) : t('未知原因');
    };
    if (data?.enabled) {
      const persisted = data?.persisted === true;
      const truncated = data?.spill?.truncated === true;
      state.eventsPersistResult = {
        runId,
        enabled: true,
        persisted,
        truncated,
        reason: typeof data?.spill?.reason === 'string' ? data.spill.reason : '',
      };
      if (state.run?.id === runId) ctx.applyRun?.(state.run);
      if (!persisted) {
        notify(
          t('已请求开启本运行事件落盘，但落盘失败：{reason}', {
            reason: spillReason(state.eventsPersistResult.reason),
          }),
          'error',
        );
      } else {
        notify(
          data?.continued === false
            ? t('运行已结束：已回填当前事件窗口，不会继续写入')
            : truncated
              ? t('已开启本运行事件落盘（已达到保留上限，较早事件未保留）')
              : t('已开启本运行事件落盘'),
          truncated ? 'error' : 'info',
        );
      }
    } else {
      state.eventsPersistResult = { runId, enabled: false, persisted: false, truncated: false, reason: '' };
      if (state.run?.id === runId) ctx.applyRun?.(state.run);
      notify(t('已关闭本运行事件落盘（已有事件文件保留）'));
    }
  } catch (error) {
    notify(errorText(error), 'error');
  } finally {
    if (ui.eventsPersistBtn) {
      ui.eventsPersistBtn.disabled = false;
      ui.eventsPersistBtn.removeAttribute('aria-busy');
    }
  }
}

function bind(ctx, runAction) {
  const { state, ui, hideSheet } = ctx;
  ui.resumeBtn?.addEventListener('click', () => {
    runAction(() => openResume(ctx), { label: '打开续跑' });
  });
  ui.eventsPersistBtn?.addEventListener('click', () => {
    runAction(() => toggleEventsPersist(ctx), { label: '切换事件落盘' });
  });
  ui.resumeGo?.addEventListener('click', () => {
    runAction(() => doResume(ctx), { label: '续跑' });
  });
  ui.resumeCancel?.addEventListener('click', () => hideSheet(ui.resumeDialog));
  ui.closeResume?.addEventListener('click', () => hideSheet(ui.resumeDialog));

  ui.rerunStepsBtn?.addEventListener('click', () => {
    runAction(() => openRerunSteps(ctx), { label: '打开重跑失败步骤' });
  });
  ui.rerunStepsGo?.addEventListener('click', () => {
    runAction(() => doRerunSteps(ctx), { label: '重跑失败步骤' });
  });
  ui.rerunStepsCancel?.addEventListener('click', () => hideSheet(ui.rerunStepsDialog));
  ui.closeRerunSteps?.addEventListener('click', () => hideSheet(ui.rerunStepsDialog));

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
