/* icolink · 证据面板的列表与详情渲染（B-03）
   只负责把 evidence-view 整理好的分组画成安全 DOM（createElement / textContent），
   交互通过 actions 回调交回控制器；不拼 HTML、不用 innerHTML。 */

import { t } from '../../i18n.js';
import { elem } from '../dom.js';
import {
  formatBytes,
  materialReasonText,
  qualityModelReviewDetails,
  qualityModelReviewHeadline,
  qualityReasonLines,
  serverNoteText,
} from '../format.js';
import {
  EVIDENCE_KIND_TEXT,
  EVIDENCE_STATUS_TEXT,
  EVIDENCE_TAB_TEXT,
  safeExternalLink,
  taskStatusTone,
} from '../../evidence-view.js';

const TABS = ['citations', 'tasks', 'materials', 'artifacts', 'external', 'quality'];
const MATERIAL_STATUS = {
  text: '文本',
  extracted: '已抽取 {n} 字',
  image: '图片（未做 OCR）',
  unsupported: '未做文本抽取',
  empty: '没有可信正文',
  too_large: '超出解析预算',
  failed: '解析失败',
  missing: '文件已不在',
  outside: '不在工作目录',
};

export function statusText(key) {
  return t(EVIDENCE_STATUS_TEXT[key] || EVIDENCE_STATUS_TEXT.invalid);
}
function kindText(key) {
  return t(EVIDENCE_KIND_TEXT[key] || key);
}
function tabText(key) {
  return t(EVIDENCE_TAB_TEXT[key] || key);
}

export function materialStatusText(item) {
  const key = MATERIAL_STATUS[item?.status];
  if (!key) return item?.status || t('未知状态');
  if (item.status === 'extracted') return t(key, { n: item.textChars || 0 });
  return t(key);
}

export function reviewStatusLabel(task) {
  return task.review.status === 'UNREVIEWED' ? t('未复核（UNREVIEWED）') : task.review.status;
}

export function emptyHint(text) {
  return elem('p', 'field-note evidence-empty', text);
}

function enrichArtifact(target, item) {
  target.artifactId = item.artifactId || '';
  target.indexed = true;
  target.name = item.name || target.name || '';
  target.size = Number.isFinite(Number(item.size)) ? Number(item.size) : null;
  target.mediaType = item.mediaType || '';
  target.sha256 = item.sha256 || '';
  target.generatedAt = item.updatedAt || item.createdAt || '';
  target.harnessId = target.harnessId || item.sourceHarness || '';
  target.taskId = target.taskId || item.taskId || '';
  if (item.shared === true) target.shared = true;
}

function indexedArtifactEntry(item, abs) {
  const leaf = abs.split('/').pop() || item.name || '';
  if (!leaf) return null;
  return {
    path: leaf,
    taskId: item.taskId || '',
    harnessId: item.sourceHarness || '',
    shared: item.shared === true,
    claimedBy: '',
    artifactId: item.artifactId || '',
    indexed: true,
    name: item.name || leaf,
    size: Number.isFinite(Number(item.size)) ? Number(item.size) : null,
    mediaType: item.mediaType || '',
    sha256: item.sha256 || '',
    generatedAt: item.updatedAt || item.createdAt || '',
  };
}

export function mergeArtifactIndex(artifacts, index) {
  const list = artifacts.map((item) => ({ ...item }));
  const indexed = Array.isArray(index?.artifacts) ? index.artifacts : [];
  const used = new Set();
  for (const item of indexed) {
    if (!item || item.scope === 'input') continue;
    const abs = String(item.path || '').replace(/\\/g, '/');
    const target = list.find((entry) => {
      if (used.has(entry)) return false;
      const rel = String(entry.path || '').replace(/\\/g, '/');
      return Boolean(rel) && (abs === rel || abs.endsWith(`/${rel}`));
    });
    if (target) {
      used.add(target);
      enrichArtifact(target, item);
      continue;
    }
    const entry = indexedArtifactEntry(item, abs);
    if (entry) list.push(entry);
  }
  return list.slice(0, 200);
}

