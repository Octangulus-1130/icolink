/**
 * 真实运行中的界面截图（VIS-07 边界补齐）。
 *
 * 与 visual.mjs 的区别：这里用 `createCore()` 起一套**真实的**服务端
 * （真实的 Store / Orchestrator / Board / WorkspaceStore / 跨项目共享），
 * 只把最外层「执行 Harness」替换成一个慢速执行器——这样画布上的运行中状态、
 * 运行详情的任务列表、共享工作空间的实时视图，都来自真实运行记录与轮询，
 * 而不是手工拼出来的 class。
 *
 * 同时补上项目管理与跨项目共享的截图：以前这两块只靠 E2E 交互覆盖，
 * 没有进过尺寸矩阵。
 *
 * 用法：node e2e/visual-run.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCore } from '../src/core.js';
import { startServer } from '../src/server.js';
import { normalizeTemplate } from '../src/workflows/schema.js';
import { STATES } from '../src/status.js';

const OUT = path.join(process.cwd(), 'e2e', 'shots');
const TOKEN = 'visual-run-0123456789abcdef';
// 无论正常结束、抛错还是提前退出，临时目录都要收掉；exit 处理器是同步的，
// 能覆盖「makeFixture / startServer 在 try 之前就失败」这类路径。
const TEMP_DIRS = new Set();
process.on('exit', () => {
  for (const dir of TEMP_DIRS) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 已经清掉或不可写 */
    }
  }
});

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
}

