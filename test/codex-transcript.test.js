import test from 'node:test';
import assert from 'node:assert/strict';

import { createOutputFilter, filterOutputText } from '../src/output-filter.js';
import { executeHarness } from '../src/runner.js';
import { hookParts, isDiagnosticLine } from '../src/codex-protocol.js';

const POWERSHELL_COMMAND =
  '"C:\\\\Windows\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe" -Command \'Get-ChildItem -Force\' in D:\\AI-works\\icolink\\test1';
const SECOND_COMMAND =
  '"C:\\\\Windows\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe" -Command \'Get-Location\' in D:\\AI-works\\icolink\\test1';
const PROMPT = '查看当前目录';

function transcriptLines(answerLines) {
  return [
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
    'session id: 01a29334-52d9-7b30-a66c-e40bb9dbccdf',
    '--------',
    'user',
    PROMPT,
    'hook: SessionStart',
    'hook: SessionStart Completed',
    'hook: PreToolUse',
    'hook: PreToolUse Completed',
    'exec',
    POWERSHELL_COMMAND,
    ' succeeded in 141ms:',
    'hook: PostToolUse',
    'hook: PostToolUse Completed',
    'hook: PreToolUse',
    'hook: PreToolUse Completed',
    'exec',
    SECOND_COMMAND,
    ' succeeded in 164ms:',
    'Path',
    '----',
    'D:\\AI-works\\icolink\\test1',
    '',
    'hook: PostToolUse',
    'hook: PostToolUse Completed',
    'codex',
    '',
    ...answerLines,
    'hook: Stop',
    'hook: Stop Completed',
    'tokens used',
    '1,694',
  ];
}

const TRANSCRIPT = transcriptLines(['## 结论', '', '完成']).join('\n');
const OPTIONS = { prompt: PROMPT };

test('Codex transcript：exec 工具块、状态行与 codex 标记隐藏，只留最终答案', () => {
  const out = filterOutputText(TRANSCRIPT, OPTIONS);
  assert.equal(out, '## 结论\n\n完成\n');
  assert.ok(!out.includes('exec'));
  assert.ok(!out.includes('succeeded in'));
  assert.ok(!/^codex$/m.test(out));
  assert.ok(!out.includes('Get-ChildItem'), '命令行不应展示');
  assert.ok(!out.includes('D:\\AI-works\\icolink\\test1'), '工具输出不应展示');
});

test('Codex transcript：任意分片大小与整段过滤结果一致', () => {
  const expected = filterOutputText(TRANSCRIPT, OPTIONS);
  for (const size of [1, 2, 7, 13, 64]) {
    const filter = createOutputFilter(OPTIONS);
    let out = '';
    for (let index = 0; index < TRANSCRIPT.length; index += size) {
      out += filter.push(TRANSCRIPT.slice(index, index + size));
    }
    out += filter.flush();
    assert.equal(out, expected, `分片 ${size} 应一致`);
  }
});

test('Codex transcript：工具块之后出现的警告 / ERROR 行仍然保留', () => {
  const lines = transcriptLines([]);
  const insertAt = lines.indexOf('codex');
  lines.splice(insertAt, 0, 'WARN something noisy', 'ERROR: upstream failed');
  const out = filterOutputText(lines.join('\n'), OPTIONS);
  assert.match(out, /WARN something noisy/);
  assert.match(out, /ERROR: upstream failed/);
  assert.ok(!out.includes('exec'));
});

test('Codex transcript：中途运行失败的 warning / ERROR 不被隐藏', () => {
  const failed = [
    'Reading additional input from stdin...',
    'OpenAI Codex v0.167.0-alpha.3.2',
    '--------',
    'model: bogus',
    'provider: custom',
    '--------',
    'user',
    PROMPT,
    'warning: Model metadata not found.',
    'hook: SessionStart',
    'hook: SessionStart Completed',
    'ERROR: Reconnecting... 1/5',
    'ERROR: unexpected status 503 Service Unavailable',
  ].join('\n');
  const out = filterOutputText(failed, OPTIONS);
  assert.match(out, /warning: Model metadata not found\./);
  assert.match(out, /ERROR: Reconnecting\.\.\. 1\/5/);
  assert.match(out, /ERROR: unexpected status 503/);
  assert.ok(!out.includes('model: bogus'));
});

