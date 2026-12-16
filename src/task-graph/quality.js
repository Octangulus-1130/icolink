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

/**
 * 跑规则校验。纯函数，不依赖任何外部服务。
 *
 * @param {{tasks: Array}} graph TaskGraph 或它的 snapshot
 * @returns {{checks: Array, errors: number, warnings: number}}
 */
export function runRuleChecks(graph) {
  const tasks = Array.isArray(graph?.tasks) ? graph.tasks : [];
  const checks = [];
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
 */
export function assessQuality(graph, { modelReview = null } = {}) {
  const { checks, errors, warnings } = runRuleChecks(graph);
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
  const source = String(raw || '');
  const start = source.indexOf('{');
  if (start === -1) return null;
  let end = source.lastIndexOf('}');
  while (end > start) {
    try {
      const parsed = JSON.parse(source.slice(start, end + 1));
      return {
        coversRequest: parsed?.coversRequest === true,
        contradictions: (Array.isArray(parsed?.contradictions) ? parsed.contradictions : [])
          .map((item) => text(item, 300))
          .filter(Boolean)
          .slice(0, 10),
        actionable: text(parsed?.actionable, 600),
        notes: text(parsed?.notes, 600),
      };
    } catch {
      end = source.lastIndexOf('}', end - 1);
    }
  }
  return null;
}
