/* 界面文案的英文覆盖测试。
 *
 * 背景：没有 EN 映射的键不会报错、不会留空，而是**静默回落成中文**。于是英文
 * 界面里冒出几个汉字，谁也不觉得是 bug——它就是这么长期没被发现的（B12/B13
 * 加的「任务预算」「质量检查」整块、以及 Harness 详情里的「运行自检」）。
 *
 * 这里盯住两条投递路径，两条都会漏：
 * 1. HTML 静态节点：`data-i18n` 与三个属性变体（title / aria / placeholder）。
 * 2. JS 动态文案：`t('字面量')`——排版、状态、提示语几乎全走这条路。
 *
 * 再加一条：EN 表不能有重复键。对象字面量里重复的键会静默覆盖前一条，
 * 表现和「少了翻译」一模一样，但从 diff 里看不出来。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { MODES, PRESETS } from '../src/registry.js';
import { CAPABILITIES, PROBE_ERRORS } from '../src/capabilities.js';
import { setLocale } from '../public/i18n.js';
import {
  EVENT_REASON_TEXT,
  QUALITY_REASON_TEMPLATE,
  RUN_NOTE_TEMPLATE,
  auditReasonText,
  eventReasonText,
  extractLabel,
  materialReasonText,
  missingHintText,
  qualityReasonLines,
  resumeSummaryText,
  runNoteText,
  serverNoteText,
  statsSourceText,
} from '../public/app/format.js';
import {
  SKIP_DETAIL_TEMPLATE,
  TRIGGER_REASON_TEMPLATE,
  TRIGGER_TEST_TEMPLATE,
  skipDetailText,
  triggerReasonText,
  triggerTestCheckText,
} from '../public/triggers-format.js';
import { connect, createNode, validateDraft } from '../public/workflow-model.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (relative) => readFileSync(path.join(ROOT, relative), 'utf8');

/**
 * 把 JS 源码里的字符串字面量还原成真正的值。
 *
 * 必须做这一步：键本身可能带转义（示例路径 `D:\\tools\\agent.exe`），
 * 直接拿源码里的原文去比对，会得出「没翻译」的假结论。
 */
function unescapeLiteral(raw) {
  return raw.replace(/\\(.)/g, (match, ch) => (ch === 'n' ? '\n' : ch === 't' ? '\t' : ch));
}

/**
 * 取出 EN 表里的键。
 *
 * 用文本解析而不是 import：一条键写坏会让整个模块起不来，而这里要的是
 * 「把所有缺口一次报全」，不是「在第一个问题上抛异常」。
 */
function enKeys(source) {
  const keys = [];
  // 两种键都要认：手写时统一带引号，Prettier 会把「合法标识符」的引号去掉——
  // 中文同样是合法标识符（`侧边栏: 'Sidebar'`）。只认带引号的那种，全仓格式化
  // 之后整张表会被读空，测试就变成「所有文案都没翻译」的假红。
  const entry = /^\s*(?:'((?:[^'\\]|\\.)*)'|([\p{ID_Start}$][\p{ID_Continue}$]*))\s*:/gmu;
  for (const match of source.matchAll(entry)) {
    keys.push(unescapeLiteral(match[1] ?? match[2]));
  }
  return keys;
}

const I18N = read('public/i18n.js');
const EN = new Set(enKeys(I18N));

/**
 * 只扫 app.js 会漏掉一半文案：触发器、工作流编辑器、运行视图各自是一个模块，
 * C01–C03 加的提示语就写在它们里面。这里递归扫 public 下所有 JS——
 * 控制器都在 public/app/controllers/，非递归会漏掉整层（C-10 补上）。
 */
function publicModules(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return publicModules(full);
    if (!entry.name.endsWith('.js')) return [];
    const relative = path.relative(ROOT, full);
    return relative === path.join('public', 'i18n.js') ? [] : [relative];
  });
}

const PUBLIC_MODULES = publicModules(path.join(ROOT, 'public')).sort();

