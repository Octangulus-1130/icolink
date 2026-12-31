/* eslint-disable max-lines-per-function, complexity -- G4 视觉截图审计覆盖多种界面状态，检查项集中一处便于逐项核对。 */
/**
 * G4 视觉截图矩阵（light/dark × 1440/1280/960/390）：
 * 首次引导（默认/API/错误/本机/跳过）、设置规划模型 + 清除 Key、工作目录（saved list 含 test1 / 错误）、
 * 简单只读单栏运行 + 结果、复杂长描述计划卡（展开）/390 操作可见、回退计划、取消规划状态。
 * 临时目录 + 受控假数据，不耗真实额度，不写 ~/.icolink。运行：node e2e/g4-visual.mjs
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
const SECRET = 'sk-visual-g4-secret';
const LONG_DESC =
  '先把现有软件的入口、核心流程、报错点和性能瓶颈逐项盘点清楚，按影响范围与实现成本排出优先级，再写出每一步的负责人、交付物和验收标准，确保后续实施和复核都有明确依据，避免只停留在泛泛而谈的口号上。'.repeat(
    2,
  );

async function launchBrowser() {
  const { chromium } = await import('playwright-core');
  for (const channel of ['chrome', 'msedge']) {
    try {
      return await chromium.launch({ channel, headless: true });
    } catch {
      /* next channel */
    }
  }
  throw new Error('本机没有 Chrome / Edge，无法生成 G4 截图');
}

function listenMock(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        server,
        port: server.address().port,
        url: `http://127.0.0.1:${server.address().port}/v1`,
      });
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

function attachPlannerSecret(built, key = SECRET) {
  const secret = { key };
  built.core.config.setSecret = (name, value) => {
    if (name !== 'ICOLINK_PLANNER_API_KEY') return null;
    secret.key = typeof value === 'string' ? value.trim() : '';
    return { name, configured: Boolean(secret.key) };
  };
  built.core.config.plannerApiKey = () => secret.key;
  built.core.config.secretsSummary = () => ({ ICOLINK_PLANNER_API_KEY: Boolean(secret.key) });
  return secret;
}

function detailedNodes() {
  return [
    {
      id: 'n1',
      kind: 'agent',
      title: '梳理现有功能与痛点',
      description: LONG_DESC,
      assignedHarness: 'workbuddy',
      dependencies: [],
    },
    {
      id: 'n2',
      kind: 'agent',
      title: '设计优化方案',
      description: '针对痛点给出分阶段优化方案与验收标准，并标明每阶段风险。',
      assignedHarness: 'dsh',
      dependencies: ['n1'],
    },
    {
      id: 'n3',
      kind: 'agent',
      title: '拆分实施任务',
      description: '把方案拆成可执行任务与里程碑，明确负责人和交付物。',
      assignedHarness: 'workbuddy',
      dependencies: ['n2'],
    },
    {
      id: 'n4',
      kind: 'agent',
      title: '独立复核风险',
      description: '独立检查方案的遗漏、风险与回滚策略，并提出修正建议。',
      assignedHarness: 'dsh',
      dependencies: ['n3'],
    },
    {
      id: 'n5',
      kind: 'agent',
      title: '整理交付说明',
      description: '汇总改动、验证结果与后续计划，形成面向普通人的交付说明。',
      assignedHarness: 'workbuddy',
      dependencies: ['n3', 'n4'],
    },
  ];
}

