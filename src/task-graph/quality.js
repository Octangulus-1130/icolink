/**
 * 结果质量评估（O-208）。
 *
 * 这一层最容易走歪的地方，是把它做成「让模型打个分，低于 60 就算失败」。
 * 计划里第 7、8 条明确挡着这件事，原因很实在：
 *
 * - **模型评分不稳定。** 同一份结果换个措辞问，分数能差 30 分；把它当开关，
 *   用户会看到「上次能过的报告这次被拒了」，而没人能解释为什么。
 * - **它不可追溯。** 「AI 说不行」不是用户能据以修改的信息；「你声明要产出
 *   report.md，但这次没有」「任务 3 与任务 1 的输出首段完全相同」才是。
 *
 * 所以这里分成互不越界的两层：
 *
 * 1. **规则校验**（`runRuleChecks`）—— 确定性、可复现、能指出具体位置。
 *    判断「该有的文件有没有」「输出是不是空的」「两个任务是不是在说同一件事」。
 *    **结论完全由这一层决定。**
 * 2. **模型评审**（`modelReview`）—— 只说主观判断（要求覆盖得够不够、结论
 *    能不能落地），作为**附加信息**展示，不参与通过与否。
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { extractJsonObject } from '../json-extract.js';

/** 规则项级别。`error` 会拉低结论，其余只是提示。 */
export const CHECK_LEVEL = Object.freeze({
  ERROR: 'error',
  WARN: 'warn',
  INFO: 'info',
});

/** 整体结论。只有规则能决定它。 */
export const VERDICT = Object.freeze({
  OK: 'ok',
  ATTENTION: 'attention',
  DEFECTIVE: 'defective',
});

function text(value, limit = 400) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

/**
 * 取输出首段做「是不是在说同一件事」的指纹。
 *
 * 不用编辑距离也不用向量：这里要抓的是「复读」这种粗糙情况——几个任务各自
 * 把同一段话抄了一遍。真正的语义重复交给可选的模型评审，规则层保持便宜与确定。
 */
function fingerprint(output) {
  return text(output, 200)
    .replace(/\s+/g, ' ')
    .replace(/[，。；：、,.!?;:]/g, '')
    .trim();
}

/** 没有扩展名但确实是文件的常见名字。 */
const EXTENSIONLESS_FILES = new Set([
  'makefile',
  'dockerfile',
  'containerfile',
  'procfile',
  'jenkinsfile',
  'license',
  'readme',
  'changelog',
  'gitignore',
  'dockerignore',
]);

/** 期望产出里哪些是文件。没有分隔符、也没有字母扩展名的，按「结论」看。 */
function looksLikeFile(name) {
  const value = String(name || '').trim();
  if (!value) return false;
  if (/[\\/]/.test(value)) return true;
  if (EXTENSIONLESS_FILES.has(value.toLowerCase())) return true;
  // 只认字母扩展名：`v1.2` 这类版本号不该被当成文件。
  return /\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(value);
}

function normFile(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .toLowerCase();
}

/** 完成任务的依赖是否全部满足：显式规则，不靠「状态看起来对」。 */
function pushDependencyChecks(completed, byId, push) {
  for (const task of completed) {
    const deps = Array.isArray(task.dependencies)
      ? task.dependencies.filter((dep) => typeof dep === 'string' && dep)
      : [];
    if (!deps.length) continue;
    const unmet = [];
    for (const depId of deps) {
      const dep = byId.get(depId);
      if (!dep) unmet.push(`${depId}（缺失）`);
      else if (dep.status !== 'COMPLETED') unmet.push(`${depId}（${dep.status || 'UNKNOWN'}）`);
    }
    if (unmet.length) {
      push(
        'dependency_unsatisfied',
        CHECK_LEVEL.ERROR,
        `任务 ${task.id} 的依赖尚未全部完成：${unmet.join('、')}`,
        task.id,
        {
          taskId: task.id,
          deps: unmet,
        },
      );
    }
  }
}