/** 去掉字符串之外的 // 行尾注释；注释里写 t('…') 不该算作文案键。 */
function stripLineComment(line) {
  let quote = '';
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\') i += 1;
      else if (ch === quote) quote = '';
    } else if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (ch === '/' && line[i + 1] === '/') {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * 取出源码里的动态文案键；注释里出现的 t('…') 不算。
 * 先把非注释行拼回整段再匹配：长句调用会被 Prettier 拆成多行，按行匹配会漏。
 */
function dynamicKeys(source) {
  const kept = [];
  for (const line of source.split('\n')) {
    const trimmed = line.trim();
    // 注释里也会写 t('字面量')（例如说明「别拿本地的 t('找不到') 去比」），
    // 扫进来会逼着往 EN 表里塞一条并不存在的文案。
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
    kept.push(stripLineComment(line));
  }
  const keys = new Set();
  for (const match of kept.join('\n').matchAll(/\bt\(\s*'((?:[^'\\]|\\.)*)'/g)) {
    keys.add(unescapeLiteral(match[1]));
  }
  return keys;
}

test('I18N 静态文案：index.html 里每个 data-i18n* 都有英文映射', () => {
  const html = read('public/index.html');
  const keys = new Set();
  for (const match of html.matchAll(/data-i18n(?:-title|-aria|-placeholder)?="([^"]+)"/g)) {
    keys.add(match[1]);
  }
  // 解析到太少说明正则坏了（而不是「没有键」），否则这条用例会一直假绿。
  assert.ok(keys.size > 100, `只解析到 ${keys.size} 个键，解析器大概坏了`);
  const missing = [...keys].filter((key) => !EN.has(key));
  assert.deepEqual(missing, [], `这些静态文案没有英文映射：\n${missing.join('\n')}`);
});

test('I18N 动态文案：public 下每个 t(字面量) 都有英文映射', () => {
  const keys = new Set();
  for (const file of PUBLIC_MODULES) {
    for (const key of dynamicKeys(read(file))) keys.add(key);
  }
  assert.ok(keys.size > 100, `只解析到 ${keys.size} 条字面量，解析器大概坏了`);
  const missing = [...keys].filter((key) => !EN.has(key)).sort();
  assert.deepEqual(missing, [], `这些动态文案没有英文映射：\n${missing.join('\n')}`);
});

test('I18N EN 表没有重复键：重复的那条会静默覆盖前面的一条', () => {
  const seen = new Set();
  const duplicates = [];
  for (const key of enKeys(I18N)) {
    if (seen.has(key)) duplicates.push(key);
    seen.add(key);
  }
  assert.deepEqual(duplicates, [], `重复的键：${duplicates.join('、')}`);
});

/**
 * 反向覆盖（C-10）：t(variable) 的动态键来自服务端词表，静态字面量扫描看不到。
 * 直接导入服务端的唯一来源逐条查 EN 表——以后往 MODES / PRESETS / CAPABILITIES /
 * PROBE_ERRORS 里加一句中文，忘了英文，这里会立刻红。
 */
test('I18N 服务端动态文案：模式/预设/能力词表与检测错误都在英文表中', () => {
  const keys = [];
  for (const mode of MODES) keys.push(mode.name, mode.hint);
  for (const preset of PRESETS) keys.push(preset.note, preset.auth?.hint);
  for (const item of CAPABILITIES) keys.push(item.label, item.hint);
  keys.push(...Object.values(PROBE_ERRORS));
  const present = [...new Set(keys.filter(Boolean))];
  assert.ok(present.length > 30, `只收集到 ${present.length} 条，解析器大概坏了`);
  const missing = present.filter((key) => !EN.has(key)).sort();
  assert.deepEqual(missing, [], `这些服务端动态文案没有英文映射：\n${missing.join('\n')}`);
});

/** 审计事件标签页也走 t(variable)：值在本地映射表里，静态字面量扫描看不到。 */
test('I18N 审计事件标签：AUDIT_EVENT_TEXT 的每个值都有英文映射', () => {
  const source = read('public/app/controllers/audit.js');
  const block = /const AUDIT_EVENT_TEXT = \{([\s\S]*?)\};/.exec(source);
  assert.ok(block, '找不到 AUDIT_EVENT_TEXT');
  const keys = [...block[1].matchAll(/:\s*'([^']+)'/g)].map((match) => unescapeLiteral(match[1]));
  assert.ok(keys.length > 10, `只解析到 ${keys.length} 条事件标签，解析器大概坏了`);
  const missing = keys.filter((key) => !EN.has(key));
  assert.deepEqual(missing, [], `这些审计事件标签没有英文映射：\n${missing.join('\n')}`);
});

