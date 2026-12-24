/* 配置层的回归测试：只管「写进去的值会不会真生效」。
 *
 * 这几条对应的是曾经真实发生过的故障——模型名填了不生效、接口地址存成
 * 永远跑不到的死配置。它们不会在界面上报错，只会在某次协作里悄悄跑错端点，
 * 所以必须有测试盯着。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { ConfigStore, bridgePlan, bridgeSuggestedFor, endpointProtocolOf } from '../src/config.js';

function freshStore() {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-test-'));
  const file = path.join(dir, 'config.json');
  // 能力画像也放临时目录：自检类用例会写能力缓存，绝不能碰用户的 ~/.icolink。
  const store = new ConfigStore(file, path.join(dir, 'capabilities.json'));
  return { store, file, dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const pick = (store, id) => store.listHarnesses().find((item) => item.id === id);

test('模型名只在有落地方式时才算数', () => {
  const { store, done } = freshStore();
  try {
    // Codex / Cursor / Qwen / OpenCode 声明了按次追加的 modelArgs：选了模型才传
    // -m / --model，不选就沿用 CLI 自己的配置。
    assert.equal(pick(store, 'codex').modelApplies, true);
    assert.equal(pick(store, 'cursor').modelApplies, true);
    assert.equal(pick(store, 'qwen').modelApplies, true);
    assert.equal(pick(store, 'opencode').modelApplies, true);
    // 这几个预设各自声明了模型环境变量。
    assert.equal(pick(store, 'claude').modelApplies, true);
    assert.equal(pick(store, 'gemini').modelApplies, true);
    assert.equal(pick(store, 'workbuddy').modelApplies, true);
    // DSH 两样都没有，但模型写在它自己的 profile 里，可以靠 --patch 覆盖。
    assert.equal(pick(store, 'dsh').modelApplies, true);
    // Aider 既没有模型开关，参数里也没有 {model}，模型名填了也用不上。
    assert.equal(pick(store, 'aider').modelApplies, false);
  } finally {
    done();
  }
});

test('Codex 的模型 / 接口地址 / 可选 API Key 都能在 icolink 里配，不填就沿用 CLI 自身配置', () => {
  const { store, done } = freshStore();
  try {
    // 不选模型时不产生任何模型覆盖。
    assert.equal(pick(store, 'codex').model, '');
    store.updateOverride('codex', { model: 'gpt-5-codex', baseUrl: 'https://gw.example.com/v1' });
    const codex = pick(store, 'codex');
    assert.equal(codex.model, 'gpt-5-codex');
    assert.equal(codex.modelApplies, true);
    assert.deepEqual(codex.modelArgs, ['-m', '{model}']);
    assert.equal(codex.env.OPENAI_BASE_URL, 'https://gw.example.com/v1');
    // 提交空模型名 = 回到「由 CLI 自己决定」。
    store.updateOverride('codex', { model: '' });
    assert.equal(pick(store, 'codex').model, '');
  } finally {
    done();
  }
});

test('login 型的 API Key 可选注入：icolink 里填的优先，其次进程环境里的同名变量', () => {
  const { store, done } = freshStore();
  const saved = { OPENAI_API_KEY: process.env.OPENAI_API_KEY, CURSOR_API_KEY: process.env.CURSOR_API_KEY };
  delete process.env.OPENAI_API_KEY;
  delete process.env.CURSOR_API_KEY;
  try {
    const codexAuth = { mode: 'login', envKeys: ['OPENAI_API_KEY'] };
    const cursorAuth = { mode: 'login', envKeys: ['CURSOR_API_KEY'] };
    // 没填、环境里也没有：不注入任何东西，也不报错。
    assert.equal(store.runtimeSecrets({ auth: codexAuth }), null);
    // 进程环境里已有的同名变量：会交给声明了它的 Harness，不需要再写透传。
    process.env.OPENAI_API_KEY = 'sk-from-env';
    assert.deepEqual(store.runtimeSecrets({ auth: codexAuth }), { OPENAI_API_KEY: 'sk-from-env' });
    // 没声明的 Harness 不会拿到别的 Harness 的 key。
    assert.equal(store.runtimeSecrets({ auth: cursorAuth }), null);
    // envBlocked 里的变量不参与环境回退（用户明确不要继承它）。
    assert.equal(store.runtimeSecrets({ auth: codexAuth, envBlocked: ['OPENAI_API_KEY'] }), null);
    assert.equal(store.runtimeSecrets({ auth: codexAuth, envBlocked: ['openai_api_key'] }), null);
    // icolink 里填的优先于环境变量，且不受 envBlocked 影响（那是显式配置的密钥）。
    store.setSecret('OPENAI_API_KEY', 'sk-test-123');
    assert.deepEqual(store.runtimeSecrets({ auth: codexAuth }), { OPENAI_API_KEY: 'sk-test-123' });
    assert.deepEqual(store.runtimeSecrets({ auth: codexAuth, envBlocked: ['OPENAI_API_KEY'] }), {
      OPENAI_API_KEY: 'sk-test-123',
    });
    // 未声明的变量名照旧拒收。
    assert.equal(store.setSecret('SOME_OTHER_KEY', 'x'), null);
    assert.equal(store.secretsSummary().OPENAI_API_KEY, true);
    // 清除后回到环境变量那份（被 envBlocked 时仍不继承）。
    store.setSecret('OPENAI_API_KEY', '');
    assert.deepEqual(store.runtimeSecrets({ auth: codexAuth }), { OPENAI_API_KEY: 'sk-from-env' });
    assert.equal(store.runtimeSecrets({ auth: codexAuth, envBlocked: ['OPENAI_API_KEY'] }), null);
    delete process.env.OPENAI_API_KEY;
    assert.equal(store.runtimeSecrets({ auth: codexAuth }), null);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    done();
  }
});

test('运行时自检与正常运行使用同一份可选密钥（selfCheckHarness 传 runtimeSecrets）', async () => {
  const { store, done } = freshStore();
  try {
    const harness = {
      id: 'codex',
      name: 'Codex',
      detected: true,
      version: '1.0.0',
      auth: { mode: 'login', envKeys: ['OPENAI_API_KEY'] },
      envPassthrough: [],
    };
    store.listHarnessesAsync = async () => [harness];
    store.setSecret('OPENAI_API_KEY', 'sk-self');
    const seen = [];
    const result = await store.selfCheckHarness('codex', {
      cwd: process.cwd(),
      execute: async (args) => {
        seen.push(args.secrets);
        return { state: 'COMPLETED', output: 'OK', durationMs: 5 };
      },
    });
    assert.ok(result && result.runtime, '自检应有结果');
    assert.deepEqual(seen[0], { OPENAI_API_KEY: 'sk-self' });
  } finally {
    done();
  }
});

test('详情页原样提交回来的布局模板命令（{entry}）不会被当成覆盖落库', () => {
  const { store, file, done } = freshStore();
  try {
    // 桌面版布局的「启动命令」显示为 {entry}；用户只改超时也会把它一起提交回来。
    store.updateOverride('codex', { command: '{entry}', args: ['exec', '{prompt}'], timeoutMs: 120_000 });
    const saved = JSON.parse(readFileSync(file, 'utf8')).overrides.codex || {};
    assert.equal('command' in saved, false, '模板命令不算用户覆盖，否则换掉布局后永远「未安装」');
    // 用户自己填的命令仍照常保存。
    store.updateOverride('codex', { command: '/opt/tools/codex' });
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).overrides.codex.command, '/opt/tools/codex');
  } finally {
    done();
  }
});

test('配置文件里已有的 {entry} 模板覆盖在读取时自愈清掉', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-test-'));
  const file = path.join(dir, 'config.json');
  try {
    writeFileSync(file, JSON.stringify({ overrides: { codex: { command: '{entry}' } } }), 'utf8');
    const store = new ConfigStore(file);
    const saved = JSON.parse(readFileSync(file, 'utf8')).overrides?.codex || {};
    assert.equal('command' in saved, false, '读取时应把模板覆盖清掉并回写');
    assert.notEqual(store.listHarnesses().find((item) => item.id === 'codex').command, '{entry}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('给不读模型名的 Harness 设模型会被拒绝，而不是留下死配置', () => {
  const { store, file, done } = freshStore();
  try {
    // 先落一次盘，否则被拒的调用不会写文件，后面的断言拿不到落盘结果。
    store.updateOverride('aider', { timeoutMs: 120_000 });
    assert.throws(
      () => store.updateOverride('aider', { model: 'gpt-5-codex' }),
      (error) => error.code === 'model_not_supported',
    );
    assert.equal(pick(store, 'aider').model, '');
    assert.equal('model' in (JSON.parse(readFileSync(file, 'utf8')).overrides.aider || {}), false);
  } finally {
    done();
  }
});

test('一次提交里同时加 {model} 和模型名，按保存后的参数判定', () => {
  const { store, done } = freshStore();
  try {
    // 参数和模型名一起改时，用「改之前」的参数判断会误拒这次合法提交。
    store.updateOverride('dsh', {
      args: ['--expose-internals', '{entry}', 'headless', '--model', '{model}', '{prompt}'],
      model: 'deepseek-v3',
    });
    const dsh = pick(store, 'dsh');
    assert.equal(dsh.model, 'deepseek-v3');
    assert.equal(dsh.modelApplies, true);
  } finally {
    done();
  }
});

test('删掉 {model} 时不会误报错，用不上的模型名被丢弃', () => {
  const { store, file, done } = freshStore();
  try {
    store.updateOverride('aider', { args: ['--model', '{model}', '{prompt}'], model: 'gpt-5-codex' });
    // 表单会把仍然显示的模型名一起提交回来。用户是在取消用它，不该报 400。
    store.updateOverride('aider', { args: ['{prompt}'], model: 'gpt-5-codex' });
    const aider = pick(store, 'aider');
    assert.equal(aider.modelApplies, false);
    assert.equal(aider.model, '');
    assert.equal('model' in (JSON.parse(readFileSync(file, 'utf8')).overrides.aider || {}), false);
  } finally {
    done();
  }
});

test('没有地址开关的 Harness 收不下自定义地址', () => {
  const { store, done } = freshStore();
  try {
    assert.throws(
      () => store.updateOverride('ollama', { baseUrl: 'https://gw.example.com' }),
      (error) => error.code === 'base_url_unsupported',
    );
  } finally {
    done();
  }
});

test('接口地址按 URL 解析，挡住 userinfo 与残缺写法', () => {
  const { store, done } = freshStore();
  try {
    const cases = [
      ['api.example.com', 'invalid_base_url'],
      ['ftp://x/y', 'invalid_base_url'],
      ['javascript:alert(1)', 'invalid_base_url'],
      ['http://a b', 'invalid_base_url'],
      ['http://?x', 'invalid_base_url'],
      ['http://[', 'invalid_base_url'],
      ['https://gw.example.com/v1#frag', 'invalid_base_url'],
      [`https://${'a'.repeat(400)}`, 'invalid_base_url'],
      ['http://user:pass@gw.example.com/v1', 'base_url_has_credentials'],
      ['https://user@gw.example.com', 'base_url_has_credentials'],
      ['http://@gw.example.com', 'base_url_has_credentials'],
    ];
    for (const [value, code] of cases) {
      assert.throws(
        () => store.updateOverride('dsh', { baseUrl: value }),
        (error) => error.code === code,
        `应当拒收 ${value}`,
      );
    }
  } finally {
    done();
  }
});

test('存下来的是规范化后的地址', () => {
  const { store, done } = freshStore();
  try {
    // 校验通过的那串必须和真正进环境变量的那串是同一个。
    store.updateOverride('dsh', { baseUrl: 'HTTP://GW.Example.com/v1' });
    assert.equal(pick(store, 'dsh').env.DEEPSEEK_BASE_URL, 'http://gw.example.com/v1');
    store.updateOverride('dsh', { baseUrl: 'http:///gw.example.com' });
    assert.equal(pick(store, 'dsh').baseUrl, 'http://gw.example.com/');
  } finally {
    done();
  }
});

test('合法地址会落进子进程环境变量', () => {
  const { store, done } = freshStore();
  try {
    store.updateOverride('dsh', { baseUrl: 'https://api.example.com/v1' });
    const dsh = pick(store, 'dsh');
    assert.equal(dsh.baseUrl, 'https://api.example.com/v1');
    assert.equal(dsh.env.DEEPSEEK_BASE_URL, 'https://api.example.com/v1');
    // 预设自带的 env 不能被覆盖掉。
    assert.equal(dsh.env.ELECTRON_RUN_AS_NODE, '1');
  } finally {
    done();
  }
});

test('清空地址即回落到官方端点', () => {
  const { store, done } = freshStore();
  try {
    store.updateOverride('dsh', { baseUrl: 'https://gw.example.com' });
    store.updateOverride('dsh', { baseUrl: '' });
    assert.equal(pick(store, 'dsh').baseUrl, undefined);
    assert.equal(pick(store, 'dsh').env.DEEPSEEK_BASE_URL, undefined);
  } finally {
    done();
  }
});

test('自定义 Harness 的模型名同样要求参数里有 {model}', () => {
  const { store, done } = freshStore();
  try {
    const usable = store.addCustom({
      name: 'demo',
      command: 'node',
      args: ['{prompt}', '--model', '{model}'],
    });
    const plain = store.addCustom({ name: 'plain', command: 'node', args: ['{prompt}'] });
    assert.equal(pick(store, usable.id).modelApplies, true);
    assert.equal(pick(store, plain.id).modelApplies, false);
    store.updateCustom(usable.id, { model: 'x1' });
    assert.equal(pick(store, usable.id).model, 'x1');
    assert.throws(
      () => store.updateCustom(plain.id, { model: 'x1' }),
      (error) => error.code === 'model_not_supported',
    );
    // 新建时就不适用模型名的，不该把值留在配置里。
    const dead = store.addCustom({ name: 'dead', command: 'node', args: ['{prompt}'], model: 'ghost' });
    assert.equal(pick(store, dead.id).model, '');
  } finally {
    done();
  }
});

test('自定义 Harness 的同一次提交与移除 {model} 都不误报', () => {
  const { store, done } = freshStore();
  try {
    const item = store.addCustom({ name: 'demo', command: 'node', args: ['{prompt}'] });
    // 一次提交里既加 {model} 又填模型名，应当被接受。
    store.updateCustom(item.id, { args: ['{prompt}', '--model', '{model}'], model: 'm1' });
    assert.equal(pick(store, item.id).model, 'm1');
    // 再一次性删掉 {model}，表单仍会把模型名带回来：不该 400，值应当被丢掉。
    store.updateCustom(item.id, { args: ['{prompt}'], model: 'm1' });
    assert.equal(pick(store, item.id).model, '');
    assert.equal(pick(store, item.id).modelApplies, false);
  } finally {
    done();
  }
});

test('读盘时静默丢弃非法值，不把死配置当成在用', () => {
  const { file, done } = freshStore();
  try {
    writeFileSync(
      file,
      JSON.stringify(
        {
          version: 1,
          settings: {},
          secrets: {},
          overrides: {
            aider: { model: 'm' },
            claude: { baseUrl: 'good.example.com' },
          },
          custom: [],
        },
        null,
        2,
      ),
    );
    const store = new ConfigStore(file);
    assert.equal(pick(store, 'dsh').baseUrl, undefined);
    assert.equal(pick(store, 'claude').baseUrl, undefined);
    assert.equal(pick(store, 'aider').model, '');
    assert.equal(pick(store, 'aider').modelApplies, false);
  } finally {
    done();
  }
});

test('启动命令等于当前可执行文件时不落库，避免换位置后变成死覆盖', () => {
  const { store, file, done } = freshStore();
  try {
    // 详情页「启动命令」输入框显示的就是 harness.command，而 workbuddy 的预设
    // 命令恰好是 process.execPath。用户哪怕只改模型名，它也会跟着表单一起提交回来。
    // 落库后一旦应用换了安装位置，这条覆盖就指向空路径，界面永远停在「未安装」。
    store.updateOverride('workbuddy', { command: process.execPath, model: 'deepseek-flash' });
    const saved = JSON.parse(readFileSync(file, 'utf8')).overrides.workbuddy;
    assert.equal('command' in saved, false, '动态命令不该被持久化');
    assert.equal(saved.model, 'deepseek-flash', '同一次提交里的其他字段要照常保存');
  } finally {
    done();
  }
});

test('指向已不存在文件的自身命令覆盖会在读盘时自愈', () => {
  const { file, done } = freshStore();
  try {
    writeFileSync(
      file,
      JSON.stringify(
        {
          version: 1,
          settings: {},
          secrets: {},
          overrides: {
            workbuddy: {
              command: path.join(tmpdir(), 'no-such-install', 'icolink.exe'),
              model: 'deepseek-flash',
            },
          },
          custom: [],
        },
        null,
        2,
      ),
    );
    const store = new ConfigStore(file);
    const wb = pick(store, 'workbuddy');
    assert.equal(wb.command, process.execPath, 'command 要回落到预设的动态值');
    assert.equal('command' in (store.data.overrides.workbuddy || {}), false);
    assert.equal(wb.model, 'deepseek-flash', '其余覆盖项不能被连带丢掉');
  } finally {
    done();
  }
});

test('用户指定别的可执行文件时覆盖照常保留', () => {
  const { store, file, done } = freshStore();
  const fake = path.join(tmpdir(), `fake-runtime-${process.pid}-${Date.now()}.exe`);
  try {
    writeFileSync(fake, '');
    store.updateOverride('workbuddy', { command: fake });
    assert.equal(pick(store, 'workbuddy').command, fake);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).overrides.workbuddy.command, fake);
  } finally {
    rmSync(fake, { force: true });
    done();
  }
});

test('覆盖项清空后不留下空对象', () => {
  const { store, file, done } = freshStore();
  try {
    store.updateOverride('claude', { model: 'claude-sonnet-4-5' });
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).overrides.claude.model, 'claude-sonnet-4-5');
    store.updateOverride('claude', { model: '' });
    assert.equal('claude' in JSON.parse(readFileSync(file, 'utf8')).overrides, false);
  } finally {
    done();
  }
});

test('WorkBuddy 预设带上 lite-wb 变量，且能追加自定义地址', () => {
  const { store, done } = freshStore();
  try {
    const before = pick(store, 'workbuddy');
    assert.equal(before.env.CODEBUDDY_FORCE_LITE_WB_BUNDLE, '1');
    store.updateOverride('workbuddy', { baseUrl: 'https://gw.example.com/v1' });
    const after = pick(store, 'workbuddy');
    assert.equal(after.env.CODEBUDDY_BASE_URL, 'https://gw.example.com/v1');
    // 两个变量必须共存：少了 lite-wb 那一项，`-p` 会去 require 不存在的产物。
    assert.equal(after.env.CODEBUDDY_FORCE_LITE_WB_BUNDLE, '1');
  } finally {
    done();
  }
});

/* ── 协议转译 ─────────────────────────────────────────── */