/** 引用有效性（A-03）：调用方传入已解析 citations，规则层不直接依赖存储。 */
function pushCitationChecks(citations, push) {
  if (!Array.isArray(citations) || !citations.length) return;
  const invalid = citations.filter((item) => item && item.valid === false);
  if (!invalid.length) return;
  const labels = invalid.slice(0, 8).map((item) => {
    const range = item.from
      ? item.to && item.to !== item.from
        ? `:${item.from}-${item.to}`
        : `:${item.from}`
      : '';
    const reason = item.reason ? `（${item.reason}）` : '';
    return `${item.id || '?'}${range}${reason}`;
  });
  push('invalid_citations', CHECK_LEVEL.ERROR, `有 ${invalid.length} 条无效引用：${labels.join('、')}`, '', {
    count: invalid.length,
    refs: invalid.slice(0, 8).map((item) => {
      const range = item.from
        ? item.to && item.to !== item.from
          ? `:${item.from}-${item.to}`
          : `:${item.from}`
        : '';
      return `${item.id || '?'}${range}`;
    }),
  });
}

function extraArtifactChecks(artifactChecks) {
  const list = Array.isArray(artifactChecks)
    ? artifactChecks
    : Array.isArray(artifactChecks?.checks)
      ? artifactChecks.checks
      : [];
  return list
    .filter((check) => check && typeof check === 'object' && check.id && check.detail)
    .map((check) => ({
      id: String(check.id).slice(0, 40),
      level: [CHECK_LEVEL.ERROR, CHECK_LEVEL.WARN, CHECK_LEVEL.INFO].includes(check.level)
        ? check.level
        : CHECK_LEVEL.ERROR,
      detail: String(check.detail).slice(0, 400),
      taskId: typeof check.taskId === 'string' ? check.taskId.slice(0, 40) : '',
      params: check.params && typeof check.params === 'object' ? check.params : {},
    }));
}

/**
 * 跑规则校验。纯函数，不依赖任何外部服务。
 *
 * 可选注入：`citations`（已解析的引用记录）与 `artifactChecks`（异步文件检查的
 * 结果）。不传时保持旧行为，旧运行与旧调用不会额外读盘或报错。
 *
 * @param {{tasks: Array}} graph TaskGraph 或它的 snapshot
 * @param {{citations?: Array|null, artifactChecks?: Array|{checks: Array}|null}} [options]
 * @returns {{checks: Array, errors: number, warnings: number}}
 */