function delay(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let timer = 0;
    // 正常完成也要摘掉 abort 监听：同一次运行会对同一个 signal 反复 delay，
    // 不摘会一路攒到 MaxListenersExceededWarning。
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

function makeFixture(root) {
  // 应用数据不能放在工作区根下面：产物扫描会把它自己的 audit/board 文件
  // 当成这次运行产出的文件。真实安装里数据在 ~/.icolink，与项目目录无关。
  const data = `${root}-data`;
  fs.mkdirSync(data, { recursive: true });
  write(path.join(data, 'config.json'), '{}');

  const core = createCore({
    configFile: path.join(data, 'config.json'),
    sessionsFile: path.join(data, 'sessions.json'),
    capabilitiesFile: path.join(data, 'capabilities.json'),
    boardRoot: path.join(data, 'board'),
  });
  core.config.updateSettings({
    workspaceRoots: [root],
    sandbox: { mode: 'off' },
    budget: {},
    theme: 'system',
    locale: 'zh',
  });

  // 预设 Harness 的名称只是命令名，本机没装就 detected=false，启动会被拒。
  // 这里注册一个真实存在的命令（node），执行本身由下面的慢速执行器接管。
  const harness = core.config.addCustom({
    name: '视觉夹具',
    command: process.execPath,
    args: ['-e', ''],
    promptTransport: 'stdin',
    note: '只用于截图：真正执行由脚本内的慢速执行器替代',
  });
  if (!harness) throw new Error('视觉夹具 Harness 注册失败');
  const HARNESSES = [harness.id];

  // 两个独立项目：共享是「从一个项目只读地给出路径」，必须两边都真实存在。
  const site = path.join(root, '产品站');
  const lab = path.join(root, '数据台');
  write(path.join(site, 'docs', 'spec.md'), '# 需求\n\n首页要能直接开始。\n');
  write(path.join(site, 'docs', 'notes.md'), '# 备注\n\n先做窄屏。\n');
  write(path.join(lab, 'README.md'), '# 数据台\n');

  const first = core.projects.update('prj_default0000', {
    name: '产品站',
    cwd: site,
    allowedRoots: [site],
    defaultHarnessIds: HARNESSES,
    defaultMode: 'lead',
    note: '官网与文档',
  });
  if (!first.ok) throw new Error(`项目 A 初始化失败：${first.error}`);
  const second = core.projects.create(
    {
      name: '数据台',
      cwd: lab,
      allowedRoots: [lab],
      defaultHarnessIds: HARNESSES,
      defaultMode: 'broadcast',
      note: '指标与看板',
    },
    { globalRoots: [root] },
  );
  if (!second.ok) throw new Error(`项目 B 初始化失败：${second.error}`);

  core.projectShares.create({
    fromProjectId: first.project.id,
    toProjectId: second.project.id,
    paths: ['docs'],
    note: '接口约定与文案',
  });

  const created = core.workflows.create(
    normalizeTemplate({
      name: '发布前评审',
      description: '取需求、写方案、独立复核，通过后出交付报告。',
      defaults: { harnesses: HARNESSES, mode: 'lead', rounds: 2, synthesize: true },
      graph: {
        tasks: [
          { id: 'brief', kind: 'input', title: '需求文档', files: ['spec.md', 'notes.md'] },
          {
            id: 'draft',
            kind: 'agent',
            title: '方案评审',
            description: '独立写一版方案，说明取舍与风险。',
            dependencies: ['brief'],
          },
          {
            id: 'check',
            kind: 'verify',
            title: '独立复核',
            description: '由 workbuddy 复核，最多改 2 版',
            dependencies: ['draft'],
            assignedHarness: HARNESSES[0],
          },
          {
            // 条件节点的上游必须是 agent：它读的是那个任务的文本输出。
            id: 'gate',
            kind: 'condition',
            title: '是否通过',
            dependencies: ['draft'],
            condition: { op: 'contains', value: '通过' },
          },
          {
            id: 'ship',
            kind: 'agent',
            title: '整理交付',
            description: '把结论整理成报告。',
            dependencies: ['gate'],
            branch: { ref: 'gate', matches: true },
          },
          {
            id: 'final',
            kind: 'output',
            title: '交付报告',
            files: ['report.md'],
            dependencies: ['ship'],
          },
          {
            id: 'rework',
            kind: 'agent',
            title: '返工',
            description: '按意见修正。',
            dependencies: ['gate'],
            branch: { ref: 'gate', matches: false },
          },
        ],
      },
    }),
    { harnessIds: HARNESSES },
  );
  if (!created.ok) throw new Error(`真实运行夹具模板不合法：${created.error}`);

  // 只替换最外层的 Harness 执行：真实编排、真实落盘、真实轮询都保留。
  // 每个任务 8 秒，顺序路径足够覆盖截图窗口；执行中会写一份真实产物。
  core.orchestrator.execute = async ({ cwd, signal, onChunk }) => {
    const started = Date.now();
    for (let tick = 0; tick < 12; tick += 1) {
      if (signal?.aborted) {
        return {
          state: STATES.CANCELLED,
          output: '',
          error: '已取消',
          exitCode: null,
          durationMs: Date.now() - started,
          reason: 'cancelled_by_user',
          truncated: false,
          stdinMode: '',
        };
      }
      if (tick === 2) onChunk?.('正在读需求与上游结论…\n', 'out');
      if (tick === 5) onChunk?.('正在整理成可交付的结论…\n', 'out');
      await delay(1_000, signal);
    }
    // 真实写盘：产物层会在这一步结束后扫描 cwd，工作空间里就能看到文件。
    write(path.join(cwd, 'report.md'), `# 交付报告\n\n生成于 ${new Date().toISOString()}\n\n结论：通过。\n`);
    return {
      state: STATES.COMPLETED,
      output: '已完成本轮检查，结论：通过。\n',
      exitCode: 0,
      durationMs: Date.now() - started,
      reason: '',
      truncated: false,
      stdinMode: '',
    };
  };

  return { core, projectA: first.project, projectB: second.project, workflow: created.workflow };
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

async function shoot(page, name) {
  await page.waitForTimeout(420);
  const audit = await page.evaluate(() => {
    const overflow = document.documentElement.scrollWidth - window.innerWidth;
    const dialog = document.querySelector('dialog[open] .sheet-inner');
    let dialogOutside = '';
    if (dialog) {
      const rect = dialog.getBoundingClientRect();
      if (
        rect.left < -1 ||
        rect.right > window.innerWidth + 1 ||
        rect.top < -1 ||
        rect.bottom > window.innerHeight + 1
      ) {
        dialogOutside = `${Math.round(rect.left)},${Math.round(rect.top)} ${Math.round(rect.width)}x${Math.round(rect.height)}`;
      }
    }
    return { overflow, dialogOutside };
  });
  if (audit.overflow > 1) console.warn(`  ! ${name} 横向溢出 ${audit.overflow}px`);
  if (audit.dialogOutside) console.warn(`  ! ${name} 弹窗越界 ${audit.dialogOutside}`);
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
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

/** 打开项目对话框：入口已整合进 设置 → 工作目录与权限 → 项目与共享。 */
async function openProject(page, projectId) {
  const already = await page.evaluate(() => document.getElementById('settings-dialog')?.open === true);
  if (!already) {
    await page.evaluate(() => document.querySelector('#open-settings')?.click());
    await page.waitForSelector('#settings-dialog[open]', { timeout: 5_000 });
  }
  await page.check('#set-advanced');
  await page.waitForSelector('#settings-projects-group:not([hidden])', { timeout: 5_000 });
  await page.waitForFunction(
    (id) => Boolean(document.querySelector(`#settings-project-select option[value="${id}"]`)),
    projectId,
    { timeout: 10_000 },
  );
  await page.selectOption('#settings-project-select', projectId);
  await page.click('#settings-project-edit');
  await page.waitForSelector('#project-dialog[open]', { timeout: 5_000 });
}

async function closeDialog(page) {
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('dialog[open]'), null, { timeout: 5_000 });
}

async function main() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-visual-run-')));
  const dataDir = `${root}-data`;
  TEMP_DIRS.add(root);
  TEMP_DIRS.add(dataDir);
  fs.mkdirSync(OUT, { recursive: true });
  const { core, projectA, projectB, workflow } = makeFixture(root);
  const server = await startServer({ core, token: TOKEN, port: 0 });
  const browser = await launch();
  if (!browser) {
    console.error('没有可用的 Chrome / Edge，跳过运行中截图。');
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    process.exit(0);
  }

  const open = async (scheme) => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: scheme });
    await page.addInitScript(() => {
      window.localStorage.setItem('icolink.locale', 'zh');
    });
    await page.goto(`http://127.0.0.1:${server.port}/#t=${TOKEN}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#nav-sessions', { timeout: 10_000 });
    await page.waitForSelector('#history-list .history, #history-list .history-empty', { timeout: 10_000 });
    return page;
  };

  try {
    const page = await open('light');

    // 项目管理 + 跨项目共享（对外）：入口在设置里。
    await openProject(page, projectA.id);
    await page.waitForSelector('#share-outgoing .share-main', { timeout: 10_000 });
    await shoot(page, 'real-project-shares-1440');
    // 共享表单在对话框下半段：滚到底单独留一张，确认字段与按钮没有被截。
    await page.locator('#project-dialog .sheet-body').evaluate((node) => {
      node.scrollTop = node.scrollHeight;
    });
    await shoot(page, 'real-project-shares-form-1440');
    await page.locator('#project-dialog .sheet-body').evaluate((node) => {
      node.scrollTop = 0;
    });
    await page.setViewportSize({ width: 760, height: 700 });
    await shoot(page, 'real-project-shares-760');
    await page.setViewportSize({ width: 390, height: 844 });
    await shoot(page, 'real-project-shares-390');
    await page.locator('#project-dialog .sheet-body').evaluate((node) => {
      node.scrollTop = node.scrollHeight;
    });
    await shoot(page, 'real-project-shares-form-390');
    await closeDialog(page);
    await page.setViewportSize({ width: 1440, height: 900 });
    await ensureSidebar(page);

    // 接受的共享（从另一个项目看同一条授权）。
    await openProject(page, projectB.id);
    await page.waitForSelector('#share-incoming .share-main', { timeout: 10_000 });
    await page.locator('#project-dialog .sheet-body').evaluate((node) => {
      node.scrollTop = node.scrollHeight;
    });
    await shoot(page, 'real-project-incoming-1440');
    await closeDialog(page);

    // 真实运行：点模板里的「运行」，等画布进入 running。
    await ensureSidebar(page);
    await page.click('#nav-workflows');
    await page.waitForSelector('.wf-template', { timeout: 10_000 });
    await page.locator('.wf-template').filter({ hasText: workflow.name }).first().click();
    await page.waitForSelector('.wf-node', { timeout: 10_000 });
    // 用 DOM 点击：运行开始后状态轮询会重渲染页脚，Playwright 的稳定性重试
    // 会一直等到整次运行结束才返回，截图就永远赶不上 running 窗口。
    await page.evaluate(() => document.querySelector('#wf-run')?.click());
    try {
      await page.waitForSelector('.wf-node.is-running', { timeout: 15_000 });
    } catch (error) {
      const runState = await page
        .locator('#wf-run-state')
        .innerText()
        .catch(() => '');
      console.log('RUNSTATE', runState);
      const runId = runState.split(' · ')[0];
      const stored = core.store.get(runId);
      console.log('NOTE', stored?.note);
      console.log(
        'GRAPH',
        JSON.stringify(
          {
            tasks: (stored?.graph?.tasks || []).map((task) => ({ id: task.id, status: task.status })),
            nodeMap: stored?.graph?.nodeMap || null,
          },
          null,
          2,
        ),
      );
      console.log(
        'NODES',
        JSON.stringify(
          await page.locator('.wf-node').evaluateAll((nodes) =>
            nodes.map((node) => ({
              cls: node.className,
              state: node.dataset.state,
              text: node.innerText.slice(0, 40),
            })),
          ),
          null,
          2,
        ),
      );
      await page.screenshot({ path: path.join(OUT, 'real-workflows-failed.png') });
      throw error;
    }
    await shoot(page, 'real-workflows-live-1440');
    // 近景用来看清节点状态文字；自动适应只有 61%，状态在缩略图里太小。
    for (let step = 0; step < 5; step += 1) {
      const zoom = Number((await page.locator('#wf-zoom').innerText()).replace('%', ''));
      if (zoom >= 96) break;
      await page.evaluate(() => document.querySelector('#wf-zoom-in')?.click());
      await page.waitForTimeout(80);
    }
    await shoot(
      page,
      `real-workflows-live-z${(await page.locator('#wf-zoom').innerText()).replace('%', '')}`,
    );

    // 运行详情：真实任务列表与状态条。工作流模块起的运行不会写进主应用的
    // state.runs，刷新一次让侧栏从 /api/state 读到它；模板运行没有归属项目，
    // 项目筛选也要切回「全部运行」。
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#nav-sessions', { timeout: 10_000 });
    await page.waitForSelector('#history-list .history', { timeout: 10_000 });
    await ensureSidebar(page);
    await page.click('#nav-sessions');
    await page.waitForSelector('#history-list .history', { timeout: 10_000 });
    await page.locator('#history-list .history').first().click();
    await page.waitForSelector('#ro-progress', { timeout: 10_000 });
    // 任务明细并入运行概况：展开折叠块截图（不再有独立页签）。
    await page.evaluate(() => {
      const details = document.getElementById('ro-details');
      if (details) details.open = true;
    });
    await page.waitForSelector('#run-tasks .run-task', { state: 'visible', timeout: 10_000 });
    await shoot(page, 'real-run-live-1440');

    // 等第一个任务真的完成：工作空间里应当能看到 1/3 完成与真实产物，
    // 而不是一张「0/3、还没有文件」的空实时视图。
    await page.waitForFunction(
      () => document.querySelector('#run-tasks .run-task[data-state="COMPLETED"]'),
      null,
      { timeout: 25_000 },
    );

    // 共享工作空间：运行未结束时应是实时视图。
    await page.click('#workspace-btn');
    await page.waitForSelector('#shared-workspace-dialog[open]', { timeout: 10_000 });
    await page.waitForFunction(
      () => document.querySelector('#shared-workspace-dialog[open] .ws-item'),
      null,
      { timeout: 15_000 },
    );
    await shoot(page, 'real-workspace-live-1440');
    await page.setViewportSize({ width: 760, height: 700 });
    await shoot(page, 'real-workspace-live-760');
    await page.setViewportSize({ width: 390, height: 844 });
    await shoot(page, 'real-workspace-live-390');
    await closeDialog(page);
    await page.close();

    // 深色：项目共享与实时工作空间各一张。
    const dark = await open('dark');
    await openProject(dark, projectA.id);
    await dark.waitForSelector('#share-outgoing .share-main', { timeout: 10_000 });
    await shoot(dark, 'dark-project-shares-1440');
    await closeDialog(dark);
    await ensureSidebar(dark);
    await dark.click('#nav-sessions');
    await dark.waitForSelector('#history-list .history', { timeout: 10_000 });
    await dark.locator('#history-list .history').first().click();
    await dark.waitForSelector('#workspace-btn:not([hidden])', { timeout: 10_000 });
    await dark.click('#workspace-btn');
    await dark.waitForSelector('#shared-workspace-dialog[open]', { timeout: 10_000 });
    await shoot(dark, 'dark-workspace-live-1440');
    await dark.close();

    console.log('完成 real-run');
  } finally {
    for (const item of core.store.list(20)) {
      if (!['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT'].includes(item.state)) {
        try {
          core.orchestrator.cancel(item.id);
        } catch {
          // 已经结束或已不可取消
        }
      }
    }
    await browser.close();
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    TEMP_DIRS.delete(root);
    TEMP_DIRS.delete(dataDir);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
