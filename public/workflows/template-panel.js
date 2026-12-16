/* icolink · 模板设置面板
   没有选中节点时右侧那一片：模板名称、目标、执行默认值与启动参数。
   面板只读写传入的模板对象，保存与「已修改」标记仍由编辑器实例负责。

   迁移说明：函数体从 workflows.js 原样搬来，闭包依赖改成调用时传入的 ctx。 */

import { t } from '../i18n.js';
import { field, h, harnessLabel, numberInput, selectOf, textArea, textInput } from './fields.js';

function appendTemplateBasics(dom, state, markDirty) {
  dom.inspector.append(
    field(
      t('名称'),
      textInput(state.current.name, (value) => {
        state.current.name = value;
        markDirty();
      }),
    ),
  );

  dom.inspector.append(
    field(
      t('说明'),
      textArea(
        state.current.description,
        (value) => {
          state.current.description = value;
          markDirty();
        },
        2,
      ),
    ),
  );

  dom.inspector.append(
    field(
      t('整体目标'),
      textArea(
        state.current.promptTemplate,
        (value) => {
          state.current.promptTemplate = value;
          markDirty();
        },
        3,
      ),
      t('任务说明之外的整体背景，会交给每个执行者对齐方向。'),
    ),
  );
}

function appendDefaultsSection(dom, state, markDirty) {
  /* 执行默认值 */
  const defaults = state.current.defaults || (state.current.defaults = {});
  const section = h('div', 'wf-section');
  section.append(h('h3', '', t('执行默认值')));
  // 有任务图的模板启动时固定按图执行：这条限制写在设置里，别让用户以为
  // 改了默认模式就能生效。
  section.append(h('p', 'wf-hint', t('这个模板有任务图：启动时固定按图执行（lead 模式），默认模式不生效。')));

  const harnessBox = h('div');
  const orderedHarnesses = [...state.harnesses].sort(
    (a, b) => Number(Boolean(b.detected)) - Number(Boolean(a.detected)),
  );
  for (const item of orderedHarnesses) {
    const label = h('label', 'wf-checkline');
    const box = h('input');
    box.type = 'checkbox';
    box.checked = (defaults.harnesses || []).includes(item.id);
    box.addEventListener('change', () => {
      const set = new Set(defaults.harnesses || []);
      if (box.checked) set.add(item.id);
      else set.delete(item.id);
      defaults.harnesses = [...set];
      markDirty();
    });
    label.append(box, h('span', '', harnessLabel(item)));
    harnessBox.append(label);
  }
  section.append(field(t('默认 Harness'), harnessBox, t('模板启动时默认用这些；运行时可以临时改。')));

  const grid = h('div', 'wf-row');
  grid.append(
    field(
      t('轮数'),
      numberInput(
        defaults.rounds ?? 3,
        (value) => {
          defaults.rounds = Math.max(1, Math.min(12, value ?? 3));
          markDirty();
        },
        { min: 1, max: 12 },
      ),
    ),
  );
  grid.append(
    field(
      t('单步超时（秒）'),
      numberInput(
        defaults.timeoutSec ?? 0,
        (value) => {
          defaults.timeoutSec = Math.max(0, Math.min(3600, value ?? 0));
          markDirty();
        },
        { min: 0, max: 3600, step: 10 },
      ),
    ),
  );
  section.append(grid);

  const synth = h('label', 'wf-checkline');
  const synthBox = h('input');
  synthBox.type = 'checkbox';
  synthBox.checked = defaults.synthesize !== false;
  synthBox.addEventListener('change', () => {
    defaults.synthesize = synthBox.checked;
    markDirty();
  });
  synth.append(synthBox, h('span', '', t('结束后汇总')));
  section.append(synth);

  const budgetRow = h('div', 'wf-row');
  budgetRow.append(
    field(
      t('预算用尽时'),
      selectOf(
        [
          { value: 'stop', label: t('停止') },
          { value: 'ask', label: t('等授权') },
          { value: 'degrade', label: t('降级继续') },
        ],
        defaults.budget?.policy || 'stop',
        (value) => {
          defaults.budget = { ...(defaults.budget || { limits: {} }), policy: value };
          markDirty();
        },
      ),
    ),
  );
  const minutes = defaults.budget?.limits?.maxDurationMs
    ? Math.round(defaults.budget.limits.maxDurationMs / 60000)
    : 0;
  budgetRow.append(
    field(
      t('最长运行（分钟）'),
      numberInput(
        minutes,
        (value) => {
          const next = Math.max(0, Math.min(1440, value ?? 0));
          const limits = { ...(defaults.budget?.limits || {}) };
          if (next > 0) limits.maxDurationMs = next * 60000;
          else delete limits.maxDurationMs;
          defaults.budget =
            next > 0 || Object.keys(limits).length || defaults.budget
              ? { policy: defaults.budget?.policy || 'stop', limits }
              : null;
          markDirty();
        },
        { min: 0, max: 1440, step: 5 },
      ),
      t('0 表示用全局设置。'),
    ),
  );
  section.append(budgetRow);
  dom.inspector.append(section);
}

