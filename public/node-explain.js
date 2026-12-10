/**
 * 把节点配置翻译成「它到底会怎么走」（UI-05）。
 *
 * 画布上的 `Condition` / `Join` 是开发者的词：用户看得出节点类型，却未必
 * 知道「quorum=2」意味着什么。这里只做判定，不碰 DOM、不拼中文——返回
 * 稳定的 code 与参数，由界面决定用哪种语言说。
 *
 * 纯函数：上游节点由调用方传入（可以是节点对象，也可以直接是名字）。
 */

/** 汇合方式归一化：缺省 all；quorum 至少 2（与 schema 的约束一致）。 */
function joinShape(node) {
  const mode = node.joinMode === 'any' || node.joinMode === 'quorum' ? node.joinMode : 'all';
  const asked = Number(node.joinCount);
  const count = mode === 'quorum' ? Math.max(2, Number.isFinite(asked) ? Math.trunc(asked) : 2) : 0;
  return { mode, count };
}

function nameOf(item) {
  if (typeof item === 'string') return item;
  return String(item?.title || item?.id || '');
}

/**
 * @param {object} node 设计图节点
 * @param {{upstream?: Array<object|string>}} options
 * @returns {{code: string, params: object}|null}
 */
export function explainNode(node, { upstream = [] } = {}) {
  if (!node || typeof node !== 'object') return null;
  const names = (Array.isArray(upstream) ? upstream : []).map(nameOf).filter(Boolean);
  const kind = node.kind || 'agent';

  if (kind === 'condition') {
    const condition = node.condition || {};
    return {
      code: 'condition',
      params: {
        source: names[0] || '',
        op: condition.op || 'contains',
        value: String(condition.value || ''),
      },
    };
  }

  if (kind === 'join') {
    const { mode, count } = joinShape(node);
    return {
      code: mode === 'any' ? 'join-any' : mode === 'quorum' ? 'join-quorum' : 'join-all',
      params: {
        // all/any 的「N」就是上游数量；quorum 才用配置的数字。
        count: mode === 'quorum' ? count : names.length,
        upstream: names,
      },
    };
  }

  if (kind === 'subflow') {
    return { code: 'subflow', params: { template: String(node.templateId || '') } };
  }

  if (kind === 'input' || kind === 'output') {
    return {
      code: kind,
      params: { files: Array.isArray(node.files) ? node.files.length : 0 },
    };
  }

  return { code: kind, params: {} };
}