test('runner 接线：Codex stderr transcript 与 stdout 答案去重，exec 块隐藏，knowledge 只留快照', async () => {
  const answer = '## 结论\n\n可用。\n\n```knowledge\n{"type":"fact","content":"x"}\n```';
  const transcript = transcriptLines(answer.split('\n')).join('\n');
  const script = [
    `const transcript = ${JSON.stringify(transcript)};`,
    `process.stderr.write(transcript, () => process.stdout.write(${JSON.stringify(answer)} + '\\n'));`,
  ].join('\n');
  const chunks = [];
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
    prompt: PROMPT,
    cwd: process.cwd(),
    envPassthrough: [],
    onChunk: (text) => chunks.push(text),
  });
  assert.equal(result.state, 'COMPLETED');
  assert.equal(result.output, '## 结论\n\n可用。\n\n');
  assert.equal((result.output.match(/可用。/g) || []).length, 1, '答案不应重复出现两次');
  assert.ok(!result.output.includes('exec'));
  assert.ok(!result.output.includes('succeeded in'));
  assert.ok(!result.output.includes('```knowledge'));
  assert.match(result.knowledgeSource, /```knowledge\n\{"type":"fact","content":"x"\}\n```/);
  assert.equal(chunks.join(''), result.output);
});

test('runner 接线：结构化流的 knowledge 提交块也从展示输出去掉，知识快照保留', async () => {
  const text = '结构化正文\n\n```knowledge\n{"type":"fact","content":"y"}\n```\n';
  const script = `process.stdout.write(${JSON.stringify(`${JSON.stringify({ type: 'text', text })}\n`)});`;
  const chunks = [];
  const result = await executeHarness({
    harness: {
      id: 'dsh-test',
      name: 'DSH Test',
      monogram: 'DS',
      command: process.execPath,
      args: ['-e', script],
      promptMode: 'stdin',
      streamFormat: 'dsh-json',
      timeoutMs: 20_000,
    },
    prompt: 'hi',
    cwd: process.cwd(),
    envPassthrough: [],
    onChunk: (text) => chunks.push(text),
  });
  assert.equal(result.state, 'COMPLETED');
  assert.equal(result.output, '结构化正文\n\n');
  assert.match(result.knowledgeSource, /```knowledge/);
  assert.equal(chunks.join(''), '结构化正文\n\n');
});

async function runChild(script, { streamFormat = 'plain', prompt = PROMPT } = {}) {
  const chunks = [];
  const result = await executeHarness({
    harness: {
      id: 'codex-test',
      name: 'Codex Test',
      monogram: 'CX',
      command: process.execPath,
      args: ['-e', script],
      promptMode: 'stdin',
      streamFormat,
      timeoutMs: 20_000,
    },
    prompt,
    cwd: process.cwd(),
    envPassthrough: [],
    onChunk: (text) => chunks.push(text),
  });
  return { result, chunks };
}

test('Codex transcript：工具输出里的诊断可见，后续工具输出与同名标记行不泄漏', () => {
  const lines = transcriptLines(['答案']);
  const at = lines.lastIndexOf(' succeeded in 164ms:') + 1;
  lines.splice(
    at,
    0,
    'warning: unused variable',
    'SECRET_TOOL_OUTPUT_1',
    'hook: fake',
    'tokens used',
    '42',
    'exec',
    'SECRET_TOOL_OUTPUT_2',
    'codex',
    'SECRET_TOOL_OUTPUT_3',
  );
  const out = filterOutputText(lines.join('\n'), OPTIONS);
  assert.equal(out, 'warning: unused variable\n答案\n');
  assert.ok(!out.includes('SECRET'));
  assert.ok(!out.includes('exec'));
});

test('Codex transcript：答案里的 Error / 代码围栏内 hook、exec、tokens used 不被当作边界', () => {
  const fenced = [
    '## 结论',
    '',
    'Error: 示例报错行',
    '```',
    'hook: SessionStart',
    'exec',
    'tokens used',
    '```',
    '完成',
  ];
  assert.equal(filterOutputText(transcriptLines(fenced).join('\n'), OPTIONS), `${fenced.join('\n')}\n`);
  assert.equal(
    filterOutputText(transcriptLines(['Error: 示例报错行', '完成']).join('\n'), OPTIONS),
    'Error: 示例报错行\n完成\n',
  );
});

