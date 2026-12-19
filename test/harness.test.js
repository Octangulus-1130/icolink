/* Harness 级隔离：环境变量与指令传输。
 *
 * 这两件事的共同点是「默认值就是安全边界」：
 * - 环境变量：不点名就一个都不给，点名也要逐个 Harness 给。
 * - 指令传输：默认走 stdin，不进 argv，不上进程列表。
 *
 * 测试直接盯「子进程最终拿到什么」，而不是配置里写了什么——配置写对、
 * 合并时丢掉，才是这类问题最常见的形态。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { HIGH_PRIVILEGE_ENV, buildChildEnv, buildInvocation, executeHarness } from '../src/runner.js';

/** 临时改 process.env，结束后原样恢复（含「本来不存在」）。 */
function withEnv(pairs, fn) {
  const saved = new Map();
  for (const [key, value] of Object.entries(pairs)) {
    saved.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/**
 * 按名字取环境变量，大小写不敏感。
 *
 * `buildChildEnv` 把 `process.env` 的键**原样**拷出来，这是对的：POSIX 上
 * `http_proxy` 与 `HTTP_PROXY` 是两个不同的变量，折叠会串味。但 Windows 上
 * 这个键实际就叫 `Path`，而普通对象不做大小写折叠——于是 `env.PATH` 取不到值。
 * 断言时按小写找键，两边都能过。
 */
function envValue(env, name) {
  const key = Object.keys(env).find((item) => item.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

function harness(patch = {}) {
  return {
    id: 'test-agent',
    name: '测试 Agent',
    monogram: 'TA',
    command: 'my-agent',
    args: ['run', '{prompt}'],
    streamFormat: 'plain',
    ...patch,
  };
}

/* ── S-109：环境变量隔离 ─────────────────────────────── */

test('S-109 默认不继承 SSH_AUTH_SOCK 与 GIT_SSH_COMMAND', () => {
  withEnv(
    {
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      GIT_SSH_COMMAND: 'ssh -i /home/me/.ssh/id_ed25519',
    },
    () => {
      const env = buildChildEnv({ harness: harness(), passthrough: [] });
      assert.equal(env.SSH_AUTH_SOCK, undefined, 'SSH agent 是高权限变量，默认不能给');
      assert.equal(env.GIT_SSH_COMMAND, undefined, 'GIT_SSH_COMMAND 是一段命令，默认不能给');
      // 基础变量要留着，而且留的必须是父进程那一份：子进程连 CLI 都找不到时，
      // 报错会是一句「spawn my-agent ENOENT」，看起来像配置错，其实是 PATH 丢了。
      // 两平台都会追加常见安装目录（POSIX 还有登录 shell PATH；Windows 是 npm
      // 全局 / pnpm / cargo / scoop 等），但父进程原有的 PATH 段必须原样排在最前面。
      const parentPath = envValue(process.env, 'PATH') || '';
      const childPath = envValue(env, 'PATH') || '';
      const parentSegments = parentPath
        .split(path.delimiter)
        .map((segment) => segment.trim())
        .filter(Boolean);
      // 父 PATH 里可能自己就有重复段（CI runner 的 PATH 就出现过两处 /snap/bin），
      // 补全时会去重；按首次出现的相对顺序逐个找得到即可。
      const uniqueParent = parentSegments.filter(
        (segment, index) => parentSegments.indexOf(segment) === index,
      );
      const childSegments = childPath.split(path.delimiter);
      assert.deepEqual(
        childSegments.slice(0, uniqueParent.length),
        uniqueParent,
        '父进程原有的 PATH 段必须原样排在最前面（补全目录只能追加在后）',
      );
    },
  );
});

test('S-109 只有该 Harness 显式授权时才注入高权限变量，别的 Harness 不受影响', () => {
  withEnv({ SSH_AUTH_SOCK: '/tmp/agent.sock' }, () => {
    const allowed = buildChildEnv({ harness: harness({ envPassthrough: ['SSH_AUTH_SOCK'] }) });
    assert.equal(allowed.SSH_AUTH_SOCK, '/tmp/agent.sock');

    const other = buildChildEnv({ harness: harness({ id: 'other' }) });
    assert.equal(other.SSH_AUTH_SOCK, undefined, '授权不能串到另一个 Harness');
    // 旧的全局参数仍然只是「直接调用 buildChildEnv 时的补充」，不代表配置里还有全局表。
    const legacyParam = buildChildEnv({ harness: harness({ id: 'other' }), passthrough: ['SSH_AUTH_SOCK'] });
    assert.equal(legacyParam.SSH_AUTH_SOCK, '/tmp/agent.sock');
  });
});

test('S-109 envBlocked 优先于系统白名单：可以按 Harness 摘掉代理', () => {
  withEnv({ HTTP_PROXY: 'http://127.0.0.1:7890', HTTPS_PROXY: 'http://127.0.0.1:7890' }, () => {
    const env = buildChildEnv({ harness: harness({ envBlocked: ['HTTP_PROXY'] }) });
    assert.equal(env.HTTP_PROXY, undefined, '黑名单里的变量即便是白名单也要摘掉');
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7890', '没点名的变量不受影响');
  });
});

test('S-109 同一个变量同时出现在两份清单里：按黑名单算', () => {
  withEnv({ HTTP_PROXY: 'http://127.0.0.1:7890' }, () => {
    const env = buildChildEnv({
      harness: harness({ envPassthrough: ['HTTP_PROXY'], envBlocked: ['http_proxy'] }),
    });
    assert.equal(env.HTTP_PROXY, undefined, '加白不能把刚被摘掉的变量又打开');
  });
});

test('S-109 执行类变量即便点名也不透传（NODE_OPTIONS / NODE_PATH / ELECTRON_*）', () => {
  withEnv(
    {
      NODE_OPTIONS: '--require ./evil.js',
      NODE_PATH: '/tmp/modules',
      ELECTRON_RUN_AS_NODE: '1',
    },
    () => {
      const env = buildChildEnv({
        harness: harness({ envPassthrough: ['NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE'] }),
      });
      assert.equal(env.NODE_OPTIONS, undefined);
      assert.equal(env.NODE_PATH, undefined);
      assert.equal(env.ELECTRON_RUN_AS_NODE, undefined, '预设注入的开关不能被父进程的同名变量顶掉');
    },
  );
});

test('S-109 高权限变量清单只由 runner 维护，界面不另抄一份', async () => {
  assert.deepEqual([...HIGH_PRIVILEGE_ENV].sort(), ['GIT_SSH_COMMAND', 'SSH_AUTH_SOCK']);
  // 界面通过 /api/state 拿这份清单。前端一旦自己复制一份常量，两边就会
  // 各走各的：界面不再警告，服务端还在按旧名单放行，谁也不会发现。
  const { readFileSync } = await import('node:fs');
  const appSource = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  // Batch 4c：/api/state 的落地已迁到 app/session-list.js；这里跟着看真正
  // 消费清单的地方，同时确认主入口没有另抄一份常量。
  const stateSource = readFileSync(new URL('../public/app/session-list.js', import.meta.url), 'utf8');
  assert.doesNotMatch(appSource, /^\s*const\s+HIGH_PRIVILEGE_ENV\s*=/m);
  assert.doesNotMatch(stateSource, /^\s*const\s+HIGH_PRIVILEGE_ENV\s*=/m);
  assert.match(stateSource, /state\.highPrivilegeEnv/);
});

/* ── S-110：指令传输 ─────────────────────────────────── */

test('S-110 promptTransport=stdin：指令不进 argv', () => {
  const inv = buildInvocation(harness({ promptTransport: 'stdin' }), '这是一段很长的任务正文');
  assert.equal(inv.stdioPrompt, true);
  assert.deepEqual(inv.args, ['run'], '命令行里不能留下任何指令内容');
});

test('S-110 promptTransport=argv：指令原样进入 argv，特殊字符不被截断或改写', () => {
  const prompt = '第一行\n第二行 "双引号" 与 \'单引号\'\n100% $(whoami) `id` & | > <';
  const inv = buildInvocation(harness({ promptTransport: 'argv' }), prompt);
  assert.equal(inv.stdioPrompt, false);
  assert.equal(inv.args[0], 'run');
  assert.equal(inv.args[1], prompt, 'argv 是数组元素，不经过 shell，必须逐字保留');
});

test('S-110 旧字段 promptMode=arg 仍按 argv 处理，老配置不会失效', () => {
  const inv = buildInvocation(harness({ promptMode: 'arg' }), '旧配置');
  assert.equal(inv.stdioPrompt, false);
  assert.equal(inv.args[1], '旧配置');
});

test('S-110 解释器命令强制 stdin：即便声明了 argv 也不把指令拼进命令行', () => {
  // 不要用 `process.execPath` 当「解释器」的样本：判断是按 basename 做的，
  // 而 node 未必叫 node（Electron 起的进程里它叫 `DeepSeek Harness.exe`，
  // 那时这条用例会与断言无关地变红）。这里只调 buildInvocation，不 spawn，
  // 所以直接写名字即可。
  const command = process.platform === 'win32' ? 'node.exe' : 'node';
  const inv = buildInvocation(
    harness({
      command,
      args: ['-e', 'console.log(1)', '{prompt}'],
      promptTransport: 'argv',
    }),
    'rm -rf /',
  );
  assert.equal(inv.stdioPrompt, true);
  assert.ok(!inv.args.includes('rm -rf /'));
});

test('S-110 子进程提前退出：写 stdin 得到 EPIPE 时不产生未捕获异常', { timeout: 30_000 }, async () => {
  // 子进程立刻退出，父进程随后写入 200 KB 指令 —— 这正是 EPIPE 的触发条件。
  const result = await executeHarness({
    harness: harness({
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      promptTransport: 'stdin',
    }),
    prompt: 'x'.repeat(200_000),
    cwd: process.cwd(),
    envPassthrough: [],
  });
  // 「空输出」不再是独立状态：它是 FAILED 里原因可分辨的一种。界面照旧
  // 显示「无输出」，判断逻辑读 reason，不再需要第二套状态名。
  assert.equal(result.state, 'FAILED');
  assert.equal(result.reason, 'empty_output');
});

/* ── 模型参数（modelArgs）：选了才追加，不选就沿用 CLI 自身配置 ── */

test('modelArgs：不选模型时不追加任何参数，完全沿用 CLI 自己的配置', () => {
  const inv = buildInvocation(
    harness({ args: ['exec', '{prompt}'], modelArgs: ['-m', '{model}'] }),
    '做件事',
  );
  assert.deepEqual(inv.args, ['exec', '做件事']);
});

test('modelArgs：子命令之后、指令之前追加（codex exec -m … / opencode run --model …）', () => {
  const codex = buildInvocation(
    harness({ args: ['exec', '{prompt}'], modelArgs: ['-m', '{model}'], model: 'gpt-5-codex' }),
    '做件事',
  );
  assert.deepEqual(codex.args, ['exec', '-m', 'gpt-5-codex', '做件事']);
  const opencode = buildInvocation(
    harness({
      args: ['run', '--standalone', '{prompt}'],
      modelArgs: ['--model', '{model}'],
      model: 'anthropic/claude-sonnet-4-5',
    }),
    '做件事',
  );
  assert.deepEqual(opencode.args, [
    'run',
    '--model',
    'anthropic/claude-sonnet-4-5',
    '--standalone',
    '做件事',
  ]);
});

test('modelArgs：插在选项之前，不会把 -p 和它的 prompt 值拆开（cursor / qwen）', () => {
  const inv = buildInvocation(
    harness({ args: ['-p', '{prompt}'], modelArgs: ['--model', '{model}'], model: 'gpt-5' }),
    '做件事',
  );
  assert.deepEqual(inv.args, ['--model', 'gpt-5', '-p', '做件事']);
});

test('modelArgs：参数里已有 {model} 占位符时不重复追加；模型名含危险字符时 fail-closed', () => {
  const placeholder = buildInvocation(
    harness({
      args: ['exec', '--model', '{model}', '{prompt}'],
      modelArgs: ['-m', '{model}'],
      model: 'gpt-5',
    }),
    '做件事',
  );
  assert.deepEqual(placeholder.args, ['exec', '--model', 'gpt-5', '做件事']);
  // 配置层已经过滤过模型名；这里再挡一层，绝不把引号 / % / 换行拼进命令行。
  for (const bad of ['a"b', 'a%b', 'a\nb']) {
    const inv = buildInvocation(
      harness({ args: ['exec', '{prompt}'], modelArgs: ['-m', '{model}'], model: bad }),
      '做件事',
    );
    assert.deepEqual(inv.args, ['exec', '做件事'], `危险模型名不应被追加：${JSON.stringify(bad)}`);
  }
});

test('modelArgs：用户自己在 args 里写了 -m / --model 时不再重复追加', () => {
  const longForm = buildInvocation(
    harness({ args: ['exec', '--model', 'foo', '{prompt}'], modelArgs: ['-m', '{model}'], model: 'bar' }),
    '做件事',
  );
  assert.deepEqual(longForm.args, ['exec', '--model', 'foo', '做件事']);
  const equalsForm = buildInvocation(
    harness({ args: ['exec', '--model=foo', '{prompt}'], modelArgs: ['-m', '{model}'], model: 'bar' }),
    '做件事',
  );
  assert.deepEqual(equalsForm.args, ['exec', '--model=foo', '做件事']);
});

test('modelArgs：stdin 模式下同样只追加模型参数，不碰指令', () => {
  const inv = buildInvocation(
    harness({
      args: ['-p', '{prompt}'],
      modelArgs: ['--model', '{model}'],
      model: 'gpt-5',
      promptTransport: 'stdin',
    }),
    '做件事',
  );
  assert.equal(inv.stdioPrompt, true);
  assert.deepEqual(inv.args, ['--model', 'gpt-5', '-p']);
});

test('modelArgs：Windows 的 .cmd shim 下模型参数照常经 cmd.exe 引用', () => {
  if (process.platform !== 'win32') return;
  const inv = buildInvocation(
    harness({
      command: 'C:\\tools\\agent.cmd',
      args: ['-p', '{prompt}'],
      modelArgs: ['--model', '{model}'],
      model: 'gpt-5',
    }),
    '做件事',
  );
  assert.equal(inv.shim, true);
  assert.equal(inv.stdioPrompt, true);
  assert.match(inv.args.at(-1), /"--model" "gpt-5" "-p"/);
  assert.ok(!inv.args.join(' ').includes('做件事'));
});

/* ── ensureFlags：预设声明的必带开关（Codex 的非 Git 目录场景） ── */

test('ensureFlags：用户覆盖的 args 缺必带开关时补在 prompt 之前，已有不重复', () => {
  // 旧配置覆盖 args 为 ['exec', '{prompt}']：启动时补 --skip-git-repo-check。
  const old = buildInvocation(
    harness({ args: ['exec', '{prompt}'], ensureFlags: ['--skip-git-repo-check'] }),
    '做件事',
  );
  assert.deepEqual(old.args, ['exec', '--skip-git-repo-check', '做件事']);

  // 与 modelArgs 同时生效：模型开关先插，必带开关仍在 prompt 之前。
  const modeled = buildInvocation(
    harness({
      args: ['exec', '{prompt}'],
      modelArgs: ['-m', '{model}'],
      ensureFlags: ['--skip-git-repo-check'],
      model: 'gpt-5-codex',
    }),
    '做件事',
  );
  assert.deepEqual(modeled.args, ['exec', '-m', 'gpt-5-codex', '--skip-git-repo-check', '做件事']);

  // 新预设 args 自带该开关时不重复。
  const fresh = buildInvocation(
    harness({
      args: ['exec', '--skip-git-repo-check', '{prompt}'],
      ensureFlags: ['--skip-git-repo-check'],
    }),
    '做件事',
  );
  assert.deepEqual(fresh.args, ['exec', '--skip-git-repo-check', '做件事']);

  // 指令本身恰好叫 --skip-git-repo-check：不能当成已有开关，仍要补上。
  const flagPrompt = buildInvocation(
    harness({ args: ['exec', '{prompt}'], ensureFlags: ['--skip-git-repo-check'] }),
    '--skip-git-repo-check',
  );
  assert.deepEqual(flagPrompt.args, ['exec', '--skip-git-repo-check', '--skip-git-repo-check']);

  // 非 --flag 形状的脏值被忽略，不拼进命令行。
  const bad = buildInvocation(
    harness({ args: ['exec', '{prompt}'], ensureFlags: ['bad flag', '--ok-flag'] }),
    '做件事',
  );
  assert.deepEqual(bad.args, ['exec', '--ok-flag', '做件事']);

  // stdin 模式：指令不进 argv，必带开关仍留在静态参数里。
  const stdin = buildInvocation(
    harness({
      args: ['exec', '{prompt}'],
      ensureFlags: ['--skip-git-repo-check'],
      promptTransport: 'stdin',
    }),
    '做件事',
  );
  assert.equal(stdin.stdioPrompt, true);
  assert.deepEqual(stdin.args, ['exec', '--skip-git-repo-check']);
  assert.ok(!stdin.args.join(' ').includes('做件事'));

  // Windows .cmd shim：同样经 cmd.exe 包装，指令强制走 stdin。
  if (process.platform === 'win32') {
    const shim = buildInvocation(
      harness({
        command: 'C:\\tools\\codex.cmd',
        args: ['exec', '{prompt}'],
        ensureFlags: ['--skip-git-repo-check'],
      }),
      '做件事',
    );
    assert.equal(shim.shim, true);
    assert.equal(shim.stdioPrompt, true);
    assert.match(shim.args.at(-1), /"exec" "--skip-git-repo-check"/);
    assert.ok(!shim.args.join(' ').includes('做件事'));
  }
});

test('内置 Codex 预设：默认参数与 ensureFlags 都带 --skip-git-repo-check', () => {
  return import('../src/registry.js').then(({ PRESETS }) => {
    const codex = PRESETS.find((item) => item.id === 'codex');
    assert.deepEqual(codex.args, ['exec', '--skip-git-repo-check', '{prompt}']);
    assert.deepEqual(codex.ensureFlags, ['--skip-git-repo-check']);
    const spec = codex.entryCandidates.find((item) => typeof item === 'object');
    assert.deepEqual(spec.args, ['exec', '--skip-git-repo-check', '{prompt}']);
  });
});

test('S-110 指令不进入普通日志（console.log 里没有原文）', { timeout: 30_000 }, async () => {
  const marker = 'PROMPT-MARKER-6b1f0c';
  const seen = [];
  const original = console.log;
  console.log = (...args) => {
    seen.push(args.map(String).join(' '));
  };
  try {
    await executeHarness({
      harness: harness({
        command: process.execPath,
        args: ['-e', 'process.stdout.write("ok\\n")'],
        promptTransport: 'stdin',
      }),
      prompt: marker,
      cwd: process.cwd(),
      envPassthrough: [],
    });
  } finally {
    console.log = original;
  }
  assert.ok(
    seen.every((line) => !line.includes(marker)),
    '指令原文不该出现在任何普通日志里',
  );
});