async function shoot(page, name, { allowSettingsDialog = false, ...checks } = {}) {
  await page.waitForTimeout(180);
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
  const audit = await page.evaluate(
    (flags) => {
      const vis = (el) => {
        if (!el || el.hidden) return false;
        const cs = getComputedStyle(el);
        return cs.display !== 'none' && cs.visibility !== 'hidden' && el.getClientRects().length > 0;
      };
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
      const dialogs = [...document.querySelectorAll('dialog[open]')].map((d) => d.id);
      const opener = (el) => {
        if (!vis(el)) return false;
        const r = el.getBoundingClientRect();
        const hit = document.elementFromPoint(
          Math.max(0, Math.min(vw - 1, r.left + r.width / 2)),
          Math.max(0, Math.min(vh - 1, r.top + r.height / 2)),
        );
        return Boolean(hit && (hit === el || el.contains(hit) || hit.closest('button') === el));
      };
      const countCols = (el) => {
        if (!el) return 0;
        const value = getComputedStyle(el).gridTemplateColumns || '';
        if (!value || value === 'none') return 0;
        let depth = 0;
        let count = 0;
        let token = '';
        for (const ch of value) {
          if (ch === '(') depth += 1;
          if (ch === ')') depth = Math.max(0, depth - 1);
          if (ch === ' ' && depth === 0) {
            if (token) count += 1;
            token = '';
          } else {
            token += ch;
          }
        }
        if (token) count += 1;
        return count;
      };
      const plan = document.getElementById('plan-card');
      const planBox = rectOf(plan);
      const onboarding = document.getElementById('planner-onboarding');
      const onBox = rectOf(onboarding);
      const stage = document.querySelector('.main > .stage');
      const wsPop = document.getElementById('workspace-pop');
      const wsBox = rectOf(wsPop);
      const settingsGroup = document.getElementById('settings-planner-group');
      const apiGrid = document.getElementById('set-planner-api-fields');
      const resultActions = document.getElementById('run-result-actions');
      const confirm = plan?.querySelector('[data-action="confirm-run"]');
      const confirmRect = rectOf(confirm);
      const wfTitle = document.getElementById('wf-title');
      const toast =
        [...document.querySelectorAll('.toasts .toast')].map((el) => el.textContent || '').pop() || '';
      return {
        vw,
        vh,
        overflow: document.documentElement.scrollWidth - vw,
        dialogs,
        secretLeak: bodyText.includes(flags.secret),
        bodyText,
        inViewportChecks: {
          onboarding: inViewport(onBox, vw, vh),
          wsPop: inViewport(wsBox, vw, vh),
          plan: !planBox || (planBox.left >= -1 && planBox.right <= vw + 1),
        },
        toast,
        onboarding: onBox
          ? {
              text: onboarding.innerText || '',
              centered: onBox.left >= -1 && onBox.right <= vw + 1,
              skipClickable: opener(onboarding.querySelector('.po-choice[data-choice="skip"]')),
              stageBg: getComputedStyle(stage).backgroundColor,
              mainBg: getComputedStyle(document.querySelector('.main')).backgroundColor,
              apiCols: countCols(onboarding.querySelector('.po-grid')),
              keyPlaceholder: document.getElementById('po-api-key')?.placeholder || '',
              buttons: [...document.querySelectorAll('#planner-onboarding .po-actions button')].map(
                (b) => b.textContent || '',
              ),
            }
          : null,
        onboardingGone: !onboarding && !document.getElementById('planner-onboarding'),
        ws:
          wsPop && !wsPop.hidden
            ? {
                text: wsPop.innerText || '',
                clipped: wsPop.scrollWidth > wsPop.clientWidth + 4,
                saved: [...document.querySelectorAll('#ws-saved-list .ws-saved-item')].map((li) => ({
                  path: li.querySelector('.ws-saved-path')?.textContent || '',
                  active: li.classList.contains('is-active'),
                  current: li.querySelector('.ws-saved-current')?.textContent || '',
                })),
                input: {
                  value: document.getElementById('ws-cwd')?.value || '',
                  title: document.getElementById('ws-cwd')?.title || '',
                  scrollLeft: document.getElementById('ws-cwd')?.scrollLeft || 0,
                },
              }
            : null,
        settings:
          settingsGroup && vis(settingsGroup)
            ? {
                text: document.getElementById('settings-dialog')?.innerText || '',
                keyValue: document.getElementById('set-planner-api-key')?.value ?? '',
                keyPlaceholder: document.getElementById('set-planner-api-key')?.placeholder || '',
                keyStatus: document.getElementById('set-planner-key-status')?.textContent || '',
                clearVisible: vis(document.getElementById('planner-clear-key-btn')),
                model: document.getElementById('set-planner-api-model')?.value || '',
                sourceCols: countCols(settingsGroup.querySelector('.planner-grid')),
                apiCols: countCols(apiGrid),
                clipped:
                  (document.getElementById('set-planner-api-base')?.getBoundingClientRect().width || 0) <
                    120 ||
                  (document.getElementById('set-planner-api-key')?.getBoundingClientRect().width || 0) < 120,
              }
            : null,
        simple: document.body.classList.contains('is-simple-run')
          ? {
              graphVisible: vis(document.getElementById('graph-pane')),
              splitterVisible: vis(document.getElementById('workbench-splitter')),
              toggleVisible: vis(document.getElementById('wb-toggle-canvas')),
              toolsVisible: vis(resultActions),
              overviewVisible: vis(document.getElementById('run-overview')),
              channelsVisible: vis(document.getElementById('channels')),
              output: (document.querySelector('#channels .ch-output')?.innerText || '').trim(),
              subtitle: document.getElementById('run-subtitle')?.textContent || '',
              channelStatus: document.querySelector('#channels .channel .status')?.textContent || '',
              promptVisible: vis(document.getElementById('prompt')),
              unnamedVisible: bodyText.includes('未命名流程'),
              confirm: Boolean(confirm),
            }
          : null,
        plan: planBox
          ? {
              phase: plan.dataset.phase || '',
              count: plan.querySelectorAll('.plan-node').length,
              title: plan.querySelector('.plan-title')?.textContent || '',
              warning: plan.querySelector('.plan-warning-inline')?.textContent || '',
              actions: [...plan.querySelectorAll('.plan-warning-actions button')].map(
                (b) => b.textContent || '',
              ),
              confirm: Boolean(confirm),
              confirmVisible: Boolean(confirmRect && inViewport(confirmRect, vw, vh)),
              confirmClickable: opener(confirm),
              clipped: plan.scrollWidth > plan.clientWidth + 4,
              text: plan.innerText || '',
              expandedDesc: Boolean(plan.querySelector('.plan-node-desc.is-expanded')),
              descTextLength: plan.querySelector('.plan-node-desc')?.textContent?.length || 0,
              descHasEllipsis: (plan.querySelector('.plan-node-desc')?.textContent || '').includes('…'),
              cancelBtn: Boolean(plan.querySelector('[data-action="cancel-planning"]')),
              cancelClickable: opener(plan.querySelector('[data-action="cancel-planning"]')),
              graphNodes: document.querySelectorAll('#graph-canvas .graph-node').length,
              wfTitle: wfTitle?.textContent || '',
            }
          : null,
        sendLabel: document.getElementById('send-label')?.textContent || '',
        sendEnabled: document.getElementById('send-btn')?.disabled === false,
      };
    },
    { secret: SECRET, ...checks },
  );
  const push = (msg) => problems.push(`${name}: ${msg}`);
  if (audit.overflow > 1) push(`横向溢出 ${audit.overflow}px`);
  if (audit.secretLeak) push('页面泄露 API Key');
  const allowedDialogs = allowSettingsDialog ? ['settings-dialog'] : [];
  if (JSON.stringify(audit.dialogs) !== JSON.stringify(allowedDialogs)) {
    push(`意外 dialog ${JSON.stringify(audit.dialogs)}`);
  }
  if (!audit.inViewportChecks.onboarding) push('引导卡越出视口');
  if (!audit.inViewportChecks.wsPop) push('工作目录弹窗越出视口');
  if (!audit.inViewportChecks.plan) push('计划卡越出视口');
  if (checks.onboarding) {
    if (!audit.onboarding) push('没有首次引导卡');
    else {
      if (!audit.onboarding.skipClickable) push('引导卡跳过按钮被遮挡');
      if (audit.onboarding.stageBg !== 'rgba(0, 0, 0, 0)' && audit.onboarding.stageBg !== 'transparent') {
        push(`引导卡区域背景未透明（${audit.onboarding.stageBg}）`);
      }
    }
  }
  if (checks.onboardingApi) {
    if (!audit.onboarding?.text.includes('Base URL')) push('引导 API 表单缺失');
    else if (!audit.onboarding.keyPlaceholder.includes('保存后不再显示')) push('引导 Key 占位提示缺失');
    else {
      const expectedCols = audit.vw <= 560 ? 1 : 2;
      if (audit.onboarding.apiCols !== expectedCols) {
        push(`引导 API 表单列数 ${audit.onboarding.apiCols}（期望 ${expectedCols}）`);
      }
      const expectedBtns = ['仅测试连接', '测试并保存'];
      if (JSON.stringify(audit.onboarding.buttons) !== JSON.stringify(expectedBtns)) {
        push(`引导主次按钮不对：${JSON.stringify(audit.onboarding.buttons)}`);
      }
    }
  }
  if (checks.onboardingError && !audit.onboarding?.text.includes('鉴权失败')) push('引导 API 错误未内联');
  if (checks.onboardingLocal && !audit.onboarding?.text.includes('本机')) push('引导本机模型表单缺失');
  if (checks.onboardingSkip && !audit.onboardingGone) push('跳过后引导卡未消失');
  if (checks.settings) {
    if (!audit.settings) push('设置规划模型区不可见');
    else {
      if (audit.settings.keyValue !== '') push('设置页回显 API Key');
      if (!audit.settings.text.includes('规划模型')) push('设置页缺规划模型文案');
      const expectedSourceCols = audit.vw <= 680 ? 1 : 2;
      if (audit.settings.sourceCols !== expectedSourceCols) {
        push(`来源行不是 ${expectedSourceCols} 列（${audit.settings.sourceCols}）`);
      }
      const expectedCols = audit.vw <= 680 ? 1 : 2;
      if (audit.settings.apiCols !== expectedCols) push(`API 网格列数 ${audit.settings.apiCols}`);
      if (audit.settings.clipped) push('规划 API 输入框被截断');
      if (!checks.settingsCleared) {
        if (!audit.settings.keyStatus.includes('已配置')) push('Key 状态未显示已配置');
        if (!audit.settings.clearVisible) push('缺少清除 Key 按钮');
        if (audit.settings.model !== 'mock-model') push('模型名显示异常');
      } else {
        if (!audit.settings.keyStatus.includes('未配置')) push('清除后 Key 状态未变为未配置');
        if (audit.settings.clearVisible) push('清除后清除按钮仍显示');
        if (audit.settings.model !== 'mock-model') push('清除 Key 影响了模型名');
      }
    }
  }
  if (checks.cwdSaved) {
    const ws = audit.ws;
    if (!ws) push('工作目录弹窗不可见');
    else {
      if (!ws.saved.some((item) => item.path.endsWith('test1') && item.active && item.current === '当前')) {
        push(`saved list 未含当前 test1：${JSON.stringify(ws.saved)}`);
      }
      if (ws.clipped) push('工作目录弹窗横向裁切');
      if (ws.input.scrollLeft !== 0) push(`输入框未从头显示（scrollLeft=${ws.input.scrollLeft}）`);
      if (checks.cwdError) {
        if (!ws.input.title || ws.input.title !== ws.input.value) push('错误路径输入框 title 不是当前值');
      } else if (!ws.input.title.includes('test1')) {
        push('输入框 title 未保留完整路径');
      }
    }
  }
  if (checks.cwdError && !(audit.ws?.text || '').includes('不存在或不可用')) push('缺少 cwd 内联错误');
  if (checks.simpleRun) {
    const s = audit.simple;
    if (!s) push('简单运行未进入单栏模式');
    else {
      for (const key of [
        'graphVisible',
        'splitterVisible',
        'toggleVisible',
        'toolsVisible',
        'overviewVisible',
        'unnamedVisible',
      ]) {
        if (s[key]) push(`简单运行仍显示 ${key}`);
      }
      if (!s.channelsVisible) push('简单运行结果区不可见');
      if (s.output.length < 6) push('简单运行结果正文为空');
      if (!s.subtitle.includes('已完成')) push(`简单运行头部状态不是已完成（${s.subtitle}）`);
      if (!s.channelStatus.includes('完成')) push(`简单运行步骤状态不是完成（${s.channelStatus}）`);
      if (s.confirm) push('简单运行仍显示计划确认');
      if (!s.promptVisible) push('简单运行输入区不可见');
    }
  }
  if (checks.detailedPlan) {
    const p = audit.plan;
    if (!p) push('没有可见计划卡');
    else {
      if (p.count < 2 || p.count > 8) push(`详细计划步数 ${p.count}`);
      if (p.warning) push('详细计划不应显示回退提示');
      if (p.title === '优化软件') push('计划卡标题照抄原话');
      if (!p.expandedDesc) push('长描述未处于展开状态');
      if (p.descTextLength < 180 || p.descHasEllipsis) push('长描述被硬截断');
      if (!p.confirmVisible || !p.confirmClickable) push('390/长计划确认按钮不可见或被遮挡');
      if (p.clipped) push('计划卡横向裁切');
      if (p.graphNodes < 2) push('右栏流程图节点不足');
    }
  }
  if (checks.fallback) {
    const p = audit.plan;
    if (!p) push('回退计划卡不可见');
    else {
      if (!/鉴权|通用多步/.test(p.warning)) push(`回退提示不明确：${p.warning}`);
      if (!p.actions.includes('重试规划')) push('回退缺少重试入口');
      if (p.text.includes('已使用简化规划')) push('仍出现旧简化规划文案');
      if (p.confirmVisible === false && audit.vw >= 900) push('回退计划确认按钮不可见');
    }
  }
  if (checks.cancelPlanning) {
    const p = audit.plan;
    if (!p) push('取消规划状态卡不可见');
    else {
      if (p.phase !== 'submitting') push(`取消规划阶段不对（${p.phase}）`);
      if (!p.text.includes('正在规划步骤') && !p.text.includes('正在理解你的需求')) push('缺少阶段文案');
      if (!p.cancelBtn || !p.cancelClickable) push('取消规划按钮不可见或被遮挡');
      if (audit.sendLabel !== '取消规划' || !audit.sendEnabled) push('发送位未切换为可用的取消规划');
    }
  }
  if (checks.planCancelled) {
    const p = audit.plan;
    if (!p) push('取消后提示不可见');
    else {
      if (p.phase !== 'cancelled' || !p.text.includes('已取消规划')) push('取消后未内联提示已取消规划');
      if (p.confirm) push('取消后仍出现确认按钮');
      if (audit.sendLabel !== '发送') push('取消后发送位未恢复');
    }
  }
  return audit;
}