test('只有说 Anthropic 协议的 Harness 才给转译开关', () => {
  const { store, done } = freshStore();
  try {
    // claude 与 dsh 说的都是 Anthropic Messages。
    assert.equal(pick(store, 'claude').bridgeApplies, true);
    assert.equal(pick(store, 'dsh').bridgeApplies, true);
    // WorkBuddy 走的是自家的协议，转过去只会让对方看不懂。
    assert.equal(pick(store, 'workbuddy').bridgeApplies, false);
    assert.throws(
      () => store.updateOverride('workbuddy', { baseUrl: 'https://gw.example.com', bridge: true }),
      (error) => error.code === 'bridge_unsupported',
    );
  } finally {
    done();
  }
});

test('开转译但没有上游地址时拒绝，而不是留下跑不起来的开关', () => {
  const { store, done } = freshStore();
  try {
    assert.throws(
      () => store.updateOverride('dsh', { bridge: true }),
      (error) => error.code === 'bridge_needs_base_url',
    );
  } finally {
    done();
  }
});

test('同一次提交里填地址并开转译可以一次生效', () => {
  const { store, file, done } = freshStore();
  try {
    store.updateOverride('dsh', { baseUrl: 'https://api.example.com/v1', bridge: true });
    const dsh = pick(store, 'dsh');
    assert.equal(dsh.bridge, true);
    assert.equal(dsh.bridgeApplies, true);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).overrides.dsh.bridge, true);
    // 上游就是保存下来的那个网关地址，转换层照着它转发。
    assert.equal(store.bridgeUpstream('dsh'), 'https://api.example.com/v1');
  } finally {
    done();
  }
});