function factList(facts) {
  const dl = elem('dl', 'ev-facts');
  for (const [label, value] of facts) {
    if (value === undefined || value === null || value === '') continue;
    dl.append(elem('dt', null, label), elem('dd', null, String(value)));
  }
  return dl;
}

export function renderTabs(local, countsByTab) {
  const frag = document.createDocumentFragment();
  for (const id of TABS) {
    const button = elem('button', `evidence-tab${local.evidenceTab === id ? ' is-active' : ''}`);
    button.type = 'button';
    button.dataset.evidenceTab = id;
    button.setAttribute('aria-pressed', local.evidenceTab === id ? 'true' : 'false');
    button.append(elem('span', null, tabText(id)));
    const count = countsByTab[id] || 0;
    if (count) button.append(elem('span', 'evidence-tab-count', String(count)));
    frag.append(button);
  }
  local.ui.evidenceTabs.replaceChildren(frag);
}

function citationRows(local, data, actions) {
  if (!data.citations.length) return emptyHint(t('这次运行没有记录到引用结论。'));
  const list = elem('div', 'evidence-list');
  for (const cite of data.citations) {
    const selected = local.evidenceSelect === cite.key;
    const row = elem(
      'button',
      `evidence-row citation-row is-${cite.statusKey}${selected ? ' is-selected' : ''}`,
    );
    row.type = 'button';
    row.dataset.citationKey = cite.key;
    row.dataset.status = cite.statusKey;
    const head = elem('span', 'ev-row-head');
    head.append(elem('span', `ev-status is-${cite.statusKey}`, statusText(cite.statusKey)));
    head.append(elem('code', 'ev-token', cite.raw || `[${cite.type}:${cite.id}]`));
    head.append(elem('span', 'ev-kind', kindText(cite.type)));
    head.append(elem('span', 'ev-id', `${cite.id}${cite.range ? `:${cite.range}` : ''}`));
    row.append(head);
    if (cite.reason) row.append(elem('span', 'ev-reason', cite.reason));
    else if (cite.excerpt) row.append(elem('span', 'ev-excerpt', cite.excerpt));
    row.addEventListener('click', () => actions.select(cite.key));
    list.append(row);
  }
  return list;
}

function taskRows(local, data, actions) {
  if (!data.tasks.length) return emptyHint(t('这次运行没有任务图或任务记录。'));
  const list = elem('div', 'evidence-list');
  for (const task of data.tasks) {
    const unreviewed = task.review.status === 'UNREVIEWED';
    const selected = local.evidenceSelect === task.id;
    const row = elem(
      'button',
      `evidence-row task-row${unreviewed ? ' is-unreviewed' : ''}${selected ? ' is-selected' : ''}`,
    );
    row.type = 'button';
    row.dataset.taskId = task.id;
    const tone = taskStatusTone(task.status);
    const head = elem('span', 'ev-row-head');
    head.append(elem('span', `ev-status is-${tone}`, task.status || '?'));
    head.append(elem('strong', 'ev-title', `${task.id} · ${task.title || task.id}`));
    row.append(head);
    const provenance = task.provenance
      ? t('产物 {n} 个{truncated}', {
          n: task.provenance.artifactCount ?? task.artifacts.length,
          truncated: task.provenance.artifactsTruncated ? t('（列表已截断）') : '',
        })
      : t('没有 provenance 记录。');
    const executor = task.executor ? local.harnessLabel?.(task.executor) || task.executor : t('未记录');
    const reviewer = task.review.reviewer
      ? local.harnessLabel?.(task.review.reviewer) || task.review.reviewer
      : t('未记录');
    row.append(
      elem(
        'span',
        'ev-meta',
        [t('执行者：{name}', { name: executor }), t('尝试 {n} 次', { n: task.attempts }), provenance].join(
          ' · ',
        ),
      ),
    );
    row.append(
      elem(
        'span',
        'ev-meta',
        t('复核：{status} · 复核者 {reviewer} · 策略 {policy} · 独立性 {independence}', {
          status: reviewStatusLabel(task),
          reviewer,
          policy: task.review.policy,
          independence: task.review.independenceOk ? t('已确认') : t('未确认'),
        }),
      ),
    );
    if (task.error) row.append(elem('span', 'ev-reason', task.error));
    row.addEventListener('click', () => actions.select(task.id));
    list.append(row);
  }
  return list;
}

