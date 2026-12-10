/* icolink · 前端 DOM 小工具
   只放与业务无关的构造 helper：控制器与主入口共用同一份，避免各写一个。 */

/** 建一个元素并一次设好 class / textContent（不拼 HTML 字符串）。 */
export function elem(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
