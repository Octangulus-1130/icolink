/* icolink · 节点检查器（属性面板）
   选中一个节点时右侧那一片：说明卡 + 按节点类型展开的字段。
   这里只管「长什么样、改哪个字段」，保存、撤销、删除仍由编辑器实例负责。

   迁移说明：函数体从 workflows.js 原样搬来，闭包依赖改成调用时传入的 ctx。 */

import { t } from '../i18n.js';
import { explainNode } from '../node-explain.js';
import { JOIN_MODES, KINDS } from '../workflow-model.js';
import { field, h, linesOf, listToText, numberInput, selectOf, textArea, textInput } from './fields.js';

export const OP_TEXT = {
  contains: '包含',
  notContains: '不包含',
  equals: '等于',
  matches: '匹配',
};

/** 节点说明卡（UI-05）：先讲「它会怎么走」，再给参数，不让人从字段反推语义。 */
export function renderNodeExplain(ctx, node) {
  const { nodeById } = ctx;
  const upstream = (node.dependencies || []).map((id) => nodeById(id)).filter(Boolean);
  const info = explainNode(node, { upstream });
  if (!info) return null;
  const box = h('div', 'wf-explain');
  box.append(h('strong', '', t('这个节点做什么')));
  const say = (text, cls = '') => box.append(h('p', cls, text));

  if (info.code === 'condition') {
    if (info.params.value) {
      say(
        t('当「{source}」的输出{op}「{value}」时，走「成立」一侧；否则走「不成立」一侧。', {
          source: info.params.source || t('上游任务'),
          op: t(OP_TEXT[info.params.op] || info.params.op),
          value: info.params.value,
        }),
      );
    } else {
      say(t('还没有填匹配内容：填上之后，才能判断该走「成立」还是「不成立」。'));
    }
  } else if (info.code.startsWith('join-')) {
    if (info.code === 'join-any') {
      say(t('任意一个上游成功就继续；其余分支失败不影响下游。'));
    } else if (info.code === 'join-quorum') {
      say(t('至少 {n} 个上游成功才继续。', { n: info.params.count }));
    } else {
      say(t('全部 {n} 个上游都成功才继续。', { n: info.params.count }));
    }
    if (info.params.upstream.length) {
      say(t('上游：{list}', { list: info.params.upstream.join('、') }), 'wf-explain-hint');
    }
    say(t('被条件跳过的分支不算成功。'), 'wf-explain-hint');
  } else {
    say(t(KINDS[node.kind]?.hint || ''));
  }
  return box;
}

export function renderNodePanel(ctx, node) {
  const { inspector, multiSize, updateNode, removeNode } = ctx;

  inspector.append(h('h3', '', `${t(KINDS[node.kind]?.label || '任务')} · ${node.id}`));
  const explain = renderNodeExplain(ctx, node);
  if (explain) inspector.append(explain);
  const section = (title) => inspector.append(h('h4', 'wf-section', t(title)));
  if (multiSize > 1) {
    inspector.append(
      h(
        'p',
        'wf-hint',
        t('已选 {n} 个节点；拖动任一选中节点会一起移动，Delete 会一起删除。', { n: multiSize }),
      ),
    );
  }
  inspector.append(
    field(
      t('标题'),
      textInput(node.title, (value) => updateNode({ title: value })),
    ),
  );

  renderContentSections(ctx, node);
  renderExecutionSections(ctx, node, section);

  inspector.append(h('p', 'wf-hint', t('修改会立即反映在画布上；保存前不会影响已有运行。')));

  const actions = h('div', 'wf-actions');
  const remove = h('button', 'btn btn-quiet', t('删除节点'));
  remove.type = 'button';
  remove.addEventListener('click', () => removeNode(node));
  actions.append(remove);
  inspector.append(actions);
}