test('清空地址会连带关掉转译', () => {
  const { store, file, done } = freshStore();
  try {
    store.updateOverride('dsh', { baseUrl: 'https://gw.example.com/v1', bridge: true });
    store.updateOverride('dsh', { baseUrl: '' });
    assert.equal(pick(store, 'dsh').bridge, false);
    assert.equal(store.bridgeUpstream('dsh'), '');
    // 配置里不能留下「开着但没有上游」的组合。
    assert.equal('bridge' in (JSON.parse(readFileSync(file, 'utf8')).overrides.dsh || {}), false);
  } finally {
    done();
  }
});

test('没开转译的 Harness 不会被转译层接走', () => {
  const { store, done } = freshStore();
  try {
    store.updateOverride('dsh', { baseUrl: 'https://gw.example.com/v1' });
    assert.equal(pick(store, 'dsh').bridge, false);
    assert.equal(store.bridgeUpstream('dsh'), '');
    // 没挂转换层时端点一律为空，调用方据此回落到直连。
    assert.equal(store.bridgeEndpoint('dsh'), '');
  } finally {
    done();
  }
});

test('挂上转换层后端点按 Harness 分开', () => {
  const { store, done } = freshStore();
  try {
    store.attachBridge({ baseUrlFor: (id) => `http://127.0.0.1:1/tok/${id}` });
    assert.equal(store.bridgeEndpoint('dsh'), 'http://127.0.0.1:1/tok/dsh');
    assert.equal(store.bridgeEndpoint('claude'), 'http://127.0.0.1:1/tok/claude');
    store.attachBridge(null);
    assert.equal(store.bridgeEndpoint('dsh'), '');
  } finally {
    done();
  }
});