export function runRuleChecks(graph, options = {}) {
  const tasks = Array.isArray(graph?.tasks) ? graph.tasks : [];
  const checks = [];
  const { citations = null, artifactChecks = null } = options && typeof options === 'object' ? options : {};
  // params 是结构化参数（A-10 收尾扩展）：界面按 id + params 拼当前语言的
  // 说明，detail 仍是中文整句，兼容日志、导出与既有断言。
  const push = (id, level, detail, taskId = '', params = {}) => {
    checks.push({
      id,
      level,
      detail,
      taskId,
      params,
    });
  };

  // 条件跳过的任务状态也是 COMPLETED，但它没有产出：把它算进「完成」，
  // 会把一条合法的分支判成「声明产出却没产出」。
  const completed = tasks.filter((task) => task.status === 'COMPLETED' && task.skipped !== true);
  const failed = tasks.filter((task) => task.status === 'FAILED');
  const blocked = tasks.filter((task) => task.status === 'BLOCKED');
  const byId = new Map(
    tasks.filter((task) => task && typeof task.id === 'string').map((task) => [task.id, task]),
  );

  if (failed.length) {
    push(
      'failed_tasks',
      CHECK_LEVEL.ERROR,
      `有 ${failed.length} 个任务失败：${failed.map((t) => t.id).join('、')}`,
      '',
      { count: failed.length, ids: failed.map((item) => item.id) },
    );
  }
  if (blocked.length) {
    // BLOCKED 不是这些任务自己的错，但它意味着这次结果不完整。
    push('blocked_tasks', CHECK_LEVEL.INFO, `有 ${blocked.length} 个任务因上游失败未执行`, '', {
      count: blocked.length,
    });
  }
  pushDependencyChecks(completed, byId, push);
  pushCitationChecks(citations, push);

  // 要求独立复核但没审成：不能因为任务状态被写成 COMPLETED 就当作通过。
  // 这是质量结论的硬错误，不是提示——「没审」和「审过没问题」是两件事。
  for (const task of tasks) {
    if (task.skipped === true || !Array.isArray(task.reviews)) continue;
    const unreviewed = task.reviews.find((review) => review?.status === 'UNREVIEWED');
    if (!unreviewed) continue;
    push(
      'unreviewed_review',
      CHECK_LEVEL.ERROR,
      `任务 ${task.id} 要求独立复核，但复核未完成：${unreviewed.raw || '没有独立复核者'}`,
      task.id,
      { taskId: task.id, raw: unreviewed.raw || '' },
    );
  }

  // 第 2 条：声明要产出的文件，是不是真的产出了。
  for (const task of completed) {
    const declared = Array.isArray(task.expectedOutput) ? task.expectedOutput : [];
    // 规划提示允许 expectedOutput 写「文件名或结论」。结论（如「文本回复：OK」）
    // 本来就不会出现在 artifacts 里，按文件校验它必然误报——这正是真实模型
    // 验收时踩到的：任务成功、输出正常，却被判「没有记录到这些文件」。
    const expected = declared.filter(looksLikeFile);
    const actual = Array.isArray(task.artifacts) ? task.artifacts : [];
    if (!expected.length) continue;
    // 统一成正斜杠再比：模型写 `tmp-exp/hello2.txt`，Windows 上实际记录是
    // `tmp-exp\hello2.txt`。不归一化就会把真实产出判成「没产出」。
    const norm = (value) =>
      String(value || '')
        .replace(/\\/g, '/')
        .toLowerCase();
    const lower = actual.map(norm);
    const missing = expected.filter((want) => {
      const needle = norm(want);
      return !lower.some((have) => have === needle || have.endsWith(`/${needle}`));
    });
    if (missing.length) {
      push(
        'missing_expected',
        CHECK_LEVEL.ERROR,
        `任务 ${task.id} 声明要产出 ${missing.join('、')}，但没有记录到这些文件`,
        task.id,
        { taskId: task.id, files: missing },
      );
    }
  }

  // 空输出：完成但没有内容，多半是模型敷衍或输出被截断。
  for (const task of completed) {
    if (!text(task.output)) {
      push('empty_output', CHECK_LEVEL.ERROR, `任务 ${task.id} 已完成但输出为空`, task.id, {
        taskId: task.id,
      });
    }
  }

  // 来源可追溯性（第 4 条）：追踪失败时要说明，不能假装「没有产出」。
  for (const task of completed) {
    const info = task.provenance;
    if (info && info.tracked === false) {
      push(
        'untracked',
        CHECK_LEVEL.WARN,
        `任务 ${task.id} 的产出没有被追踪到（目录不可读或过大），来源未知`,
        task.id,
        { taskId: task.id },
      );
    }
  }

  // 第 5 条：明显重复。两个任务的输出首段一模一样，几乎一定有一个是复读。
  const seen = new Map();
  for (const task of completed) {
    const fp = fingerprint(task.output);
    if (fp.length < 30) continue;
    const prev = seen.get(fp);
    if (prev) {
      push(
        'duplicate_output',
        CHECK_LEVEL.WARN,
        `任务 ${prev} 与任务 ${task.id} 的输出开头完全相同，疑似重复内容`,
        task.id,
        { prev, taskId: task.id },
      );
    } else {
      seen.set(fp, task.id);
    }
  }

  // 第 3 条的一半：多个任务声明产出同一个文件，会在同一份文件上互相覆盖。
  // （另一半「内容互相矛盾」属于语义判断，交给可选的模型评审。）
  const claims = new Map();
  for (const task of tasks) {
    if (task.skipped === true) continue;
    for (const want of (Array.isArray(task.expectedOutput) ? task.expectedOutput : []).filter(
      looksLikeFile,
    )) {
      const key = want.toLowerCase();
      if (!claims.has(key)) claims.set(key, []);
      claims.get(key).push(task.id);
    }
  }
  for (const [file, owners] of claims) {
    if (owners.length > 1 && new Set(owners).size > 1) {
      push('shared_output', CHECK_LEVEL.WARN, `${owners.join('、')} 都声明要产出 ${file}，可能互相覆盖`, '', {
        owners,
        file,
      });
    }
  }

  for (const check of extraArtifactChecks(artifactChecks)) checks.push(check);

  const errors = checks.filter((check) => check.level === CHECK_LEVEL.ERROR).length;
  const warnings = checks.filter((check) => check.level === CHECK_LEVEL.WARN).length;
  return { checks, errors, warnings };
}