test('Codex transcript：超长命令行仍按工具块隐藏，不回退展示', () => {
  const longCommand = `"/bin/sh" -c '${'a'.repeat(9000)}' in /tmp/a`;
  const lines = transcriptLines(['完成']);
  lines[lines.indexOf(SECOND_COMMAND)] = longCommand;
  assert.equal(filterOutputText(lines.join('\n'), OPTIONS), '完成\n');
});

test('runner 接线：stderr-only 回答里的 knowledge 提交块被去掉，快照保留条目', async () => {
  const answerLines = [
    '## 结论',
    '',
    '来自 stderr',
    '',
    '```knowledge',
    '{"type":"fact","content":"err-fact"}',
    '```',
  ];
  const transcript = transcriptLines(answerLines).join('\n');
  const script = `process.stderr.write(${JSON.stringify(transcript)});`;
  const { result } = await runChild(script);
  assert.equal(result.state, 'COMPLETED');
  assert.equal(result.output, '## 结论\n\n来自 stderr\n\n');
  assert.ok(!result.output.includes('```knowledge'));
  assert.match(result.knowledgeSource, /err-fact/);
});

test('runner 接线：stdout 只有 knowledge 块时，stderr 回答体作为兜底展示', async () => {
  const answerLines = [
    '## 结论',
    '',
    '来自 stderr',
    '```knowledge',
    '{"type":"fact","content":"err-fact"}',
    '```',
  ];
  const transcript = transcriptLines(answerLines).join('\n');
  const stdoutText = '```knowledge\n{"type":"fact","content":"out-fact"}\n```\n';
  const script = [
    `process.stderr.write(${JSON.stringify(transcript)});`,
    `process.stdout.write(${JSON.stringify(stdoutText)});`,
  ].join(' ');
  const { result } = await runChild(script);
  assert.match(result.output, /来自 stderr/);
  assert.ok(!result.output.includes('```knowledge'));
  assert.match(result.knowledgeSource, /out-fact/);
  assert.match(result.knowledgeSource, /err-fact/);
});

test('runner 接线：stdout 只有警告行时不会把 stderr 回答体误判为重复而丢掉', async () => {
  const transcript = transcriptLines(['完成']).join('\n');
  const script = [
    `process.stderr.write(${JSON.stringify(transcript)});`,
    `process.stdout.write('WARN stdout warning\\n');`,
  ].join(' ');
  const { result } = await runChild(script);
  assert.match(result.output, /WARN stdout warning/);
  assert.equal((result.output.match(/完成/g) || []).length, 1, '答案应保留且只出现一次');
});

test('runner 接线：答案含 Error: 行时 stdout/stderr 仍只保留一份答案', async () => {
  const answerText = '## 结论\n\nError: 示例报错行\n完成';
  const transcript = transcriptLines(answerText.split('\n')).join('\n');
  const script = [
    `process.stderr.write(${JSON.stringify(transcript)});`,
    `process.stdout.write(${JSON.stringify(`${answerText}\n`)});`,
  ].join(' ');
  const { result } = await runChild(script);
  assert.equal(result.output, '## 结论\n\nError: 示例报错行\n完成\n');
});