function materialRows(local, data, actions) {
  if (!data.materials.length) return emptyHint(t('这次运行没有输入材料。'));
  const list = elem('div', 'evidence-list');
  for (const item of data.materials) {
    const selected = local.evidenceSelect === item.id;
    const ready = ['text', 'extracted'].includes(item.status);
    const row = elem(
      'button',
      `evidence-row material-row${ready ? '' : ' is-warn'}${selected ? ' is-selected' : ''}`,
    );
    row.type = 'button';
    row.dataset.materialId = item.id;
    const head = elem('span', 'ev-row-head');
    head.append(elem('span', `ev-status is-${ready ? 'valid' : 'unverified'}`, item.id || '?'));
    head.append(elem('code', 'ev-token', item.name || item.path || item.id));
    head.append(elem('span', 'ev-kind', materialStatusText(item)));
    row.append(head);
    const meta = [
      materialReasonText(item),
      item.truncated ? t('（正文已截断）') : '',
      item.sha256 ? `sha256 ${item.sha256.slice(0, 12)}…` : '',
    ]
      .filter(Boolean)
      .join(' · ');
    if (meta) row.append(elem('span', 'ev-meta', meta));
    row.addEventListener('click', () => actions.openMaterial(item));
    list.append(row);
  }
  return list;
}

function artifactLabel(item) {
  return item.path || item.name || item.artifactId || '—';
}

function artifactRows(local, data, actions) {
  if (!data.artifacts.length) {
    const skipped = Array.isArray(local.artifactIndex?.skipped) ? local.artifactIndex.skipped.length : 0;
    return emptyHint(
      skipped
        ? t('这次运行没有可展示的产物记录（{n} 个路径登记失败）。', { n: skipped })
        : t('这次运行没有记录到产物。'),
    );
  }
  const list = elem('div', 'evidence-list');
  for (const item of data.artifacts) {
    const selected =
      local.evidenceSelect === item.path || (item.artifactId && local.evidenceSelect === item.artifactId);
    const row = elem('button', `evidence-row artifact-row${selected ? ' is-selected' : ''}`);
    row.type = 'button';
    row.dataset.artifactPath = item.path || '';
    if (item.artifactId) row.dataset.artifactId = item.artifactId;
    const head = elem('span', 'ev-row-head');
    head.append(elem('span', 'ev-status', t('产物')));
    head.append(elem('code', 'ev-token', artifactLabel(item)));
    if (item.shared) head.append(elem('span', 'ev-status is-pending', t('共享')));
    row.append(head);
    const meta = [
      item.harnessId ? t('执行者：{name}', { name: item.harnessId }) : '',
      item.taskId ? t('任务：{id}', { id: item.taskId }) : '',
      item.sha256 ? `sha256 ${item.sha256.slice(0, 12)}…` : t('未记录 sha256'),
    ]
      .filter(Boolean)
      .join(' · ');
    row.append(elem('span', 'ev-meta', meta));
    row.addEventListener('click', () => actions.select(item.path || item.artifactId || ''));
    list.append(row);
  }
  return list;
}

function externalRows(data) {
  if (!data.external.length) return emptyHint(t('这次运行没有登记外部来源。'));
  const list = elem('div', 'evidence-list');
  for (const item of data.external) {
    const row = elem('div', 'evidence-row external-row is-unverified');
    const head = elem('span', 'ev-row-head');
    head.append(elem('span', 'ev-status is-unverified', statusText(item.statusKey)));
    head.append(elem('strong', 'ev-title', item.title || item.id));
    head.append(elem('span', 'ev-id', item.id));
    row.append(head);
    const url = safeExternalLink(item.url);
    if (url) {
      const link = elem('a', 'ev-link', url);
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      row.append(link);
    } else if (item.url) {
      row.append(elem('span', 'ev-meta', t('链接不合法或包含凭据，已隐藏')));
    }
    row.append(elem('span', 'ev-meta', `${item.reason}（${t('未验证')}）`));
    list.append(row);
  }
  return list;
}

