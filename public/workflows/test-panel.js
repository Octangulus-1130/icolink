/* icolink · 工作流模拟测试 / 真实试运行结果面板（C-02）
   只负责把测试结果渲染成 DOM：所有动态文本走 textContent，不拼 HTML。 */

import { t } from '../i18n.js';
import { h } from './fields.js';

const TASK_STATUS_TEXT = {
  COMPLETED: '完成',
  FAILED: '失败',
  BLOCKED: '阻断',
  CANCELLED: '取消',
  PENDING: '待执行',
  RUNNING: '运行中',
};

function statusText(task) {
  if (task?.skipped) return t('跳过');
  const key = TASK_STATUS_TEXT[String(task?.status || '').toUpperCase()];
  return key ? t(key) : String(task?.status || t('未知'));
}

function listText(items, emptyKey = '无') {
  const list = Array.isArray(items) ? items.filter((item) => typeof item === 'string' && item) : [];
  if (!list.length) return t(emptyKey);
  return list.join('、');
}

function renderDeliverables(container, deliverables) {
  const box = h('section', 'wf-test-section');
  box.append(h('h3', '', t('交付物对比')));
  const expected = Number(deliverables?.expectedCount) || 0;
  const satisfied = Number(deliverables?.satisfiedCount) || 0;
  box.append(
    h(
      'p',
      deliverables?.complete ? 'wf-test-ok' : 'wf-test-warn',
      expected ? t('满足 {done}/{total}', { done: satisfied, total: expected }) : t('没有声明预期交付物'),
    ),
  );
  if (Array.isArray(deliverables?.missing) && deliverables.missing.length) {
    box.append(h('p', 'wf-test-missing', t('缺失：{list}', { list: listText(deliverables.missing) })));
  }
  if (Array.isArray(deliverables?.satisfied) && deliverables.satisfied.length) {
    box.append(h('p', 'wf-test-met', t('满足：{list}', { list: listText(deliverables.satisfied) })));
  }
  if (Array.isArray(deliverables?.actual) && deliverables.actual.length) {
    box.append(h('p', 'field-note', t('实际产物：{list}', { list: listText(deliverables.actual) })));
  }
  container.append(box);
}

function taskLine(task) {
  const row = h('li', 'wf-test-task');
  row.append(h('strong', '', `${task.id || ''} · ${task.title || ''}`));
  row.append(h('span', `wf-test-status is-${String(task.status || '').toLowerCase()}`, statusText(task)));
  if (Array.isArray(task.dependencies) && task.dependencies.length) {
    row.append(h('span', 'field-note', t('依赖：{list}', { list: task.dependencies.join('、') })));
  }
  if (task.join) {
    row.append(h('span', 'field-note', t('汇合：{mode}', { mode: task.join.mode || 'all' })));
  }
  if (task.when) {
    row.append(
      h(
        'span',
        'field-note',
        t('条件：{ref} {op} {value}', {
          ref: task.when.ref,
          op: task.when.op,
          value: task.when.value,
        }),
      ),
    );
  }
  if (Array.isArray(task.artifacts) && task.artifacts.length) {
    row.append(h('span', 'field-note', t('产物：{list}', { list: task.artifacts.join('、') })));
  }
  if (Array.isArray(task.inputArtifacts) && task.inputArtifacts.length) {
    row.append(h('span', 'field-note', t('读取文件：{list}', { list: task.inputArtifacts.join('、') })));
  }
  if (task.error) row.append(h('span', 'wf-test-error', t('错误：{error}', { error: task.error })));
  return row;
}

function renderTasks(container, tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  const box = h('section', 'wf-test-section');
  box.append(h('h3', '', t('任务节点')));
  if (!list.length) {
    box.append(h('p', 'field-note', t('没有任务节点')));
    container.append(box);
    return;
  }
  const ul = h('ul', 'wf-test-list');
  for (const task of list) ul.append(taskLine(task));
  box.append(ul);
  container.append(box);
}

function renderInputs(container, result) {
  const params = result?.params && typeof result.params === 'object' ? result.params : {};
  const keys = Object.keys(params);
  if (!keys.length) return;
  const box = h('section', 'wf-test-section');
  box.append(h('h3', '', t('测试输入')));
  const bits = keys.slice(0, 12).map((key) => `${key} = ${String(params[key])}`);
  box.append(h('p', 'field-note', bits.join(' · ')));
  if (Array.isArray(result.autoFilled) && result.autoFilled.length) {
    box.append(h('p', 'field-note', t('自动填充参数：{list}', { list: result.autoFilled.join('、') })));
  }
  container.append(box);
}

export function renderTestProgress(dom, text) {
  dom.testSub.textContent = text;
  dom.testBody.replaceChildren(h('p', 'field-note', t('加载中…')));
  dom.testNote.textContent = '';
}

export function renderSimulationResult(dom, result) {
  dom.testSub.textContent = result?.ok ? t('模拟测试通过') : t('模拟测试失败');
  dom.testNote.textContent = t('模拟测试不启动真实 Harness，也不写入正式运行记录或统计。');
  const frag = document.createDocumentFragment();
  if (!result?.ok) {
    const reason = (Array.isArray(result?.problems) ? result.problems.join('；') : '') || result?.code || '';
    if (reason) frag.append(h('p', 'wf-test-error', t('原因：{reason}', { reason })));
    // 模拟执行已产出任务明细时（例如指定失败/超时任务）继续展示节点结果，
    // 不能只丢一句「失败」让人看不到卡在哪个节点；纯输入校验失败仍只报原因。
    if (!Array.isArray(result?.tasks) || !result.tasks.length) {
      dom.testBody.replaceChildren(frag);
      return;
    }
  } else {
    frag.append(h('p', 'wf-test-warn', t('仅模拟执行：验证任务图结构与交付物，不代表真实模型能力。')));
  }
  const stats = result.stats || {};
  frag.append(
    h(
      'p',
      'field-note',
      t('节点完成 {done} · 失败 {failed} · 跳过 {skipped}', {
        done: Number(stats.completed) || 0,
        failed: Number(stats.failed) || 0,
        skipped: Number(stats.skipped) || 0,
      }),
    ),
  );
  renderInputs(frag, result);
  renderTasks(frag, result.tasks);
  renderDeliverables(frag, result.deliverables);
  dom.testBody.replaceChildren(frag);
}

export function renderTrialResult(dom, payload) {
  const run = payload?.run || null;
  dom.testSub.textContent = t('真实 Harness 试运行');
  dom.testNote.textContent = t('试运行结果标记为 trial，不计入正式运行列表与统计。');
  const frag = document.createDocumentFragment();
  if (!run) {
    frag.append(h('p', 'field-note', t('还没有试运行结果。')));
    dom.testBody.replaceChildren(frag);
    return;
  }
  frag.append(h('p', 'wf-test-warn', t('试运行不代表正式发布；仍需以正式运行为准。')));
  frag.append(
    h(
      'p',
      'field-note',
      t('试运行 ID：{id} · 状态：{state}', {
        id: run.id || '',
        state: t(TASK_STATUS_TEXT[run.state] || run.state || '未知'),
      }),
    ),
  );
  renderDeliverables(frag, payload?.deliverables || null);
  renderTasks(frag, run.graph?.tasks || []);
  dom.testBody.replaceChildren(frag);
}