test('runner 接线：结构化 sub 流里的 knowledge 提交块从展示去掉、知识快照保留', async () => {
  const event = {
    type: 'assistant',
    parent_tool_use_id: 'tool_1',
    message: {
      id: 'msg_sub1',
      content: [
        {
          type: 'text',
          text: '子代理正文\n\n```knowledge\n{"type":"fact","content":"sub-fact"}\n```\n',
        },
      ],
    },
  };
  const script = `process.stdout.write(${JSON.stringify(`${JSON.stringify(event)}\n`)});`;
  const { result } = await runChild(script, { streamFormat: 'claude-json', prompt: 'hi' });
  assert.equal(result.state, 'COMPLETED');
  assert.equal(result.output, '子代理正文\n\n');
  assert.match(result.knowledgeSource, /sub-fact/);
});

test('Codex transcript：工具输出里的普通权限字样不泄漏，诊断必须行首命中', () => {
  const lines = transcriptLines(['答案']);
  const at = lines.lastIndexOf(' succeeded in 164ms:') + 1;
  lines.splice(at, 0, 'SECRET permission denied value', 'SECRET unauthorized', '401 Unauthorized');
  const out = filterOutputText(lines.join('\n'), OPTIONS);
  assert.match(out, /401 Unauthorized/);
  assert.ok(!out.includes('SECRET'));
  assert.equal(out, '401 Unauthorized\n答案\n');
});

test('Codex transcript：工具输出里 codex + 空行不会切入回答体，真实标记仍被识别', () => {
  const lines = transcriptLines(['答案']);
  const at = lines.indexOf('hook: PostToolUse');
  lines.splice(at, 0, 'codex', '', 'SECRET_TOOL_AFTER_CODEX');
  const out = filterOutputText(lines.join('\n'), OPTIONS);
  assert.equal(out, '答案\n');
  assert.ok(!out.includes('SECRET'));
});

test('Codex transcript：有 hook 边界时 codex 后没有空行也能进入回答体', () => {
  const transcript = transcriptLines(['Answer']).join('\n').replace('codex\n\nAnswer', 'codex\nAnswer');
  assert.equal(filterOutputText(transcript, OPTIONS), 'Answer\n');
});

test('Codex transcript：无 hook 时用下一行是否空行区分真实 codex 标记与工具输出同名行', () => {
  const noHook = (tail) =>
    [
      'OpenAI Codex v0.167.0-alpha.3.2',
      '--------',
      'model: Qwen',
      '--------',
      'user',
      PROMPT,
      'exec',
      '"/bin/sh" -c X in /tmp/a',
      ' succeeded in 1ms:',
      'tool output',
      ...tail,
    ].join('\n');
  assert.equal(filterOutputText(noHook(['codex', '', 'Answer', 'tokens used', '10']), OPTIONS), 'Answer\n');
  assert.ok(!filterOutputText(noHook(['codex', 'SECRET_TOOL']), OPTIONS).includes('SECRET_TOOL'));
  assert.equal(filterOutputText(noHook(['codex', '', 'SECRET_TOOL']), OPTIONS), '');
});

test('Codex transcript：failed in 状态行与 4xx/5xx 诊断区分，失败状态行不展示', () => {
  const lines = transcriptLines(['答案']);
  lines[lines.indexOf(' succeeded in 164ms:')] = ' failed in 12ms:';
  const out = filterOutputText(lines.join('\n'), OPTIONS);
  assert.equal(out, '答案\n');
  assert.ok(!out.includes('failed in'));
  const failedOnly = [
    'OpenAI Codex v0.167.0-alpha.3.2',
    '--------',
    'model: Qwen',
    '--------',
    'user',
    PROMPT,
    'exec',
    '"/bin/sh" -c X in /tmp/a',
    ' failed in 12ms:',
    'tool output',
    'codex',
    '',
    'final',
    'tokens used',
    '10',
  ].join('\n');
  assert.equal(filterOutputText(failedOnly, OPTIONS), 'final\n');
});