/**
 * 汇总成最终结论。
 *
 * **`modelReview` 不参与 `verdict`**（第 8 条）。它只被原样带出去供展示与人工判断，
 * 因为「AI 自评分决定任务成败」正是计划明确禁止的那件事。
 *
 * @param {object} graph 任务图
 * @param {object} options
 * @param {object|null} [options.modelReview] 可选的模型评审结果，仅作附加信息
 * @param {Array|null} [options.citations] 已解析的引用记录（可选）
 * @param {Array|{checks: Array}|null} [options.artifactChecks] 异步文件检查结果（可选）
 */
export function assessQuality(graph, { modelReview = null, artifactChecks = null, citations = null } = {}) {
  const { checks } = runRuleChecks(graph, { artifactChecks, citations });
  return qualityResult(checks, modelReview);
}

/**
 * 引用校验可能在质量报告落盘之后才完成（汇总输出、异步文件核对）：
 * 只重算 invalid_citations 与汇总结论，保留原规则检查与模型评审，避免重复读盘。
 */
export function recomputeQualityWithCitations(quality, citations = null) {
  if (!quality || typeof quality !== 'object') return null;
  const previous = Array.isArray(quality.ruleChecks?.checks) ? quality.ruleChecks.checks : [];
  const checks = previous.filter((check) => check?.id !== 'invalid_citations');
  pushCitationChecks(citations, (id, level, detail, taskId = '', params = {}) => {
    checks.push({ id, level, detail, taskId, params });
  });
  return qualityResult(checks, quality.modelReview || null);
}

function qualityResult(checks, modelReview) {
  const errors = checks.filter((check) => check.level === CHECK_LEVEL.ERROR).length;
  const warnings = checks.filter((check) => check.level === CHECK_LEVEL.WARN).length;
  let verdict = VERDICT.OK;
  if (errors > 0) verdict = VERDICT.DEFECTIVE;
  else if (warnings > 0) verdict = VERDICT.ATTENTION;

  // 给用户看的理由必须具体到「哪个任务、缺了什么」，不是「质量不高」。
  const listed = checks.filter((check) => check.level !== CHECK_LEVEL.INFO);
  const reasons = listed.map((check) => check.detail);
  // 结构化理由（第三轮 B-01）：同一条理由的 id + params，英文界面按 code 拼句。
  const reasonItems = listed.map((check) => ({
    id: check.id,
    taskId: check.taskId || '',
    params: check.params || {},
  }));

  return {
    verdict,
    // C3：确定性规则检查显式标为 verifier=rule-checks（不是 Harness）。
    verifier: 'rule-checks',
    // 规则结论与模型判断分开存放：混在一起会让「谁说的」变成一笔糊涂账。
    ruleChecks: { checks, errors, warnings },
    // 只作辅助信息。界面应标成「AI 评审意见」，不能写成「质量分不及格」。
    modelReview: modelReview || null,
    reasons,
    reasonItems,
    // 一句话概括，给日志与汇总用。
    summary: summarize(verdict, errors, warnings),
  };
}

function summarize(verdict, errors, warnings) {
  if (verdict === VERDICT.DEFECTIVE) return `发现 ${errors} 个必须处理的问题`;
  if (verdict === VERDICT.ATTENTION) return `有 ${warnings} 处需要留意`;
  return '规则校验未发现问题';
}

const ARTIFACT_SAFE_CODES = new Set(['missing', 'not_file', 'unreadable', 'too_large', 'timeout']);
const ARTIFACT_REASON_TEXT = Object.freeze({
  missing: '文件不存在',
  not_file: '不是普通文件',
  unreadable: '无法读取',
  too_large: '文件过大',
  timeout: '检查超时',
});
const ARTIFACT_DEFAULTS = Object.freeze({
  limit: 24,
  maxLimit: 64,
  timeoutMs: 2000,
  maxDurationMs: 10000,
  maxBytes: 64 * 1024 * 1024,
});

