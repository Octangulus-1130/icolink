/* icolink · 模板设置面板
   没有选中节点时右侧那一片：模板名称、目标、执行默认值与启动参数。
   面板只读写传入的模板对象，保存与「已修改」标记仍由编辑器实例负责。

   迁移说明：函数体从 workflows.js 原样搬来，闭包依赖改成调用时传入的 ctx。 */

import { t } from '../i18n.js';
import {
  field,
  h,
  harnessLabel,
  linesOf,
  listToText,
  numberInput,
  selectOf,
  textArea,
  textInput,
} from './fields.js';
import { renderHistorySection } from './history-panel.js';

function splitTokens(value) {
  return [
    ...new Set(
      String(value || '')
        .split(/[\s,，]+/)
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

function normalizeTemplateMeta(state) {
  const current = state.current;
  if (!current) return;
  if (!Array.isArray(current.requiredCapabilities)) current.requiredCapabilities = [];
  if (!Array.isArray(current.expectedDeliverables)) current.expectedDeliverables = [];
  if (!Array.isArray(current.acceptanceCriteria)) current.acceptanceCriteria = [];
  if (!Array.isArray(current.tags)) current.tags = [];
  if (!Array.isArray(current.recommendedHarnesses)) current.recommendedHarnesses = [];
  if (!['low', 'medium', 'high'].includes(current.riskLevel)) current.riskLevel = 'medium';
  if (!current.reviewPolicy || typeof current.reviewPolicy !== 'object') {
    current.reviewPolicy = { required: false, independence: 'different-harness', maxRevisions: 1 };
  }
}

function appendMetadataSection(dom, state, markDirty, renderInspector) {
  const current = state.current;
  normalizeTemplateMeta(state);
  const section = h('div', 'wf-section');
  section.append(h('h3', '', t('模板元数据')));
  section.append(
    field(
      t('领域'),
      textInput(
        current.domain || '',
        (value) => {
          current.domain = value;
          markDirty();
        },
        { maxLength: 60 },
      ),
    ),
  );
  section.append(
    field(
      t('标签'),
      textInput((current.tags || []).join(', '), (value) => {
        current.tags = splitTokens(value);
        markDirty();
      }),
      t('逗号分隔；用于模板检索与筛选'),
    ),
  );
  section.append(
    field(
      t('风险等级'),
      selectOf(
        [
          { value: 'low', label: t('低') },
          { value: 'medium', label: t('中') },
          { value: 'high', label: t('高') },
        ],
        current.riskLevel,
        (value) => {
          current.riskLevel = value;
          markDirty();
        },
      ),
    ),
  );
  section.append(
    field(
      t('必需能力'),
      textInput((current.requiredCapabilities || []).join(', '), (value) => {
        current.requiredCapabilities = splitTokens(value);
        markDirty();
      }),
      t('逗号分隔；例如 tools、jsonOutput'),
    ),
  );
  section.append(
    field(
      t('预期交付物'),
      textArea(
        listToText(current.expectedDeliverables),
        (value) => {
          current.expectedDeliverables = linesOf(value);
          markDirty();
        },
        3,
      ),
      t('一行一个'),
    ),
  );
  section.append(
    field(
      t('验收标准'),
      textArea(
        listToText(current.acceptanceCriteria),
        (value) => {
          current.acceptanceCriteria = linesOf(value);
          markDirty();
        },
        3,
      ),
      t('一行一条，可检查、可判断'),
    ),
  );
  section.append(
    field(
      t('推荐 Harness'),
      textInput((current.recommendedHarnesses || []).join(', '), (value) => {
        current.recommendedHarnesses = splitTokens(value);
        markDirty();
      }),
      t('逗号分隔；只是建议，不要求本机已安装'),
    ),
  );
  const policy = current.reviewPolicy;
  const policyBox = h('div', 'wf-meta-policy');
  const requiredLine = h('label', 'wf-checkline');
  const requiredBox = h('input');
  requiredBox.type = 'checkbox';
  requiredBox.checked = policy.required === true;
  requiredBox.addEventListener('change', () => {
    policy.required = requiredBox.checked;
    markDirty();
  });
  requiredLine.append(requiredBox, h('span', '', t('要求独立复核')));
  policyBox.append(requiredLine);
  const row = h('div', 'wf-row');
  row.append(
    field(
      t('复核独立性'),
      selectOf(
        [
          { value: 'different-harness', label: t('不同 Harness') },
          { value: 'different-provider', label: t('不同服务提供方') },
          { value: 'different-family', label: t('不同模型家族') },
        ],
        policy.independence || 'different-harness',
        (value) => {
          policy.independence = value;
          markDirty();
        },
      ),
      t('节点未显式设置复核独立性时使用这里的默认值。'),
    ),
  );
  row.append(
    field(
      t('复核返工上限'),
      numberInput(
        policy.maxRevisions ?? 1,
        (value) => {
          policy.maxRevisions = Math.max(0, Math.min(8, value ?? 0));
          markDirty();
        },
        { min: 0, max: 8 },
      ),
    ),
  );
  policyBox.append(row);
  section.append(field(t('模板复核策略'), policyBox));
  dom.inspector.append(section);
  // renderInspector is only needed to keep signature consistent with sibling sections.
  void renderInspector;
}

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
    ),
  );
}

function appendDefaultsSection(dom, state, markDirty) {
  /* 执行默认值 */
  const defaults = state.current.defaults || (state.current.defaults = {});
  const section = h('div', 'wf-section');
  section.append(h('h3', '', t('执行默认值')));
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
  section.append(field(t('默认 Harness'), harnessBox));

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
  const {
    inspector,
    current,
    harnesses,
    markDirty,
    renderInspector,
    request,
    errorText,
    confirmDiscard,
    onRestored,
  } = ctx;
  const state = { current, harnesses };
  const dom = { inspector };

  dom.inspector.append(h('h3', '', state.current?.id ? t('模板设置') : t('新建模板')));
  appendTemplateBasics(dom, state, markDirty);
  appendMetadataSection(dom, state, markDirty, renderInspector);
  appendDefaultsSection(dom, state, markDirty);
  appendParamsSection(dom, state, markDirty, renderInspector);
  renderHistorySection({
    inspector: dom.inspector,
    current,
    request,
    errorText,
    confirmDiscard,
    onRestored,
  });
}