function qualityPanel(data) {
  const box = elem('div', 'evidence-quality');
  const review = data.reviewSummary;
  const reviewBits = [t('任务 {n}', { n: review.total })];
  if (review.reviewed) reviewBits.push(t('{n} 已复核', { n: review.reviewed }));
  if (review.unreviewed) reviewBits.push(t('{n} 未复核', { n: review.unreviewed }));
  if (review.rejected) reviewBits.push(t('{n} 未通过', { n: review.rejected }));
  if (review.independenceUnconfirmed) {
    reviewBits.push(t('{n} 独立性未确认', { n: review.independenceUnconfirmed }));
  }
  box.append(elem('p', 'ev-meta', t('复核概览：{items}', { items: reviewBits.join(' · ') })));
  if (!data.quality || typeof data.quality !== 'object') {
    box.append(emptyHint(t('这次运行没有质量检查记录。')));
    return box;
  }
  const quality = data.quality;
  const verdictText =
    quality.verdict === 'defective'
      ? t('有问题')
      : quality.verdict === 'attention'
        ? t('需要留意')
        : t('已通过确定性检查');
  box.append(
    factList([
      [t('质量结论'), verdictText],
      [t('校验来源'), t('verifier=rule-checks（确定性规则，不是 Harness）')],
      [t('摘要'), quality.summary || ''],
    ]),
  );
  const reasons = qualityReasonLines(quality);
  if (reasons.length) {
    const list = elem('ol', 'evidence-quality-list');
    for (const line of reasons) list.append(elem('li', null, line));
    box.append(list);
  }
  const checks = Array.isArray(quality.ruleChecks?.checks) ? quality.ruleChecks.checks : [];
  if (checks.length) {
    const list = elem('ul', 'evidence-quality-list');
    for (const check of checks) {
      list.append(
        elem(
          'li',
          `is-${check.level || 'info'}`,
          `[${check.level || 'info'}] ${check.taskId ? `${check.taskId} · ` : ''}${check.detail || check.id || ''}`,
        ),
      );
    }
    box.append(list);
  }
  box.append(elem('p', 'field-note', qualityModelReviewHeadline(quality.modelReview)));
  const details = qualityModelReviewDetails(quality.modelReview);
  if (details.length) {
    const list = elem('ul', 'evidence-quality-list');
    for (const line of details) list.append(elem('li', null, line));
    box.append(list);
  }
  return box;
}

export function renderListForTab(local, data, actions) {
  if (local.evidenceTab === 'citations') return citationRows(local, data, actions);
  if (local.evidenceTab === 'tasks') return taskRows(local, data, actions);
  if (local.evidenceTab === 'materials') return materialRows(local, data, actions);
  if (local.evidenceTab === 'artifacts') return artifactRows(local, data, actions);
  if (local.evidenceTab === 'external') return externalRows(data);
  return qualityPanel(data);
}

function citationBanner(box, local, tab) {
  if (!local.evidenceCitation || tab === 'citations') return false;
  const cite = local.evidenceCitation;
  const doc = local.ui.evidenceDetailBody.ownerDocument;
  const head = elem('div', `ev-detail-cite is-${cite.statusKey}`);
  const title = elem('p', 'ev-detail-title');
  title.append(
    elem('span', `ev-status is-${cite.statusKey}`, statusText(cite.statusKey)),
    doc.createTextNode(` ${kindText(cite.type)} ${cite.id}${cite.range ? `:${cite.range}` : ''}`),
  );
  head.append(title);
  head.append(elem('p', 'ev-meta', cite.raw || ''));
  if (cite.reason) head.append(elem('p', 'ev-reason', cite.reason));
  if (cite.excerpt) head.append(elem('p', 'ev-excerpt', cite.excerpt));
  box.append(head);
  return true;
}

