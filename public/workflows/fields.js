/* icolink · 工作流编辑器的表单构件
   一行「标签 + 控件 + 说明」、文本/数字/多行输入、下拉、网格步长。
   全部是纯 DOM 构造，不持有编辑器状态，检查器与模板面板共用。 */

import { t } from '../i18n.js';

// 网格吸附（U04）：与画布背景点阵同一步长。步长可按项目习惯切换（10/20/40），
// 存在 localStorage 里，下次打开还是同一档——但它只影响「拖动贴哪一格」，
// 不会把已经摆好的节点重排。
export const GRID_STEPS = [10, 20, 40];
export const GRID_DEFAULT = 20;
export const GRID_KEY = 'icolink.wf.grid';

export function h(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

export function svgEl(tag, attrs = {}) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}

/** 一行「标签 + 控件 + 说明」。控件是表单元素时用 label，否则用 div：
 *  把一组复选框包进 label 会形成嵌套标签，点空白处会误触第一个选项。 */
export function field(label, control, note) {
  const tag = /^(INPUT|TEXTAREA|SELECT)$/.test(control.tagName) ? 'label' : 'div';
  const wrap = h(tag, 'field');
  wrap.append(h('span', '', label));
  wrap.append(control);
  if (note) wrap.append(h('span', 'field-note', note));
  return wrap;
}

export function textInput(value, onInput, attrs = {}) {
  const input = h('input');
  input.type = 'text';
  input.value = value == null ? '' : String(value);
  input.spellcheck = false;
  if (attrs.placeholder) input.placeholder = attrs.placeholder;
  if (attrs.maxLength) input.maxLength = attrs.maxLength;
  input.addEventListener('input', () => onInput(input.value));
  return input;
}

export function numberInput(value, onInput, { min = 0, max = 9999, step = 1 } = {}) {
  const input = h('input');
  input.type = 'number';
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = value == null ? '' : String(value);
  input.inputMode = 'numeric';
  input.addEventListener('input', () => {
    const n = Number(input.value);
    onInput(Number.isFinite(n) ? n : null);
  });
  return input;
}

export function textArea(value, onInput, rows = 4) {
  const area = h('textarea');
  area.rows = rows;
  area.spellcheck = false;
  area.value = value == null ? '' : String(value);
  area.addEventListener('input', () => onInput(area.value));
  return area;
}

export function selectOf(options, value, onChange) {
  const select = h('select');
  for (const item of options) select.append(new Option(item.label, item.value));
  select.value = value == null ? '' : String(value);
  select.addEventListener('change', () => onChange(select.value));
  return select;
}

export function linesOf(value) {
  return String(value || '')
    .split('\n')
    .map((item) => item.trim())
    .filter(Boolean);
}

export function listToText(list) {
  return Array.isArray(list) ? list.join('\n') : '';
}

export function harnessLabel(item) {
  return item.detected ? item.id : `${item.id}${t('（未检测到）')}`;
}

/** 网格步长只接受 10/20/40：别的值会让吸附与背景点阵对不上。 */
export function normalizeGrid(value) {
  const step = Number(value);
  return GRID_STEPS.includes(step) ? step : GRID_DEFAULT;
}

/** 读上次选的步长。localStorage 在隐私模式下会抛，回落默认值即可。 */
export function readStoredGrid() {
  try {
    return normalizeGrid(window.localStorage.getItem(GRID_KEY));
  } catch {
    return GRID_DEFAULT;
  }
}
