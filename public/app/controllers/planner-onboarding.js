/* icolink · G3.2 首次使用引导：空会话主区内的非模态欢迎设置卡（不是弹窗/不挡操作/可跳过）。 */
import { t } from '../../i18n.js';
import { elem } from '../dom.js';
import { harnessDisplayName } from '../format.js';

const API_PRESETS = {
  deepseek: {
    label: 'DeepSeek',
    basePlaceholder: 'https://api.deepseek.com/v1',
    modelPlaceholder: 'deepseek-chat',
  },
  openai: { label: 'OpenAI', basePlaceholder: 'https://api.openai.com/v1', modelPlaceholder: 'gpt-4o-mini' },
  custom: { label: '自定义', basePlaceholder: '例如 https://api.example.com/v1', modelPlaceholder: '模型名' },
};
const HARNESS_ORDER = ['dsh', 'workbuddy', 'opencode', 'claude', 'qwen', 'gemini', 'cursor', 'codex'];

function shouldShow(state) {
  const settings = state.settings || {};
  if (settings.onboarding?.plannerDone !== false) return false;
  const llm = settings.planner?.llm || {};
  if (llm.source === 'api') return false;
  if (typeof llm.harnessId === 'string' && llm.harnessId) return false;
  if (state.secrets?.ICOLINK_PLANNER_API_KEY === true) return false;
  return true;
}

function presetOf(provider) {
  return API_PRESETS[provider] || API_PRESETS.deepseek;
}

function availableHarnesses(state) {
  const list = (Array.isArray(state.harnesses) ? state.harnesses : []).filter(
    (item) => item && item.id && item.detected !== false && item.enabled !== false,
  );
  return [...list].sort((a, b) => {
    const ia = HARNESS_ORDER.indexOf(a.id);
    const ib = HARNESS_ORDER.indexOf(b.id);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });
}

