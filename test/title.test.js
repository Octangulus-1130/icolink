/**
 * 会话标题概括。
 *
 * 侧栏「最近」原来直接显示用户第一句话，读起来全是「帮我看看…」「请帮我…」，
 * 十二条里九条以「我」开头，扫一眼分不出哪条是哪条。这里锁住三条底线：
 *   1. 客套、主语、语气词必须去掉；
 *   2. 长句只留第一句/主句，不靠硬截断把关键词切掉；
 *   3. 什么都不剩时要退回原文，绝不返回空标题。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { summarizeTitle } from '../src/title.js';

test('去掉开头的客套与语气词尾巴', () => {
  assert.equal(summarizeTitle('帮我看看桌面上有哪些文件'), '桌面上有哪些文件');
  // 「在桌面上」是环境不是任务，短句也要压掉；压完仍要是一条能读的动作短语。
  assert.equal(summarizeTitle('麻烦你各自在桌面上新建一个txt文档看看'), '新建一个txt文档');
});

test('「请帮我」这类叠加客套要连剥两层', () => {
  assert.equal(summarizeTitle('请帮我修复登录页'), '修复登录页');
});

test('只取第一句，后面的补充说明不进标题', () => {
  assert.equal(
    summarizeTitle('1. 把模型选择搬到详情页；2. 修汇总滚动'),
    '把模型选择搬到详情页',
  );
});

test('明显偏长的句子退到第一个逗号，短标题里的逗号保留', () => {
  assert.equal(summarizeTitle('修复登录页的样式问题，按钮错位了'), '修复登录页的样式问题');
  assert.equal(summarizeTitle('上传照片，转成 PDF'), '上传照片，转成 PDF');
});

test('中文按字数截断，末尾带省略号', () => {
  const title = summarizeTitle('把左侧栏的最近历史会话标题改成对应会话首个问题的概括而不是原句');
  assert.ok(title.length <= 23, `标题过长：${title}`);
  assert.ok(title.endsWith('…'));
});

test('英文按词边界截断，不切半个单词', () => {
  const source = 'Please help me refactor the upload handler so it streams files';
  const title = summarizeTitle(source);
  assert.ok(title.endsWith('…'), `没有截断：${title}`);
  assert.ok(title.startsWith('Please help me refactor'), `开头被吃掉：${title}`);

  // 「不切半个单词」不能靠正则猜（so、it、to 都是合法短词），只能验截断点：
  // 去掉省略号后必须是原文前缀，且前缀的下一个字符是空格。
  const body = title.slice(0, -1);
  assert.ok(source.startsWith(body), `不是原文前缀：${title}`);
  assert.equal(source[body.length], ' ', `从单词中间切开了：${title}`);
});

test('Markdown 与 URL 不进标题', () => {
  assert.equal(summarizeTitle('## 修好汇总滚动\n\n见 https://example.com/a/b'), '修好汇总滚动');
});

test('全是代码时退回原文，不返回空串', () => {
  const title = summarizeTitle('```js\nconsole.log(1)\n```');
  assert.ok(title.length > 0);
});

test('空输入返回空串，交给调用方决定占位文案', () => {
  assert.equal(summarizeTitle(''), '');
  assert.equal(summarizeTitle('   \n\t '), '');
});

test('剥到只剩标点时退回第一句，不产出空标题', () => {
  assert.equal(summarizeTitle('请。'), '请。');
});

/* 上面那些锁的是「去掉客套」，下面这些锁的是「概括到什么程度」。
   侧栏一行只放得下十来个汉字，标题只要还是原句的前半截，就仍然是在读句子。 */

test('多条目指令报件数，不把第一件的细节全搬进标题', () => {
  assert.equal(
    summarizeTitle('1. 附件按钮整合；2. 标题概括；3. 模型清单'),
    '附件按钮整合 等 3 项',
  );
  // 两条不算「多条目」：那通常是一件事的两个步骤，报「等 2 项」反而费解。
  assert.equal(summarizeTitle('1. 把模型选择搬到详情页；2. 修汇总滚动'), '把模型选择搬到详情页');
});

test('跳过「用三句话解释一下」这类元话语，也跳过问句', () => {
  assert.equal(
    summarizeTitle('用三句话解释一下：为什么同一个模型在不同任务上表现差异很大。'),
    '模型在不同任务上表现差异',
  );
  assert.equal(summarizeTitle('现在你们能读到这份文件吗，描述一下文件内容'), '描述文件内容');
});

test('长路径只留文件名，方位状语不进标题', () => {
  assert.equal(
    summarizeTitle('在 C://Users//Lenovo//Desktop//icolink-outside-test.txt 里写入 hello 三个字，只做这一件事'),
    '写入 hello 三个字',
  );
});

test('编辑器贴图留下的 @image#1: 占位符不进标题', () => {
  const title = summarizeTitle('@image#1:Clipboard_Screenshot.png 这个按钮的位置不对');
  assert.ok(!title.includes('@image'), `占位符还在：${title}`);
  assert.ok(!title.includes('Clipboard'), `图片路径还在：${title}`);
});

test('截断不停在「的/成/很」这种接不下去的字上', () => {
  const title = summarizeTitle('把左侧栏的最近历史会话标题改成对应会话首个问题的概括而不是原句');
  const body = title.replace(/…$/, '');
  assert.ok(!/[的成很个这那和与]/.test(body.slice(-1)), `停在了半个词上：${title}`);
});

test('编号前面有引子时，取引子后面那一条，并把小数当成数字而不是编号', () => {
  assert.equal(summarizeTitle('步骤 1. 打开设置 2. 关闭代理 3. 重启应用'), '打开设置 等 3 项');
  const version = summarizeTitle('版本要从 1.2.3 升级到 2.0，注意 3.5 秒的超时也要调');
  assert.ok(!version.includes('等'), `把版本号当成编号了：${version}`);
});

test('「顺便…」是补充说明，不该顶掉主句；剥得太狠时宁可整条留着', () => {
  assert.equal(summarizeTitle('请帮我看看这个报错是怎么回事，顺便看看日志'), '报错是怎么回事');
  // 「在服务器上部署」剥掉方位只剩「部署」两个字，反而不像一件事。
  assert.equal(summarizeTitle('在服务器上部署'), '在服务器上部署');
  assert.equal(summarizeTitle('看看日志'), '看看日志');
});

test('编号条目的边界：句号、逗号分隔时也要取第一条、且不把编号留在标题里', () => {
  assert.equal(
    summarizeTitle('修复登录页。1. 把附件按钮合并成一个入口；2. 重写会话标题概括；3. 修复模型清单读取'),
    '把附件按钮合并 等 3 项',
  );
  assert.equal(
    summarizeTitle('1. 附件按钮整合入口。2. 重写会话标题概括。3. 修复模型清单读取'),
    '附件按钮整合入口 等 3 项',
  );
  // 取不到像样的第一条时（这里只有 3 个字）宁可平铺，也不能以「2.」开头。
  assert.equal(summarizeTitle('1. 甲任务，2. 乙任务，3. 丙任务'), '甲任务，乙任务，丙任务');
});

test('代码围栏与分隔线不算任务条目', () => {
  assert.equal(summarizeTitle('帮我看下这个报错：\n```\n- foo\n- bar\n- baz\n```'), '看下这个报错');
  assert.equal(summarizeTitle('---\n请帮我修复登录页'), '修复登录页');
});