function clampSetting(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

async function withDeadline(work, deadline) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    const error = new Error('artifact_deadline');
    error.artifactTimeout = true;
    throw error;
  }
  let timer = null;
  try {
    const pending = Promise.resolve().then(work);
    // 超时先赢时，晚到的拒绝/错误不能变成 unhandledRejection。
    pending.catch(() => {});
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error('artifact_deadline');
        error.artifactTimeout = true;
        reject(error);
      }, remaining);
      // 调用方正在等这次超时；不能 unref，否则底层 work 只剩未决 Promise 时
      // 事件循环会提前退出，超时既不会触发，调用方也永远拿不到结果。
    });
    return await Promise.race([pending, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 默认的产物检查：所有 fs 调用都走 fsOps，只返回安全 code，绝不带路径/原始错误。 */
async function defaultInspectArtifact(full, { maxBytes = ARTIFACT_DEFAULTS.maxBytes, fsOps = fs } = {}) {
  try {
    const info = await fsOps.stat(full);
    if (!info.isFile()) return { ok: false, code: 'not_file' };
    if (Number.isFinite(maxBytes) && info.size > maxBytes) return { ok: false, code: 'too_large' };
    await fsOps.access(full, fs.constants.R_OK);
    return { ok: true };
  } catch (error) {
    // 只区分「不存在」与「读不了」，不把 error.message（可能含绝对路径）带出去。
    const missing = error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
    return { ok: false, code: missing ? 'missing' : 'unreadable' };
  }
}

function safeArtifactCode(result) {
  for (const raw of [result?.code, result?.reason]) {
    if (typeof raw !== 'string') continue;
    const code = raw.trim().toLowerCase();
    if (ARTIFACT_SAFE_CODES.has(code)) return code;
  }
  return 'unreadable';
}

function unsafePathCheck(task, code = 'unsafe_path') {
  const label = code === 'outside_cwd' ? '路径越出工作目录' : '路径格式不允许';
  return {
    id: 'expected_file_unsafe',
    level: CHECK_LEVEL.ERROR,
    detail: `任务 ${task.id} 的产出路径不安全（${label}）`,
    taskId: task.id,
    params: { taskId: task.id, reason: code },
  };
}

/** 规范化相对产物路径；拒绝绝对路径、盘符、UNC/设备前缀、冒号、NUL、`..` 越界与空段。 */
function safeRelativeTarget(raw) {
  if (typeof raw !== 'string' || !raw || raw.includes('\0') || raw.includes(':')) return null;
  const slash = raw.replace(/\\/g, '/');
  if (slash.startsWith('/') || slash.startsWith('//')) return null;
  if (/^[A-Za-z]:/.test(raw) || /^[A-Za-z]:/.test(slash)) return null;
  const segments = slash.split('/');
  if (segments.some((part) => part === '..' || part === '')) return null;
  const relative = segments.filter((part) => part !== '.').join('/');
  return relative || null;
}

/** cwd 入口校验：在任何 fs 调用前拒绝 UNC、设备前缀、NUL、盘符相对与非常规路径。 */
function safeCwd(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.includes('\0')) return null;
  const slash = value.replace(/\\/g, '/');
  if (slash.startsWith('//')) return null; // UNC / \\?\ / \\.\ 设备前缀
  if (value.includes(':')) {
    // 只接受标准盘符绝对路径前缀（如 C:\ 或 C:/），拒绝 C:relative 与非法盘符。
    if (!/^[A-Za-z]:[\\/]/.test(value) || value.lastIndexOf(':') !== 1) return null;
  }
  if (!path.isAbsolute(value)) return null;
  return value;
}

/** 词法 + realpath 双重 containment：软链逃逸在 Windows/POSIX 同规则拒绝。 */
function withinRoot(root, target) {
  const rel = path.relative(root, target);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

async function resolveSafeArtifact(task, target, realCwd, { deadline, fsOps }) {
  const relative = safeRelativeTarget(target);
  if (!relative) return { check: unsafePathCheck(task) };
  const full = path.resolve(realCwd, relative);
  if (!withinRoot(realCwd, full)) return { check: unsafePathCheck(task, 'outside_cwd') };
  try {
    const real = await withDeadline(() => fsOps.realpath(full), deadline);
    if (!withinRoot(realCwd, real)) return { check: unsafePathCheck(task, 'outside_cwd') };
  } catch (error) {
    if (error?.artifactTimeout) {
      return { check: artifactCheckOf(task, relative, { ok: false, code: 'timeout' }) };
    }
    const missing = error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
    if (!missing) return { check: artifactCheckOf(task, relative, { ok: false, code: 'unreadable' }) };
  }
  return { full, relative };
}

function artifactCheckOf(task, target, result) {
  if (result?.ok === true) return null;
  const code = safeArtifactCode(result);
  if (code === 'missing') {
    return {
      id: 'expected_file_missing',
      level: CHECK_LEVEL.ERROR,
      detail: `任务 ${task.id} 声明的产出文件不存在：${target}`,
      taskId: task.id,
      params: { taskId: task.id, file: target },
    };
  }
  return {
    id: 'expected_file_unreadable',
    level: CHECK_LEVEL.ERROR,
    detail: `任务 ${task.id} 的产出文件不可读：${target}（${ARTIFACT_REASON_TEXT[code] || ARTIFACT_REASON_TEXT.unreadable}）`,
    taskId: task.id,
    params: { taskId: task.id, file: target, reason: code },
  };
}

function targetArtifactOf(task, want) {
  const actual = (Array.isArray(task.artifacts) ? task.artifacts : []).filter(
    (item) => typeof item === 'string',
  );
  const w = normFile(want);
  return (
    actual.find((have) => {
      const h = normFile(have);
      return h === w || h.endsWith(`/${w}`);
    }) || want
  );
}

async function inspectWithTimeout(inspect, full, meta, timeoutMs) {
  let timer = null;
  try {
    const work = Promise.resolve().then(() => inspect(full, meta));
    // 超时先赢时，晚到的拒绝不应变成 unhandledRejection。
    work.catch(() => {});
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error('artifact_inspect_timeout');
        error.artifactTimeout = true;
        reject(error);
      }, timeoutMs);
      // 不 unref：计时器是等待超时期间唯一的活动句柄时必须让事件循环保持存活。
    });
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function inspectOneArtifact(task, full, relative, options, inspect) {
  if (Date.now() >= options.deadline) {
    return artifactCheckOf(task, relative, { ok: false, code: 'timeout' });
  }
  const budget = Math.max(1, Math.min(options.timeoutMs, options.deadline - Date.now()));
  try {
    const result = await inspectWithTimeout(
      inspect,
      full,
      { taskId: task.id, file: relative, cwd: options.cwd, maxBytes: options.maxBytes },
      budget,
    );
    return artifactCheckOf(task, relative, result);
  } catch (error) {
    // 不把注入检查或 fs 的原始错误消息写进结果。
    return artifactCheckOf(task, relative, {
      ok: false,
      code: error?.artifactTimeout ? 'timeout' : 'unreadable',
    });
  }
}