function citationSource(cite, data) {
  if (cite.type === 'material') {
    const item = data.materials.find((entry) => entry.id === cite.id);
    if (!item) return t('材料清单里没有这个编号');
    return `${item.name || item.id} · ${materialStatusText(item)}${
      item.truncated ? ` · ${t('（正文已截断）')}` : ''
    }`;
  }
  if (cite.type === 'task') {
    const task = data.tasks.find((entry) => entry.id === cite.id);
    if (!task) return t('任务记录里没有这个编号');
    return `${task.title || task.id} · ${task.status} · ${t('复核：{status}', {
      status: reviewStatusLabel(task),
    })}`;
  }
  if (cite.type === 'artifact') {
    const item = data.artifacts.find((entry) => entry.path === cite.id || entry.artifactId === cite.id);
    if (!item) return t('产物列表里没有这个路径');
    return `${artifactLabel(item)} · ${item.taskId || t('未记录任务')}`;
  }
  if (cite.type === 'external') {
    const item = data.external.find((entry) => entry.id === cite.id);
    return item ? `${item.title || item.id} · ${t('未验证')}` : t('没有登记这个外部来源');
  }
  return '';
}

function citationDetail(box, data, select) {
  const cite = data.citations.find((item) => item.key === select);
  if (!cite) return false;
  box.append(
    factList([
      [t('状态'), statusText(cite.statusKey)],
      [t('引用'), cite.raw || `[${cite.type}:${cite.id}]`],
      [t('类型 / 编号'), `${kindText(cite.type)} / ${cite.id}${cite.range ? `:${cite.range}` : ''}`],
      [t('原因'), cite.reason || ''],
      [t('摘录'), cite.excerpt || ''],
      ['sha256', cite.sha256 || ''],
      ['text-sha256', cite.textSha256 || ''],
      [t('来源路径'), cite.path || ''],
      [t('来源信息'), citationSource(cite, data)],
    ]),
  );
  return true;
}

function taskDetailParts(task, local = null) {
  const provenance = task.provenance;
  const who = (id) => (id ? local?.harnessLabel?.(id) || id : '');
  const artifacts = Array.isArray(provenance?.artifacts)
    ? provenance.artifacts.map((item) => item?.path || '').filter(Boolean)
    : task.artifacts;
  const tracked = provenance ? (provenance.tracked ? t('已追踪') : t('未追踪')) : t('没有 provenance 记录。');
  return [
    [t('任务'), `${task.id} · ${task.title}`],
    [t('状态'), task.status],
    [t('执行者'), task.executor ? who(task.executor) || t('未记录') : t('未记录')],
    [t('尝试次数'), task.attempts],
    [t('provenance 归属'), who(provenance?.harnessId) || ''],
    [t('provenance 所属运行'), provenance?.runId || ''],
    [t('追踪状态'), tracked],
    [t('开始 / 结束'), [provenance?.startedAt, provenance?.endedAt].filter(Boolean).join(' → ')],
    [t('产物'), artifacts.join('、')],
    [t('共享产物'), provenance?.sharedCount ? String(provenance.sharedCount) : ''],
    [t('复核者'), task.review.reviewer ? who(task.review.reviewer) || t('未记录') : t('未记录')],
    [t('复核策略'), task.review.policy],
    [t('独立性'), task.review.independenceOk ? t('已确认') : t('未确认')],
    [t('修订记录'), task.review.revisions.join(', ')],
  ];
}

function taskDetail(box, data, select, local = null) {
  const task = data.tasks.find((item) => item.id === select);
  if (!task) return false;
  const facts = taskDetailParts(task, local);
  if (task.review.summary) facts.push([t('复核摘要'), task.review.summary]);
  box.append(factList(facts));
  if (task.provenance?.artifactsTruncated || task.provenance?.truncated) {
    box.append(elem('p', 'field-note', t('产物或追踪列表在记录中被截断，以上只包含已保存部分。')));
  }
  for (const criterion of task.review.criteria) {
    box.append(
      elem(
        'p',
        'ev-meta',
        `${criterion.status || 'UNVERIFIED'} · ${criterion.name || ''}${
          criterion.reason ? ` · ${criterion.reason}` : ''
        }`,
      ),
    );
  }
  for (const issue of task.review.issues) {
    const label = issue.description || issue.title || issue.id || '';
    box.append(
      elem(
        'p',
        'ev-reason',
        `[${issue.severity || 'issue'}] ${label}${issue.suggestion ? ` · ${issue.suggestion}` : ''}`,
      ),
    );
  }
  for (const item of task.review.unverified) {
    box.append(elem('p', 'ev-meta', `${t('无法确认')}：${item}`));
  }
  return true;
}

