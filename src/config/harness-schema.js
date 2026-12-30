/**
 * Harness 配置的纯清洗与校验（Batch 1 第四刀）。
 *
 * 这里回答的是「用户填进来的这条 Harness 配置能不能用」：命令与参数里哪些
 * 字符会破坏 cmd 命令行、环境变量名哪些属于执行类后门、接口地址与模型名
 * 如何归一化。函数不读写配置文件，也不持有实例状态；写入、备份与兼容迁移
 * 仍由 `ConfigStore` 负责。
 */

import path from 'node:path';
import { existsSync } from 'node:fs';
import os from 'node:os';
import { asStringArray, clampInt } from '../util.js';
import { PRESETS } from '../registry.js';

/**
 * 命令会被拼进 Windows 的 cmd 命令行，字符校验只能有一套标准：
 * 引号会破坏引号配对，换行与 NUL 会截断命令，`%` 会触发变量展开
 * （展开出来的正是 runtimeSecrets() 注入的密钥）。三者一律拒收。
 */
export function sanitizeCommand(value) {
  if (typeof value !== 'string') return undefined;
  const command = value.trim().slice(0, 400);
  if (!command || /[\u0000\r\n"%]/.test(command)) return undefined;
  return command;
}

/**
 * 静态参数会被拼进 Windows 的 cmd 命令行，因此在这里挡掉能改变命令结构的字符。
 * `%` 与 command 同样处理：`%%` 在 `cmd /c` 下不会还原成 `%`，`%VAR%` 却仍会
 * 展开成环境变量值。配置层挡不住的话，会出现「保存成功、一运行就抛错」。
 */
export function sanitizeStaticArgs(value) {
  const list = asStringArray(value, { maxItems: 16, maxLength: 300 });
  if (!list) return null;
  return list.filter((arg) => !/[\u0000\r\n"%]/.test(arg));
}

/**
 * 用户为某个 Harness 手选的安装目录。
 *
 * 只接受本机绝对路径（支持 ~ / ~/… 展开）；引号、%、换行与 NUL 一律拒收——
 * 这个路径会作为安装根参与布局填充，进入命令/参数，最终可能被拼进 Windows
 * 的 cmd 命令行。UNC / 设备命名空间（`\\server\share`、`\\?\…`）也拒收：
 * 扫描/读取该路径会触发远程访问，甚至卡住主线程。超长（>400）直接拒绝，
 * 不截断——截断后的路径可能指向另一个真实存在的目录。盘根（C:\、/）过宽，
 * 同样拒收。存在性由配置层在保存时单独确认：读配置时只校验格式，外接盘
 * 暂时没挂上不该丢掉用户填过的选择。
 */
export function sanitizeInstallDir(value) {
  if (typeof value !== 'string') return undefined;
  const raw = value.trim();
  if (!raw || raw.length > 400 || /[\u0000\r\n"%]/.test(raw)) return undefined;
  if (/^[\\/]{2}/.test(raw)) return undefined;
  let text = raw;
  if (raw === '~') text = os.homedir();
  else if (raw.startsWith('~/') || raw.startsWith('~\\')) text = path.join(os.homedir(), raw.slice(2));
  // `~` 展开后的路径（用户主目录）同样可能含 `%` 等字符，展开后再检一次。
  if (!text || text.length > 400 || /[\u0000\r\n"%]/.test(text)) return undefined;
  const localAbsolute =
    process.platform === 'win32'
      ? /^[A-Za-z]:[\\/]/.test(text) && path.isAbsolute(text)
      : text.startsWith('/');
  if (!localAbsolute) return undefined;
  const resolved = path.resolve(text);
  const root = path.parse(resolved).root;
  if (!root) return undefined;
  if (resolved === root || resolved.replace(/[\\/]+$/, '') === root.replace(/[\\/]+$/, '')) {
    return undefined;
  }
  return resolved;
}

/**
 * 旧版本把 `--tools ''`（完全禁用内置工具）写成了 workbuddy 预设的默认参数。
 * 用户只要点过一次保存，这个默认值就被当成「他的选择」存进 overrides.args，
 * 于是升级后预设改成 `--tools default` 也会被这条覆盖盖回去——
 * 表现就是「AI 还是只会聊天，碰不到本机文件」，而且界面上看不出任何异常。
 *
 * 判据要求「预设自己现在不禁用工具」，所以不会误伤那些真心想关掉工具的配置。
 */
export function isLegacyToolsDisabled(preset, args) {
  if (!Array.isArray(args)) return false;
  const at = args.indexOf('--tools');
  if (at === -1 || args[at + 1] !== '') return false;
  const presetAt = Array.isArray(preset?.args) ? preset.args.indexOf('--tools') : -1;
  return !(presetAt !== -1 && preset.args[presetAt + 1] === '');
}

/**
 * 指令传入方式。
 *
 * 只认 stdin / argv 两种；旧配置里的 promptMode: 'arg' 在这里归一化成
 * 'argv'，不让两个名字长期并存。返回值空串表示「没写」，由调用方决定
 * 默认值（自定义 Harness 落 stdin，内置预设落 argv）。
 */
export function sanitizePromptTransport(value) {
  if (value === 'stdin') return 'stdin';
  if (value === 'argv' || value === 'arg') return 'argv';
  return '';
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// 能改变「子进程怎么执行」的名字一律不进入任何透传清单：这个配置文件
// 任何以当前用户运行的 Harness 都能改，允许写 NODE_OPTIONS 等于给
// 「每次 spawn 都执行一段 --require 的代码」留后门。
const ENV_DENY_RE = [/^NODE_OPTIONS$/i, /^NODE_PATH$/i, /^ELECTRON_/i];

/** 环境变量名清单：去非法名、去执行类名字、去重（Windows 不区分大小写）。 */
export function sanitizeEnvNames(raw, maxItems = 32) {
  const list = asStringArray(raw, { maxItems, maxLength: 64 }) || [];
  const out = [];
  for (const name of list) {
    if (!ENV_NAME_RE.test(name)) continue;
    if (ENV_DENY_RE.some((pattern) => pattern.test(name))) continue;
    if (out.some((item) => item.toLowerCase() === name.toLowerCase())) continue;
    out.push(name);
  }
  return out;
}

/**
 * `process.execPath` 这类动态命令不能落库。
 *
 * 详情页「启动命令」输入框显示的就是 harness.command，而 workbuddy 这个预设的
 * command 正是 process.execPath（打包后是 icolink.exe 自己）。用户哪怕只想改模型名，
 * 点一次保存也会把这个绝对路径连同别的字段一起提交回来，于是 overrides 里多出一条
 * `command: C:\...\<当时的安装位置>\icolink.exe`。
 *
 * 覆盖优先级高于预设，而预设的 command 每次启动都重新取 process.execPath。
 * 结果就是：应用换了个位置安装（或旧目录被清理），覆盖仍指着空路径，
 * resolveCommand 返回 null，界面永远停在「未安装·找不到命令」——
 * 明明 CLI 本体、运行时、登录状态都是好的。
 *
 * 判据分两条，都只在「预设命令就是当前应用自己」时启用，不会误伤别的预设：
 *   1. 覆盖值与 process.execPath 同名 —— 同一次安装被搬走留下的旧路径；
 *   2. 覆盖值指向的文件已不存在 —— 无论叫什么名字，这条覆盖都已经废了，
 *      而回落到 process.execPath 一定存在，留着它只会让条目永远显示「未安装」。
 * 用户真把可执行文件放到别处并填进来时，文件存在，覆盖照常保留。
 */
export function isStaleSelfCommand(preset, value) {
  if (!preset || preset.command !== process.execPath) return false;
  if (typeof value !== 'string' || !value) return false;
  if (path.basename(value).toLowerCase() === path.basename(process.execPath).toLowerCase()) {
    return true;
  }
  return path.isAbsolute(value) && !existsSync(value);
}

/**
 * 布局占位符模板不能当作命令覆盖落库。
 *
 * 桌面应用布局（WorkBuddy / DSH / Codex 桌面版）的启动命令是 `{entry}`，由
 * materialize() 按本机安装位置填好。详情页「启动命令」输入框显示的正是它，
 * 用户只改超时/模型点保存时也会一起提交回来；若把它存成 override.command，
 * 换掉布局（卸载桌面版、改装 PATH 里的普通 CLI）后 `{entry}` 再也填不上，
 * probePlan 见到未解析的占位符直接判「未检测」，界面就永远停在「未安装」。
 * 原样提交的纯模板按「没改」处理：清掉覆盖，回落到布局默认值。
 */
export function isLayoutTemplateCommand(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text === '{entry}' || text === '{root}';
}

/**
 * 解析自定义接口地址，返回 `{ url }` 或 `{ code, message }`。
 *
 * 用 URL 解析而不是正则：正则挡不住 `http://user:pass@gw/v1`、`http://?x`、
 * `http://[` 这几种形态。其中 userinfo 必须拒——它会跟着地址进子进程环境，
 * 登录终端把它拼进临时 .cmd 时也更容易出事，而且几乎没人真想把密钥写在 URL 里。
 *
 * 这个值只会进环境变量，不会拼进命令行，所以不用挡 `%`；但引号、反斜杠与
 * 控制字符仍然拒收——它要写进 config.json，也要显示在界面上。
 */
export function parseBaseUrl(value) {
  const invalid = { code: 'invalid_base_url', message: '接口地址格式不正确，请重新填写' };
  if (typeof value !== 'string') return invalid;
  const url = value.trim();
  // 超长不做静默截断：截断后的地址可能指向另一个路径，比直接拒收更危险。
  if (!url || url.length > 400) return invalid;
  if (/[\u0000-\u001f"'\\]/.test(url)) return invalid;
  // 整串都不许有空白：URL 里不会出现裸空格，放过去多半是粘贴时带了尾随内容。
  if (/\s/.test(url)) return invalid;
  if (!/^https?:\/\//i.test(url)) {
    return { code: 'invalid_base_url', message: '接口地址必须以 http:// 或 https:// 开头' };
  }
  // 空 userinfo（`http://@gw`）解析出的 username 是空串，只看 parsed 会漏掉。
  if (/^https?:\/\/[^/?#]*@/i.test(url)) {
    return { code: 'base_url_has_credentials', message: '接口地址不能带用户名或密码' };
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return invalid;
  }
  if (!parsed.hostname) return invalid;
  if (parsed.username || parsed.password) {
    return { code: 'base_url_has_credentials', message: '接口地址不能带用户名或密码' };
  }
  // 片段对接口地址没有意义，留着只会让人以为它会被发出去。
  if (parsed.hash) return invalid;
  // 存规范化后的串：`http:///gw`、大小写混写的主机名都会在 href 里归位。
  // 校验通过的串和真正进环境变量的串必须是同一个。
  return { url: parsed.href };
}

/** 读配置时只关心「能不能用」，原因只有写入路径需要。 */
export function sanitizeBaseUrl(value) {
  const parsed = parseBaseUrl(value);
  return parsed.url;
}

/**
 * 模型名有几种落地方式：
 *   1. 写进 modelEnv 环境变量（claude / gemini / workbuddy）；
 *   2. 替换参数里的 {model}（ollama、自定义 Harness）；
 *   3. 生成一份 overlay 文件、由参数里的 --patch 叠给 CLI 自己读（dsh）；
 *   4. 由 runner 在启动时追加预设声明的 modelArgs（codex / cursor / qwen / opencode）——
 *      不填模型就不加任何参数，完全沿用 CLI 自己的配置。
 *
 * 第三种是给「不读模型名、也没有模型变量」的 Harness 准备的：以前这一类
 * 在界面上只能显示「模型请在它自己的设置里选」，等于让用户去翻另一个应用的
 * 配置文件。既然它能被一份 YAML 覆盖，就没理由不把这个入口留在协作台里。
 */
export function modelAppliesTo(harness, args) {
  if (!harness) return false;
  if (harness.modelEnv) return true;
  if (harness.modelPatch) return true;
  if (Array.isArray(harness.modelArgs) && harness.modelArgs.length) return true;
  return (args || []).some((arg) => String(arg).includes('{model}'));
}

/**
 * model 会被 runner 替换进参数，在 Windows .cmd shim 下还要拼进 cmd.exe 命令行。
 * 引号与换行会破坏引号配对、逃逸出命令边界，所以这里直接拒收。
 */
export function sanitizeModel(value) {
  if (typeof value !== 'string') return undefined;
  const model = value.trim().slice(0, 80);
  if (!model || /[\u0000\r\n"%]/.test(model)) return undefined;
  return model;
}

/** 只接受预设声明过的密钥名，避免配置文件变成任意环境变量的注入点。 */
export const SECRET_KEYS = new Set(PRESETS.flatMap((preset) => preset.auth?.envKeys || []));
// G3.2：规划模型自有 API Key 独立存放，只供规划客户端使用，不作为任何 Harness 的环境变量。
SECRET_KEYS.add('ICOLINK_PLANNER_API_KEY');

export function sanitizeSecretValue(value) {
  if (typeof value !== 'string') return undefined;
  const text = value.trim().slice(0, 200);
  if (!text || /[\u0000\r\n]/.test(text)) return undefined;
  return text;
}

export function sanitizeSecrets(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const [key, value] of Object.entries(source)) {
    if (!SECRET_KEYS.has(key)) continue;
    const clean = sanitizeSecretValue(value);
    if (clean) out[key] = clean;
  }
  return out;
}

export function sanitizeCustomHarness(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 40) : '';
  const command = sanitizeCommand(raw.command);
  if (!name || !command) return null;
  const args = sanitizeStaticArgs(raw.args) ?? ['{prompt}'];
  const id =
    typeof raw.id === 'string' && /^custom_[A-Za-z0-9_-]{1,40}$/.test(raw.id)
      ? raw.id
      : `custom_${Math.random().toString(36).slice(2, 10)}`;
  return {
    id,
    name,
    monogram: (typeof raw.monogram === 'string' ? raw.monogram : name.slice(0, 2)).slice(0, 2).toUpperCase(),
    command,
    args,
    versionArgs: sanitizeStaticArgs(raw.versionArgs) ?? ['--version'],
    // 自定义 Harness 默认走 stdin：指令不进 argv，就不会出现在同机其他
    // 用户的进程列表里，也不用为引号/换行/百分号做转义。只有明确知道
    // 这个 CLI 不读 stdin 时，用户才该把它改成 argv。
    promptTransport: sanitizePromptTransport(raw.promptTransport ?? raw.promptMode) || 'stdin',
    // 每个 Harness 自己的一份环境变量授权。默认空：系统白名单之外一个都不带。
    envPassthrough: sanitizeEnvNames(raw.envPassthrough),
    envBlocked: sanitizeEnvNames(raw.envBlocked, 16),
    timeoutMs: clampInt(raw.timeoutMs, 10_000, 3_600_000, 300_000),
    model: sanitizeModel(raw.model),
    note: typeof raw.note === 'string' ? raw.note.slice(0, 120) : '自定义 Harness',
    custom: true,
  };
}