test('读盘时没有地址的转译开关同样被丢弃', () => {
  const { file, done } = freshStore();
  try {
    writeFileSync(
      file,
      JSON.stringify(
        {
          version: 1,
          settings: {},
          secrets: {},
          overrides: {
            dsh: { bridge: true },
            claude: { bridge: true, baseUrl: 'https://gw.example.com/v1' },
          },
          custom: [],
        },
        null,
        2,
      ),
    );
    const store = new ConfigStore(file);
    assert.equal(pick(store, 'dsh').bridge, false);
    assert.equal(pick(store, 'claude').bridge, true);
  } finally {
    done();
  }
});

test('完全访问：设置里只开「允许申请」，不会自动改任何 Harness 的启动参数', () => {
  const { store, done } = freshStore();
  try {
    assert.equal(store.settings.allowFullAccess, false);
    assert.ok(pick(store, 'workbuddy').args.includes('acceptEdits'));

    store.updateSettings({ allowFullAccess: true });
    assert.equal(store.settings.allowFullAccess, true);
    // 关键：允许申请 ≠ 已经授权。合并阶段必须保持安全模式，
    // 完全访问只在某一次运行显式申请时由编排层临时算（见 orchestrator）。
    assert.ok(
      pick(store, 'workbuddy').args.includes('acceptEdits'),
      '只是允许申请，不能把参数直接改成 bypassPermissions',
    );
    assert.ok(!pick(store, 'workbuddy').args.includes('bypassPermissions'));
    // 别的 Harness 没有权限开关，不该被牵连着改参数。
    assert.deepEqual(pick(store, 'claude').args, ['-p', '{prompt}']);

    store.updateSettings({ allowFullAccess: false });
    assert.ok(
      pick(store, 'workbuddy').args.includes('acceptEdits'),
      '关掉开关必须回到 acceptEdits，不能变成单向闸',
    );
  } finally {
    done();
  }
});

