/**
 * 批次 8A E2E：探索采样设置（默认折叠关闭/可切换/390 不溢出）+ 节点检查器探索理由。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { boot, openPage, seedRun } from './f3-helpers.mjs';

test('8A 设置→评分与派活：探索采样默认折叠关闭，可切换 10%/自定义并保存', async (t) => {
  const ready = await boot(t, {
    settings: { onboarding: { plannerDone: true }, planner: { llm: { enabled: 'off' } } },
  });
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await page.click('#open-settings');
  await page.waitForSelector('#settings-dialog[open]');
  const initial = await page.evaluate(() => {
    const details = document.getElementById('settings-scoring-explore');
    const preset = document.getElementById('set-score-explore-preset');
    const customField = document.getElementById('set-score-explore-custom-field');
    const group = document.getElementById('settings-scoring-group');
    return {
      open: details?.open === true,
      preset: preset?.value || '',
      customHidden: customField?.hidden === true,
      text: group?.innerText || '',
    };
  });
  assert.equal(initial.open, false, '探索采样高级区默认折叠');
  assert.equal(initial.preset, '0', '默认关闭（0%）');
  assert.equal(initial.customHidden, true, '自定义输入默认隐藏');
  assert.match(initial.text, /探索采样/);
  await page.click('#settings-scoring-explore summary');
  await page.selectOption('#set-score-explore-preset', '0.1');
  await page.click('#save-settings');
  await page.waitForFunction(() => !document.getElementById('settings-dialog')?.open, null, {
    timeout: 8000,
  });
  assert.equal(ready.core.config.settings.empiricalScoring.explorationRate, 0.1);

  await page.click('#open-settings');
  await page.waitForSelector('#settings-dialog[open]');
  assert.equal(await page.locator('#set-score-explore-preset').inputValue(), '0.1');
  assert.equal(
    await page.locator('#set-score-explore-custom-field').isHidden(),
    true,
    '预设概率时不显示自定义输入',
  );
  await page.selectOption('#set-score-explore-preset', 'custom');
  await page.waitForFunction(
    () => document.getElementById('set-score-explore-custom-field')?.hidden === false,
  );
  await page.fill('#set-score-explore-custom', '25');
  await page.click('#save-settings');
  await page.waitForFunction(() => !document.getElementById('settings-dialog')?.open, null, {
    timeout: 8000,
  });
  assert.equal(ready.core.config.settings.empiricalScoring.explorationRate, 0.25);

  await page.click('#open-settings');
  await page.waitForSelector('#settings-dialog[open]');
  assert.equal(await page.locator('#set-score-explore-preset').inputValue(), 'custom');
  assert.equal(await page.locator('#set-score-explore-custom').inputValue(), '25');
  await page.selectOption('#set-score-explore-preset', '0');
  await page.click('#save-settings');
  await page.waitForFunction(() => !document.getElementById('settings-dialog')?.open, null, {
    timeout: 8000,
  });
  assert.equal(ready.core.config.settings.empiricalScoring.explorationRate, 0);

  // 390 宽度：展开高级区也不横向溢出。
  await page.setViewportSize({ width: 390, height: 844 });
  await page.click('#open-settings');
  await page.waitForSelector('#settings-dialog[open]');
  await page.evaluate(() => {
    const details = document.getElementById('settings-scoring-explore');
    if (details && !details.open) details.open = true;
  });
  const narrow = await page.evaluate(() => {
    const group = document.getElementById('settings-scoring-group');
    const details = document.getElementById('settings-scoring-explore');
    return {
      docOverflow: document.documentElement.scrollWidth - window.innerWidth,
      groupOverflow: (group?.scrollWidth || 0) - (group?.clientWidth || 0),
      exploreOverflow: (details?.scrollWidth || 0) - (details?.clientWidth || 0),
    };
  });
  assert.ok(narrow.docOverflow <= 1, `390 文档横向溢出：${narrow.docOverflow}`);
  assert.ok(narrow.groupOverflow <= 1, `390 评分组横向溢出：${narrow.groupOverflow}`);
  assert.ok(narrow.exploreOverflow <= 1, `390 探索区横向溢出：${narrow.exploreOverflow}`);
  assert.deepEqual(errors, [], `页面不应有未捕获异常：${errors.join('\n')}`);
});

test('8A 节点检查器展示探索抽样派活理由', async (t) => {
  const ready = await boot(t);
  const run = seedRun(ready.store, ready.dir, {
    title: '探索派活说明运行',
    prompt: '探索派活说明运行',
    graph: {
      tasks: [
        {
          id: 't1',
          title: '写方案',
          status: 'COMPLETED',
          assignedHarness: 'dsh',
          assignmentReasons: [
            '本次为探索抽样选择该执行者（低样本候选）',
            '本机已实测确认它支持这项任务需要的全部能力',
          ],
          assignmentAudit: [
            {
              taskId: 't1',
              bucket: '未标注|lead|maker',
              role: 'maker',
              policyVersion: '1.0-batch1',
              at: '2026-12-27T00:00:00.000Z',
              override: '',
              chosen: 'dsh',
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
  ready.store.finishRun(run.id, 'COMPLETED', '', 'ok');
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;
  await page.locator('#history-list .history', { hasText: '探索派活说明运行' }).first().click();
  await page.waitForSelector('.graph-node[data-node-id="t1"]', { timeout: 10_000 });
  await page.click('.graph-node[data-node-id="t1"]');
  await page.waitForSelector('#node-inspector:not([hidden])', { timeout: 10_000 });
  const text = await page.locator('.inspector-decision').innerText();
  assert.match(text, /探索抽样/);
  assert.match(text, /为什么选择这个执行者/);
  const storedAudit = ready.store.get(run.id).graph.tasks[0].assignmentAudit;
  assert.equal(storedAudit[0].exploration, true);
  assert.equal(storedAudit[0].reasonCode, 'exploration_sample');
  assert.deepEqual(errors, [], `页面不应有未捕获异常：${errors.join('\n')}`);
});