// eslint-disable-next-line max-lines-per-function -- 首次引导卡包含 API/本机/跳过三种内联表单与错误处理，集中一处。
export function createPlannerOnboardingController(ctx) {
  const { state, ui, request, notify, errorText } = ctx;
  let busy = false;
  let activeProvider = '';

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
    } catch (error) {
      if (error?.code !== 'unauthorized') note(errorText(error), 'error');
      setBusy(false);
    }
  }

  function localForm(host) {
    const harnesses = availableHarnesses(state);
    host.replaceChildren();
    const field = elem('label', 'field po-field');
    field.append(elem('span', null, t('选用本机已安装的规划模型')));
    const select = document.createElement('select');
    select.id = 'po-local-harness';
    const auto = new Option(t('自动选择（推荐快速可靠）'), '');
    select.append(auto);
    for (const item of harnesses) {
      select.append(new Option(harnessDisplayName(item.id, harnesses), item.id));
    }
    select.value = '';
    field.append(select);
    host.append(field);
    const actions = elem('div', 'po-actions');
    const save = elem('button', 'btn btn-primary btn-sm', t('保存并开始'));
    save.type = 'button';
    save.id = 'po-local-save';
    save.addEventListener('click', async () => {
      if (busy) return;
      setBusy(true);
      note('');
      try {
        const planner = state.settings?.planner || {};
        const existing = planner.llm && typeof planner.llm === 'object' ? planner.llm : {};
        await patchSettings(
          {
            onboarding: { plannerDone: true },
            planner: {
              ...planner,
              llm: {
                ...existing,
                enabled: 'auto',
                source: 'local',
                harnessId: select.value || '',
                timeoutMs: Number(existing.timeoutMs) || 75_000,
                totalTimeoutMs: Number(existing.totalTimeoutMs) || Number(existing.timeoutMs) || 75_000,
                api: existing.api || { provider: 'deepseek', baseUrl: '', model: '', timeoutMs: 30_000 },
              },
              classifier: planner.classifier || { enabled: true, timeoutMs: 10_000 },
            },
          },
          t('已启用本机模型做规划'),
        );
      } catch (error) {
        if (error?.code !== 'unauthorized') note(errorText(error), 'error');
        setBusy(false);
      }
    });
    actions.append(save);
    host.append(actions);
    if (!harnesses.length) {
      host.append(elem('p', 'field-note', t('暂时没有检测到本机模型，可以先接入 API 或稍后在设置里选择。')));
    }
  }

  function apiForm(host, provider) {
    const preset = presetOf(provider);
    host.replaceChildren();
    const row = elem('div', 'po-grid');
    const baseField = elem('label', 'field po-field');
    baseField.append(elem('span', null, t('Base URL（可选，自定义时必填）')));
    const baseInput = document.createElement('input');
    baseInput.type = 'url';
    baseInput.id = 'po-api-base';
    baseInput.spellcheck = false;
    baseInput.placeholder = preset.basePlaceholder;
    baseInput.value = provider === 'custom' ? '' : preset.basePlaceholder;
    baseField.append(baseInput);
    const modelField = elem('label', 'field po-field');
    modelField.append(elem('span', null, t('模型名')));
    const modelInput = document.createElement('input');
    modelInput.type = 'text';
    modelInput.id = 'po-api-model';
    modelInput.spellcheck = false;
    modelInput.placeholder = preset.modelPlaceholder;
    modelInput.value = provider === 'custom' ? '' : preset.modelPlaceholder;
    modelField.append(modelInput);
    const keyField = elem('label', 'field po-field po-field-full');
    keyField.append(elem('span', null, t('API Key（只写不回显）')));
    const keyInput = document.createElement('input');
    keyInput.type = 'password';
    keyInput.id = 'po-api-key';
    keyInput.autocomplete = 'new-password';
    keyInput.spellcheck = false;
    keyInput.placeholder = t('输入 API Key（保存后不再显示）');
    keyField.append(keyInput);
    row.append(baseField, modelField, keyField);
    host.append(row);
    host.append(elem('p', 'po-hint', t('在对应平台控制台创建 API Key 后粘贴到这里。')));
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
      const body = payload();
      if (!body.model) {
        note(t('请填写模型名。'), 'error');
        modelInput.focus();
        return null;
      }
      if (provider === 'custom' && !body.baseUrl) {
        note(t('自定义 API 需要填写 Base URL。'), 'error');
        baseInput.focus();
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
      if (!data?.ok)
        throw Object.assign(new Error(t(String(data?.message || '连接失败'))), {
          code: 'planner_test_failed',
        });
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
      if (!body.apiKey) {
        note(t('请填写 API Key。'), 'error');
        keyInput.focus();
        return;
      }
      setBusy(true);
      note(t('正在测试连接并保存…'));
      try {
        await runTest(body);
        const planner = state.settings?.planner || {};
        const existing = planner.llm && typeof planner.llm === 'object' ? planner.llm : {};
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
          t('已接入 API 并保存'),
        );
      } catch (error) {
        if (error?.code !== 'unauthorized') {
          note(error?.code === 'planner_test_failed' ? error.message : errorText(error), 'error');
        }
        setBusy(false);
      }
    });
    actions.append(testBtn, saveBtn);
    host.append(actions);
  }

  function render() {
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
    const choices = elem('div', 'po-choices');
    const addChoice = (key, label) => {
      const active = activeProvider === key || (key === 'local' && activeProvider === 'local');
      const btn = elem('button', `btn btn-quiet btn-sm po-choice${active ? ' is-active' : ''}`, label);
      btn.type = 'button';
      btn.dataset.choice = key;
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      btn.addEventListener('click', () => {
        if (key === 'skip') {
          void skip();
          return;
        }
        activeProvider = key;
        render();
        const choice = document.querySelector(`#planner-onboarding .po-choice[data-choice="${key}"]`);
        choice?.classList.add('is-active');
      });
      return btn;
    };
    choices.append(
      addChoice('deepseek', t('接入 DeepSeek')),
      addChoice('openai', t('接入 OpenAI')),
      addChoice('custom', t('自定义 API')),
      addChoice('local', t('先用本机模型')),
      addChoice('skip', t('暂时跳过')),
    );
    card.append(choices);
    const body = elem('div', 'po-body');
    const host = elem('div', 'po-form');
    host.id = 'po-form';
    body.append(host);
    const noteEl = elem('p', 'po-note', '');
    noteEl.id = 'po-note';
    noteEl.setAttribute('role', 'status');
    body.append(noteEl);
    card.append(body);
    if (!activeProvider) {
      host.append(elem('p', 'field-note', t('选择一种方式开始；之后可以在设置里随时修改或重新测试连接。')));
    } else if (activeProvider === 'local') localForm(host);
    else apiForm(host, activeProvider);
    ui.emptyState.replaceChildren(card);
    if (busy) setBusy(true);
  }

  return { render };
}