test('旧 fullAccess 迁移成 allowFullAccess：只认布尔 true，且不自动发放权限', () => {
  const { store, file, done } = freshStore();
  try {
    // 直接写盘，模拟手改配置或旧版本留下的脏值。
    writeFileSync(
      file,
      JSON.stringify(
        {
          version: 1,
          settings: { fullAccess: 'true' },
          secrets: {},
          overrides: {},
          custom: [],
        },
        null,
        2,
      ),
    );
    const reloaded = new ConfigStore(file);
    assert.equal(reloaded.settings.allowFullAccess, false, '字符串不能把能力开关打开');
    assert.equal(reloaded.settings.fullAccess, undefined, '旧字段应被迁移掉');

    // 旧版本里真正的 true：迁移成「允许申请」，但运行参数仍是安全模式。
    writeFileSync(
      file,
      JSON.stringify(
        {
          version: 1,
          settings: { fullAccess: true },
          secrets: {},
          overrides: {},
          custom: [],
        },
        null,
        2,
      ),
    );
    const migrated = new ConfigStore(file);
    assert.equal(migrated.settings.allowFullAccess, true, '旧用户的意图要保留');
    assert.ok(
      migrated
        .listHarnesses()
        .find((h) => h.id === 'workbuddy')
        .args.includes('acceptEdits'),
      '迁移不能顺手把参数改成 bypassPermissions',
    );

    // 同一个 store 上写数字、字符串也一样打不开。
    store.updateSettings({ allowFullAccess: 1 });
    assert.equal(store.settings.allowFullAccess, false);
    store.updateSettings({ allowFullAccess: 'true' });
    assert.equal(store.settings.allowFullAccess, false);
    // 旧客户端还在发 fullAccess：只改字段名，语义已经收窄成「允许申请」。
    store.updateSettings({ fullAccess: true });
    assert.equal(store.settings.allowFullAccess, true);
  } finally {
    done();
  }
});

