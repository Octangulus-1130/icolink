/**
 * G3 视觉截图矩阵（light/dark × 1440/1280/960/390）：
 * 工作目录弹窗/pill/错误、首次引导（默认/API/本机）、规划模型设置与 API 掩码、
 * 简单任务直接运行（无计划卡）、复杂任务详细多步计划卡+右栏图、通用多步回退提示、API 配置错误内联。
 * 临时目录 + 受控假数据，不耗真实额度，不写 ~/.icolink。运行：node e2e/g3-visual.mjs
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server.js';
import { makeCore } from './f3-helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'e2e', 'shots');
const WIDTHS = [1440, 1280, 960, 390];
const THEMES = ['light', 'dark'];
const problems = [];
const SECRET = 'sk-visual-g3-secret';

async function launchBrowser() {
  const { chromium } = await import('playwright-core');
  for (const channel of ['chrome', 'msedge']) {
    try {
      return await chromium.launch({ channel, headless: true });
    } catch {
      /* next channel */
    }
  }
  throw new Error('本机没有 Chrome / Edge，无法生成 G3 截图');
}

function listenMock(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, url: `http://127.0.0.1:${server.address().port}/v1` });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    try {
      server.closeAllConnections?.();
    } catch {
      /* ignore */
    }
    server.close(() => resolve());
  });
}

