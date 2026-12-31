/* icolink · G5.1 首次使用引导：空会话主区内的非模态欢迎卡。
   初始只有「接入」「再想想」两个选项；点接入在同一张卡里展开精简 API 表单（预设默认收起高级字段）。 */
import { t } from '../../i18n.js';
import { elem } from '../dom.js';

const API_PRESETS = {
  deepseek: {
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    hint: '在 DeepSeek 控制台创建 API Key 后粘贴到这里。',
  },
  openai: {
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    hint: '在 OpenAI 控制台创建 API Key 后粘贴到这里。',
  },
  custom: {
    label: '自定义',
    baseUrl: '',
    model: '',
    hint: '填写兼容 OpenAI 的服务地址和模型名；API Key 只写入本机。',
  },
};
const PROVIDERS = ['deepseek', 'openai', 'custom'];
const SKIP_HINT_KEY = 'icolink.plannerSkipped';

function readSkipFlag() {
  try {
    return window.localStorage.getItem(SKIP_HINT_KEY) === '1';
  } catch {
    return false;
  }
}

function writeSkipFlag(on) {
  try {
    if (on) window.localStorage.setItem(SKIP_HINT_KEY, '1');
    else window.localStorage.removeItem(SKIP_HINT_KEY);
  } catch {
    /* 忽略存储受限 */
  }
}

function plannerConfigured(state) {
  const settings = state.settings || {};
  const llm = settings.planner?.llm || {};
  if (llm.source === 'api') return true;
  if (typeof llm.harnessId === 'string' && llm.harnessId) return true;
  return state.secrets?.ICOLINK_PLANNER_API_KEY === true;
}

function shouldShow(state) {
  const settings = state.settings || {};
  if (settings.onboarding?.plannerDone !== false) return false;
  return !plannerConfigured(state);
}