async function open(browser, built, scheme, width, suffix) {
  const token = `g4-${scheme}-${width}-${suffix}-0123456789abcdef`;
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

async function bootSettings(dir, settings) {
  return makeCore(dir, { settings: { onboarding: { plannerDone: true }, ...settings } });
}

async function onboardingShots(browser, rootDir, scheme, width, mockUrl) {
  const dir = path.join(rootDir, `g4-${scheme}-${width}-onb`);
  const built = makeCore(dir, {
    settings: { planner: { llm: { enabled: 'off' } }, onboarding: { plannerDone: false } },
  });
  const { server, page, errors } = await open(browser, built, scheme, width, 'onb');
  const prefix = `${scheme}-g4`;
  try {
    await page.waitForSelector('#planner-onboarding', { timeout: 10_000 });
    await shoot(page, `${prefix}-onboarding-${width}`, { onboarding: true });
    await page.click('#planner-onboarding .po-choice[data-choice="deepseek"]');
    await page.waitForSelector('#po-api-key');
    await shoot(page, `${prefix}-onboarding-api-${width}`, {
      onboarding: true,
      onboardingApi: true,
    });
    await page.fill('#po-api-base', mockUrl);
    await page.fill('#po-api-model', 'mock-model');
    await page.fill('#po-api-key', SECRET);
    await page.click('#po-api-save');
    await page.waitForFunction(
      () => (document.getElementById('po-note')?.textContent || '').includes('鉴权失败'),
      null,
      { timeout: 8000 },
    );
    await shoot(page, `${prefix}-onboarding-error-${width}`, {
      onboarding: true,
      onboardingApi: true,
      onboardingError: true,
    });
    await page.click('#planner-onboarding .po-choice[data-choice="local"]');
    await page.waitForSelector('#po-local-harness');
    await shoot(page, `${prefix}-onboarding-local-${width}`, {
      onboarding: true,
      onboardingLocal: true,
    });
    await page.click('#planner-onboarding .po-choice[data-choice="skip"]');
    await page.waitForFunction(() => !document.getElementById('planner-onboarding'), null, {
      timeout: 8000,
    });
    await shoot(page, `${prefix}-onboarding-skip-${width}`, { onboardingSkip: true });
  } catch (error) {
    console.error('G4_VISUAL_ERROR onboarding', scheme, width, String(error?.stack || error));
    throw error;
  } finally {
    if (errors.length) problems.push(`onboarding ${scheme} ${width}: pageerror ${errors[0]}`);
    await page.close();
    await server.close();
  }
}

async function settingsShots(browser, rootDir, scheme, width, mockUrl) {
  const dir = path.join(rootDir, `g4-${scheme}-${width}-set`);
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
  attachPlannerSecret(built, SECRET);
  const { server, page, errors } = await open(browser, built, scheme, width, 'set');
  const prefix = `${scheme}-g4`;
  try {
    await page.click('#open-settings');
    await page.waitForSelector('#settings-dialog[open]');
    await page.evaluate(() => {
      document.getElementById('settings-planner-group')?.scrollIntoView?.({ block: 'center' });
    });
    await shoot(page, `${prefix}-settings-planner-${width}`, {
      allowSettingsDialog: true,
      settings: true,
    });
    await page.click('#planner-clear-key-btn');
    await page.click('#planner-clear-key-btn');
    await page.waitForFunction(
      () => (document.getElementById('set-planner-key-status')?.textContent || '').includes('未配置'),
      null,
      { timeout: 8000 },
    );
    await shoot(page, `${prefix}-settings-key-cleared-${width}`, {
      allowSettingsDialog: true,
      settings: true,
      settingsCleared: true,
    });
  } catch (error) {
    console.error('G4_VISUAL_ERROR settings', scheme, width, String(error?.stack || error));
    throw error;
  } finally {
    if (errors.length) problems.push(`settings ${scheme} ${width}: pageerror ${errors[0]}`);
    await page.close();
    await server.close();
  }
}

async function cwdShots(browser, rootDir, scheme, width) {
  const dir = path.join(rootDir, `g4-${scheme}-${width}-cwd`);
  fs.mkdirSync(path.join(dir, 'test1'), { recursive: true });
  const built = makeCore(dir, {
    settings: { planner: { llm: { enabled: 'off' } }, onboarding: { plannerDone: true } },
  });
  const { server, page, errors } = await open(browser, built, scheme, width, 'cwd');
  const prefix = `${scheme}-g4`;
  try {
    await page.click('#cwd-btn');
    await page.waitForSelector('#workspace-pop:not([hidden])');
    await page.fill('#ws-cwd', path.join(dir, 'test1'));
    await page.click('#ws-save');
    await page.waitForFunction(() => document.querySelector('#workspace-pop')?.hidden === true, null, {
      timeout: 8000,
    });
    const toast = await page.evaluate(
      () => [...document.querySelectorAll('.toasts .toast')].map((el) => el.textContent || '').pop() || '',
    );
    if (!toast.includes('已切换工作目录：test1') || toast.includes(dir)) {
      problems.push(`cwd ${scheme} ${width}: toast 不是短名（${toast}）`);
    }
    await page.click('#cwd-btn');
    await page.waitForSelector('#workspace-pop:not([hidden])');
    await shoot(page, `${prefix}-cwd-saved-${width}`, { cwdSaved: true });
    await page.fill('#ws-cwd', path.join(dir, 'missing-g4'));
    await page.click('#ws-save');
    await page.waitForFunction(
      () => (document.getElementById('ws-cwd-note')?.textContent || '').includes('不存在或不可用'),
      null,
      { timeout: 8000 },
    );
    await shoot(page, `${prefix}-cwd-error-${width}`, { cwdSaved: true, cwdError: true });
  } catch (error) {
    console.error('G4_VISUAL_ERROR cwd', scheme, width, String(error?.stack || error));
    throw error;
  } finally {
    if (errors.length) problems.push(`cwd ${scheme} ${width}: pageerror ${errors[0]}`);
    await page.close();
    await server.close();
  }
}

async function runShots(browser, rootDir, scheme, width) {
  const dir = path.join(rootDir, `g4-${scheme}-${width}-run`);
  const built = await bootSettings(dir, {
    planner: { llm: { enabled: 'auto', timeoutMs: 45000 } },
    simpleAutoRun: true,
  });
  const core = built.core;
  core.__plannerClassifierCall = async (args) => ({
    ok: true,
    text: String(args?.user || '').includes('优化软件')
      ? '{"level":"simple","reason":"故意误判"}'
      : '{"level":"simple","reason":"纯问答"}',
  });
  const detailedResponse = async () => ({
    ok: true,
    text: JSON.stringify({
      title: '软件优化方案设计',
      summary: '五步推进软件优化',
      rationale: '先盘点再设计实施，最后复核交付。',
      nodes: detailedNodes(),
    }),
  });
  core.__plannerLlmCall = async () => detailedResponse();
  const { server, page, errors } = await open(browser, built, scheme, width, 'run');
  const prefix = `${scheme}-g4`;
  try {
    // 简单只读直跑单栏 + 结果正文
    await pickAll(page);
    await send(page, '解释什么是递归');
    await page.waitForFunction(() => document.body.classList.contains('is-simple-run'), null, {
      timeout: 15_000,
    });
    await page.waitForFunction(
      () => {
        const out = document.querySelector('#channels .ch-output');
        return out && (out.innerText || '').trim().length > 0 && !out.classList.contains('is-placeholder');
      },
      null,
      { timeout: 15_000 },
    );
    await page.waitForFunction(
      () => (document.getElementById('run-subtitle')?.textContent || '').includes('已完成'),
      null,
      { timeout: 10_000 },
    );
    await shoot(page, `${prefix}-simple-run-${width}`, { simpleRun: true });

    // 复杂详细计划卡：展开长描述，390 也保证操作区可见
    await page.evaluate(() => document.getElementById('new-session-item')?.click());
    await page.waitForTimeout(200);
    await pickAll(page);
    await send(page, '优化软件');
    await page.waitForSelector('#plan-card [data-action="confirm-run"]', { timeout: 15_000 });
    await page.waitForFunction(() => document.querySelectorAll('#plan-card .plan-node').length === 5, null, {
      timeout: 15_000,
    });
    for (let i = 0; i < (await page.locator('#plan-card .plan-node-desc-toggle').count()); i += 1) {
      await page.locator('#plan-card .plan-node-desc-toggle').nth(i).click();
    }
    await shoot(page, `${prefix}-plan-expanded-${width}`, {
      requirePlan: true,
      detailedPlan: true,
    });

    // 回退计划（鉴权失败 → 人话提示 + 重试/去设置；多步模板）
    await page.evaluate(() => document.getElementById('new-session-item')?.click());
    await page.waitForTimeout(200);
    await pickAll(page);
    core.__plannerLlmCall = async () => ({
      ok: false,
      code: 'unauthorized',
      message: 'visual mock unauthorized',
    });
    await send(page, '重构登录模块并修复发布脚本');
    await page.waitForSelector('#plan-card .plan-warning-inline', { timeout: 15_000 });
    await shoot(page, `${prefix}-fallback-plan-${width}`, {
      requirePlan: true,
      fallback: true,
    });

    // 取消规划：阶段状态 → 点击取消 → 内联已取消
    await page.evaluate(() => document.getElementById('new-session-item')?.click());
    await page.waitForTimeout(200);
    await pickAll(page);
    core.__plannerLlmCall = (args) =>
      new Promise((resolve) => {
        args.signal?.addEventListener('abort', () => resolve({ ok: false, code: 'cancelled' }));
      });
    await send(page, '优化软件');
    await page.waitForFunction(
      () => document.getElementById('plan-card')?.dataset.phase === 'submitting',
      null,
      { timeout: 8000 },
    );
    await page.waitForFunction(
      () => (document.getElementById('plan-card')?.innerText || '').includes('正在规划步骤'),
      null,
      { timeout: 5000 },
    );
    await shoot(page, `${prefix}-cancel-planning-${width}`, {
      requirePlan: true,
      cancelPlanning: true,
    });
    await page.click('#plan-card [data-action="cancel-planning"]');
    await page.waitForFunction(
      () => document.getElementById('plan-card')?.dataset.phase === 'cancelled',
      null,
      { timeout: 8000 },
    );
    await shoot(page, `${prefix}-plan-cancelled-${width}`, {
      requirePlan: true,
      planCancelled: true,
    });
  } catch (error) {
    console.error('G4_VISUAL_ERROR run', scheme, width, String(error?.stack || error));
    throw error;
  } finally {
    if (errors.length) problems.push(`run ${scheme} ${width}: pageerror ${errors[0]}`);
    await page.close();
    await server.close();
  }
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const rootDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-g4-visual-')));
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
        await onboardingShots(browser, rootDir, scheme, width, mock.url);
        await settingsShots(browser, rootDir, scheme, width, mock.url);
        await cwdShots(browser, rootDir, scheme, width);
        await runShots(browser, rootDir, scheme, width);
      }
    }
  } finally {
    await browser.close();
    await closeServer(mock.server);
    fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
  if (problems.length) {
    console.error('G4 视觉审计问题：');
    for (const item of problems) console.error(' -', item);
    process.exitCode = 1;
  } else {
    console.log('G4 视觉截图完成：light/dark × 1440/1280/960/390，审计无问题。');
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