// eslint-disable-next-line complexity -- 视觉截图审计覆盖多种界面状态，线性检查集中在同一处。
async function shoot(page, name, { allowSettingsDialog = false, ...checks } = {}) {
  await page.waitForTimeout(160);
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
  const audit = await page.evaluate(
    (flags) => {
      const vis = (el) => el && !el.hidden && el.getClientRects().length > 0;
      const rectOf = (el) => {
        if (!vis(el)) return null;
        const r = el.getBoundingClientRect();
        return {
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom,
          width: r.width,
          height: r.height,
        };
      };
      const inViewport = (r, vw, vh) =>
        !r || (r.left >= -1 && r.right <= vw + 1 && r.top >= -1 && r.bottom <= vh + 1);
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const bodyText = document.body.innerText || '';
      const dialogs = [...document.querySelectorAll('dialog[open]')];
      const opener = (el) => {
        if (!vis(el)) return null;
        const r = el.getBoundingClientRect();
        const hit = document.elementFromPoint(
          Math.max(0, Math.min(vw - 1, r.left + r.width / 2)),
          Math.max(0, Math.min(vh - 1, r.top + r.height / 2)),
        );
        return Boolean(hit && (hit === el || el.contains(hit) || hit.closest('button') === el));
      };
      const plan = document.getElementById('plan-card');
      const planBox = rectOf(plan);
      const planNodes = planBox ? [...plan.querySelectorAll('.plan-node')] : [];
      const onboarding = document.getElementById('planner-onboarding');
      const onBox = rectOf(onboarding);
      const wsPop = document.getElementById('workspace-pop');
      const wsBox = rectOf(wsPop);
      const pill = document.getElementById('cwd-label');
      const pillBox = rectOf(pill);
      const skipBtn = onboarding?.querySelector('.po-choice[data-choice="skip"]');
      return {
        overflow: document.documentElement.scrollWidth - vw,
        dialogs: dialogs.map((d) => d.id),
        secretLeak: bodyText.includes(flags.secret),
        vw,
        vh,
        inViewportChecks: {
          onboarding: inViewport(onBox, vw, vh),
          wsPop: inViewport(wsBox, vw, vh),
          plan: !planBox || (planBox.left >= -1 && planBox.right <= vw + 1),
        },
        onboarding: onBox
          ? {
              text: onboarding.innerText || '',
              centered: onBox.left >= -1 && onBox.right <= vw + 1,
              clickable: opener(skipBtn),
            }
          : null,
        plan: planBox
          ? {
              count: planNodes.length,
              title: plan.querySelector('.plan-title')?.textContent || '',
              warning: plan.querySelector('.plan-warning-inline')?.textContent || '',
              actions: [...plan.querySelectorAll('.plan-warning-actions button')].map((b) => b.textContent),
              confirm: Boolean(plan.querySelector('[data-action="confirm-run"]')),
              clipped: plan.scrollWidth > plan.clientWidth + 4,
              text: plan.innerText || '',
              graphNodes: document.querySelectorAll('#graph-canvas .graph-node').length,
            }
          : null,
        ws:
          wsPop && !wsPop.hidden
            ? { text: wsPop.innerText || '', clipped: wsPop.scrollWidth > wsPop.clientWidth + 4 }
            : null,
        pill: pillBox
          ? {
              text: pill.textContent || '',
              width: Math.round(pillBox.width),
              title: document.getElementById('cwd-btn')?.title || '',
            }
          : null,
        settings: (() => {
          const group = document.getElementById('settings-planner-group');
          if (!group || !group.getClientRects().length) return null;
          const key = document.getElementById('set-planner-api-key');
          return {
            keyValue: key?.value ?? '',
            keyPlaceholder: key?.placeholder || '',
            source: document.getElementById('set-planner-source')?.value || '',
            text: document.getElementById('settings-dialog')?.innerText || '',
            visible: Boolean(group.offsetParent),
          };
        })(),
        channels: document.querySelectorAll('#channels .channel').length,
        stopHidden: document.getElementById('stop-btn')?.hidden === true,
      };
    },
    { secret: SECRET, ...checks },
  );
  if (audit.overflow > 1) problems.push(`${name}: 横向溢出 ${audit.overflow}px`);
  if (audit.secretLeak) problems.push(`${name}: 页面泄露 API Key`);
  const allowedDialogs = allowSettingsDialog ? ['settings-dialog'] : [];
  if (JSON.stringify(audit.dialogs) !== JSON.stringify(allowedDialogs)) {
    problems.push(`${name}: 意外 dialog ${JSON.stringify(audit.dialogs)}`);
  }
  if (!audit.inViewportChecks.onboarding) problems.push(`${name}: 引导卡越出视口`);
  if (!audit.inViewportChecks.wsPop) problems.push(`${name}: 工作目录弹窗越出视口`);
  if (!audit.inViewportChecks.plan) problems.push(`${name}: 计划卡越出视口`);
  if (checks.requireOnboarding) {
    if (!audit.onboarding) problems.push(`${name}: 没有首次引导卡`);
    else if (!audit.onboarding.clickable) problems.push(`${name}: 引导卡按钮被遮挡`);
  }
  if (checks.requireOnboardingApi) {
    if (!audit.onboarding?.text.includes('Base URL')) problems.push(`${name}: 引导 API 表单缺失`);
  }
  if (checks.requireOnboardingLocal) {
    if (!audit.onboarding?.text.includes('本机')) problems.push(`${name}: 引导本机模型表单缺失`);
  }
  if (checks.requirePlan) {
    if (!audit.plan) problems.push(`${name}: 没有可见计划卡`);
    else if (audit.plan.clipped) problems.push(`${name}: 计划卡内容被截断`);
  }
  if (checks.detailed) {
    if (audit.plan?.count < 3 || audit.plan?.count > 7)
      problems.push(`${name}: 复杂计划步数 ${audit.plan?.count}`);
    if (audit.plan?.warning) problems.push(`${name}: 详细计划不应显示回退提示`);
    if (audit.plan?.title === '优化软件') problems.push(`${name}: 计划卡标题照抄原话`);
    if (audit.plan?.graphNodes < 3) problems.push(`${name}: 右栏流程图节点不足`);
  }
  if (checks.fallback) {
    if (!audit.plan?.warning.includes('通用多步')) problems.push(`${name}: 回退提示不是人话通用多步`);
    if (!audit.plan?.actions.includes('重试规划')) problems.push(`${name}: 回退缺少重试入口`);
    if (audit.plan?.text.includes('已使用简化规划')) problems.push(`${name}: 仍出现旧简化规划黄条文案`);
  }
  if (checks.simpleRun) {
    if (audit.plan?.confirm) problems.push(`${name}: 简单任务仍显示计划确认`);
    if (audit.plan && audit.plan.count > 0) problems.push(`${name}: 简单任务仍显示计划卡`);
  }
  if (checks.cwdPill) {
    if (audit.pill?.text !== 'test1') problems.push(`${name}: cwd pill 不是 test1（${audit.pill?.text}）`);
    if ((audit.pill?.width || 0) < 24) problems.push(`${name}: cwd pill 被压缩过窄`);
  }
  if (checks.cwdError) {
    if (!audit.ws?.text.includes('不存在或不可用')) problems.push(`${name}: 缺少 cwd 内联错误`);
  }
  if (checks.settings) {
    if (!audit.settings?.visible) problems.push(`${name}: 设置规划模型区不可见`);
    if (audit.settings?.keyValue !== '') problems.push(`${name}: 设置页回显了 API Key`);
    if (!audit.settings?.text.includes('规划模型')) problems.push(`${name}: 设置页缺少规划模型文案`);
  }
  if (checks.apiError) {
    if (!audit.onboarding?.text.includes('鉴权失败')) problems.push(`${name}: API 错误未内联显示`);
  }
  return audit;
}