/** 服务端带路径/数字的插值句走 code + 参数，英文界面必须按英文模板拼句。 */
test('I18N 结构化服务端提示：安装缺失与统计来源按当前语言拼句', () => {
  const previous = globalThis.document;
  globalThis.document = { documentElement: {} };
  try {
    const harness = {
      missingCode: 'harness_install_missing',
      missingRoots: ['C:\\a', 'D:\\b'],
      missingHint: '没有在这些位置找到安装：C:\\a、D:\\b',
    };
    setLocale('zh');
    assert.equal(missingHintText(harness), '没有在这些位置找到安装：C:\\a、D:\\b');
    setLocale('en');
    assert.equal(missingHintText(harness), 'No installation found in these locations: C:\\a, D:\\b');

    const coverage = {
      source: {
        code: 'stats_source_coverage',
        params: { retentionRuns: 60, scanned: 5, selected: 3 },
        note: '中文 note 不应出现在英文界面',
      },
    };
    assert.equal(
      statsSourceText(coverage),
      'Source: covers the runs kept on disk by the retention policy (limit 60, 5 read now, 3 in the selected range); older records were pruned and are not included.',
    );
    const degraded = {
      source: {
        code: 'stats_source_degraded',
        params: {
          reason: '有 2 条记录文件丢失',
          reasonCode: 'history_records_missing',
          reasonParams: { missing: 2 },
        },
      },
    };
    assert.equal(
      statsSourceText(degraded),
      'Source: history could not be read in full (2 record files are missing); only readable runs were counted, so the result may be incomplete.',
    );
    setLocale('zh');
    assert.match(statsSourceText(degraded), /历史记录读取不完整（有 2 条记录文件丢失）/);
  } finally {
    setLocale('zh');
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});

/**
 * 工作流本地校验/连线消息是运行时拼接后再传给界面的（不走 t('字面量') 静态扫描）。
 * C-10 之后仍需专门守住：英文界面下这些消息不能露出中文（A-01）。
 */
test('I18N 工作流校验与连线错误：英文界面下生成的提示不含中文', () => {
  const previous = globalThis.document;
  globalThis.document = { documentElement: {} };
  const cjk = /[\u4e00-\u9fff]/;
  try {
    setLocale('en');
    const node = (id, kind, extra = {}) => ({
      ...createNode(kind, { x: 0, y: 0 }),
      id,
      title: `Node ${id}`,
      description: 'do',
      files: kind === 'input' || kind === 'output' ? ['a.txt'] : [],
      condition: kind === 'condition' ? { op: 'contains', value: '' } : null,
      ...extra,
    });
    const cases = [
      [],
      [node('a', 'agent', { description: '' })],
      [node('a', 'agent', { dependencies: ['missing'] })],
      [node('a', 'agent', { dependencies: ['b'] }), node('b', 'agent', { dependencies: ['a'] })],
      [node('c', 'condition')],
      [node('v', 'verify')],
      [node('i', 'input', { files: [] })],
      [node('a', 'agent'), node('j', 'join', { dependencies: ['a'] })],
      [node('s', 'subflow', { templateId: '' })],
      [
        node('a', 'agent'),
        node('b', 'agent'),
        node('j', 'join', { dependencies: ['a', 'b'], joinMode: 'quorum', joinCount: 9 }),
        node('z', 'agent', { dependencies: ['j'] }),
      ],
      [node('a', 'agent'), node('a', 'agent')],
      [node('a', 'agent', { title: '' })],
      [node('a', 'agent', { dependencies: ['a'] })],
    ];
    const messages = [];
    for (const nodes of cases) {
      for (const item of validateDraft(nodes)) messages.push(item.message);
    }
    for (const fromKind of ['agent', 'verify', 'condition', 'input', 'output', 'join', 'subflow']) {
      for (const toKind of ['agent', 'verify', 'condition', 'input', 'output', 'join', 'subflow']) {
        const from = node('from', fromKind, { dependencies: [] });
        const to = node('to', toKind, { dependencies: [] });
        const result = connect([from, to], 'from', 'to');
        if (result.error) messages.push(result.error);
      }
    }
    assert.ok(messages.length > 20, `只收集到 ${messages.length} 条提示，场景覆盖不够`);
    const chinese = messages.filter((text) => cjk.test(text));
    assert.deepEqual(chinese, [], `英文界面下仍出现中文：\n${chinese.join('\n')}`);
  } finally {
    setLocale('zh');
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});

test('I18N 服务端自由文本与本地状态映射：英文界面不裸露中文（A-10）', () => {
  const previous = globalThis.document;
  globalThis.document = { documentElement: {} };
  try {
    setLocale('en');
    assert.equal(extractLabel('busy'), 'The extraction queue is full');
    assert.equal(serverNoteText('没有可汇总的有效产出'), 'No usable output to synthesize');
    assert.equal(
      serverNoteText('预算用尽（3 轮），已按停止策略结束'),
      '',
      '查不到英文的动态摘要不应在英文界面裸露中文',
    );
    setLocale('zh');
    assert.equal(serverNoteText('预算用尽（3 轮），已按停止策略结束'), '预算用尽（3 轮），已按停止策略结束');
  } finally {
    setLocale('zh');
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});

/** 运行说明与触发器原因的结构化模板（A-10 收尾）：code 拼句的键必须都在 EN 表里。 */
test('I18N 结构化运行说明模板：每个 code 的模板键都有英文映射', () => {
  const keys = [
    ...Object.values(RUN_NOTE_TEMPLATE),
    ...Object.values(QUALITY_REASON_TEMPLATE),
    ...Object.values(EVENT_REASON_TEXT),
    ...Object.values(TRIGGER_REASON_TEMPLATE),
    ...Object.values(SKIP_DETAIL_TEMPLATE),
    ...Object.values(TRIGGER_TEST_TEMPLATE)
      .flatMap((item) => [item.label, item.detail])
      .filter(Boolean),
  ];
  assert.ok(keys.length >= 100, `只收集到 ${keys.length} 条模板，解析器大概坏了`);
  const missing = [...new Set(keys.filter((key) => !EN.has(key)))].sort();
  assert.deepEqual(missing, [], `这些模板键没有英文映射：\n${missing.join('\n')}`);
});

test('I18N 运行说明按 code 拼句：英文界面有完整英文句，中文界面保留原句（A-10 收尾）', () => {
  const previous = globalThis.document;
  globalThis.document = { documentElement: {} };
  try {
    const stopped = {
      note: '预算用尽（协作轮数 3 / 2 轮），已按停止策略结束',
      noteParts: [{ code: 'budget_stopped', params: { breach: { key: 'maxRounds', used: 3, limit: 2 } } }],
    };
    setLocale('zh');
    assert.equal(runNoteText(stopped), stopped.note);
    setLocale('en');
    assert.equal(runNoteText(stopped), 'Budget exhausted (Rounds 3 / 2); stopped under the stop policy');

    const waiting = {
      note: '等待 2 个依赖运行结束：run_a、run_b',
      noteParts: [{ code: 'dependencies_waiting', params: { count: 2, ids: ['run_a', 'run_b'] } }],
    };
    assert.equal(runNoteText(waiting), 'Waiting for 2 dependent runs to finish: run_a, run_b');

    const retried = {
      note: '第 1 个汇总者没给出内容（timeout），正在换人重试',
      noteParts: [{ code: 'synthesis_retry', params: { index: 1, error: 'timeout' } }],
    };
    assert.equal(runNoteText(retried), 'Summarizer #1 produced nothing (timeout); trying the next one');

    const recovered = {
      note: '恢复：任务「a、b」在中断时正在执行，无法确定是否已写入文件',
      noteParts: [
        {
          code: 'run_recovered',
          params: { reasonCode: 'recovery_unsafe_tasks', reasonParams: { tasks: ['a', 'b'] } },
        },
      ],
    };
    assert.equal(
      runNoteText(recovered),
      'Recovered: Task(s) "a, b" were running when interrupted; it is unknown whether their files were written',
    );

    const legacy = { note: '没有可汇总的有效产出' };
    assert.equal(runNoteText(legacy), 'No usable output to synthesize');
    assert.equal(runNoteText({ note: '无法翻译的旧动态说明（3）' }), '', '旧记录里的中文动态说明不裸露');
  } finally {
    setLocale('zh');
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});

test('I18N 触发器原因按 code 拼句：英文界面有完整英文句，中文界面保留原句（A-10 收尾）', () => {
  const previous = globalThis.document;
  globalThis.document = { documentElement: {} };
  try {
    const schedule = {
      lastReason: '定时触发（每 60 秒）',
      lastReasonCode: 'trigger_reason_schedule',
      lastReasonParams: { everySec: 60 },
    };
    setLocale('zh');
    assert.equal(triggerReasonText(schedule), '定时触发（每 60 秒）');
    setLocale('en');
    assert.equal(triggerReasonText(schedule), 'Scheduled automation (every 60 seconds)');
    assert.equal(
      triggerReasonText({
        lastReason: '文件变化：D:////p/a.txt',
        lastReasonCode: 'trigger_reason_file',
        lastReasonParams: { path: 'D:////p', relative: 'a.txt' },
      }),
      'File changed: D:////p/a.txt',
    );

    const interval = {
      lastError: '距离上次触发不足 60 秒，还要等 12 秒',
      lastSkipCode: 'trigger_min_interval',
      lastSkipParams: { min: 60, wait: 12 },
    };
    setLocale('zh');
    assert.equal(skipDetailText(interval), '距离上次触发不足 60 秒，还要等 12 秒');
    setLocale('en');
    assert.equal(
      skipDetailText(interval),
      'Less than 60 seconds since the last automatic run; wait 12 more seconds',
    );
    assert.equal(
      skipDetailText({
        lastError: '目录过多或层级过深，只监听了前 30 个目录（上限 24 个 / 深度 5）',
        lastSkipCode: 'watch_truncated',
        lastSkipParams: { dirs: 30, maxDirs: 24, maxDepth: 5 },
      }),
      'Too many directories or too deep; only the first 30 directories are watched (limit 24 dirs / depth 5)',
    );
    assert.equal(
      skipDetailText({
        lastError: '预算用尽（协作轮次 3 / 2 轮），已按停止策略结束',
        lastErrorParts: [
          { code: 'budget_stopped', params: { breach: { key: 'maxRounds', used: 3, limit: 2 } } },
        ],
      }),
      'Budget exhausted (Rounds 3 / 2); stopped under the stop policy',
      '触发器运行失败的动态备注按 noteParts 拼英文，不再整行消失（B-04）',
    );
  } finally {
    setLocale('zh');
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});

test('I18N 第三轮修复：质量理由、续跑摘要、材料、审计与事件原因按语言拼句', () => {
  const previous = globalThis.document;
  globalThis.document = { documentElement: {} };
  try {
    setLocale('zh');
    const quality = {
      reasons: ['有 1 个任务失败：t1', '任务 t2 声明要产出 report.md，但没有记录到这些文件'],
      reasonItems: [
        { id: 'failed_tasks', params: { count: 1, ids: ['t1'] } },
        { id: 'missing_expected', params: { taskId: 't2', files: ['report.md'] } },
      ],
    };
    assert.deepEqual(qualityReasonLines(quality), quality.reasons, '中文界面用服务端原句');
    setLocale('en');
    assert.deepEqual(qualityReasonLines(quality), [
      '1 tasks failed: t1',
      'Task t2 declared output files report.md, but none were recorded',
    ]);
    assert.deepEqual(qualityReasonLines({ reasons: ['中文旧理由'] }), [], '旧记录不裸露中文');

    const okPlan = {
      ok: true,
      summary: '复用 2 个已完成任务（3 个文件），继续执行 1 个未完成任务',
      summaryParts: [
        { code: 'resume_reused', params: { done: 2, files: 3, todo: 1, skipped: 0 } },
        { code: 'resume_plan_missing', params: { missing: 1, demoted: 1 } },
      ],
    };
    setLocale('zh');
    assert.equal(resumeSummaryText(okPlan), okPlan.summary);
    setLocale('en');
    assert.equal(
      resumeSummaryText(okPlan),
      'Reused 2 completed tasks (3 files); continuing with 1 unfinished tasks; 1 historical output files no longer exist, 1 tasks will be re-run',
    );
    const failedPlan = {
      ok: false,
      summary: '任务依赖成环：a → b',
      problems: [{ kind: 'cycle', params: { path: 'a → b' } }],
    };
    assert.equal(resumeSummaryText(failedPlan), 'Task dependencies form a cycle: a → b');
    assert.equal(
      resumeSummaryText({
        ok: false,
        problems: [{ kind: 'nothing_to_resume', params: { variant: 'done' } }],
      }),
      'All tasks are already complete; there is nothing to continue',
    );

    const unknown = {
      reason: '未知的解析状态「weird」',
      reasonCode: 'material_unknown_status',
      reasonParams: { status: 'weird' },
    };
    assert.equal(materialReasonText(unknown), 'Unknown extraction status "weird"');
    assert.equal(
      materialReasonText({
        reason: '内容实际是 image/png，不是文本；已按原文件处理',
        reasonCode: 'material_sniffed_binary',
        reasonParams: { mediaType: 'image/png' },
      }),
      'The content is actually image/png, not text; kept as an original file',
    );

    const audit = {
      reason: '预算用尽（Rounds 3 / 2），已按停止策略结束',
      reasonParts: [{ code: 'budget_stopped', params: { breach: { key: 'maxRounds', used: 3, limit: 2 } } }],
    };
    assert.equal(auditReasonText(audit), 'Budget exhausted (Rounds 3 / 2); stopped under the stop policy');
    assert.equal(auditReasonText({ reason: 'partial' }), 'Partly done', '结果码不裸露 partial');
    assert.equal(
      auditReasonText({ reason: '旧的动态中文原因（3）' }),
      'Original reason from the historical record: 旧的动态中文原因（3）',
      '旧记录中文原因标注为历史原文，不静默丢失证据',
    );
    setLocale('zh');
    assert.equal(auditReasonText({ reason: 'partial' }), '部分完成');
    setLocale('en');
    assert.equal(eventReasonText('budget_exceeded'), 'Budget exhausted');
    assert.equal(eventReasonText('orphan'), 'Orphaned by previous exit');
    assert.equal(eventReasonText('some_new_code'), 'some_new_code', '未知码保留原样便于排查');

    const ready = {
      code: 'trg_test_ready',
      label: '权限与模板',
      detail: '2 个任务 · 执行者 a、b · 模式 broadcast',
      params: { tasks: 2, harnessIds: ['a', 'b'], mode: 'broadcast' },
    };
    assert.equal(triggerTestCheckText(ready).label, 'Permissions and workflow');
    assert.equal(triggerTestCheckText(ready).detail, '2 tasks · harnesses a, b · mode broadcast');
    const failedWatch = {
      code: 'trg_test_watch',
      label: '监听路径 D:////x',
      detail: '无法监听 D:////x：路径不存在或不可访问',
      params: {
        target: 'D:////x',
        ok: false,
        verdictCode: 'watch_missing',
        verdictParams: { target: 'D:////x' },
      },
    };
    assert.equal(triggerTestCheckText(failedWatch).label, 'Watch path D:////x');
    assert.equal(
      triggerTestCheckText(failedWatch).detail,
      'Cannot watch D:////x: the path does not exist or is not accessible',
    );
  } finally {
    setLocale('zh');
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});

/** P2-15 / P2-21：EN 表键不得首尾含空白；键与译文的占位符集合必须一致。 */
test('I18N EN 表不变量：键无首尾空白、占位符与中文键一致', () => {
  const start = I18N.indexOf('const EN = {');
  const end = I18N.indexOf('\n};', start);
  assert.ok(start > 0 && end > start, '找不到 EN 表');
  const EN = new Function(`return ${I18N.slice(start + 'const EN = '.length, end + 2)}`)();
  const keys = Object.keys(EN);
  assert.ok(keys.length > 2000, `只解析到 ${keys.length} 条 EN，解析器大概坏了`);
  const padded = keys.filter((key) => key !== key.trim());
  assert.deepEqual(padded, [], `EN 键包含首尾空白（t() 会 trim 导致永远查不到）：${padded.join('、')}`);
  const placeholders = (text) =>
    new Set(
      [
        ...String(text)
          .replace(/\{\{\w+\}\}/g, '{{}}')
          .matchAll(/\{(\w+)\}/g),
      ].map((match) => match[1]),
    );
  const mismatched = [];
  for (const key of keys) {
    const expected = placeholders(key);
    const actual = placeholders(EN[key]);
    const missing = [...expected].filter((name) => !actual.has(name));
    const extra = [...actual].filter((name) => !expected.has(name));
    if (missing.length || extra.length)
      mismatched.push(`${key} (缺 ${missing.join(',')} 多 ${extra.join(',')})`);
  }
  assert.deepEqual(mismatched, [], `这些翻译丢失或多余占位符：\n${mismatched.join('\n')}`);
});