function emptyArtifactResult(reason) {
  return { checks: [], errors: 0, warnings: 0, checked: 0, skipped: true, reason };
}

function artifactSettings({ limit, timeoutMs, maxDurationMs, maxBytes }) {
  return {
    maxFiles: clampSetting(limit, ARTIFACT_DEFAULTS.limit, 1, ARTIFACT_DEFAULTS.maxLimit),
    perTimeout: clampSetting(timeoutMs, ARTIFACT_DEFAULTS.timeoutMs, 1, 10_000),
    duration: clampSetting(maxDurationMs, ARTIFACT_DEFAULTS.maxDurationMs, 1, 60_000),
    byteLimit: clampSetting(maxBytes, ARTIFACT_DEFAULTS.maxBytes, 1, 1024 * 1024 * 1024),
  };
}

async function resolveArtifactRoot(cwd, fsOps, deadline) {
  const cwdText = safeCwd(cwd);
  if (!cwdText) return { error: 'cwd_required' };
  const ops = fsOps && typeof fsOps.realpath === 'function' ? fsOps : fs;
  try {
    const realCwd = await withDeadline(() => ops.realpath(cwdText), deadline);
    const info = await withDeadline(() => ops.stat(realCwd), deadline);
    if (!info.isDirectory()) return { error: 'invalid_cwd' };
    return { realCwd, ops };
  } catch (error) {
    return { error: error?.artifactTimeout ? 'timeout' : 'invalid_cwd' };
  }
}