test('autoResume 默认关闭，且只认严格的 true（它是「启动时自己起进程」的授权）', () => {
  const { file, store, done } = freshStore();
  try {
    assert.equal(store.settings.autoResume, false, '默认不能自己开跑');

    store.updateSettings({ autoResume: true });
    assert.equal(store.settings.autoResume, true);

    // 安全开关不做宽容解析：字符串、数字都不算打开。
    for (const value of ['false', 'true', 1, 0, {}]) {
      store.updateSettings({ autoResume: value });
      assert.equal(store.settings.autoResume, false, `${JSON.stringify(value)} 不能打开自动恢复`);
    }

    // 落盘后读回来仍然是布尔。
    store.updateSettings({ autoResume: true });
    const reloaded = new ConfigStore(file);
    assert.equal(reloaded.settings.autoResume, true);
  } finally {
    done();
  }
});

test('每个 Harness 的并发上限默认 1，非法项被丢弃', () => {
  const { store, done } = freshStore();
  try {
    assert.equal(store.settings.defaultHarnessConcurrency, 1);
    assert.deepEqual(store.settings.harnessConcurrency, {});

    store.updateSettings({
      defaultHarnessConcurrency: 3,
      harnessConcurrency: { codex: 2, 'bad id': 2, claude: 99, zero: 0 },
    });
    assert.equal(store.settings.defaultHarnessConcurrency, 3);
    // 带空格的 id、0 都丢掉；99 钳到上限 8。
    assert.deepEqual(store.settings.harnessConcurrency, { codex: 2, claude: 8 });
  } finally {
    done();
  }
});

