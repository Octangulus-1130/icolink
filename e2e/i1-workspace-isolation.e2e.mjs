/**
 * 批次 7 / C2 E2E：工作区隔离（默认关闭）+ 任务隔离展示 + 合并冲突交人出口。
 * 全程受控种子运行，不调用真实 Harness，不消耗额度，不读写 ~/.icolink。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { boot, openPage, seedRun, apiJson } from './f3-helpers.mjs';

test('批次7 设置：工作区隔离高级开关默认关闭，开启后默认共享，可切换独立目录并保存', async (t) => {
  const ready = await boot(t, { settings: { planner: { llm: { enabled: 'off' } } } });
  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;

  await page.click('#open-settings');
  await page.waitForSelector('#settings-dialog[open]');
  // 未勾「显示高级设置」时整个高级分组隐藏（默认折叠）
  const before = await page.evaluate(() => {
    const group = document.getElementById('settings-workspace-isolation-group');
    const select = document.getElementById('set-workspace-isolation');
    return {
      groupVisible: Boolean(group?.getClientRects().length),
      hidden: group?.hidden === true,
      value: select?.value || '',
      options: [...(select?.options || [])].map((item) => item.value),
    };
  });
  assert.equal(before.groupVisible, false, '默认关闭的高级设置分组不应直接显示');
  assert.equal(before.value, 'shared', '默认必须是共享工作目录（opt-in 关闭）');
  assert.deepEqual(before.options, ['shared', 'task']);
  assert.equal(ready.core.config.settings.workspaceIsolation, undefined, '未保存前不改设置');

  // 勾选「显示高级设置」后可见
  await page.check('#set-advanced');
  await page.waitForFunction(
    () => Boolean(document.getElementById('settings-workspace-isolation-group')?.getClientRects().length),
    null,
    { timeout: 5000 },
  );
  const noteText = await page.locator('#settings-workspace-isolation-group').innerText();
  assert.match(noteText, /默认关闭/);
  assert.match(noteText, /不是操作系统安全沙箱/);
  assert.match(noteText, /不会自动删除隔离目录/);

  // 切到独立目录并保存
  await page.selectOption('#set-workspace-isolation', 'task');
  await page.click('#save-settings');
  await page.waitForFunction(() => !document.querySelector('#settings-dialog[open]'), null, {
    timeout: 8000,
  });
  assert.equal(ready.core.config.settings.workspaceIsolation, 'task');

  // 重开设置仍是 task；再切回 shared 并保存
  await page.click('#open-settings');
  await page.waitForSelector('#settings-dialog[open]');
  await page.check('#set-advanced');
  await page.waitForFunction(
    () => Boolean(document.getElementById('settings-workspace-isolation-group')?.getClientRects().length),
    null,
    { timeout: 5000 },
  );
  assert.equal(await page.locator('#set-workspace-isolation').inputValue(), 'task');
  await page.selectOption('#set-workspace-isolation', 'shared');
  await page.click('#save-settings');
  await page.waitForFunction(() => !document.querySelector('#settings-dialog[open]'), null, {
    timeout: 8000,
  });
  assert.equal(ready.core.config.settings.workspaceIsolation, 'shared');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});

test('批次7 任务/运行详情：隔离 changeSet 摘要可见、冲突默认折叠、人工出口可处理、390 不溢出', async (t) => {
  const ready = await boot(t, { settings: { planner: { llm: { enabled: 'off' } } } });
  const longPath = `docs/very-long-conflict-path-${'segment-'.repeat(6)}shared.md`;
  const taskSha = 'b'.repeat(64);
  const run = seedRun(ready.store, ready.dir, {
    prompt: '批次7 冲突展示运行',
    workspaceIsolation: 'task',
    mergeReport: {
      applied: [{ path: 'docs/ok.md', taskId: 't1', op: 'add', sha256: 'a'.repeat(64) }],
      conflicts: [
        {
          path: longPath,
          taskId: 't1',
          otherTaskId: 't2',
          reason: 'overlap',
          baseSha256: 'c'.repeat(64),
          taskSha256: taskSha,
          otherSha256: 'd'.repeat(64),
          currentSha256: 'e'.repeat(64),
          resolved: false,
        },
      ],
      decisions: [],
      needsHuman: true,
    },
    graph: {
      tasks: [
        {
          id: 't1',
          kind: 'agent',
          title: '写报告',
          description: '写报告',
          status: 'COMPLETED',
          assignedHarness: 'workbuddy',
          needsHuman: true,
          workspace: {
            baseFingerprint: 'f'.repeat(64),
            copied: ['shared.md'],
            skipped: [],
            changeSet: [
              { path: 'docs/ok.md', op: 'add', sha256: 'a'.repeat(64), size: 12 },
              { path: longPath, op: 'modify', sha256: taskSha, size: 20 },
            ],
            mergedAt: '2026-01-01T00:00:00.000Z',
            mergeInto: 'baseline',
            conflicts: [
              {
                path: longPath,
                taskId: 't1',
                otherTaskId: 't2',
                reason: 'overlap',
                baseSha256: 'c'.repeat(64),
                taskSha256: taskSha,
                otherSha256: 'd'.repeat(64),
                currentSha256: 'e'.repeat(64),
                resolved: false,
              },
            ],
            truncated: false,
          },
        },
        {
          id: 't2',
          kind: 'agent',
          title: '另一任务',
          description: '另一任务',
          status: 'COMPLETED',
          assignedHarness: 'dsh',
          needsHuman: true,
        },
      ],
      nodeMap: {},
      ok: true,
    },
  });
  ready.store.finishRun(run.id, 'COMPLETED', '', 'ok');

  const before = await apiJson(ready, 'GET', `/api/runs/${run.id}/conflicts`);
  assert.equal(before.status, 200);
  assert.equal(before.body.workspaceIsolation, 'task');
  assert.equal(before.body.mergeReport.needsHuman, true);
  assert.equal(JSON.stringify(before.body).includes(ready.dir), false, '冲突接口不泄露绝对路径');

  const opened = await openPage(t, ready);
  if (!opened) return;
  const { page, errors } = opened;

  await page.locator('#history-list .history', { hasText: '批次7 冲突展示运行' }).first().click();
  await page.waitForSelector('#ro-conflicts:not([hidden])', { timeout: 10_000 });

  const initial = await page.evaluate(() => {
    const conflicts = document.getElementById('ro-conflicts');
    const details = document.getElementById('ro-details');
    return {
      conflictsOpen: conflicts?.open === true,
      detailsOpen: details?.open === true,
    };
  });
  assert.equal(initial.conflictsOpen, false, '冲突入口默认折叠');
  assert.equal(initial.detailsOpen, false, '任务明细默认折叠');

  // 任务明细里可见隔离 changeSet 摘要与冲突数量
  await page.click('#ro-details > summary');
  await page.waitForSelector('#ro-details[open] .run-task', { timeout: 5000 });
  const taskText = await page.locator('#run-tasks .run-task').first().innerText();
  assert.match(taskText, /隔离：2 项变更/);
  assert.match(taskText, /1 个冲突/);
  assert.equal(taskText.includes(taskSha), false, '任务行不展示内部长哈希');

  // 展开冲突：路径、原因、任务可见，不泄露绝对路径/长哈希
  await page.click('#ro-conflicts > summary');
  await page.waitForSelector('#ro-conflicts[open] .conflict-row', { timeout: 5000 });
  const row = page.locator('#ro-conflicts .conflict-row').first();
  const rowText = await row.innerText();
  assert.match(rowText, /重叠写入/);
  assert.match(rowText, /shared\.md/);
  assert.match(rowText, /任务：t1/);
  assert.match(rowText, /另一任务：t2/);
  assert.equal(rowText.includes(taskSha), false, '冲突行不展示内部长哈希');
  assert.equal(rowText.includes(ready.dir), false, '冲突行不展示绝对路径');

  // 人工出口：标记已处理 -> 通过受控 API 记录决定并刷新 UI
  await row.locator('[data-conflict-action="mark-resolved"]').click();
  await page.waitForFunction(
    () => document.querySelector('#ro-conflicts .conflict-row')?.classList.contains('is-resolved'),
    null,
    { timeout: 8000 },
  );
  const resolvedText = await page.locator('#ro-conflicts .conflict-row').innerText();
  assert.match(resolvedText, /已处理/);
  const after = await apiJson(ready, 'GET', `/api/runs/${run.id}/conflicts`);
  assert.equal(after.body.mergeReport.needsHuman, false);
  assert.equal(after.body.mergeReport.decisions.length, 1);
  assert.equal(after.body.mergeReport.decisions[0].action, 'mark-resolved');
  assert.equal(ready.store.get(run.id).graph.tasks[0].needsHuman, false);

  // 390 窄屏：页面与冲突行都不横向溢出
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(140);
  const narrow = await page.evaluate(() => {
    const el = document.querySelector('#ro-conflicts .conflict-row');
    const rect = el?.getBoundingClientRect();
    return {
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      rowRight: rect?.right || 0,
      viewport: window.innerWidth,
      visible: Boolean(el?.getClientRects().length),
    };
  });
  assert.ok(narrow.overflow <= 1, `390 不应横向溢出（${narrow.overflow}px）`);
  assert.equal(narrow.visible, true);
  assert.ok(narrow.rowRight <= narrow.viewport + 1, '冲突行不能越出 390 视口');
  assert.deepEqual(errors, [], '页面不应有未捕获异常');
});
