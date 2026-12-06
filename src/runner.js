import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { HOME_DATA_DIR, StreamRedactor } from './util.js';
import { expandHome, isWindowsShim } from './registry.js';
import { createStreamParser } from './parsers.js';

const MAX_OUTPUT_CHARS = 2_000_000;
const IS_WIN = process.platform === 'win32';

// 认得出「没登录/没凭据/模型没配好」的短讯息。限制长度是为了避免把正常分析里
// 出现的 401、unauthorized 之类的词误判成失败。
//
// 「模型没配好」这一类必须一起认出来：CLI 遇到配置缺失时照样以 0 退出，
// 只把一句报错当正文打出来（实测 WorkBuddy：`Custom model custom-local:xxx
// has no endpoint url configured…`）。不拦下来，这句话就会被当成某位 Agent 的
// 发言，一路汇总进最终答案，用户看到的是一份「有条有理的胡说」。
const SETUP_FAILURE = /(authentication required|please use \/login|not logged in|missing_credential|no api key|invalid api key|api key not set|unauthorized|has no endpoint url configured|no endpoint url|model not configured|invalid model)/i;

function looksLikeSetupFailure(text) {
  const value = String(text || '').trim();
  if (!value || value.length > 600) return false;
  return SETUP_FAILURE.test(value);
}

/**
 * 解释器类命令：参数会被当成代码/脚本解析。
 *
 * `.cmd`/`.bat` 已经从 shim 分支强制走 stdin，但 `cmd.exe` / `powershell.exe`
 * 本身不是 shim，`isWindowsShim()` 认不出来。用户若把它们配成自定义 Harness
 * 的命令、再把 `{prompt}` 放进 args，模型输出就会成为一段被执行的脚本。
 * 这里按 basename 识别，一律改走 stdin。
 */
const INTERPRETER = /^(?:cmd|powershell|pwsh|bash|sh|zsh|dash|ksh|wsl|node|nodejs|python|pythonw|python3|perl|ruby|php|deno|bun|java|dotnet)(?:\.exe)?$/i;

function isInterpreter(file) {
  const base = String(file || '').split(/[\\/]/).pop() || '';
  return INTERPRETER.test(base);
}

/** 只用于配置里的静态参数；用户指令永远不会走这个函数。 */
function quoteStaticArg(arg) {
  const text = String(arg);
  // cmd.exe 没有可靠的引号转义方式，遇到就直接拒绝，不去猜。
  // `%` 也一并拒绝：`%%` 只在批处理文件内部才还原成 `%`，经 `cmd /d /s /c`
  // 执行时会原样留下两个百分号，而 `%VAR%` 仍会被展开成环境变量值——那里面
  // 正是 runtimeSecrets() 注入的密钥。转义不了就 fail closed。
  // 配置层已经过滤过一遍，这里是纵深防御：即便有路径绕过配置校验也注入不进来。
  if (/["\r\n\0%]/.test(text)) {
    throw new Error('参数含无法安全转义的字符（引号、换行或 %）');
  }
  return `"${text}"`;
}

/**
 * 从用户自己的 dsh profile 补丁里读出默认 provider。
 *
 * 为什么要读：`--patch` 覆盖 `config` 是整块替换语义，provider 与 model 必须
 * 一起给，少一个整个插件就起不来。写死一个 `deepseek-official` 在多数机器上
 * 都对，但用户若在自己的 profile 里换过 provider，写死就会把他改回去。
 *
 * 只读一个几十字节的 YAML，不启子进程；读不到就回落到出厂默认值。
 */
function dshProviderFrom(spec) {
  const hint = spec?.providerFrom;
  if (!hint) return '';
  const file = expandHome(hint.file || '');
  if (!file) return hint.fallback || '';
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return hint.fallback || '';
  }
  // 只要这一个条目：按「一行一个 - 开头」切块，找 id 对得上的那一块。
  // 不引 YAML 解析器——这里要取的只是同一块里的一个标量。
  const head = new RegExp(`(?:^|\\n)\\s*id:\\s*["']?${hint.id}["']?\\s*(?:\\n|$)`);
  const provider = new RegExp('(?:^|[\\s{,])provider:\\s*["\']?([A-Za-z0-9_.-]{1,60})');
  for (const block of text.split(/^\s*-\s+(?=id:)/m)) {
    if (!head.test(block)) continue;
    const matched = provider.exec(block);
    if (matched) return matched[1];
  }
  return hint.fallback || '';
}