async function open(browser, built, scheme, width, tokenSuffix) {
  const token = `g3-${scheme}-${width}-${tokenSuffix}-0123456789abcdef`;
  const server = await startServer({ core: built.core, token, port: 0 });
  const height = width <= 390 ? 844 : width >= 1440 ? 900 : width >= 1280 ? 800 : 720;
  const page = await browser.newPage({ viewport: { width, height }, colorScheme: scheme });
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error)));
  await page.addInitScript((theme) => {
    try {
      window.localStorage.setItem('icolink.theme', theme);
    } catch {
      /* ignore */
    }
  }, scheme);
  await page.goto(`http://127.0.0.1:${server.port}/#t=${token}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#window:not([hidden])', { timeout: 10_000 });
  await page.waitForSelector('#send-btn', { state: 'attached', timeout: 10_000 });
  return { server, page, errors };
}

async function pickAll(page) {
  if (!(await page.locator('#harness-picker-btn').count())) return;
  await page.click('#harness-picker-btn');
  await page.waitForSelector('#harness-popover:not([hidden])', { timeout: 10_000 });
  const boxes = page.locator('#harness-list .harness input[type="checkbox"]');
  for (let i = 0; i < (await boxes.count()); i += 1) {
    if (!(await boxes.nth(i).isChecked())) await boxes.nth(i).check();
  }
  await page.keyboard.press('Escape');
  await page.waitForSelector('#harness-popover', { state: 'hidden' });
}

async function send(page, text) {
  await page.fill('#prompt', text);
  await page.waitForFunction(() => !document.getElementById('send-btn')?.disabled, null, {
    timeout: 5000,
  });
  await page.click('#send-btn');
}

async function cwdShots(browser, rootDir, scheme, width) {
  const dir = path.join(rootDir, `g3-${scheme}-${width}-cwd`);
  fs.mkdirSync(path.join(dir, 'test1'), { recursive: true });
  const built = makeCore(dir, { settings: { planner: { llm: { enabled: 'off' } } } });
  const { server, page, errors } = await open(browser, built, scheme, width, 'cwd');
  const prefix = `${scheme}-g3`;
  try {
    await page.click('#cwd-btn');
    await page.waitForSelector('#workspace-pop:not([hidden])');
    await page.fill('#ws-cwd', path.join(dir, 'test1'));
    await page.click('#ws-save');
    await page.waitForFunction(() => document.querySelector('#workspace-pop')?.hidden === true, null, {
      timeout: 8000,
    });
    await shoot(page, `${prefix}-cwd-pill-${width}`, { cwdPill: true });
    await page.click('#cwd-btn');
    await page.waitForSelector('#workspace-pop:not([hidden])');
    await shoot(page, `${prefix}-cwd-dialog-${width}`, { cwdPill: true });
    await page.fill('#ws-cwd', path.join(dir, 'missing-visual'));
    await page.click('#ws-save');
    await page.waitForFunction(
      () => (document.getElementById('ws-cwd-note')?.textContent || '').includes('不存在或不可用'),
      null,
      { timeout: 8000 },
    );
    await shoot(page, `${prefix}-cwd-error-${width}`, { cwdPill: true, cwdError: true });
  } catch (error) {
    console.error('G3_VISUAL_ERROR cwd', scheme, width, String(error?.stack || error));
    throw error;
  } finally {
    if (errors.length) problems.push(`cwd ${scheme} ${width}: pageerror ${errors[0]}`);
    await page.close();
    await server.close();
  }
}

async function onboardingShots(browser, rootDir, scheme, width, mockUrl) {
  const dir = path.join(rootDir, `g3-${scheme}-${width}-onb`);
  const built = makeCore(dir, {
    settings: { planner: { llm: { enabled: 'off' } }, onboarding: { plannerDone: false } },
  });
  const { server, page, errors } = await open(browser, built, scheme, width, 'onb');
  const prefix = `${scheme}-g3`;
  try {
    await page.waitForSelector('#planner-onboarding', { timeout: 10_000 });
    await shoot(page, `${prefix}-onboarding-${width}`, { requireOnboarding: true });
    await page.click('#planner-onboarding .po-choice[data-choice="deepseek"]');
    await page.waitForSelector('#po-api-key');
    await shoot(page, `${prefix}-onboarding-api-${width}`, {
      requireOnboarding: true,
      requireOnboardingApi: true,
    });
    // 错误 key 内联（mock 401）
    await page.fill('#po-api-base', mockUrl);
    await page.fill('#po-api-model', 'mock-model');
    await page.fill('#po-api-key', SECRET);
    await page.click('#po-api-save');
    await page.waitForFunction(
      () => (document.getElementById('po-note')?.textContent || '').includes('鉴权失败'),
      null,
      { timeout: 8000 },
    );
    await shoot(page, `${prefix}-onboarding-api-error-${width}`, {
      requireOnboarding: true,
      apiError: true,
    });
    await page.click('#planner-onboarding .po-choice[data-choice="local"]');
    await page.waitForSelector('#po-local-harness');
    await shoot(page, `${prefix}-onboarding-local-${width}`, {
      requireOnboarding: true,
      requireOnboardingLocal: true,
    });
  } catch (error) {
    console.error('G3_VISUAL_ERROR onboarding', scheme, width, String(error?.stack || error));
    throw error;
  } finally {
    if (errors.length) problems.push(`onboarding ${scheme} ${width}: pageerror ${errors[0]}`);
    await page.close();
    await server.close();
  }
}

async function settingsShots(browser, rootDir, scheme, width, mockUrl) {
  const dir = path.join(rootDir, `g3-${scheme}-${width}-set`);
  const built = makeCore(dir, {
    settings: {
      planner: {
        llm: {
          enabled: 'auto',
          source: 'api',
          timeoutMs: 75000,
          api: { provider: 'custom', baseUrl: mockUrl, model: 'mock-model', timeoutMs: 30000 },
        },
      },
      onboarding: { plannerDone: true },
    },
  });
  const secret = { key: '' };
  built.core.config.setSecret = (key, value) => {
    if (key !== 'ICOLINK_PLANNER_API_KEY') return null;
    secret.key = String(value || '').trim();
    return { key, configured: Boolean(secret.key) };
  };
  built.core.config.plannerApiKey = () => secret.key;
  built.core.config.secretsSummary = () => ({ ICOLINK_PLANNER_API_KEY: Boolean(secret.key) });
  secret.key = SECRET;
  const { server, page, errors } = await open(browser, built, scheme, width, 'set');
  const prefix = `${scheme}-g3`;
  try {
    await page.click('#open-settings');
    await page.waitForSelector('#settings-dialog[open]');
    await page.evaluate(() => {
      document.getElementById('settings-planner-group')?.scrollIntoView?.({ block: 'center' });
    });
    await shoot(page, `${prefix}-planner-settings-${width}`, {
      allowSettingsDialog: true,
      settings: true,
    });
  } catch (error) {
    console.error('G3_VISUAL_ERROR settings', scheme, width, String(error?.stack || error));
    throw error;
  } finally {
    if (errors.length) problems.push(`settings ${scheme} ${width}: pageerror ${errors[0]}`);
    await page.close();
    await server.close();
  }
}

async function runShots(browser, rootDir, scheme, width) {
  const dir = path.join(rootDir, `g3-${scheme}-${width}-run`);
  const built = makeCore(dir, {
    settings: { planner: { llm: { enabled: 'auto', timeoutMs: 45000 } }, simpleAutoRun: true },
  });
  const core = built.core;
  core.__plannerClassifierCall = async (args) => {
    const text = String(args?.user || '');
    return {
      ok: true,
      text: text.includes('优化软件')
        ? '{"level":"simple","reason":"故意误判以验证护栏"}'
        : '{"level":"simple","reason":"一句轻松问答"}',
    };
  };
  const detailedPlan = async () => ({
    ok: true,
    text: JSON.stringify({
      title: '软件优化方案设计',
      summary: '五步推进软件优化',
      rationale: '先盘点再设计实施，最后复核交付。',
      nodes: [
        {
          id: 'n1',
          kind: 'agent',
          title: '梳理现有功能与痛点',
          description: '盘点现有功能、性能与体验问题，列出优先级。',
          assignedHarness: 'workbuddy',
          dependencies: [],
        },
        {
          id: 'n2',
          kind: 'agent',
          title: '设计优化方案',
          description: '针对痛点给出分阶段优化方案与验收标准。',
          assignedHarness: 'dsh',
          dependencies: ['n1'],
        },
        {
          id: 'n3',
          kind: 'agent',
          title: '拆分实施任务',
          description: '把方案拆成可执行任务与里程碑。',
          assignedHarness: 'workbuddy',
          dependencies: ['n2'],
        },
        {
          id: 'n4',
          kind: 'agent',
          title: '独立复核风险',
          description: '独立检查方案的遗漏、风险与回滚策略。',
          assignedHarness: 'dsh',
          dependencies: ['n3'],
        },
        {
          id: 'n5',
          kind: 'agent',
          title: '整理交付说明',
          description: '汇总改动、验证结果与后续计划。',
          assignedHarness: 'workbuddy',
          dependencies: ['n3', 'n4'],
        },
      ],
    }),
  });
  core.__plannerLlmCall = async (args) => {
    if (String(args?.prompt || '').includes('帮我继续设计')) {
      return {
        ok: true,
        text: JSON.stringify({
          title: 'x',
          summary: '单节点错误',
          rationale: '直接做',
          nodes: [
            {
              id: 'n1',
              kind: 'agent',
              title: '帮我继续设计你们现在所在的这个软件的优化计划',
              description: '帮我继续设计你们现在所在的这个软件的优化计划',
              assignedHarness: 'workbuddy',
              dependencies: [],
            },
          ],
        }),
      };
    }
    return detailedPlan();
  };
  const { server, page, errors } = await open(browser, built, scheme, width, 'run');
  const prefix = `${scheme}-g3`;
  try {
    await pickAll(page);
    await send(page, '今天天气怎么样');
    await page.waitForFunction(
      () =>
        document.querySelectorAll('#channels .channel').length > 0 &&
        !document.querySelector('#plan-card [data-action="confirm-run"]'),
      null,
      { timeout: 15_000 },
    );
    await shoot(page, `${prefix}-simple-run-${width}`, { simpleRun: true });
    await page.evaluate(() => document.getElementById('new-session-item')?.click());
    await page.waitForTimeout(200);
    await pickAll(page);
    await send(page, '优化软件');
    await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 15_000 });
    await page.waitForFunction(() => document.querySelectorAll('#plan-card .plan-node').length === 5, null, {
      timeout: 15_000,
    });
    await shoot(page, `${prefix}-complex-plan-${width}`, { requirePlan: true, detailed: true });
    await page.evaluate(() => document.getElementById('new-session-item')?.click());
    await page.waitForTimeout(200);
    await pickAll(page);
    await send(page, '帮我继续设计你们现在所在的这个软件的优化计划');
    await page.waitForSelector('#plan-card .plan-warning-inline', { timeout: 15_000 });
    await shoot(page, `${prefix}-fallback-plan-${width}`, { requirePlan: true, fallback: true });
  } catch (error) {
    console.error('G3_VISUAL_ERROR run', scheme, width, String(error?.stack || error));
    throw error;
  } finally {
    if (errors.length) problems.push(`run ${scheme} ${width}: pageerror ${errors[0]}`);
    await page.close();
    await server.close();
  }
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const rootDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-g3-visual-')));
  const mock = await listenMock((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
    });
  });
  const browser = await launchBrowser();
  try {
    for (const scheme of THEMES) {
      for (const width of WIDTHS) {
        await cwdShots(browser, rootDir, scheme, width);
        await onboardingShots(browser, rootDir, scheme, width, mock.url);
        await settingsShots(browser, rootDir, scheme, width, mock.url);
        await runShots(browser, rootDir, scheme, width);
      }
    }
  } finally {
    await browser.close();
    await closeServer(mock.server);
    fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
  if (problems.length) {
    console.error('G3 视觉审计问题：');
    for (const item of problems) console.error(' -', item);
    process.exitCode = 1;
  } else {
    console.log('G3 视觉截图完成：light/dark × 1440/1280/960/390，审计无问题。');
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
