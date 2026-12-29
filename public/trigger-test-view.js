/**
 * 自动化「测试」结果的抽屉内联面板渲染。
 *
 * 只做 DOM 拼装：把 /test 返回的 checks 与 plan 摊成两段列表。判定逻辑仍然
 * 在服务端，这里不重新解释「能不能跑」，只负责把结论说清楚。
 */
import { t } from './i18n.js';
import { triggerTestCheckText } from './triggers-format.js';

function checkListView(checks) {
  const list = document.createElement('ul');
  list.className = 'trg-check-list';
  for (const check of Array.isArray(checks) ? checks : []) {
    const li = document.createElement('li');
    li.className = `trg-check is-${check.level || 'info'}`;
    const text = triggerTestCheckText(check);
    const label = document.createElement('strong');
    label.textContent = text.label || '';
    const detail = document.createElement('span');
    detail.textContent = text.detail || '';
    li.append(label, detail);
    list.append(li);
  }
  return list;
}

function sandboxFact(sandbox) {
  if (sandbox.ok === false) {
    return t('要求隔离但本机做不到：{reason}', { reason: sandbox.reason || t('未知原因') });
  }
  if (sandbox.mode === 'enforced') {
    return t('已隔离（{mechanism}）', { mechanism: sandbox.mechanism || 'sandbox' });
  }
  return t('未隔离');
}

function planFactsView(plan) {
  const facts = document.createElement('ul');
  facts.className = 'wf-preview-facts';
  const fact = (label, value) => {
    const li = document.createElement('li');
    const strong = document.createElement('span');
    strong.textContent = `${label}：`;
    li.append(strong, document.createTextNode(value));
    facts.append(li);
  };
  fact(t('任务'), String(plan.tasks?.length || 0));
  fact(t('模式'), plan.mode || t('未指定'));
  fact(t('候选执行者'), (plan.harnessIds || []).join('、') || t('未指定'));
  fact(t('工作目录'), plan.cwd || t('未指定'));
  fact(t('预算'), plan.budget ? t('已设置') : t('不限'));
  if (plan.sandbox) fact(t('实际隔离'), sandboxFact(plan.sandbox));
  return facts;
}

export function renderTestResult(dom, result) {
  dom.testSub.textContent = result?.ok ? t('可以启动') : t('现在不能启动');
  const frag = document.createDocumentFragment();
  frag.append(checkListView(result?.checks));
  if (result?.plan) frag.append(planFactsView(result.plan));
  dom.testBody.replaceChildren(frag);
  dom.testNote.textContent = '';
  // R5：测试结果在抽屉内联展示，不再弹出模态对话框。
  if (dom.testPanel) {
    dom.testPanel.hidden = false;
    dom.testPanel.scrollIntoView?.({ block: 'nearest' });
  }
}