function paramDefaultControl(param, markDirty) {
  if (param.type === 'boolean') {
    return selectOf(
      [
        { value: '', label: '—' },
        { value: 'true', label: 'true' },
        { value: 'false', label: 'false' },
      ],
      param.default === true ? 'true' : param.default === false ? 'false' : '',
      (value) => {
        param.default = value === '' ? null : value === 'true';
        markDirty();
      },
    );
  }
  if (param.type === 'enum') {
    return selectOf(
      [{ value: '', label: '—' }, ...(param.options || []).map((value) => ({ value, label: value }))],
      param.default == null ? '' : String(param.default),
      (value) => {
        param.default = value === '' ? null : value;
        markDirty();
      },
    );
  }
  return textInput(param.default == null ? '' : param.default, (value) => {
    param.default = value === '' ? null : value;
    markDirty();
  });
}

function appendParamRow(tbody, param, index, tools) {
  const { state, markDirty, renderInspector } = tools;
  const row = h('tr');

  const nameCell = h('td');
  nameCell.append(
    textInput(
      param.name,
      (value) => {
        param.name = value;
        if (!param.label) param.label = value;
        markDirty();
      },
      { placeholder: 'target', maxLength: 32 },
    ),
  );
  row.append(nameCell);

  const typeCell = h('td');
  typeCell.append(
    selectOf(
      ['string', 'number', 'boolean', 'enum'].map((value) => ({ value, label: value })),
      param.type || 'string',
      (value) => {
        param.type = value;
        if (value === 'enum' && !(param.options || []).length) param.options = [''];
        param.default = null;
        markDirty();
        renderInspector();
      },
    ),
  );
  row.append(typeCell);

  const requiredCell = h('td');
  const required = h('input');
  required.type = 'checkbox';
  required.checked = param.required === true;
  required.addEventListener('change', () => {
    param.required = required.checked;
    markDirty();
  });
  requiredCell.append(required);
  row.append(requiredCell);

  const defaultCell = h('td');
  defaultCell.append(paramDefaultControl(param, markDirty));
  row.append(defaultCell);

  const actionCell = h('td');
  const remove = h('button', 'wf-param-row-remove', '×');
  remove.type = 'button';
  remove.title = t('删除参数');
  remove.addEventListener('click', () => {
    state.current.params.splice(index, 1);
    markDirty();
    renderInspector();
  });
  actionCell.append(remove);
  row.append(actionCell);
  tbody.append(row);

  if (param.type === 'enum') {
    const optionsRow = h('tr');
    const cell = h('td');
    cell.colSpan = 5;
    const optionsField = field(
      t('可选值（逗号分隔）'),
      textInput((param.options || []).join(','), (value) => {
        param.options = value
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean);
        markDirty();
      }),
    );
    optionsField.style.marginBottom = '4px';
    cell.append(optionsField);
    optionsRow.append(cell);
    tbody.append(optionsRow);
  }
}

function appendParamsSection(dom, state, markDirty, renderInspector) {
  /* 参数 */
  const paramSection = h('div', 'wf-section');
  paramSection.append(h('h3', '', t('启动参数')));
  const table = h('table', 'wf-params-table');
  const thead = h('thead');
  const headRow = h('tr');
  for (const label of [t('名称'), t('类型'), t('必填'), t('默认值'), '']) {
    headRow.append(h('th', '', label));
  }
  thead.append(headRow);
  table.append(thead);
  const tbody = h('tbody');
  const tools = { state, markDirty, renderInspector };
  (state.current.params || []).forEach((param, index) => {
    appendParamRow(tbody, param, index, tools);
  });
  table.append(tbody);
  paramSection.append(table);

  const add = h('button', 'btn btn-quiet btn-compact', t('添加参数'));
  add.type = 'button';
  add.addEventListener('click', () => {
    const params = state.current.params || (state.current.params = []);
    let index = params.length + 1;
    while (params.some((item) => item.name === `p${index}`)) index += 1;
    params.push({
      name: `p${index}`,
      label: '',
      type: 'string',
      required: false,
      default: null,
      options: [],
      pattern: '',
      maxLength: 200,
    });
    markDirty();
    renderInspector();
  });
  paramSection.append(add);
  dom.inspector.append(paramSection);
}

export function renderTemplatePanel(ctx) {
  const { inspector, current, harnesses, markDirty, renderInspector } = ctx;
  const state = { current, harnesses };
  const dom = { inspector };

  dom.inspector.append(h('h3', '', state.current?.id ? t('模板设置') : t('新建模板')));
  appendTemplateBasics(dom, state, markDirty);
  appendDefaultsSection(dom, state, markDirty);
  appendParamsSection(dom, state, markDirty, renderInspector);
  dom.inspector.append(
    h('p', 'wf-hint', t('保存后，带任务图的模板会按「主管模式」的现成图执行：不再请模型重新拆解。')),
  );
}