test('Codex transcript：hook 失败也结束工具阶段，后续 codex 回答不丢且失败行只出现一次', () => {
  const lines = transcriptLines(['答案']);
  const hookIndex = lines.indexOf('hook: PostToolUse Completed');
  lines[hookIndex] = 'hook: PostToolUse Failed';
  lines.splice(hookIndex, 0, 'hook: PostToolUse');
  const transcript = lines.join('\n');
  assert.equal(filterOutputText(transcript, OPTIONS), 'hook: PostToolUse Failed\n答案\n');
});

test('Codex transcript：只有 SessionStart hook 时工具后回答仍能识别', async () => {
  const lines = [
    'OpenAI Codex v0.167.0-alpha.3.2',
    '--------',
    'model: Qwen',
    '--------',
    'user',
    PROMPT,
    'hook: SessionStart',
    'hook: SessionStart Completed',
    'exec',
    '"/bin/sh" -c X in /tmp/a',
    ' succeeded in 1ms:',
    'tool output',
    'codex',
    '',
    '答案',
    'tokens used',
    '10',
  ].join('\n');
  assert.equal(filterOutputText(lines, OPTIONS), '答案\n');
});

function toolTailTranscript(tail) {
  return [
    'OpenAI Codex v0.167.0-alpha.3.2',
    '--------',
    'model: Qwen',
    '--------',
    'user',
    PROMPT,
    'hook: SessionStart',
    'hook: SessionStart Completed',
    'exec',
    '"/bin/sh" -c X in /tmp/a',
    ' succeeded in 1ms:',
    'tool output',
    ...tail,
  ].join('\n');
}

test('Codex transcript：暂定回答里的伪造 tokens used 不再绕过 fail-closed', () => {
  const leaked = toolTailTranscript([
    'codex',
    '',
    'SECRET_TOOL_LINE',
    'tokens used',
    '10',
    'more tool output',
    'still tool output',
  ]);
  assert.equal(filterOutputText(leaked, OPTIONS), '');
  // 真实无 hook 尾部：tokens used 后只有计数，答案仍正常释放。
  const genuine = toolTailTranscript(['codex', '', 'Answer', 'tokens used', '10']);
  assert.equal(filterOutputText(genuine, OPTIONS), 'Answer\n');
});

test('Codex transcript：暂定回答里的伪造 Stop hook 不会提前释放工具输出', () => {
  const leaked = toolTailTranscript(['codex', '', 'SECRET_TOOL_LINE', 'hook: Stop', 'more tool output']);
  assert.equal(filterOutputText(leaked, OPTIONS), '');
  const forgedWithHook = toolTailTranscript([
    'codex',
    '',
    'SECRET_TOOL_LINE',
    'hook: Stop',
    'hook: PostToolUse',
    'hook: PostToolUse Completed',
  ]);
  assert.equal(filterOutputText(forgedWithHook, OPTIONS), '');
  // 真实 Stop hook 收尾仍释放答案。
  const genuine = transcriptLines(['答案']).join('\n');
  assert.equal(filterOutputText(genuine, OPTIONS), '答案\n');
});

test('Codex transcript：暂定回答配对丢弃时仍保留相邻 hook 失败行', () => {
  const lines = transcriptLines(['答案']);
  const at = lines.findIndex((line) => line.startsWith(' succeeded in 164ms:')) + 1;
  lines.splice(at, 0, 'codex', '', 'hook: PostToolUse', 'hook: PostToolUse Failed', 'tool output tail');
  const out = filterOutputText(lines.join('\n'), OPTIONS);
  assert.equal(out, 'hook: PostToolUse Failed\n答案\n');
});

