import test from 'node:test';
import assert from 'node:assert/strict';

import { translateErrorCode } from '../public/error-i18n.js';

/**
 * 全语言：服务端错误码是稳定接口，英文界面按 code 说英文；中文界面保留服务端
 * 那句最具体的说明（它可能带路径、id，比通用文案有用）。
 */

test('英文界面按 code 取英文；中文界面保留服务端原文', () => {
  assert.equal(
    translateErrorCode('browse_forbidden', '这个路径不在项目的工作目录里', 'en'),
    'This path is outside the project workspace.',
  );
  assert.equal(
    translateErrorCode('browse_forbidden', '这个路径不在项目的工作目录里', 'zh'),
    '这个路径不在项目的工作目录里',
  );
});

test('没登记过的 code 也给人一句英文，不把下划线键名丢给用户', () => {
  assert.equal(translateErrorCode('some_new_code', '中文', 'en'), 'Some new code.');
  assert.equal(translateErrorCode('', '中文', 'en'), '中文');
  assert.equal(translateErrorCode(null, '中文', 'en'), '中文');
});

test('英文界面没有 code 时仍回退服务端原文，不返回空串', () => {
  assert.equal(translateErrorCode(undefined, '服务内部错误', 'en'), '服务内部错误');
});
