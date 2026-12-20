/* 纯文本 Harness 输出的展示过滤测试。
 *
 * 目标是「Harness 的运行元数据不进正文」：Codex 的启动头 / 参数 / 提示词回显 /
 * hook / tokens used，OpenCode 的模式摘要与 ANSI，Aider 的启动摘要和 Tokens/Cost
 * 页脚，以及普通 CLI 常见的启动参数块。普通正文、普通 Markdown 引用与代码围栏
 * 里的内容必须原样保留；报错与 stderr 诊断不能被吞。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createOutputFilter, filterOutputText } from '../src/output-filter.js';
import { executeHarness } from '../src/runner.js';

const CODEX_PROMPT = '【协作上下文】\n这是被回显的提示词，不该出现在输出卡片里。';

const CODEX_OUTPUT = [
  'Reading additional input from stdin...',
  'OpenAI Codex v0.167.0-alpha.3.2',
  '--------',
  'workdir: D:\\AI-works\\icolink\\test1',
  'model: Qwen',
  'provider: custom',
  'approval: never',
  'sandbox: danger-full-access',
  'reasoning effort: medium',
  'reasoning summaries: none',
  'session id: 01a291c2-8f99-7093-9440-5946bf820786',
  '--------',
  'user',
  ...CODEX_PROMPT.split('\n'),
  'hook: SessionStart',
  'hook: SessionStart Completed',
  'codex',
  '',
  '## 结论',
  '',
  '可用。',
  '',
  '```knowledge',
  '{"type":"fact","content":"x"}',
  '```',
  'hook: Stop',
  'hook: Stop Completed',
  'tokens used',
  '10,370',
].join('\n');

const CODEX_VISIBLE = [
  '## 结论',
  '',
  '可用。',
  '',
  '```knowledge',
  '{"type":"fact","content":"x"}',
  '```',
  '',
].join('\n');

const CODEX_OPTIONS = { prompt: CODEX_PROMPT };

test('纯文本过滤：Codex 启动头、参数、提示词回显、hook 与 tokens used 全部隐藏', () => {
  assert.equal(filterOutputText(CODEX_OUTPUT, CODEX_OPTIONS), CODEX_VISIBLE);
});

test('纯文本过滤：逐字符 / 小块分片与整段过滤结果一致', () => {
  const expected = filterOutputText(CODEX_OUTPUT, CODEX_OPTIONS);
  for (const size of [1, 2, 7, 13]) {
    const filter = createOutputFilter(CODEX_OPTIONS);
    let out = '';
    for (let index = 0; index < CODEX_OUTPUT.length; index += size) {
      out += filter.push(CODEX_OUTPUT.slice(index, index + size));
    }
    out += filter.flush();
    assert.equal(out, expected, `分片大小 ${size} 结果应一致`);
  }
});

test('纯文本过滤：Codex 失败时保留错误行，不吞诊断', () => {
  const failed =
    'Reading additional input from stdin...\nNot inside a trusted directory and --skip-git-repo-check was not specified.\n';
  assert.equal(
    filterOutputText(failed),
    'Not inside a trusted directory and --skip-git-repo-check was not specified.\n',
  );
  const headerThenError = [
    'OpenAI Codex v0.167.0-alpha.3.2',
    '--------',
    'model: Qwen',
    '--------',
    'Error: invalid api key',
  ].join('\n');
  assert.equal(filterOutputText(headerThenError), 'Error: invalid api key');
  // 两个分隔线之间的未知键（新版本可能新增）也一并隐藏。
  const unknownKey = [
    'OpenAI Codex v0.167.0-alpha.3.2',
    '--------',
    'model: Qwen',
    'future-flag: on',
    '--------',
    'user',
    '提示词回显',
    'codex',
    '正文',
  ].join('\n');
  assert.equal(filterOutputText(unknownKey, { prompt: '提示词回显' }), '正文');
});

test('纯文本过滤：提示词回显后出现报错时，报错必须放行', () => {
  const afterEcho = [
    'OpenAI Codex v0.167.0-alpha.3.2',
    '--------',
    'model: Qwen',
    '--------',
    'user',
    ...CODEX_PROMPT.split('\n'),
    'Error: 401 Unauthorized: invalid api key',
  ].join('\n');
  assert.equal(filterOutputText(afterEcho, CODEX_OPTIONS), 'Error: 401 Unauthorized: invalid api key');
});

test('纯文本过滤：提示词本身含独立 codex 行时仍按回显处理，不被提前当成结束标记', () => {
  const prompt = '第一行\ncodex\n第三行';
  const output = [
    'OpenAI Codex v0.167.0-alpha.3.2',
    '--------',
    'model: Qwen',
    '--------',
    'user',
    ...prompt.split('\n'),
    'hook: SessionStart',
    'codex',
    '答案',
  ].join('\n');
  assert.equal(filterOutputText(output, { prompt }), '答案');
});

test('纯文本过滤：答案正文里的独立 user / codex 行原样保留', () => {
  const output = [
    'OpenAI Codex v0.167.0-alpha.3.2',
    '--------',
    'model: Qwen',
    '--------',
    'user',
    ...CODEX_PROMPT.split('\n'),
    'hook: Stop',
    'codex',
    'Intro',
    'user',
    'next',
    'codex',
    'more',
  ].join('\n');
  assert.equal(filterOutputText(output, CODEX_OPTIONS), 'Intro\nuser\nnext\ncodex\nmore');
  // 答案第一行就是独立 user 时也不能被当成回显起点吞掉。
  const firstUser = [
    'OpenAI Codex v0.167.0-alpha.3.2',
    '--------',
    'model: Qwen',
    '--------',
    'user',
    ...CODEX_PROMPT.split('\n'),
    'codex',
    'user',
    'next',
  ].join('\n');
  assert.equal(filterOutputText(firstUser, CODEX_OPTIONS), 'user\nnext');
});

test('纯文本过滤：Codex 头部的大写参数键也隐藏，诊断键名排除', () => {
  const output = [
    'OpenAI Codex v0.167.0-alpha.3.2',
    '--------',
    'Model: Qwen',
    'Provider: custom',
    '--------',
    'user',
    'line1',
    'line2',
    'codex',
    'Answer',
  ].join('\n');
  assert.equal(filterOutputText(output, { prompt: 'line1\nline2' }), 'Answer');
  const diagnostic = [
    'OpenAI Codex v0.167.0-alpha.3.2',
    '--------',
    'Model: Qwen',
    'Error: invalid api key',
  ].join('\n');
  assert.match(filterOutputText(diagnostic), /Error: invalid api key/);
});

test('纯文本过滤：未终止 / 畸形 ANSI 序列不吞后面的正文与诊断', () => {
  assert.equal(
    filterOutputText('before\u001b]0;title\nError: invalid api key\n'),
    'before\nError: invalid api key\n',
  );
  assert.equal(
    filterOutputText('before\u001b[123\nError: invalid api key\n'),
    'before\nError: invalid api key\n',
  );
  assert.equal(filterOutputText('before\u001b]0;unterminated'), 'before');
  assert.equal(filterOutputText('before\u001b[38;2;1;2\nOK\n'), 'before\nOK\n');
});

test('纯文本过滤：启动头参数块里出现 429 等诊断时放行，不整段吞掉', () => {
  const output = ['OpenAI Codex v0.167.0-alpha.3.2', '--------', 'model: Qwen', '429 Too Many Requests'].join(
    '\n',
  );
  const cleaned = filterOutputText(output);
  assert.match(cleaned, /429 Too Many Requests/);
  assert.ok(!cleaned.includes('model: Qwen'));
});

test('纯文本过滤：同一流里先有警告再出现 Codex 参数块时，参数块仍被隐藏', () => {
  const output = [
    'WARN something before header',
    'OpenAI Codex v0.167.0-alpha.3.2',
    '--------',
    'workdir: D:\\work',
    'model: Qwen',
    '--------',
    'Error: late failure',
  ].join('\n');
  const cleaned = filterOutputText(output);
  assert.match(cleaned, /WARN something before header/);
  assert.match(cleaned, /Error: late failure/);
  assert.ok(!cleaned.includes('workdir:'));
  assert.ok(!cleaned.includes('model: Qwen'));
});

test('纯文本过滤：其他 CLI 的纯版本横幅隐藏在开头', () => {
  assert.equal(filterOutputText('Claude Code v2.1.0\n## 结论\n可用\n'), '## 结论\n可用\n');
  assert.equal(
    filterOutputText('Claude Code v2.1.0 supports streaming\n'),
    'Claude Code v2.1.0 supports streaming\n',
  );
});

test('纯文本过滤：OpenCode 的 ANSI 与模式/模型摘要行隐藏，正文与命令回显保留', () => {
  const opencode =
    '\u001b[0m\r\n> build · deepseek-v4.1-flash-free\r\n\u001b[0m$ \u001b[0mGet-Location\r\nD:\\work\r\n> build · deepseek-v4.1-flash-free\r\n## 结论\r\n可用\r\n';
  assert.equal(filterOutputText(opencode), '$ Get-Location\nD:\\work\n## 结论\n可用\n');
});

test('纯文本过滤：ANSI 转义被拆到两个 chunk 也不影响正文', () => {
  const filter = createOutputFilter();
  let out = filter.push('前文 \u001b[');
  out += filter.push('32m好的\u001b[0m');
  out += filter.flush();
  assert.equal(out, '前文 好的');
});

test('纯文本过滤：带冒号参数的 CSI、OSC 标题序列与裸 CR 都能洗掉', () => {
  assert.equal(filterOutputText('\u001b[38:2:255:0:0mred\u001b[0m post\n'), 'red post\n');
  assert.equal(filterOutputText('\u001b]0;title\u0007ok\n'), 'ok\n');
  assert.equal(filterOutputText('a\rb\rc\r\nd'), 'a\nb\nc\nd');
  const filter = createOutputFilter();
  const out = [
    filter.push('a\r'),
    filter.push('\nb\u001b]0;ti'),
    filter.push('tle\u0007c'),
    filter.flush(),
  ].join('');
  assert.equal(out, 'a\nbc');
});

test('纯文本过滤：Aider 启动摘要与 Tokens/Cost 页脚隐藏', () => {
  const aider = [
    'Aider v0.86.1',
    'Model: gpt-4o with diff edit format',
    'Git repo: .git with 10 files',
    'Repo-map: using 4096 tokens',
    '## 结论',
    '完成',
    'Tokens: 2.3k sent, 456 received.',
    'Cost: $0.01 message, $0.00 session.',
  ].join('\n');
  assert.equal(filterOutputText(aider), '## 结论\n完成\n');
  const warned = [
    'Warning: something',
    'Aider v0.86.1',
    'Model: gpt-4o with diff edit format',
    'Git repo: .git with 10 files',
    'Repo-map: using 4096 tokens',
    '## 结论',
    '完成',
  ].join('\n');
  assert.equal(filterOutputText(warned), 'Warning: something\n## 结论\n完成');
});

test('纯文本过滤：通用启动参数块隐藏，单行参数样式与 YAML front matter 保留', () => {
  assert.equal(filterOutputText('Model: GPT-4\nProvider: openai\nApproval: never\n正文\n'), '正文\n');
  assert.equal(filterOutputText('--------\nModel: A\nProvider: B\n--------\n正文\n'), '正文\n');
  assert.equal(filterOutputText('Model: GPT-4'), 'Model: GPT-4', '只有一行不能当参数块吞掉');
  assert.equal(
    filterOutputText('Model: GPT-4\n正文\n'),
    'Model: GPT-4\n正文\n',
    '单行参数样式后面直接是正文时保留',
  );
  const frontMatter = '---\nname: foo\nversion: 1.0\n---\nBody\n';
  assert.equal(filterOutputText(frontMatter), frontMatter, '普通 YAML front matter 不能丢');
  const configFrontMatter = '---\nmodel: foo\nprovider: bar\n---\nBody\n';
  assert.equal(
    filterOutputText(configFrontMatter),
    configFrontMatter,
    '含 model/provider 的 front matter 也不能当启动参数块',
  );
});

test('纯文本过滤：普通 Markdown 引用与正文里的键值行不被误删', () => {
  assert.equal(
    filterOutputText('> build the project first\n> 引用一句\n正文\n'),
    '> build the project first\n> 引用一句\n正文\n',
  );
  assert.equal(
    filterOutputText('答案\nModel: custom value\nProvider: custom\n'),
    '答案\nModel: custom value\nProvider: custom\n',
  );
  const hookNoSpace = '答案\nhook:pre-commit\n正文\n';
  assert.equal(filterOutputText(hookNoSpace, { channel: 'err' }), hookNoSpace);
  const filter = createOutputFilter({ channel: 'err' });
  let streamed = '';
  for (const ch of hookNoSpace) streamed += filter.push(ch);
  streamed += filter.flush();
  assert.equal(streamed, hookNoSpace, 'hook: 无空格的整段/分块结果要一致');
});

test('纯文本过滤：代码围栏里的 hook / tokens used / 模式摘要示例原样保留', () => {
  const fenced = '说明\n```yaml\nhook: pre-commit\ntokens used\n42\n> build · x\n```\n正文';
  assert.equal(filterOutputText(fenced, { channel: 'err' }), fenced);
  for (const size of [1, 2, 5, 7, 17]) {
    const filter = createOutputFilter({ channel: 'err' });
    let out = '';
    for (let index = 0; index < fenced.length; index += size) {
      out += filter.push(fenced.slice(index, index + size));
    }
    out += filter.flush();
    assert.equal(out, fenced, `代码围栏分片大小 ${size} 结果应一致`);
  }
});

test('纯文本过滤：tokens used 后的计数行隐藏，非数字行照常显示且分块一致', () => {
  assert.equal(filterOutputText('答案\ntokens used\n10,370\n下一段\n', { channel: 'err' }), '答案\n下一段\n');
  assert.equal(filterOutputText('答案\ntokens used\n下一段\n', { channel: 'err' }), '答案\n下一段\n');
  const mixed = '答案\ntokens used\n10,370 tokens\n42\nend\n';
  const whole = filterOutputText(mixed, { channel: 'err' });
  const filter = createOutputFilter({ channel: 'err' });
  let streamed = '';
  for (const ch of mixed) streamed += filter.push(ch);
  streamed += filter.flush();
  assert.equal(whole, '答案\n10,370 tokens\n42\nend\n');
  assert.equal(streamed, whole, '分块与整段的 skipNumber 复位要一致');
});

test('纯文本过滤：普通正文立即流式输出，不等换行', () => {
  const filter = createOutputFilter();
  assert.equal(filter.push('你好，'), '你好，');
  assert.equal(filter.push('世界'), '世界');
  assert.equal(filter.flush(), '');
  assert.equal(filterOutputText(''), '');
});

test('纯文本过滤：超长候选行与超长 ANSI 片段按线性处理，不阻塞事件循环', () => {
  const long = `\`${'x'.repeat(80_000)}`;
  const filter = createOutputFilter();
  const started = Date.now();
  let out = '';
  for (let index = 0; index < long.length; index += 1) out += filter.push(long[index]);
  out += filter.flush();
  assert.equal(out, long);
  assert.ok(Date.now() - started < 2_000, '超长单行不应退化成二次复杂度');

  const ansi = `\u001b[38:2:255:0:0m${'x'.repeat(50_000)}\n`;
  const ansiStarted = Date.now();
  assert.equal(filterOutputText(ansi), `${'x'.repeat(50_000)}\n`);
  assert.ok(Date.now() - ansiStarted < 1_000, '超长正文加 ANSI 前缀不应阻塞');

  const malformed = `\u001b[38:2:${'1'.repeat(50_000)}\nbody\n`;
  const malformedStarted = Date.now();
  const malformedOut = filterOutputText(malformed);
  assert.match(malformedOut, /body\n$/, '超长畸形 CSI 中止后仍要保留后面的正文');
  assert.ok(Date.now() - malformedStarted < 1_000, '超长 ANSI 参数流不应阻塞');
});

test('runner 接线：纯文本 Harness 的启动参数与状态行不进入 result.output / onChunk', async () => {
  const script = `process.stdout.write(${JSON.stringify(CODEX_OUTPUT)});`;
  const chunks = [];
  const rawStderr = [];
  const result = await executeHarness({
    harness: {
      id: 'codex-test',
      name: 'Codex Test',
      monogram: 'CX',
      command: process.execPath,
      args: ['-e', script],
      promptMode: 'stdin',
      streamFormat: 'plain',
      timeoutMs: 20_000,
    },
    prompt: CODEX_PROMPT,
    cwd: process.cwd(),
    envPassthrough: [],
    onChunk: (text, stream) => chunks.push([stream, text]),
    onStderr: (text) => rawStderr.push(text),
  });
  assert.equal(result.state, 'COMPLETED');
  // 展示输出去掉 knowledge 提交块；知识空间收集用的原文快照仍保留它。
  const visible = '## 结论\n\n可用。\n\n';
  assert.equal(result.output, visible);
  assert.match(result.knowledgeSource, /```knowledge\n\{"type":"fact","content":"x"\}\n```/);
  const streamed = chunks.map((item) => item[1]).join('');
  assert.equal(streamed, visible);
  assert.ok(!streamed.includes('OpenAI Codex'), '启动头不应流到界面');
  assert.ok(!streamed.includes('workdir:'), '参数行不应流到界面');
  assert.ok(!streamed.includes('提示词回显'), '提示词回显不应流到界面');
  assert.ok(!streamed.includes('```knowledge'), 'knowledge 提交块不应流到界面');
  // stdout 不产生 stderr 副本，onStderr 不应被误调用。
  assert.equal(rawStderr.join(''), '');
});

test('runner 接线：onStderr 收到脱敏后、展示过滤前的诊断副本', async () => {
  const raw = 'hook: Stop\nError: 401 Unauthorized: invalid api key\n';
  const script = `process.stderr.write(${JSON.stringify(raw)});`;
  const rawStderr = [];
  const result = await executeHarness({
    harness: {
      id: 'plain-test',
      name: 'Plain Test',
      monogram: 'PT',
      command: process.execPath,
      args: ['-e', script],
      promptMode: 'stdin',
      streamFormat: 'plain',
      timeoutMs: 20_000,
    },
    prompt: 'hi',
    cwd: process.cwd(),
    envPassthrough: [],
    onStderr: (text) => rawStderr.push(text),
  });
  assert.equal(result.state, 'FAILED');
  assert.match(rawStderr.join(''), /hook: Stop/);
  assert.match(rawStderr.join(''), /401 Unauthorized/);
  assert.ok(!result.output.includes('hook: Stop'));
  assert.match(result.output, /401 Unauthorized/);
});

test('runner 接线：stdout / stderr 各自过滤，stderr 早到的警告不会让 Codex 参数块漏出', async () => {
  const script = [
    `process.stderr.write('WARN codex_core: noisy\\n');`,
    `process.stdout.write(${JSON.stringify(CODEX_OUTPUT)});`,
  ].join(' ');
  const result = await executeHarness({
    harness: {
      id: 'codex-test',
      name: 'Codex Test',
      monogram: 'CX',
      command: process.execPath,
      args: ['-e', script],
      promptMode: 'stdin',
      streamFormat: 'plain',
      timeoutMs: 20_000,
    },
    prompt: CODEX_PROMPT,
    cwd: process.cwd(),
    envPassthrough: [],
  });
  assert.equal(result.state, 'COMPLETED');
  assert.match(result.output, /WARN codex_core: noisy/);
  assert.match(result.output, /## 结论/);
  assert.ok(!result.output.includes('workdir:'), '参数块不应因为 stderr 先有警告而漏出');
  assert.ok(!result.output.includes('OpenAI Codex'), '启动头不应漏出');
  assert.ok(!result.output.includes('提示词回显'));
});

test('runner 接线：未结构化 stderr 里的状态行同样过滤，普通诊断保留', async () => {
  const script = [
    "process.stderr.write('hook: Stop\\n');",
    "process.stdout.write('正常回答\\n');",
    "process.stderr.write('warning: something\\n');",
  ].join(' ');
  const result = await executeHarness({
    harness: {
      id: 'plain-test',
      name: 'Plain Test',
      monogram: 'PT',
      command: process.execPath,
      args: ['-e', script],
      promptMode: 'stdin',
      streamFormat: 'plain',
      timeoutMs: 20_000,
    },
    prompt: 'hi',
    cwd: process.cwd(),
    envPassthrough: [],
  });
  assert.equal(result.state, 'COMPLETED');
  assert.ok(!result.output.includes('hook: Stop'), 'stderr 的 hook 行也不该出现');
  assert.match(result.output, /正常回答/);
  assert.match(result.output, /warning: something/);
});

test('runner 接线：提示词回显后延迟输出到 stderr 的鉴权报错不能被吞', async () => {
  const echoOnly = `${[
    'OpenAI Codex v0.167.0-alpha.3.2',
    '--------',
    'model: Qwen',
    '--------',
    'user',
    ...CODEX_PROMPT.split('\n'),
  ].join('\n')}\n`;
  const script = `process.stdout.write(${JSON.stringify(echoOnly)}); setTimeout(() => { process.stderr.write('Error: 401 Unauthorized: invalid api key\\n'); process.exitCode = 1; }, 50);`;
  const result = await executeHarness({
    harness: {
      id: 'codex-test',
      name: 'Codex Test',
      monogram: 'CX',
      command: process.execPath,
      args: ['-e', script],
      promptMode: 'stdin',
      streamFormat: 'plain',
      timeoutMs: 20_000,
    },
    prompt: CODEX_PROMPT,
    cwd: process.cwd(),
    envPassthrough: [],
  });
  assert.equal(result.state, 'FAILED');
  assert.match(result.output, /401 Unauthorized/);
});

test('runner 接线：stdout 半行与 stderr 状态行交错时不会拼在一起', async () => {
  const script =
    "process.stdout.write('Hello wor'); setTimeout(() => { process.stderr.write('hook: Stop\\n'); setTimeout(() => { process.stdout.write('ld\\n'); }, 30); }, 30);";
  const result = await executeHarness({
    harness: {
      id: 'plain-test',
      name: 'Plain Test',
      monogram: 'PT',
      command: process.execPath,
      args: ['-e', script],
      promptMode: 'stdin',
      streamFormat: 'plain',
      timeoutMs: 20_000,
    },
    prompt: 'hi',
    cwd: process.cwd(),
    envPassthrough: [],
  });
  assert.equal(result.state, 'COMPLETED');
  assert.equal(result.output, 'Hello world\n');
});

test('runner 接线：没有换行的单行输出在 close 判定前 flush，不再误报空输出', async () => {
  const script = "process.stdout.write('Model: GPT-4');";
  const result = await executeHarness({
    harness: {
      id: 'plain-test',
      name: 'Plain Test',
      monogram: 'PT',
      command: process.execPath,
      args: ['-e', script],
      promptMode: 'stdin',
      streamFormat: 'plain',
      timeoutMs: 20_000,
    },
    prompt: 'hi',
    cwd: process.cwd(),
    envPassthrough: [],
  });
  assert.equal(result.state, 'COMPLETED');
  assert.equal(result.output, 'Model: GPT-4');
});

test('runner 接线：提示词含可脱敏内容时，回显仍被整体隐藏', async () => {
  const prompt = '配置示例：postgres://user:pass@db.local/app\nkey=sk-abcdefghijklmnopqrstuvwxyz012345';
  const output = `${[
    'OpenAI Codex v0.167.0-alpha.3.2',
    '--------',
    'model: Qwen',
    '--------',
    'user',
    ...prompt.split('\n'),
    'hook: SessionStart',
    'codex',
    'Answer',
  ].join('\n')}\n`;
  const script = `process.stdout.write(${JSON.stringify(output)});`;
  const result = await executeHarness({
    harness: {
      id: 'codex-test',
      name: 'Codex Test',
      monogram: 'CX',
      command: process.execPath,
      args: ['-e', script],
      promptMode: 'stdin',
      streamFormat: 'plain',
      timeoutMs: 20_000,
    },
    prompt,
    cwd: process.cwd(),
    envPassthrough: [],
  });
  assert.equal(result.state, 'COMPLETED');
  assert.equal(result.output, 'Answer\n');
  assert.ok(!result.output.includes('postgres://'));
  assert.ok(!result.output.includes('sk-'));
});

test('runner 接线：提示词末行带长 Bearer 令牌时，回显仍被整体隐藏', async () => {
  const prompt = `Authorization: Bearer ${'a'.repeat(120)}`;
  const output = `${[
    'OpenAI Codex v0.167.0-alpha.3.2',
    '--------',
    'model: Qwen',
    '--------',
    'user',
    prompt,
    'hook: SessionStart',
    'codex',
    'Answer',
  ].join('\n')}\n`;
  const script = `process.stdout.write(${JSON.stringify(output)});`;
  const result = await executeHarness({
    harness: {
      id: 'codex-test',
      name: 'Codex Test',
      monogram: 'CX',
      command: process.execPath,
      args: ['-e', script],
      promptMode: 'stdin',
      streamFormat: 'plain',
      timeoutMs: 20_000,
    },
    prompt,
    cwd: process.cwd(),
    envPassthrough: [],
  });
  assert.equal(result.state, 'COMPLETED');
  assert.equal(result.output, 'Answer\n');
  assert.ok(!result.output.includes('Authorization'));
  assert.ok(!result.output.includes('Bearer'));
});

test('runner 接线：被 ANSI 切开的密钥在脱敏前拼回，不会被展示过滤器重组泄出', async () => {
  const line = 'key=sk-abcdefghij\u001b[31mklmnopqrstuvwxyz012345\n';
  const script = `process.stdout.write(${JSON.stringify(line)});`;
  const result = await executeHarness({
    harness: {
      id: 'plain-test',
      name: 'Plain Test',
      monogram: 'PT',
      command: process.execPath,
      args: ['-e', script],
      promptMode: 'stdin',
      streamFormat: 'plain',
      timeoutMs: 20_000,
    },
    prompt: 'hi',
    cwd: process.cwd(),
    envPassthrough: [],
  });
  assert.equal(result.state, 'COMPLETED');
  assert.ok(!result.output.includes('sk-'), '密钥明文不能出现在输出里');
  assert.match(result.output, /\[已隐藏:OpenAI 密钥\]/);
});