async function checkOneExpectedArtifact(task, target, state) {
  const prepared = await resolveSafeArtifact(task, target, state.realCwd, state.prepOptions);
  if (prepared.check) return prepared.check;
  if (Date.now() >= state.deadline) {
    return artifactCheckOf(task, prepared.relative, { ok: false, code: 'timeout' });
  }
  return inspectOneArtifact(task, prepared.full, prepared.relative, state.options, state.runInspect);
}

/**
 * 可选的预期产物真实存在/可读检查（A-03）。
 *
 * 只在显式 cwd 非空时运行，所有路径必须落在 cwd 内部且 realpath 不逃逸；
 * 输出只含安全 code 与相对文件名，条数/大小/耗时都有上限。
 */
export async function checkExpectedArtifacts(graph, optionsInput = {}) {
  const { cwd = '', inspect = defaultInspectArtifact, fsOps = fs } = optionsInput;
  const settings = artifactSettings(optionsInput);
  const deadline = Date.now() + settings.duration;
  const root = await resolveArtifactRoot(cwd, fsOps, deadline);
  if (root.error) return emptyArtifactResult(root.error);
  const tasks = Array.isArray(graph?.tasks) ? graph.tasks : [];
  const checks = [];
  let checked = 0;
  const seen = new Set();
  const state = {
    realCwd: root.realCwd,
    deadline,
    prepOptions: { deadline, fsOps: root.ops },
    options: {
      cwd: root.realCwd,
      deadline,
      timeoutMs: settings.perTimeout,
      maxBytes: settings.byteLimit,
    },
    runInspect:
      inspect === defaultInspectArtifact
        ? (full, meta) => defaultInspectArtifact(full, { ...meta, fsOps: root.ops })
        : inspect,
  };
  outer: for (const task of tasks) {
    if (!task || task.status !== 'COMPLETED' || task.skipped === true) continue;
    const expected = (Array.isArray(task.expectedOutput) ? task.expectedOutput : []).filter(looksLikeFile);
    for (const want of expected) {
      const target = targetArtifactOf(task, want);
      const key = `${task.id}\u0000${normFile(target).slice(0, 300)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (checked >= settings.maxFiles) break outer;
      checked += 1;
      const check = await checkOneExpectedArtifact(task, target, state);
      if (check) checks.push(check);
    }
  }
  const errors = checks.filter((check) => check.level === CHECK_LEVEL.ERROR).length;
  return { checks, errors, warnings: 0, checked };
}

/**
 * 造模型评审的请求。
 *
 * 只用来回答规则覆盖不到的主观问题：要求覆盖得够不够、结论能不能落地、
 * 两个任务的说法有没有互相矛盾。它**不**参与通过判定。
 */
export function buildQualityPrompt(task) {
  return [
    '请评估下面这次协作的结果质量。只做判断，不要重写结果。',
    '',
    '## 用户的原始任务',
    text(task?.prompt, 4000),
    '',
    '## 各任务的产物',
    ...(Array.isArray(task?.results) ? task.results : []).map(
      (item) => `### ${item.id}：${text(item.title, 80)}\n${text(item.output, 1500) || '（空）'}`,
    ),
    '',
    '只输出 JSON，不要解释。格式：',
    '{"coversRequest":true,"contradictions":["…"],"actionable":"具体说明","notes":"其他观察"}',
    'coversRequest 回答「是否完整覆盖了用户要求」；contradictions 列出互相矛盾之处，没有就给空数组。',
  ].join('\n');
}

/**
 * 解析模型评审。解析不了就返回 null —— 它本来就是附加信息，
 * 不该因为格式不对而影响结论。
 */
export function parseQualityReview(raw) {
  const parsed = extractJsonObject(raw);
  if (!parsed) return null;
  return {
    // 缺失或非布尔时保留未知（null），不要把「没写」误报成「不覆盖」。
    coversRequest: typeof parsed?.coversRequest === 'boolean' ? parsed.coversRequest : null,
    contradictions: (Array.isArray(parsed?.contradictions) ? parsed.contradictions : [])
      .map((item) => text(item, 300))
      .filter(Boolean)
      .slice(0, 10),
    actionable: text(parsed?.actionable, 600),
    notes: text(parsed?.notes, 600),
  };
}