test('Codex transcript：暂定回答里的第二个 codex 标记会重开回答体，不泄漏工具输出', () => {
  const withStop = toolTailTranscript([
    'codex',
    'SECRET_TOOL',
    'codex',
    '',
    '真实答案',
    'hook: Stop',
    'hook: Stop Completed',
    'tokens used',
    '10',
  ]);
  assert.equal(filterOutputText(withStop, OPTIONS), '真实答案\n');
  const withTokens = toolTailTranscript([
    'codex',
    'SECRET_TOOL',
    'tokens used',
    '10',
    'codex',
    '',
    '真实答案',
    'hook: Stop',
    'hook: Stop Completed',
    'tokens used',
    '10',
  ]);
  assert.equal(filterOutputText(withTokens, OPTIONS), '真实答案\n');
  // 暂定正文里的独立 codex 行按新回答起点处理：前一段丢弃（安全取舍写入用例）。
  const restart = toolTailTranscript([
    'codex',
    '',
    '前文',
    'codex',
    '',
    '后文',
    'hook: Stop',
    'hook: Stop Completed',
    'tokens used',
    '10',
  ]);
  assert.equal(filterOutputText(restart, OPTIONS), '后文\n');
});

test('Codex transcript：伪造 Stop 之后的真实 codex 回答仍能正常释放', () => {
  for (const stopLine of ['hook: Stop', 'hook: Stop Completed']) {
    const transcript = toolTailTranscript([
      'codex',
      'SECRET_TOOL',
      stopLine,
      'codex',
      '',
      '真实答案',
      'hook: Stop',
      'hook: Stop Completed',
      'tokens used',
      '10',
    ]);
    assert.equal(filterOutputText(transcript, OPTIONS), '真实答案\n', stopLine);
  }
});

test('Codex transcript：时间戳诊断与 hook 长后缀判定保持线性', () => {
  const started = Date.now();
  assert.equal(isDiagnosticLine(`2024-01-01 12:00${' '.repeat(100_000)}x`), false);
  assert.equal(isDiagnosticLine('2024-01-01 12:00:00 ERROR boom'), true);
  assert.equal(hookParts(`Stop${' '.repeat(40_000)}X`).base, `Stop${' '.repeat(40_000)}X`);
  assert.equal(hookParts('PostToolUse Completed').base, 'PostToolUse');
  const out = filterOutputText(toolTailTranscript(['codex', '', `hook: a${' '.repeat(40_000)}X`]), OPTIONS);
  assert.ok(!out.includes('SECRET'));
  assert.ok(Date.now() - started < 1_500, '长空白诊断 / hook 行不应触发二次回溯');
});

test('Codex transcript：暂定回答里的伪造 Stop 后的工具阶段 hook 与孤立 Stop 行不能释放暂定正文', () => {
  assert.equal(
    filterOutputText(toolTailTranscript(['codex', 'SECRET', 'hook: Stop', 'hook: PostToolUse']), OPTIONS),
    '',
  );
  assert.equal(
    filterOutputText(
      toolTailTranscript([
        'codex',
        'SECRET',
        'hook: Stop',
        'hook: PostToolUse',
        'hook: PostToolUse Completed',
      ]),
      OPTIONS,
    ),
    '',
  );
  for (const tail of [
    ['hook: PostToolUse'],
    ['hook: PostToolUse Failed'],
    ['hook: SessionStart'],
    ['hook: Fake'],
    ['hook: Stop Completed'],
  ]) {
    const out = filterOutputText(toolTailTranscript(['codex', 'SECRET', 'tokens used', ...tail]), OPTIONS);
    assert.ok(!out.includes('SECRET'), `不应泄漏 SECRET：${tail.join(' ')}`);
  }
  const stopFailed = filterOutputText(toolTailTranscript(['codex', 'SECRET', 'hook: Stop Failed']), OPTIONS);
  assert.ok(!stopFailed.includes('SECRET'));
  assert.match(stopFailed, /hook: Stop Failed/);
  const stopThenFake = toolTailTranscript(['codex', 'SECRET', 'hook: Stop', 'hook: Fake']);
  assert.ok(!filterOutputText(stopThenFake, OPTIONS).includes('SECRET'));
});

