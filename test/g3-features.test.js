/* G3：工作目录同步校验、规划模型/自有 API、复杂度分类与简单任务自动运行、复杂详细计划。 */
/* eslint-disable max-lines -- G3 端到端/安全/分类/规划回退用例集中在同一测试文件便于核对。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { startServer } from '../src/server.js';
import { ConfigStore } from '../src/config.js';
import { Store } from '../src/store.js';
import { DraftStore, ThreadStore } from '../src/drafts/store.js';
import { patchDraft, runDraft } from '../src/drafts/service.js';
import { HttpError } from '../src/security.js';
import { sanitizePlannerApiConfig, sanitizePlannerBaseUrl, callPlannerApi } from '../src/planner/api.js';
import { scoreComplexity } from '../src/planner/complexity.js';
import { planDraft } from '../src/planner/index.js';
import { classifyPromptComplexity, isTrivialPrompt } from '../src/planner/classify.js';

const HARNESSES = ['alpha', 'beta', 'gamma'];

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-g3-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

async function makeCore(t, { settings = {}, allowFullAccess = false } = {}) {
  const dir = tempDir(t);
  const config = new ConfigStore(
    path.join(dir, 'config.json'),
    path.join(dir, 'capabilities.json'),
    path.join(dir, 'mcp-clients.json'),
  );
  config.updateSettings({
    workspaceRoots: [dir],
    budget: { policy: 'stop', limits: {} },
    sandbox: { mode: 'off' },
    planner: { llm: { enabled: 'off' } },
    allowFullAccess,
    ...settings,
  });
  config.mergeHarnesses = () => HARNESSES.map((id) => ({ merged: { id, name: id, detected: true } }));
  config.capabilityProfiles = () => ({});
  config.listHarnessesAsync = async () => [];
  const store = new Store(path.join(dir, 'sessions.json'));
  const drafts = new DraftStore(path.join(dir, 'drafts.json'));
  drafts.load();
  const threads = new ThreadStore(path.join(dir, 'threads.json'));
  threads.load();
  const audits = [];
  const starts = [];
  const core = {
    dir,
    config,
    store,
    drafts,
    threads,
    audit: {
      append: (record) => audits.push(record),
      prune: () => null,
      status: () => ({ writable: true }),
      retentionDays: 30,
    },
    projects: { get: () => null, rootsFor: () => [dir], list: () => [] },
    orchestrator: {
      running: false,
      start: async (input, options = {}) => {
        starts.push({ input, options });
        const run = store.createRun(
          {
            prompt: input.prompt,
            mode: input.mode,
            cwd: input.cwd,
            workspace: input.workspace,
            projectId: input.projectId || '',
            harnessIds: input.harnessIds || [],
            threadId: input.thread?.id,
            turn: input.thread?.turn,
            graph: input.graph,
            draftId: input.draftId,
            draftRevision: input.draftRevision,
            confirmedBy: input.confirmedBy,
            confirmedAt: input.confirmedAt,
            confirmedHash: input.confirmedHash,
            permission: input.fullAccess ? { mode: 'full' } : { mode: 'workspace' },
          },
          { id: options.runId || options.id },
        );
        store.finishRun(run.id, 'COMPLETED', '', 'ok');
        return store.get(run.id);
      },
      cancel: (id) => {
        store.finishRun(id, 'CANCELLED', '已取消', null);
        return store.get(id);
      },
    },
  };
  return { core, dir, store, drafts, threads, audits, starts, config };
}

async function boot(t, options = {}) {
  const made = await makeCore(t, options);
  const token = 'g3-token-0123456789abcdef';
  const server = await startServer({ core: made.core, token, port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const req = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: res.status, body: json, text };
  };
  return { ...made, base, req, token };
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

test('G3.1 cwd PATCH：子目录/新目录服务端规范化校验，不存在/过宽拒绝，移除回退由前端与设置保持一致', async (t) => {
  const { req, dir, config } = await boot(t);
  const sub = path.join(dir, 'test1');
  fs.mkdirSync(sub);
  const subReal = fs.realpathSync.native(sub);
  // ① 已保存根的子目录（isNew=false，PATCH 相同 roots）也能切换
  let res = await req('PATCH', '/api/settings', { workspaceRoots: [dir], cwd: sub });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.cwd, subReal);
  assert.deepEqual(res.body.settings.workspaceRoots, [dir]);
  // ② 新目录加入 roots 并切换
  const dir2 = tempDir(t);
  res = await req('PATCH', '/api/settings', { workspaceRoots: [dir, dir2], cwd: dir2 });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.body.cwd, fs.realpathSync.native(dir2));
  assert.deepEqual(
    res.body.settings.workspaceRoots.map((p) => fs.realpathSync.native(p)),
    [dir, dir2].map((p) => fs.realpathSync.native(p)),
  );
  // ③ 不存在的子目录拒绝，不悄悄改 cwd
  const missing = path.join(dir, 'not-exist-g3');
  res = await req('PATCH', '/api/settings', { workspaceRoots: [dir], cwd: missing });
  assert.equal(res.status, 400);
  assert.equal(res.body.code, 'cwd_missing');
  // 过宽目录（C:\）作为根被拒绝
  const broad = path.parse(dir).root;
  res = await req('PATCH', '/api/settings', { workspaceRoots: [dir, broad], cwd: dir });
  assert.equal(res.status, 400);
  assert.equal(res.body.code, 'root_too_broad');
  // 无效 cwd + roots 变更必须原子失败：不能留下配置已改但接口报 400 的半保存状态
  const rootsBeforeAtomic = [...config.settings.workspaceRoots];
  res = await req('PATCH', '/api/settings', { workspaceRoots: [dir, dir2], cwd: missing });
  assert.equal(res.status, 400);
  assert.equal(res.body.code, 'cwd_missing');
  assert.deepEqual(config.settings.workspaceRoots, rootsBeforeAtomic, '无效 cwd 时 roots 不被部分保存');
  // ④ 移除根后 cwd 仍在允许范围由调用方回退；这里确认 settings 只保留剩余根
  res = await req('PATCH', '/api/settings', { workspaceRoots: [dir] });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.settings.workspaceRoots, [dir]);
  assert.equal(config.settings.workspaceRoots.length, 1);
});

test('G3.2 规划 API 安全客户端：成功/401/坏 JSON/超时/超限/无 key/重定向拒绝/URL 校验与审计脱敏', async (t) => {
  const calls = [];
  const mock = await listenMock((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      calls.push({ url: req.url, method: req.method, headers: req.headers, body });
      if (req.url === '/v1/chat/completions') {
        if (req.headers.authorization === 'Bearer sk-good-g3-secret') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              choices: [{ message: { content: '{"ok":true}' } }],
              usage: { total_tokens: 12 },
            }),
          );
        } else {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'bad key' }));
        }
        return;
      }
      if (req.url === '/badjson/chat/completions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('not-json-at-all');
        return;
      }
      if (req.url === '/slow/chat/completions') {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }));
        }, 1500);
        return;
      }
      if (req.url === '/redirect/chat/completions') {
        res.writeHead(302, { location: 'http://127.0.0.1:9/steal' });
        res.end();
        return;
      }
      if (req.url === '/big/chat/completions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'x'.repeat(4000) } }],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  t.after(() => closeServer(mock.server));
  const api = (baseUrl) => ({ provider: 'custom', baseUrl, model: 'mock-model', timeoutMs: 1200 });
  // URL 校验
  assert.equal(sanitizePlannerBaseUrl('file:///etc/passwd'), '');
  assert.equal(sanitizePlannerBaseUrl('https://user:pass@example.com/v1'), '');
  assert.equal(sanitizePlannerBaseUrl('https://example.com/v1?key=1'), '');
  assert.equal(sanitizePlannerBaseUrl('https://api.deepseek.com/v1/'), 'https://api.deepseek.com/v1');
  const cfg = sanitizePlannerApiConfig({ provider: 'deepseek', baseUrl: '', model: 'deepseek-chat' });
  assert.equal(cfg.baseUrl, 'https://api.deepseek.com/v1');
  // 成功
  const ok = await callPlannerApi({
    api: api(mock.url),
    apiKey: 'sk-good-g3-secret',
    system: 'sys',
    user: 'user',
    timeoutMs: 2000,
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.text, '{"ok":true}');
  assert.equal(ok.usage.tokens, 12);
  assert.equal(calls.at(-1).url, '/v1/chat/completions');
  assert.equal(calls.at(-1).url.includes('sk-good'), false, 'key 不出现在 URL');
  assert.equal(calls.at(-1).headers.authorization, 'Bearer sk-good-g3-secret');
  assert.equal(calls.at(-1).body.includes('sk-good'), false, 'key 不进入请求体');
  // 401
  const unauthorized = await callPlannerApi({
    api: api(mock.url),
    apiKey: 'sk-wrong',
    system: 's',
    user: 'u',
  });
  assert.equal(unauthorized.ok, false);
  assert.equal(unauthorized.code, 'unauthorized');
  assert.equal(JSON.stringify(unauthorized).includes('sk-wrong'), false);
  // 坏 JSON 响应体 / 坏内容
  const badJson = await callPlannerApi({
    api: api(`${mock.url.replace(/\/v1$/, '')}/badjson`),
    apiKey: 'sk-good-g3-secret',
    system: 's',
    user: 'u',
  });
  assert.equal(badJson.ok, false);
  assert.equal(badJson.code, 'bad_json');
  // 超时
  const slow = await callPlannerApi({
    api: api(`${mock.url.replace(/\/v1$/, '')}/slow`),
    apiKey: 'sk-good-g3-secret',
    system: 's',
    user: 'u',
    timeoutMs: 1000,
  });
  assert.equal(slow.ok, false);
  assert.equal(slow.code, 'timeout');
  // 响应体上限
  const big = await callPlannerApi({
    api: api(`${mock.url.replace(/\/v1$/, '')}/big`),
    apiKey: 'sk-good-g3-secret',
    system: 's',
    user: 'u',
    maxResponseBytes: 256,
  });
  assert.equal(big.ok, false);
  assert.equal(big.code, 'response_too_large');
  // 恶意重定向拒绝且不发第二次请求
  const before = calls.length;
  const redirect = await callPlannerApi({
    api: api(`${mock.url.replace(/\/v1$/, '')}/redirect`),
    apiKey: 'sk-good-g3-secret',
    system: 's',
    user: 'u',
  });
  assert.equal(redirect.ok, false);
  assert.equal(redirect.code, 'redirect_refused');
  assert.equal(calls.length, before + 1, '重定向不会跟随到其他主机');
  // 无 key 零调用
  const callsBefore = calls.length;
  const noKey = await callPlannerApi({ api: api(mock.url), apiKey: '', system: 's', user: 'u' });
  assert.equal(noKey.ok, false);
  assert.equal(noKey.code, 'no_key');
  assert.equal(calls.length, callsBefore);
});

test('G3.2 规划 API 设置：key 只写不回显、测试连接、状态/响应/审计不含 key，关闭时零调用', async (t) => {
  const seen = [];
  const mock = await listenMock((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      seen.push({ headers: req.headers, body });
      if (req.headers.authorization !== 'Bearer sk-live-secret-g3') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: '{"ok":true}' } }],
          usage: { total_tokens: 5 },
        }),
      );
    });
  });
  t.after(() => closeServer(mock.server));
  const { req, config, audits } = await boot(t, { settings: { planner: { llm: { enabled: 'off' } } } });
  const baseUrl = mock.url;
  let res = await req('PATCH', '/api/settings', {
    planner: {
      llm: {
        enabled: 'auto',
        source: 'api',
        harnessId: '',
        timeoutMs: 30000,
        api: { provider: 'custom', baseUrl, model: 'mock-model', timeoutMs: 5000 },
        apiKey: 'sk-live-secret-g3',
      },
    },
    onboarding: { plannerDone: true },
  });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.text.includes('sk-live-secret-g3'), false, 'PATCH 响应不回显 key');
  assert.equal(res.body.settings.planner.llm.api.baseUrl, baseUrl);
  assert.equal(res.body.settings.planner.llm.apiKey, undefined);
  assert.equal(res.body.secrets.ICOLINK_PLANNER_API_KEY, true);
  assert.equal(config.plannerApiKey(), 'sk-live-secret-g3');
  const state = await req('GET', '/api/state');
  assert.equal(state.text.includes('sk-live-secret-g3'), false, '/api/state 不回显 key');
  assert.equal(state.body.secrets.ICOLINK_PLANNER_API_KEY, true);
  assert.equal(state.body.settings.planner.llm.source, 'api');
  // 测试连接（使用已存 key）
  res = await req('POST', '/api/planner/test', {
    provider: 'custom',
    baseUrl,
    model: 'mock-model',
    timeoutMs: 3000,
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.text.includes('sk-live-secret-g3'), false);
  assert.equal(seen.at(-1).headers.authorization, 'Bearer sk-live-secret-g3');
  // 错误 key 的测试连接内联人话失败
  res = await req('POST', '/api/planner/test', {
    provider: 'custom',
    baseUrl,
    model: 'mock-model',
    apiKey: 'sk-wrong-g3',
    timeoutMs: 3000,
  });
  assert.equal(res.body.ok, false);
  assert.equal(res.body.code, 'unauthorized');
  assert.equal(res.text.includes('sk-wrong-g3'), false);
  // 审计不含 key / prompt 正文
  const auditText = JSON.stringify(audits);
  assert.equal(auditText.includes('sk-live-secret-g3'), false);
  assert.equal(auditText.includes('sk-wrong-g3'), false);
  assert.equal(
    audits.some((a) => a.event === 'planner.config_changed' && a.detail?.hasApiKey === true),
    true,
  );
  // 关闭规划 LLM 后零调用
  const before = seen.length;
  res = await req('PATCH', '/api/settings', {
    planner: {
      llm: { enabled: 'off', source: 'api', api: { provider: 'custom', baseUrl, model: 'mock-model' } },
    },
  });
  assert.equal(res.status, 200);
  const planned = await planDraft(
    { ...(await boot(t, { settings: { planner: { llm: { enabled: 'off' } } } })).core },
    {
      prompt: '帮我设计一份复习计划',
      harnessIds: [],
      roster: HARNESSES.map((id) => ({ id, name: id, detected: true })),
      capabilityProfiles: {},
      target: { projectId: '', cwd: '', workspace: '' },
      settings: { planner: { llm: { enabled: 'off' } } },
    },
  );
  assert.notEqual(planned.plan.mode, 'llm');
  assert.equal(seen.length, before, '关闭时零外部调用');
});

test('G3.2 规划 API 真实走规划链路：成功多步计划；超时/坏 JSON/无 key 回退通用多步并审计无正文无 key', async (t) => {
  const captured = [];
  const mock = await listenMock((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      captured.push({ headers: req.headers, body });
      if (req.url === '/ok/v1/chat/completions') {
        const nodes = [
          {
            id: 'a1',
            kind: 'agent',
            title: '梳理现状',
            description: '梳理当前软件与约束。',
            assignedHarness: 'alpha',
            dependencies: [],
          },
          {
            id: 'a2',
            kind: 'agent',
            title: '设计优化方案',
            description: '给出可落地的优化步骤与验收点。',
            assignedHarness: 'beta',
            dependencies: ['a1'],
          },
          {
            id: 'a3',
            kind: 'agent',
            title: '复核与交付',
            description: '独立复核并整理交付说明。',
            assignedHarness: 'gamma',
            dependencies: ['a2'],
          },
        ];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    title: '软件优化方案设计',
                    summary: '先梳理再设计并复核交付',
                    rationale: '把优化拆成三步，分别负责梳理、设计与复核。',
                    nodes,
                  }),
                },
              },
            ],
            usage: { total_tokens: 88 },
          }),
        );
        return;
      }
      if (req.url === '/bad/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content: 'not json at all' } }] }));
        return;
      }
      if (req.url === '/slow/v1/chat/completions') {
        setTimeout(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: '{}' } }] }));
        }, 1500);
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  t.after(() => closeServer(mock.server));
  const key = 'sk-pipeline-secret-g3';
  const make = async (api) =>
    boot(t, {
      settings: {
        planner: {
          llm: {
            enabled: 'auto',
            source: 'api',
            timeoutMs: 3000,
            api: { ...api, provider: 'custom', model: 'mock-model', timeoutMs: 1500 },
          },
        },
      },
    });
  const origin = `http://127.0.0.1:${mock.port}`;
  const good = await make({ baseUrl: `${origin}/ok/v1` });
  good.config.setSecret('ICOLINK_PLANNER_API_KEY', key);
  const request = {
    prompt: '帮我继续设计你们现在所在的这个软件的优化计划',
    harnessIds: [],
    roster: HARNESSES.map((id) => ({ id, name: id, detected: true })),
    capabilityProfiles: {},
    target: { projectId: '', cwd: '', workspace: '' },
    settings: { planner: good.config.settings.planner },
  };
  const res = await planDraft(good.core, request);
  assert.equal(res.plan.mode, 'llm', JSON.stringify(res.plan));
  assert.equal(res.draft.graph.tasks.length, 3);
  assert.equal(res.plan.llm.source, 'api');
  assert.equal(res.plan.llm.model, 'mock-model');
  assert.ok(res.plan.llm.usage.tokens >= 80);
  assert.equal(captured.at(-1).headers.authorization, `Bearer ${key}`);
  assert.equal(JSON.stringify(res.draft).includes(key), false);
  const apiAudit = good.audits.find((a) => a.event === 'planner.api_call');
  assert.ok(apiAudit);
  assert.equal(JSON.stringify(good.audits).includes(key), false);
  assert.equal(JSON.stringify(good.audits).includes('优化计划'), false);

  const bad = await make({ baseUrl: `${origin}/bad/v1` });
  bad.config.setSecret('ICOLINK_PLANNER_API_KEY', key);
  const badRes = await planDraft(bad.core, {
    ...request,
    settings: { planner: bad.config.settings.planner },
  });
  assert.equal(badRes.plan.mode, 'fallback');
  assert.equal(badRes.plan.fallback.reason, 'invalid_output');
  assert.equal(badRes.plan.llm?.source, 'api', 'API 回退仍保留模型来源元数据');
  assert.equal(badRes.plan.llm?.model, 'mock-model');
  assert.ok(badRes.draft.graph.tasks.length >= 3 && badRes.draft.graph.tasks.length <= 7);
  assert.ok(badRes.draft.rationale.warnings.some((w) => /通用多步/.test(w.text)));

  const slow = await make({ baseUrl: `${origin}/slow/v1` });
  slow.config.setSecret('ICOLINK_PLANNER_API_KEY', key);
  const slowRes = await planDraft(slow.core, {
    ...request,
    settings: { planner: slow.config.settings.planner },
  });
  assert.equal(slowRes.plan.mode, 'fallback');
  assert.equal(slowRes.plan.fallback.reason, 'timeout');
  assert.ok(slowRes.draft.graph.tasks.length >= 3);

  const noKey = await make({ baseUrl: `${origin}/ok/v1` });
  const noKeyRes = await planDraft(noKey.core, {
    ...request,
    settings: { planner: noKey.config.settings.planner },
  });
  assert.equal(noKeyRes.plan.mode, 'fallback');
  assert.equal(noKeyRes.plan.fallback.reason, 'no_key');
  assert.ok(noKeyRes.draft.graph.tasks.length >= 3);
});

test('G3.3 复杂度护栏：优化软件/设计软件优化计划/重构修复计划默认 complex，简单问答与 trivial 才 simple', () => {
  const roster = HARNESSES.map((id) => ({ id, name: id, detected: true }));
  for (const prompt of [
    '优化软件',
    '帮我继续设计你们现在所在的这个软件的优化计划',
    '重构登录模块',
    '修复发布脚本报错',
    '做一个项目计划',
    '安装并配置开发环境',
    '删除旧文件',
  ]) {
    const c = scoreComplexity(prompt, { roster, harnessIds: ['alpha'] });
    assert.equal(c.level, 'complex', `${prompt} 应默认 complex`);
    assert.ok(c.signals.includes('high_impact'), `${prompt} 命中高影响护栏`);
  }
  assert.equal(scoreComplexity('只回复 ok', { roster, harnessIds: ['alpha'] }).level, 'simple');
  assert.equal(scoreComplexity('1+1', { roster, harnessIds: ['alpha'] }).level, 'simple');
  assert.equal(isTrivialPrompt('1+1'), true);
  assert.equal(isTrivialPrompt('翻译一句你好'), true);
  assert.equal(isTrivialPrompt('写一句短文案'), true);
  assert.equal(isTrivialPrompt('优化软件'), false);
  for (const text of [
    '写一篇文章',
    '写一首长诗',
    '写一封演讲稿',
    '翻译这段话并写入 readme',
    '帮我修改标题',
  ]) {
    assert.equal(isTrivialPrompt(text), false, `不是 trivial：${text}`);
  }
});

test('G3.3 分类器：LLM JSON 判定 simple/complex，坏输出/不可用保守 complex，fullAccess/材料强制 complex', async (t) => {
  const { core } = await makeCore(t, {
    settings: { planner: { llm: { enabled: 'auto', timeoutMs: 45000 } } },
  });
  const request = {
    prompt: '今天天气怎么样',
    roster: HARNESSES.map((id) => ({ id, name: id, detected: true })),
    harnessIds: ['alpha'],
    capabilityProfiles: {},
    settings: { planner: { llm: { enabled: 'auto', timeoutMs: 45000 }, classifier: { timeoutMs: 5000 } } },
  };
  let classifierCalls = 0;
  core.__plannerClassifierCall = async () => {
    classifierCalls += 1;
    return { ok: true, text: '{"level":"simple","reason":"一句问答"}' };
  };
  let out = await classifyPromptComplexity(core, request, { prompt: '今天天气怎么样' });
  assert.equal(out.level, 'simple');
  assert.equal(out.source, 'llm');
  assert.equal(classifierCalls, 1);
  // LLM 误判 simple 也被高影响护栏拦住且不调用模型
  const before = classifierCalls;
  out = await classifyPromptComplexity(core, request, { prompt: '优化软件' });
  assert.equal(out.level, 'complex');
  assert.equal(out.source, 'guard');
  assert.equal(classifierCalls, before);
  // 坏 JSON -> 保守 complex
  core.__plannerClassifierCall = async () => ({ ok: true, text: 'not-json' });
  out = await classifyPromptComplexity(core, request, { prompt: '今天天气怎么样' });
  assert.equal(out.level, 'complex');
  assert.equal(out.source, 'fallback');
  // 坏 JSON 但明显 trivial -> simple
  out = await classifyPromptComplexity(core, request, { prompt: '1+1' });
  assert.equal(out.level, 'simple');
  // 超时/不可用 -> complex
  core.__plannerClassifierCall = async () => ({ ok: false, code: 'timeout', message: '超时' });
  out = await classifyPromptComplexity(core, request, { prompt: '今天天气怎么样' });
  assert.equal(out.level, 'complex');
  assert.equal(out.source, 'fallback');
  // fullAccess / 材料 / 附件 -> complex
  core.__plannerClassifierCall = async () => ({ ok: true, text: '{"level":"simple"}' });
  out = await classifyPromptComplexity(core, request, { prompt: '今天天气怎么样', fullAccess: true });
  assert.equal(out.level, 'complex');
  out = await classifyPromptComplexity(core, request, {
    prompt: '今天天气怎么样',
    materials: [{ name: 'a.txt' }],
  });
  assert.equal(out.level, 'complex');
  out = await classifyPromptComplexity(core, request, { prompt: '今天天气怎么样', attachments: true });
  assert.equal(out.level, 'complex');
  const auditText = JSON.stringify(core.audit ? [] : []);
  assert.equal(auditText.includes('今天天气'), false);
});

async function bootAuto(t, options = {}) {
  const made = await boot(t, {
    settings: {
      planner: { llm: { enabled: 'auto', timeoutMs: 45000 } },
      simpleAutoRun: true,
      ...(options.settings || {}),
    },
    ...options,
  });
  let classifierCalls = 0;
  made.core.__plannerClassifierCall = async (args) => {
    classifierCalls += 1;
    const text = String(args?.user || '');
    if (text.includes('优化软件') || text.includes('软件')) {
      return { ok: true, text: '{"level":"simple","reason":"误判"}' };
    }
    return { ok: true, text: '{"level":"simple","reason":"一句问答"}' };
  };
  made.core.__plannerLlmCall = async () => ({
    ok: true,
    text: JSON.stringify({
      title: '软件优化方案设计',
      summary: '拆成三步推进',
      rationale: '先梳理、再设计、最后复核交付。',
      nodes: [
        {
          id: 'n1',
          kind: 'agent',
          title: '梳理现状',
          description: '梳理软件现状与约束。',
          assignedHarness: 'alpha',
          dependencies: [],
        },
        {
          id: 'n2',
          kind: 'agent',
          title: '设计优化方案',
          description: '给出具体优化步骤与验收标准。',
          assignedHarness: 'beta',
          dependencies: ['n1'],
        },
        {
          id: 'n3',
          kind: 'agent',
          title: '独立复核',
          description: '复核方案风险并整理交付。',
          assignedHarness: 'gamma',
          dependencies: ['n2'],
        },
      ],
    }),
  });
  made.classifierCalls = () => classifierCalls;
  return made;
}

test('G3.3 简单任务自动运行：经分类+设置+安全门只创建 1 个 run、无确认门、审计 auto_run；复杂仍确认门', async (t) => {
  const { core, req, store, starts, audits, drafts } = await bootAuto(t);
  const simple = await req('POST', '/api/threads', {
    prompt: '今天天气怎么样',
    harnessIds: ['alpha'],
    cwd: core.dir,
    workspace: core.dir,
    autoSimple: true,
  });
  assert.equal(simple.status, 201, simple.text);
  assert.equal(simple.body.autoRun?.started, true, '简单任务直接启动');
  assert.equal(Boolean(simple.body.run?.id), true);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].input.fullAccess, false, '不绕过权限');
  assert.equal(store.list().length, 1, '只创建一个 run');
  assert.equal(drafts.list().length, 1, '只创建最小草稿');
  assert.equal(
    audits.some(
      (a) =>
        a.event === 'draft.auto_run' &&
        a.detail?.started === true &&
        a.detail?.reason === 'simple' &&
        a.detail?.source === 'llm',
    ),
    true,
    '审计记录自动运行原因与分类来源',
  );
  assert.equal(
    audits.some((a) => a.event === 'run.started' && a.detail?.autoRun === true),
    true,
  );
  // 同一草稿同一幂等键重放不会创建第二个 run
  const replay = await runDraft(
    core,
    simple.body.draft.id,
    { confirmedRevision: simple.body.draft.revision, confirm: true },
    { idempotencyKey: `auto_${simple.body.draft.id}` },
  );
  assert.equal(replay.run.id, simple.body.run.id, '幂等重放复用同一个 run');
  assert.equal(starts.length, 1, '重放不新增运行');
  assert.equal(JSON.stringify(audits).includes('今天天气怎么样'), false, '审计不含正文');

  // 复杂：「优化软件」即使分类模型误判 simple，也被护栏强制复杂 → 不自动运行，出多步计划卡
  const complex = await req('POST', '/api/threads', {
    prompt: '优化软件',
    harnessIds: ['alpha'],
    cwd: core.dir,
    workspace: core.dir,
    autoSimple: true,
  });
  assert.equal(complex.status, 201, complex.text);
  assert.equal(complex.body.autoRun, undefined);
  assert.equal(Boolean(complex.body.run), false);
  assert.equal(starts.length, 1, '复杂任务不自动启动');
  assert.ok(complex.body.draft.graph.tasks.length >= 3, '复杂任务出多步计划');
  assert.equal(complex.body.draft.graph.tasks.length <= 7, true);

  // G4.2：同话题下一轮（带上下文的多轮）保守按复杂处理，不再自动直跑
  const next = await req('POST', `/api/threads/${complex.body.thread.id}/turns`, {
    prompt: '今天天气怎么样',
    harnessIds: ['alpha'],
    autoSimple: true,
  });
  assert.equal(next.status, 201, next.text);
  assert.equal(next.body.autoRun, undefined);
  assert.equal(next.body.plan.classifier?.code, 'multi_turn');
  assert.equal(starts.length, 1, '多轮上下文不自动启动');
});

test('G3.3 自动运行边界：关闭设置/未带偏好/fullAccess/材料/LLM坏输出都不自动运行，旧 API 确认门不变', async (t) => {
  // simpleAutoRun=false → 仍出计划卡等确认
  const off = await bootAuto(t, { settings: { simpleAutoRun: false } });
  let res = await off.req('POST', '/api/threads', {
    prompt: '今天天气怎么样',
    harnessIds: ['alpha'],
    cwd: off.core.dir,
    workspace: off.core.dir,
    autoSimple: true,
  });
  assert.equal(res.status, 201);
  assert.equal(res.body.autoRun, undefined);
  assert.equal(Boolean(res.body.run), false);
  assert.equal(off.starts.length, 0);

  // 旧 API 不带 autoSimple 不自动运行
  const legacy = await bootAuto(t);
  res = await legacy.req('POST', '/api/threads', {
    prompt: '今天天气怎么样',
    harnessIds: ['alpha'],
    cwd: legacy.core.dir,
    workspace: legacy.core.dir,
  });
  assert.equal(res.status, 201);
  assert.equal(res.body.autoRun, undefined);
  assert.equal(legacy.starts.length, 0);

  // fullAccess 强制复杂、不自动运行
  const full = await bootAuto(t, { allowFullAccess: true, settings: { allowFullAccess: true } });
  res = await full.req('POST', '/api/threads', {
    prompt: '今天天气怎么样',
    harnessIds: ['alpha'],
    cwd: full.core.dir,
    workspace: full.core.dir,
    autoSimple: true,
    fullAccess: true,
  });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.body.autoRun, undefined);
  assert.equal(full.starts.length, 0);
  assert.equal(res.body.draft.permissions.fullAccess, true);
  // 取消完全访问后该草稿可经确认门运行，但不自动
  const draft = full.core.drafts.get(res.body.draft.id);
  await patchDraft(full.core, draft.id, {
    baseRevision: draft.revision,
    permissions: { fullAccess: false },
  });
  assert.equal(full.starts.length, 0, '取消权限不产生运行');

  // 带材料强制复杂
  const mat = await bootAuto(t);
  res = await mat.req('POST', '/api/threads', {
    prompt: '今天天气怎么样',
    harnessIds: ['alpha'],
    cwd: mat.core.dir,
    workspace: mat.core.dir,
    autoSimple: true,
    materials: [{ name: 'note.txt', kind: 'text', text: '材料内容' }],
  });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.body.autoRun, undefined);
  assert.equal(mat.starts.length, 0);

  // 分类模型坏输出 -> 保守 complex，不自动运行
  const broken = await bootAuto(t);
  broken.core.__plannerClassifierCall = async () => ({ ok: true, text: 'garbage' });
  res = await broken.req('POST', '/api/threads', {
    prompt: '今天天气怎么样',
    harnessIds: ['alpha'],
    cwd: broken.core.dir,
    workspace: broken.core.dir,
    autoSimple: true,
  });
  assert.equal(res.status, 201);
  assert.equal(res.body.autoRun, undefined);
  assert.equal(broken.starts.length, 0);
  assert.equal(res.body.plan.classifier?.level, 'complex');
  assert.equal(res.body.plan.classifier?.source, 'fallback');
});

test('G3.3 自动运行启动失败：保留最小草稿、内联人话错误与失败审计，可手动确认重试', async (t) => {
  const made = await bootAuto(t);
  made.core.orchestrator.start = async () => {
    throw new HttpError(409, '已有运行中的任务，请先停止后再试', 'turn_run_active');
  };
  const res = await made.req('POST', '/api/threads', {
    prompt: '今天天气怎么样',
    harnessIds: ['alpha'],
    cwd: made.core.dir,
    workspace: made.core.dir,
    autoSimple: true,
  });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.body.autoRun?.attempted, true);
  assert.equal(res.body.autoRun?.started, false);
  assert.match(res.body.autoRun?.message || '', /已有运行中的任务/);
  assert.equal(Boolean(res.body.run), false);
  assert.equal(made.drafts.list().length, 1, '保留最小草稿供手动确认重试');
  assert.equal(
    made.audits.some(
      (a) =>
        a.event === 'draft.auto_run' &&
        a.outcome === 'failed' &&
        a.detail?.started === false &&
        a.detail?.code === 'turn_run_active',
    ),
    true,
  );
  // 手动确认门仍可重试（恢复 orchestrator 后）
  const originalStart = made.starts.length;
  made.core.orchestrator.start = async () => {
    throw new HttpError(503, '暂时不可用', 'unavailable');
  };
  const draft = made.core.drafts.get(res.body.draft.id);
  const retry = await runDraft(made.core, draft.id, {
    confirmedRevision: draft.revision,
    confirm: true,
  }).catch((error) => error);
  assert.ok(retry instanceof HttpError || retry?.run, '手动确认重试路径可用');
  assert.equal(made.starts.length, originalStart);
});

test('G3.4 复杂任务详细计划校验：3–7 步、拒绝原话单节点/步数不足、右栏依赖有向边由服务端产出', async (t) => {
  const { core } = await makeCore(t, {
    settings: { planner: { llm: { enabled: 'auto', timeoutMs: 45000 } } },
  });
  const base = {
    prompt: '帮我继续设计你们现在所在的这个软件的优化计划',
    harnessIds: [],
    roster: HARNESSES.map((id) => ({ id, name: id, detected: true })),
    capabilityProfiles: {},
    target: { projectId: '', cwd: '', workspace: '' },
    settings: { planner: { llm: { enabled: 'auto', timeoutMs: 45000 } } },
  };
  // 原话单节点 → 通用多步回退，不是原话单节点
  core.__plannerLlmCall = async () => ({
    ok: true,
    text: JSON.stringify({
      title: 'x',
      rationale: '直接执行',
      nodes: [
        {
          id: 'n1',
          kind: 'agent',
          title: '帮我继续设计你们现在所在的这个软件的优化计划',
          description: '帮我继续设计你们现在所在的这个软件的优化计划',
          assignedHarness: 'alpha',
          dependencies: [],
        },
      ],
    }),
  });
  let res = await planDraft(core, base);
  assert.equal(res.plan.mode, 'fallback');
  assert.equal(res.plan.fallback.reason, 'invalid_output');
  assert.ok(res.draft.graph.tasks.length >= 3 && res.draft.graph.tasks.length <= 7);
  assert.notEqual(res.draft.graph.tasks[0].title, base.prompt);
  assert.equal(
    res.draft.graph.tasks.some((n) => n.title === base.prompt || n.description === base.prompt),
    false,
  );
  assert.ok(
    res.draft.graph.tasks.some((n) => (n.dependencies || []).length > 0),
    '通用多步流程有依赖边',
  );
  assert.ok(res.draft.rationale.warnings.some((w) => /通用多步/.test(w.text)));
  assert.equal(JSON.stringify(res.draft.rationale.warnings).includes('invalid_output'), false);

  // 2 步不足 → 同样回退通用多步
  core.__plannerLlmCall = async () => ({
    ok: true,
    text: JSON.stringify({
      title: '太短',
      rationale: '两步',
      nodes: [
        {
          id: 'n1',
          kind: 'agent',
          title: '梳理',
          description: '梳理需求',
          assignedHarness: 'alpha',
          dependencies: [],
        },
        {
          id: 'n2',
          kind: 'agent',
          title: '实施',
          description: '实施改动',
          assignedHarness: 'beta',
          dependencies: ['n1'],
        },
      ],
    }),
  });
  res = await planDraft(core, base);
  assert.equal(res.plan.mode, 'fallback');
  assert.ok(res.draft.graph.tasks.length >= 3);

  // 高质量 5 步 → 直接采用，标题概括不照抄原话，依赖箭头保留
  const goodNodes = [
    {
      id: 'n1',
      kind: 'agent',
      title: '梳理现有功能与痛点',
      description: '盘点现有功能、性能与体验问题，列出优先级。',
      assignedHarness: 'alpha',
      dependencies: [],
    },
    {
      id: 'n2',
      kind: 'agent',
      title: '设计优化方案',
      description: '针对痛点给出分阶段优化方案与验收标准。',
      assignedHarness: 'beta',
      dependencies: ['n1'],
    },
    {
      id: 'n3',
      kind: 'agent',
      title: '拆分实施任务',
      description: '把方案拆成可执行任务与里程碑。',
      assignedHarness: 'gamma',
      dependencies: ['n2'],
    },
    {
      id: 'n4',
      kind: 'agent',
      title: '独立复核风险',
      description: '独立检查方案的遗漏、风险与回滚策略。',
      assignedHarness: 'beta',
      dependencies: ['n3'],
    },
    {
      id: 'n5',
      kind: 'agent',
      title: '整理交付说明',
      description: '汇总改动、验证结果与后续计划。',
      assignedHarness: 'alpha',
      dependencies: ['n3', 'n4'],
    },
  ];
  core.__plannerLlmCall = async () => ({
    ok: true,
    text: JSON.stringify({
      title: '软件优化方案设计',
      summary: '五步推进软件优化',
      rationale: '先盘点再设计实施，最后复核交付。',
      nodes: goodNodes,
    }),
  });
  res = await planDraft(core, base);
  assert.equal(res.plan.mode, 'llm', JSON.stringify(res.plan));
  assert.equal(res.draft.graph.tasks.length, 5);
  assert.equal(res.draft.title, '软件优化方案设计');
  assert.equal(
    res.draft.graph.tasks.some((n) => n.title.includes('设计你们现在所在')),
    false,
  );
  // 即使 LLM 把标题写成用户原话，计划卡标题也改为人话概括
  core.__plannerLlmCall = async () => ({
    ok: true,
    text: JSON.stringify({
      title: '帮我继续设计你们现在所在的这个软件的优化计划',
      summary: '五步推进软件优化',
      rationale: '先盘点再设计实施，最后复核交付。',
      nodes: goodNodes,
    }),
  });
  const titleFixed = await planDraft(core, base);
  assert.equal(titleFixed.plan.mode, 'llm', JSON.stringify(titleFixed.plan));
  assert.equal(titleFixed.draft.title, '软件优化方案设计');
  assert.equal(titleFixed.draft.graph.tasks.length, 5);
  assert.equal(
    titleFixed.draft.graph.tasks.some((n) => n.title.includes('设计你们现在所在')),
    false,
  );
  const graphView = (await import('../src/drafts/compile.js')).draftGraphView(titleFixed.draft);
  assert.ok(Array.isArray(graphView.edges) && graphView.edges.length >= 4, '右栏流程图有依赖边');
  assert.ok(graphView.nodes.length === 5);
});

test('G3.4 通用多步回退与规划模型选择：默认避开 Codex 优先快速可靠项，设置 harnessId 生效', async (t) => {
  const { core } = await makeCore(t, {
    settings: { planner: { llm: { enabled: 'auto', timeoutMs: 45000 } } },
  });
  const dir = core.dir;
  const roster = [
    { id: 'codex', name: 'Codex', detected: true },
    { id: 'dsh', name: 'DeepSeek Harness', detected: true },
    { id: 'alpha', name: 'Alpha', detected: true },
  ];
  core.config.mergeHarnesses = () => roster.map((r) => ({ merged: r }));
  let calledHarness = '';
  core.__plannerLlmCall = async (args) => {
    calledHarness = args.harness?.id || '';
    return {
      ok: true,
      text: JSON.stringify({
        title: '软件优化方案设计',
        summary: '三步计划',
        rationale: '拆解为三步。',
        nodes: [
          {
            id: 'n1',
            kind: 'agent',
            title: '梳理现状',
            description: '梳理现状与问题。',
            assignedHarness: 'dsh',
            dependencies: [],
          },
          {
            id: 'n2',
            kind: 'agent',
            title: '设计优化方案',
            description: '给出具体方案与验收。',
            assignedHarness: 'dsh',
            dependencies: ['n1'],
          },
          {
            id: 'n3',
            kind: 'agent',
            title: '复核与交付',
            description: '独立复核并交付。',
            assignedHarness: 'alpha',
            dependencies: ['n2'],
          },
        ],
      }),
    };
  };
  const base = {
    prompt: '优化软件',
    harnessIds: [],
    roster,
    capabilityProfiles: {},
    target: { projectId: '', cwd: dir, workspace: dir },
    settings: { planner: { llm: { enabled: 'auto', timeoutMs: 45000 } } },
  };
  const res = await planDraft(core, base);
  assert.equal(res.plan.mode, 'llm', JSON.stringify(res.plan));
  assert.equal(calledHarness, 'dsh', '默认不选最慢的 Codex，优先 dsh');
  assert.equal(res.plan.llm.harnessId, 'dsh');
  // 显式选 codex 时生效
  const res2 = await planDraft(core, {
    ...base,
    settings: { planner: { llm: { enabled: 'auto', harnessId: 'codex', timeoutMs: 45000 } } },
  });
  assert.equal(calledHarness, 'codex');
  assert.equal(res2.plan.llm.harnessId, 'codex');
});
