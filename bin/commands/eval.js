/**
 * 阶段 4C `icolink eval`：本地评测实验室只读离线 CLI。
 *
 *   icolink eval list [--json]
 *   icolink eval report --input <fixture.json> [--json]
 *
 * 只读取本地 fixture 与内置任务集：不创建 core、不启动 Harness、不调用模型、
 * 不联网、不写运行数据、不获取数据目录写租约。--json 时 stdout 只有纯 JSON，
 * 错误一律走 stderr。真实批量评测需主人显式批准额度后单独执行，本命令不提供。
 */

import fs from 'node:fs';
import process from 'node:process';
import { buildEvalReport, listEvalTasks, renderEvalReportText } from '../../src/eval-lab/index.js';

const MAX_FIXTURE_BYTES = 2 * 1024 * 1024;

const HELP = `用法：
  icolink eval list [--json]
  icolink eval report --input <fixture.json> [--json]

本地评测实验室（阶段 4C）只读离线入口：
  list    查看固化评测任务集（版本、类别、交付物、评分标准元数据）
  report  读取离线结果数据集（合成 fixture）生成可复现基准报告

  --json  输出机器可读 JSON（默认输出人读摘要）

不启动 Harness、不调用模型、不联网、不写运行数据、不获取写租约。
真实批量评测会消耗额度，必须由主人显式批准后单独执行；本命令不提供真实运行，
也不会自动发起任何真实评测。`;

function printListHuman(listed, stdout) {
  stdout(
    `任务集 ${listed.taskSetVersion} · 策略 ${listed.policyVersion} · ${listed.total} 个任务（离线数据，不执行模型）`,
  );
  stdout(`类别覆盖：${listed.categories.map((item) => `${item.category}×${item.count}`).join(' · ')}`);
  for (const task of listed.tasks) {
    stdout(`  - ${task.id} [${task.category}] ${task.title}`);
    stdout(`    交付物：${task.deliverable}`);
    stdout(
      `    能力：${task.requiredCapabilities.join(', ') || '未声明'} · 复核：${task.reviewExpectation} · 标准项：${task.rubric.length}`,
    );
  }
}

export async function commandEval(argv, options = {}) {
  const {
    parseArgs,
    stdout = (line) => process.stdout.write(`${line}\n`),
    stderr = (line) => process.stderr.write(`${line}\n`),
    readFile = (file) => fs.readFileSync(file, 'utf8'),
    statSize = (file) => fs.statSync(file).size,
  } = options;
  if (typeof parseArgs !== 'function') {
    stderr('eval 缺少参数解析器');
    process.exitCode = 1;
    return;
  }
  const { flags, rest } = parseArgs(argv);
  const sub = rest[0] || '';
  if (flags.help) {
    stdout(HELP);
    return;
  }
  if (rest.length > 1) {
    stderr('用法：icolink eval list [--json] 或 icolink eval report --input <fixture.json> [--json]');
    process.exitCode = 1;
    return;
  }
  if (sub === 'list') {
    const listed = listEvalTasks();
    if (flags.json) stdout(JSON.stringify(listed, null, 2));
    else printListHuman(listed, stdout);
    return;
  }
  if (sub === 'report') {
    const input = typeof flags.input === 'string' ? flags.input.trim() : '';
    if (!input) {
      stderr('icolink eval report 需要 --input <fixture.json>（离线结果数据集；本命令不启动真实运行）');
      process.exitCode = 1;
      return;
    }
    let text;
    try {
      const size = statSize(input);
      if (!Number.isFinite(size) || size > MAX_FIXTURE_BYTES) {
        stderr(`输入文件超过上限（${MAX_FIXTURE_BYTES} 字节）或无法读取大小`);
        process.exitCode = 1;
        return;
      }
      text = readFile(input);
    } catch (error) {
      stderr(`无法读取输入文件（${error?.code || '读取失败'}）`);
      process.exitCode = 1;
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      stderr('输入不是合法 JSON（请检查 fixture 语法）');
      process.exitCode = 1;
      return;
    }
    const report = buildEvalReport({ dataset: parsed });
    if (flags.json) stdout(JSON.stringify(report, null, 2));
    else stdout(renderEvalReportText(report));
    return;
  }
  stderr('用法：icolink eval list [--json] 或 icolink eval report --input <fixture.json> [--json]');
  process.exitCode = 1;
}