test('读盘时清掉的旧默认参数要写回磁盘，别留一条误导人的 --tools ""', () => {
  const { file, done } = freshStore();
  try {
    // 这是用户机器上真实存在过的形态：老版本把 --tools '' 当成默认值存了下来。
    writeFileSync(
      file,
      JSON.stringify(
        {
          version: 1,
          settings: {},
          secrets: {},
          overrides: {
            workbuddy: {
              args: ['{entry}', '-p', '{prompt}', '--output-format', 'stream-json', '--tools', ''],
              model: 'deepseek-flash',
            },
          },
          custom: [],
        },
        null,
        2,
      ),
    );

    const store = new ConfigStore(file);
    // 内存里必须用预设参数（带 --tools default），否则 AI 还是碰不到文件。
    const wbArgs = pick(store, 'workbuddy').args;
    assert.equal(wbArgs[wbArgs.indexOf('--tools') + 1], 'default');

    const onDisk = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(onDisk.overrides.workbuddy.args, undefined, '这条覆盖应该已经从磁盘上消失');
    // 别的字段不能顺手一起清掉：模型名是用户自己选的。
    assert.equal(onDisk.overrides.workbuddy.model, 'deepseek-flash');
  } finally {
    done();
  }
});

/*
 * 「学校是 OpenAI 端点，所以必须转译」是个常见误解：转译是否可用，取决于
 * dsh 当前选中的 provider 说什么协议，而不是端点属于谁。
 */
function dshProfile(api) {
  const dir = mkdtempSync(path.join(tmpdir(), 'icolink-bridge-'));
  const file = path.join(dir, 'cordis.patch.yml');
  writeFileSync(
    file,
    [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      westlake:',
      `        api: ${api}`,
      '        baseURL: https://hpc-api.westlake.edu.cn/v1',
      '        models:',
      '        - id: deepseek-flash',
    ].join(String.fromCharCode(10)),
    'utf8',
  );
  return { dir, file };
}

