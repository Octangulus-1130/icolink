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
      // POSIX 上会追加常见安装目录与登录 shell PATH（macOS GUI 漏检修复），
      // 但父进程原有的 PATH 段必须原样排在最前面。
      const parentPath = envValue(process.env, 'PATH') || '';
      const childPath = envValue(env, 'PATH') || '';
      if (process.platform === 'win32') {
        assert.equal(childPath, parentPath, '基础变量仍应保留');
      } else {
        const parentSegments = parentPath.split(path.delimiter).filter(Boolean);
        // 父 PATH 里可能自己就有重复段（CI runner 的 PATH 就出现过两处 /snap/bin），
        // 补全时会去重；按首次出现的相对顺序逐个找得到即可。
        const uniqueParent = parentSegments.filter(
          (segment, index) => parentSegments.indexOf(segment) === index,
        );
        const childSegments = childPath.split(path.delimiter);
        let at = 0;
        for (const segment of uniqueParent) {
          const found = childSegments.indexOf(segment, at);
          assert.notEqual(found, -1, `原 PATH 段应保留：${segment}`);
          at = found + 1;
        }
      }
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
