/* dsh（DeepSeek Harness）provider / 凭据一致性的回归测试。
 *
 * 覆盖：按 headless profile 选中的 provider 与其 apiKeyEnv 检查凭据；不同 provider
 * 使用不同 key 不误报；只有 iColink 可配置/注入的 auth.envKeys 才做跨来源比较；
 * 非注入 provider key（westlake）只看凭据库；profile / 凭据库读取走受限安全读取。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  PRESETS,
  authStatusFor,
  credentialConflictDetail,
  credentialConflictKeys,
  readCredentialRefs,
} from '../src/registry.js';
import { ConfigStore } from '../src/config.js';
import { buildChildEnv, dshProviderFrom, providerApiOf, providerOverlay } from '../src/runner.js';
import {
  MAX_TEXT_FILE_BYTES,
  listProviders,
  providerKeyOf,
  readBoundedRegularFile,
} from '../src/dsh-profile.js';

function tempDir(t, prefix = 'icolink-dshcreds-') {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function withEnv(patch, run) {
  const before = new Map();
  for (const key of Object.keys(patch)) {
    before.set(key, process.env[key]);
    if (patch[key] === undefined) delete process.env[key];
    else process.env[key] = patch[key];
  }
  try {
    return run();
  } finally {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function writeRefs(dir, lines) {
  const file = path.join(dir, '.credentials.yaml');
  writeFileSync(
    file,
    [
      'version: 1',
      'records:',
      '  x:',
      '    kind: grant',
      'refs:',
      ...lines.map((line) => `  ${line}`),
      '',
    ].join('\n'),
    'utf8',
  );
  return file;
}

function writeProfile(dir, lines, name = 'cordis.patch.yml') {
  const file = path.join(dir, name);
  writeFileSync(file, [...lines, ''].join('\n'), 'utf8');
  return file;
}

function dshWestlakeProfile(dir, apiKeyEnv = 'WESTLAKE_API_KEY') {
  return writeProfile(dir, [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      westlake:',
    `        apiKeyEnv: ${apiKeyEnv}`,
    '        baseURL: https://hpc-api.westlake.edu.cn/v1',
    '        models:',
    '        - id: deepseek-flash',
  ]);
}

function dshHarness(file, profileFile, options = {}) {
  const providerFrom = {
    file: profileFile || path.join(path.dirname(file), 'missing-profile.yml'),
    id: 'agent-default-model',
    fallback: 'deepseek-official',
  };
  return {
    model: options.model || '',
    auth: {
      mode: 'env',
      envKeys: ['DEEPSEEK_API_KEY'],
      credentialRefs: {
        file,
        keys: ['DEEPSEEK_API_KEY', 'WESTLAKE_API_KEY'],
        providerFrom,
        defaultKey: 'DEEPSEEK_API_KEY',
      },
    },
  };
}

function freshConfigStore(t) {
  const dir = tempDir(t, 'icolink-dshcfg-');
  const store = new ConfigStore(path.join(dir, 'config.json'), path.join(dir, 'capabilities.json'));
  return store;
}

const DSH_AUTH_ENV = { DEEPSEEK_API_KEY: undefined, WESTLAKE_API_KEY: undefined };

test('dsh 凭据：当前 provider 之外的另一个 key 不同不算冲突（两个 provider 各自合法）', (t) => {
  const dir = tempDir(t);
  const file = writeRefs(dir, ['DEEPSEEK_API_KEY: sk-official', 'WESTLAKE_API_KEY: sk-westlake']);
  const profile = dshWestlakeProfile(dir);
  const harness = dshHarness(file, profile);

  withEnv(DSH_AUTH_ENV, () => {
    assert.equal(authStatusFor(harness, {}), 'ready');
    assert.equal(credentialConflictDetail(harness, {}), '');
    assert.deepEqual(credentialConflictKeys(harness, {}), []);
    // 设置/环境变量里的 DEEPSEEK_API_KEY 属于另一个 provider，不干扰 westlake。
    withEnv({ DEEPSEEK_API_KEY: 'sk-official-other' }, () => {
      assert.equal(authStatusFor(harness, {}), 'ready');
      assert.deepEqual(credentialConflictKeys(harness, {}), []);
    });
  });
});

test('dsh 凭据：同一 provider key 跨来源（真实设置/注入路径 vs 凭据库）冲突且不泄露值', (t) => {
  const dir = tempDir(t);
  const file = writeRefs(dir, ['DEEPSEEK_API_KEY: sk-official-store', 'WESTLAKE_API_KEY: sk-westlake-store']);
  const profile = writeProfile(dir, [
    '- id: agent-default-model',
    '  config:',
    '    provider: "deepseek-official"',
    '    model: "deepseek-chat"',
  ]);
  const harness = dshHarness(file, profile);
  const store = freshConfigStore(t);

  withEnv(DSH_AUTH_ENV, () => {
    assert.equal(authStatusFor(harness, store.data.secrets), 'ready');
    assert.equal(
      store.setSecret('WESTLAKE_API_KEY', 'sk-not-configurable'),
      null,
      'westlake key 不可在设置里配置',
    );
    assert.equal(store.setSecret('DEEPSEEK_API_KEY', 'sk-from-settings')?.configured, true);
    const runtime = store.runtimeSecrets(harness);
    assert.deepEqual(runtime, { DEEPSEEK_API_KEY: 'sk-from-settings' });
    const injected = buildChildEnv({ harness, secrets: runtime, passthrough: [] });
    assert.equal(injected.DEEPSEEK_API_KEY, 'sk-from-settings', '设置里的 key 真的会注入子进程');

    // 真实配置路径：ConfigStore.secrets 与凭据库不同 → 冲突，但说明里不出现密钥值。
    assert.equal(authStatusFor(harness, store.data.secrets), 'conflict');
    assert.deepEqual(credentialConflictKeys(harness, store.data.secrets), ['DEEPSEEK_API_KEY']);
    const detail = credentialConflictDetail(harness, store.data.secrets);
    assert.match(detail, /DEEPSEEK_API_KEY/);
    assert.match(detail, /设置\/环境变量与凭据库中的值不一致/);
    assert.equal(detail.includes('sk-official-store'), false);
    assert.equal(detail.includes('sk-from-settings'), false);

    // 改成与库一致 → 正常。
    store.setSecret('DEEPSEEK_API_KEY', 'sk-official-store');
    assert.equal(authStatusFor(harness, store.data.secrets), 'ready');
    assert.deepEqual(credentialConflictKeys(harness, store.data.secrets), []);
    store.setSecret('DEEPSEEK_API_KEY', '');

    // 宿主环境里的同名 key 与库不同同样冲突。
    withEnv({ DEEPSEEK_API_KEY: 'sk-env-different' }, () => {
      assert.equal(authStatusFor(harness, {}), 'conflict');
      assert.deepEqual(credentialConflictKeys(harness, {}), ['DEEPSEEK_API_KEY']);
    });
  });
});

test('dsh 凭据：非注入 provider key（westlake）只查凭据库，宿主旧值不造成冲突误报', (t) => {
  const dir = tempDir(t);
  const file = writeRefs(dir, ['DEEPSEEK_API_KEY: sk-official', 'WESTLAKE_API_KEY: sk-westlake-store']);
  const profile = dshWestlakeProfile(dir);
  const harness = dshHarness(file, profile);
  const store = freshConfigStore(t);

  withEnv({ ...DSH_AUTH_ENV, WESTLAKE_API_KEY: 'sk-host-stale' }, () => {
    assert.equal(authStatusFor(harness, {}), 'ready', '宿主 WESTLAKE 旧值不应导致冲突或缺失误报');
    assert.deepEqual(credentialConflictKeys(harness, {}), []);
    assert.equal(credentialConflictDetail(harness, {}), '');

    const runtime = store.runtimeSecrets(harness);
    assert.equal(runtime === null || !Object.hasOwn(runtime, 'WESTLAKE_API_KEY'), true);
    const injected = buildChildEnv({ harness, secrets: runtime || {}, passthrough: [] });
    assert.equal(injected.WESTLAKE_API_KEY, undefined, '非 envKeys 的宿主 key 不会注入 dsh 子进程');

    // 凭据库里没有 westlake key 时，即使宿主有旧值也按凭据库判断为 missing。
    const noWestlake = writeRefs(dir, ['DEEPSEEK_API_KEY: sk-official']);
    const harness2 = dshHarness(noWestlake, profile);
    assert.equal(authStatusFor(harness2, {}), 'missing');
    assert.deepEqual(credentialConflictKeys(harness2, {}), []);
  });
});

test('dsh 凭据：profile 显式指向 deepseek-official 时只检查 DEEPSEEK_API_KEY', (t) => {
  const dir = tempDir(t);
  const file = writeRefs(dir, ['DEEPSEEK_API_KEY: sk-official', 'WESTLAKE_API_KEY: sk-school']);
  const profile = writeProfile(dir, [
    '- id: "agent-default-model"',
    '  config:',
    '    provider: "deepseek-official"',
    '    model: "deepseek-chat"',
  ]);
  const harness = dshHarness(file, profile);

  withEnv(DSH_AUTH_ENV, () => {
    assert.equal(authStatusFor(harness, {}), 'ready');
    assert.deepEqual(credentialConflictKeys(harness, {}), [], '两个 key 不同不冲突');
    withEnv({ DEEPSEEK_API_KEY: 'sk-official' }, () => {
      assert.equal(authStatusFor(harness, {}), 'ready');
    });
    withEnv({ DEEPSEEK_API_KEY: 'sk-other' }, () => {
      assert.equal(authStatusFor(harness, {}), 'conflict');
      assert.deepEqual(credentialConflictKeys(harness, {}), ['DEEPSEEK_API_KEY']);
    });
  });
});

test('dsh 凭据：单 key / 凭据库缺失 / profile 缺失时按预期处理（含 M1 仅 WESTLAKE 外部来源）', (t) => {
  const dir = tempDir(t);
  const profile = dshWestlakeProfile(dir);

  withEnv(DSH_AUTH_ENV, () => {
    const single = writeRefs(dir, ['WESTLAKE_API_KEY: sk-only']);
    const harness = dshHarness(single, profile);
    assert.equal(authStatusFor(harness, {}), 'ready');
    assert.deepEqual(credentialConflictKeys(harness, {}), []);

    // 凭据库缺失：westlake 非注入 key 不拿宿主环境顶上 → missing；deepseek 注入 key 有环境值 → ready。
    const missingRefs = dshHarness(path.join(dir, 'nope.yaml'), profile);
    assert.equal(authStatusFor(missingRefs, {}), 'missing');
    const deepseekProfile = writeProfile(
      dir,
      ['- id: agent-default-model', '  config:', '    provider: "deepseek-official"'],
      'deepseek.yml',
    );
    const missingDeepseek = dshHarness(path.join(dir, 'nope.yaml'), deepseekProfile);
    withEnv({ DEEPSEEK_API_KEY: 'sk-any' }, () => {
      assert.equal(authStatusFor(missingDeepseek, {}), 'ready');
    });

    // profile 也读不到（无法确定 provider）：任一 snapshot key 的外部来源存在即 ready（M1）。
    const noProfile = dshHarness(path.join(dir, 'nope.yaml'), path.join(dir, 'no-profile.yml'));
    withEnv({ WESTLAKE_API_KEY: 'sk-only-westlake' }, () => {
      assert.equal(authStatusFor(noProfile, {}), 'ready', '仅 WESTLAKE_API_KEY 也不应误报 missing');
    });
    withEnv({ DEEPSEEK_API_KEY: 'sk-only-deepseek' }, () => {
      assert.equal(authStatusFor(noProfile, {}), 'ready');
    });
    assert.equal(authStatusFor(noProfile, {}), 'missing');
    assert.deepEqual(credentialConflictKeys(noProfile, {}), []);
  });
});

test('dsh 凭据：多个 provider 模型无法确定时保守降级；选模型后按 provider 类型处理', (t) => {
  const dir = tempDir(t);
  const file = writeRefs(dir, ['DEEPSEEK_API_KEY: sk-official', 'WESTLAKE_API_KEY: sk-westlake']);
  const profile = writeProfile(dir, [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      official:',
    '        apiKeyEnv: DEEPSEEK_API_KEY',
    '        models:',
    '        - id: deepseek-chat',
    '      westlake:',
    '        apiKeyEnv: WESTLAKE_API_KEY',
    '        models:',
    '        - id: deepseek-flash',
  ]);
  const harness = dshHarness(file, profile);
  withEnv(DSH_AUTH_ENV, () => {
    assert.equal(authStatusFor(harness, {}), 'ready', '无法确定 provider 时降级为就绪');
    assert.equal(credentialConflictDetail(harness, {}), '');
    assert.deepEqual(credentialConflictKeys(harness, {}), []);

    // 选中 westlake（非注入）→ 宿主 WESTLAKE 旧值不影响判断。
    const westlake = dshHarness(file, profile, { model: 'deepseek-flash' });
    withEnv({ WESTLAKE_API_KEY: 'sk-env-different' }, () => {
      assert.equal(authStatusFor(westlake, {}), 'ready');
      assert.deepEqual(credentialConflictKeys(westlake, {}), []);
    });

    // 选中 official（注入 envKeys）→ 宿主 DEEPSEEK 不一致仍会冲突。
    const official = dshHarness(file, profile, { model: 'deepseek-chat' });
    withEnv({ DEEPSEEK_API_KEY: 'sk-env-different' }, () => {
      assert.equal(authStatusFor(official, {}), 'conflict');
      assert.deepEqual(credentialConflictKeys(official, {}), ['DEEPSEEK_API_KEY']);
    });
  });
});

test('dsh 凭据：apiKeyEnv 必须是合法大写环境变量名且在允许集合内（原型链/任意键被拒）', (t) => {
  const dir = tempDir(t);
  const file = writeRefs(dir, ['DEEPSEEK_API_KEY: sk-official', 'WESTLAKE_API_KEY: sk-westlake']);
  withEnv({ ...DSH_AUTH_ENV, PATH: '/usr/bin' }, () => {
    for (const invalid of ['__proto__', 'constructor', 'PATH', 'westlake_key']) {
      const profileFile = writeProfile(
        dir,
        [
          '- id: llm-pi-ai',
          '  config:',
          '    providers:',
          '      westlake:',
          `        apiKeyEnv: ${invalid}`,
          '        models:',
          '        - id: deepseek-flash',
        ],
        `bad-${invalid.replace(/[^a-z0-9]/gi, '_')}.yml`,
      );
      const harness = dshHarness(file, profileFile);
      assert.equal(authStatusFor(harness, {}), 'ready', `非法 apiKeyEnv=${invalid} 应保守降级`);
      assert.deepEqual(credentialConflictKeys(harness, {}), [], `非法 apiKeyEnv=${invalid} 不报冲突`);
    }
  });
});

test('dsh 凭据：refs 段只读到自己的键，结果是 null-prototype 对象', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, '.credentials.yaml');
  const lines = ['refs:', '  DEEPSEEK_API_KEY: sk-a', 'other:', '  DEEPSEEK_API_KEY: sk-b', ''];
  writeFileSync(file, lines.join(String.fromCharCode(10)), 'utf8');
  const refs = readCredentialRefs(file, ['DEEPSEEK_API_KEY']);
  assert.equal(refs.DEEPSEEK_API_KEY, 'sk-a');
  assert.equal(Object.getPrototypeOf(refs), null);
  assert.equal(Object.hasOwn(refs, 'constructor'), false);
});

test('dsh 预设：凭据检查与模型 overlay 共用同一份 providerFrom 声明', () => {
  const dsh = PRESETS.find((item) => item.id === 'dsh');
  assert.deepEqual(dsh.auth.credentialRefs.providerFrom, dsh.modelPatch.providerFrom);
  assert.equal(dsh.auth.credentialRefs.defaultKey, 'DEEPSEEK_API_KEY');
});

test('dsh profile：受限读取拒绝超大文件/目录/符号链接，正常文件可读', (t) => {
  const dir = tempDir(t);
  const normal = path.join(dir, 'normal.yml');
  writeFileSync(normal, 'providers:\n', 'utf8');
  assert.equal(readBoundedRegularFile(normal), 'providers:\n');
  assert.equal(readBoundedRegularFile(path.join(dir, 'missing.yml')), null);

  const big = path.join(dir, 'big.yml');
  writeFileSync(big, 'x'.repeat(MAX_TEXT_FILE_BYTES + 1), 'utf8');
  assert.equal(readBoundedRegularFile(big), null);
  assert.equal(readBoundedRegularFile(dir), null);
  assert.equal(readCredentialRefs(big, ['DEEPSEEK_API_KEY']), null);
  assert.equal(readCredentialRefs(dir, ['DEEPSEEK_API_KEY']), null);

  let linked = false;
  const link = path.join(dir, 'link.yml');
  try {
    symlinkSync(normal, link, 'file');
    linked = true;
  } catch {
    /* Windows 无创建文件符号链接权限时由 macOS CI 覆盖 */
  }
  if (linked) {
    assert.equal(readBoundedRegularFile(link), null, '符号链接 profile 不应被跟随读取');
  }

  // runner 侧读取同样受 512 KiB 上限保护：超限 profile 回落 fallback，不生成 overlay。
  const profile = path.join(dir, 'cordis.patch.yml');
  writeFileSync(
    profile,
    ['- id: llm-pi-ai', '  config:', '    providers:', '      westlake:', '        models:']
      .concat(['        - id: deepseek-flash'])
      .join('\n') +
      '\n' +
      'x'.repeat(MAX_TEXT_FILE_BYTES),
    'utf8',
  );
  const spec = { providerFrom: { file: profile, id: 'agent-default-model', fallback: 'deepseek-official' } };
  assert.equal(dshProviderFrom(spec, 'deepseek-flash'), 'deepseek-official');
  assert.equal(providerApiOf(spec, 'westlake'), '');
  assert.equal(providerOverlay(spec, 'westlake', 'https://new.example/v1'), '');
});