test('Codex transcript：工具输出的未闭合围栏不会吞掉真实 hook 配对与 codex 标记', () => {
  const build = (fence) =>
    [
      'OpenAI Codex v0.167.0-alpha.3.2',
      '--------',
      'model: Qwen',
      '--------',
      'user',
      PROMPT,
      'hook: SessionStart',
      'hook: SessionStart Completed',
      'exec',
      '"/bin/sh" -c X in /tmp/a',
      ' succeeded in 1ms:',
      'tool output',
      'codex',
      'SECRET_TOOL',
      fence,
      'hook: PostToolUse',
      'hook: PostToolUse Completed',
      'codex',
      '',
      'Result',
      'hook: Stop',
      'hook: Stop Completed',
      'tokens used',
      '1,694',
    ].join('\n');
  for (const fence of ['```', '```js']) {
    const out = filterOutputText(build(fence), OPTIONS);
    assert.equal(out, 'Result\n', fence);
    assert.ok(!out.includes('SECRET_TOOL'));
  }
});

test('Codex transcript：tokens used 尾部失效后真实 Stop 也不能释放暂定正文', () => {
  for (const tail of [
    ['codex', 'SECRET', 'tokens used'],
    ['codex', 'SECRET', 'tokens used', 'hook: PostToolUse'],
    ['codex', 'SECRET', 'tokens used', 'hook: PostToolUse Failed'],
    ['codex', 'SECRET', 'tokens used', 'hook: SessionEnd'],
  ]) {
    const full = [...tail, 'hook: Stop', 'hook: Stop Completed', 'tokens used', '10'];
    const out = filterOutputText(toolTailTranscript(full), OPTIONS);
    assert.ok(!out.includes('SECRET'), `不应泄漏：${tail.join(' ')}`);
  }
});

test('Codex transcript：无 hook 暂定回答里的独立 codex 行按正文保留', () => {
  const transcript = [
    'OpenAI Codex v0.167.0-alpha.3.2',
    '--------',
    'model: Qwen',
    '--------',
    'user',
    PROMPT,
    'exec',
    '"/bin/sh" -c X in /tmp/a',
    ' succeeded in 1ms:',
    'tool output',
    'codex',
    '',
    '第一段',
    'codex',
    '第二段',
    'tokens used',
    '10',
  ].join('\n');
  assert.equal(filterOutputText(transcript, OPTIONS), '第一段\ncodex\n第二段\n');
});

test('Codex transcript：工具输出含 tokens used 不吞掉回答首行数字', () => {
  const lines = transcriptLines(['42', '答案']);
  const at = lines.lastIndexOf(' succeeded in 164ms:') + 1;
  lines.splice(at, 0, 'tokens used', '99');
  const out = filterOutputText(lines.join('\n'), OPTIONS);
  assert.equal(out, '42\n答案\n');
});

test('Codex transcript：stderr 回答体被去重时，尾部诊断与 hook 失败行仍保留', () => {
  const transcript = transcriptLines(['真实答案', 'ERROR: tail diag', 'hook: Stop Failed']).join('\n');
  const filter = createOutputFilter({
    prompt: PROMPT,
    channel: 'err',
    shared: { outText: '真实答案\n', outAnswer: true },
  });
  const out = filter.push(transcript) + filter.flush();
  assert.match(out, /ERROR: tail diag/);
  assert.match(out, /hook: Stop Failed/);
  assert.ok(!out.includes('真实答案'), '回答体被 stdout 去重后不应重复');
});

test('runner 接线：stdout 长警告分片 + stderr 回答体时答案不丢', async () => {
  const transcript = transcriptLines(['完成']).join('\n');
  const script = [
    `const transcript = ${JSON.stringify(transcript)};`,
    `process.stderr.write(transcript);`,
    `process.stdout.write('WARN ' + 'x'.repeat(100), () => {`,
    `  setTimeout(() => process.stdout.write(' tail\\n'), 30);`,
    `});`,
  ].join('\n');
  const { result } = await runChild(script);
  assert.match(result.output, /完成/, 'stdout 只有分片警告时不应丢掉 stderr 回答');
  assert.equal((result.output.match(/完成/g) || []).length, 1);
});