// eslint-disable-next-line max-lines-per-function -- 首次引导卡包含两选项 + 同卡 API 表单/高级折叠/错误处理，集中一处。
export function createPlannerOnboardingController(ctx) {
  const { state, ui, request, notify, errorText } = ctx;
  let busy = false;
  let mode = 'intro';
  let provider = 'deepseek';
  let advanced = false;
  const forms = {
    deepseek: { base: API_PRESETS.deepseek.baseUrl, model: API_PRESETS.deepseek.model },
    openai: { base: API_PRESETS.openai.baseUrl, model: API_PRESETS.openai.model },
    custom: { base: '', model: '' },
  };
  let keyValue = '';

  function syncHint() {
    const el = document.getElementById('planner-skip-hint');
    if (!el) return;
    // 已通过设置/引导配置好规划模型后，不再保留「暂未接入」提示标记
    if (plannerConfigured(state) && readSkipFlag()) writeSkipFlag(false);
    const empty = ui.window
      ? ui.window.classList.contains('is-empty-session')
      : !state.run && !state.draftPlan;
    const show =
      state.settings?.onboarding?.plannerDone === true &&
      !plannerConfigured(state) &&
      readSkipFlag() &&
      empty;
    // 发送首条消息离开空会话后自然消失，并清掉标记，避免新建空会话时反复出现。
    if (!empty && readSkipFlag()) writeSkipFlag(false);
    el.hidden = !show;
  }

  const goSettings = document.getElementById('planner-skip-go-settings');
  goSettings?.addEventListener('click', () => {
    ctx.openPlannerSettings?.();
  });
  const closeHint = document.getElementById('planner-skip-hint-close');
  closeHint?.addEventListener('click', () => {
    writeSkipFlag(false);
    syncHint();
  });

  function note(text, tone) {
    const el = document.querySelector('#po-note');
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('is-error', tone === 'error');
    el.classList.toggle('is-ok', tone === 'ok');
  }

  function setBusy(next) {
    busy = next;
    for (const btn of document.querySelectorAll(
      '#planner-onboarding button, #planner-onboarding input, #planner-onboarding select',
    )) {
      btn.disabled = next;
    }
  }

  async function patchSettings(body, okMessage) {
    const data = await request('/api/settings', { method: 'PATCH', body });
    if (data?.settings) state.settings = data.settings;
    if (data?.secrets && typeof data.secrets === 'object') state.secrets = data.secrets;
    if (okMessage) notify(okMessage, 'ok');
    ctx.refreshComposer?.();
    render();
  }

  async function skip() {
    if (busy) return;
    setBusy(true);
    try {
      await patchSettings({ onboarding: { plannerDone: true } });
      writeSkipFlag(true);
      ctx.refreshComposer?.();
      render();
    } catch (error) {
      if (error?.code !== 'unauthorized') notify(errorText(error), 'error');
      setBusy(false);
    }
  }

  function renderIntro(card) {
    const actions = elem('div', 'po-actions po-intro-actions');
    const connect = elem('button', 'btn btn-primary', t('接入'));
    connect.type = 'button';
    connect.id = 'po-connect';
    connect.addEventListener('click', () => {
      if (busy) return;
      mode = 'form';
      render();
      document.querySelector('#po-api-key')?.focus();
    });
    const later = elem('button', 'btn btn-quiet', t('再想想'));
    later.type = 'button';
    later.id = 'po-skip';
    later.addEventListener('click', () => {
      void skip();
    });
    actions.append(connect, later);
    card.append(actions);
  }

  // eslint-disable-next-line max-lines-per-function -- API 表单集中处理预设/高级折叠/测试与保存。
  function renderForm(card) {
    const seg = elem('div', 'po-seg');
    seg.id = 'po-provider-group';
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', t('API 服务'));
    const providerButtons = {};
    const baseField = elem('label', 'field po-field po-field-full');
    baseField.id = 'po-api-base-field';
    baseField.append(elem('span', null, t('Base URL（可选，自定义时必填）')));
    const baseInput = document.createElement('input');
    baseInput.type = 'url';
    baseInput.id = 'po-api-base';
    baseInput.spellcheck = false;
    baseInput.placeholder = API_PRESETS[provider].baseUrl || t('例如 https://api.example.com/v1');
    baseInput.value = forms[provider].base;
    baseField.append(baseInput);
    const modelField = elem('label', 'field po-field po-field-full');
    modelField.id = 'po-api-model-field';
    modelField.append(elem('span', null, t('模型名')));
    const modelInput = document.createElement('input');
    modelInput.type = 'text';
    modelInput.id = 'po-api-model';
    modelInput.spellcheck = false;
    modelInput.placeholder = API_PRESETS[provider].model || t('模型名');
    modelInput.value = forms[provider].model;
    modelField.append(modelInput);
    const keyField = elem('label', 'field po-field po-field-full');
    keyField.append(elem('span', null, t('API Key（只写不回显）')));
    const keyInput = document.createElement('input');
    keyInput.type = 'password';
    keyInput.id = 'po-api-key';
    keyInput.autocomplete = 'new-password';
    keyInput.spellcheck = false;
    keyInput.placeholder = t('输入 API Key（保存后不再显示）');
    keyInput.value = keyValue;
    keyField.append(keyInput);
    const hint = elem('p', 'po-hint', t(API_PRESETS[provider].hint));
    hint.id = 'po-api-hint';
    const advancedRow = elem('div', 'po-advanced-row');
    const advancedToggle = elem('button', 'po-advanced-toggle', t('高级'));
    advancedToggle.type = 'button';
    advancedToggle.id = 'po-advanced-toggle';
    advancedToggle.setAttribute('aria-controls', 'po-api-model-field po-api-base-field');
    advancedRow.append(advancedToggle);
    seg.append(
      ...PROVIDERS.map((key) => {
        const btn = elem('button', 'po-provider', t(API_PRESETS[key].label));
        btn.type = 'button';
        btn.dataset.provider = key;
        providerButtons[key] = btn;
        btn.addEventListener('click', () => {
          if (busy || provider === key) return;
          forms[provider].base = String(baseInput.value || '').trim();
          forms[provider].model = String(modelInput.value || '').trim();
          provider = key;
          // 切换服务商（可能换 host）时不沿用刚输入到旧字段的 Key，避免把旧 Key 带到新服务商
          keyValue = '';
          keyInput.value = '';
          baseInput.value = forms[provider].base;
          modelInput.value = forms[provider].model;
          baseInput.placeholder = API_PRESETS[provider].baseUrl || t('例如 https://api.example.com/v1');
          modelInput.placeholder = API_PRESETS[provider].model || t('模型名');
          hint.textContent = t(API_PRESETS[provider].hint);
          note('');
          syncVisibility();
        });
        return btn;
      }),
    );

    function syncVisibility() {
      for (const key of PROVIDERS) {
        const active = key === provider;
        providerButtons[key].classList.toggle('is-active', active);
        providerButtons[key].setAttribute('aria-pressed', active ? 'true' : 'false');
      }
      const isCustom = provider === 'custom';
      advancedRow.hidden = isCustom;
      advancedToggle.setAttribute('aria-expanded', advanced ? 'true' : 'false');
      const showExtras = isCustom || advanced;
      baseField.hidden = !showExtras;
      modelField.hidden = !showExtras;
    }
    advancedToggle.addEventListener('click', () => {
      advanced = !advanced;
      syncVisibility();
    });

    const grid = elem('div', 'po-grid');
    grid.append(seg, advancedRow, modelField, baseField, keyField, hint);
    card.append(grid);

    const actions = elem('div', 'po-actions');
    const testBtn = elem('button', 'btn btn-quiet btn-sm', t('仅测试连接'));
    testBtn.type = 'button';
    testBtn.id = 'po-api-test';
    const saveBtn = elem('button', 'btn btn-primary btn-sm', t('测试并保存'));
    saveBtn.type = 'button';
    saveBtn.id = 'po-api-save';
    const payload = () => ({
      provider,
      baseUrl: String(baseInput.value || '').trim(),
      model: String(modelInput.value || '').trim(),
      apiKey: String(keyInput.value || '').trim(),
    });
    const validate = () => {
      forms[provider].base = String(baseInput.value || '').trim();
      forms[provider].model = String(modelInput.value || '').trim();
      keyValue = String(keyInput.value || '').trim();
      const body = payload();
      if (!body.model) {
        if (modelField.hidden) {
          advanced = true;
          syncVisibility();
        }
        note(t('请填写模型名。'), 'error');
        modelInput.focus();
        return null;
      }
      if (provider === 'custom' && !body.baseUrl) {
        note(t('自定义 API 需要填写 Base URL。'), 'error');
        baseInput.focus();
        return null;
      }
      if (!body.apiKey) {
        note(t('请填写 API Key。'), 'error');
        keyInput.focus();
        return null;
      }
      return body;
    };
    const runTest = async (body) => {
      const data = await request('/api/planner/test', {
        method: 'POST',
        body: {
          provider: body.provider,
          baseUrl: body.baseUrl,
          model: body.model,
          ...(body.apiKey ? { apiKey: body.apiKey } : {}),
          timeoutMs: 20_000,
        },
        timeout: 30_000,
      });
      if (!data?.ok) {
        throw Object.assign(new Error(t(String(data?.message || '连接失败'))), {
          code: 'planner_test_failed',
        });
      }
      return data;
    };
    testBtn.addEventListener('click', async () => {
      if (busy) return;
      const body = validate();
      if (!body) return;
      setBusy(true);
      note(t('正在测试连接…'));
      try {
        const data = await runTest(body);
        note(t('连接成功（{ms} 毫秒）', { ms: Number(data.durationMs) || 0 }), 'ok');
      } catch (error) {
        if (error?.code !== 'unauthorized') {
          note(error?.code === 'planner_test_failed' ? error.message : errorText(error), 'error');
        }
      } finally {
        setBusy(false);
      }
    });
    saveBtn.addEventListener('click', async () => {
      if (busy) return;
      const body = validate();
      if (!body) return;
      setBusy(true);
      note(t('正在测试连接并保存…'));
      try {
        await runTest(body);
        const planner = state.settings?.planner || {};
        const existing = planner.llm && typeof planner.llm === 'object' ? planner.llm : {};
        writeSkipFlag(false);
        await patchSettings(
          {
            onboarding: { plannerDone: true },
            planner: {
              ...planner,
              llm: {
                ...existing,
                enabled: 'auto',
                source: 'api',
                harnessId: typeof existing.harnessId === 'string' ? existing.harnessId : '',
                timeoutMs: Number(existing.timeoutMs) || 75_000,
                totalTimeoutMs: Number(existing.totalTimeoutMs) || Number(existing.timeoutMs) || 75_000,
                api: {
                  provider: body.provider,
                  baseUrl: body.baseUrl,
                  model: body.model,
                  timeoutMs: Number(existing.api?.timeoutMs) || 30_000,
                },
                apiKey: body.apiKey,
              },
              classifier: planner.classifier || { enabled: true, timeoutMs: 10_000 },
            },
          },
          t('已接入规划模型'),
        );
      } catch (error) {
        if (error?.code !== 'unauthorized') {
          note(error?.code === 'planner_test_failed' ? error.message : errorText(error), 'error');
        }
        setBusy(false);
      }
    });
    actions.append(testBtn, saveBtn);
    card.append(actions);
    syncVisibility();
  }

  function render() {
    syncHint();
    if (!ui.emptyState) return;
    if (!shouldShow(state)) {
      ui.emptyState.replaceChildren();
      return;
    }
    const card = elem('section', 'planner-onboarding-card');
    card.id = 'planner-onboarding';
    card.setAttribute('aria-label', t('首次使用设置'));
    const head = elem('div', 'po-head');
    const title = elem('h2', 'po-title', t('让规划更聪明：接入你自己的 AI API？'));
    const sub = elem(
      'p',
      'po-sub',
      t('用来拆解复杂任务和判断任务简单或复杂。API Key 只保存在本机、不回显；暂不接入也可以正常使用。'),
    );
    head.append(title, sub);
    card.append(head);
    if (mode === 'intro') {
      renderIntro(card);
    } else {
      const body = elem('div', 'po-body');
      const host = elem('div', 'po-form');
      host.id = 'po-form';
      body.append(host);
      card.append(body);
      renderForm(host);
      const noteEl = elem('p', 'po-note', '');
      noteEl.id = 'po-note';
      noteEl.setAttribute('role', 'status');
      noteEl.setAttribute('aria-live', 'polite');
      card.append(noteEl);
    }
    ui.emptyState.replaceChildren(card);
    if (busy) setBusy(true);
  }

  return { render };
}