/**
 * 把模型名写成一份 overlay，供 `--patch` 读。
 *
 * 有些 CLI（dsh）既没有模型环境变量，也没有 `--model` 参数：模型是它自己
 * profile 配置里的一项。要按次覆盖，只能叠一层 patch 文件。
 *
 * 文件写在数据目录而不是工作目录：它是调用参数的一部分，不该出现在用户的
 * 仓库里，也不该因为换工作目录就失效。内容没变就不重写，避免每次运行都动盘。
 *
 * @returns {string} 可以交给 `--patch` 的绝对路径；不需要或写不出来时是空串。
 */
function modelPatchPath(harness, model) {
  const spec = harness.modelPatch;
  if (!spec || !model) return '';
  // 文件名来自预设，这里再挡一次路径分隔符：拼进 --patch 的东西必须是一个
  // 我们自己生成的固定名字，不能有任何来自外部的成分。
  const file = String(spec.file || '');
  if (!/^[A-Za-z0-9_-]{1,40}\.ya?ml$/.test(file)) return '';
  const template = typeof spec.yaml === 'string' ? spec.yaml : '';
  if (!template.includes('{model}')) return '';

  const provider = dshProviderFrom(spec);
  if (template.includes('{provider}') && !provider) return '';

  const dir = path.join(HOME_DATA_DIR, 'patches');
  const target = path.join(dir, file);
  const content = template
    .replace(/\{provider\}/g, provider)
    .replace(/\{model\}/g, model);
  try {
    mkdirSync(dir, { recursive: true });
    let current = '';
    try {
      current = readFileSync(target, 'utf8');
    } catch {
      /* 还没有这个文件，照常写 */
    }
    if (current !== content) writeFileSync(target, content, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // 写不进去就别塞一个不存在的路径给 CLI：那会让它直接报「读不到 overlay」，
    // 而用户看到的是「模型名填了却跑不起来」。不生效至少还是能跑。
    return '';
  }
  return target;
}

/**
 * 把预设描述翻译成一次真实调用。
 *
 * 安全约束：
 * - 永远 shell:false。原生 exe 直接 argv 传参，不存在 shell 解析。
 * - Windows 的 .cmd/.bat 无法被 Node 直接 spawn，只能经由 cmd.exe；
 *   此时指令强制改走 stdin，命令行里只剩配置文件里的静态参数。
 * - 解释器类命令（cmd.exe / powershell.exe / node / python…）同样强制走
 *   stdin，理由见 isInterpreter()。
 */
export function buildInvocation(harness, prompt) {
  const model = typeof harness.model === 'string' ? harness.model : '';
  const resolved = harness.resolvedCommand || harness.command;
  const shim = IS_WIN && isWindowsShim(resolved);
  const interpreter = isInterpreter(resolved);
  const promptMode = (shim || interpreter)
    ? 'stdin'
    : (harness.promptMode === 'stdin' ? 'stdin' : 'arg');
  const hasPromptPlaceholder = harness.args.some((arg) => String(arg).includes('{prompt}'));
  const useStdin = promptMode === 'stdin' || !hasPromptPlaceholder;

  // 模型补丁的开关必须排在任务文本之前：`dsh headless <flags> <task…>` 里
  // 任务之后的一切都会被当成任务内容，追加开关等于把参数念给模型听。
  const patchFile = modelPatchPath(harness, model);
  const patchArgs = patchFile ? [harness.modelPatch.flag || '--patch', patchFile] : [];

  const args = [];
  // 指令在参数里的位置。走 stdin 时这个位置会被跳过，但仍要记住它——
  // 后面插开关时要插在「指令本该在的地方」，不能插到别人后面。
  let promptAt = -1;
  for (const raw of harness.args) {
    const text = String(raw).replace(/\{model\}/g, model);
    if (!text.includes('{prompt}')) {
      args.push(text);
      continue;
    }
    promptAt = args.length;
    if (!useStdin) args.push(text.replace(/\{prompt\}/g, prompt));
  }
  if (promptAt === -1) promptAt = args.length;

  if (patchArgs.length) {
    // 有的 CLI 对开关顺序敏感：dsh 的 --patch 是启动器的选项，排在
    // --permission-mode 之后就会被当成未知选项直接报错。所以允许预设声明
    // 「插到哪些开关前面」，没声明就插在指令前面。
    let at = promptAt;
    for (const flag of harness.modelPatch.before || []) {
      const found = args.indexOf(flag);
      if (found !== -1 && found < at) at = found;
    }
    args.splice(at, 0, ...patchArgs);
  }
  // 没写 {prompt} 又不用 stdin 时，指令会被彻底丢掉；这种配置在 runner 之外
  // 已经拦过，这里不重复处理。

  if (shim) {
    const line = [resolved, ...args].map(quoteStaticArg).join(' ');
    return {
      command: process.env.ComSpec || 'cmd.exe',
      // /v:off 显式关掉延迟展开：`!VAR!` 在开启时同样会被替换，
      // 静态参数里出现感叹号时不该有意外的展开行为。
      args: ['/d', '/s', '/v:off', '/c', `"${line}"`],
      windowsVerbatimArguments: true,
      stdioPrompt: useStdin,
      shim: true,
    };
  }

  return {
    command: resolved,
    args,
    windowsVerbatimArguments: false,
    stdioPrompt: useStdin,
    shim: false,
  };
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (IS_WIN) {
    // CLI 通常会再派生孙进程，必须整棵树一起收掉。
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
      shell: false,
    });
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* 进程已经退出 */
    }
  }
}