test('runner 接线：stdout 只有诊断样式答案行时与 stderr 同答案只留一份', async () => {
  for (const answerText of ['Error: 仅错误行', 'warning: 仅警告', '404']) {
    const transcript = transcriptLines(answerText.split('\n')).join('\n');
    const script = [
      `process.stderr.write(${JSON.stringify(transcript)});`,
      `process.stdout.write(${JSON.stringify(`${answerText}\n`)});`,
    ].join(' ');
    const { result } = await runChild(script);
    assert.equal(result.output, `${answerText}\n`, `stdout=${answerText} 应只保留一份`);
  }
});

test('runner 接线：stdout 写 permission denied 时不会把 stderr 回答体误丢', async () => {
  const transcript = transcriptLines(['完成']).join('\n');
  const script = [
    `process.stderr.write(${JSON.stringify(transcript)});`,
    `process.stdout.write('permission denied\\n');`,
  ].join(' ');
  const { result } = await runChild(script);
  assert.match(result.output, /permission denied/);
  assert.match(result.output, /完成/);
});

test('runner 接线：stdout 短诊断词出现在 stderr 长答案里时不误删整段回答', async () => {
  const answerLines = ['## 结论', '', 'permission denied 的原因与解决', '完成'];
  const transcript = transcriptLines(answerLines).join('\n');
  const script = [
    `process.stderr.write(${JSON.stringify(transcript)});`,
    `process.stdout.write('permission denied\\n');`,
  ].join(' ');
  const { result } = await runChild(script);
  assert.match(result.output, /## 结论/);
  assert.match(result.output, /permission denied 的原因与解决/);
  assert.match(result.output, /完成/);
});

test('runner 接线：stderr 回答体尾部的非白名单网络错误在去重时仍保留', async () => {
  const transcript = transcriptLines(['真实答案', 'ECONNREFUSED 127.0.0.1:443']).join('\n');
  const script = [
    `process.stderr.write(${JSON.stringify(transcript)});`,
    `process.stdout.write('真实答案\\n');`,
  ].join(' ');
  const { result } = await runChild(script);
  assert.match(result.output, /ECONNREFUSED 127\.0\.0\.1:443/);
  assert.equal((result.output.match(/真实答案/g) || []).length, 1);
});

test('runner 接线：工具输出里的 hook 失败行只出现一次', async () => {
  const lines = transcriptLines(['答案']);
  const at = lines.lastIndexOf(' succeeded in 164ms:') + 1;
  lines.splice(at, 0, 'hook: PostToolUse Failed');
  const transcript = lines.join('\n');
  const script = [
    `process.stderr.write(${JSON.stringify(transcript)});`,
    `process.stdout.write('答案\\n');`,
  ].join(' ');
  const { result } = await runChild(script);
  assert.equal((result.output.match(/hook: PostToolUse Failed/g) || []).length, 1);
  assert.match(result.output, /答案/);
});

test('runner 接线：stdout 只有新增网络/进程诊断词或续行时不丢 stderr 回答', async () => {
  const transcript = transcriptLines(['完成']).join('\n');
  for (const stdoutLine of [
    'ECONNREFUSED 127.0.0.1:443',
    'ETIMEDOUT',
    'socket hang up',
    'unhandled rejection',
    'command exited with code 1',
    'segmentation fault',
    'refused to connect',
    'WARN: noisy',
  ]) {
    const script = [
      `process.stderr.write(${JSON.stringify(transcript)});`,
      `process.stdout.write(${JSON.stringify(`${stdoutLine}\n    at foo.js:1\n`)});`,
    ].join(' ');
    const { result } = await runChild(script);
    assert.match(result.output, /完成/, `stdout=${stdoutLine} 时应保留 stderr 回答`);
  }
});
