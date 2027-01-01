/**
 * 阶段 4B `icolink compat matrix [--json]`：只读兼容矩阵。
 *
 * 与 HTTP `/api/compat/matrix` 同源。只复用本地探测状态与能力画像缓存，
 * 不跑 --help、不调用模型、不写盘、不输出密钥/绝对路径。
 */

import process from 'node:process';
import { createCore } from '../../src/core.js';
import { buildCompatMatrix } from '../../src/compat-matrix.js';

const HELP = `用法：icolink compat matrix [--json]

只读输出各 Harness 的检测状态、版本兼容结论、能力证据计数
（proven / declared / unknown / absent）、解析降级提示与诊断指引。
不调用模型、不跑 --help、不写入数据，不包含密钥或绝对路径。

  --json   输出机器可读 JSON（默认输出人读摘要）

真实 CLI 回归（会消耗额度）请用：npm run compat -- --yes --only <id>`;

function printHuman(matrix, stdout) {
  const { counts } = matrix;
  stdout(
    `Harness ${counts.harnesses} · 已检测 ${counts.detected} · 未安装 ${counts.notDetected} · 探测失败 ${counts.probeFailed}`,
  );
  stdout(
    `版本兼容：已验证 ${counts.compatibility.verified} · 已变化 ${counts.compatibility.changed} · 本地探测 ${counts.compatibility.local} · 未知 ${counts.compatibility.unknown}`,
  );
  stdout(
    `能力证据：proven ${counts.capabilities.proven} · declared ${counts.capabilities.declared} · unknown ${counts.capabilities.unknown} · absent ${counts.capabilities.absent}`,
  );
  for (const item of matrix.harnesses) {
    const mark = item.detected ? (item.detectionStatus === 'probe_failed' ? '!' : '✓') : '·';
    const version = item.version || '未知版本';
    const compat = item.compatibility?.code || 'unknown';
    const caps = item.capabilities?.counts || {};
    stdout(
      `  ${mark} ${item.id}  ${version}  compat=${compat}  proven=${caps.proven || 0} declared=${caps.declared || 0} unknown=${caps.unknown || 0} absent=${caps.absent || 0}`,
    );
    if (item.limitations?.length) stdout(`     限制：${item.limitations.join(', ')}`);
    for (const guide of item.diagnostics || []) stdout(`     诊断：${guide.hint}`);
    if (item.parser?.hint) stdout(`     解析：${item.parser.hint}`);
  }
}

export async function commandCompat(argv, options = {}) {
  const {
    parseArgs,
    createCoreImpl = createCore,
    stdout = (line) => process.stdout.write(`${line}\n`),
    stderr = (line) => process.stderr.write(`${line}\n`),
  } = options;
  if (typeof parseArgs !== 'function') {
    stderr('compat matrix 缺少参数解析器');
    process.exitCode = 1;
    return;
  }
  const { flags, rest } = parseArgs(argv);
  const sub = rest[0] || '';
  if (flags.help) {
    stdout(HELP);
    return;
  }
  if (sub !== 'matrix') {
    stderr('用法：icolink compat matrix [--json]（真实回归请用 npm run compat -- --yes）');
    process.exitCode = 1;
    return;
  }
  const core = createCoreImpl();
  const harnesses = await core.config.listHarnessesAsync();
  const profiles =
    typeof core.config.capabilityProfiles === 'function' ? core.config.capabilityProfiles() : {};
  const matrix = buildCompatMatrix({ harnesses, profiles });
  if (flags.json) stdout(JSON.stringify(matrix, null, 2));
  else printHuman(matrix, stdout);
}