function materialDetailBody(box, local) {
  const data = local.materialData;
  if (!data?.key) return;
  if (data.loading) {
    box.append(elem('p', 'field-note', t('正在读取材料正文…')));
    return;
  }
  if (data.error) {
    box.append(elem('p', 'ev-reason', data.error));
    return;
  }
  const note = serverNoteText(data.reason);
  if (note) box.append(elem('p', 'field-note', note));
  if (data.truncated) {
    box.append(elem('p', 'field-note', t('只显示前 {n} 字。', { n: data.text.length })));
  }
  if (data.text) box.append(elem('pre', 'evidence-material-text', data.text));
}

function materialDetail(box, local, data, select, actions) {
  const item = data.materials.find((entry) => entry.id === select);
  if (!item) return false;
  box.append(
    factList([
      [t('材料'), `${item.id} · ${item.name || item.path}`],
      [t('状态'), materialStatusText(item)],
      [t('原因'), materialReasonText(item)],
      [t('路径'), item.path || ''],
      ['sha256', item.sha256 || ''],
      ['text-sha256', item.textSha256 || ''],
      [t('正文截断'), item.truncated ? t('是') : t('否')],
    ]),
  );
  const button = elem('button', 'btn btn-quiet btn-sm', t('查看正文'));
  button.type = 'button';
  button.addEventListener('click', () => actions.loadMaterialText(item));
  box.append(button);
  if (local.materialData?.key === item.id) materialDetailBody(box, local);
  return true;
}

function artifactDetail(box, data, select, actions, local = null) {
  const item = data.artifacts.find(
    (entry) => entry.path === select || (entry.artifactId && entry.artifactId === select),
  );
  if (!item) return false;
  const who = item.harnessId ? local?.harnessLabel?.(item.harnessId) || item.harnessId : '';
  box.append(
    factList([
      [t('产物'), artifactLabel(item)],
      [t('任务'), item.taskId || ''],
      [t('执行者'), who],
      [t('大小'), item.size != null ? formatBytes(item.size) : ''],
      [t('类型'), item.mediaType || ''],
      ['sha256', item.sha256 || t('未记录 sha256')],
      [t('生成时间'), item.generatedAt || ''],
      [t('共享'), item.shared ? (item.claimedBy ? `${t('是')}（${item.claimedBy}）` : t('是')) : ''],
    ]),
  );
  if (item.artifactId && actions.previewArtifact) {
    const button = elem('button', 'btn btn-quiet btn-sm', t('预览附件'));
    button.type = 'button';
    button.addEventListener('click', () => actions.previewArtifact(item.artifactId));
    box.append(button);
  }
  return true;
}

export function renderDetailForTab(local, data, actions) {
  const box = local.ui.evidenceDetailBody;
  box.replaceChildren();
  const tab = local.evidenceTab;
  const select = local.evidenceSelect;
  if (!select && (tab === 'quality' || tab === 'external')) {
    local.ui.evidenceDetail.hidden = true;
    return;
  }
  let rendered = citationBanner(box, local, tab);
  if (tab === 'citations') rendered = citationDetail(box, data, select) || rendered;
  else if (tab === 'tasks') rendered = taskDetail(box, data, select, local) || rendered;
  else if (tab === 'materials') {
    rendered = materialDetail(box, local, data, select, actions) || rendered;
  } else if (tab === 'artifacts') {
    rendered = artifactDetail(box, data, select, actions, local) || rendered;
  }
  local.ui.evidenceDetail.hidden = !rendered;
}