/** 内容类节点：执行说明 / 条件 / 汇合 / 子流程。 */
function renderContentSections(ctx, node) {
  const { inspector, templates, currentTemplateId, updateNode, nodeById } = ctx;

  if (node.kind === 'agent') {
    inspector.append(
      field(
        t('任务说明'),
        textArea(node.description, (value) => updateNode({ description: value }), 7),
        t('这是执行者真正看到的指令。可以用 {{参数名}} 引用启动参数。'),
      ),
    );
  }

  if (node.kind === 'condition') {
    inspector.append(
      field(
        t('判断方式'),
        selectOf(
          Object.entries(OP_TEXT).map(([value, label]) => ({ value, label: t(label) })),
          node.condition?.op || 'contains',
          (value) => updateNode({ condition: { ...(node.condition || {}), op: value } }, { rerender: true }),
        ),
      ),
    );
    inspector.append(
      field(
        t('匹配内容'),
        textInput(
          node.condition?.value || '',
          (input) => updateNode({ condition: { ...(node.condition || {}), value: input } }),
          { placeholder: t('要匹配的文字') },
        ),
        t('只看上游任务的输出文本，不读文件。'),
      ),
    );
    const source = nodeById(node.dependencies?.[0]);
    inspector.append(
      h(
        'p',
        'wf-hint',
        source
          ? t('检查的任务：{name}', { name: source.title || source.id })
          : t('还没有连接上游任务：从上游任务拉一条线到这个节点。'),
      ),
    );
  }

  if (node.kind === 'join') {
    inspector.append(
      field(
        t('汇合方式'),
        selectOf(
          Object.entries(JOIN_MODES).map(([value, meta]) => ({ value, label: t(meta.label) })),
          node.joinMode || 'all',
          (value) =>
            updateNode(
              {
                joinMode: value,
                joinCount: value === 'quorum' ? Math.max(2, node.joinCount || 2) : 0,
              },
              { rerender: true },
            ),
        ),
        t('决定下游什么时候开始；被条件跳过的分支不算成功。'),
      ),
    );
    if (node.joinMode === 'quorum') {
      inspector.append(
        field(
          t('需要几条成功'),
          numberInput(
            node.joinCount || 2,
            (value) =>
              updateNode({
                joinCount: value == null ? 2 : Math.max(1, Math.min(32, value)),
              }),
            { min: 1, max: 32 },
          ),
          t('不能超过上游数量，否则永远等不齐。'),
        ),
      );
    }
    const ups = (node.dependencies || []).map((id) => nodeById(id)).filter(Boolean);
    inspector.append(
      h(
        'p',
        'wf-hint',
        ups.length
          ? t('汇合的上游：{list}', { list: ups.map((item) => item.title || item.id).join('、') })
          : t('还没有上游：从至少两个任务各拉一条线到这个节点。'),
      ),
    );
  }

  if (node.kind === 'subflow') {
    const options = [{ label: t('选择模板'), value: '' }];
    for (const item of templates) {
      if (currentTemplateId && item.id === currentTemplateId) continue;
      options.push({ label: item.name || item.id, value: item.id });
    }
    // 引用的模板被删了：仍然显示出来，别静默把选择改成空。
    if (node.templateId && !options.some((item) => item.value === node.templateId)) {
      options.push({ label: `${node.templateId}${t('（不存在）')}`, value: node.templateId });
    }
    inspector.append(
      field(
        t('引用的模板'),
        selectOf(options, node.templateId || '', (value) =>
          updateNode({ templateId: value }, { rerender: true }),
        ),
        t('启动前会把它的任务展开到这里；参数按名字沿用，只支持一层。'),
      ),
    );
  }
}

