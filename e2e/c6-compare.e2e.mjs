/* eslint-disable max-lines-per-function -- 6C E2E 夹具与多选/矩阵/390/无控制台错误断言集中一条场景便于顺序验收。 */
/**
 * 批次 6C E2E：多选运行对比（2–4 条并排矩阵 + 按任务/步骤对齐 + 产物/结论差异 +
 * 同题族一键加入 + 长内容默认折叠 + 390 不溢出 + 无控制台错误）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { boot, openPage, seedRun } from './f3-helpers.mjs';

const ISO = '2026-12-27T12:00:00.000Z';

function runSeed(ready, { title, prompt, createdAt, overrides = {} }) {
  const run = seedRun(ready.store, ready.dir, {
    title,
    prompt,
    workflowId: 'wf_c6compare1',
    workflowName: '对比模板',
    workflowVersion: 1,
    createdAt,
    graph: {
      tasks: [
        {
          id: 't1',
          title: '写报告',
          status: 'COMPLETED',
          assignedHarness: 'workbuddy',
          attempts: 1,
          artifacts: ['out/a.md'],
          reviews: [
            {
              revision: 0,
              status: 'PASS',
              checkerRole: 'checker',
              reviewerHarnessId: 'dsh',
              independenceOk: true,
              at: ISO,
              issues: [],
              findings: [],
            },
          ],
        },
        {
          id: 't2',
          title: '复核数据',
          status: 'COMPLETED',
          assignedHarness: 'dsh',
          attempts: 1,
          artifacts: ['out/b.md'],
          reviews: [],
        },
      ],
      nodeMap: {},
      ok: true,
    },
    ...overrides,
  });
  ready.knowledgeByRun.set(run.id, { entries: [] });
  // 顶层步骤与任务对齐，供按任务/步骤矩阵展示。
  const live = ready.store.get(run.id);
  if (overrides.synthesis) live.synthesis = { ...overrides.synthesis };
  if (overrides.quality) live.quality = { ...overrides.quality };
  ready.store.addStep(run.id, {
    harnessId: 'workbuddy',
    name: 'WorkBuddy',
    monogram: 'WB',
    role: 'maker',
    taskId: 't1',
    label: '写报告',
  });
  const steps = ready.store.get(run.id).steps || [];
  for (const step of steps) {
    ready.store.updateStep(run.id, step.id, {
      state: 'COMPLETED',
      startedAt: '2026-12-27T12:00:10.000Z',
      endedAt: '2026-12-27T12:00:20.000Z',
      durationMs: 10_000,
    });
  }
  ready.store.finishRun(
    run.id,
    overrides.state || 'COMPLETED',
    '',
    overrides.state && overrides.state !== 'COMPLETED' ? null : 'ok',
  );
  return run;
}

test('6C 运行对比 UI：多选 2–4 条、矩阵、任务对齐、产物/结论折叠、同题族加入、390 不溢出', async (t) => {
  const ready = await boot(t, { settings: { planner: { llm: { enabled: 'off' } } } });

  const c = runSeed(ready, {
    title: '同题族旧运行 C',
    prompt: '同题族旧运行 C',
    createdAt: '2026-12-27T10:00:00.000Z',
    overrides: {
      state: 'COMPLETED',
      outcome: 'ok',
      budget: {
        tokens: { value: 300, source: 'estimated', note: '按字符数估算，不是 CLI 回报的真实用量' },
        cost: { value: 0.01, source: 'estimated', note: '按单价估算，不是账单金额' },
      },
      synthesis: { output: '结论第一行\n结论第二行\n结论第三行' },
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  runSeed(ready, {
    title: '对比运行 B',
    prompt: '对比运行 B',
    createdAt: '2026-12-27T10:01:00.000Z',
    overrides: {
      state: 'FAILED',
      outcome: null,
      budget: {
        tokens: { value: null, source: 'unknown', note: '该 CLI 没有回报 token 用量' },
        cost: { value: 0, source: 'measured', note: 'Harness 回报的 token 用量' },
      },
      synthesis: {
        output: `结论第一行\n结论第二行改了\n结论第三行\n新增一行\n绝对路径 ${ready.dir}\\secret.txt`,
      },
      failures: [
        { stepId: 'missing-step', harnessId: 'dsh', state: 'FAILED', reason: 'timeout', error: '超时' },
      ],
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  runSeed(ready, {
    title: '对比基准运行 A',
    prompt: '对比基准运行 A',
    createdAt: '2026-12-27T10:02:00.000Z',
    overrides: {
      state: 'COMPLETED',
      outcome: 'ok',
      budget: {
        tokens: { value: 1000, source: 'measured', note: 'Harness 回报的 token 用量' },
        cost: { value: 0.02, source: 'measured', note: 'Harness 回报的费用' },
      },
      synthesis: { output: '结论第一行\n结论第二行\n结论第三行' },
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 25));
  const d = runSeed(ready, {
    title: '独立运行 D',
    prompt: '独立运行 D',
    createdAt: '2026-12-27T10:03:00.000Z',
    overrides: {
      state: 'COMPLETED',
      outcome: 'ok',
      workflowId: 'wf_c6other2',
      workflowName: '另一模板',
      workflowVersion: 1,
      synthesis: { output: '独立结论 D' },
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  runSeed(ready, {
    title: '独立运行 E',
    prompt: '独立运行 E',
    createdAt: '2026-12-27T10:04:00.000Z',
    overrides: {
      state: 'COMPLETED',
      outcome: 'ok',
      workflowId: 'wf_c6other3',
      workflowName: '第三模板',
      workflowVersion: 1,
      synthesis: { output: '独立结论 E' },
    },
  });

  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  const consoleErrors = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });

  await page.locator('#history-list .history', { hasText: '对比基准运行 A' }).first().click();
  await page.waitForFunction(
    () => (document.getElementById('run-title')?.textContent || '').includes('对比基准运行 A'),
    null,
    { timeout: 10_000 },
  );

  // 通过运行「更多」菜单打开对比弹窗（旧 ID #compare-btn 已按 G1 移除，新入口保持可用）。
  await page.click('#run-more-btn');
  await page.waitForSelector('#run-compare-btn:not([hidden])', { timeout: 5_000 });
  await page.click('#run-compare-btn');
  await page.waitForSelector('#run-compare-dialog[open]', { timeout: 5_000 });
  await page.waitForSelector('#run-compare-dialog .compare-matrix', { timeout: 10_000 });

  const initial = await page.evaluate(() => {
    const dialog = document.getElementById('run-compare-dialog');
    const picker = document.getElementById('run-compare-picker');
    const checks = [...(picker?.querySelectorAll('input[type="checkbox"]') || [])].map((input) => ({
      value: input.value,
      checked: input.checked,
      disabled: input.disabled,
      text: input.closest('label')?.textContent || '',
    }));
    const headers = [...dialog.querySelectorAll('.compare-matrix:not(.compare-align-table) thead th')].map(
      (th) => th.textContent.trim(),
    );
    return {
      text: dialog.innerText,
      checks,
      headers,
      matrixRows: dialog.querySelectorAll('.compare-matrix tbody tr').length,
      chips: document.getElementById('run-compare-chips')?.textContent || '',
    };
  });
  assert.equal(initial.checks.length, 5, '候选运行全部可选');
  assert.equal(
    initial.checks.filter((item) => item.checked).length,
    2,
    '默认选中当前运行与另一条（旧两两对比可用）',
  );
  assert.ok(initial.headers.length >= 3, '并排矩阵有指标列 + 至少两条运行列');
  assert.equal(initial.headers[0], '指标');
  assert.ok(initial.matrixRows >= 7, '矩阵包含状态/耗时/步骤/任务/失败/质量/复核/Token/费用等行');
  assert.match(initial.text, /未知/, '三态未知要显示未知');
  assert.match(initial.text, /按任务\/步骤对齐/);
  assert.match(initial.text, /写报告/);
  assert.match(initial.text, /产物差异/);
  assert.match(initial.text, /同题族/);
  assert.equal(/run_[A-Za-z0-9_-]{4,40}/.test(initial.text), false, '默认层不暴露内部运行 ID');
  assert.equal(/[a-f0-9]{64}/.test(initial.text), false, '默认层不暴露原始长哈希');
  assert.equal(initial.text.includes(ready.dir), false, '默认层不暴露绝对路径');

  // 长内容默认折叠：产物差异与结论差异都是 <details> 且默认收起。
  const folded = await page.evaluate(() => {
    const details = [...document.querySelectorAll('#run-compare-dialog details.compare-fold')];
    return details.map((node) => ({
      className: node.className,
      open: node.open,
      summary: node.querySelector('summary')?.textContent || '',
    }));
  });
  assert.ok(folded.length >= 2, '产物差异与结论差异应使用可折叠块');
  assert.ok(
    folded.every((item) => item.open === false),
    '长内容默认折叠',
  );

  // 同题族一键加入对比：未选中的同模板运行 C 有「加入对比」按钮，点击后矩阵变为 3 条。
  const familyAdd = page.locator(`#run-compare-dialog [data-add-run-id="${c.id}"]`).first();
  await familyAdd.waitFor({ state: 'visible', timeout: 5_000 });
  await familyAdd.click();
  await page.waitForFunction(
    () =>
      document.querySelectorAll('#run-compare-dialog .compare-matrix:not(.compare-align-table) thead th')
        .length === 4,
    null,
    { timeout: 10_000 },
  );
  const afterFamily = await page.evaluate(() => ({
    checked: document.querySelectorAll('#run-compare-picker input:checked').length,
    chips: document.getElementById('run-compare-chips')?.textContent || '',
  }));
  assert.equal(afterFamily.checked, 3, '同题族一键加入后选中 3 条');
  assert.match(afterFamily.chips, /3\/4/);

  // 再多选第 4 条并点「开始对比」，达到上限 4 条；第 5 条自动禁用。
  await page.locator(`#run-compare-picker input[value="${d.id}"]`).check();
  await page.click('#run-compare-run-btn');
  await page.waitForFunction(
    () =>
      document.querySelectorAll('#run-compare-dialog .compare-matrix:not(.compare-align-table) thead th')
        .length === 5,
    null,
    { timeout: 10_000 },
  );
  const limitState = await page.evaluate(() => {
    const inputs = [...document.querySelectorAll('#run-compare-picker input')].map((input) => ({
      checked: input.checked,
      disabled: input.disabled,
    }));
    return {
      checked: inputs.filter((item) => item.checked).length,
      chips: document.getElementById('run-compare-chips')?.textContent || '',
      uncheckedDisabled: inputs.filter((item) => !item.checked),
    };
  });
  assert.equal(limitState.checked, 4, '最多 4 条并排');
  assert.match(limitState.chips, /4\/4/);
  assert.ok(limitState.uncheckedDisabled.length >= 1, '仍有未选中的运行');
  assert.ok(
    limitState.uncheckedDisabled.every((item) => item.disabled === true),
    '选满 4 条后其余运行禁用',
  );
  const three = await page.evaluate(() => {
    const dialog = document.getElementById('run-compare-dialog');
    const details = [...dialog.querySelectorAll('details.compare-fold')];
    for (const node of details)
      if ((node.querySelector('summary')?.textContent || '').includes('产物差异')) node.open = true;
    for (const node of details)
      if ((node.querySelector('summary')?.textContent || '').includes('结论')) node.open = true;
    return {
      headers: [...dialog.querySelectorAll('.compare-matrix:not(.compare-align-table) thead th')].map((th) =>
        th.textContent.trim(),
      ),
      checks: document.querySelectorAll('#run-compare-picker input:checked').length,
      chips: document.getElementById('run-compare-chips')?.textContent || '',
      foldedText: details.map((node) => node.textContent || '').join('\n'),
      alignmentText: dialog.querySelector('.compare-alignment')?.textContent || '',
      diffLines: dialog.querySelectorAll('.compare-diff-line').length,
    };
  });
  assert.equal(three.headers.length, 5, '4 条运行并排 + 指标列');
  assert.equal(three.checks, 4);
  assert.match(three.chips, /4\/4/);
  const matrixText = await page.evaluate(
    () => document.querySelector('#run-compare-dialog .compare-matrix')?.textContent || '',
  );
  assert.match(matrixText, /估算/, '估算口径要标明');
  assert.match(matrixText, /实测/, '实测口径要标明');
  assert.match(three.foldedText, /out\/a\.md/);
  assert.match(three.foldedText, /仅部分运行有|内容不同|一致/);
  assert.match(three.foldedText, /新增 \d+ 行/);
  assert.ok(three.diffLines > 0, '展开后显示行级结论差异');
  assert.match(three.alignmentText, /通过/);
  assert.equal(three.foldedText.includes(ready.dir), false, '折叠内容也不泄漏绝对路径');

  // 同题族：未选中的运行可一键加入对比（此时已 3 条，再按需确认按钮存在或已全选）。
  const familyState = await page.evaluate(() => {
    const dialog = document.getElementById('run-compare-dialog');
    return {
      text: dialog.innerText,
      addButtons: [...dialog.querySelectorAll('[data-add-run-id]')].map((btn) => btn.dataset.addRunId),
    };
  });
  assert.ok(!familyState.text.includes('run_c6'), '同题族区域不显示内部运行 ID');
  assert.ok(Array.isArray(familyState.addButtons));

  // 390 窄屏：弹窗与矩阵容器不横向撑破页面。
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  const narrow = await page.evaluate(() => {
    const dialog = document.getElementById('run-compare-dialog');
    const inner = dialog?.querySelector('.sheet-inner');
    const wrap = dialog?.querySelector('.compare-matrix-wrap');
    return {
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      dialogRight: dialog?.getBoundingClientRect().right || 0,
      innerRight: inner?.getBoundingClientRect().right || 0,
      wrapRight: wrap?.getBoundingClientRect().right || 0,
      viewport: window.innerWidth,
    };
  });
  assert.ok(narrow.overflow <= 1, `390 不应横向溢出（${narrow.overflow}px）`);
  assert.ok(narrow.dialogRight <= narrow.viewport + 1, '对比弹窗在 390 视口内');
  assert.ok(narrow.innerRight <= narrow.viewport + 1, '弹窗内容在 390 视口内');
  assert.ok(narrow.wrapRight <= narrow.viewport + 1, '矩阵滚动容器不撑破视口');

  await page.setViewportSize({ width: 1360, height: 900 });
  await page.click('#run-compare-done');
  await page.waitForFunction(() => !document.getElementById('run-compare-dialog')?.open, null, {
    timeout: 5_000,
  });

  assert.deepEqual(errors, [], '页面不应有未捕获异常');
  assert.deepEqual(consoleErrors, [], '页面不应有控制台错误');
});