/**
 * 执行一次 harness 调用，边跑边把脱敏后的输出交给 onChunk。
 * 该函数不会抛出：所有失败都收敛成 status/error，避免编排层被异常打断。
 *
 * secrets 只用于 auth.mode==='env' 的 Harness：用户在设置里填的模型密钥
 * 在这里注入子进程环境，是这个值唯一的去向。
 *
 * extraEnv 是编排层算出来的临时变量（目前只有协议转译的端点地址），
 * 优先级高于预设里的同名变量：否则 CLI 还是直奔网关，转译层白开。
 */
export function executeHarness({ harness, prompt, cwd, timeoutMs, signal, onChunk, secrets, extraEnv }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const redactor = new StreamRedactor();

    let invocation;
    try {
      invocation = buildInvocation(harness, prompt);
    } catch (error) {
      // 参数被判为不安全；收敛成一次失败的 step，不要让异常打断整个编排。
      resolve({
        status: 'failed',
        exitCode: null,
        output: '',
        error: `调用参数不合法：${error.message}`,
        durationMs: Date.now() - startedAt,
        truncated: false,
        stdinMode: false,
        shim: false,
      });
      return;
    }

    let output = '';
    let truncated = false;
    let timedOut = false;
    // 最后一次收到字节的时刻：用来区分「一直在吐字，只是没吐完」和
    // 「从头到尾一个字没有」。两者都是超时，但用户该做的事完全不同。
    let lastDataAt = startedAt;
    let settled = false;
    let timer = null;
    let parser = null;

    const env = {
      ...process.env,
      NO_COLOR: '1',
      FORCE_COLOR: '0',
      TERM: 'dumb',
      CI: '1',
      ICOLINK_CHILD: '1',
    };
    // 父进程可能正以 Electron 的 node 模式运行，别把这个开关传染给普通 CLI。
    delete env.ELECTRON_RUN_AS_NODE;
    // 预设声明的环境变量优先级最高。
    if (harness.env && typeof harness.env === 'object') Object.assign(env, harness.env);

    // 转译层给的端点要盖过预设里的地址，否则子进程还是直连网关。
    if (extraEnv && typeof extraEnv === 'object') {
      for (const [key, value] of Object.entries(extraEnv)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
        if (typeof value !== 'string' || !value) continue;
        env[key] = value;
      }
    }

    // 用户在设置里填的模型密钥：只进这一个子进程的环境，且用户显式配置的值
    // 要盖过进程继承来的同名变量，否则会出现「界面说已配置、跑起来还是旧 key」。
    if (secrets && typeof secrets === 'object') {
      for (const [key, value] of Object.entries(secrets)) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
        if (typeof value !== 'string' || !value) continue;
        env[key] = value;
      }
    }

    // 桌面应用里 process.execPath 是 icolink.exe。WorkBuddy 的 Node 入口若按默认
    // 方式启动，会被当成「再开一个应用」而立刻失败；只有确实在跑 Electron 本体时才打开这个开关。
    const sameBinary = invocation.command === process.execPath
      || (IS_WIN && String(invocation.command).toLowerCase() === String(process.execPath).toLowerCase());
    if (process.versions.electron && sameBinary) env.ELECTRON_RUN_AS_NODE = '1';

    // 绝不把指挥台自己的令牌交给子进程（含旧版本遗留的变量名）。
    for (const key of ['ICOLINK_TOKEN', 'ICOLINK_AUTH_TOKEN', 'CONDUCTOR_TOKEN', 'CONDUCTOR_AUTH_TOKEN']) {
      delete env[key];
    }

    /** 把解析器残余也放出去；解析器没建时按纯文本处理。 */
    const flushRest = () => {
      const segments = [];
      const rest = redactor.flush();
      if (rest) {
        if (parser) segments.push(...parser.push(rest));
        else segments.push({ stream: 'out', text: rest });
      }
      if (parser) segments.push(...parser.flush());
      for (const segment of segments) {
        if (!segment.text) continue;
        output += segment.text;
        onChunk?.(segment.text, segment.stream);
      }
    };

    const finish = (status, exitCode, error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      flushRest();
      resolve({
        status,
        exitCode: typeof exitCode === 'number' ? exitCode : null,
        output: output.slice(0, MAX_OUTPUT_CHARS),
        error: error || '',
        durationMs: Date.now() - startedAt,
        truncated,
        stdinMode: invocation.stdioPrompt,
        shim: invocation.shim,
      });
    };

    const onAbort = () => killTree(child);
    signal?.addEventListener?.('abort', onAbort, { once: true });

    let child;
    try {
      child = spawn(invocation.command, invocation.args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        detached: !IS_WIN,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish('failed', null, `无法启动进程：${error.message}`);
      return;
    }

    parser = createStreamParser(harness.streamFormat);

    const emit = (text, streamName) => {
      if (!text) return;
      if (output.length >= MAX_OUTPUT_CHARS) {
        truncated = true;
        killTree(child);
        return;
      }
      const room = MAX_OUTPUT_CHARS - output.length;
      output += text.slice(0, room);
      if (text.length > room) {
        truncated = true;
        killTree(child);
      }
      onChunk?.(text, streamName);
    };

    const collect = (streamName) => (buffer) => {
      const safe = redactor.push(buffer.toString('utf8'));
      if (!safe) return;
      lastDataAt = Date.now();
      if (streamName === 'err') {
        // stderr 不参与结构化解析，否则一半的行会因为不是 JSON 被当成正文。
        emit(safe, 'err');
        return;
      }
      for (const segment of parser.push(safe)) emit(segment.text, segment.stream);
    };

    child.stdout?.on('data', collect('out'));
    child.stderr?.on('data', collect('err'));

    child.on('error', (error) => {
      if (error && error.code === 'ENOENT') {
        finish('failed', null, `找不到命令：${invocation.command}`);
        return;
      }
      finish('failed', null, `进程错误：${error.message}`);
    });

    child.on('close', (code) => {
      // 先把脱敏/解析缓冲里的残片放出来：不少 CLI 的最后一行没有换行符，
      // 不先冲掉，output 在这一刻还是空的，会被下面的判断误判成「没有输出」。
      flushRest();
      if (signal?.aborted) {
        finish('cancelled', code, '已取消');
        return;
      }
      if (timedOut) {
        const seconds = Math.round(timeoutMs / 1000);
        const silent = Math.round((Date.now() - lastDataAt) / 1000);
        // 空输出和「说了一半」不是一回事：前者多半卡在模型或网络上，
        // 后者往往是这一步真的需要更长时间。只写「超时」会让两种都无从下手。
        finish('failed', code, output.trim()
          ? `超时（${seconds} 秒）：已产出 ${output.length} 字，最后 ${silent} 秒没有新内容，已终止进程树`
          : `超时（${seconds} 秒）：全程没有任何输出（进程一直在等，最后 ${silent} 秒仍无字节），已终止进程树`);
        return;
      }
      if (truncated) {
        finish('failed', code, '输出超过 2 MB 上限，已终止');
        return;
      }
      if (code !== 0) {
        finish('failed', code, `进程退出码 ${code}`);
        return;
      }
      // 未登录、缺凭据、模型没配好时，不少 CLI 照样以 0 退出，只在输出里留一句提示。
      // 这种「假成功」会把协作结论和汇总都带偏，必须按失败上报。
      if (looksLikeSetupFailure(output)) {
        finish('failed', code, '这个 Harness 还没就绪（登录、凭据或模型配置缺一项），本次没有拿到真正的产出');
        return;
      }
      if (!output.trim()) {
        // 空输出的原因不止一种，别一律往 stdin 上推。指令走 argv 的 CLI 根本
        // 不经过 stdin，提示它「不支持 stdin」只会把排查引到错误的方向。
        finish('empty', code, invocation.stdioPrompt
          ? '没有输出。指令是从 stdin 送进去的，这个 Harness 可能不读 stdin。'
          : '没有输出。进程正常退出但一个字都没写：可能是模型侧拒答，或者 CLI 中途结束了这一轮。');
        return;
      }
      finish('ok', code, '');
    });

    timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, Math.max(5_000, timeoutMs));

    child.stdin?.on('error', () => {
      /* 子进程提前退出时写 stdin 会 EPIPE，忽略即可 */
    });

    if (invocation.stdioPrompt) {
      child.stdin?.end(prompt.endsWith('\n') ? prompt : `${prompt}\n`, 'utf8');
    } else {
      child.stdin?.end();
    }
  });
}
