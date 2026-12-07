/* 能力画像（O-203 / O-204）的回归。
 *
 * 这一组盯的不是「能不能解析 help」，而是三件更容易出错的事：
 *   1. 没看到某个开关时，绝不能返回 false —— 那会让主管模式凭空排除一个 CLI。
 *   2. 声明和实测必须分开记，不能把预设里的声明写成 probe。
 *   3. 落盘缓存读坏了不能把应用带崩，也不能把别人的画像读串。
 *
 * help 文本用真实 CLI 的片段（dsh headless / codebuddy），不自己编格式——
 * 编出来的格式永远和真实输出一致，测了也证明不了什么。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  CAPABILITY_KEYS,
  CapabilityCache,
  buildProfile,
  declaredFromPreset,
  normalizeDeclared,
  profileIsStale,
  stripAnsi,
  summarizeProfile,
} from '../src/capabilities.js';

const DSH_HELP = `Usage: dsh --profile headless [options] [task...]

Answer one task and exit; the answer goes to stdout and diagnostics to stderr.

Arguments:
  task                        the task text; multiple words are joined by
                              spaces, and \`-\` reads stdin

Options:
  --json                      write newline-delimited run events to stdout
                              instead of the final message
  --session-id <id>           adopt the persisted Session with this id; an
                              unknown id is an error
  --permission-mode <preset>  select a configured permission preset for this
                              task, including on resume
  --add-dir <path>            allow an additional physical absolute directory

Examples:
  echo "run the tests" | dsh --profile headless   read the task from stdin
`;

const CODEBUDDY_HELP = `Usage: codebuddy|cbc [options] [command] [prompt]

  -p, --print                                      Print response and exit (useful for pipes)
  --output-format <format>                         Output format for --print: "text" (default), "json" (one final result) or "stream-json" (streamed in real time)
  --json-schema <schema>                           Validate structured output against this JSON Schema
  --permission-mode <mode>                         Default permission mode for this process
  --tools <value>                                  Restrict which built-in tools CodeBuddy can use
  --mcp-config <fileOrString>                      Load MCP servers from a JSON file or string
  -r, --resume [sessionId]                         Resume a conversation
  --add-dir <directories...>                       Extra directories that tools may access
  --model <model>                                  Model for the current session
`;

test('dsh：真实 help 片段能确认六项，无证据的三项停在 unknown', () => {
  const profile = buildProfile({ harnessId: 'dsh', helpText: DSH_HELP, version: '0.2.2-rc.5' });
  assert.equal(profile.source, 'probe');
  assert.equal(profile.entries.stdinPrompt.value, true);
  assert.equal(profile.entries.streaming.value, true);
  assert.equal(profile.entries.jsonOutput.value, true);
  assert.equal(profile.entries.permissionModes.value, true);
  assert.equal(profile.entries.resume.value, true);
  assert.equal(profile.entries.extraDirs.value, true);
  // dsh headless 的 help 里没有 --tools / --mcp-config，也没声明过。
  assert.equal(profile.entries.tools.value, null, '没看到不等于不支持');
  assert.equal(profile.entries.tools.source, 'unknown');
  assert.equal(profile.entries.mcp.value, null);
  assert.equal(profile.entries.modelSelect.value, null);
  assert.equal(profile.summary.confirmed, 6);
  assert.equal(profile.summary.unknown, 3);
});

test('codebuddy：九项全部由 help 确认，且每条都带得出证据行', () => {
  const profile = buildProfile({ harnessId: 'workbuddy', helpText: CODEBUDDY_HELP, version: '2.181.0' });
  assert.equal(profile.summary.confirmed, CAPABILITY_KEYS.length);
  assert.equal(profile.summary.unknown, 0);
  for (const key of CAPABILITY_KEYS) {
    assert.equal(profile.entries[key].source, 'probe', `${key} 应来自实测`);
    assert.ok(profile.entries[key].evidence.length > 0, `${key} 缺少证据`);
  }
  assert.match(profile.entries.stdinPrompt.evidence, /pipes/i);
});

test('没探测时只回放声明，绝不冒充 probe', () => {
  const profile = buildProfile({
    harnessId: 'claude',
    declared: { streaming: true, tools: true },
    helpText: '',
  });
  assert.equal(profile.source, 'declared');
  assert.equal(profile.entries.streaming.value, true);
  assert.equal(profile.entries.streaming.source, 'declared');
  assert.equal(profile.entries.tools.source, 'declared');
  assert.equal(profile.entries.resume.value, null);
  assert.equal(profile.summary.confirmed, 0);
  assert.equal(profile.summary.declared, 2);
});

test('help 里没有的开关落到 declared，而不是被清成 unknown', () => {
  const profile = buildProfile({
    harnessId: 'x',
    declared: { mcp: true },
    helpText: 'Usage: x [options]\n  --print  print and exit\n',
  });
  assert.equal(profile.entries.mcp.value, true);
  assert.equal(profile.entries.mcp.source, 'declared');
});

test('实测到开关时压过「声明不支持」：声明只是声明', () => {
  const profile = buildProfile({
    harnessId: 'x',
    declared: { resume: false },
    helpText: 'Usage: x [options]\n  -r, --resume [id]  resume a conversation\n',
  });
  assert.equal(profile.entries.resume.value, true);
  assert.equal(profile.entries.resume.source, 'probe');
});

test('三种取值之外没有 false：未声明也未命中的一定是 null', () => {
  const profile = buildProfile({ harnessId: 'x', helpText: 'Usage: x\n  --help  show help\n' });
  for (const key of CAPABILITY_KEYS) {
    assert.equal(profile.entries[key].value, null, `${key} 不该被猜成 false`);
  }
  assert.equal(profile.summary.unknown, CAPABILITY_KEYS.length);
});

test('normalizeDeclared 只认明确的真假，其余一律丢弃', () => {
  const out = normalizeDeclared({
    streaming: 'yes',
    tools: 'no',
    mcp: 1,
    resume: 'maybe',
    extraDirs: null,
  });
  assert.deepEqual(out, { streaming: true, tools: false });
});

test('declaredFromPreset 从预设自身字段推导，不凭空加知识', () => {
  const declared = declaredFromPreset({
    args: ['-p', '{prompt}', '--tools', 'default', '--output-format', 'stream-json'],
    permission: { flag: '--permission-mode', safe: 'a', full: 'b' },
    streamFormat: 'claude-json',
    modelEnv: 'X_MODEL',
    promptTransport: 'stdin',
  });
  assert.equal(declared.tools, true);
  assert.equal(declared.permissionModes, true);
  assert.equal(declared.streaming, true);
  assert.equal(declared.jsonOutput, true);
  assert.equal(declared.modelSelect, true);
  assert.equal(declared.stdinPrompt, true);
  // 没有证据的项不能出现。
  assert.equal(Object.hasOwn(declared, 'resume'), false);
  assert.equal(Object.hasOwn(declared, 'mcp'), false);
});

test('预设里手写的 capabilities 覆盖推导结果', () => {
  const declared = declaredFromPreset({
    args: ['--tools', 'default'],
    capabilities: { tools: false },
  });
  assert.equal(declared.tools, false);
});

test('summarizeProfile 在没有任何画像时也给出可渲染的数字', () => {
  assert.deepEqual(summarizeProfile(null), {
    confirmed: 0,
    declared: 0,
    unknown: CAPABILITY_KEYS.length,
    total: CAPABILITY_KEYS.length,
  });
});

test('版本对不上才判过期；版本缺失时不乱报过期', () => {
  assert.equal(profileIsStale({ version: '1.0' }, '2.0'), true);
  assert.equal(profileIsStale({ version: '1.0' }, '1.0'), false);
  assert.equal(profileIsStale({ version: '' }, '2.0'), false, '没有依据就不该让人反复重测');
  assert.equal(profileIsStale(null, '2.0'), false);
});

test('stripAnsi 去掉颜色码，避免正则被转义序列打断', () => {
  assert.equal(stripAnsi('\u001b[31mUsage:\u001b[0m x'), 'Usage: x');
});

test('CapabilityCache 落盘后能被新实例读回，且只保留合法条目', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-caps-'));
  const file = path.join(dir, 'capabilities.json');
  try {
    const cache = new CapabilityCache(file);
    const profile = buildProfile({
      harnessId: 'dsh',
      helpText: DSH_HELP,
      version: '0.2.2-rc.5',
      at: '2026-12-07T06:00:00.000Z',
    });
    cache.set('dsh', profile);
    cache.set('../evil', profile);

    const reloaded = new CapabilityCache(file);
    const stored = reloaded.get('dsh');
    assert.ok(stored, '落盘后应能读回');
    assert.equal(stored.summary.confirmed, 6);
    assert.equal(stored.version, '0.2.2-rc.5');
    assert.equal(stored.entries.streaming.label, '流式输出', 'label 应来自当前词表');
    assert.equal(reloaded.get('../evil'), null, '非法 id 不该被读进来');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CapabilityCache 读到坏文件时当空缓存，不抛异常', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-caps-'));
  const file = path.join(dir, 'capabilities.json');
  try {
    writeFileSync(file, '{ not json', 'utf8');
    const cache = new CapabilityCache(file);
    assert.equal(cache.get('dsh'), null);
    // 坏文件之后仍可正常写入。
    cache.set('dsh', buildProfile({ harnessId: 'dsh', helpText: DSH_HELP }));
    assert.ok(new CapabilityCache(file).get('dsh'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('缓存里的 source 被伪造时按 unknown 处理，不让界面显示假结论', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-caps-'));
  const file = path.join(dir, 'capabilities.json');
  try {
    writeFileSync(file, JSON.stringify({
      dsh: {
        harnessId: 'dsh',
        entries: { tools: { value: true, source: 'imaginary' } },
        summary: { confirmed: 9, declared: 0, unknown: 0, total: 9 },
      },
    }), 'utf8');
    const stored = new CapabilityCache(file).get('dsh');
    assert.equal(stored.entries.tools.source, 'unknown');
    assert.equal(stored.entries.tools.value, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