function dshHarness(file) {
  return {
    wire: 'anthropic',
    baseUrlEnv: 'DEEPSEEK_BASE_URL',
    baseUrlVia: 'provider-overlay',
    model: 'deepseek-flash',
    modelPatch: { providerFrom: { file, id: 'agent-default-model', fallback: 'deepseek-official' } },
  };
}

test('转译建议：自建 provider 是 OpenAI 协议时建议关闭', (t) => {
  const { dir, file } = dshProfile('openai-completions');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  assert.equal(bridgeSuggestedFor(dshHarness(file)), false);
});

test('转译建议：provider 说 Anthropic Messages 时建议开启', (t) => {
  const { dir, file } = dshProfile('anthropic-messages');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  assert.equal(bridgeSuggestedFor(dshHarness(file)), true);
});

/* ── 转译自动判定：看 provider 协议与端点协议是否一致 ── */

test('端点协议：只认有把握的形状，判断不出就返回空', () => {
  assert.equal(endpointProtocolOf('https://api.anthropic.com/v1'), 'anthropic-messages');
  assert.equal(endpointProtocolOf('https://api.deepseek.com/anthropic'), 'anthropic-messages');
  assert.equal(endpointProtocolOf('https://api.deepseek.com/v1'), 'openai-completions');
  assert.equal(endpointProtocolOf('https://hpc-api.westlake.edu.cn/v1'), 'openai-completions');
  assert.equal(endpointProtocolOf('https://gateway.example.com/api'), '');
});

test('转译自动判定：Anthropic provider + OpenAI 端点 → 自动开启', (t) => {
  const { dir, file } = dshProfile('anthropic-messages');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harness = { ...dshHarness(file), baseUrl: 'https://hpc-api.westlake.edu.cn/v1' };
  const plan = bridgePlan(harness, {});
  assert.equal(plan.reason, 'mismatch');
  assert.equal(plan.on, true);
});

test('转译自动判定：两边都是 OpenAI → 默认关闭', (t) => {
  const { dir, file } = dshProfile('openai-completions');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harness = { ...dshHarness(file), baseUrl: 'https://hpc-api.westlake.edu.cn/v1' };
  const plan = bridgePlan(harness, {});
  assert.equal(plan.reason, 'matched');
  assert.equal(plan.on, false);
});

test('转译自动判定：反方向（OpenAI provider + Anthropic 端点）也自动开启', (t) => {
  const { dir, file } = dshProfile('openai-completions');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harness = { ...dshHarness(file), baseUrl: 'https://api.deepseek.com/anthropic' };
  const plan = bridgePlan(harness, {});
  assert.equal(plan.reason, 'mismatch_reverse');
  assert.equal(plan.on, true, '反向转译已支持');
});

test('转译自动判定：手动关闭/开启可以覆盖自动结果', (t) => {
  const { dir, file } = dshProfile('anthropic-messages');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const harness = { ...dshHarness(file), baseUrl: 'https://hpc-api.westlake.edu.cn/v1' };
  assert.equal(bridgePlan(harness, { bridgeMode: 'off' }).on, false);
  // 同一条配置、auto 模式：不匹配就该开，说明覆盖只影响自己那一档。
  assert.equal(bridgePlan(harness, { bridgeMode: 'auto' }).on, true);
  // 端点换成 Anthropic 形状后，auto 会自己关掉。
  assert.equal(bridgePlan({ ...harness, baseUrl: 'https://x/anthropic' }, { bridgeMode: 'auto' }).on, false);
});

test('maxAutoAttempts 夹在 1..5，非法值回落到默认', () => {
  const { store, done } = freshStore();
  try {
    assert.equal(store.settings.maxAutoAttempts, 1);
    store.updateSettings({ maxAutoAttempts: 99 });
    assert.equal(store.settings.maxAutoAttempts, 5, '超过上限要夹住');
    store.updateSettings({ maxAutoAttempts: 0 });
    assert.equal(store.settings.maxAutoAttempts, 1, '0 会让自动恢复永不触发，夹到 1');
    store.updateSettings({ maxAutoAttempts: 'many' });
    assert.equal(store.settings.maxAutoAttempts, 1);
  } finally {
    done();
  }
});
