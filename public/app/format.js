/* icolink · 前端格式化助手
   跨控制器共用的展示层转换：输入服务端原值，输出给人看的字符串。
   这里不碰 DOM、不读写共享状态，所以谁都可以引用。 */

import { t } from '../i18n.js';

/** 体积格式化：产出行、工作空间、共享选择器都用它，够读就行，不做精确换算。 */
export function formatBytes(value) {
  const size = Number(value);
  if (!Number.isFinite(size) || size < 0) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

/* 抽取状态 → 界面文案（P-305）。空串表示不需要提示：`text` 本来就无需抽取。 */
const EXTRACT_STATUS_TEXT = {
  extracted: '已转文本',
  unsupported: '未提取',
  empty: '未抽出正文',
  timeout: '解析超时',
  crashed: '解析失败',
  busy: '解析队列已满',
  too_large: '超过解析上限',
  deadline: '超出本批解析预算',
  write_failed: '正文副本未写成',
  cancelled: '解析已取消',
  // OCR 的四种结局要分开显示：用户需要知道「没引擎」「跑空」「超时」
  // 与「不需要抽取」是四件事，否则只会觉得文件坏了。
  ocr_unavailable: '未装 OCR 引擎',
  ocr_empty: 'OCR 未识别出文字',
  ocr_timeout: 'OCR 超时',
  ocr_failed: 'OCR 失败',
  ocr_budget: '本次 OCR 张数已用完',
};

export function extractLabel(status) {
  const key = EXTRACT_STATUS_TEXT[status];
  return key ? t(key) : '';
}