/** 执行与产物类节点：输入输出、超时重试、复核、产物清单。 */
function renderExecutionSections(ctx, node, section) {
  const { inspector, updateNode, harnessOptions } = ctx;

  if (node.kind === 'input' || node.kind === 'output') {
    section('文件');
    inspector.append(
      field(
        t('文件'),
        textArea(listToText(node.files), (value) => updateNode({ files: linesOf(value) }), 5),
        t('一行一个，相对工作目录。'),
      ),
    );
  }

  if (node.kind === 'agent' || node.kind === 'verify') {
    section('执行');
    inspector.append(
      field(
        node.kind === 'verify' ? t('验证者') : t('执行者'),
        selectOf(harnessOptions(node.assignedHarness), node.assignedHarness || '', (value) =>
          updateNode({ assignedHarness: value || null }, { rerender: true }),
        ),
        node.kind === 'verify' ? t('验证者最好不是执行者本人。') : '',
      ),
    );
  }

  if (node.kind === 'agent') {
    section('重试与复核');
    inspector.append(
      field(
        t('最多尝试次数'),
        numberInput(
          node.retryPolicy?.maxAttempts ?? 2,
          (value) =>
            updateNode({
              retryPolicy: {
                ...(node.retryPolicy || {}),
                maxAttempts: value == null ? 1 : Math.max(1, Math.min(5, value)),
              },
            }),
          { min: 1, max: 5 },
        ),
        t('含第一次。失败后换备用执行者再试。'),
      ),
    );
    inspector.append(
      field(
        t('备用执行者'),
        selectOf(
          harnessOptions(node.retryPolicy?.fallbackHarness),
          node.retryPolicy?.fallbackHarness || '',
          (value) =>
            updateNode(
              {
                retryPolicy: { ...(node.retryPolicy || {}), fallbackHarness: value || null },
              },
              { rerender: true },
            ),
        ),
      ),
    );
  }

  if (node.kind === 'agent') {
    // 崩溃恢复（A-406）：默认不勾。勾上等于承诺「这一步重跑不会重复写坏文件」，
    // 恢复时才允许自动重跑它。
    const safeLabel = h('label', 'wf-checkline');
    const safeBox = h('input');
    safeBox.type = 'checkbox';
    safeBox.checked = node.recoverySafe === true;
    safeBox.addEventListener('change', () => updateNode({ recoverySafe: safeBox.checked }));
    safeLabel.append(safeBox, h('span', '', t('可安全重跑（崩溃恢复时自动重试）')));
    inspector.append(safeLabel);
    inspector.append(h('p', 'wf-hint', t('只读或天然幂等的步骤才勾。没勾的步骤在中断后需要人确认。')));
  }

  if (node.kind === 'agent' || node.kind === 'verify') {
    inspector.append(
      field(
        node.kind === 'verify' ? t('最多返工次数') : t('复核返工次数'),
        numberInput(
          node.reviewPolicy?.maxRevisions ?? 1,
          (value) =>
            updateNode({
              reviewPolicy: {
                ...(node.reviewPolicy || {}),
                maxRevisions: Math.max(0, Math.min(3, value ?? 0)),
              },
            }),
          { min: 0, max: 3 },
        ),
        t('0 表示不改，直接接受第一次结果。'),
      ),
    );
  }

  if (node.kind === 'agent') {
    section('输入与产物');
    inspector.append(
      field(
        t('必须产出的文件'),
        textArea(
          listToText(node.expectedOutput),
          (value) => updateNode({ expectedOutput: linesOf(value) }),
          3,
        ),
        t('一行一个。留空表示不约定文件名。'),
      ),
    );
    inspector.append(
      field(
        t('需要读取的文件'),
        textArea(
          listToText(node.inputArtifacts),
          (value) => updateNode({ inputArtifacts: linesOf(value) }),
          3,
        ),
        t('会写进任务说明；文件节点的清单也会自动并进来。'),
      ),
    );
  }

  renderConditionHints(ctx, node);
}

/** 分支条件与直接执行条件：两条只读提示，不参与字段编辑。 */
function renderConditionHints(ctx, node) {
  const { inspector, nodeById } = ctx;

  if (node.branch) {
    const cond = nodeById(node.branch.ref);
    inspector.append(
      h(
        'p',
        'wf-hint',
        t('条件分支：走「{side}」一侧（条件节点「{name}」）。', {
          side: t(node.branch.matches ? '成立' : '不成立'),
          name: cond?.title || node.branch.ref,
        }),
      ),
    );
  }
  if (node.when) {
    inspector.append(
      h(
        'p',
        'wf-hint',
        t('这个任务带有直接执行条件（{ref} {op}「{value}」）。', {
          ref: node.when.ref,
          op: t(OP_TEXT[node.when.op] || node.when.op),
          value: node.when.value,
        }),
      ),
    );
  }
}
