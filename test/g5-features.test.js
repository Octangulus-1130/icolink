import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfigStore } from '../src/config.js';
import { sanitizePlannerApiConfig } from '../src/planner/api.js';

function tempDir(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'icolink-g5-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

test('G5.1 引导完成标记与规划模型预设配置持久化：只接受严格布尔、预设默认地址、旧配置兼容', (t) => {
  const dir = tempDir(t);
  const config = new ConfigStore(
    path.join(dir, 'config.json'),
    path.join(dir, 'capabilities.json'),
    path.join(dir, 'mcp-clients.json'),
  );
  // 默认首次引导未完成；简单直跑默认开启
  assert.equal(config.settings.onboarding.plannerDone, false);
  assert.equal(config.settings.simpleAutoRun, true);
  // 只有严格 true 才视为完成，字符串/数字不误判
  config.updateSettings({ onboarding: { plannerDone: 'yes' } });
  assert.equal(config.settings.onboarding.plannerDone, false);
  config.updateSettings({ onboarding: { plannerDone: true } });
  assert.equal(config.settings.onboarding.plannerDone, true);
  config.updateSettings({ onboarding: { plannerDone: false } });
  assert.equal(config.settings.onboarding.plannerDone, false);

  // DeepSeek/OpenAI 预设 baseUrl 留空时后端解析为官方默认地址，自定义留空保持空
  assert.equal(
    sanitizePlannerApiConfig({ provider: 'deepseek', baseUrl: '' }).baseUrl,
    'https://api.deepseek.com/v1',
  );
  assert.equal(
    sanitizePlannerApiConfig({ provider: 'openai', baseUrl: '' }).baseUrl,
    'https://api.openai.com/v1',
  );
  assert.equal(sanitizePlannerApiConfig({ provider: 'custom', baseUrl: '' }).baseUrl, '');
  // 设置里的 api 结构永远不含密钥
  config.updateSettings({
    planner: {
      llm: {
        enabled: 'auto',
        source: 'api',
        api: { provider: 'openai', baseUrl: '', model: 'gpt-4o-mini', timeoutMs: 30000, apiKey: 'sk-leak' },
      },
    },
  });
  const api = config.settings.planner.llm.api;
  assert.equal(api.provider, 'openai');
  assert.equal(api.model, 'gpt-4o-mini');
  assert.equal(JSON.stringify(api).includes('sk-leak'), false, '设置结构不保存/不回显密钥');
  assert.equal(JSON.stringify(config.settings).includes('sk-leak'), false);

  // 旧用户配置缺少 onboarding 字段时按未完成处理，但已有 API/本机配置可兼容保留
  const oldFile = path.join(dir, 'config-old.json');
  fs.writeFileSync(
    oldFile,
    JSON.stringify({
      settings: {
        planner: {
          llm: { enabled: 'auto', source: 'api', api: { provider: 'deepseek', model: 'deepseek-chat' } },
        },
      },
    }),
    'utf8',
  );
  const old = new ConfigStore(oldFile, path.join(dir, 'cap-old.json'), path.join(dir, 'mcp-old.json'));
  assert.equal(old.settings.onboarding.plannerDone, false);
  assert.equal(old.settings.planner.llm.source, 'api');
  assert.equal(old.settings.planner.llm.api.provider, 'deepseek');
});
