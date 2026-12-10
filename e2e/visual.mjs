/**
 * 视觉回归截图（VIS-07 用，也可在每个批次后手动跑）。
 *
 * 不是 `npm test` 的一部分：它需要本机 Chrome/Edge，且产物是图片而不是断言。
 * 目的只有一个——把「浅色/深色 × 中英 × 尺寸矩阵」固定成可反复对比的截图，
 * 顺便在每个尺寸上量一次横向溢出。
 *
 * 用法：
 *   node e2e/visual.mjs            # 输出到 e2e/shots/
 *   node e2e/visual.mjs --dark     # 只跑深色
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { WorkflowStore } from '../src/workflows/store.js';
import { normalizeTemplate } from '../src/workflows/schema.js';
import { ProjectStore } from '../src/projects.js';
import { TriggerStore } from '../src/triggers/store.js';
import { validateTrigger } from '../src/triggers/schema.js';
import { ConfigStore } from '../src/config.js';

const HARNESSES = ['workbuddy', 'dsh'];
const OUT = path.join(process.cwd(), 'e2e', 'shots');
const ONLY_DARK = process.argv.includes('--dark');

function makeCore(dir) {
  const configFile = path.join(dir, 'config.json');
  fs.writeFileSync(configFile, '{}');
  const configStore = new ConfigStore(
    configFile,
    path.join(dir, 'capabilities.json'),
    path.join(dir, 'mcp-clients.json'),
  );
  configStore.updateSettings({
    workspaceRoots: [dir],
    sandbox: { mode: 'off' },
    budget: {},
    theme: 'system',
    locale: 'zh',
  });

  const workflows = new WorkflowStore(path.join(dir, 'workflows.json'));
  const created = workflows.create(normalizeTemplate({
    name: '并行评审',
    description: '两个执行者各写一版，汇合后合并结论。',
    defaults: { harnesses: ['workbuddy'], mode: 'lead', rounds: 2, synthesize: true },
    graph: {
      tasks: [
        { id: 'a', kind: 'agent', title: '方案 A', description: '独立写一版方案，说明取舍与风险。' },
        { id: 'b', kind: 'agent', title: '方案 B', description: '换一种思路再写一版。' },
        { id: 'j', kind: 'join', title: '两版都完成', dependencies: ['a', 'b'], joinMode: 'all' },
        { id: 'c', kind: 'agent', title: '合并结论', description: '对比两版，最后一行写「通过」或「不通过」。', dependencies: ['j'] },
        { id: 'k', kind: 'condition', title: '是否通过', dependencies: ['c'], condition: { op: 'contains', value: '通过' } },
        { id: 'p', kind: 'agent', title: '发布', description: '完成发布前检查。', dependencies: ['k'], branch: { ref: 'k', matches: true } },
        { id: 'f', kind: 'agent', title: '返工', description: '按意见修正。', dependencies: ['k'], branch: { ref: 'k', matches: false } },
      ],
    },
  }), { harnessIds: HARNESSES });
  if (!created.ok) throw new Error(`视觉夹具模板不合法：${created.error}`);

  const projects = new ProjectStore(path.join(dir, 'projects.json'), { globalRoots: () => [dir] });
  projects.create({ name: '示例项目', cwd: dir, allowedRoots: [dir] }, { globalRoots: [dir] });

  const triggers = new TriggerStore(path.join(dir, 'triggers.json'));
  const trigger = triggers.create({
    name: '每半小时巡检',
    workflowId: created.workflow.id,
    type: 'schedule',
    schedule: { everySec: 1800 },
    limits: { minIntervalSec: 60, maxRunsPerHour: 6 },
  }, { workflow: created.workflow, harnessIds: HARNESSES, validate: validateTrigger });
  if (!trigger.ok) throw new Error(`视觉夹具触发器不合法：${trigger.error}`);

  const core = {
    config: {
      get settings() { return configStore.settings; },
      updateSettings: (patch) => configStore.updateSettings(patch),
      mergeHarnesses: () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } })),
      listHarnessesAsync: async () => HARNESSES.map((id) => ({
        id, name: id, detected: true, authStatus: 'ready', version: '1.0.0',
      })),
      findHarness: (id) => ({ id, name: id, detected: true }),
      secretsSummary: () => ({ detected: [], missing: [] }),
      bridgeEndpoint: () => '',
      get mcpClients() { return configStore.mcpClients; },
      upsertMcpClient: (raw) => configStore.upsertMcpClient(raw),
    },
    workflows,
    projects,
    triggers,
    triggerManager: {
      running: true,
      statusOf: (item) => ({
        armed: item?.enabled !== false,
        templateMissing: false,
        missingHarness: [],
        label: '',
      }),
    },
    store: {
      file: path.join(dir, 'runs.json'),
      get: () => null,
      storage: { readRun: () => null },
      list: () => [],
    },
    orchestrator: {
      start: async () => ({ id: 'run_visual', state: 'RUNNING', harnessIds: ['workbuddy'], steps: [] }),
    },
  };
  return { core, trigger: trigger.trigger, workflow: created.workflow };
}

async function launch() {
  let chromium = null;
  try {
    ({ chromium } = await import('playwright-core'));
  } catch {
    return null;
  }
  for (const channel of ['chrome', 'msedge']) {
    try {
      return await chromium.launch({ channel, headless: true });
    } catch {
      // 换下一个渠道
    }
  }
  return null;
}

async function ensureSidebar(page) {
  const collapsed = await page.evaluate(
    () => document.querySelector('.window')?.classList.contains('is-sidebar-collapsed') === true,
  );
  if (collapsed) {
    await page.keyboard.press('Control+b');
    await page.waitForTimeout(240);
  }
}

async function shoot(page, name) {
  await page.waitForTimeout(260);
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
}

const SIZES = [
  [1440, 900], [1280, 800], [1024, 768], [900, 700], [760, 700], [560, 700], [390, 844],
];

async function main() {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-visual-')));
  fs.mkdirSync(OUT, { recursive: true });
  const { core, trigger } = makeCore(dir);
  const token = 'visual-token-0123456789abcdef';
  const server = await startServer({ core, token, port: 0 });
  const browser = await launch();
  if (!browser) {
    console.error('没有可用的 Chrome / Edge，跳过视觉截图。');
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
    process.exit(0);
  }

  try {
    for (const scheme of ONLY_DARK ? ['dark'] : ['light', 'dark']) {
      const page = await browser.newPage({
        viewport: { width: 1440, height: 900 },
        colorScheme: scheme,
      });
      await page.addInitScript(() => {
        window.localStorage.setItem('icolink.onboarded', 'done');
      });
      await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#nav-sessions', { timeout: 10_000 });

      for (const [width, height] of SIZES) {
        await page.setViewportSize({ width, height });
        await page.waitForTimeout(280);
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        );
        if (overflow > 1) console.warn(`  ! ${scheme} ${width}px 横向溢出 ${overflow}px`);
        await shoot(page, `${scheme}-sessions-${width}`);
      }

      await page.setViewportSize({ width: 1440, height: 900 });
      await ensureSidebar(page);
      await page.click('#nav-workflows');
      await page.waitForSelector('.wf-template', { timeout: 10_000 });
      await page.locator('.wf-template').first().click();
      await page.waitForSelector('.wf-node', { timeout: 10_000 });
      await shoot(page, `${scheme}-workflows`);

      await page.setViewportSize({ width: 760, height: 700 });
      await shoot(page, `${scheme}-workflows-760`);
      await page.setViewportSize({ width: 1440, height: 900 });

      await ensureSidebar(page);
      await page.click('#nav-triggers');
      await page.waitForSelector(`#trg-list .trg-item[data-id="${trigger.id}"]`, { timeout: 10_000 });
      await page.click(`#trg-list .trg-item[data-id="${trigger.id}"]`);
      await shoot(page, `${scheme}-triggers`);
      await page.setViewportSize({ width: 760, height: 700 });
      await shoot(page, `${scheme}-triggers-760`);
      await page.setViewportSize({ width: 1440, height: 900 });

      await ensureSidebar(page);
      await page.click('#open-settings');
      await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
      await shoot(page, `${scheme}-settings`);
      await page.setViewportSize({ width: 760, height: 700 });
      await shoot(page, `${scheme}-settings-760`);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.keyboard.press('Escape');

      await page.keyboard.press('F1');
      await page.waitForSelector('#help-dialog[open]', { timeout: 5_000 });
      await shoot(page, `${scheme}-help`);
      await page.keyboard.press('Escape');

      // 夹具里已有项目与触发器，首次卡片不会出现；从设置 → 关于重新打开。
      await ensureSidebar(page);
      await page.click('#open-settings');
      await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
      await page.click('#onboard-reopen');
      await page.waitForSelector('#onboard[open]', { timeout: 5_000 });
      await shoot(page, `${scheme}-onboard`);
      await page.setViewportSize({ width: 390, height: 844 });
      await shoot(page, `${scheme}-onboard-390`);

      console.log(`完成 ${scheme}`);
      await page.close();
    }

    // 英文：只截关键页，用来抓文本截断与控件宽度异常。
    const en = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
    await en.addInitScript(() => window.localStorage.setItem('icolink.onboarded', 'done'));
    await en.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
    await en.waitForSelector('#nav-sessions', { timeout: 10_000 });
    await en.evaluate(async (value) => {
      await fetch('/api/settings', {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${value}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ locale: 'en' }),
      });
    }, token);
    await en.evaluate(() => window.localStorage.setItem('icolink.locale', 'en'));
    await en.reload({ waitUntil: 'domcontentloaded' });
    await en.waitForSelector('#nav-sessions', { timeout: 10_000 });
    await shoot(en, 'en-sessions-1440');

    await ensureSidebar(en);
    await en.click('#nav-workflows');
    await en.waitForSelector('.wf-template', { timeout: 10_000 });
    await en.locator('.wf-template').first().click();
    await en.waitForSelector('.wf-node', { timeout: 10_000 });
    await shoot(en, 'en-workflows');

    await ensureSidebar(en);
    await en.click('#nav-triggers');
    await en.waitForSelector('#trg-list .trg-item', { timeout: 10_000 });
    await en.click('#trg-list .trg-item');
    await shoot(en, 'en-triggers');

    await ensureSidebar(en);
    await en.click('#open-settings');
    await en.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
    await shoot(en, 'en-settings');
    await en.keyboard.press('Escape');

    await en.keyboard.press('F1');
    await en.waitForSelector('#help-dialog[open]', { timeout: 5_000 });
    await shoot(en, 'en-help');
    await en.keyboard.press('Escape');

    await ensureSidebar(en);
    await en.click('#open-settings');
    await en.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
    await en.click('#onboard-reopen');
    await en.waitForSelector('#onboard[open]', { timeout: 5_000 });
    await shoot(en, 'en-onboard');
    console.log('完成 en');
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