test('dsh profile：带引号的 provider 键在解析与 overlay 中统一归一化', (t) => {
  const dir = tempDir(t);
  const file = writeProfile(dir, [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      "westlake":',
    '        apiKeyEnv: WESTLAKE_API_KEY',
    '        api: openai-completions',
    '        models:',
    '        - id: deepseek-flash',
  ]);
  const text = readFileSync(file, 'utf8');
  const providers = listProviders(text);
  assert.equal(providers.length, 1);
  assert.equal(providers[0].name, 'westlake');
  assert.equal(providers[0].apiKeyEnv, 'WESTLAKE_API_KEY');
  assert.equal(providerKeyOf('      "westlake":'), 'westlake');
  assert.equal(providerKeyOf("      'westlake':"), 'westlake');
  assert.equal(providerKeyOf('      westlake'), '');

  const spec = { providerFrom: { file, id: 'agent-default-model', fallback: 'deepseek-official' } };
  assert.equal(dshProviderFrom(spec, 'deepseek-flash'), 'westlake');
  assert.equal(providerApiOf(spec, 'westlake'), 'openai-completions');
  const overlay = providerOverlay(spec, 'westlake', 'https://new.example/v1');
  assert.ok(
    overlay.includes('baseURL: "https://new.example/v1"'),
    '带引号 provider 键也应命中并写入 baseURL',
  );
  assert.ok(overlay.includes('"westlake":'));
});
