/**
 * 批次 8B E2E：评分卡「校准概览」折叠区（默认收起/按需加载/内容/390 不溢出/无控制台错误）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { boot, openPage } from './f3-helpers.mjs';

function seedCalibrationRun(ready) {
  const now = new Date().toISOString();
  const run = ready.store.createRun({
    id: 'run_cal_e2e01',
    kind: 'run',
    mode: 'lead',
    cwd: ready.dir,
    workspace: ready.dir,
    prompt: '秘密提示词不应该出现在校准概览',
    title: '秘密标题不应该出现在校准概览',
    harnessIds: ['workbuddy'],
    userDecision: { decision: 'accepted' },
    quality: { verdict: 'ok' },
    citations: [{ valid: true }],
    graph: {
      tasks: [
        {
          id: 't1',
          title: '秘密任务标题',
          status: 'COMPLETED',
          assignedHarness: 'workbuddy',
          requires: ['coding'],
          reviews: [{ status: 'PASS', independenceOk: true }],
          artifacts: ['out.md'],
          expectedOutput: ['out.md'],
          assignmentAudit: [
            {
              taskId: 't1',
              bucket: 'coding|lead|maker',
              role: 'maker',
              policyVersion: '1.0-batch1',
              at: now,
              override: '',
              chosen: 'workbuddy',
              exploration: true,
              reasonCode: 'exploration_sample',
              candidateCount: 2,
              rejectedCount: 0,
              fallbackFrom: '',
              candidates: [],
            },
          ],
        },
      ],
      nodeMap: {},
      ok: true,
    },
  });
  const step = ready.store.addStep(run.id, {
    harnessId: 'workbuddy',
    name: 'WorkBuddy',
    label: '完成实现',
    taskId: 't1',
  });
  ready.store.updateStep(run.id, step.id, {
    state: 'COMPLETED',
    output: '秘密输出正文不应该出现在校准概览',
    durationMs: 120,
    usage: { tokens: null, costUsd: null, tokensSource: 'unknown', costSource: 'unknown' },
  });
  ready.store.finishRun(run.id, 'COMPLETED', '', 'ok');
  return run.id;
}

test('8B 评分卡校准概览：默认折叠、按需加载、内容齐全、390 不溢出', async (t) => {
  const ready = await boot(t, {
    settings: { onboarding: { plannerDone: true }, planner: { llm: { enabled: 'off' } } },
  });
  seedCalibrationRun(ready);
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await page.click('#stats-btn');
  await page.waitForSelector('#stats-dialog[open]', { timeout: 8_000 });
  await page.click('#tab-scores');
  await page.waitForSelector('#scores-panel:not([hidden])', { timeout: 8_000 });
  await page.waitForSelector('#scores-body .score-card', { timeout: 8_000 });

  const initial = await page.evaluate(() => {
    const details = document.getElementById('scores-calibration');
    return {
      exists: Boolean(details),
      open: details?.open === true,
      text: document.getElementById('scores-panel')?.innerText || '',
    };
  });
  assert.equal(initial.exists, true, '评分卡界面应包含校准概览折叠区');
  assert.equal(initial.open, false, '校准概览默认收起');
  assert.match(initial.text, /校准概览/);

  let calibrationCalls = 0;
  page.on('response', (resp) => {
    if (resp.url().includes('/api/harness-scores/calibration')) calibrationCalls += 1;
  });
  await page.click('#scores-calibration summary');
  await page.waitForFunction(
    () => {
      const body = document.getElementById('scores-calibration-body');
      return body && body.innerText.includes('费用') && body.innerText.includes('探索');
    },
    null,
    { timeout: 10_000 },
  );
  const bodyText = await page.locator('#scores-calibration-body').innerText();
  assert.match(bodyText, /已校准|样本/);
  assert.match(bodyText, /探索/);
  assert.match(bodyText, /留出/);
  assert.match(bodyText, /费用/);
  assert.match(bodyText, /只读观察/);
  assert.match(bodyText, /不会自动改权重/);
  assert.match(bodyText, /建议|注意/);
  assert.equal(bodyText.includes('秘密提示词'), false);
  assert.equal(bodyText.includes('秘密输出正文'), false);
  assert.equal(bodyText.includes('秘密标题'), false);
  assert.equal(bodyText.includes('"calibration"'), false, '不显示原始 JSON');
  assert.ok(calibrationCalls >= 1, '展开后按需请求校准接口');

  // 折叠再展开不重复请求（缓存当前筛选结果）
  const callsAfterOpen = calibrationCalls;
  await page.click('#scores-calibration summary');
  await page.click('#scores-calibration summary');
  await page.waitForTimeout(200);
  assert.equal(calibrationCalls, callsAfterOpen, '同一筛选下折叠再展开复用已加载结果');

  // 390 宽度：展开校准概览后不横向溢出
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => {
    const details = document.getElementById('scores-calibration');
    if (details && !details.open) details.open = true;
  });
  await page.waitForTimeout(150);
  const narrow = await page.evaluate(() => {
    const panel = document.getElementById('scores-panel');
    const details = document.getElementById('scores-calibration');
    const body = document.getElementById('scores-calibration-body');
    return {
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      panelOverflow: (panel?.scrollWidth || 0) - (panel?.clientWidth || 0),
      detailsOverflow: (details?.scrollWidth || 0) - (details?.clientWidth || 0),
      bodyOverflow: (body?.scrollWidth || 0) - (body?.clientWidth || 0),
    };
  });
  assert.ok(narrow.docOverflow <= 1, `390 文档横向溢出：${narrow.docOverflow}`);
  assert.ok(narrow.panelOverflow <= 1, `390 评分面板横向溢出：${narrow.panelOverflow}`);
  assert.ok(narrow.detailsOverflow <= 1, `390 校准区横向溢出：${narrow.detailsOverflow}`);
  assert.ok(narrow.bodyOverflow <= 1, `390 校准正文横向溢出：${narrow.bodyOverflow}`);
  assert.deepEqual(errors, [], `页面不应有未捕获异常：${errors.join('\n')}`);
});
